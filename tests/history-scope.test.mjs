import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot, workspaceRoot, atomicJson, hash, readJson } from '../core/common.mjs';
import { normalizeHistoryScope, applyHistoryScope } from '../core/history-scope.mjs';
import { collectSnapshot } from '../agents/codex/scanner.mjs';
import { importCursorRecords, prepareCursorPacket, readCursorSnapshot, getCursorStatus, withCursorLock } from '../agents/cursor/records.mjs';

test('recent scope fixes 31 Shanghai diary days at selection and retains that start on later runs', () => {
  const before = normalizeHistoryScope('recent', { now: new Date('2026-10-13T03:59:59+08:00') });
  assert.equal(before.startAt, '2026-09-11T20:00:00.000Z');
  assert.equal(before.days, 31);
  assert.deepEqual(normalizeHistoryScope(before, { now: new Date('2027-01-01T00:00:00Z') }), before);
  const after = normalizeHistoryScope('recent', { now: new Date('2026-10-13T04:00:00+08:00') });
  assert.equal(after.startAt, '2026-09-12T20:00:00.000Z');
});

test('all and from-now normalize timestamp offsets and reject malformed or contradictory scope', () => {
  const now = new Date('2026-10-13T12:34:56.789+08:00');
  assert.deepEqual(normalizeHistoryScope('all', { now }), { mode: 'all', startAt: null, selectedAt: now.toISOString() });
  const scope = normalizeHistoryScope({ mode: 'from-now', selectedAt: '2026-10-13T12:34:56.789+08:00' });
  assert.equal(scope.startAt, now.toISOString());
  for (const input of [{ mode: 'unknown' }, { mode: 'recent', days: 30 }, { mode: 'all', days: 31 }, { mode: 'from-now', selectedAt: '2026-02-30T12:00:00Z' }, { mode: 'from-now', selectedAt: '2026-10-13T12:00:00' }, { mode: 'from-now', selectedAt: '2026-10-13T24:00:00Z' }, { mode: 'from-now', selectedAt: now.toISOString(), startAt: '2026-10-12T00:00:00Z' }]) assert.throws(() => normalizeHistoryScope(input), { code: 'HISTORY_SCOPE_INVALID' });
  assert.throws(() => applyHistoryScope({ days: [] }, { mode: 'from-now' }), { code: 'HISTORY_SCOPE_INVALID' });
});

const material = (id, timestamp, projectId = 'selected') => ({ id, sessionId: id, timestamp, role: 'user', text: id, projectId });
const day = (date, messages) => {
  const coverage = { status: 'complete', errors: [] };
  return { date, messages, coverage, external_refs: messages.map(message => message.sessionId), inputHash: hash({ version: 4, messages, coverage }) };
};

test('unconfigured and all scopes retain legacy snapshots and fingerprints unchanged', () => {
  const snapshot = { days: [day('2026-10-12', [material('old', '2026-10-12T05:00:00Z')])], projects: [{ id: 'selected' }] };
  assert.equal(applyHistoryScope(snapshot), snapshot);
  assert.equal(applyHistoryScope(snapshot, normalizeHistoryScope('all')), snapshot);
});

test('from-now filters within a diary day at the exact message time and prunes old projects and references', () => {
  const scope = normalizeHistoryScope('from-now', { now: new Date('2026-10-13T09:12:34.567+08:00') });
  const before = material('before', '2026-10-13T01:12:34.566Z', 'private-old');
  const at = material('at', scope.startAt);
  const futureDay = day('2026-10-14', [material('future', '2026-10-14T03:00:00Z')]);
  const snapshot = { days: [day('2026-10-12', [material('older-day', '2026-10-12T03:00:00Z', 'private-old')]), day('2026-10-13', [before, at]), futureDay], projects: [{ id: 'private-old', name: 'SECRET_OLD_PROJECT' }, { id: 'selected' }], errors: [{ date: '2026-10-12', code: 'old' }, { code: 'unknown' }], stats: { messages: 4, excludedCategories: {} } };
  const original = JSON.stringify(snapshot), selected = applyHistoryScope(snapshot, scope);
  assert.deepEqual(selected.days.map(item => item.date), ['2026-10-13', '2026-10-14']);
  assert.deepEqual(selected.days[0].messages.map(item => item.id), ['at']);
  assert.deepEqual(selected.days[0].external_refs, ['at']);
  assert.equal(selected.days[0].inputHash, hash({ version: 4, messages: [at], coverage: snapshot.days[1].coverage }));
  assert.equal(selected.days[1], futureDay);
  assert.deepEqual(selected.projects, [{ id: 'selected' }]);
  assert.deepEqual(selected.errors, [{ code: 'unknown' }]);
  assert.equal(selected.stats.messages, 2);
  assert.equal(selected.stats.historyScopeExcludedMessages, 2);
  assert.ok(!JSON.stringify(selected).includes('SECRET_OLD_PROJECT'));
  assert.equal(JSON.stringify(snapshot), original);
});

