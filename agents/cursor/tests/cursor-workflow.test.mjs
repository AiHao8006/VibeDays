import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot, workspaceRoot, readJson } from '../../../core/common.mjs';
import { runPush, runRefresh, getStatus } from '../../../core/workflow.mjs';
import { startServer } from '../../../app/server.mjs';

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'cursor-workflow-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { workspaceRoot, scriptsRoot, runtimeRoot: root, dataRoot: path.join(root, 'data'), sourceId: 'cursor-workflow-test', writerId: 'writer-cursor-workflow', sourceKind: 'cursor', sourceLabel: 'Cursor synthetic workflow', timezone: 'Asia/Shanghai', dayBoundaryHour: 4, model: 'grok-4.7', reasoning: 'low', grokBackend: 'external', port: 0, syncIntervalMs: 0 };
}
function dependencies(calls) {
  return { assertUpdateWriter: async () => calls.push('writer'), publishedSourceInputHash: async () => { calls.push('input'); return null; }, prepareCursorPacket: async () => { calls.push('cursor-grok'); return {}; }, prepareSourcePacket: async () => { throw new Error('native packet forbidden'); }, organizeSourcePacket: async () => { throw new Error('native curation forbidden'); }, runLocalUpdate: async () => { throw new Error('Codex history forbidden'); }, publishSource: async (_, _packet, options) => { assert.equal(options.expectedInputHash, null); calls.push('publish'); return {}; }, runSync: async (_, options) => { calls.push(options.pullOnly ? 'pull' : options.operation); return { state: 'synced', pending: false }; }, collectIntegrationInput: async () => { calls.push('integration-input'); return { inputHash: 'input' }; }, organizeIntegration: async () => { calls.push('integration-grok'); return {}; }, publishIntegration: async () => { calls.push('integration-publish'); return { version: 'integrated-fixture' }; }, captureIntegration: async () => ({ inputHash: 'input' }), integrationReadStatus: async () => ({ state: 'ready', usable: true, version: 'integrated-fixture', input_hash: 'input', current_input_hash: 'input' }) };
}
test('Cursor push and refresh use its adapter and model path while preserving shared integration flow', async t => {
  const config = await fixture(t), calls = [], deps = dependencies(calls);
  await runPush(config, deps);
  assert.deepEqual(calls, ['writer', 'input', 'cursor-grok', 'publish', 'push']);
  calls.length = 0; await runRefresh(config, deps);
  assert.deepEqual(calls, ['pull', 'writer', 'input', 'cursor-grok', 'publish', 'integration-input', 'integration-grok', 'integration-publish', 'refresh']);
});
test('automatic Cursor collection stays under the collector lock before Luna publication', async t => {
  const config = { ...await fixture(t), processingBackend: 'codex-luna', model: 'gpt-6-luna', reasoning: 'high', cursorAutoExport: true };
  const calls = [], deps = dependencies(calls);
  deps.exportCursorRecords = async selected => { assert.equal(selected.sourceKind, 'cursor'); calls.push('export-cursor'); return { file: path.join(config.runtimeRoot, 'records.json'), report: { exported_at: '2026-10-12T14:00:00Z' } }; };
  deps.importCursorRecords = async (_, file, { heldLock }) => { assert.ok(heldLock.instanceId); assert.equal(heldLock.pid, process.pid); assert.equal(file, path.join(config.runtimeRoot, 'records.json')); calls.push('import-cursor'); return { imported: 4, total: 801 }; };
  await runPush(config, deps);
  assert.deepEqual(calls, ['export-cursor', 'import-cursor', 'writer', 'input', 'cursor-grok', 'publish', 'push']);
  const action = await readJson(path.join(config.runtimeRoot, 'action-status.json'));
  assert.equal(action.collected_records, 801); assert.equal(action.imported_records, 4); assert.equal(action.export_cutoff, '2026-10-12T14:00:00Z');
});
test('failed automatic export cannot publish or invoke the native Codex scanner', async t => {
  const config = { ...await fixture(t), cursorAutoExport: true }, calls = [], deps = dependencies(calls);
  deps.exportCursorRecords = async () => { throw Object.assign(new Error('database unavailable'), { code: 'CURSOR_DATABASE_REQUIRED' }); };
  await assert.rejects(runRefresh(config, deps), { code: 'CURSOR_DATABASE_REQUIRED' });
  assert.deepEqual(calls, ['pull']);
  assert.equal((await readJson(path.join(config.runtimeRoot, 'action-status.json'))).phase, 'collecting');
});
test('Cursor external waiting records actionable status and never publishes an incomplete packet', async t => {
  const config = await fixture(t), calls = [], deps = dependencies(calls);
  deps.prepareCursorPacket = async () => { throw Object.assign(new Error('external required'), { code: 'GROK_EXTERNAL_REQUIRED', requestPath: path.join(config.runtimeRoot, 'request.json'), resultPath: path.join(config.runtimeRoot, 'result.json'), promptHash: 'a'.repeat(64) }); };
  await assert.rejects(runPush(config, deps), { code: 'GROK_EXTERNAL_REQUIRED' });
  assert.ok(!calls.includes('publish'));
  const action = await readJson(path.join(config.runtimeRoot, 'action-status.json'));
  assert.equal(action.state, 'failed'); assert.match(action.error_message, /Cursor.*Grok 4.7/); assert.equal(action.prompt_hash, 'a'.repeat(64));
  assert.match((await getStatus(config)).error, /Cursor.*Grok 4.7/);
});
test('Cursor loopback service exposes its independent model and profile without exporting private records', async t => {
  const config = await fixture(t);
  const api = { getStatus: async () => ({ state: 'idle' }), readDays: async () => ({ days: [] }) };
  const server = await startServer(config, { openBrowser: false, update: false, api });
  try {
    const health = await (await fetch(server.url + '/api/health')).json();
    assert.equal(health.model, 'grok-4.7'); assert.equal(health.reasoningEffort, 'low'); assert.equal(health.backend, 'external'); assert.equal(health.sourceKind, 'cursor');
    assert.equal((await fetch(server.url + '/.local/cursor-inbox/records.json')).status, 404);
    assert.equal((await fetch(server.url + '/grok-external/request-test.json')).status, 404);
  } finally { await server.close(); }
});
test('Cursor Luna service reports the processing model while keeping the source identity', async t => {
  const config = { ...await fixture(t), processingBackend: 'codex-luna', model: 'gpt-6-luna', reasoning: 'high', cursorAutoExport: true };
  const server = await startServer(config, { openBrowser: false, update: false, api: { getStatus: async () => ({ state: 'idle' }), readDays: async () => ({ days: [] }) } });
  try {
    const health = await (await fetch(server.url + '/api/health')).json();
    assert.equal(health.sourceId, config.sourceId); assert.equal(health.sourceKind, 'cursor'); assert.equal(health.model, 'gpt-6-luna'); assert.equal(health.reasoningEffort, 'high'); assert.equal(health.backend, 'codex-luna'); assert.equal(health.autoCollect, true); assert.equal(health.autoUpdateOnOpen, false);
  } finally { await server.close(); }
});
