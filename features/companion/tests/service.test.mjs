import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { scriptsRoot, workspaceRoot } from '../../../shared/paths.mjs';
import { atomicJson } from '../../../core/common.mjs';
import { startServer } from '../../../app/server.mjs';
import companion from '../index.mjs';
import { createCompanionService } from '../backend/service.mjs';
import { appendUserMessage, appendAssistantMessage, readCompanionHistory, readThread, saveProactiveThread } from '../backend/store.mjs';
import { list as synchronizedConversations } from '../backend/sync.mjs';
import { generateCompanionReply } from '../backend/luna.mjs';
import { applyCompanionSettings, companionSettingsFile } from '../backend/settings.mjs';

const reply = { text: 'That recorded result is a useful step forward.', emotion: 'happy', references: [], model: 'gpt-6-luna', reasoning_effort: 'high', handoff_to_codex: false };
function snapshot(version = 0) {
  const projects = new Map(), historyProjects = new Map(), bubbles = new Map();
  for (const id of ['alpha', 'beta']) {
    const project = { id, project_id: id, name: id === 'alpha' ? 'Alpha' : 'Beta', project_name: id === 'alpha' ? 'Alpha' : 'Beta', members: ['fixture-source/' + id], latest_date: '2026-11-07' };
    const bubble = { id: `b:${id}@2026-11-07`, project_id: id, project_history_id: 'p:' + id, project_name: project.name, date: '2026-11-07', brief: id + ' progress', work: [], results: [id + ' verified result ' + (id === 'beta' ? version : 0)], blockers: [], next_steps: [], source_refs: [], sources: [], coverage: { status: 'complete' }, provisional: false, edited: false };
    projects.set(id, { project, bubbles: [bubble], fingerprint: id + '-' + (id === 'beta' ? version : 0) });
    historyProjects.set(id, { id: 'p:' + id, project_id: id, name: project.name, periods: [], annotations: [] }); bubbles.set(bubble.id, bubble);
  }
  return { projects, fingerprint: 'facts-' + version, history: { metadata: { today: '2026-11-07', recent_range: { from: '2026-11-05', to: '2026-11-07' }, integration: { state: 'ready', usable: true } }, projects: historyProjects, bubbles, aliases: {} } };
}
async function fixture(t, options = {}) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'companion-service-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = { workspaceRoot: root, scriptsRoot: path.join(root, 'Scripts'), localRoot: path.join(root, 'Scripts', '.local'), runtimeRoot: path.join(root, 'runtime'), dataRoot: path.join(root, 'Data'), sourceId: 'fixture-source', writerId: 'fixture-writer' };
  await fs.mkdir(config.dataRoot, { recursive: true });
  await atomicJson(path.join(config.dataRoot, 'preferences.json'), { schema_version: 1, companionEnabled: true });
  let current = snapshot(), clock = Date.parse('2026-11-07T05:00:01Z'), snapshots = 0;
  const calls = [];
  const service = createCompanionService({ snapshot: async () => { snapshots++; return options.snapshot ? options.snapshot({ calls: snapshots, current }) : current; }, generate: async (config, input) => { calls.push(input); return options.generate ? options.generate(config, input) : { ...reply }; }, availability: async () => ({ available: true, model: 'synthetic-test' }), clock: () => clock, ...(options.enabled ? { enabled: options.enabled } : {}) });
  return { config, service, calls, view: crypto.randomUUID(), get snapshots() { return snapshots; }, get now() { return clock; }, change(version) { current = snapshot(version); }, advance(ms) { clock += ms; } };
}
const presence = (f, patch = {}) => f.service.presence(f.config, { view_id: f.view, visible: true, chatting: false, project_id: 'alpha', locale: 'en', ...patch });
const publication = (f, event, instance = f.service) => instance.synchronized(f.config, { changedDiaryDates: ['2026-11-07'], changedDiaryIds: ['beta@2026-11-07'], ...(!event.completedAt || event.publishedAt ? { publishedAt: new Date(f.now).toISOString() } : {}), ...event });
const synchronized = (f, id, extra = {}) => publication(f, { id, kind: 'refresh', origin: 'manual', ...extra });
const proactive = (f, id, view = f.view) => f.service.proactive(f.config, { view_id: view, event_id: id });

test('private setting changes preserve saved retry identity and failed requests recover without bypassing enable gates', async t => {
  let enabled = true, calls = 0;
  const f = await fixture(t, { enabled: async () => enabled, generate: (config, input) => generateCompanionReply(config, input, { invoke: async (_derived, _prompt, options) => {
    calls++; return { result: { text: 'A synthetic reply.', emotion: 'idle', references: [], handoff_to_codex: false }, metadata: { model: 'gpt-6-luna', reasoning_effort: options.reasoningEffort } };
  } }) });
  f.config.companionCodexExe = process.execPath;
  await presence(f, { chatting: true });
  const id = crypto.randomUUID(), body = { view_id: f.view, thread_id: id, request_id: id, text: 'First question.', project_id: 'alpha' };
  const first = await f.service.chat(f.config, body);
  assert.equal(first.thread.messages.at(-1).reasoning_effort, 'low');
  await applyCompanionSettings(f.config, { reasoning: 'high' });
  assert.deepEqual(await f.service.chat(f.config, body), first); assert.equal(calls, 1);
  const second = await f.service.chat(f.config, { ...body, request_id: crypto.randomUUID(), text: 'Second question.' });
  assert.equal(second.thread.messages.at(-1).reasoning_effort, 'high'); assert.equal(calls, 2);
  const file = companionSettingsFile(f.config), saved = await fs.readFile(file, 'utf8');
  await fs.writeFile(file, '{ broken');
  const pending = { ...body, request_id: crypto.randomUUID(), text: 'Retry this question.' };
  await assert.rejects(f.service.chat(f.config, pending), { code: 'COMPANION_SETTINGS_INVALID', thread_id: id });
  assert.equal(calls, 2);
  await fs.writeFile(file, saved);
  const recovered = await f.service.chat(f.config, pending);
  assert.equal(recovered.thread.messages.at(-1).reasoning_effort, 'high'); assert.equal(calls, 3);
  enabled = false; await fs.writeFile(file, '{ broken');
  await assert.rejects(f.service.say(f.config, { view_id: f.view, request_id: crypto.randomUUID() }), { code: 'EXTENSION_DISABLED' });
  assert.equal(calls, 3); assert.equal(await fs.readFile(file, 'utf8'), '{ broken');
});

