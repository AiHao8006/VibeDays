import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot, readJson, acquireLock } from '../core/common.mjs';
import { configureRecordsSettings } from '../app/records-settings.mjs';
import { runCollectorCommand } from '../app/records-command.mjs';
import { collectorOnce } from '../core/records/collector.mjs';
import { memoryRecordsRepository } from './helpers/records-remote.mjs';
import { readHistoryImport, requestHistoryImport } from '../core/records/history.mjs';
import { normalizeHistoryScope } from '../core/history-scope.mjs';

const selectedAt = new Date('2026-11-25T10:00:00Z'), fingerprint = 'a'.repeat(64);
const row = (id, time) => ({ id, sessionId: 'real-shaped-native-session', role: 'user', timestamp: time, text: 'Synthetic native text ' + id });
async function fixture(t, history = '7d') {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'record-history-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }));
  const config = { scriptsRoot: path.join(root, 'Scripts'), workspaceRoot: root, dataRoot: path.join(root, 'Data') };
  await fs.mkdir(config.scriptsRoot);
  const registration = { platform: 'codex', recordRoot: path.join(root, 'Native'), ...(history ? { history } : {}) };
  return { root, config, registration, roots: { scriptsRoot: config.scriptsRoot, workspaceRoot: root }, client: memoryRecordsRepository() };
}
const enroll = async f => (await configureRecordsSettings(f.config, { enabled: true, repository: 'example/diary' }, { registrations: [f.registration], now: selectedAt, fingerprint })).settings.endpoints[0];
const uploaded = f => [...f.client.snapshot()].filter(([name]) => name.endsWith('.jsonl')).flatMap(([, text]) => text.trim().split('\n').slice(1).map(JSON.parse));

test('new enrollment requires an explicit history choice before creating private state or a writer', async t => {
  const f = await fixture(t, null);
  await assert.rejects(enroll(f), error => error.code === 'RECORDS_HISTORY_CHOICE_REQUIRED' && error.history_choices.map(item => item.value).join(',') === '7d,30d,all');
  assert.deepEqual(await fs.readdir(f.config.scriptsRoot), []);
  for (const extra of [{ baseline_at: '1970-01-01T00:00:00.000Z' }, { history_scope: { mode: 'all', selectedAt: selectedAt.toISOString(), startAt: null } }]) {
    await assert.rejects(configureRecordsSettings(f.config, {}, { registrations: [{ ...f.registration, ...extra }], now: selectedAt, fingerprint }), error => ['RECORDS_HISTORY_CHOICE_REQUIRED', 'RECORDS_HISTORY_INVALID'].includes(error.code));
    assert.deepEqual(await fs.readdir(f.config.scriptsRoot), []);
  }
});

test('the real Codex adapter and shared collector include the exact historical start and reject its preceding millisecond', async t => {
  const f = await fixture(t), endpoint = await enroll(f), start = endpoint.baseline_at;
  await fs.mkdir(path.join(f.registration.recordRoot, 'sessions'), { recursive: true });
  const session = [
    { type: 'session_meta', payload: { id: 'native-boundary-session', cwd: '/synthetic/project', timestamp: start } },
    ...[new Date(Date.parse(start) - 1).toISOString(), start, new Date(Date.parse(start) + 1).toISOString()].map((timestamp, index) => ({ timestamp, type: 'event_msg', payload: { type: 'user_message', message: 'Synthetic boundary ' + index } })),
  ];
  await fs.writeFile(path.join(f.registration.recordRoot, 'sessions', 'boundary.jsonl'), session.map(JSON.stringify).join('\n') + '\n');
  const result = await collectorOnce(f.config, { client: f.client, fingerprint, now: selectedAt });
  assert.equal(result.pending, false);
  assert.deepEqual(uploaded(f).map(message => message.timestamp), [start, new Date(Date.parse(start) + 1).toISOString()]);
});

