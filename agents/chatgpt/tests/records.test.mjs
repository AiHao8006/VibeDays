import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot, readJson, hash } from '../../../core/common.mjs';
import { normalizeHistoryScope } from '../../../core/history-scope.mjs';
import { normalizeResponses, importChatGPTRecords, collectChatGPTSnapshot, getChatGPTStatus, readUserCountMaterials } from '../records.mjs';
import adapter from '../index.mjs';
import { prepareCollectionRequest, importCollectionResponses, publishPendingCollection } from '../commands.mjs';
import { runUpdate } from '../../../core/engine.mjs';
import { capturePublishedSource, prepareSourcePacket, publishSource, validateSourcePacket } from '../../../core/source-packet.mjs';
import { planPublication, scopedPublicationDependencies } from '../publication-window.mjs';
import { configureRecordsSettings } from '../../../app/records-settings.mjs';
import { safeMessage } from '../../../core/records/privacy.mjs';

const response = payload => ({ content: [{ type: 'text', text: JSON.stringify(payload) }] });
const turn = (id, at, body = 'Synthetic user request', extra = {}) => ({ id: 'turn-' + id, status: 'completed', startedAt: at, completedAt: at, items: [{ type: 'userMessage', id, content: [{ type: 'text', text: body }] }], ...extra });
const page = (id, turns, extra = {}) => ({ tool: 'read_thread', arguments: { threadId: id }, response: response({ thread: { id, kind: 'chatgpt', title: 'Synthetic chat', createdAt: 1 }, page: { order: 'newest_first', hasMore: false, nextCursor: null }, turns, ...extra }) });
const bundle = (...responses) => ({ protocol_version: 1, producer: 'chatgpt', endpoint: 'chatgpt:synthetic', responses });
async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'chatgpt-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = { workspaceRoot: root, scriptsRoot: path.join(root, 'Scripts'), runtimeRoot: path.join(root, 'runtime'), sourceId: 'chatgpt-fixture', sourceKind: 'chatgpt', writerId: 'fixture-writer', timezone: 'Asia/Shanghai', dayBoundaryHour: 4 };
  const file = path.join(root, 'records.json');
  return { root, config, file, async import(input) { await fs.writeFile(file, JSON.stringify(input)); return importChatGPTRecords(config, file); } };
}

test('actual-shaped MCP response envelopes preserve native IDs, project ownership and text', () => {
  const input = bundle(
    { tool: 'list_projects', arguments: {}, response: response({ projects: [{ id: 'p-native', name: '原生项目' }] }) },
    { tool: 'list_threads', arguments: { limit: 50 }, response: response({ pinnedThreads: [], threads: [{ id: 's', kind: 'chatgpt', title: 'Synthetic', projectId: 'p-native' }, { id: 'codex', kind: 'codex' }] }) },
    page('s', [turn('m', '2026-11-05T05:00:00+08:00')], { thread: { id: 's', kind: 'chatgpt', title: 'Synthetic', projectId: 'p-native' } }),
  );
  const result = normalizeResponses(input);
  assert.equal(result.messages[0].id, 'm'); assert.equal(result.messages[0].sessionId, 's'); assert.equal(result.messages[0].projectId, 'p-native'); assert.equal(result.messages[0].projectName, '原生项目');
  assert.deepEqual(result.projects[0].native, { id: 'p-native', name: '原生项目', kind: 'chatgpt' });
  assert.equal(result.messages[0].text, 'Synthetic user request'); assert.equal(result.sessions.length, 1);
});

test('model-free uploaded ChatGPT material keeps user text and completed formal answers without progress or desktop acquisition', async t => {
  const f = await fixture(t), at = '2026-11-21T10:00:00Z';
  await f.import(bundle(page('s', [turn('u', at, 'Human prompt', { items: [
    { type: 'userMessage', id: 'human', text: 'Human prompt', timestamp: at },
    { type: 'agentMessage', id: 'progress', phase: 'commentary', text: 'Progress', timestamp: at },
    { type: 'agentMessage', id: 'formal', phase: 'final_answer', text: 'Formal answer', timestamp: at },
  ] })])));
  const result = await adapter.collectRecords(f.config);
  assert.deepEqual(result.messages.map(row => row.id).sort(), ['formal', 'human']);
  assert.equal(result.coverage.acquisition, 'manual_only');
});

test('unphased active or multiple assistant records defer until native completion evidence admits their same identities', async t => {
  const f = await fixture(t), at = '2026-11-21T10:00:00Z';
  const items = [{ type: 'userMessage', id: 'human', text: 'Prompt', timestamp: at }, { type: 'agentMessage', id: 'reply-a', text: 'First text', timestamp: at }, { type: 'agentMessage', id: 'reply-b', text: 'Second text', timestamp: at }];
  await f.import(bundle(page('s', [turn('u', at, '', { status: 'completed', items })])));
  const deferred = await adapter.collectRecords(f.config);
  assert.deepEqual(deferred.messages.map(row => row.id), ['human']); assert.equal(deferred.coverage.deferred_assistant_records, 2); assert.equal(deferred.coverage.status, 'partial');
  await f.import(bundle(page('s', [turn('u', at, '', { status: 'completed', items: items.map(item => item.id === 'reply-a' ? { ...item, phase: 'commentary' } : item.id === 'reply-b' ? { ...item, phase: 'final_answer' } : item) })])));
  const repaired = await adapter.collectRecords(f.config);
  assert.deepEqual(repaired.messages.map(row => row.id).sort(), ['human', 'reply-b']);
  const active = await fixture(t);
  await active.import(bundle(page('s', [turn('active', at, '', { status: 'in_progress', items: [items[0], items[2]] })])));
  assert.equal((await adapter.collectRecords(active.config)).coverage.deferred_assistant_records, 1);
  await active.import(bundle(page('s', [turn('active', at, '', { status: 'completed', items: [items[0], items[2]] })])));
  assert.ok((await adapter.collectRecords(active.config)).messages.some(row => row.id === 'reply-b'));
});