test('one logical sync generates one project-focused reply despite retries and multiple tabs', async t => {
  const f = await fixture(t), other = crypto.randomUUID();
  assert.equal((await presence(f)).owner, true);
  assert.equal((await presence(f, { view_id: other })).owner, false);
  f.change(1); await synchronized(f, 'logical-sync'); await synchronized(f, 'logical-sync');
  assert.deepEqual(await proactive(f, 'logical-sync', other), { thread: null });
  const results = await Promise.all([proactive(f, 'logical-sync'), proactive(f, 'logical-sync')]);
  assert.equal(results.filter(value => value.thread).length, 1); assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].project.id, 'beta', 'changed project takes precedence over selected unchanged project');
  assert.ok(f.calls[0].context.bubbles.every(bubble => bubble.project_id === 'beta'));
  assert.equal(Object.hasOwn(f.calls[0].context, 'overview'), false);
});

test('publication can speak before synchronization completes and completion cannot repeat it', async t => {
  const f = await fixture(t); await presence(f);
  f.change(1);
  const id = crypto.randomUUID(), publishedAt = new Date(f.now).toISOString();
  await publication(f, { id, kind: 'refresh', publishedAt });
  const pending = await presence(f);
  assert.equal(pending.pending_event_id, id);
  assert.equal(pending.pending_event_state, 'published');
  assert.ok((await proactive(f, id)).thread);
  assert.equal(f.calls[0].context.diary_published_at, publishedAt);
  assert.equal(Object.hasOwn(f.calls[0].context, 'sync_completed_at'), false);
  await synchronized(f, id, { completedAt: new Date(f.now + 1000).toISOString() });
  assert.equal((await presence(f)).pending_event_id, null);
  assert.equal(f.calls.length, 1);
});

test('a publication without project evidence acknowledges the diary without claiming synchronization success', async t => {
  const f = await fixture(t, { snapshot: async () => ({ ...snapshot(), projects: new Map() }) });
  await presence(f);
  await publication(f, { id: 'empty-publication', kind: 'push', publishedAt: new Date(f.now).toISOString() });
  assert.deepEqual(await proactive(f, 'empty-publication'), { thread: null, diary_updated: true });
  assert.equal(f.calls.length, 0);
});

test('synchronization completion cannot revive an expired publication', async t => {
  const f = await fixture(t), openedAt = new Date(f.now).toISOString(), id = crypto.randomUUID();
  await presence(f, { opened_at: openedAt });
  await presence(f, { opened_at: openedAt, visible: false, paused: true });
  await publication(f, { id, kind: 'refresh' });
  f.advance(6 * 60_000); f.change(1);
  await synchronized(f, id, { completedAt: new Date(f.now).toISOString() });
  assert.equal((await presence(f, { opened_at: openedAt })).pending_event_id, null);
  assert.deepEqual(await proactive(f, id), { thread: null });
  assert.equal(f.calls.length, 0);
});

test('new publication milestones replace stale queued events while delayed old notices cannot extend eligibility', async t => {
  const f = await fixture(t), openedAt = new Date(f.now).toISOString(), id = crypto.randomUUID();
  await presence(f, { opened_at: openedAt });
  const sourceAt = new Date(f.now).toISOString();
  await publication(f, { id, kind: 'refresh', publishedAt: sourceAt });
  assert.equal((await presence(f, { opened_at: openedAt })).pending_event_id, id);
  f.advance(6 * 60_000); await presence(f, { opened_at: openedAt });
  f.change(1);
  const integratedAt = new Date(f.now).toISOString();
  await publication(f, { id, kind: 'refresh', publishedAt: integratedAt });
  assert.equal((await presence(f, { opened_at: openedAt })).pending_event_id, id, 'the stale queued item must be refreshed');
  await publication(f, { id, kind: 'refresh', publishedAt: sourceAt });
  assert.ok((await proactive(f, id)).thread);
  assert.equal(f.calls[0].context.diary_published_at, integratedAt, 'a delayed source notice cannot roll back integration time');

  const expires = crypto.randomUUID();
  await publication(f, { id: expires, kind: 'refresh', publishedAt: integratedAt });
  f.advance(5 * 60_000);
  await publication(f, { id: expires, kind: 'refresh', completedAt: sourceAt });
  assert.equal((await presence(f, { opened_at: openedAt })).pending_event_id, null, 'recording an old completion now cannot grant fresh eligibility');
  assert.deepEqual(await proactive(f, expires), { thread: null });
  assert.equal(f.calls.length, 1);
});

test('a newer milestone cannot replace the event while its proactive claim is reading context', async t => {
  const entered = Promise.withResolvers(), loaded = Promise.withResolvers();
  const f = await fixture(t, { snapshot: async ({ calls, current }) => { if (calls === 3) { entered.resolve(); return loaded.promise; } return current; } });
  await presence(f);
  const id = crypto.randomUUID();
  await publication(f, { id, kind: 'refresh', publishedAt: new Date(f.now).toISOString() });
  const pending = proactive(f, id); await entered.promise;
  f.advance(1000);
  await synchronized(f, id, { completedAt: new Date(f.now).toISOString() });
  loaded.resolve(snapshot(1));
  assert.ok((await pending).thread);
  assert.equal(f.calls.length, 1);
  assert.equal((await presence(f)).pending_event_id, null);
});

test('temporary published-view failures preserve an unclaimed remark for the next heartbeat', async t => {
  let failRead = false;
  const f = await fixture(t, { snapshot: async ({ current }) => { if (failRead) throw Object.assign(new Error('View publication is in progress'), { code: 'PUBLICATION_READ_PENDING' }); return current; } });
  await presence(f); f.change(1);
  const id = crypto.randomUUID();
  await publication(f, { id, kind: 'refresh', publishedAt: new Date(f.now).toISOString() });
  failRead = true;
  assert.deepEqual(await proactive(f, id), { thread: null });
  assert.equal(f.calls.length, 0);
  assert.equal((await presence(f)).pending_event_id, id, 'a failed snapshot must not mark the event delivered');
  failRead = false;
  assert.ok((await proactive(f, id)).thread);
  assert.equal(f.calls.length, 1);
  assert.equal((await presence(f)).pending_event_id, null);
});

test('background transfers never create remarks, including when downloaded facts change', async t => {
  const f = await fixture(t); await presence(f);
  await synchronized(f, 'background-one', { kind: 'sync', origin: 'background' });
  assert.equal((await presence(f)).pending_event_id, null);
  f.change(1);
  await synchronized(f, 'background-changed', { kind: 'sync', origin: 'background' });
  assert.equal((await presence(f)).pending_event_id, null);
  assert.equal(f.calls.length, 0);
});