test('internal migration preserves a saved legacy 31-day scope without exposing it as a new registration choice', async t => {
  const f = await fixture(t, null), scope = normalizeHistoryScope('recent', { now: selectedAt });
  const configured = await configureRecordsSettings(f.config, {}, { registrations: [f.registration], historyScope: scope, now: new Date('2026-12-25T10:00:00Z'), fingerprint });
  const endpoint = configured.settings.endpoints[0];
  assert.deepEqual(endpoint.history_scope, scope); assert.equal(endpoint.baseline_at, scope.startAt);
  assert.equal(endpoint.baseline_origin, 'legacy-profile-history');
  const other = { platform: 'codex', recordRoot: path.join(f.root, 'Another'), history: 'recent' };
  await assert.rejects(configureRecordsSettings(f.config, {}, { registrations: [other], fingerprint }), { code: 'RECORDS_HISTORY_INVALID' });
});

test('public --set cannot replace generated endpoints or widen history before or after any scan', async t => {
  for (const scanned of [false, true]) await t.test(scanned ? 'existing checkpoint' : 'zero scan', async subtest => {
    const f = await fixture(subtest, 'from-now'), endpoint = await enroll(f);
    if (scanned) await collectorOnce(f.config, { client: f.client, fingerprint, collect: async () => ({ messages: [] }) });
    const file = path.join(f.config.scriptsRoot, '.local', 'records-settings.json'), before = await fs.readFile(file, 'utf8');
    const checkpointFile = path.join(f.config.scriptsRoot, '.local', 'records', 'endpoints', endpoint.endpoint_id, 'checkpoint.json');
    const checkpoint = await fs.readFile(checkpointFile, 'utf8').catch(() => null);
    for (const patch of [{ endpoints: [{ ...endpoint, baseline_at: '1970-01-01T00:00:00.000Z' }] }, { baseline_at: '1970-01-01T00:00:00.000Z' }, { history_scope: { mode: 'all' } }]) {
      await assert.rejects(runCollectorCommand(['configure', '--set', JSON.stringify(patch)], f.roots), { code: 'RECORDS_SETTINGS_READ_ONLY' });
      assert.equal(await fs.readFile(file, 'utf8'), before);
      assert.equal(await fs.readFile(checkpointFile, 'utf8').catch(() => null), checkpoint);
    }
    await runCollectorCommand(['configure', '--set', '{"intervalMs":120000}'], f.roots);
    assert.equal((await runCollectorCommand(['status'], f.roots)).interval_ms, 120000);
  });
});

test('7d, 30d and all retain their submitted start and import real pre-enrollment messages within that scope', async t => {
  const rows = [row('old', '2026-01-01T10:00:00Z'), row('month', '2026-11-01T10:00:00Z'), row('week', '2026-11-24T10:00:00Z')];
  for (const [choice, ids] of [['7d', ['week']], ['30d', ['month', 'week']], ['all', ['old', 'month', 'week']]]) await t.test(choice, async subtest => {
    const f = await fixture(subtest, choice), endpoint = await enroll(f);
    assert.equal(endpoint.created_at, selectedAt.toISOString());
    assert.equal(endpoint.history_scope.mode, choice);
    const dependencies = { client: f.client, fingerprint, now: selectedAt, collect: async () => ({ messages: rows }) };
    const first = await collectorOnce(f.config, dependencies);
    assert.equal(first.pending, false); assert.deepEqual(uploaded(f).map(message => message.id).sort(), ids.sort());
    assert.equal((await collectorOnce(f.config, { ...dependencies, now: new Date('2026-12-20T10:00:00Z') })).endpoints[0].uploaded, 0);
    const retry = await configureRecordsSettings(f.config, {}, { registrations: [{ platform: 'codex', recordRoot: f.registration.recordRoot }], now: new Date('2026-12-20T10:00:00Z'), fingerprint });
    assert.equal(retry.settings.endpoints[0].baseline_at, endpoint.baseline_at);
    assert.equal(retry.settings.endpoints[0].writer_id, endpoint.writer_id);
    assert.equal((await runCollectorCommand(['status'], f.roots)).endpoints[0].history.registered_at, selectedAt.toISOString());
  });
});