test('upload-only ChatGPT acquisition uses registered endpoints and a bounded merged inbox without a source profile or model', async t => {
  const f = await fixture(t), endpointLabel = 'chatgpt:desktop-current-account';
  const recordRoot = path.join(f.config.scriptsRoot, '.local', 'chatgpt', 'endpoints', hash(endpointLabel).slice(0, 24));
  const baseline = new Date(Date.now() - 3600000);
  const configured = await configureRecordsSettings(f.config, { enabled: true, repository: 'synthetic/private-diary' }, { registrations: [{ platform: 'chatgpt', history: 'from-now', recordRoot }], now: baseline });
  const endpoint = configured.settings.endpoints[0], context = { scriptsRoot: f.config.scriptsRoot, options: new Map() };
  const request = await prepareCollectionRequest(context);
  assert.equal(request.source_id, endpoint.endpoint_id); assert.equal(request.collection_scope.mode, 'incremental'); assert.equal(request.collection_scope.after, baseline.toISOString());
  const capture = async (pending, suffix) => {
    const at = pending.collection_scope.through;
    const listing = { id: 's', kind: 'chatgpt', title: 'Synthetic', updatedAt: at };
    const input = { ...bundle(
      { tool: 'list_threads', arguments: {}, response: response({ threads: [listing] }) },
      { tool: 'list_threads', arguments: { mode: 'history', source: 'chatgpt' }, response: response({ threads: [listing] }) },
      { tool: 'list_archived_threads', arguments: { source: 'chatgpt' }, response: response({ threads: [] }) },
      { tool: 'list_projects', arguments: {}, response: response({ projects: [] }) },
      page('s', [turn('u-' + suffix, at, 'Synthetic prompt', { items: [{ type: 'userMessage', id: 'user-' + suffix, text: 'Prompt ' + suffix, timestamp: at }, { type: 'agentMessage', id: 'answer-' + suffix, phase: 'final_answer', text: 'Formal ' + suffix, timestamp: at }] })]),
    ), endpoint: pending.endpoint, request_id: pending.request_id, captured_at: at };
    await fs.mkdir(path.dirname(pending.responses_file), { recursive: true }); await fs.writeFile(pending.responses_file, JSON.stringify(input));
    return importCollectionResponses({ ...context, options: new Map([['--request', pending.request_file], ['--responses', pending.responses_file]]) });
  };
  const first = await capture(request, 'first'); assert.equal(first.acquisition_complete, true); assert.equal(first.next, 'collector once --source ' + endpoint.endpoint_id);
  const retry = await capture(request, 'retry'); assert.notEqual(retry.records_file, first.records_file);
  assert.ok((await fs.readFile(first.records_file, 'utf8')).includes('user-first'));
  const next = await prepareCollectionRequest(context); assert.equal(next.collection_scope.after, request.collection_scope.through);
  await capture(next, 'second');
  const result = await adapter.collectRecords({ ...f.config, recordRoot, recordEndpointId: endpoint.endpoint_id });
  assert.equal(result.messages.length, 6); assert.equal(result.coverage.deferred_assistant_records, 0);
  await assert.rejects(fs.stat(path.join(f.config.scriptsRoot, '.local', 'config.json')), { code: 'ENOENT' });
});

test('ChatGPT publication executes the selected endpoint inside the Windows or Mac tray', async t => {
  const f = await fixture(t), root = path.join(f.config.scriptsRoot, '.local', 'chatgpt', 'endpoints');
  const settings = await configureRecordsSettings(f.config, { enabled: true, repository: 'synthetic/private-diary' }, {
    registrations: [{ platform: 'chatgpt', history: 'from-now', recordRoot: path.join(root, 'first') }, { platform: 'chatgpt', history: 'from-now', recordRoot: path.join(root, 'second') }],
  });
  const selected = settings.settings.endpoints[1], calls = [];
  for (const platform of ['win32', 'darwin']) {
    const result = await publishPendingCollection({ scriptsRoot: f.config.scriptsRoot, options: new Map([['--source', selected.endpoint_id]]), dependencies: {
      platform,
      desktopWork: async (config, action, options) => { calls.push({ role: config.collectorOnly, action, ids: options.endpointIds }); return { state: 'completed', model_called: false }; },
    } });
    assert.equal(result.model_called, false);
  }
  assert.deepEqual(calls, Array.from({ length: 2 }, () => ({ role: true, action: 'upload', ids: [selected.endpoint_id] })));
  assert.equal(await readJson(path.join(f.config.scriptsRoot, '.local', 'config.json')), null);
  assert.equal(await fs.stat(path.join(f.root, 'AIdiaryData')).catch(() => null), null);
});

test('legacy ChatGPT enrollment resumes its verified collection cutoff instead of migration time', async t => {
  const f = await fixture(t), context = { scriptsRoot: f.config.scriptsRoot };
  const probe = await prepareCollectionRequest(context), sourceId = f.config.sourceId;
  const profiles = path.join(f.config.scriptsRoot, '.local', 'profiles');
  await fs.mkdir(profiles, { recursive: true }); await fs.mkdir(path.join(f.root, 'AIdiaryData'));
  const profile = { sourceId, sourceKind: 'chatgpt', writerId: f.config.writerId, recordRoot: probe.record_root, runtimeMode: 'profile', runtimeProfile: sourceId };
  await fs.writeFile(path.join(profiles, sourceId + '.json'), JSON.stringify(profile));
  const through = '2026-11-18T05:00:00.000Z';
  await fs.writeFile(f.file, JSON.stringify({ ...bundle(page('old-chat', [turn('old', '2026-11-17T12:00:00Z')])), endpoint: probe.endpoint, captured_at: through }));
  await importChatGPTRecords({ ...f.config, runtimeRoot: path.join(profiles, sourceId) }, f.file);
  const registration = { platform: 'chatgpt', history: 'from-now', sourceId, recordRoot: probe.record_root };
  const configured = await configureRecordsSettings(f.config, { enabled: true, repository: 'synthetic/private-diary' }, { registrations: [registration], now: new Date('2026-11-22T06:00:00Z') });
  const endpoint = configured.settings.endpoints[0]; assert.equal(endpoint.baseline_at, through);
  const request = await prepareCollectionRequest(context); assert.equal(request.collection_scope.after, through);
  const at = '2026-11-21T12:00:00Z', listing = { id: 'new-chat', kind: 'chatgpt', updatedAt: at };
  const input = { ...bundle(
    { tool: 'list_threads', arguments: {}, response: response({ threads: [listing] }) },
    { tool: 'list_threads', arguments: { mode: 'history', source: 'chatgpt' }, response: response({ threads: [listing] }) },
    { tool: 'list_archived_threads', arguments: { source: 'chatgpt' }, response: response({ threads: [] }) },
    { tool: 'list_projects', arguments: {}, response: response({ projects: [] }) }, page('new-chat', [turn('new', at)])
  ), endpoint: request.endpoint, request_id: request.request_id, captured_at: request.created_at };
  await fs.writeFile(request.responses_file, JSON.stringify(input));
  const importContext = { ...context, options: new Map([['--request', request.request_file], ['--responses', request.responses_file]]) };
  assert.equal((await importCollectionResponses(importContext)).imported.imported, 1);
  assert.equal((await importCollectionResponses(importContext)).imported.imported, 0);
  const collected = await adapter.collectRecords({ ...f.config, recordRoot: endpoint.recordRoot, recordEndpointId: endpoint.endpoint_id }, { baselineAt: endpoint.baseline_at });
  assert.deepEqual(collected.messages.map(row => row.id), ['new']);
  const repeated = await configureRecordsSettings(f.config, {}, { registrations: [registration], now: new Date('2026-11-23T06:00:00Z') });
  assert.deepEqual(repeated.settings.endpoints[0], endpoint);
  const other = await configureRecordsSettings(f.config, {}, { registrations: [{ ...registration, recordRoot: probe.record_root + '-other', endpoint: 'chatgpt:another-account' }] });
  assert.notEqual(other.settings.endpoints.at(-1).baseline_at, through, 'a different root/account cannot inherit the old cutoff');
});