test('only a real today publication with changed diary IDs can queue automatic speech', async t => {
  const f = await fixture(t); await presence(f); f.change(1);
  const base = { kind: 'refresh', publishedAt: new Date(f.now).toISOString() };
  for (const fields of [
    {},
    { changedDiaryDates: [], changedDiaryIds: [] },
    { changedDiaryDates: ['2026-11-06'], changedDiaryIds: ['beta@2026-11-06'] },
    { changedDiaryDates: ['2026-11-07'], changedDiaryIds: ['beta@2026-11-06'] },
  ]) await f.service.synchronized(f.config, { ...base, ...fields, id: crypto.randomUUID() });
  assert.equal((await presence(f)).pending_event_id, null);
  assert.equal(f.calls.length, 0);
  const id = crypto.randomUUID();
  await publication(f, { ...base, id });
  assert.ok((await proactive(f, id)).thread);
  await publication(f, { ...base, id, changedDiaryIds: ['alpha@2026-11-07'] });
  assert.equal((await presence(f)).pending_event_id, null, 'one sync operation speaks at most once');
  assert.equal(f.calls.length, 1);
});

test('hidden pages have no speech backlog and expired leases transfer ownership without replay', async t => {
  const f = await fixture(t); await synchronized(f, 'while-closed');
  assert.equal(f.snapshots, 0); f.advance(1); assert.equal((await presence(f)).pending_event_id, null);
  await synchronized(f, 'before-hide'); await presence(f, { visible: false });
  await synchronized(f, 'while-hidden'); f.advance(1); assert.equal((await presence(f)).pending_event_id, null);
  assert.deepEqual(await proactive(f, 'before-hide'), { thread: null });
  await synchronized(f, 'before-lease-expiry'); f.advance(36000);
  const second = crypto.randomUUID(); assert.equal((await presence(f, { view_id: second })).owner, true);
  assert.equal((await presence(f, { view_id: second })).pending_event_id, null);
  assert.deepEqual(await proactive(f, 'before-lease-expiry', second), { thread: null }); assert.equal(f.calls.length, 0);
});

test('a continuously shown companion recovers a completed refresh after its heartbeat lease expires', async t => {
  const f = await fixture(t);
  const openedAt = new Date(f.now).toISOString();
  await presence(f, { opened_at: openedAt });

  // A long refresh or throttled browser can leave no fresh owner at completion.
  f.advance(40000);
  f.change(1);
  await synchronized(f, 'refresh-during-expired-lease');
  f.advance(1000);
  assert.equal((await presence(f, { opened_at: openedAt })).pending_event_id, 'refresh-during-expired-lease');
  assert.ok((await proactive(f, 'refresh-during-expired-lease')).thread);

  // Another visible tab can take the lease but may not replay the same event.
  const other = crypto.randomUUID();
  f.advance(40000);
  const otherPresence = await presence(f, { view_id: other, opened_at: openedAt });
  assert.equal(otherPresence.owner, true);
  assert.equal(otherPresence.pending_event_id, null);
  assert.deepEqual(await proactive(f, 'refresh-during-expired-lease', other), { thread: null });
  assert.equal(f.calls.length, 1);
});

test('a pruned view recovers its visible-time completion after a suspended browser resumes', async t => {
  const f = await fixture(t);
  const openedAt = new Date(f.now).toISOString();
  await presence(f, { opened_at: openedAt });

  f.advance(75000);
  await synchronized(f, 'refresh-during-browser-suspension');
  f.advance(130000);
  const lateView = crypto.randomUUID();
  assert.equal((await presence(f, { view_id: lateView, opened_at: new Date(f.now).toISOString() })).pending_event_id, null);
  await presence(f, { view_id: lateView, visible: false });

  assert.equal((await presence(f, { opened_at: openedAt })).pending_event_id, 'refresh-during-browser-suspension');
  assert.ok((await proactive(f, 'refresh-during-browser-suspension')).thread);
  assert.equal(f.calls.length, 1);
});

test('hours of retained completions cannot delay or repeat a recent synchronization remark', async t => {
  const f = await fixture(t), openedAt = new Date(f.now).toISOString();
  await presence(f, { opened_at: openedAt });
  await synchronized(f, 'queued-before-suspension');
  await presence(f, { opened_at: openedAt, visible: false, paused: true });
  for (let hour = 1; hour <= 8; hour++) {
    f.advance(60 * 60_000);
    await synchronized(f, 'old-sync-' + hour, { kind: 'sync', origin: 'background' });
  }
  f.advance(7 * 60_000);
  // A late observer write must not make an old completion eligible again.
  await synchronized(f, 'old-completion-reported-late', { completedAt: openedAt });
  f.change(1);
  await synchronized(f, 'recent-refresh');
  f.advance(3 * 60_000);
  assert.equal((await presence(f, { opened_at: openedAt })).pending_event_id, 'recent-refresh');
  assert.deepEqual(await proactive(f, 'queued-before-suspension'), { thread: null });
  assert.ok((await proactive(f, 'recent-refresh')).thread);
  assert.equal((await presence(f, { opened_at: openedAt })).pending_event_id, null);
  assert.equal(f.calls.length, 1);
});

test('a completion that expires after polling cannot start a model', async t => {
  const f = await fixture(t);
  await presence(f); await synchronized(f, 'about-to-expire');
  assert.equal((await presence(f)).pending_event_id, 'about-to-expire');
  f.advance(5 * 60_000);
  await presence(f);
  assert.deepEqual(await proactive(f, 'about-to-expire'), { thread: null });
  assert.equal(f.calls.length, 0);
});

test('a hidden companion skips hidden-time completions even when its view was pruned before showing again', async t => {
  const f = await fixture(t);
  await presence(f, { opened_at: new Date(f.now).toISOString() });
  f.advance(1000);
  await presence(f, { visible: false });
  f.advance(1000);
  await synchronized(f, 'refresh-while-explicitly-hidden');
  f.advance(75000);

  const shownAt = new Date(f.now).toISOString();
  assert.equal((await presence(f, { opened_at: shownAt })).pending_event_id, null);
  f.advance(1000);
  await synchronized(f, 'refresh-after-showing');
  assert.equal((await presence(f, { opened_at: shownAt })).pending_event_id, 'refresh-after-showing');
  assert.ok((await proactive(f, 'refresh-after-showing')).thread);
  assert.equal(f.calls.length, 1);
});

