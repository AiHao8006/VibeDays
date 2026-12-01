import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { scriptsRoot, APPLICATION_VERSION } from '../core/common.mjs';
import { inspectLegacyService, migrateLegacyService, windowsCommandArguments } from '../app/desktop-migrate.mjs';

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'desktop-migrate-'));
  const install = path.join(root, 'scripts with spaces'), runtimeRoot = path.join(install, '.local'), dataRoot = path.join(root, 'data');
  await fs.mkdir(runtimeRoot, { recursive: true }); await fs.mkdir(dataRoot);
  const config = { workspaceRoot: root, scriptsRoot: install, localRoot: runtimeRoot, runtimeRoot, dataRoot, sourceId: 'codex-migration-test', writerId: 'synthetic-writer', port: 4318 };
  const owner = { pid: 987654321, instanceId: crypto.randomUUID(), sourceId: config.sourceId, dataRoot, port: 4318, kind: 'server' };
  await fs.writeFile(path.join(runtimeRoot, 'server.lock'), JSON.stringify(owner));
  let running = true, stopped = 0;
  const health = { application: 'aidiary', applicationVersion: 'synthetic-old-service-v0', sourceId: config.sourceId, dataRoot, instanceId: owner.instanceId, viewOnly: false, localOnly: false };
  const status = { state: 'completed', data_action: { state: 'completed' }, sync: { state: 'synced', pending: false } };
  const process = { pid: owner.pid, executable: globalThis.process.execPath, argv: [globalThis.process.execPath, path.join(install, 'cli.mjs'), 'start', '--no-open', '--source', config.sourceId, '--port', '4318', '--expected-scope', 'a'.repeat(64)], createdAt: 'synthetic-process-generation-1' };
  const deps = {
    platform: 'win32', alive: pid => pid === owner.pid ? running : true,
    inspect: async () => structuredClone(process),
    request: async url => { if (!running) throw Object.assign(new Error('Synthetic refused connection'), { code: 'ECONNREFUSED' }); return { ok: true, json: async () => structuredClone(url.endsWith('/api/health') ? health : status) }; },
    stop: async pid => { assert.equal(pid, owner.pid); stopped++; running = false; },
  };
  t.after(async () => { const relative = path.relative(parent, root); assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative)); await fs.rm(root, { recursive: true, force: true }); });
  return { config, owner, health, status, process, deps, root, get stopped() { return stopped; }, get running() { return running; } };
}

async function tree(root) {
  const entries = [];
  async function visit(dir) { for (const item of await fs.readdir(dir, { withFileTypes: true })) { const file = path.join(dir, item.name); entries.push([path.relative(root, file), item.isDirectory() ? 'directory' : await fs.readFile(file, 'utf8')]); if (item.isDirectory()) await visit(file); } }
  await visit(root); return JSON.stringify(entries.sort((a, b) => a[0].localeCompare(b[0])));
}

test('Windows command verification preserves quoted paths and backslashes without a shell', () => {
  assert.deepEqual(windowsCommandArguments('"C:\\Node runtime\\node.exe" "C:\\Project path\\cli.mjs" start --no-open --source codex-test --port 4318'), ['C:\\Node runtime\\node.exe', 'C:\\Project path\\cli.mjs', 'start', '--no-open', '--source', 'codex-test', '--port', '4318']);
  assert.throws(() => windowsCommandArguments('"unterminated path'), { code: 'DESKTOP_MIGRATION_PROCESS' });
});

test('legacy inspection and default migration preview are read-only and never stop a process', async t => {
  const f = await fixture(t), before = await tree(f.root);
  const inspected = await inspectLegacyService(f.config, f.deps), preview = await migrateLegacyService(f.config, f.deps);
  assert.equal(inspected.state, 'ready_to_migrate'); assert.equal(preview.state, 'ready_to_migrate');
  assert.equal(preview.pid, f.owner.pid); assert.equal(preview.graceful, false); assert.equal(preview.shutdown_mode, 'verified_idle_termination');
  assert.equal(f.stopped, 0); assert.equal(await tree(f.root), before);
});

test('explicit migration holds every source/configuration/transfer lock, stops only the exact old PID and releases locks', async t => {
  const f = await fixture(t), lockNames = ['configuration.lock', 'data-action.lock', 'collector.lock', 'sync/sync.lock'];
  const ownerBefore = await fs.readFile(path.join(f.config.runtimeRoot, 'server.lock'), 'utf8');
  const result = await migrateLegacyService(f.config, { ...f.deps, apply: true, stop: async pid => {
    for (const name of lockNames) assert.equal(JSON.parse(await fs.readFile(path.join(f.config.runtimeRoot, name), 'utf8')).pid, process.pid);
    assert.equal(JSON.parse(await fs.readFile(path.join(f.config.dataRoot, '.runtime', f.config.sourceId, 'writer.lock'), 'utf8')).pid, process.pid);
    await f.deps.stop(pid);
  } });
  assert.equal(result.state, 'migrated'); assert.equal(result.stopped, true); assert.equal(result.service_started, false); assert.equal(result.browser_requested, false); assert.equal(f.stopped, 1);
  for (const name of lockNames) await assert.rejects(fs.access(path.join(f.config.runtimeRoot, name)), { code: 'ENOENT' });
  await assert.rejects(fs.access(path.join(f.config.dataRoot, '.runtime', f.config.sourceId, 'writer.lock')), { code: 'ENOENT' });
  assert.equal(await fs.readFile(path.join(f.config.runtimeRoot, 'server.lock'), 'utf8'), ownerBefore, 'Normal service-lock recovery owns the retained old lock.');
});