test('registered ChatGPT incremental captures admit old-timestamp final completion, body edits and project-only revisions without replaying unchanged prompts', async t => {
  const f = await fixture(t), endpointLabel = 'chatgpt:desktop-current-account', baseline = new Date(Date.now() - 7200000), at = new Date(Date.now() - 3600000).toISOString();
  const recordRoot = path.join(f.config.scriptsRoot, '.local', 'chatgpt', 'endpoints', hash(endpointLabel).slice(0, 24));
  const endpoint = (await configureRecordsSettings(f.config, { enabled: true, repository: 'synthetic/private-diary' }, { registrations: [{ platform: 'chatgpt', history: 'from-now', recordRoot }], now: baseline })).settings.endpoints[0];
  const context = { scriptsRoot: f.config.scriptsRoot, options: new Map() }, collectorConfig = { ...f.config, recordRoot, recordEndpointId: endpoint.endpoint_id };
  const probe = { baselineAt: baseline.toISOString(), knownRecords: {}, transform: row => safeMessage(row, endpoint) };
  const acknowledge = rows => { for (const row of rows) { assert.deepEqual(safeMessage(row, endpoint), row); probe.knownRecords[row.native_key] = { content_revision: row.revision, native_text_hash: hash([row.role, row.timestamp, row.text, row.truncation || null]) }; } };
  const capture = async ({ completed = true, body = 'Formal answer', projectId = 'native-project', projectName = 'Original project' } = {}) => {
    const pending = await prepareCollectionRequest(context), updatedAt = pending.collection_scope.through;
    const listing = { id: 's', kind: 'chatgpt', projectId, updatedAt };
    const input = { ...bundle(
      { tool: 'list_threads', arguments: {}, response: response({ threads: [listing] }) },
      { tool: 'list_threads', arguments: { mode: 'history', source: 'chatgpt' }, response: response({ threads: [listing] }) },
      { tool: 'list_archived_threads', arguments: { source: 'chatgpt' }, response: response({ threads: [] }) },
      { tool: 'list_projects', arguments: {}, response: response({ projects: [{ id: projectId, name: projectName, kind: 'chatgpt' }] }) },
      page('s', [turn('native-turn', at, '', { status: completed ? 'completed' : 'in_progress', completedAt: completed ? at : null, items: [
        { type: 'userMessage', id: 'pre-baseline', text: 'Old prompt outside cutover', timestamp: new Date(baseline.getTime() - 3600000).toISOString() },
        { type: 'userMessage', id: 'human', text: 'Unchanged prompt', timestamp: at },
        { type: 'agentMessage', id: 'reply', text: body, timestamp: at, ...(completed ? { phase: 'final_answer' } : {}) },
      ] })], { thread: { ...listing, title: 'Synthetic chat' } }),
    ), endpoint: pending.endpoint, request_id: pending.request_id, captured_at: updatedAt };
    await fs.writeFile(pending.responses_file, JSON.stringify(input));
    const imported = await importCollectionResponses({ ...context, options: new Map([['--request', pending.request_file], ['--responses', pending.responses_file]]) });
    assert.equal(imported.acquisition_complete, true);
    return pending;
  };
  const firstRequest = await capture({ completed: false, body: 'Still active' });
  const first = await adapter.collectRecords(collectorConfig, probe);
  assert.deepEqual(first.messages.map(row => row.id), ['human']); assert.equal(first.deferred_records[0].id, 'reply'); acknowledge(first.messages);
  const completedRequest = await capture();
  assert.equal(completedRequest.collection_scope.after, firstRequest.collection_scope.through); assert.ok(at <= completedRequest.collection_scope.after);
  const completed = await adapter.collectRecords(collectorConfig, probe);
  assert.deepEqual(completed.messages.map(row => row.id), ['reply']); assert.equal(completed.deferred_records.length, 0); assert.equal(completed.messages[0].timestamp, at); acknowledge(completed.messages);
  await capture({ body: 'Edited formal answer with its original timestamp' });
  const edited = await adapter.collectRecords(collectorConfig, probe);
  assert.deepEqual(edited.messages.map(row => row.id), ['reply']); assert.equal(edited.messages[0].native_key, completed.messages[0].native_key); assert.notEqual(edited.messages[0].revision, completed.messages[0].revision); acknowledge(edited.messages);
  assert.equal((await adapter.collectRecords(collectorConfig, probe)).messages.length, 0);
  await capture({ body: edited.messages[0].text, projectName: 'Renamed native project' });
  const renamed = await adapter.collectRecords(collectorConfig, probe);
  assert.deepEqual(renamed.messages.map(row => row.id).sort(), ['human', 'reply']); assert.ok(renamed.messages.every(row => row.project.name === 'Renamed native project'));
  assert.equal(renamed.messages.find(row => row.id === 'reply').text, edited.messages[0].text); acknowledge(renamed.messages);
  await capture({ body: edited.messages[0].text, projectId: 'moved-project', projectName: 'Moved native project' });
  const moved = await adapter.collectRecords(collectorConfig, probe);
  assert.deepEqual(moved.messages.map(row => row.id).sort(), ['human', 'reply']); assert.ok(moved.messages.every(row => row.project.id === 'moved-project')); assert.equal(moved.messages.find(row => row.id === 'reply').native_key, completed.messages[0].native_key); acknowledge(moved.messages);
  assert.equal((await adapter.collectRecords(collectorConfig, probe)).messages.length, 0);
});

test('actual desktop projectKind/projectId/label metadata survives body pages without project fields', async t => {
  const f = await fixture(t), input = bundle(
    { tool: 'list_projects', arguments: {}, response: response({ projects: [{ projectId: 'g-p-native', projectKind: 'chatgpt', label: '原生项目' }] }) },
    { tool: 'list_threads', arguments: {}, response: response({ pinnedThreads: [], threads: [{ id: 's', kind: 'chatgpt', title: 'Native chat', projectId: 'g-p-native' }] }) },
    page('s', [turn('a', 1793912400)]),
  );
  const normalized = normalizeResponses(input); assert.equal(normalized.projects[0].name, '原生项目'); assert.equal(normalized.messages[0].projectId, 'g-p-native'); assert.equal(normalized.messages[0].projectName, '原生项目');
  await f.import(input);
  await f.import(bundle(page('s', [turn('b', 1793912401)])));
  const messages = (await collectChatGPTSnapshot(f.config)).days.flatMap(day => day.messages); assert.ok(messages.every(message => message.projectId === 'g-p-native' && message.projectName === '原生项目'));
});

test('normal currently obtained text has complete scoped coverage despite old creation, missing assistant, mention of prior work or list limits', async t => {
  const f = await fixture(t);
  await f.import(bundle(page('s', [turn('m', '2026-11-05T05:00:00+08:00', 'Continue from the previous report; attachment has not been opened.')])));
  const day = (await collectChatGPTSnapshot(f.config)).days[0];
  assert.equal(day.coverage.status, 'complete'); assert.equal(day.coverage.scope, 'current_available_records'); assert.equal(day.coverage.account_coverage, 'unknown'); assert.equal(day.coverage.limitations, undefined);
});

test('04:00 Beijing boundary and precise message timestamps take precedence over turn time', async t => {
  const f = await fixture(t), a = turn('a', '2026-11-06T04:00:00+08:00'), b = turn('b', '2026-11-06T03:59:59+08:00');
  a.items[0].timestamp = '2026-11-06T03:59:58+08:00';
  const c = turn('c', '2026-11-06T04:00:00+08:00');
  await f.import(bundle(page('s', [a, b, c])));
  const days = (await collectChatGPTSnapshot(f.config)).days;
  assert.deepEqual(days.map(day => [day.date, day.messages.length]), [['2026-11-05', 2], ['2026-11-06', 1]]);
  const precise = days[0].messages.find(item => item.id === 'a'); assert.equal(precise.timestamp_basis, 'message'); assert.equal(precise.time_precision, 'message');
  const coarse = days[1].messages[0]; assert.equal(coarse.timestamp_basis, 'turn_started'); assert.equal(coarse.time_precision, 'turn');
});

