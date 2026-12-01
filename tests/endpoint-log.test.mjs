import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot } from '../core/common.mjs';
import { createEndpointLog, endpointLogPaths, readEndpointWatcher, watcherProof, writeEndpointWatcher } from '../core/records/endpoint-log.mjs';
import { collectorWatch } from '../core/records/collector.mjs';
import { runCollectorCommand } from '../app/records-command.mjs';

const endpoint = { endpoint_id: 'd' + 'c'.repeat(32) + '-codex-1', device_id: 'c'.repeat(32), platform: 'codex', slot: 1, label: 'Synthetic_codex_1', writer_id: '01234567-89ab-4cde-8fab-0123456789ab', recordRoot: path.resolve('synthetic-source'), baseline_at: '2026-11-20T00:00:00Z' };
async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'endpoint-log-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const config = { workspaceRoot: root, scriptsRoot: path.join(root, 'scripts'), records: { enabled: false, endpoints: [endpoint] } };
  await fs.mkdir(config.scriptsRoot); return config;
}
test('endpoint logs retain bounded metadata, actual process identity and one rotated file without text or credentials', async t => {
  const config = await fixture(t), log = createEndpointLog(config, endpoint.endpoint_id, 'upload', { maximumBytes: 2048 });
  for (let index = 0; index < 20; index++) await log.record('round-finished', { state: 'pending', uploaded: index, pending: true, pid: 123, text: 'PRIVATE_TRANSCRIPT', token: 'PRIVATE_TOKEN', error: Object.assign(new Error('PRIVATE_ERROR'), { code: 'SYNTHETIC_FAILURE' }) });
  assert.equal(log.writeError, null);
  const paths = endpointLogPaths(config, endpoint.endpoint_id);
  for (const file of [paths.upload, paths.upload + '.1']) {
    const content = await fs.readFile(file, 'utf8');
    assert.ok(Buffer.byteLength(content) <= 2048); assert.ok(!content.includes('PRIVATE_'));
    for (const row of content.trim().split('\n').map(JSON.parse)) {
      assert.equal(row.pid, process.pid); assert.equal(row.endpoint_id, endpoint.endpoint_id); assert.ok(Number.isFinite(Date.parse(row.process_started_at))); assert.equal(row.error.code, 'SYNTHETIC_FAILURE');
    }
  }
  assert.deepEqual((await fs.readdir(paths.directory)).sort(), ['upload.jsonl', 'upload.jsonl.1']);
  assert.throws(() => endpointLogPaths(config, '../escape'), { code: 'RECORDS_ENDPOINT_INVALID' });
});
test('watch start, current PID and stop evidence are visible through read-only collector status', async t => {
  const config = await fixture(t), controller = new AbortController(); let first;
  const result = await collectorWatch(config, { signal: controller.signal, async onResult(value) { first = value; controller.abort(); } });
  assert.equal(result.state, 'stopped'); assert.equal(first.watcher.pid, process.pid);
  const proof = await readEndpointWatcher(config, endpoint.endpoint_id);
  assert.equal(proof.pid, process.pid); assert.equal(proof.state, 'stopped'); assert.equal(proof.identity_verified, false);
  assert.equal(proof.canonical_command[1], path.join(config.scriptsRoot, 'agent.mjs')); assert.equal(proof.command, null);
  const status = await runCollectorCommand(['status'], {}, { config });
  assert.equal(status.endpoints[0].watcher.run_id, proof.run_id); assert.equal(status.endpoints[0].logs.upload, endpointLogPaths(config, endpoint.endpoint_id).upload);
  const rows = (await fs.readFile(status.endpoints[0].logs.upload, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows.map(row => row.event), ['watch-started', 'watch-stopped']);
  assert.ok(rows.every(row => row.run_id === proof.run_id));
});
test('watcher evidence preserves each approved actual entrypoint and omits unknown arguments rather than guessing the command', async t => {
  const config = await fixture(t), runId = '11111111-1111-4111-8111-111111111111', startedAt = new Date().toISOString();
  for (const entry of ['agent.mjs', 'cli.mjs', '.agents/skills/vibedays/scripts/diary.mjs']) {
    const actual = [process.execPath, path.resolve(config.scriptsRoot, entry), 'collector', 'watch', '--source', endpoint.endpoint_id];
    const proof = watcherProof(config, runId, startedAt, 'running', { argv: actual, execArgv: [] });
    assert.deepEqual(proof.command, actual); assert.equal(proof.canonical_command[1], path.join(config.scriptsRoot, 'agent.mjs'));
    await writeEndpointWatcher(config, endpoint.endpoint_id, proof);
    assert.deepEqual((await readEndpointWatcher(config, endpoint.endpoint_id)).command, actual);
  }
  const rejected = watcherProof(config, runId, startedAt, 'running', { argv: [process.execPath, path.join(config.scriptsRoot, 'agent.mjs'), 'collector', 'watch', '--token', 'PRIVATE_TOKEN'], execArgv: [] });
  assert.equal(rejected.command, null); assert.ok(!JSON.stringify(rejected).includes('PRIVATE_TOKEN'));
});
test('an idle watcher retains lifetime ownership and another watcher cannot replace its PID evidence', async t => {
  const config = await fixture(t), controller = new AbortController(); let ready;
  const firstResult = new Promise(resolve => { ready = resolve; });
  const first = collectorWatch(config, { signal: controller.signal, onResult: ready });
  t.after(() => controller.abort()); await firstResult;
  const before = await readEndpointWatcher(config, endpoint.endpoint_id);
  await assert.rejects(collectorWatch(config, { signal: new AbortController().signal }), { code: 'RECORDS_WATCHER_ALREADY_RUNNING' });
  assert.equal((await readEndpointWatcher(config, endpoint.endpoint_id)).run_id, before.run_id);
  controller.abort(); assert.equal((await first).state, 'stopped');
});
test('a linked log directory is rejected without writing through the link', async t => {
  const config = await fixture(t), paths = endpointLogPaths(config, endpoint.endpoint_id), other = path.join(config.workspaceRoot, 'other');
  await fs.mkdir(path.dirname(paths.directory), { recursive: true }); await fs.mkdir(other);
  try { await fs.symlink(other, paths.directory, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) return t.skip('Link creation unavailable to this host account.'); throw error; }
  const log = createEndpointLog(config, endpoint.endpoint_id, 'upload'); await log.record('round-started');
  assert.equal(log.writeError.code, 'RECORDS_SYMLINK'); assert.deepEqual(await fs.readdir(other), []);
});
