import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { copyRuntimeInstall } from './helpers/install.mjs';
import { stopWindowsTestTrays } from './helpers/windows-tray.mjs';
import { scriptsRoot, readJson, atomicJson, processAlive } from '../core/common.mjs';
import { launchDesktop } from '../app/desktop-client.mjs';
import { controlDesktop, runDesktopWork } from '../app/desktop-control.mjs';

async function restartFixture(t, status) {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'restart-control-'));
  t.after(async () => { assert.ok(root.startsWith(parent + path.sep)); await fs.rm(root, { recursive: true, force: true }); });
  const runtimeRoot = path.join(root, '.local');
  const config = { workspaceRoot: root, scriptsRoot: root, runtimeRoot, dataRoot: path.join(root, 'data'), sourceId: 'codex-restart-control' };
  const owner = { pid: 12345, nativePid: 12346, instanceId: 'old-owner', sourceId: config.sourceId, scriptsRoot: root, dataRoot: config.dataRoot, controlPort: 43210, token: 'a'.repeat(64) };
  const replacement = { ...owner, pid: 22345, nativePid: 22346, instanceId: 'new-owner', controlPort: 43211, token: 'b'.repeat(64) };
  const save = async value => {
    await atomicJson(path.join(runtimeRoot, 'desktop-owner.json'), value);
    await atomicJson(path.join(runtimeRoot, 'desktop.lock'), { pid: value.pid, instanceId: value.instanceId });
  };
  await save(owner);
  const calls = []; let replaced = false;
  const alive = pid => replaced ? [replacement.pid, replacement.nativePid].includes(pid) : [owner.pid, owner.nativePid].includes(pid);
  const request = async (url, options) => {
    const fields = JSON.parse(options.body); calls.push(fields.action);
    if (fields.action === 'restart') {
      assert.equal(fields.instanceId, owner.instanceId);
      replaced = true; await save(replacement);
      return Response.json({ action: 'restart', state: 'accepted', running: true });
    }
    assert.equal(fields.action, 'status'); assert.equal(fields.instanceId, replacement.instanceId);
    assert.equal(options.headers.Authorization, 'Bearer ' + replacement.token);
    assert.equal(url, 'http://127.0.0.1:' + replacement.controlPort + '/control');
    return status(calls.filter(action => action === 'status').length, replacement);
  };
  return { config, calls, request, alive, replacement };
}

test('restart waits for the published replacement owner to finish starting and reconnects without resending restart', async t => {
  const f = await restartFixture(t, (attempt, replacement) => {
    if (attempt === 1) return Response.json({ code: 'SERVICE_SHUTTING_DOWN', error: 'The service is starting or stopping.' }, { status: 503 });
    if (attempt === 2) throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' }) });
    if (attempt === 3) throw new TypeError('fetch failed', { cause: Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }) });
    return Response.json({ state: 'running', running: true, instance_id: replacement.instanceId });
  });
  const result = await controlDesktop(f.config, 'restart', { request: f.request, alive: f.alive, timeoutMs: 3000 });
  assert.equal(result.state, 'restarted'); assert.equal(result.instance_id, f.replacement.instanceId);
  assert.equal(result.previous_instance_id, 'old-owner');
  assert.deepEqual(f.calls, ['restart', 'status', 'status', 'status', 'status']);
});

test('a replacement owner that never becomes ready exhausts the existing restart deadline', async t => {
  let elapsed = 0;
  const f = await restartFixture(t, () => {
    elapsed += 100;
    return Response.json({ code: 'SERVICE_SHUTTING_DOWN', error: 'The service is starting or stopping.' }, { status: 503 });
  });
  // Disk/scheduler delays must not decide how many probes fit in 200 ms.
  t.mock.method(Date, 'now', () => elapsed);
  await assert.rejects(controlDesktop(f.config, 'restart', { request: f.request, alive: f.alive, timeoutMs: 200 }), { code: 'DESKTOP_CONTROL_TIMEOUT' });
  assert.equal(f.calls.filter(action => action === 'restart').length, 1);
  assert.ok(f.calls.filter(action => action === 'status').length > 1);
});

test('ordinary status keeps reporting a service transition immediately without retrying', async t => {
  const f = await restartFixture(t, () => assert.fail('No restart verification is expected.'));
  let requests = 0;
  await assert.rejects(controlDesktop(f.config, 'status', { alive: f.alive, request: async () => {
    requests++;
    return Response.json({ code: 'SERVICE_SHUTTING_DOWN', error: 'The service is starting or stopping.' }, { status: 503 });
  } }), { code: 'SERVICE_SHUTTING_DOWN' });
  assert.equal(requests, 1);
});