test('automatic assistant messages without individual dates remain private, undated and do not imply missing history', async t => {
  const f = await fixture(t), automatic = turn('user', '2026-11-05T05:00:00+08:00');
  automatic.completedAt = '2026-11-07T05:00:00+08:00';
  automatic.items.push({ type: 'agentMessage', id: 'a1', text: 'Automatic update one' }, { type: 'agentMessage', id: 'a2', text: 'Automatic update two' });
  automatic.items[2].timestamp = '2026-11-06T05:00:00+08:00';
  await f.import(bundle(page('s', [automatic])));
  const snapshot = await collectChatGPTSnapshot(f.config), checkpoint = await readJson(path.join(f.config.runtimeRoot, 'chatgpt-records.json'));
  assert.equal(snapshot.stats.undatedMessages, 1); assert.equal(checkpoint.undated_messages[0].id, 'a1'); assert.equal(checkpoint.undated_messages[0].timestamp, null);
  assert.deepEqual(snapshot.days.map(day => day.coverage.status), ['complete', 'complete']);
  assert.ok(!snapshot.days.flatMap(day => day.messages).some(item => item.id === 'a1'));
});

test('multiple assistant replies bounded within one diary day retain coarse interval dates', async t => {
  const f = await fixture(t), ordinary = turn('user', '2026-11-05T23:58:00+08:00');
  ordinary.completedAt = '2026-11-06T00:03:00+08:00';
  ordinary.items.push({ type: 'agentMessage', id: 'first', text: 'Here is the first part.' }, { type: 'agentMessage', id: 'second', text: 'Here is the second part.' });
  await f.import(bundle(page('s', [ordinary])));
  const snapshot = await collectChatGPTSnapshot(f.config), assistants = snapshot.days[0].messages.filter(message => message.role === 'assistant');
  assert.equal(snapshot.stats.undatedMessages, 0); assert.equal(snapshot.days[0].date, '2026-11-05'); assert.equal(assistants.length, 2);
  assert.ok(assistants.every(message => message.timestamp_basis === 'turn_interval' && message.time_precision === 'turn' && message.timestamp === '2026-11-05T16:03:00.000Z'));
});

test('multiple assistant replies spanning the 04:00 diary boundary remain undated', async t => {
  const f = await fixture(t), crossing = turn('user', '2026-11-06T03:59:00+08:00');
  crossing.completedAt = '2026-11-06T04:01:00+08:00';
  crossing.items.push({ type: 'agentMessage', id: 'first', text: 'Uncertain date one.' }, { type: 'agentMessage', id: 'second', text: 'Uncertain date two.' });
  await f.import(bundle(page('s', [crossing])));
  const snapshot = await collectChatGPTSnapshot(f.config); assert.equal(snapshot.stats.undatedMessages, 2); assert.equal(snapshot.stats.messages, 1); assert.equal(snapshot.days[0].coverage.status, 'complete');
});

test('a single ordinary assistant response can retain coarse completed-turn time without treating completed as work outcome', () => {
  const t = turn('u', '2026-11-05T05:00:00+08:00'); t.items.push({ type: 'agentMessage', id: 'a', text: 'I will prepare the PDF later.' });
  const message = normalizeResponses(bundle(page('s', [t]))).messages[1];
  assert.equal(message.timestamp_basis, 'turn_completed'); assert.equal(message.time_precision, 'turn'); assert.equal(message.turn_status, 'completed');
  assert.equal(message.text, 'I will prepare the PDF later.'); assert.equal(message.completed, undefined);
});

test('repeated imports are idempotent and an edit changes only its related day material', async t => {
  const f = await fixture(t), input = bundle(page('s', [turn('a', '2026-11-05T05:00:00+08:00'), turn('b', '2026-11-06T05:00:00+08:00')]));
  await f.import(input); const first = await collectChatGPTSnapshot(f.config);
  const status = await getChatGPTStatus(f.config), repeat = await f.import(input); assert.equal(repeat.changed, 0); assert.equal((await getChatGPTStatus(f.config)).last_collection_at, status.last_collection_at);
  assert.deepEqual((await collectChatGPTSnapshot(f.config)).days.map(day => day.inputHash), first.days.map(day => day.inputHash));
  const payload = JSON.parse(input.responses[0].response.content[0].text); payload.turns[1].items[0].content[0].text = 'Edited request'; input.responses[0].response = response(payload);
  await f.import(input); const next = await collectChatGPTSnapshot(f.config);
  assert.equal(next.days[0].inputHash, first.days[0].inputHash); assert.notEqual(next.days[1].inputHash, first.days[1].inputHash); assert.equal(next.stats.messages, 2);
});

test('preparing the source packet does not repeat successful daily Luna organization', async () => {
  const packet = { days: [{ date: '2026-11-05' }] }, calls = [];
  const prepared = await adapter.prepareLocalPacket({}, { attempt: 0, stage: async () => {}, dependencies: { planPublication: async () => ({ initial: true }), runLocalUpdate: async () => { calls.push('changed-days-only'); }, prepareSourcePacket: async () => packet, sourcePacketInputHash: () => 'hash', organizeSourcePacket: async () => { throw new Error('Redundant model organization'); } } });
  assert.equal(prepared.packet, packet); assert.deepEqual(calls, ['changed-days-only']);
});

test('inherited branch messages deduplicate by genuine ID and new branch references do not invoke invalidation', async t => {
  const f = await fixture(t), original = turn('shared', '2026-11-05T05:00:00+08:00');
  await f.import(bundle(page('original', [original]))); const first = (await collectChatGPTSnapshot(f.config)).days[0];
  const inherited = { ...original, id: 'another-turn-id' };
  await f.import(bundle(page('branch', [inherited], { thread: { id: 'branch', kind: 'chatgpt', title: 'Branched title' } })));
  const next = (await collectChatGPTSnapshot(f.config)).days[0], checkpoint = await readJson(path.join(f.config.runtimeRoot, 'chatgpt-records.json'));
  assert.equal(next.messages.length, 1); assert.equal(next.inputHash, first.inputHash); assert.equal(next.messages[0].sessionId, 'original'); assert.deepEqual(checkpoint.messages[0].sessionRefs, ['branch', 'original']);
});

test('native membership does not become a projectless external reference and real project rename updates it', async t => {
  const f = await fixture(t), input = bundle(page('s', [turn('m', '2026-11-05T05:00:00+08:00')], { thread: { id: 's', kind: 'chatgpt', title: 'Native', projectId: 'p', projectName: 'Old name' } }));
  await f.import(input); assert.deepEqual((await collectChatGPTSnapshot(f.config)).days[0].external_refs, []);
  const payload = JSON.parse(input.responses[0].response.content[0].text); payload.thread.projectName = 'New name'; input.responses[0].response = response(payload); await f.import(input);
  assert.equal((await collectChatGPTSnapshot(f.config)).days[0].messages[0].projectName, 'New name');
});