test('message snapshots filter by timestamps rather than array dates and retain only scoped export references', () => {
  const scope = normalizeHistoryScope('from-now', { now: new Date('2026-10-13T05:00:00Z') });
  const snapshot = { source_id: 'cursor-test', messages: [material('old', '2026-10-13T04:59:59.999Z', 'old-project'), material('at', scope.startAt), material('bad', 'unknown')], projects: [{ id: 'old-project' }, { id: 'selected' }], exports: [{ digest: 'export', record_ids: ['old', 'at', 'bad'] }], digest: 'old-digest' };
  const selected = applyHistoryScope(snapshot, scope);
  assert.deepEqual(selected.messages.map(item => item.id), ['at']);
  assert.deepEqual(selected.exports[0].record_ids, ['at']);
  assert.equal(selected.digest, hash({ version: 1, source_id: selected.source_id, projects: selected.projects, messages: selected.messages, exports: selected.exports }));
});

test('a partial producer day reports only scoped records and ignores older-message count changes in its fingerprint', () => {
  const scope = normalizeHistoryScope('from-now', { now: new Date('2026-10-13T05:00:00Z') });
  const selected = material('selected', scope.startAt), before = material('old', '2026-10-13T04:00:00Z');
  const source = messages => ({ days: [{ ...day('2026-10-13', messages), coverage: { status: 'partial', record_count: messages.length } }], projects: [{ id: 'selected' }] });
  const first = applyHistoryScope(source([before, selected]), scope);
  const later = applyHistoryScope(source([before, material('older-added', '2026-10-13T03:00:00Z'), selected]), scope);
  assert.equal(first.days[0].coverage.record_count, 1);
  assert.equal(first.days[0].inputHash, later.days[0].inputHash);
});

async function fixture(t, prefix) {
  const parent = path.join(scriptsRoot, '.local', 'history-scope-tests');
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, prefix));
  t.after(async () => { assert.ok(root.startsWith(parent + path.sep)); await fs.rm(root, { recursive: true, force: true }); });
  return { root, config: { scriptsRoot, workspaceRoot, runtimeRoot: path.join(root, 'runtime'), dataRoot: path.join(root, 'data'), sourceId: prefix.startsWith('cursor') ? 'cursor-scope-test' : 'codex-scope-test', writerId: 'scope-writer', timezone: 'Asia/Shanghai', dayBoundaryHour: 4 } };
}

async function nativeRecords(config, messages) {
  config.codexHome = path.join(path.dirname(config.runtimeRoot), 'source');
  const file = path.join(config.codexHome, 'sessions', 'test.jsonl');
  await fs.mkdir(path.dirname(file), { recursive: true });
  const events = [{ type: 'session_meta', timestamp: '2026-10-13T00:00:00Z', payload: { id: 'scope-session', cwd: '', thread_source: 'user' } }, ...messages.map(message => ({ type: 'response_item', timestamp: message.timestamp, payload: { type: 'message', id: message.id, role: 'user', content: [{ type: 'input_text', text: message.text }] } }))];
  await fs.writeFile(file, events.map(event => JSON.stringify(event)).join('\n') + '\n');
  return file;
}

test('Codex cached and incremental scans reapply fixed scope before saving any model snapshot', async t => {
  const { config } = await fixture(t, 'codex-');
  const scope = normalizeHistoryScope('from-now', { now: new Date('2026-10-13T05:00:00Z') });
  const file = await nativeRecords(config, [material('old', '2026-10-13T04:00:00Z'), material('at', scope.startAt)]);
  const raw = await fs.readFile(file), legacy = await collectSnapshot(config);
  assert.equal(legacy.stats.messages, 2);
  config.historyScope = scope;
  const filtered = await collectSnapshot(config), stored = await readJson(path.join(config.runtimeRoot, 'snapshot.json'));
  assert.equal(filtered.stats.cachedFiles, 1);
  assert.deepEqual(stored.days.flatMap(item => item.messages.map(message => message.id)), ['at']);
  assert.equal((await collectSnapshot(config)).days[0].inputHash, filtered.days[0].inputHash);
  assert.deepEqual(await fs.readFile(file), raw);
  const later = { type: 'response_item', timestamp: '2026-10-14T05:00:00Z', payload: { type: 'message', id: 'future', role: 'user', content: [{ type: 'input_text', text: 'future' }] } };
  await fs.appendFile(file, JSON.stringify(later) + '\n');
  const incremental = await collectSnapshot(config);
  assert.deepEqual(incremental.days.flatMap(item => item.messages.map(message => message.id)), ['at', 'future']);
  assert.equal(incremental.days[0].inputHash, filtered.days[0].inputHash);
  config.historyScope = normalizeHistoryScope('from-now', { now: new Date('2026-10-14T05:00:00.001Z') });
  assert.equal((await collectSnapshot(config)).days.length, 0);
});

