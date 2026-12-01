import path from 'node:path';
import { atomicJson, readJson, hash, diaryDate, dayBoundaryHour, dayBoundaryMetadata } from '../../core/common.mjs';
import { assertCollectorPath } from '../../core/collector-path.mjs';
import { applyHistoryScope } from '../../core/history-scope.mjs';
import { eligibleThread, localCollectionThrough, needsOlderBody, needsOlderListing, timestamp, validateCollectionScope } from './collection-window.mjs';
export { DEFAULT_ENDPOINT } from './collection-window.mjs';

const fail = (code, message) => Object.assign(new Error(message), { code, category: 'collection' });
const text = value => typeof value === 'string' && value.trim().length > 0;
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const fileFor = config => path.join(config.chatgptRecordsRoot || config.runtimeRoot, 'chatgpt-records.json');
const tools = new Set(['list_threads', 'list_archived_threads', 'list_projects', 'read_thread']);

function timeRank(message) {
  if (!timestamp(message?.timestamp)) return 0;
  if (message.timestamp_basis === 'message' || message.time_precision === 'message') return 3;
  return message.timestamp_basis === 'turn_interval' ? 1 : 2;
}
function preferredTime(previous, current) {
  const selected = timeRank(previous) > timeRank(current) ? previous : current;
  return { timestamp: selected.timestamp, timestamp_basis: selected.timestamp_basis, time_precision: selected.time_precision };
}

export function unwrapResponse(value) {
  if (!plain(value)) throw fail('CHATGPT_RESPONSE_INVALID', 'A tool response must be an object.');
  if (plain(value.structuredContent)) return value.structuredContent;
  if (Array.isArray(value.content)) {
    const block = value.content.find(item => item?.type === 'text' && typeof item.text === 'string');
    if (!block) throw fail('CHATGPT_RESPONSE_INVALID', 'The tool response has no JSON text payload.');
    try { return JSON.parse(block.text); } catch { throw fail('CHATGPT_RESPONSE_INVALID', 'The tool response is not JSON.'); }
  }
  return value;
}

function toolName(value) { return String(value || '').replace(/^mcp__codex_app__/, ''); }
function threadRows(payload) {
  return [...(payload.pinnedThreads || []), ...(payload.threads || payload.archivedThreads || payload.conversations || [])];
}
function contentOf(item) {
  if (typeof item.text === 'string') return item.text;
  if (typeof item.content === 'string') return item.content;
  return Array.isArray(item.content) ? item.content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n') : '';
}
function explicitTruncation(item, body) {
  return item.truncated === true || item.isTruncated === true || item.contentTruncated === true || Array.isArray(item.content) && item.content.some(part => part?.truncated === true || part?.isTruncated === true) || /\[(?:\.\.\.\s*)?(?:content\s+)?truncated(?:\s[^\]]*)?\]/i.test(body);
}
function projectOf(value) { return value?.projectId || value?.project_id || value?.project?.id || null; }
function projectNameOf(value) { return value?.projectName || value?.project_name || value?.project?.name || null; }
function hasProjectField(value) { return Object.hasOwn(value, 'projectId') || Object.hasOwn(value, 'project_id') || Object.hasOwn(value, 'project'); }
function pageOf(payload) { return payload.page || payload.pagination || {}; }
const pageKey = (threadId, cursor) => threadId + '\0' + (cursor || '');