test('a reordered pause cannot unregister the newer visible companion heartbeat', async t => {
  const f = await fixture(t);
  const openedAt = new Date(f.now).toISOString();
  await presence(f, { opened_at: openedAt, sequence: 1 });
  f.advance(1000);
  await synchronized(f, 'refresh-during-presence-reordering');

  const resumed = await presence(f, { opened_at: openedAt, sequence: 3 });
  assert.equal(resumed.pending_event_id, 'refresh-during-presence-reordering');
  await presence(f, { opened_at: openedAt, sequence: 2, visible: false, paused: true });

  assert.ok((await proactive(f, 'refresh-during-presence-reordering')).thread);
  assert.equal(f.calls.length, 1);
});

test('delivered replies and acknowledgements do not replay after service recreation', async t => {
  const f = await fixture(t);
  const openedAt = new Date(f.now).toISOString();
  await presence(f, { opened_at: openedAt });
  f.advance(1000);
  await synchronized(f, 'delivered-project-reply');
  assert.ok((await proactive(f, 'delivered-project-reply')).thread);

  const empty = { ...snapshot(), projects: new Map() };
  const acknowledgement = createCompanionService({ snapshot: async () => empty, clock: () => f.now });
  const body = { view_id: f.view, visible: true, chatting: false, opened_at: openedAt };
  assert.equal((await acknowledgement.presence(f.config, body)).pending_event_id, null);
  f.advance(1000);
  await publication(f, { id: 'delivered-acknowledgement', kind: 'refresh' }, acknowledgement);
  assert.deepEqual(await acknowledgement.proactive(f.config, { view_id: f.view, event_id: 'delivered-acknowledgement' }), { thread: null, diary_updated: true });

  f.advance(200000);
  const restarted = createCompanionService({ snapshot: async () => snapshot(), clock: () => f.now, generate: async () => assert.fail('A delivered event cannot call the model again.') });
  assert.equal((await restarted.presence(f.config, body)).pending_event_id, null);
  await publication(f, { id: 'delivered-project-reply', kind: 'refresh' }, restarted);
  assert.equal((await restarted.presence(f.config, body)).pending_event_id, null, 'a duplicate observer notification cannot replace the durable delivery state');
  assert.deepEqual(await restarted.proactive(f.config, { view_id: f.view, event_id: 'delivered-project-reply' }), { thread: null });
  assert.deepEqual(await restarted.proactive(f.config, { view_id: f.view, event_id: 'delivered-acknowledgement' }), { thread: null });
  assert.equal(f.calls.length, 1);
});

test('admitted sync inference cannot be claimed again from another service even if it is interrupted', { timeout: 5000 }, async t => {
  const started = Promise.withResolvers(), answer = Promise.withResolvers();
  const f = await fixture(t, { generate: async () => { started.resolve(); return answer.promise; } });
  t.after(() => { f.service.clear(f.config); answer.resolve({ ...reply }); });
  const other = createCompanionService({ snapshot: async () => snapshot(), clock: () => f.now, generate: async () => assert.fail('An admitted synchronization cannot run another model call.') });
  const openedAt = new Date(f.now).toISOString(), view = { view_id: f.view, visible: true, chatting: false, opened_at: openedAt };
  await presence(f, { opened_at: openedAt });
  await synchronized(f, 'interrupted-sync');
  assert.equal((await other.presence(f.config, view)).pending_event_id, 'interrupted-sync');
  const result = proactive(f, 'interrupted-sync').then(value => ({ value }), error => ({ error }));
  await started.promise;
  assert.deepEqual(await other.proactive(f.config, { view_id: f.view, event_id: 'interrupted-sync' }), { thread: null });
  await presence(f, { visible: false });
  answer.resolve({ ...reply });
  assert.equal((await result).error?.code, 'TASK_INTERRUPTED');
  const restarted = createCompanionService({ snapshot: async () => snapshot(), clock: () => f.now });
  assert.equal((await restarted.presence(f.config, view)).pending_event_id, null);
  assert.equal((await readCompanionHistory(f.config)).threads.length, 0);
  assert.equal(f.calls.length, 1);
});

test('opening a menu defers a new remark while allowing the admitted remark to finish', { timeout: 5000 }, async t => {
  const started = Promise.withResolvers(), answer = Promise.withResolvers();
  const f = await fixture(t, { generate: async (_config, { signal }) => { started.resolve(signal); return answer.promise; } });
  t.after(() => { f.service.clear(f.config); answer.resolve({ ...reply }); });
  await presence(f); await synchronized(f, 'before-menu');
  const result = proactive(f, 'before-menu');
  const signal = await started.promise;
  assert.equal((await presence(f, { chatting: true, cancel_proactive: false })).pending_event_id, null);
  assert.equal(signal.aborted, false);
  await synchronized(f, 'during-menu');
  answer.resolve({ ...reply });
  assert.ok((await result).thread);
  assert.equal((await presence(f, { chatting: true, cancel_proactive: false })).pending_event_id, null);
  assert.equal((await presence(f)).pending_event_id, 'during-menu');
});

test('chatting defers each synchronization remark without dropping a completion', async t => {
  const f = await fixture(t); await presence(f, { chatting: true });
  await synchronized(f, 'older'); f.change(1); await synchronized(f, 'newest');
  assert.equal((await presence(f, { chatting: true })).pending_event_id, null);
  assert.deepEqual(await proactive(f, 'newest'), { thread: null });
  assert.equal((await presence(f, { chatting: false })).pending_event_id, 'older');
  assert.ok((await proactive(f, 'older')).thread);
  assert.equal((await presence(f)).pending_event_id, 'newest');
  assert.ok((await proactive(f, 'newest')).thread); assert.equal(f.calls.length, 2);
});

test('a new diary publication can be acknowledged without any published project', async t => {
  const f = await fixture(t, { snapshot: async () => ({ ...snapshot(), projects: new Map() }) });
  await presence(f); await synchronized(f, 'empty-diary');
  assert.deepEqual(await proactive(f, 'empty-diary'), { thread: null, diary_updated: true });
  assert.deepEqual(await proactive(f, 'empty-diary'), { thread: null });
  assert.equal(f.calls.length, 0);
});

