import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { scriptsRoot } from '../../../shared/paths.mjs';
import { copyRuntimeInstall } from '../../../tests/helpers/install.mjs';
import { atomicJson } from '../../../core/common.mjs';
import { runCommand } from '../commands.mjs';

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'cursor-commands-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, scripts: path.join(root, 'AIdiaryScripts') };
}

test('legacy Cursor CLI initialization and status use the installed adapter and preserve its identity', async t => {
  const { scripts } = await fixture(t);
  await copyRuntimeInstall(scripts);
  const run = args => {
    const result = spawnSync(process.execPath, ['cli.mjs', ...args], { cwd: scripts, encoding: 'utf8', windowsHide: true, timeout: 15000 });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const first = run(['init-cursor', '--id', 'cursor-fixture', '--no-auto-export']);
  const second = run(['init-cursor']);
  assert.equal(first.source_id, second.source_id);
  assert.equal(second.reused, true);
  assert.equal(first.auto_export, false);
  assert.equal(run(['cursor-requests']).state, 'awaiting_export');
  const pointer = JSON.parse(await fs.readFile(path.join(scripts, '.local', 'cursor-profile.json')));
  assert.equal(pointer.sourceId, 'cursor-fixture');
  assert.equal(await fs.stat(path.join(scripts, '.local', 'config.json')).catch(() => null), null);
});

async function enrolledFixture(t, { sourceBinding = true } = {}) {
  const f = await fixture(t), roots = { scriptsRoot: f.scripts, workspaceRoot: f.root }, local = path.join(f.scripts, '.local');
  await fs.mkdir(path.join(f.root, 'AIdiaryData'));
  const profile = { sourceId: 'selected-cursor', sourceKind: 'cursor', writerId: '11111111-1111-4111-8111-111111111111', storageVersion: 2, runtimeMode: 'profile', runtimeProfile: 'selected-cursor', cursorDatabasePath: path.join(f.root, 'cursor-selected', 'globalStorage', 'state.vscdb') };
  await atomicJson(path.join(local, 'config.json'), { sourceId: 'main-entry', sourceKind: 'cursor', writerId: '22222222-2222-4222-8222-222222222222', storageVersion: 2, runtimeMode: 'root' });
  await atomicJson(path.join(local, 'profiles', profile.sourceId + '.json'), profile);
  await atomicJson(path.join(local, 'cursor-profile.json'), { schema_version: 1, sourceId: profile.sourceId });
  const endpoint = (platform, slot, root) => ({ endpoint_id: 'd' + 'a'.repeat(32) + '-' + platform + '-' + slot, device_id: 'a'.repeat(32), platform, slot, writer_id: '33333333-3333-4333-8333-333333333333', recordRoot: root, baseline_at: '2026-11-25T00:00:00Z' });
  const selected = { ...endpoint('cursor', 1, path.join(f.root, 'cursor-selected')), ...(sourceBinding ? { sourceId: profile.sourceId } : {}) };
  const records = { enabled: true, repository: 'synthetic/private-diary', intervalMs: 60000, endpoints: [selected, endpoint('cursor', 2, path.join(f.root, 'cursor-other')), endpoint('codex', 1, path.join(f.root, 'codex'))] };
  await atomicJson(path.join(local, 'records-settings.json'), { schema_version: 1, records });
  await atomicJson(path.join(local, 'records', 'device.json'), { schema_version: 1, id: 'a'.repeat(32), label: 'Synthetic', machine_fingerprint: 'f'.repeat(64), last_slots: {} });
  return { ...f, roots, profile, records, selected, local };
}
const context = (command, output, { viewOnly = false } = {}) => ({ command, flag: name => name === '--view-only' && viewOnly, option: (_name, fallback = null) => fallback, portOption: () => null, output });

test('v2 Cursor public commands use the default desktop route instead of a foreground uploader', { skip: !['win32', 'darwin'].includes(process.platform) }, async t => {
  const f = await enrolledFixture(t);
  for (const command of ['cursor-publish', 'cursor-prepare']) await assert.rejects(runCommand(context(command, () => assert.fail('No upload completed.')), { roots: f.roots }), { code: 'DESKTOP_LAUNCHER_MISSING' });
  await assert.rejects(fs.access(path.join(f.local, 'records', 'endpoints')), { code: 'ENOENT' });
});

test('v2 Cursor commands select their bound endpoint under the main owner and propagate its paused rejection', async t => {
  const f = await enrolledFixture(t), calls = []; let paused = true;
  const dependencies = { roots: f.roots, collectorDependencies: { platform: 'win32', desktopWork: async (config, action, options) => {
    calls.push({ config, action, options });
    if (paused) throw Object.assign(new Error('The tray is paused.'), { code: 'SERVICE_PAUSED' });
    return { state: 'completed', pending: false, model_called: false };
  } } };
  for (const command of ['cursor-publish', 'cursor-prepare']) await assert.rejects(runCommand(context(command, () => assert.fail('Paused work cannot finish.')), dependencies), { code: 'SERVICE_PAUSED' });
  paused = false; let result; await runCommand(context('cursor-publish', value => { result = value; }), dependencies);
  assert.equal(result.state, 'completed'); assert.equal(result.model_called, false); assert.equal(calls.length, 3);
  for (const call of calls) { assert.equal(call.config.sourceId, 'main-entry'); assert.equal(call.action, 'upload'); assert.deepEqual(call.options.endpointIds, [f.selected.endpoint_id]); }
  await assert.rejects(runCommand(context('cursor-prepare', () => assert.fail(), { viewOnly: true }), dependencies), /read-only/);
  assert.equal(calls.length, 3);
});

test('desktop legacy Cursor publish and prepare require migration instead of bypassing the tray', async t => {
  const f = await enrolledFixture(t), file = path.join(f.local, 'profiles', f.profile.sourceId + '.json');
  await atomicJson(file, { ...f.profile, storageVersion: 1 });
  for (const command of ['cursor-publish', 'cursor-prepare']) await assert.rejects(runCommand(context(command, () => assert.fail('Legacy work cannot start.')), { roots: f.roots, collectorDependencies: { platform: 'darwin' } }), { code: 'CURSOR_MIGRATION_REQUIRED' });
});

test('Linux Cursor commands retain one finite upload and match an unbound profile only by its actual native root', async t => {
  const f = await enrolledFixture(t, { sourceBinding: false }), files = new Map([['published/protocol.json', JSON.stringify({ schema_version: 2 })]]), changes = [];
  const client = { async getRepository() { return { private: true }; }, async getHead() { return { sha: '0'.repeat(40) }; }, async readFile(relative) { return files.get(relative) || null; }, async commitFiles({ files: updated }) { changes.push(...updated.map(file => file.path)); for (const file of updated) files.set(file.path, file.content); return this.getHead(); } };
  let result, scans = 0;
  await runCommand(context('cursor-prepare', value => { result = value; }), { roots: f.roots, collectorDependencies: { platform: 'linux', client, fingerprint: 'f'.repeat(64), collect: async config => { scans++; assert.equal(config.recordRoot, f.selected.recordRoot); return { messages: [] }; } } });
  assert.equal(scans, 1); assert.equal(result.state, 'completed'); assert.equal(result.model_called, false); assert.equal(result.endpoints.length, 1); assert.equal(result.endpoints[0].endpoint_id, f.selected.endpoint_id);
  assert.ok(changes.length > 0); assert.ok(changes.every(relative => relative.startsWith('records/' + f.selected.endpoint_id + '/')));
});

test('the legacy PowerShell wrapper forwards the operation and exit code to the project-local implementation', { skip: process.platform !== 'win32' }, async t => {
  const { root, scripts } = await fixture(t), implementation = path.join(scripts, 'agents', 'cursor');
  await fs.mkdir(implementation, { recursive: true });
  await fs.mkdir(path.join(scripts, 'scripts'), { recursive: true });
  await fs.copyFile(path.join(scriptsRoot, 'scripts/cursor.ps1'), path.join(scripts, 'scripts/cursor.ps1'));
  await fs.copyFile(path.join(scriptsRoot, 'agents', 'cursor', 'windows.ps1'), path.join(implementation, 'windows.ps1'));
  const bin = path.join(root, 'fixture-bin');
  await fs.mkdir(bin);
  await fs.writeFile(path.join(bin, 'node.cmd'), '@echo off\r\necho %*\r\nexit /b 23\r\n');
  const result = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(scripts, 'scripts/cursor.ps1'), '-Task', 'Setup'], {
    cwd: scripts, encoding: 'utf8', windowsHide: true, timeout: 15000,
    env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, TEMP: root, TMP: root, TMPDIR: root },
  });
  assert.equal(result.status, 23, result.stderr);
  assert.match(result.stdout, /cli\.mjs.*init-cursor/);
  await fs.access(path.join(scripts, '.local', 'cursor-launch-tmp'));
  assert.equal(await fs.stat(path.join(implementation, '.local')).catch(() => null), null);
});
