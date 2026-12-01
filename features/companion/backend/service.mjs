import path from 'node:path';
import fs from 'node:fs/promises';
import { acquireLock, atomicJson, diaryDate, dayBoundaryHour } from '../../../core/common.mjs';
import { readPreferences, assertUserDataPath } from '../../../core/preferences.mjs';
import { runWithCancellation, signalFor, throwIfCancelled, cancellableDelay } from '../../../core/cancellation.mjs';
import { createActionDiagnostics, diagnosticError } from '../../../core/action-diagnostics.mjs';
import { companionSnapshot, changedCompanionProjects, selectCompanionProject, companionContext } from './context.mjs';
import { readCompanionHistory, saveProactiveThread, appendUserMessage, appendAssistantMessage, readThread, cleanupTransient, companionTransientRoot } from './store.mjs';
import { companionAvailability, generateCompanionReply } from './luna.mjs';

const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
const projectId = value => value == null || typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,127}$/i.test(value);
const fail = code => Object.assign(new Error(code), { code });
const LEASE_MS = 35000;
// Retain event IDs for deduplication longer than a remark stays timely.
const EVENT_AGE_MS = 86400000;
const SPEECH_AGE_MS = 5 * 60_000;
const EVENT_LIMIT = 64;
const eventTime = event => Number.isFinite(Date.parse(event.publishedAt)) ? Date.parse(event.publishedAt) : Date.parse(event.recordedAt);
const isPublication = event => Number.isFinite(Date.parse(event.publishedAt));
const isTodayPublication = (config, event, now) => {
  const today = diaryDate(new Date(now), config.timezone || 'Asia/Shanghai', dayBoundaryHour(config));
  return isPublication(event) && Array.isArray(event.changedDiaryDates) && event.changedDiaryDates.includes(today)
    && Array.isArray(event.changedDiaryIds) && event.changedDiaryIds.some(id => typeof id === 'string' && id.endsWith('@' + today));
};

async function eventFiles(config) {
  const root = path.dirname(companionTransientRoot(config));
  return { file: await assertUserDataPath(config, path.join(root, 'synchronization-events.json')), lock: await assertUserDataPath(config, path.join(root, 'synchronization-events.lock')) };
}
async function readEvents(file) {
  const info = await fs.stat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!info) return [];
  if (!info.isFile() || info.size > 65536) throw fail('COMPANION_EVENTS_INVALID');
  const value = JSON.parse(await fs.readFile(file, 'utf8'));
  if (value?.schema_version !== 1 || !Array.isArray(value.events) || value.events.length > EVENT_LIMIT || value.events.some(event => typeof event.id !== 'string' || event.id.length > 128 || !['refresh', 'push', 'sync'].includes(event.kind) || !Number.isFinite(Date.parse(event.recordedAt)))) throw fail('COMPANION_EVENTS_INVALID');
  return value.events;
}
async function updateEvents(config, now, update) {
  const { file, lock: lockFile } = await eventFiles(config);
  let lock;
  for (let attempt = 0; !lock; attempt++) {
    try { lock = await acquireLock(config, lockFile, { kind: 'companion-events' }); }
    catch (error) { if (error.code !== 'LOCKED' || attempt >= 9) throw error; await cancellableDelay(config, 100); }
  }
  try {
    const events = (await readEvents(file)).filter(value => now - Date.parse(value.recordedAt) < EVENT_AGE_MS);
    const next = update(events);
    if (next) await atomicJson(file, { schema_version: 1, events: next.slice(-EVENT_LIMIT) });
  } finally { await lock.release(); }
}
async function recordEvent(config, event, now) {
  let stored;
  await updateEvents(config, now, events => {
    stored = events.find(value => value.id === event.id);
    if (stored) {
      if (stored.delivered === true || !(eventTime(event) > eventTime(stored))) return null;
      // A genuine later milestone may refresh an unclaimed logical event.
      // Keep its original record time; a late notification alone is not fresh.
      stored = { ...stored, ...(event.publishedAt ? { publishedAt: event.publishedAt } : {}), ...(event.completedAt ? { completedAt: event.completedAt } : {}) };
      return events.map(value => value.id === event.id ? stored : value);
    }
    stored = { id: event.id, kind: event.kind, origin: event.origin || 'foreground', publishedAt: event.publishedAt, changedDiaryDates: event.changedDiaryDates, changedDiaryIds: event.changedDiaryIds, recordedAt: new Date(now).toISOString() };
    return [...events, stored];
  });
  return stored;
}
async function claimEvent(config, id, now, eligible) {
  let claimed = false;
  await updateEvents(config, now, events => {
    if (!eligible() || !events.some(event => event.id === id && event.delivered !== true)) return null;
    claimed = true;
    // A sync remark has one attempt across service instances and restarts.
    return events.map(event => event.id === id ? { ...event, delivered: true } : event);
  });
  return claimed;
}
async function speechDiagnostic(config, event, state, error) {
  if (!uuid(event.id)) return;
  try {
    await createActionDiagnostics(config, { actionId: event.id, action: event.kind }).record('companion-synchronization-speech', {
      state, extension: 'companion', ...(error ? { error: diagnosticError(error) } : {}),
    });
  } catch { /* Diagnostic writes cannot change speech or synchronization. */ }
}