test('a deferred proactive claim reads the newest published day instead of its cached synchronization snapshot', async t => {
  const old = snapshot(), newest = snapshot(7);
  for (const value of old.projects.values()) {
    value.project.latest_date = '2026-11-06';
    for (const bubble of value.bubbles) { bubble.date = '2026-11-06'; bubble.id = `b:${value.project.id}@2026-11-06`; }
  }
  const staleFocus = newest.projects.get('alpha'); staleFocus.project.latest_date = '2026-11-06';
  for (const bubble of staleFocus.bubbles) { bubble.date = '2026-11-06'; bubble.id = 'b:alpha@2026-11-06'; }
  let published = old;
  const f = await fixture(t, { snapshot: async () => published });
  await presence(f, { chatting: true }); await synchronized(f, 'cached-yesterday');
  published = newest; await presence(f, { chatting: false });
  assert.ok((await proactive(f, 'cached-yesterday')).thread);
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].project.id, 'beta');
  assert.ok(f.calls[0].context.bubbles.every(bubble => bubble.date === '2026-11-07'));
  assert.ok(f.calls[0].context.bubbles.some(bubble => bubble.results.includes('beta verified result 7')));
  assert.equal(f.calls[0].context.speech_recency.latest_recorded_date, '2026-11-07');
  assert.equal(f.calls[0].context.speech_recency.is_current_diary_day, true);
});

test('hiding during a proactive claim freshness read prevents model admission', async t => {
  const entered = Promise.withResolvers(), loaded = Promise.withResolvers();
  const f = await fixture(t, { snapshot: async ({ calls, current }) => {
    if (calls === 3) { entered.resolve(); return loaded.promise; }
    return current;
  } });
  t.after(() => { f.service.clear(f.config); loaded.resolve(snapshot()); });
  await presence(f); await synchronized(f, 'before-freshness-read');
  const pending = proactive(f, 'before-freshness-read').then(value => ({ value }), error => ({ error }));
  await entered.promise; await presence(f, { visible: false }); loaded.resolve(snapshot(1));
  assert.equal((await pending).error?.code, 'TASK_INTERRUPTED'); assert.equal(f.calls.length, 0);
});

test('pausing a tab during proactive context loading defers the remark until it resumes', async t => {
  const entered = Promise.withResolvers();
  const loaded = Promise.withResolvers();
  const f = await fixture(t, { snapshot: async ({ calls, current }) => {
    if (calls === 3) {
      entered.resolve();
      return loaded.promise;
    }
    return current;
  } });
  t.after(() => loaded.resolve(snapshot()));
  const openedAt = new Date(f.now).toISOString();
  await presence(f, { opened_at: openedAt });
  await synchronized(f, 'refresh-before-tab-pauses');
  const claim = proactive(f, 'refresh-before-tab-pauses');
  await entered.promise;
  await presence(f, { opened_at: openedAt, visible: false, paused: true });
  loaded.resolve(snapshot(1));
  assert.deepEqual(await claim, { thread: null });
  assert.equal(f.calls.length, 0);

  assert.equal((await presence(f, { opened_at: openedAt })).pending_event_id, 'refresh-before-tab-pauses');
  assert.ok((await proactive(f, 'refresh-before-tab-pauses')).thread);
  assert.equal(f.calls.length, 1);
});

test('chat persists questions and answers, reuses handoff replies and preserves user text on model failure', async t => {
  let failed = false;
  const f = await fixture(t, { generate: async () => { if (failed) throw Object.assign(new Error('Synthetic model failure'), { code: 'COMPANION_MODEL_FAILED' }); return { ...reply, text: 'Please return to Codex to perform that task.', handoff_to_codex: true }; } });
  await presence(f, { chatting: true });
  const id = crypto.randomUUID(), body = { view_id: f.view, thread_id: id, request_id: id, text: 'Please implement a feature.', project_id: 'alpha' };
  const first = await f.service.chat(f.config, body);
  assert.equal(first.thread.messages.length, 2); assert.equal(first.handoff_to_codex, true);
  const retry = await f.service.chat(f.config, body);
  assert.equal(retry.handoff_to_codex, true); assert.equal(f.calls.length, 1);
  assert.deepEqual(await readThread(f.config, id), first.thread);
  failed = true;
  const failedId = crypto.randomUUID();
  await assert.rejects(f.service.chat(f.config, { ...body, thread_id: failedId, request_id: failedId, text: 'A question which must remain saved.' }), error => error.code === 'COMPANION_MODEL_FAILED' && error.thread_id === failedId);
  assert.deepEqual((await readThread(f.config, failedId)).messages.map(message => message.role), ['user']);
});

test('chat in a project-bound thread retrieves all projects and carries dates into global follow-ups', async t => {
  const sample = snapshot(), gamma = { id: 'gamma', project_id: 'gamma', name: 'Gamma', project_name: 'Gamma', members: ['fixture-source/gamma'], latest_date: '2026-11-07' };
  const gammaBubble = { ...structuredClone(sample.projects.get('alpha').bubbles[0]), id: 'b:gamma@2026-11-07', project_id: 'gamma', project_name: 'Gamma' };
  sample.projects.set('gamma', { project: gamma, bubbles: [gammaBubble], fingerprint: 'gamma' });
  for (const { project, bubbles } of sample.projects.values()) bubbles.push({ ...structuredClone(bubbles[0]), id: `b:${project.id}@2026-11-06`, date: '2026-11-06', results: [project.name + ' yesterday result'] });
  const f = await fixture(t, { snapshot: async () => sample }); await presence(f, { chatting: true });
  const initial = await saveProactiveThread(f.config, { id: crypto.randomUUID(), project: sample.projects.get('alpha').project, reply: { ...reply }, eventId: 'legacy-alpha-thread' });
  const firstId = crypto.randomUUID();
  await appendUserMessage(f.config, { threadId: initial.id, requestId: firstId, text: '昨天整体有哪些成果？', now: new Date('2026-11-07T08:30:00.000Z') });
  const followup = await f.service.chat(f.config, { view_id: f.view, thread_id: initial.id, request_id: crypto.randomUUID(), text: '我是说考虑所有项目呢', project_id: 'gamma' });
  assert.equal(followup.thread.project_id, 'alpha', 'the historical thread label is retained independently of read scope');
  const context = f.calls[0].context;
  assert.equal(f.calls[0].project, null); assert.equal(context.scope, 'all_published_projects');
  assert.equal(context.focus_project.id, 'gamma', 'current UI focus wins over the historical thread label');
  assert.deepEqual(context.projects.map(project => project.id), ['alpha', 'beta', 'gamma']);
  assert.deepEqual(context.date_selection.dates, ['2026-11-06']); assert.equal(context.date_selection.origin, 'conversation');
  assert.deepEqual(new Set(context.bubbles.map(bubble => bubble.project_id)), new Set(['alpha', 'beta', 'gamma']));
  assert.ok(context.bubbles.every(bubble => bubble.date === '2026-11-06'));
  assert.ok(context.bubbles.find(bubble => bubble.project_id === 'gamma').results.includes('Gamma yesterday result'));
});