test('explicit truncated text marks only its own date and a corrected body clears the mark', async t => {
  const f = await fixture(t), truncated = turn('a', '2026-11-05T05:00:00+08:00'); truncated.items[0].truncated = true;
  await f.import(bundle(page('s', [truncated, turn('b', '2026-11-06T05:00:00+08:00')])));
  assert.deepEqual((await collectChatGPTSnapshot(f.config)).days.map(day => day.coverage.status), ['partial', 'complete']);
  delete truncated.items[0].truncated; await f.import(bundle(page('s', [truncated])));
  assert.deepEqual((await collectChatGPTSnapshot(f.config)).days.map(day => day.coverage.status), ['complete', 'complete']);
});

test('text-block truncation flags are direct evidence without changing authentic body text', () => {
  const input = turn('m', '2026-11-05T05:00:00Z'); input.items[0].content[0].truncated = true;
  const normalized = normalizeResponses(bundle(page('s', [input]))); assert.equal(normalized.evidence[0].kind, 'message_truncated'); assert.equal(normalized.messages[0].text, 'Synthetic user request');
});

test('undated automatic reply truncation stays private and never marks dated material missing', async t => {
  const f = await fixture(t), automatic = turn('a', '2026-11-05T05:00:00+08:00');
  automatic.completedAt = '2026-11-07T05:00:00+08:00';
  automatic.items.push({ type: 'agentMessage', id: 'auto-one', text: 'Undated automatic output', truncated: true }, { type: 'agentMessage', id: 'auto-two', text: 'Another undated automatic output' });
  await f.import(bundle(page('s', [automatic, turn('b', '2026-11-06T05:00:00+08:00')])));
  assert.deepEqual((await collectChatGPTSnapshot(f.config)).days.map(day => day.coverage.status), ['complete', 'complete']);
  assert.equal((await getChatGPTStatus(f.config)).explicit_limitations, 0);
});

test('an improved real timestamp retires only the now-empty old date, independently of history filtering', async t => {
  const f = await fixture(t), old = turn('m', '2026-11-05T05:00:00+08:00');
  await f.import(bundle(page('s', [old])));
  old.items[0].timestamp = '2026-11-06T05:00:00+08:00'; await f.import(bundle(page('s', [old])));
  const snapshot = await collectChatGPTSnapshot(f.config); assert.deepEqual(snapshot.retired_dates, ['2026-11-05']); assert.deepEqual(snapshot.days.map(item => item.date), ['2026-11-06']);
  f.config.historyScope = normalizeHistoryScope('from-now', { now: new Date('2026-11-07T04:00:00+08:00') });
  const scoped = await collectChatGPTSnapshot(f.config); assert.deepEqual(scoped.days, []); assert.deepEqual(scoped.retired_dates, ['2026-11-05']);
  old.items[0].timestamp = '2026-11-05T05:00:00+08:00'; await f.import(bundle(page('s', [old])));
  assert.deepEqual((await collectChatGPTSnapshot({ ...f.config, historyScope: null })).retired_dates, ['2026-11-06']);
});

test('failed declared pagination is scoped through oldest obtained day and incremental retry clears it', async t => {
  const f = await fixture(t), first = page('s', [turn('a', '2026-11-05T05:00:00+08:00'), turn('b', '2026-11-06T05:00:00+08:00')], { page: { hasMore: true, nextCursor: 'older' } });
  await f.import(bundle(first, { tool: 'read_thread', arguments: { threadId: 's', cursor: 'older' }, error: { message: 'Synthetic failed page' } }));
  assert.deepEqual((await collectChatGPTSnapshot(f.config)).days.map(day => day.coverage.status), ['partial', 'complete']);
  const retry = page('s', [turn('c', '2026-11-04T05:00:00+08:00')]); retry.arguments.cursor = 'older'; await f.import(bundle(retry));
  assert.deepEqual((await collectChatGPTSnapshot(f.config)).days.map(day => day.coverage.status), ['complete', 'complete', 'complete']);
  assert.equal((await getChatGPTStatus(f.config)).explicit_limitations, 0);
});

test('all body pages in a response batch have no pagination coverage gap', () => {
  const first = page('s', [turn('b', '2026-11-06T05:00:00+08:00')], { page: { hasMore: true, nextCursor: 'older' } }), last = page('s', [turn('a', '2026-11-05T05:00:00+08:00')]); last.arguments.cursor = 'older';
  const normalized = normalizeResponses(bundle(first, last)); assert.equal(normalized.messages.length, 2); assert.deepEqual(normalized.evidence, []);
});

test('invalid responses and conflicts fail before a checkpoint is written', async t => {
  for (const input of [bundle({ tool: 'unknown', arguments: {}, response: {} }), bundle(page('s', [], { thread: { id: 's', kind: 'codex' } })), bundle(page('s', [turn('a', '2026-11-05T05:00:00Z'), turn('a', '2026-11-05T05:00:00Z', 'Conflict')])), bundle(page('s', [], { page: { hasMore: true } }))]) {
    const f = await fixture(t); await assert.rejects(f.import(input)); assert.equal(await readJson(path.join(f.config.runtimeRoot, 'chatgpt-records.json')), null);
  }
});

test('source, writer, endpoint and workspace boundaries cannot be replaced by an import', async t => {
  const f = await fixture(t), input = bundle(page('s', [turn('a', '2026-11-05T05:00:00Z')])); await f.import(input);
  await assert.rejects(importChatGPTRecords({ ...f.config, writerId: 'other' }, f.file), { code: 'CHATGPT_IDENTITY_CONFLICT' });
  await assert.rejects(f.import({ ...input, endpoint: 'other' }), { code: 'CHATGPT_IDENTITY_CONFLICT' });
  await assert.rejects(importChatGPTRecords(f.config, path.join(scriptsRoot, 'package.json')));
});

test('history scope and authentic prompt count materials share the exact day fingerprint', async t => {
  const f = await fixture(t); f.config.historyScope = normalizeHistoryScope('from-now', { now: new Date('2026-11-06T04:00:00+08:00') });
  await f.import(bundle(page('s', [turn('a', '2026-11-05T05:00:00+08:00'), turn('b', '2026-11-06T05:00:00+08:00')])));
  const materials = await readUserCountMaterials(f.config), snapshot = await collectChatGPTSnapshot(f.config);
  assert.equal(materials.days.length, 1); assert.equal(materials.days[0].inputHash, snapshot.days[0].inputHash); assert.equal(materials.classify(materials.days[0].messages[0]), 'human');
});

test('ordinary adapter collect and status use only obtained materials and never request desktop collection', async t => {
  const f = await fixture(t); assert.equal((await getChatGPTStatus(f.config)).state, 'awaiting_manual_collection'); await assert.rejects(adapter.collect(f.config), { code: 'CHATGPT_EXPORT_REQUIRED' });
  await f.import(bundle(page('s', [turn('a', '2026-11-05T05:00:00Z')]))); const status = await adapter.getStatus(f.config);
  assert.equal(status.chatgpt.collection, 'manual_codex_skill_only'); assert.ok(status.chatgpt.last_collection_at); assert.equal(adapter.health(f.config).autoCollect, false);
  assert.equal((await adapter.collect(f.config)).stats.messages, 1);
});