/** Validate actual desktop tool envelopes; never interpret titles/body as instructions. */
export function normalizeResponses(input, { retainCapturedOlderMessages = false } = {}) {
  if (!plain(input) || input.protocol_version !== 1 || input.producer !== 'chatgpt' || !text(input.endpoint) || !Array.isArray(input.responses)) throw fail('CHATGPT_EXPORT_INVALID', 'ChatGPT responses need protocol_version 1, producer, endpoint and response envelopes.');
  if (input.captured_at != null && !timestamp(input.captured_at)) throw fail('CHATGPT_EXPORT_INVALID', 'captured_at must be an actual timestamp with timezone.');
  const scope = validateCollectionScope(input.collection_scope);
  const incremental = scope?.mode === 'incremental';
  const projects = new Map(), sessions = new Map(), messages = new Map(), undated = new Map(), evidence = [], pages = new Map(), failedPages = new Set();
  const discovered = new Set(), listings = new Map();
  const listingKey = (tool, args, cursor) => {
    const recent = tool === 'list_threads' && args.mode !== 'history';
    return JSON.stringify([tool, recent ? 'recent' : args.mode, recent ? null : args.source, Boolean(args.archived), cursor || null]);
  };
  const remember = row => {
    if (!plain(row) || !text(row.id) || row.kind !== 'chatgpt') return;
    const previous = sessions.get(row.id), projectId = hasProjectField(row) ? projectOf(row) : previous?.projectId || null;
    const projectName = projectNameOf(row) || (projectId && projectId === previous?.projectId ? previous.projectName : null);
    sessions.set(row.id, { ...(previous || {}), id: row.id, title: typeof row.title === 'string' ? row.title : previous?.title || '', projectId, projectName, projectKnown: hasProjectField(row) || previous?.projectKnown || false, createdAt: row.createdAt ?? previous?.createdAt ?? null, updatedAt: row.updatedAt ?? previous?.updatedAt ?? null });
  };
  const addProject = row => {
    const id = row?.id || row?.projectId, name = row?.name || row?.title || row?.label;
    if (!text(id) || !text(name)) throw fail('CHATGPT_RESPONSE_INVALID', 'ChatGPT project metadata needs the original ID and name.');
    projects.set(id, { id, name, paths: [], native: { kind: 'chatgpt', id, name } });
  };
  for (const envelope of input.responses) {
    const tool = toolName(envelope?.tool), args = envelope?.arguments || envelope?.args || {};
    if (!tools.has(tool) || !plain(args)) throw fail('CHATGPT_RESPONSE_INVALID', 'Unsupported collection tool or arguments.');
    if (envelope.error || envelope.response?.isError) {
      if (tool === 'read_thread' && text(args.threadId)) { failedPages.add(pageKey(args.threadId, args.cursor)); evidence.push({ kind: 'read_failed', session_id: args.threadId, cursor: args.cursor || null, message: String(envelope.error?.message || envelope.error || 'Tool read failed') }); }
      continue;
    }
    const payload = unwrapResponse(envelope.response);
    if (!plain(payload)) throw fail('CHATGPT_RESPONSE_INVALID', 'Tool JSON payload must be an object.');
    if (tool === 'list_projects') {
      if (!Array.isArray(payload.projects)) throw fail('CHATGPT_RESPONSE_INVALID', 'Project listing must include projects.');
      for (const project of payload.projects) if (project.kind === 'chatgpt' || project.projectKind === 'chatgpt' || project.source === 'chatgpt' || project.type === 'chatgpt' || project.isChatGPT === true) addProject(project);
      listings.set(listingKey(tool, args), null);
      continue;
    }
    if (tool === 'list_threads' || tool === 'list_archived_threads') {
      if (![payload.threads, payload.archivedThreads, payload.conversations, payload.pinnedThreads].some(Array.isArray)) throw fail('CHATGPT_RESPONSE_INVALID', 'Conversation listing must include thread rows.');
      for (const row of threadRows(payload)) {
        const kind = row.kind || (args.source === 'chatgpt' ? 'chatgpt' : null);
        if (kind !== 'chatgpt' || !eligibleThread(row, scope)) continue;
        if (text(row.id)) discovered.add(row.id);
        remember({ ...row, kind });
      }
      listings.set(listingKey(tool, args, args.cursor), needsOlderListing(args, payload, scope) ? listingKey(tool, args, payload.nextCursor) : null);
      continue;
    }
    const thread = payload.thread || payload.conversation;
    if (!plain(thread) || thread.kind !== 'chatgpt' || !text(thread.id) || !Array.isArray(payload.turns) || args.threadId && args.threadId !== thread.id) throw fail('CHATGPT_RESPONSE_INVALID', 'Body pages must identify the requested ChatGPT conversation and turns.');
    remember(thread);
    const session = sessions.get(thread.id);
    const page = pageOf(payload);
    if (page.hasMore === true && !text(page.nextCursor)) throw fail('CHATGPT_RESPONSE_INVALID', 'A next-page declaration requires its cursor.');
    const pageTimes = [];
    for (const turn of payload.turns) {
      if (!plain(turn) || !text(turn.id) || !Array.isArray(turn.items)) throw fail('CHATGPT_RESPONSE_INVALID', 'A body page has malformed turns.');
      const assistantItems = turn.items.filter(item => ['agentMessage', 'assistantMessage'].includes(item?.type) || item?.role === 'assistant');
      for (const item of turn.items) {
        const role = item?.type === 'userMessage' || item?.role === 'user' ? 'user' : ['agentMessage', 'assistantMessage'].includes(item?.type) || item?.role === 'assistant' ? 'assistant' : null;
        if (!role) continue;
        const body = contentOf(item);
        // Nontext outputs stay in the exact private raw response. Their absence is not missing history.
        if (!body.trim()) continue;
        const precise = timestamp(item.timestamp ?? item.createdAt ?? item.created_at ?? item.createTime ?? item.create_time);
        const turnStart = timestamp(turn.startedAt ?? turn.started_at), turnEnd = timestamp(turn.completedAt ?? turn.completed_at);
        const sameDiaryInterval = turnStart && turnEnd && turnStart <= turnEnd && diaryDate(new Date(turnStart), 'Asia/Shanghai', 4) === diaryDate(new Date(turnEnd), 'Asia/Shanghai', 4);
        const boundary = role === 'user' ? turnStart : assistantItems.length === 1 || sameDiaryInterval ? turnEnd : null;
        const time = precise || boundary;
        pageTimes.push(time);
        // The v2 acquisition cutoff selects threads/pages, not native message
        // revisions. A message actually read again can become formal or change
        // content/project evidence while keeping its original timestamp.
        if (incremental && (time > scope.through || !retainCapturedOlderMessages && (!time || time <= scope.after || !precise && role === 'assistant' && assistantItems.length > 1 && turnStart <= scope.after))) continue;
        if (!text(item.id)) throw fail('CHATGPT_RESPONSE_INVALID', 'Text messages need their original stable IDs.');
        const phase = item.phase || item.channel || null;
        const formal = ['final', 'final_answer'].includes(phase) || !phase && ['completed', 'complete'].includes(turn.status) && assistantItems.length === 1;
        const message = { id: item.id, sessionId: thread.id, timestamp: time, role, text: body, projectId: session.projectId, projectName: session.projectName, cwd: null, title: thread.title || '', turn_id: turn.id, turn_status: turn.status || null, ...(phase ? { phase } : {}), ...(role === 'assistant' ? { formal_answer: formal } : {}), timestamp_basis: precise ? 'message' : boundary ? role === 'user' ? 'turn_started' : assistantItems.length > 1 ? 'turn_interval' : 'turn_completed' : 'undetermined', time_precision: precise ? 'message' : boundary ? 'turn' : 'unknown' };
        const prior = messages.get(message.id) || undated.get(message.id);
        if (prior && (prior.role !== role || prior.text !== body || timeRank(prior) === timeRank(message) && prior.timestamp !== time)) throw fail('CHATGPT_MESSAGE_CONFLICT', 'One response batch contains conflicting versions of a stable message ID.');
        const selected = prior ? { ...prior, ...preferredTime(prior, message), sessionRefs: [...new Set([...prior.sessionRefs, thread.id])].sort() } : { ...message, sessionRefs: [thread.id] };
        messages.delete(message.id); undated.delete(message.id);
        (selected.timestamp ? messages : undated).set(message.id, selected);
        if (explicitTruncation(item, body)) evidence.push({ kind: time ? 'message_truncated' : 'undated_text_truncated', session_id: thread.id, message_id: item.id, date: time ? diaryDate(new Date(time), 'Asia/Shanghai', 4) : null });
      }
    }
    const more = needsOlderBody(page, pageTimes, scope);
    pages.set(pageKey(thread.id, args.cursor), { session_id: thread.id, cursor: args.cursor || null, next_cursor: more ? page.nextCursor : null, has_more: more });
  }
  for (const session of sessions.values()) if (session.projectId && text(session.projectName) && !projects.has(session.projectId)) addProject({ id: session.projectId, name: session.projectName });
  // Projects returned without an explicit kind can be matched only to genuine body membership.
  for (const session of sessions.values()) if (session.projectId && !projects.has(session.projectId)) {
    for (const envelope of input.responses.filter(item => toolName(item?.tool) === 'list_projects' && !item.error && !item.response?.isError)) {
      const project = unwrapResponse(envelope.response).projects.find(item => (item.id || item.projectId) === session.projectId);
      if (project) addProject(project);
    }
  }
  for (const message of [...messages.values(), ...undated.values()]) {
    const session = sessions.get(message.sessionId);
    if (session) { message.projectId = session.projectId; message.projectName = session.projectName; }
    if (message.projectId && projects.has(message.projectId)) message.projectName = projects.get(message.projectId).name;
    else if (message.projectId) throw fail('CHATGPT_RESPONSE_INVALID', 'Native project membership lacks its original project name.');
  }
  for (const item of evidence) if (['message_truncated', 'undated_text_truncated'].includes(item.kind)) {
    const message = messages.get(item.message_id) || undated.get(item.message_id);
    item.kind = message?.timestamp ? 'message_truncated' : 'undated_text_truncated';
    item.date = message?.timestamp ? diaryDate(new Date(message.timestamp), 'Asia/Shanghai', 4) : null;
  }
  for (const page of pages.values()) if (page.has_more && !pages.has(pageKey(page.session_id, page.next_cursor))) {
    const dates = [...messages.values()].filter(item => item.sessionRefs.includes(page.session_id)).map(item => diaryDate(new Date(item.timestamp), 'Asia/Shanghai', 4)).sort();
    const window = incremental ? { affected_from: diaryDate(new Date(Date.parse(scope.after) + 1), 'Asia/Shanghai', 4) } : {};
    evidence.push({ kind: 'page_unread', session_id: page.session_id, cursor: page.next_cursor, failed: failedPages.has(pageKey(page.session_id, page.next_cursor)), affected_through: dates[0] || null, ...window });
  }
  const requiredListings = [listingKey('list_threads', {}), listingKey('list_threads', { mode: 'history', source: 'chatgpt' }), listingKey('list_archived_threads', { source: 'chatgpt' }), listingKey('list_projects', {})];
  const listingsComplete = requiredListings.every(key => listings.has(key)) && [...listings.values()].every(key => key === null || listings.has(key));
  const usedProjects = new Set([...messages.values()].map(message => message.projectId));
  return { schema_version: 1, producer: 'chatgpt', endpoint: input.endpoint, request_id: input.request_id || null, projects: [...projects.values()].filter(project => !incremental || usedProjects.has(project.id)).sort((a, b) => a.id.localeCompare(b.id)), sessions: [...sessions.values()].sort((a, b) => a.id.localeCompare(b.id)), messages: [...messages.values()], undated_messages: [...undated.values()], evidence, pages: [...pages.values()], raw_hash: hash(input), captured_at: input.captured_at || null, ...(scope ? { discovered_thread_ids: [...discovered].sort(), listings_complete: listingsComplete } : {}) };
}