test('service hands complete short-turn conversation history to the model budget owner', async t => {
  const f = await fixture(t); await presence(f, { chatting: true });
  let threadId = null;
  for (let index = 0; index < 12; index++) {
    const requestId = crypto.randomUUID(), saved = await appendUserMessage(f.config, { threadId, requestId, text: 'Short historical question ' + index });
    threadId = saved.thread.id;
    await appendAssistantMessage(f.config, { threadId, requestId, replyTo: saved.message.id, reply: { text: 'Short historical answer ' + index } });
  }
  await f.service.chat(f.config, { view_id: f.view, thread_id: threadId, request_id: crypto.randomUUID(), text: 'Continue our conversation.', project_id: null });
  assert.equal(f.calls[0].messages.length, 25);
  assert.equal(f.calls[0].messages[0].text, 'Short historical question 0');
  assert.equal(f.calls[0].messages.at(-1).text, 'Continue our conversation.');
});

test('hiding or clearing cancels in-flight replies and keeps an already saved user message', async t => {
  const started = Promise.withResolvers(), output = Promise.withResolvers();
  const f = await fixture(t, { generate: async () => { started.resolve(); return output.promise; } });
  await presence(f, { chatting: true });
  const id = crypto.randomUUID(), pending = f.service.chat(f.config, { view_id: f.view, thread_id: id, request_id: id, text: 'A pending question', project_id: null });
  await started.promise; f.service.clear(f.config); output.resolve({ ...reply });
  await assert.rejects(pending, { code: 'TASK_INTERRUPTED' });
  assert.deepEqual((await readThread(f.config, id)).messages.map(message => message.role), ['user']);
  const entered = Promise.withResolvers(), late = Promise.withResolvers();
  const proactiveFixture = await fixture(t, { generate: async () => { entered.resolve(); return late.promise; } });
  await presence(proactiveFixture); await synchronized(proactiveFixture, 'cancel-proactive');
  const speaking = proactive(proactiveFixture, 'cancel-proactive');
  await entered.promise; await presence(proactiveFixture, { visible: false }); late.resolve({ ...reply });
  await assert.rejects(speaking, { code: 'TASK_INTERRUPTED' });
  assert.equal((await readCompanionHistory(proactiveFixture.config)).threads.length, 0);
});

test('disabling the module aborts an in-flight model and preserves only its saved user message', { timeout: 5000 }, async t => {
  const started = Promise.withResolvers(), aborted = Promise.withResolvers(), output = Promise.withResolvers();
  const f = await fixture(t, { generate: async (_, input) => {
    input.signal.addEventListener('abort', () => { aborted.resolve(); output.resolve({ ...reply }); }, { once: true });
    started.resolve(); return output.promise;
  } });
  t.after(() => { f.service.clear(f.config); output.resolve({ ...reply }); });
  await presence(f, { chatting: true });
  const id = crypto.randomUUID();
  const result = f.service.chat(f.config, { view_id: f.view, thread_id: id, request_id: id, text: 'A question before disabling.', project_id: 'alpha' }).then(value => ({ value }), error => ({ error }));
  await started.promise;
  await atomicJson(path.join(f.config.dataRoot, 'preferences.json'), { schema_version: 1, companionEnabled: false });
  await aborted.promise;
  assert.equal((await result).error?.code, 'TASK_INTERRUPTED');
  assert.deepEqual((await readThread(f.config, id)).messages.map(message => message.role), ['user']);
  const before = f.calls.length;
  const afterDisable = crypto.randomUUID();
  await assert.rejects(f.service.chat(f.config, { view_id: f.view, thread_id: afterDisable, request_id: afterDisable, text: 'Do not start work after disabling.', project_id: null }), { code: 'EXTENSION_DISABLED' });
  assert.equal(f.calls.length, before);
});

test('a synchronization emitted by another service instance is ingested once by an already visible page', async t => {
  const f = await fixture(t); await presence(f, { opened_at: new Date(f.now - 1000).toISOString() });
  const emitter = createCompanionService({ snapshot: async () => snapshot(1), generate: async () => assert.fail('An event emitter without views must not run a model.'), availability: async () => ({ available: true }), clock: () => f.now });
  f.change(1);
  const event = { id: 'cross-service-sync', kind: 'refresh', origin: 'manual', publishedAt: new Date(f.now).toISOString() };
  await publication(f, event, emitter);
  assert.equal((await presence(f)).pending_event_id, event.id);
  assert.ok((await proactive(f, event.id)).thread);
  assert.equal(f.calls.length, 1);
  await publication(f, event, emitter);
  assert.equal((await presence(f)).pending_event_id, null);
  assert.deepEqual(await proactive(f, event.id), { thread: null });
  assert.equal(f.calls.length, 1);
});

test('hiding during asynchronous context loading prevents model admission', async t => {
  const entered = Promise.withResolvers(), loaded = Promise.withResolvers();
  const f = await fixture(t, { snapshot: async ({ calls, current }) => { if (calls === 2) { entered.resolve(); return loaded.promise; } return current; } });
  await presence(f, { chatting: true });
  const id = crypto.randomUUID();
  const pending = f.service.chat(f.config, { view_id: f.view, thread_id: id, request_id: id, text: 'A question before hiding.', project_id: 'alpha' }).then(value => ({ value }), error => ({ error }));
  await entered.promise; await presence(f, { visible: false }); loaded.resolve(snapshot());
  assert.equal((await pending).error?.code, 'COMPANION_NOT_VISIBLE');
  assert.equal(f.calls.length, 0);
});

test('out-of-order synchronization reads retain both events and use the newest published facts', async t => {
  const firstEntered = Promise.withResolvers(), secondEntered = Promise.withResolvers(), firstLoaded = Promise.withResolvers(), secondLoaded = Promise.withResolvers();
  const f = await fixture(t, { snapshot: async ({ calls, current }) => {
    if (calls === 2) { firstEntered.resolve(); return firstLoaded.promise; }
    if (calls === 3) { secondEntered.resolve(); return secondLoaded.promise; }
    return current;
  } });
  await presence(f);
  const older = synchronized(f, 'slow-older-sync'); await firstEntered.promise;
  f.advance(1);
  const newest = synchronized(f, 'fast-newer-sync'); await secondEntered.promise;
  secondLoaded.resolve(snapshot(2)); await newest;
  assert.equal((await presence(f)).pending_event_id, null, 'the first completion is still being prepared');
  firstLoaded.resolve(snapshot(1)); await older;
  f.change(2);
  assert.equal((await presence(f)).pending_event_id, 'slow-older-sync');
  assert.ok((await proactive(f, 'slow-older-sync')).thread);
  assert.equal((await presence(f)).pending_event_id, 'fast-newer-sync');
  assert.ok((await proactive(f, 'fast-newer-sync')).thread);
  assert.equal(f.calls.length, 2);
  assert.ok(f.calls.every(call => call.context.bubbles.some(bubble => bubble.results.includes('beta verified result 2'))));
});