test('recent Codex scan admits the first 04:00 boundary and later future records without moving the cutoff', async t => {
  const { config } = await fixture(t, 'codex-recent-');
  config.historyScope = normalizeHistoryScope('recent', { now: new Date('2026-10-13T12:00:00+08:00') });
  await nativeRecords(config, [material('before', '2026-09-12T19:59:59.999Z'), material('boundary', config.historyScope.startAt), material('future', '2026-11-01T04:00:00Z')]);
  const selected = await collectSnapshot(config);
  assert.deepEqual(selected.days.flatMap(item => item.messages.map(message => message.id)), ['boundary', 'future']);
  assert.deepEqual(selected.days.map(item => item.date), ['2026-09-13', '2026-11-01']);
});

async function cursorRecords(config, messages) {
  config.sourceKind = 'cursor'; config.model = 'grok-4.7'; config.reasoning = 'low'; config.grokBackend = 'external'; config.maxPromptBytes = 131072;
  const file = path.join(config.runtimeRoot, 'scope-export.json');
  await atomicJson(file, { schema_version: 1, provenance: { producer: 'cursor', export_method: 'synthetic-history-scope-test', exported_at: '2026-10-13T12:00:00Z', coverage: 'partial' }, messages: messages.map(message => ({ id: message.id, session_id: message.sessionId, timestamp: message.timestamp, role: message.role, text: message.text, project: { key: message.projectId, name: message.projectId } })) });
  await importCursorRecords(config, file);
}

const summarize = async (_, material) => ({ projects: [...new Map(material.messages.map(message => [message.projectId, message])).values()].map(message => ({ project_id: message.projectId, project_name: message.projectName, brief: message.text, work: [], results: [], blockers: [], next_steps: [], source_refs: [...new Set(material.messages.filter(item => item.projectId === message.projectId).map(item => item.sessionId))] })), receipts: [] });

test('Cursor scopes model materials and project registry while keeping the full private evidence checkpoint', async t => {
  const { config } = await fixture(t, 'cursor-');
  config.historyScope = normalizeHistoryScope('from-now', { now: new Date('2026-10-13T05:00:00Z') });
  await cursorRecords(config, [material('SECRET_OLD_MESSAGE', '2026-10-13T04:59:59.999Z', 'SECRET_OLD_PROJECT'), material('selected-material', config.historyScope.startAt)]);
  const checkpoint = path.join(config.runtimeRoot, 'cursor-inbox', 'records.json'), before = await fs.readFile(checkpoint), inputs = [];
  const options = { summarize: async (selected, material) => { inputs.push(material); return summarize(selected, material); } };
  const packet = await withCursorLock(config, () => prepareCursorPacket(config, options));
  assert.equal((await readCursorSnapshot(config)).messages.length, 2);
  assert.deepEqual(await fs.readFile(checkpoint), before);
  assert.ok(!JSON.stringify(inputs).includes('SECRET_OLD_MESSAGE'));
  assert.ok(!JSON.stringify(packet).includes('SECRET_OLD_PROJECT'));
  assert.equal(packet.projects.length, 1);
  const status = await getCursorStatus(config);
  assert.equal(status.records, 1); assert.equal(status.days, 1);
  await withCursorLock(config, () => prepareCursorPacket(config, options));
  assert.equal(inputs.length, 1);
  config.historyScope = normalizeHistoryScope('from-now', { now: new Date('2026-10-13T05:00:00.001Z') });
  await assert.rejects(withCursorLock(config, () => prepareCursorPacket(config, options)), { code: 'HISTORY_SCOPE_EMPTY' });
  assert.equal((await getCursorStatus(config)).state, 'awaiting_records');
  assert.equal(inputs.length, 1);
  await cursorRecords(config, [material('new-future-material', '2026-10-14T05:00:00Z')]);
  const next = await withCursorLock(config, () => prepareCursorPacket(config, options));
  assert.deepEqual(next.days.map(item => item.date), ['2026-10-14']);
  assert.equal(inputs.length, 2);
});