test('active workflows, transfers and pending publication prevent migration before any lock or stop', async t => {
  const cases = [{ state: 'running' }, { state: 'scanning' }, { data_action: { state: 'running' } }, { published_sync: { state: 'running' } }, { sync: { state: 'syncing', pending: false } }, { sync: { state: 'pending', pending: true } }];
  for (const patch of cases) {
    const f = await fixture(t); Object.assign(f.status, patch); const before = await tree(f.root);
    await assert.rejects(migrateLegacyService(f.config, { ...f.deps, apply: true }), error => ['DESKTOP_MIGRATION_BUSY', 'DESKTOP_MIGRATION_PENDING_SYNC'].includes(error.code));
    assert.equal(f.stopped, 0); assert.equal(await tree(f.root), before);
  }
});

test('foreign service identity, new lifecycle and unexpected process arguments cannot be stopped', async t => {
  for (const mutate of [
    f => { f.health.instanceId = 'other-instance'; },
    f => { f.health.dataRoot = path.join(f.root, 'foreign-data'); },
    f => { f.health.applicationVersion = APPLICATION_VERSION; f.health.shutdown = { state: 'running' }; },
    f => { f.process.argv[1] = path.join(f.root, 'foreign-cli.mjs'); },
    f => { f.process.argv[5] = 'codex-foreign'; },
    f => { f.process.argv[7] = '4319'; },
    f => { f.process.argv.push('--view-only'); },
  ]) {
    const f = await fixture(t); mutate(f);
    await assert.rejects(migrateLegacyService(f.config, { ...f.deps, apply: true }), error => /DESKTOP_MIGRATION_(?:HEALTH|NOT_LEGACY|PROCESS)/.test(error.code));
    assert.equal(f.stopped, 0);
  }
});

test('desktop ownership or another live writer prevents migration without overwriting locks', async t => {
  for (const name of ['desktop.lock', 'data-action.lock', 'sync/sync.lock']) {
    const f = await fixture(t), file = path.join(f.config.runtimeRoot, name); await fs.mkdir(path.dirname(file), { recursive: true });
    const content = JSON.stringify({ pid: process.pid, instanceId: 'other-writer' }); await fs.writeFile(file, content);
    await assert.rejects(migrateLegacyService(f.config, { ...f.deps, apply: true }), error => ['DESKTOP_UPDATE_RUNNING', 'DESKTOP_MIGRATION_BUSY'].includes(error.code));
    assert.equal(f.stopped, 0); assert.equal(await fs.readFile(file, 'utf8'), content);
  }
});

test('a process-generation change or a newly busy service during locked recheck cancels the stop', async t => {
  for (const change of ['generation', 'busy']) {
    const f = await fixture(t); let reads = 0;
    const deps = { ...f.deps, apply: true, inspect: async () => { if (++reads === 2 && change === 'generation') return { ...f.process, createdAt: 'different-generation' }; return structuredClone(f.process); } };
    if (change === 'busy') { let statuses = 0; deps.request = async url => { if (url.endsWith('/api/status') && ++statuses === 2) return { ok: true, json: async () => ({ state: 'running' }) }; return f.deps.request(url); }; }
    await assert.rejects(migrateLegacyService(f.config, deps), { code: change === 'generation' ? 'DESKTOP_MIGRATION_OWNER_CHANGED' : 'DESKTOP_MIGRATION_BUSY' });
    assert.equal(f.stopped, 0); await assert.rejects(fs.access(path.join(f.config.runtimeRoot, 'configuration.lock')), { code: 'ENOENT' });
  }
});

test('failure to verify process exit or port release never stops a second process', async t => {
  const f = await fixture(t); let stops = 0;
  await assert.rejects(migrateLegacyService(f.config, { ...f.deps, apply: true, timeoutMs: 1, stop: async () => { stops++; }, wait: async () => {} }), { code: 'DESKTOP_MIGRATION_STOP_UNVERIFIED' });
  assert.equal(stops, 1);
  const g = await fixture(t);
  await assert.rejects(migrateLegacyService(g.config, { ...g.deps, apply: true, request: async url => g.running ? g.deps.request(url) : { ok: false, status: 503 } }), { code: 'DESKTOP_MIGRATION_PORT_OCCUPIED' });
  assert.equal(g.stopped, 1);
  const h = await fixture(t);
  await assert.rejects(migrateLegacyService(h.config, { ...h.deps, apply: true, request: async url => { if (h.running) return h.deps.request(url); throw Object.assign(new Error('Synthetic denied probe'), { code: 'EACCES' }); } }), { code: 'DESKTOP_MIGRATION_PORT_UNVERIFIED' });
  assert.equal(h.stopped, 1);
});