test('simultaneous chat admission runs one model and keeps the busy question for retry', { timeout: 5000 }, async t => {
  const firstCheck = Promise.withResolvers(), bothChecks = Promise.withResolvers(), admission = Promise.withResolvers(), modelStarted = Promise.withResolvers(), answer = Promise.withResolvers();
  let checks = 0;
  const f = await fixture(t, { enabled: async () => {
    checks++;
    if (checks <= 2) { if (checks === 1) firstCheck.resolve(); else bothChecks.resolve(); return admission.promise; }
    return true;
  }, generate: async () => { modelStarted.resolve(); return answer.promise; } });
  t.after(() => { f.service.clear(f.config); admission.resolve(true); answer.resolve({ ...reply }); });
  await presence(f, { chatting: true });
  const firstId = crypto.randomUUID(), secondId = crypto.randomUUID();
  const ask = (id, text) => f.service.chat(f.config, { view_id: f.view, thread_id: id, request_id: id, text, project_id: 'alpha' }).then(value => ({ value }), error => ({ error }));
  const first = ask(firstId, 'First simultaneous question'); await firstCheck.promise;
  const second = ask(secondId, 'Second simultaneous question'); await bothChecks.promise;
  admission.resolve(true); await modelStarted.promise;
  assert.equal((await second).error?.code, 'COMPANION_BUSY');
  assert.equal(f.calls.length, 1);
  assert.deepEqual((await readThread(f.config, secondId)).messages.map(message => message.role), ['user']);
  answer.resolve({ ...reply });
  assert.equal((await first).value.thread.messages.length, 2);
});

test('first presence can claim same-process and separate-process events but showing again skips hidden-time completions', async t => {
  const f = await fixture(t), openedAt = new Date(f.now - 1000).toISOString();
  const emitter = createCompanionService({ snapshot: async () => snapshot(), generate: async () => assert.fail('The emitter has no visible page.'), availability: async () => ({ available: true }), clock: () => f.now });
  await synchronized(f, 'between-open-and-first-presence');
  f.advance(1);
  await publication(f, { id: 'also-before-first-presence', kind: 'refresh', origin: 'foreground' }, emitter);
  assert.equal((await presence(f, { opened_at: openedAt })).pending_event_id, 'between-open-and-first-presence');
  assert.ok((await proactive(f, 'between-open-and-first-presence')).thread);
  assert.equal((await presence(f, { opened_at: openedAt })).pending_event_id, 'also-before-first-presence');
  assert.ok((await proactive(f, 'also-before-first-presence')).thread);
  f.advance(1000); await presence(f, { visible: false });
  f.advance(1000); await publication(f, { id: 'while-pet-hidden', kind: 'refresh', origin: 'foreground' }, emitter);
  const hiddenAt = new Date(f.now).toISOString();
  f.advance(1000); assert.equal((await presence(f, { opened_at: openedAt })).pending_event_id, null);
  assert.deepEqual(await proactive(f, 'while-pet-hidden'), { thread: null });
  f.advance(1000); await publication(f, { id: 'recorded-after-show', kind: 'refresh', completedAt: hiddenAt }, emitter);
  assert.equal((await presence(f, { opened_at: openedAt })).pending_event_id, null);
  assert.equal(f.calls.length, 2);
  f.advance(1000); await publication(f, { id: 'after-showing-again', kind: 'refresh', origin: 'foreground' }, emitter);
  assert.equal((await presence(f, { opened_at: openedAt })).pending_event_id, 'after-showing-again');
  assert.ok((await proactive(f, 'after-showing-again')).thread); assert.equal(f.calls.length, 3);
});

test('requested speech focuses one project, stays transient and leaves synchronization speech pending', async t => {
  const f = await fixture(t); await presence(f);
  await synchronized(f, 'still-pending-after-requested-speech');
  await presence(f, { chatting: true });
  const requestId = crypto.randomUUID();
  const result = await f.service.say(f.config, { view_id: f.view, request_id: requestId });
  assert.equal(result.thread.id, requestId);
  assert.deepEqual(result.thread.messages.map(message => message.role), ['assistant']);
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].mode, 'proactive');
  assert.equal(f.calls[0].project.id, 'alpha');
  assert.ok(f.calls[0].context.bubbles.every(bubble => bubble.project_id === 'alpha'));
  assert.equal(f.calls[0].context.user_requested, true);
  assert.equal(Object.hasOwn(f.calls[0].context, 'sync_completed_at'), false);
  assert.deepEqual(await synchronizedConversations(f.config, f.config.dataRoot), []);
  assert.equal((await presence(f, { chatting: false })).pending_event_id, 'still-pending-after-requested-speech');
  assert.ok((await proactive(f, 'still-pending-after-requested-speech')).thread);
  assert.equal(f.calls.length, 2);
});

test('requested speech retries share inference and reuse saved output after service recreation', { timeout: 5000 }, async t => {
  const entered = Promise.withResolvers(), output = Promise.withResolvers();
  const f = await fixture(t, { generate: async () => { entered.resolve(); return output.promise; } });
  t.after(() => { f.service.clear(f.config); output.resolve({ ...reply }); });
  await presence(f, { chatting: true });
  const body = { view_id: f.view, request_id: crypto.randomUUID() };
  const first = f.service.say(f.config, body); await entered.promise;
  const repeated = f.service.say(f.config, body); output.resolve({ ...reply });
  const [one, two] = await Promise.all([first, repeated]);
  assert.deepEqual(one, two); assert.equal(f.calls.length, 1);
  assert.deepEqual(await f.service.say(f.config, body), one); assert.equal(f.calls.length, 1);
  const recreated = createCompanionService({ snapshot: async () => snapshot(), generate: async () => assert.fail('A saved requested reply must be reused after recreation.'), availability: async () => ({ available: true }) });
  const otherView = crypto.randomUUID();
  await recreated.presence(f.config, { view_id: otherView, visible: true, chatting: false, project_id: null });
  assert.deepEqual(await recreated.say(f.config, { ...body, view_id: otherView }), one);
});