test('explicit import widens an existing from-now endpoint, preserves native deduplication and survives lost acknowledgement', async t => {
  const f = await fixture(t, 'from-now'), endpoint = await enroll(f);
  const rows = [row('old', '2026-11-20T10:00:00Z'), row('new', '2026-11-26T10:00:00Z')];
  const dependencies = { client: f.client, fingerprint, now: selectedAt, collect: async () => ({ messages: rows }) };
  await collectorOnce(f.config, dependencies); assert.deepEqual(uploaded(f).map(value => value.id), ['new']);
  f.client.loseAcknowledgement = true;
  const first = await runCollectorCommand(['import-history', '--source', endpoint.endpoint_id, '--history', '7d'], f.roots, { ...dependencies, platform: 'linux' });
  assert.equal(first.pending, true);
  const receipt = await readHistoryImport(f.config, endpoint);
  const after = await collectorOnce(f.config, { ...dependencies, now: new Date('2026-12-20T10:00:00Z') });
  assert.equal(after.pending, false); assert.deepEqual(uploaded(f).map(value => value.id).sort(), ['new', 'old']);
  const retried = await runCollectorCommand(['import-history', '--source', endpoint.endpoint_id, '--history', '7d'], f.roots, { ...dependencies, now: new Date('2026-12-25T10:00:00Z'), platform: 'linux' });
  assert.equal(retried.endpoints[0].uploaded, 0); assert.deepEqual((await readHistoryImport(f.config, endpoint)).requests, receipt.requests);
  const checkpoint = await readJson(path.join(f.config.scriptsRoot, '.local', 'records', 'endpoints', endpoint.endpoint_id, 'checkpoint.json'));
  assert.equal(checkpoint.baseline_at, endpoint.baseline_at); assert.equal(checkpoint.writer_id, endpoint.writer_id); assert.equal(checkpoint.confirmed_head.sequence, 2);
});

test('offline submitted import persists its start, and widening never narrows later eligible deferred answers', async t => {
  const f = await fixture(t, 'from-now'), endpoint = await enroll(f); let complete = false;
  const collect = async () => ({ messages: complete ? [{ ...row('old-answer', '2026-11-01T10:00:00Z'), role: 'assistant' }] : [], deferred_records: complete ? [] : [{ id: 'old-answer', session_id: 's', timestamp: '2026-11-01T10:00:00Z', reason: 'unfinished' }] });
  const original = f.client.getRepository; f.client.getRepository = async () => { throw Object.assign(new Error('offline'), { code: 'OFFLINE' }); };
  const args = ['import-history', '--source', endpoint.endpoint_id, '--history', 'all'];
  const dependencies = { client: f.client, fingerprint, now: selectedAt, collect, platform: 'linux' };
  assert.equal((await runCollectorCommand(args, f.roots, dependencies)).pending, true);
  const initial = await readHistoryImport(f.config, endpoint); assert.equal(initial.requests.all.selectedAt, selectedAt.toISOString());
  assert.equal((await runCollectorCommand(['status'], f.roots)).endpoints[0].history.import_state, 'requested');
  f.client.getRepository = original;
  await runCollectorCommand(args, f.roots, { ...dependencies, now: new Date('2026-12-25T10:00:00Z') });
  assert.equal((await readHistoryImport(f.config, endpoint)).requests.all.selectedAt, selectedAt.toISOString());
  await runCollectorCommand(['import-history', '--source', endpoint.endpoint_id, '--history', '7d'], f.roots, dependencies);
  assert.equal((await readHistoryImport(f.config, endpoint)).effective_start_at, '1970-01-01T00:00:00.000Z');
  complete = true; const later = await collectorOnce(f.config, dependencies);
  assert.equal(later.endpoints[0].uploaded, 1); assert.equal(uploaded(f)[0].id, 'old-answer');
  assert.equal((await runCollectorCommand(['status'], f.roots)).endpoints[0].history.import_state, 'completed');
});