test('manual request and validated import work without any ChatGPT or default profile and reuse a pending request', async t => {
  const f = await fixture(t), context = { scriptsRoot: f.config.scriptsRoot, options: new Map() };
  await fs.mkdir(context.scriptsRoot, { recursive: true });
  const request = await prepareCollectionRequest(context); assert.equal(request.source_id, null); assert.deepEqual(request.known_thread_ids, []);
  assert.equal(await readJson(path.join(context.scriptsRoot, '.local', 'config.json')), null);
  const repeat = await prepareCollectionRequest({ ...context, options: new Map([['--request', request.request_file]]) }); assert.equal(repeat.request_id, request.request_id); assert.equal(repeat.reused_request, true);
  const raw = { ...bundle(page('s', [turn('a', '2026-11-05T05:00:00Z')])), endpoint: request.endpoint, request_id: request.request_id };
  await fs.writeFile(request.responses_file, JSON.stringify(raw));
  const result = await importCollectionResponses({ ...context, options: new Map([['--request', request.request_file], ['--responses', request.responses_file]]) });
  assert.equal(result.model_work_performed, false); assert.equal(result.records, 1); assert.equal(result.source_id, null);
  assert.equal(request.collection_scope.mode, 'history');
  assert.deepEqual(await readJson(request.responses_file), raw);
  assert.deepEqual((await readJson(result.records_file)).responses, raw.responses);
  assert.equal(await readJson(path.join(context.scriptsRoot, '.local', 'config.json')), null);
});

test('bridge acquisition audit exposes unread discovered and checkpoint threads without inventing coverage gaps, and retry clears it', async t => {
  const f = await fixture(t), context = { scriptsRoot: f.config.scriptsRoot, options: new Map() }; await fs.mkdir(context.scriptsRoot, { recursive: true });
  const request = await prepareCollectionRequest(context), savedRequest = await readJson(request.request_file); savedRequest.known_thread_ids = ['checkpoint-only']; await fs.writeFile(request.request_file, JSON.stringify(savedRequest));
  const raw = { ...bundle(
    { tool: 'list_threads', arguments: {}, response: response({ threads: [{ id: 'read', kind: 'chatgpt', title: 'Read chat' }, { id: 'not-read', kind: 'chatgpt', title: 'Listed chat without acquired body' }], pinnedThreads: [] }) },
    page('read', [turn('a', '2026-11-05T05:00:00+08:00')]),
  ), endpoint: request.endpoint, request_id: request.request_id };
  const importContext = { ...context, options: new Map([['--request', request.request_file], ['--responses', request.responses_file]]) };
  await fs.writeFile(request.responses_file, JSON.stringify(raw));
  const first = await importCollectionResponses(importContext); assert.deepEqual(first.successfully_read_thread_ids, ['read']); assert.equal(first.successfully_read_thread_count, 1); assert.deepEqual(first.unread_thread_ids, ['checkpoint-only', 'not-read']); assert.equal(first.captured_pages, 1); assert.deepEqual(first.pending_pages, []);
  assert.deepEqual(normalizeResponses(raw).evidence, []); await f.import(raw); assert.equal((await collectChatGPTSnapshot(f.config)).days[0].coverage.status, 'complete');
  raw.responses.push(page('not-read', [turn('b', '2026-11-05T05:01:00+08:00')]), page('checkpoint-only', [])); await fs.writeFile(request.responses_file, JSON.stringify(raw));
  const retried = await importCollectionResponses(importContext); assert.deepEqual(retried.unread_thread_ids, []); assert.equal(retried.successfully_read_thread_count, 3); assert.equal(retried.captured_pages, 3); assert.deepEqual(normalizeResponses(raw).evidence, []);
});

test('request paths cannot leak raw responses into a published checkout', async t => {
  const f = await fixture(t); await fs.mkdir(f.config.scriptsRoot, { recursive: true });
  await assert.rejects(prepareCollectionRequest({ scriptsRoot: f.config.scriptsRoot, options: new Map([['--request', path.join(f.root, 'Data', 'unsafe.json')]]) }), { code: 'CHATGPT_PRIVATE_PATH_REQUIRED' });
});

test('subsequent menu collection reuses the enrolled endpoint/source/writer/profile while preserving the default Codex source', async t => {
  const f = await fixture(t), context = { scriptsRoot: f.config.scriptsRoot, options: new Map() }; await fs.mkdir(context.scriptsRoot, { recursive: true });
  const initial = await prepareCollectionRequest(context), local = path.join(context.scriptsRoot, '.local'), profiles = path.join(local, 'profiles'); await fs.mkdir(profiles, { recursive: true });
  const codex = { sourceId: 'codex-original', sourceKind: 'codex', writerId: 'original-writer' }, chatgpt = { sourceId: 'chatgpt-enrolled', sourceKind: 'chatgpt', writerId: 'reused-writer', recordRoot: process.platform === 'win32' ? initial.record_root.toLowerCase() : initial.record_root, recordAdapter: 'chatgpt', runtimeMode: 'profile', runtimeProfile: 'chatgpt-enrolled' };
  await fs.mkdir(path.join(f.root, 'AIdiaryData'), { recursive: true });
  await fs.writeFile(path.join(local, 'config.json'), JSON.stringify(codex)); await fs.writeFile(path.join(profiles, 'chatgpt-enrolled.json'), JSON.stringify(chatgpt));
  await fs.mkdir(path.join(profiles, chatgpt.sourceId), { recursive: true });
  await fs.writeFile(path.join(profiles, chatgpt.sourceId, 'chatgpt-records.json'), JSON.stringify({ producer: 'chatgpt', source_id: chatgpt.sourceId, writer_id: chatgpt.writerId, endpoint: initial.endpoint, sessions: [{ id: 'known-chat' }], last_collection_at: '2026-11-05T01:00:00.000Z' }));
  const repeated = await prepareCollectionRequest(context);
  assert.equal(repeated.source_id, chatgpt.sourceId); assert.equal(repeated.writer_id, chatgpt.writerId); assert.equal(repeated.reused_source, true);
  assert.deepEqual(repeated.known_thread_ids, []); assert.equal(repeated.last_collection_at, '2026-11-05T01:00:00.000Z');
  assert.deepEqual(repeated.collection_scope, { mode: 'incremental', after: repeated.last_collection_at, through: repeated.created_at });
  assert.equal(repeated.boundary_basis, 'local_import');
  const history = await prepareCollectionRequest({ ...context, options: new Map([['--full-history', true]]) });
  assert.equal(history.collection_scope.mode, 'history'); assert.deepEqual(history.known_thread_ids, ['known-chat']);
  await assert.rejects(prepareCollectionRequest({ ...context, options: new Map([['--request', repeated.request_file], ['--full-history', true]]) }), { code: 'CHATGPT_COLLECTION_WINDOW_CONFLICT' });
  assert.deepEqual(await readJson(path.join(local, 'config.json')), codex); assert.deepEqual(await readJson(path.join(profiles, 'chatgpt-enrolled.json')), chatgpt);
  await assert.rejects(prepareCollectionRequest({ ...context, options: new Map([['--request', repeated.request_file], ['--endpoint', 'different-endpoint']]) }), { code: 'CHATGPT_IDENTITY_CONFLICT' });
});