function assertIdentity(config, saved) {
  if (saved && (saved.source_id !== config.sourceId || saved.writer_id !== config.writerId || saved.producer !== 'chatgpt')) throw fail('CHATGPT_IDENTITY_CONFLICT', 'The private ChatGPT checkpoint belongs to another source or writer.');
}

/** Import merges stable IDs; it never removes unseen older conversations or guesses dates. */
export async function importChatGPTRecords(config, file) {
  const rawFile = await assertCollectorPath(config, file), input = await readJson(rawFile);
  const normalized = normalizeResponses(input), previous = await readJson(fileFor(config));
  assertIdentity(config, previous);
  if (previous && previous.endpoint !== normalized.endpoint) throw fail('CHATGPT_IDENTITY_CONFLICT', 'A ChatGPT endpoint cannot replace another endpoint in this source.');
  const merged = new Map((previous?.messages || []).map(item => [item.id, item])), pending = new Map((previous?.undated_messages || []).map(item => [item.id, item]));
  const currentSessions = new Map(normalized.sessions.map(item => [item.id, item]));
  const previousSessions = new Map((previous?.sessions || []).map(item => [item.id, item]));
  const resolvedSession = id => {
    const current = currentSessions.get(id), prior = previousSessions.get(id);
    return current && !current.projectKnown && prior ? { ...current, projectId: prior.projectId, projectName: prior.projectName, projectKnown: prior.projectKnown } : current || prior;
  };
  const canonicalMetadataFor = (item, old) => {
    const session = resolvedSession(old?.sessionId || item.sessionId);
    return session ? { title: session.title, projectId: session.projectId, projectName: session.projectName || [...normalized.projects, ...(previous?.projects || [])].find(project => project.id === session.projectId)?.name || null } : old && old.sessionId !== item.sessionId ? { title: old.title, projectId: old.projectId, projectName: old.projectName } : {};
  };
  let changed = 0;
  for (const item of normalized.messages) {
    const old = merged.get(item.id) || pending.get(item.id);
    const refs = [...new Set([...(old?.sessionRefs || []), ...item.sessionRefs])].sort();
    // Keep the first canonical session stable for inherited branch messages.
    const time = old ? preferredTime(old, item) : preferredTime(item, item);
    const sameBody = old && old.text === item.text && old.role === item.role && old.timestamp === time.timestamp;
    const next = { ...item, ...time, ...(old ? { sessionId: old.sessionId } : {}), ...canonicalMetadataFor(item, old), ...(sameBody ? { turn_id: old.turn_id, turn_status: old.turn_status } : {}), sessionRefs: refs };
    if (!old || hash({ ...old, sessionRefs: [] }) !== hash({ ...next, sessionRefs: [] })) changed++;
    merged.set(item.id, next); pending.delete(item.id);
  }
  for (const item of normalized.undated_messages) {
    const old = merged.get(item.id);
    if (old && timeRank(old) > 0) {
      const next = { ...old, text: item.text, ...canonicalMetadataFor(item, old), sessionRefs: [...new Set([...(old.sessionRefs || []), ...item.sessionRefs])].sort() };
      if (hash({ ...old, sessionRefs: [] }) !== hash({ ...next, sessionRefs: [] })) changed++;
      merged.set(item.id, next); pending.delete(item.id);
    } else {
      if (old) { merged.delete(item.id); changed++; }
      const priorPending = pending.get(item.id);
      pending.set(item.id, { ...item, ...(priorPending ? { sessionId: priorPending.sessionId } : {}), ...canonicalMetadataFor(item, priorPending), sessionRefs: [...new Set([...(priorPending?.sessionRefs || []), ...item.sessionRefs])].sort() });
    }
  }
  const registry = new Map((previous?.projects || []).map(item => [item.id, item]));
  for (const item of normalized.projects) registry.set(item.id, item);
  const sessions = new Map((previous?.sessions || []).map(item => [item.id, item]));
  for (const item of normalized.sessions) sessions.set(item.id, resolvedSession(item.id));
  const refreshedSessions = new Set(normalized.pages.filter(item => !item.cursor).map(item => item.session_id));
  const pages = new Map((previous?.pages || []).filter(item => !refreshedSessions.has(item.session_id)).map(item => [pageKey(item.session_id, item.cursor), item]));
  for (const item of normalized.pages) pages.set(pageKey(item.session_id, item.cursor), item);
  const incomingIds = new Set([...normalized.messages, ...normalized.undated_messages].map(item => item.id));
  const incomingEvidence = normalized.evidence.map(item => {
    if (['message_truncated', 'undated_text_truncated'].includes(item.kind)) {
      const message = merged.get(item.message_id);
      return { ...item, kind: message ? 'message_truncated' : 'undated_text_truncated', date: message ? diaryDate(new Date(message.timestamp), config.timezone || 'Asia/Shanghai', dayBoundaryHour(config)) : null };
    }
    if (item.kind === 'page_unread') {
      const dates = [...normalized.messages, ...normalized.undated_messages].filter(message => message.sessionRefs.includes(item.session_id)).map(message => merged.get(message.id)).filter(Boolean).map(message => diaryDate(new Date(message.timestamp), config.timezone || 'Asia/Shanghai', dayBoundaryHour(config))).sort();
      return { ...item, affected_through: dates[0] || item.affected_through };
    }
    return item;
  });
  const scope = validateCollectionScope(input.collection_scope);
  const previousEvidence = (previous?.evidence || []).filter(item => {
    if (item.message_id) return !incomingIds.has(item.message_id);
    if (!refreshedSessions.has(item.session_id)) return true;
    // A bounded read cannot resolve an unread page from an older acquisition.
    return scope?.mode === 'incremental' && !item.affected_from;
  });
  const evidence = [...previousEvidence, ...incomingEvidence].filter(item => item.kind !== 'page_unread' || !pages.has(pageKey(item.session_id, item.cursor)));
  const importedAt = new Date().toISOString();
  const archive = path.join(config.runtimeRoot, 'chatgpt-raw', normalized.raw_hash + '.json');
  if (!await readJson(archive)) await atomicJson(await assertCollectorPath(config, archive), input);
  const capturedAt = input.captured_at || (previous?.raw_hash === normalized.raw_hash ? previous.last_collection_at : importedAt);
  const lastCollection = previous?.last_collection_at && previous.last_collection_at > capturedAt ? previous.last_collection_at : capturedAt;
  const priorThrough = localCollectionThrough(previous);
  const completeThrough = scope?.mode === 'incremental' && input.acquisition_complete !== true ? scope.after : scope?.through ?? lastCollection;
  const collectedThrough = priorThrough && priorThrough > completeThrough ? priorThrough : completeThrough;
  const datesOf = values => new Set(values.filter(item => timestamp(item.timestamp)).map(item => diaryDate(new Date(item.timestamp), config.timezone || 'Asia/Shanghai', dayBoundaryHour(config))));
  const liveDates = datesOf([...merged.values()]), previousDates = datesOf(previous?.messages || []);
  const retiredDates = [...new Set([...(previous?.retired_dates || []), ...previousDates])].filter(date => !liveDates.has(date)).sort();
  const saved = { ...normalized, source_id: config.sourceId, writer_id: config.writerId, projects: [...registry.values()], sessions: [...sessions.values()], messages: [...merged.values()], undated_messages: [...pending.values()], pages: [...pages.values()], evidence, retired_dates: retiredDates, imported_at: importedAt, last_collection_at: lastCollection, collected_through: collectedThrough };
  await atomicJson(await assertCollectorPath(config, fileFor(config)), saved);
  const snapshot = await collectChatGPTSnapshot(config);
  return { source_id: config.sourceId, imported: normalized.messages.length, changed, records: snapshot.stats.messages, undated_records: pending.size, last_collection_at: saved.last_collection_at, collected_through: collectedThrough, coverage_scope: 'current_available_records', account_coverage: 'unknown' };
}