/** A single service owns leases and generation. None of these methods starts Git. */
export function createCompanionService({ snapshot = companionSnapshot, generate = generateCompanionReply, availability = companionAvailability, clock = Date.now, enabled = async config => (await readPreferences(config)).companionEnabled === true } = {}) {
  const installations = new Map();
  const state = config => {
    const key = path.resolve(config.localRoot || config.runtimeRoot || config.scriptsRoot) + '\0' + path.resolve(config.dataRoot);
    if (!installations.has(key)) installations.set(key, { views: new Map(), owner: null, pending: [], seen: new Set(), snapshot: null, snapshotAt: -Infinity, initializing: null, spoken: new Map(), running: null, requestedSpeech: new Map() });
    return installations.get(key);
  };
  const visible = (entry, id) => entry.views.get(id)?.visible === true && clock() - entry.views.get(id).at < LEASE_MS;
  const owner = entry => visible(entry, entry.owner) ? entry.owner : null;
  const eligible = (entry, viewId, at) => visible(entry, viewId) && at >= entry.views.get(viewId).since && clock() - at < SPEECH_AGE_MS;
  const nextFor = (config, entry, viewId) => entry.pending.find(item => isTodayPublication(config, item, clock()) && eligible(entry, viewId, item.at));
  const initialize = async (config, entry) => {
    if (!entry.snapshot) {
      entry.initializing ||= snapshot(config).then(value => { entry.snapshot = value; return value; }).finally(() => { entry.initializing = null; });
      await entry.initializing;
    }
    return entry.snapshot;
  };
  async function queueSynchronization(config, entry, event, readSnapshot = () => snapshot(config)) {
    const at = eventTime(event) ?? clock();
    if (!isTodayPublication(config, event, clock()) || !eligible(entry, owner(entry), at) || event.delivered === true || entry.seen.has(event.id)) return false;
    const previous = entry.pending.find(item => item.id === event.id);
    if (previous && at <= previous.at) return false;
    if (previous && entry.running?.eventId === event.id) return false;
    // Replace an expired or still-loading source publication with its newer
    // integration/completion milestone. The older read cannot restore it.
    if (previous) entry.pending = entry.pending.filter(item => item !== previous);
    const item = { id: event.id, kind: event.kind, at, publishedAt: new Date(at).toISOString(), changedDiaryDates: event.changedDiaryDates, changedDiaryIds: event.changedDiaryIds, changed: [], diaryChanged: false, ready: false };
    entry.pending.push(item);
    entry.pending.sort((a, b) => a.at - b.at);
    entry.pending = entry.pending.filter(item => clock() - item.at < SPEECH_AGE_MS).slice(-EVENT_LIMIT);
    const baseline = entry.snapshot;
    // Reserve the event before reading the diary so racing polls cannot claim
    // it twice, and a newer completion cannot overwrite a slower one.
    try {
      const current = await readSnapshot();
      if (!entry.pending.includes(item)) return false;
      item.changed = changedCompanionProjects(baseline, current);
      item.diaryChanged = Boolean(baseline && baseline.fingerprint !== current.fingerprint);
      if (at >= entry.snapshotAt) { entry.snapshot = current; entry.snapshotAt = at; }
    } catch {
      // The claim can retry the published read without losing the completion.
    } finally { item.ready = true; }
    return true;
  }
  async function generation(config, entry, viewId, kind, work) {
    if (entry.running && kind !== 'proactive') throw fail('COMPANION_BUSY');
    if (!await enabled(config)) throw fail('EXTENSION_DISABLED');
    if (entry.running) {
      if (kind === 'proactive') return { thread: null };
      throw fail('COMPANION_BUSY');
    }
    if (!visible(entry, viewId) || kind === 'proactive' && (owner(entry) !== viewId || entry.views.get(viewId)?.chatting)) {
      if (kind === 'proactive') return { thread: null };
      throw fail('COMPANION_NOT_VISIBLE');
    }
    const controller = new AbortController();
    const inherited = signalFor(config);
    const signal = inherited ? AbortSignal.any([inherited, controller.signal]) : controller.signal;
    const running = { viewId, kind, controller, promise: null };
    entry.running = running;
    const monitor = setInterval(() => { enabled(config).then(value => { if (!value) controller.abort(); }).catch(() => controller.abort()); }, 1000);
    monitor.unref?.();
    running.promise = runWithCancellation(signal, async () => { throwIfCancelled(config); return work(signal); });
    try { return await running.promise; }
    finally { clearInterval(monitor); if (entry.running === running) entry.running = null; }
  }
  return {
    async history(config, { threadId = null, before = null } = {}) {
      if (threadId && !uuid(threadId)) throw fail('COMPANION_INVALID_REQUEST');
      const [history, status] = await Promise.all([readCompanionHistory(config, { threadId, before }), availability(config)]);
      return { ...history, availability: { ...status, ready: status.available === true || status.ready === true } };
    },
    async presence(config, body) {
      if (!uuid(body?.view_id) || typeof body.visible !== 'boolean' || typeof body.chatting !== 'boolean' || body.cancel_proactive != null && typeof body.cancel_proactive !== 'boolean' || !projectId(body.project_id) || body.locale != null && !['en', 'zh'].includes(body.locale) || body.opened_at != null && !Number.isFinite(Date.parse(body.opened_at)) || body.paused != null && (typeof body.paused !== 'boolean' || body.paused && body.visible) || body.sequence != null && (!Number.isSafeInteger(body.sequence) || body.sequence < 1)) throw fail('COMPANION_INVALID_REQUEST');
      const entry = state(config);
      const now = clock();
      for (const [id, view] of entry.views) if (now - view.at > LEASE_MS * 2) entry.views.delete(id);
      const previous = entry.views.get(body.view_id);
      if (body.sequence != null && previous?.sequence >= body.sequence) return { owner: false, pending_event_id: null };
      const shown = body.visible || body.paused === true;
      const openedAt = Math.max(now - EVENT_AGE_MS, Math.min(now, Date.parse(body.opened_at || '') || now));
      // Lease expiry only affects which tab can speak now. It does not mean
      // that the same page explicitly hid its companion during the gap.
      const since = !shown ? now : previous?.shown ? Math.max(previous.since, body.opened_at ? openedAt : previous.since)
        : previous && openedAt <= previous.since ? now : openedAt;
      entry.views.set(body.view_id, { visible: body.visible, shown, chatting: body.chatting, since, sequence: body.sequence, projectId: body.project_id || null, locale: (body.locale || config.demoLocale || config.uiLanguage) === 'zh' ? 'zh' : 'en', at: now });
      if (entry.running?.viewId === body.view_id && (!shown || (body.cancel_proactive ?? body.chatting) && entry.running.kind === 'proactive')) entry.running.controller.abort();
      if (!owner(entry)) {
        entry.owner = body.visible ? body.view_id : [...entry.views.keys()].find(id => visible(entry, id)) || null;
      }
      if (body.visible) await initialize(config, entry).catch(() => {});
      if (body.visible) {
        const events = (await readEvents((await eventFiles(config)).file)).filter(event => event.delivered !== true && !entry.seen.has(event.id) && eligible(entry, body.view_id, eventTime(event)) && clock() - Date.parse(event.recordedAt) < EVENT_AGE_MS);
        const current = owner(entry);
        if (events.length && (!current || !events.some(event => eligible(entry, current, eventTime(event))))) entry.owner = body.view_id;
        if (owner(entry) === body.view_id) {
          let currentSnapshot;
          await Promise.all(events.map(event => queueSynchronization(config, entry, event, () => currentSnapshot ||= snapshot(config))));
        }
      }
      const owns = owner(entry) === body.view_id, next = nextFor(config, entry, body.view_id);
      const pending = owns && !entry.views.get(body.view_id)?.chatting && !entry.running && next?.ready ? next : null;
      return { owner: owns, pending_event_id: pending?.id || null, ...(pending?.publishedAt ? { pending_event_state: 'published' } : {}) };
    },
    async synchronized(config, event) {
      if (!event?.id || !['refresh', 'push'].includes(event.kind) || !isTodayPublication(config, event, clock())) return;
      const entry = state(config);
      if (entry.seen.has(event.id)) return;
      const at = eventTime(event);
      const completed = { ...event, [isPublication(event) ? 'publishedAt' : 'completedAt']: new Date(Number.isFinite(at) ? at : clock()).toISOString() };
      const stored = await recordEvent(config, completed, clock());
      if (stored.delivered === true) return;
      const queued = await queueSynchronization(config, entry, stored);
      await speechDiagnostic(config, stored, queued ? 'queued' : 'waiting_for_visible_view');
    },
    async proactive(config, body) {
      if (!uuid(body?.view_id) || typeof body.event_id !== 'string' || body.event_id.length > 128) throw fail('COMPANION_INVALID_REQUEST');
      const entry = state(config), event = nextFor(config, entry, body.view_id);
      if (!event?.ready || event.id !== body.event_id || owner(entry) !== body.view_id || entry.views.get(body.view_id)?.chatting || entry.running) return { thread: null };
      return generation(config, entry, body.view_id, 'proactive', async signal => {
        entry.running.eventId = event.id;
        const stillEligible = () => !signal.aborted && owner(entry) === body.view_id && nextFor(config, entry, body.view_id) === event && !entry.views.get(body.view_id)?.chatting;
        // Synchronization may have completed while speech was deferred. Resolve
        // evidence at claim time without rolling back the sync-change baseline.
        let current;
        try { current = await snapshot(config); }
        catch (error) {
          throwIfCancelled({ signal });
          // Publication and transfer can briefly replace the validated view.
          // Keep the event unclaimed so the next heartbeat can read it again.
          await speechDiagnostic(config, event, 'waiting_for_published_diary', error);
          return { thread: null };
        }
        throwIfCancelled({ signal });
        if (!await enabled(config)) throw fail('EXTENSION_DISABLED');
        throwIfCancelled({ signal });
        if (!stillEligible()) return { thread: null };
        const project = current && selectCompanionProject(current, { changed: event.changed, selected: entry.views.get(body.view_id)?.projectId, spoken: entry.spoken });
        const input = project && companionContext(current, { projectId: project.id, mode: 'proactive' });
        const claimed = await claimEvent(config, event.id, clock(), stillEligible);
        const canSpeak = stillEligible();
        if (!claimed && !canSpeak) return { thread: null };
        entry.pending = entry.pending.filter(item => item !== event);
        entry.seen.add(event.id);
        if (entry.seen.size > EVENT_LIMIT * 4) entry.seen.delete(entry.seen.values().next().value);
        throwIfCancelled({ signal });
        if (!claimed || !canSpeak) return { thread: null };
        if (!project) {
          await speechDiagnostic(config, event, 'acknowledged');
          return { thread: null, [event.publishedAt ? 'diary_updated' : 'sync_completed']: true };
        }
        input.context.diary_changed = event.diaryChanged;
        if (event.publishedAt) input.context.diary_published_at = event.publishedAt;
        else input.context.sync_completed_at = event.completedAt;
        try {
          const reply = await generate(config, { ...input, mode: 'proactive', messages: [], text: '', locale: entry.views.get(body.view_id)?.locale || 'en', signal });
          throwIfCancelled({ signal });
          if (!await enabled(config)) throw fail('EXTENSION_DISABLED');
          throwIfCancelled({ signal });
          const thread = await saveProactiveThread(config, { project, reply, eventId: event.id });
          entry.spoken.set(project.id, clock());
          await cleanupTransient(config).catch(() => {});
          await speechDiagnostic(config, event, 'reply_ready');
          return { thread };
        } catch (error) {
          await speechDiagnostic(config, event, signal.aborted ? 'interrupted' : 'reply_failed', error);
          throw error;
        }
      });
    },
    async say(config, body) {
      if (!uuid(body?.view_id) || !uuid(body.request_id)) throw fail('COMPANION_INVALID_REQUEST');
      const entry = state(config), requestId = body.request_id.toLowerCase();
      if (!visible(entry, body.view_id)) throw fail('COMPANION_NOT_VISIBLE');
      if (!await enabled(config)) throw fail('EXTENSION_DISABLED');
      if (entry.requestedSpeech.has(requestId)) return entry.requestedSpeech.get(requestId);
      // Only in-flight work is shared. Saved threads handle successful retries;
      // a failed model remains retryable without allocating another request ID.
      const requested = Promise.resolve().then(async () => {
        const existing = await readThread(config, requestId);
        if (existing) {
          const root = existing.messages[0];
          if (root.role !== 'assistant' || root.request_id) throw fail('COMPANION_REQUEST_CONFLICT');
          return { thread: existing };
        }
        const current = await snapshot(config);
        const project = selectCompanionProject(current, { selected: entry.views.get(body.view_id)?.projectId, spoken: entry.spoken });
        if (!project) return { thread: null };
        const input = companionContext(current, { projectId: project.id, mode: 'proactive' });
        input.context.user_requested = true;
        return generation(config, entry, body.view_id, 'say', async signal => {
          const reply = await generate(config, { ...input, mode: 'proactive', messages: [], text: '', locale: entry.views.get(body.view_id)?.locale || 'en', signal });
          throwIfCancelled(config);
          if (!await enabled(config)) throw fail('EXTENSION_DISABLED');
          if (!visible(entry, body.view_id)) throw fail('COMPANION_NOT_VISIBLE');
          const thread = await saveProactiveThread(config, { id: requestId, project, reply, eventId: 'requested:' + requestId });
          entry.spoken.set(project.id, clock());
          return { thread };
        });
      });
      entry.requestedSpeech.set(requestId, requested);
      try { return await requested; }
      finally { if (entry.requestedSpeech.get(requestId) === requested) entry.requestedSpeech.delete(requestId); }
    },
    async chat(config, body) {
      if (!uuid(body?.view_id) || !uuid(body.thread_id) || !uuid(body.request_id) || typeof body.text !== 'string' || !body.text.trim() || body.text.length > 4000 || !projectId(body.project_id)) throw fail('COMPANION_INVALID_REQUEST');
      const entry = state(config);
      if (!visible(entry, body.view_id)) throw fail('COMPANION_NOT_VISIBLE');
      // User interaction supersedes a proactive request already in flight.
      if (entry.running && entry.running.kind !== 'chat') { entry.running.controller.abort(); await entry.running.promise.catch(() => {}); }
      const current = await snapshot(config); entry.snapshot = current;
      const existing = await readThread(config, body.thread_id);
      if (!existing && body.thread_id !== body.request_id) throw fail('COMPANION_THREAD_NOT_FOUND');
      // Thread/project labels are historical presentation, never a read boundary.
      // Prior user questions supply dates for cross-project follow-up questions.
      const input = companionContext(current, { projectId: body.project_id ?? existing?.project_id, text: body.text, messages: existing?.messages.slice(-24) || [], mode: 'chat' });
      const saved = await appendUserMessage(config, { threadId: existing ? body.thread_id : null, requestId: body.request_id, text: body.text.trim(), project: existing ? null : input.project });
      if (saved.existingReply) return { thread: saved.thread, handoff_to_codex: Boolean(saved.existingReply.handoff_to_codex) };
      try {
        return await generation(config, entry, body.view_id, 'chat', async signal => {
          const reply = await generate(config, { ...input, mode: 'chat', messages: saved.thread.messages, text: body.text.trim(), locale: entry.views.get(body.view_id)?.locale || 'en', signal });
          throwIfCancelled(config);
          if (!await enabled(config)) throw fail('EXTENSION_DISABLED');
          const thread = await appendAssistantMessage(config, { threadId: body.thread_id, requestId: body.request_id, replyTo: saved.message.id, reply });
          return { thread, handoff_to_codex: Boolean(reply.handoff_to_codex) };
        });
      } catch (error) { error.thread_id = saved.thread.id; throw error; }
    },
    clear(config) {
      const entry = state(config); entry.running?.controller.abort(); entry.views.clear(); entry.owner = null; entry.pending = []; entry.snapshot = null; entry.snapshotAt = -Infinity;
    },
  };
}

const service = createCompanionService();
export const companionHistory = (config, options) => service.history(config, options);
export const companionPresence = (config, body) => service.presence(config, body);
export const companionProactive = (config, body) => service.proactive(config, body);
export const companionSay = (config, body) => service.say(config, body);
export const companionChat = (config, body) => service.chat(config, body);
// Transfers and raw uploads do not create or revive automatic speech.
export const afterCompanionSynchronization = async () => {};
export const afterCompanionDiaryPublication = ({ config, event }) => service.synchronized(config, event);