test('incremental import enforces the window, retries a partial acquisition and preserves previously imported messages', async t => {
  const f = await fixture(t), scripts = f.config.scriptsRoot, context = { scriptsRoot: scripts };
  const local = path.join(scripts, '.local'), profiles = path.join(local, 'profiles'), sourceId = f.config.sourceId;
  const initial = await prepareCollectionRequest(context);
  await fs.mkdir(profiles, { recursive: true });
  await fs.mkdir(path.join(f.root, 'AIdiaryData'));
  await fs.writeFile(path.join(profiles, sourceId + '.json'), JSON.stringify({ sourceId, sourceKind: 'chatgpt', writerId: f.config.writerId, recordRoot: initial.record_root, recordAdapter: 'chatgpt', runtimeMode: 'profile', runtimeProfile: sourceId }));
  const runtimeRoot = path.join(profiles, sourceId), config = { ...f.config, runtimeRoot };
  const after = '2026-11-05T01:00:00.000Z', priorTimestamp = '2026-09-22T07:00:00.000Z';
  await fs.writeFile(f.file, JSON.stringify({ ...bundle(page('mixed', [turn('preserved', priorTimestamp)])), endpoint: initial.endpoint, captured_at: after }));
  await importChatGPTRecords(config, f.file);
  const request = await prepareCollectionRequest(context);
  assert.equal(request.collection_scope.after, after);
  const input = {
    ...bundle(
      { tool: 'list_threads', arguments: { limit: 50 }, response: response({ threads: [], pinnedThreads: [] }) },
      { tool: 'list_threads', arguments: { mode: 'history', source: 'chatgpt' }, response: response({ threads: [{ id: 'mixed', kind: 'chatgpt', updatedAt: '2026-11-05T01:00:01Z' }, { id: 'old', kind: 'chatgpt', updatedAt: after }], nextCursor: 'outside-window' }) },
      { tool: 'list_archived_threads', arguments: { source: 'chatgpt' }, response: response({ threads: [{ id: 'missing', kind: 'chatgpt', updatedAt: '2026-11-06T01:00:00Z' }] }) },
      { tool: 'list_projects', arguments: {}, response: response({ projects: [] }) },
      page('mixed', [turn('preserved', priorTimestamp, 'Old edit outside the window'), turn('at-cutoff', after), turn('new', '2026-11-05T01:00:01Z'), turn('at-upper-bound', request.collection_scope.through), turn('from-during-capture', new Date(Date.parse(request.collection_scope.through) + 1).toISOString())], { page: { order: 'newest_first', hasMore: true, nextCursor: 'older-body' } }),
      { ...page('mixed', [turn('old-page', priorTimestamp)], { page: { order: 'newest_first', hasMore: true, nextCursor: 'intentionally-skipped' } }), arguments: { threadId: 'mixed', cursor: 'older-body' } },
    ), endpoint: request.endpoint, request_id: request.request_id, captured_at: new Date(Date.parse(request.collection_scope.through) + 1000).toISOString(),
  };
  const importContext = { ...context, options: new Map([['--request', request.request_file], ['--responses', request.responses_file]]) };
  await fs.writeFile(request.responses_file, JSON.stringify(input));
  const partial = await importCollectionResponses(importContext);
  assert.equal(partial.listings_complete, true);
  assert.equal(partial.acquisition_complete, false);
  assert.equal(partial.records, 2);
  assert.deepEqual(partial.unread_thread_ids, ['missing']);
  assert.deepEqual(partial.pending_pages, []);
  assert.equal(partial.imported.collected_through, after);
  input.responses.push(page('missing', [turn('retried', '2026-11-06T01:00:00Z')]));
  await fs.writeFile(request.responses_file, JSON.stringify(input));
  const complete = await importCollectionResponses(importContext);
  assert.equal(complete.acquisition_complete, true);
  assert.equal(complete.imported.changed, 1);
  assert.equal(complete.imported.collected_through, request.collection_scope.through);
  assert.equal((await importCollectionResponses(importContext)).imported.changed, 0);
  const snapshot = await collectChatGPTSnapshot(config, { persist: false });
  const messages = snapshot.days.flatMap(day => day.messages);
  assert.deepEqual(messages.map(message => message.id).sort(), ['at-upper-bound', 'new', 'preserved', 'retried']);
  assert.equal(messages[0].text, 'Synthetic user request');
  const following = await prepareCollectionRequest(context);
  assert.equal(following.collection_scope.after, request.collection_scope.through);
  const discoveryOnly = { ...input, request_id: following.request_id, responses: input.responses.slice(0, 4) };
  await fs.writeFile(following.responses_file, JSON.stringify(discoveryOnly));
  const empty = await importCollectionResponses({ ...context, options: new Map([['--request', following.request_file], ['--responses', following.responses_file]]) });
  assert.equal(empty.acquisition_complete, true);
  assert.equal(empty.no_new_records, true);
  assert.equal(empty.next, 'chatgpt-publish --source ' + sourceId);

  await fs.writeFile(path.join(local, 'config.json'), JSON.stringify({ sourceId: 'codex-browser', sourceKind: 'codex', writerId: 'browser-writer' }));
  const calls = [];
  const sync = { state: 'synced', pending: false };
  const publishing = {
    scriptsRoot: scripts, options: new Map([['--source', sourceId]]),
    dependencies: {
      syncPublished: async (config, opts) => { calls.push(['pull', config.sourceId, opts.pullOnly]); return sync; },
      readRemoteSnapshot: async () => ({ root: 'current-browser-snapshot' }),
      planPublication: async (_, { remoteRoot }) => {
        assert.equal(remoteRoot, 'current-browser-snapshot');
        return { days: [{ date: '2026-11-06' }] };
      },
      runRefresh: async config => { calls.push(['publish', config.sourceId]); },
      getStatus: async () => ({ data_action: { state: 'completed', action: 'refresh' }, sync, integration: { usable: true } }),
    },
  };
  assert.equal((await publishPendingCollection(publishing)).state, 'completed');
  assert.deepEqual(calls, [['pull', 'codex-browser', true], ['publish', sourceId], ['pull', 'codex-browser', true]]);
  calls.length = 0;
  publishing.dependencies.planPublication = async () => ({ days: [] });
  assert.equal((await publishPendingCollection(publishing)).state, 'no_pending_publication');
  assert.deepEqual(calls, [['pull', 'codex-browser', true]]);
});