test('desktop history import is forwarded to the tray and rejects missing choice or ambiguous source', async t => {
  const f = await fixture(t), endpoint = await enroll(f), calls = [];
  const result = await runCollectorCommand(['import-history', '--source', endpoint.endpoint_id, '--history', '30d'], f.roots, { fingerprint, platform: 'win32', desktopWork: async (config, action, options) => { calls.push({ role: config.collectorOnly, action, options }); return { state: 'completed', model_called: false }; } });
  assert.equal(result.model_called, false); assert.deepEqual(calls, [{ role: true, action: 'upload', options: { endpointIds: [endpoint.endpoint_id], historyChoice: '30d' } }]);
  await assert.rejects(runCollectorCommand(['import-history', '--source', endpoint.endpoint_id], f.roots), { code: 'RECORDS_HISTORY_CHOICE_REQUIRED' });
  await assert.rejects(runCollectorCommand(['import-history', '--history', '7d'], f.roots), { code: 'RECORDS_HISTORY_SOURCE_REQUIRED' });
});

test('a busy collector saves the submitted range before its lease and keeps it fixed a month later', async t => {
  const f = await fixture(t, 'from-now'), endpoint = await enroll(f);
  const lease = await acquireLock(f.config, path.join(f.config.scriptsRoot, '.local', 'records', 'collector.lock'));
  const dependencies = { client: f.client, fingerprint, platform: 'linux', now: selectedAt, collect: async () => ({ messages: [row('eligible', '2026-11-24T10:00:00Z')] }) };
  const args = ['import-history', '--source', endpoint.endpoint_id, '--history', '7d'];
  try {
    const busy = await runCollectorCommand(args, f.roots, dependencies);
    assert.equal(busy.state, 'busy'); assert.equal(busy.pending, true);
    assert.equal(busy.endpoints[0].history.import_state, 'requested');
    assert.equal((await readHistoryImport(f.config, endpoint)).requests['7d'].selectedAt, selectedAt.toISOString());
  } finally { await lease.release(); }
  const retried = await runCollectorCommand(args, f.roots, { ...dependencies, now: new Date('2026-12-25T10:00:00Z') });
  assert.equal(retried.pending, false); assert.equal(retried.endpoints[0].uploaded, 1);
  assert.equal((await readHistoryImport(f.config, endpoint)).requests['7d'].selectedAt, selectedAt.toISOString());
});

test('direct collector history requests also persist before a busy lease', async t => {
  const f = await fixture(t, 'from-now'), endpoint = await enroll(f);
  const lease = await acquireLock(f.config, path.join(f.config.scriptsRoot, '.local', 'records', 'collector.lock'));
  try {
    assert.equal((await collectorOnce(f.config, { client: f.client, fingerprint, historyChoice: '7d', now: selectedAt })).state, 'busy');
    assert.equal((await readHistoryImport(f.config, endpoint)).requests['7d'].selectedAt, selectedAt.toISOString());
  } finally { await lease.release(); }
});

test('concurrent range submissions retain every choice and an older scan cannot complete a wider request', async t => {
  const f = await fixture(t, 'from-now'), endpoint = await enroll(f);
  await Promise.all(['7d', '30d', 'all'].map(choice => requestHistoryImport(f.config, endpoint, choice, { fingerprint, now: selectedAt })));
  const saved = await readHistoryImport(f.config, endpoint);
  assert.deepEqual(Object.keys(saved.requests).sort(), ['30d', '7d', 'all']);
  assert.equal(saved.revision, 3); assert.equal(saved.effective_start_at, '1970-01-01T00:00:00.000Z');

  const other = await fixture(t, 'from-now'), own = await enroll(other);
  let begin, continueScan;
  const scanning = new Promise(resolve => { begin = resolve; });
  const resume = new Promise(resolve => { continueScan = resolve; });
  const round = collectorOnce(other.config, { client: other.client, fingerprint, now: selectedAt, historyChoice: '7d', collect: async () => { begin(); await resume; return { messages: [] }; } });
  await scanning;
  try { await requestHistoryImport(other.config, own, 'all', { fingerprint, now: selectedAt }); }
  finally { continueScan(); }
  assert.equal((await round).pending, true);
  const widened = await readHistoryImport(other.config, own);
  assert.equal(widened.revision, 2); assert.equal(widened.progress.state, 'requested');
  assert.deepEqual(Object.keys(widened.requests).sort(), ['7d', 'all']);
});