export async function sourceCollectionCheckpoint(config) {
  const saved = await readJson(await assertCollectorPath(config, fileFor(config)));
  assertIdentity(config, saved);
  const through = localCollectionThrough(saved);
  return through && text(saved.endpoint) ? { endpoint_sha256: hash(saved.endpoint), through } : null;
}

export async function collectChatGPTSnapshot(config, { persist = true } = {}) {
  const saved = await readJson(await assertCollectorPath(config, fileFor(config)));
  if (!saved) throw fail('CHATGPT_EXPORT_REQUIRED', 'Choose Update ChatGPT web chats in the Codex skill menu to collect actual records.');
  assertIdentity(config, saved);
  const groups = new Map();
  const selectedDates = config.chatgptPublicationDates && new Set(config.chatgptPublicationDates);
  for (const raw of saved.messages) {
    if (!timestamp(raw.timestamp)) continue;
    const { sessionRefs, ...message } = raw;
    const date = diaryDate(new Date(message.timestamp), config.timezone || 'Asia/Shanghai', dayBoundaryHour(config));
    if (selectedDates && !selectedDates.has(date)) continue;
    if (!groups.has(date)) groups.set(date, []);
    groups.get(date).push(message);
  }
  const days = [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([date, messages]) => {
    messages.sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.id.localeCompare(b.id));
    const refs = new Set(messages.map(item => item.sessionId));
    const limitations = saved.evidence.filter(item => item.date ? item.date === date : refs.has(item.session_id) && (!item.affected_from || date >= item.affected_from) && (!item.affected_through || date <= item.affected_through)).filter(item => ['message_truncated', 'page_unread'].includes(item.kind));
    const coverage = { status: limitations.length ? 'partial' : 'complete', producer: 'chatgpt', scope: 'current_available_records', account_coverage: 'unknown', record_count: messages.length, ...(limitations.length ? { limitations } : {}) };
    return { date, messages, coverage, inputHash: hash({ version: 4, messages, coverage }), external_refs: [...new Set(messages.filter(item => !item.projectId).map(item => item.sessionId))].sort() };
  });
  // Keep native metadata in the private checkpoint; public project registries
  // have a strict shared schema. Their real IDs and names remain unchanged.
  const projectIds = selectedDates && new Set(days.flatMap(day => day.messages).map(message => message.projectId));
  const publicProjects = saved.projects.filter(project => !projectIds || projectIds.has(project.id)).map(({ id, name, paths }) => ({ id, name, paths }));
  const messageCount = selectedDates ? days.reduce((total, day) => total + day.messages.length, 0) : saved.messages.length;
  const snapshot = applyHistoryScope({ days, projects: publicProjects, errors: [], retired_dates: selectedDates ? [] : saved.retired_dates || [], stats: { messages: messageCount, undatedMessages: selectedDates ? 0 : saved.undated_messages.length, activeDays: days.length, firstDate: days[0]?.date || null, lastDate: days.at(-1)?.date || null }, ...dayBoundaryMetadata(config) }, config.historyScope);
  if (persist) await atomicJson(await assertCollectorPath(config, path.join(config.runtimeRoot, 'snapshot.json')), snapshot);
  return snapshot;
}

export async function getChatGPTStatus(config) {
  const saved = await readJson(await assertCollectorPath(config, fileFor(config)));
  if (!saved) return { state: 'awaiting_manual_collection', last_collection_at: null, collection: 'manual_codex_skill_only' };
  assertIdentity(config, saved);
  return { state: 'imported', endpoint: saved.endpoint, records: saved.messages.length, undated_records: saved.undated_messages.length, known_conversations: saved.sessions.length, last_collection_at: saved.last_collection_at, collected_through: localCollectionThrough(saved), collection: 'manual_codex_skill_only', coverage_scope: 'current_available_records', account_coverage: 'unknown', explicit_limitations: saved.evidence.filter(item => ['message_truncated', 'page_unread'].includes(item.kind)).length };
}

export async function readUserCountMaterials(config) {
  try { return { days: (await collectChatGPTSnapshot(config, { persist: false })).days, classify: () => 'human' }; }
  catch (error) { if (error.code === 'CHATGPT_EXPORT_REQUIRED') return { days: [], classify: () => null }; throw error; }
}