test('restart verification preserves scope, authorization, malformed-response and permission failures', async t => {
  for (const code of ['DESKTOP_SCOPE_MISMATCH', 'DESKTOP_CONTROL_DENIED', 'DESKTOP_REQUEST_INVALID', 'EACCES', 'SyntaxError']) await t.test(code, async subtest => {
    const f = await restartFixture(subtest, () => {
      if (code === 'EACCES') throw new TypeError('fetch failed', { cause: Object.assign(new Error('permission denied'), { code }) });
      if (code === 'SyntaxError') return { ok: true, json: async () => { throw new SyntaxError('Malformed control response'); } };
      return Response.json({ code, error: 'Synthetic permanent error.' }, { status: code === 'DESKTOP_CONTROL_DENIED' ? 403 : 409 });
    });
    await assert.rejects(controlDesktop(f.config, 'restart', { request: f.request, alive: f.alive, timeoutMs: 1000 }), error => {
      if (code === 'EACCES') return error.cause?.code === code;
      if (code === 'SyntaxError') return error instanceof SyntaxError;
      return error.code === code;
    });
    assert.deepEqual(f.calls, ['restart', 'status']);
  });
});

async function nativeControlFixture(t, { failRestart = false } = {}) {
  const root = await fs.mkdtemp(path.join(scriptsRoot, '.local', 'tests', 'agent-native-control-'));
  const install = path.join(root, 'installation with spaces'), runtimeRoot = path.join(install, '.local');
  const config = { scriptsRoot: install, workspaceRoot: root, localRoot: runtimeRoot, runtimeRoot, dataRoot: path.join(root, 'data'), sourceId: 'codex-native-control', sourceKind: 'codex', writerId: 'synthetic-writer', port: 0, syncIntervalMs: 0, uiLanguage: 'en', featureModules: [], desktopProcessing: { configured: false, canAutoRefresh: false, canManualRefresh: false, reason: 'not_configured' } };
  // Cleanup is registered before launch, including startup timeout/failure.
  // A failed worker cannot service Quit, but its native lease still identifies
  // the replacement tray. Reap it before removing any installation files.
  t.after(async () => {
    await controlDesktop(config, 'quit', { timeoutMs: 3000 }).catch(error => t.diagnostic('Synthetic tray Quit required native cleanup: ' + (error.code || error.name)));
    await stopWindowsTestTrays(install);
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  await copyRuntimeInstall(install); await fs.mkdir(runtimeRoot); await fs.mkdir(config.dataRoot);
  // Restart consumes no launch request: use the same bundled Node layout as
  // the shipped app instead of relying on the test runner's PATH/runtime.
  await fs.mkdir(path.join(install, 'runtime'));
  await fs.copyFile(path.join(scriptsRoot, 'runtime', 'node.exe'), path.join(install, 'runtime', 'node.exe'));
  await fs.copyFile(path.join(scriptsRoot, 'VibeDays.exe'), path.join(install, 'VibeDays.exe'));
  await fs.rename(path.join(install, 'app', 'desktop-controller.mjs'), path.join(install, 'app', 'controller-fixture.mjs'));
  // Real worker/control/server and native lifecycle; only model, browser/editor,
  // repository inspection and diary input are synthetic and installation-local.
  await fs.writeFile(path.join(install, 'app', 'desktop-controller.mjs'), `
import {runDesktopController} from './controller-fixture.mjs';
import {readJson} from '../core/common.mjs';
import fs from 'node:fs/promises';
const config=${JSON.stringify(config)};
if (${failRestart} && process.env.VIBEDAYS_DESKTOP_RESTART === '1') process.exit(42);
const emit=value=>process.stdout.write(JSON.stringify(value)+'\\n');
const request=process.argv[2]==='--request'?await readJson(process.argv[3]):{openBrowser:false};
const controller=await runDesktopController({config,request,input:process.stdin,emit,pollMs:0,browser:async url=>fs.appendFile(${JSON.stringify(path.join(runtimeRoot, 'browser-opens.jsonl'))},JSON.stringify({url})+'\\n'),editor:async()=>{},describeScope:async()=>({fingerprint:'a'.repeat(64),syncReady:false}),serverOptions:{sync:async()=>({state:'synced',pending:false}),api:{getStatus:async()=>({state:'idle'}),readDays:async()=>({days:[],projects:[]})}}});
await controller.closed;process.exit(0);
`);
  return { root, install, runtimeRoot, config };
}

test('foreground commands open the real Windows tray frontend only when starting a new owner', { skip: process.platform !== 'win32', timeout: 45000 }, async t => {
  const { runtimeRoot, config } = await nativeControlFixture(t);
  const openings = async () => (await fs.readFile(path.join(runtimeRoot, 'browser-opens.jsonl'), 'utf8').catch(error => {
    if (error.code === 'ENOENT') return ''; throw error;
  })).trim().split('\n').filter(Boolean).map(JSON.parse);
  for (let session = 1; session <= 2; session++) {
    assert.equal((await runDesktopWork(config, 'sync')).state, 'synced');
    assert.equal((await openings()).length, session);
    const url = new URL((await openings()).at(-1).url);
    assert.equal((await fetch(url)).status, 200);
    assert.match(url.hash, /^#aidiary-action=[a-f0-9]{64}$/);
    assert.equal((await runDesktopWork(config, 'sync')).state, 'synced');
    assert.equal((await openings()).length, session, 'a reused owner must not open a tab');
    await controlDesktop(config, 'quit');
  }
  await runDesktopWork(config, 'sync', { openBrowserOnStart: false });
  assert.equal((await openings()).length, 2, 'explicit browser deferral remains available');
  await controlDesktop(config, 'quit');
});

test('agent restart and quit replace/stop the real Windows tray and worker without UI clicks', { skip: process.platform !== 'win32', timeout: 45000 }, async t => {
  const { runtimeRoot, config } = await nativeControlFixture(t);
  await launchDesktop(config, { openBrowser: false });
  const before = await readJson(path.join(runtimeRoot, 'desktop-owner.json'));
  assert.equal((await controlDesktop(config, 'pause')).paused, true);
  assert.equal((await controlDesktop(config, 'resume')).paused, false);
  const restarted = await controlDesktop(config, 'restart');
  const after = await readJson(path.join(runtimeRoot, 'desktop-owner.json'));
  assert.equal(restarted.state, 'restarted');
  assert.notEqual(after.instanceId, before.instanceId); assert.notEqual(after.pid, before.pid); assert.notEqual(after.nativePid, before.nativePid);
  assert.equal((await fetch(restarted.url)).status, 200);
  assert.equal((await controlDesktop(config, 'quit')).state, 'stopped');
  assert.deepEqual(await controlDesktop(config), { state: 'stopped', running: false });
});

test('failed restart cleanup stops the replacement native tray even after its worker/control channel exits', { skip: process.platform !== 'win32', timeout: 45000 }, async t => {
  const { install, runtimeRoot, config } = await nativeControlFixture(t, { failRestart: true });
  await launchDesktop(config, { openBrowser: false });
  const before = await readJson(path.join(runtimeRoot, 'desktop-owner.json'));
  await assert.rejects(controlDesktop(config, 'restart', { timeoutMs: 5000 }), { code: 'DESKTOP_CONTROL_TIMEOUT' });
  let replacements = [];
  const deadline = Date.now() + 10000;
  do {
    replacements = (await fs.readdir(runtimeRoot)).filter(name => /^native-tray-\d+\.json$/.test(name)).map(name => Number(/^native-tray-(\d+)\.json$/.exec(name)[1])).filter(pid => pid !== before.nativePid && processAlive(pid));
    if (replacements.length) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.equal(processAlive(before.nativePid), false);
  assert.equal(replacements.length, 1, 'The failed replacement must exist for cleanup to be exercised.');
  assert.deepEqual(await controlDesktop(config), { state: 'stopped', running: false });
  assert.deepEqual(await stopWindowsTestTrays(install), replacements);
  for (const pid of replacements) assert.equal(processAlive(pid), false);
  assert.deepEqual(await stopWindowsTestTrays(install), [], 'Cleanup also accepts stale leases of exited processes.');
});

test('test tray cleanup rejects a live PID belonging to another executable', { skip: process.platform !== 'win32', timeout: 15000 }, async t => {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  const install = await fs.mkdtemp(path.join(parent, 'tray-cleanup-scope-'));
  t.after(() => fs.rm(install, { recursive: true, force: true }));
  await fs.mkdir(path.join(install, '.local'));
  await atomicJson(path.join(install, '.local', `native-tray-${process.pid}.json`), { pid: process.pid, startedAt: new Date().toISOString(), application: 'vibedays-native-tray' });
  await assert.rejects(stopWindowsTestTrays(install), /Test tray identity changed/);
  assert.equal(processAlive(process.pid), true);
});