test('failed requested speech can retry its request ID and no-project requests stay silent', async t => {
  let fail = true;
  const f = await fixture(t, { generate: async () => { if (fail) throw Object.assign(new Error('Synthetic failure'), { code: 'COMPANION_MODEL_FAILED' }); return { ...reply }; } });
  await presence(f);
  const body = { view_id: f.view, request_id: crypto.randomUUID() };
  await assert.rejects(f.service.say(f.config, body), { code: 'COMPANION_MODEL_FAILED' });
  assert.equal((await readCompanionHistory(f.config)).threads.length, 0);
  fail = false; assert.ok((await f.service.say(f.config, body)).thread); assert.equal(f.calls.length, 2);
  const empty = await fixture(t, { snapshot: async () => ({ ...snapshot(), projects: new Map() }) }); await presence(empty);
  assert.deepEqual(await empty.service.say(empty.config, { view_id: empty.view, request_id: crypto.randomUUID() }), { thread: null });
  assert.equal(empty.calls.length, 0);
});

test('requested speech obeys visibility, enabled, mutex and cancellation gates', { timeout: 5000 }, async t => {
  const entered = Promise.withResolvers(), output = Promise.withResolvers();
  const f = await fixture(t, { generate: async () => { entered.resolve(); return output.promise; } });
  t.after(() => { f.service.clear(f.config); output.resolve({ ...reply }); });
  const body = { view_id: f.view, request_id: crypto.randomUUID() };
  await assert.rejects(f.service.say(f.config, body), { code: 'COMPANION_NOT_VISIBLE' });
  await presence(f);
  await assert.rejects(f.service.say(f.config, { ...body, request_id: 'invalid' }), { code: 'COMPANION_INVALID_REQUEST' });
  const result = f.service.say(f.config, body).then(value => ({ value }), error => ({ error })); await entered.promise;
  await assert.rejects(f.service.say(f.config, { ...body, request_id: crypto.randomUUID() }), { code: 'COMPANION_BUSY' });
  assert.equal(f.calls.length, 1);
  await presence(f, { visible: false }); output.resolve({ ...reply });
  assert.equal((await result).error?.code, 'TASK_INTERRUPTED');
  assert.equal((await readCompanionHistory(f.config)).threads.length, 0);
  await presence(f);
  await atomicJson(path.join(f.config.dataRoot, 'preferences.json'), { schema_version: 1, companionEnabled: false });
  await assert.rejects(f.service.say(f.config, { ...body, request_id: crypto.randomUUID() }), { code: 'EXTENSION_DISABLED' });
  assert.equal(f.calls.length, 1);
});

test('HTTP enable and origin gates run before companion handlers and preserve saved conversation data', async t => {
  const f = await fixture(t); let enabled = false, handled = 0, invalidations = 0;
  const saved = await appendUserMessage(f.config, { requestId: crypto.randomUUID(), text: 'A retained synthetic interaction.' });
  const feature = { ...companion, assets: [], http: companion.http.map(route => ({ ...route, handler: async () => { handled++; return { safe: true }; } })) };
  const config = { ...f.config, workspaceRoot, scriptsRoot, host: '127.0.0.1', port: 0, syncIntervalMs: 0, featureModules: [feature], agentModule: { id: 'fixture-agent' } };
  const server = await startServer(config, { openBrowser: false, update: false, api: { getStatus: async () => ({ state: 'idle' }), readDays: async () => ({ days: [], projects: [] }), readPreferences: async () => ({ companionEnabled: enabled }), invalidatePublicationStatus: () => invalidations++ } });
  const post = async (origin, action = 'chat') => { const response = await fetch(server.url + '/api/companion/' + action, { method: 'POST', headers: { Origin: origin || server.url, 'Content-Type': 'application/json' }, body: '{}' }); await response.text(); return response; };
  try {
    assert.deepEqual(await fetch(server.url + '/api/companion/history').then(response => response.json()), { enabled: false, viewOnly: false });
    assert.equal((await post()).status, 403); assert.equal((await post(null, 'say')).status, 403); assert.equal(handled, 0);
    enabled = true; assert.equal((await post('https://untrusted.example')).status, 403); assert.equal((await post('https://untrusted.example', 'say')).status, 403); assert.equal(handled, 0);
    assert.equal((await post()).status, 200); assert.equal(handled, 1);
    assert.equal((await post(null, 'say')).status, 200); assert.equal(handled, 2);
    assert.equal(invalidations, 2, 'write routes still invalidate by default');
    enabled = false; assert.equal((await post()).status, 403); assert.equal((await post(null, 'say')).status, 403); assert.equal(handled, 2);
    assert.deepEqual(await readThread(f.config, saved.thread.id), saved.thread);
  } finally { await server.requestShutdown(); await server.close(); }
});

test('automatic companion polling and remarks leave the HTTP publication cache current', async t => {
  const f = await fixture(t);
  let invalidations = 0;
  const feature = { ...companion, assets: [], http: companion.http.filter(route => route.path.endsWith('/presence') || route.path.endsWith('/proactive')).map(route => ({
    ...route,
    handler: ({ config, body }) => f.service[route.path.split('/').at(-1)](config, body),
  })) };
  const config = { ...f.config, workspaceRoot, scriptsRoot, host: '127.0.0.1', port: 0, syncIntervalMs: 0, featureModules: [feature], agentModule: { id: 'fixture-agent' } };
  const server = await startServer(config, { openBrowser: false, api: {
    readPreferences: async () => ({ companionEnabled: true }),
    invalidatePublicationStatus: () => invalidations++,
  } });
  const post = async (action, body) => {
    const response = await fetch(`${server.url}/api/companion/${action}`, { method: 'POST', headers: { Origin: server.url, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(response.status, 200);
    return response.json();
  };
  const heartbeat = () => post('presence', { view_id: f.view, visible: true, chatting: false });
  try {
    for (let i = 0; i < 24; i++) {
      assert.deepEqual(await heartbeat(), { owner: true, pending_event_id: null });
      f.advance(2500);
    }
    assert.equal(invalidations, 0, 'idle heartbeats do not trigger publication verification');
    assert.equal(f.snapshots, 1, 'idle heartbeats share the initial diary snapshot');
    assert.equal(f.calls.length, 0, 'idle heartbeats never invoke the model');

    f.change(2);
    const eventId = crypto.randomUUID();
    await synchronized(f, eventId);
    assert.equal((await heartbeat()).pending_event_id, eventId);
    assert.ok((await post('proactive', { view_id: f.view, event_id: eventId })).thread);
    assert.equal((await heartbeat()).pending_event_id, null);
    assert.equal(f.calls.length, 1);
    assert.equal(invalidations, 0, 'automatic speech only changes companion data');
  } finally { await server.requestShutdown(); await server.close(); }
});