test('pending publication skips old failed history, retains a published day context, and preserves older public anchors', async t => {
  const f = await fixture(t), config = { ...f.config, dataRoot: path.join(f.root, 'AIdiaryData'), model: 'gpt-6-luna', reasoning: 'high' };
  const before = turn('prev', '2026-11-04T13:00:00+08:00'), sameDay = turn('same-day', '2026-11-05T13:00:00+08:00');
  const current = turn('current', '2026-11-05T15:00:00+08:00'), nextDay = turn('next-day', '2026-11-06T13:00:00+08:00');
  const capturedAt = '2026-11-05T06:00:00.000Z';
  const input = (...turns) => ({
    ...bundle(page('s', turns, { thread: { id: 's', kind: 'chatgpt', title: 'Synthetic', projectId: 'p', projectName: 'Project' } })),
    captured_at: capturedAt,
  });
  const summarize = async (_, day) => ({ projects: [{ project_id: 'p', project_name: 'Project', brief: 'Synthetic diary.', work: [day.date], results: [], blockers: [], next_steps: [], source_refs: ['s'] }], receipts: [] });
  await f.import(input(before, sameDay));
  await runUpdate(config, { readRemoteSnapshot: async () => null, summarizeDay: summarize });
  await publishSource(config, await prepareSourcePacket(config));
  const older = await prepareSourcePacket(config);
  await f.import({ ...input(before, sameDay, current, nextDay, turn('failed-old', '2026-09-22T13:00:00+08:00')), captured_at: '2026-11-07T10:00:00.000Z' });
  const plan = await planPublication(config);
  assert.equal(plan.after, capturedAt);
  assert.deepEqual(plan.days.map(day => [day.date, day.messages.length]), [['2026-11-05', 2], ['2026-11-06', 1]]);
  const dependencies = await scopedPublicationDependencies(config, plan);
  const collector = await dependencies.prepareCollectorConfig(config);
  const organized = [];
  await runUpdate(collector, { ...dependencies.engineDependencies, readRemoteSnapshot: async () => null, summarizeDay: async (c, day) => { organized.push(day.date); return summarize(c, day); } });
  const packet = await dependencies.prepareSourcePacket(collector);
  assert.deepEqual(organized, ['2026-11-05', '2026-11-06']);
  assert.deepEqual(packet.days.map(day => day.date), organized);
  await publishSource(config, packet);
  const after = await prepareSourcePacket(config);
  assert.deepEqual(after.days.find(day => day.date === '2026-11-04'), older.days.find(day => day.date === '2026-11-04'));
  assert.deepEqual(after.display.anchors['2026-11-04'], older.display.anchors['2026-11-04']);
  assert.deepEqual((await planPublication(config)).days, []);
});

test('endpoint default and bilingual menu descriptor agree on stable onboarding identity', () => {
  const collector = adapter.collectorOptions('chatgpt', {}, { scriptsRoot });
  assert.equal(collector.recordAdapter, 'chatgpt'); assert.equal(adapter.menu({ locale: 'zh' })[0].name, '更新 ChatGPT 网页聊天记录'); assert.equal(adapter.menu({ locale: 'en' })[0].action, 'chatgpt-sync');
  assert.equal(adapter.collectorOptions('chatgpt', {}, { scriptsRoot }, { recordRoot: collector.recordRoot }).recordRoot, collector.recordRoot);
});

test('ChatGPT opts into the shared exact unchanged integration reuse contract', async () => {
  const fields = await adapter.configFields({ recordRoot: 'synthetic-endpoint-root' });
  assert.equal(fields.reuseUnchangedIntegration, true); assert.equal(fields.recordRoot, 'synthetic-endpoint-root'); assert.equal(typeof fields.summaryEvidenceRules, 'string');
});

test('actual adapter material passes engine registry and public source packet validation without leaking private native metadata', async t => {
  const f = await fixture(t), config = { ...f.config, dataRoot: path.join(f.root, 'AIdiaryData'), model: 'gpt-6-luna', reasoning: 'high' };
  const input = bundle(
    { tool: 'list_projects', arguments: {}, response: response({ projects: [{ projectId: 'g-p-native', projectKind: 'chatgpt', label: 'Synthetic native project' }] }) },
    { tool: 'list_threads', arguments: {}, response: response({ pinnedThreads: [], threads: [{ id: 's', kind: 'chatgpt', title: 'Synthetic chat', projectId: 'g-p-native' }] }) },
    page('s', [turn('a', '2026-11-05T05:00:00+08:00')]),
  );
  const capturedAt = '2026-11-05T01:00:00.000Z';
  await f.import({ ...input, captured_at: capturedAt });
  const material = await collectChatGPTSnapshot(config), checkpoint = await readJson(path.join(config.runtimeRoot, 'chatgpt-records.json'));
  assert.deepEqual(Object.keys(material.projects[0]).sort(), ['id', 'name', 'paths']); assert.equal(checkpoint.projects[0].native.id, 'g-p-native');
  let summaries = 0;
  const dependencies = { readRemoteSnapshot: async () => null, summarizeDay: async () => {
    summaries++;
    return { projects: [{ project_id: 'g-p-native', project_name: 'Synthetic native project', brief: 'Discussed a synthetic task.', work: ['Discussed the supplied synthetic request.'], results: [], blockers: [], next_steps: [], source_refs: ['s'] }], receipts: [] };
  } };
  await runUpdate(config, dependencies);
  const packet = await prepareSourcePacket(config); assert.equal(validateSourcePacket(config, packet), packet); assert.equal(packet.projects[0].id, 'g-p-native'); assert.equal(packet.projects[0].name, 'Synthetic native project'); assert.equal(packet.projects[0].native, undefined);
  assert.equal(packet.days[0].coverage.user_message_counts.projects['g-p-native'].count, 1); assert.equal(summaries, 1);
  assert.deepEqual(packet.collection_checkpoint, { endpoint_sha256: hash(input.endpoint), through: capturedAt });
  const { collection_checkpoint, ...legacyPacket } = packet;
  await publishSource(config, legacyPacket);
  const freshScripts = path.join(f.root, 'NewScripts');
  const legacy = await prepareCollectionRequest({ scriptsRoot: freshScripts });
  assert.equal(legacy.boundary_basis, 'legacy_publication');
  assert.equal(legacy.collection_scope.mode, 'incremental');
  const published = await publishSource(config, packet);
  const capture = await capturePublishedSource(config);
  const manifest = capture.files.find(file => file.path.endsWith('/' + published.version + '/publication.json'));
  assert.deepEqual(JSON.parse(manifest.bytes).collection_checkpoint, collection_checkpoint);
  const remoteOnly = await prepareCollectionRequest({ scriptsRoot: freshScripts, options: new Map([['--endpoint', input.endpoint]]) });
  assert.equal(remoteOnly.source_id, null);
  assert.equal(remoteOnly.boundary_basis, 'published_import');
  assert.equal(remoteOnly.collection_scope.after, capturedAt);
  const anotherAccount = await prepareCollectionRequest({ scriptsRoot: freshScripts, options: new Map([['--endpoint', 'chatgpt:another-account']]) });
  assert.equal(anotherAccount.collection_scope.mode, 'history');
  // A v2 migration relocates publications but must not hide their real cursor.
  await fs.mkdir(path.join(config.dataRoot, 'published'));
  await fs.rename(path.join(config.dataRoot, 'sources'), path.join(config.dataRoot, 'published', 'sources'));
  await fs.writeFile(path.join(config.dataRoot, 'published', 'protocol.json'), '{}');
  const migrated = await prepareCollectionRequest({ scriptsRoot: freshScripts, options: new Map([['--endpoint', input.endpoint]]) });
  assert.equal(migrated.boundary_basis, 'published_import');
  assert.equal(migrated.collection_scope.after, capturedAt);
  await fs.rename(path.join(config.dataRoot, 'published', 'sources'), path.join(config.dataRoot, 'sources'));
  await fs.rm(path.join(config.dataRoot, 'published', 'protocol.json'));
  await runUpdate(config, { ...dependencies, summarizeDay: async () => assert.fail('unchanged material must reuse the first summary') }); await prepareSourcePacket(config); assert.equal(summaries, 1);
});