test('paused or failed desktop startup retains submitted intent without running an upload', async t => {
  for (const paused of [true, false]) await t.test(paused ? 'paused' : 'launcher failed', async subtest => {
    const f = await fixture(subtest, 'from-now'), endpoint = await enroll(f);
    if (paused) await configureRecordsSettings(f.config, { paused: true });
    let calls = 0;
    const invoke = now => runCollectorCommand(['import-history', '--source', endpoint.endpoint_id, '--history', '7d'], f.roots, { fingerprint, platform: 'win32', now, desktopWork: async () => { calls++; throw new Error('synthetic startup failure'); } });
    if (paused) { const result = await invoke(selectedAt); assert.equal(result.state, 'disabled'); assert.equal(result.pending, true); assert.equal(calls, 0); }
    else await assert.rejects(invoke(selectedAt), /synthetic startup failure/);
    assert.equal((await readHistoryImport(f.config, endpoint)).requests['7d'].selectedAt, selectedAt.toISOString());
    if (paused) await invoke(new Date('2026-12-25T10:00:00Z')); else await assert.rejects(invoke(new Date('2026-12-25T10:00:00Z')), /synthetic startup failure/);
    assert.equal((await readHistoryImport(f.config, endpoint)).requests['7d'].selectedAt, selectedAt.toISOString());
  });
});

test('damaged real Codex JSONL remains partial with safe diagnostics instead of claiming historical completion', async t => {
  const f = await fixture(t, 'from-now'), endpoint = await enroll(f);
  await fs.mkdir(path.join(f.registration.recordRoot, 'sessions'), { recursive: true });
  await fs.writeFile(path.join(f.registration.recordRoot, 'sessions', 'damaged.jsonl'), JSON.stringify({ type: 'session_meta', payload: { id: 'damaged-native-session', cwd: '/synthetic/private-path', timestamp: selectedAt.toISOString() } }) + '\n{broken-line\n');
  const result = await collectorOnce(f.config, { client: f.client, fingerprint, historyChoice: 'all', now: selectedAt });
  assert.equal(result.pending, true); assert.equal(result.endpoints[0].state, 'partial');
  assert.equal(result.endpoints[0].has_more, false); assert.equal(result.endpoints[0].coverage.source_partial, true);
  assert.equal(result.endpoints[0].history.import_state, 'partial');
  const status = await runCollectorCommand(['status'], f.roots);
  assert.equal(status.endpoints[0].history.import_state, 'partial');
  assert.deepEqual(status.endpoints[0].history.source, { status: 'partial', reason: 'adapter_scope_limited' });
  assert.equal(status.endpoints[0].coverage.source.status, 'partial');
  assert.ok(!JSON.stringify(status).includes('broken-line')); assert.ok(!JSON.stringify(status).includes('/synthetic/private-path'));
});

test('deferred answers outside the selected range do not block that historical import', async t => {
  const f = await fixture(t, 'from-now'), endpoint = await enroll(f);
  const result = await collectorOnce(f.config, { client: f.client, fingerprint, historyChoice: '7d', now: selectedAt, collect: async () => ({ messages: [], coverage: { status: 'partial', source_partial: false, deferred_assistant_records: 1 }, deferred_records: [{ id: 'old', timestamp: '2026-01-01T00:00:00Z', reason: 'unfinished' }] }) });
  assert.equal(result.pending, false); assert.equal(result.endpoints[0].state, 'completed');
  assert.equal((await readHistoryImport(f.config, endpoint)).progress.state, 'completed');
});
