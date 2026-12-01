import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { pathToFileURL } from 'node:url';
import { atomicJson, readJson, scriptsRoot } from '../core/common.mjs';
import { runDesktopController, validateDesktopRequest, openDesktopConfiguration } from '../app/desktop-controller.mjs';
import { copyRuntimeInstall } from './helpers/install.mjs';
import { systemLanguageOptions } from '../shared/system-language.mjs';
import { controlDesktop } from '../app/desktop-control.mjs';

const fingerprint = 'a'.repeat(64);
const configured = { configured: true, autonomous: true, canAutoRefresh: true, canManualRefresh: true, reason: 'ready' };
const scope = async () => ({ fingerprint, syncReady: true });
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function fixture(t, readiness = configured) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'desktop-controller-'));
  const installation = path.join(root, 'installation'), runtimeRoot = path.join(installation, '.local');
  const config = { workspaceRoot: root, scriptsRoot: installation, localRoot: runtimeRoot, runtimeRoot, dataRoot: path.join(root, 'data'), sourceId: 'codex-desktop-controller', sourceKind: 'codex', writerId: 'synthetic-writer', port: 0, syncIntervalMs: 0, uiLanguage: 'en', desktopProcessing: { ...readiness }, featureModules: [] };
  await fs.mkdir(config.runtimeRoot, { recursive: true }); await fs.mkdir(config.dataRoot);
  await fs.cp(path.join(scriptsRoot, 'web'), path.join(installation, 'web'), { recursive: true });
  const api = { getStatus: async () => ({ state: 'idle' }), readDays: async () => ({ days: [], projects: [] }), requestRefresh: () => { assert.fail('A launch must never execute real or synthetic model work.'); } };
  const controllers = [];
  const start = async options => {
    const controller = await runDesktopController({ config, describeScope: scope, serverOptions: { api }, browser: async () => {}, pollMs: 0, ...options });
    controllers.push(controller); return controller;
  };
  t.after(async () => { for (const controller of controllers.reverse()) if (!controller.reused) await controller.requestShutdown(); await fs.rm(root, { recursive: true, force: true }); });
  return { root, config, api, start };
}

test('desktop request validation rejects foreign scope, malformed options and unsafe receipts', async t => {
  const f = await fixture(t);
  for (const request of [null, [], { version: null }, { openBrowser: null }, { openBrowserOnStart: null }, { frontendAction: 'unknown' }, { frontendAction: null }, { expectedScope: 1 }, { expectedScope: '' }, { sourceId: 'foreign' }, { runtimeRoot: path.join(f.root, 'other') }, { responseFile: path.join(f.root, 'escape.response.json') }, { credentials: 'forbidden' }]) assert.throws(() => validateDesktopRequest(request, f.config));
});

test('tray polling signals an advisory version badge without failing or pausing uploads', async t => {
  const f = await fixture(t), events = [];
  let warning = true;
  f.api.getStatus = async () => ({ state: 'idle', script_version: { warning }, sync: { state: 'synced', pending: false } });
  const controller = await f.start({ request: { openBrowser: false }, pollMs: 10, emit: value => events.push(value) });
  const until = async predicate => { const deadline = Date.now() + 2000; while (!predicate() && Date.now() < deadline) await pause(10); assert.ok(predicate()); };
  await until(() => events.some(value => value.script_version_warning === true));
  const notice = events.find(value => value.script_version_warning === true);
  assert.equal(notice.state, 'attention'); assert.match(notice.message, /Version warning.*uploads continue/);
  const status = await fetch(controller.ready.url + 'api/status').then(response => response.json());
  assert.equal(status.sync.state, 'synced'); assert.equal(status.paused, false);
  await controller.setPaused(true);
  await until(() => events.some(value => value.state === 'paused' && value.script_version_warning === true));
  warning = false;
  await until(() => events.some(value => value.script_version_warning === false));
  await controller.requestShutdown();
});

test('readiness receipt verifies the live service and homepage without running a model or browser', async t => {
  const f = await fixture(t), events = [];
  const responseFile = path.join(f.config.runtimeRoot, 'desktop-requests', crypto.randomUUID() + '.response.json');
  const controller = await f.start({ request: { version: 1, responseFile, openBrowser: false }, emit: event => events.push(event), browser: async () => assert.fail('Browser opening was deferred.') });
  assert.equal(controller.ready.ready, true); assert.equal(controller.ready.browser_requested, false);
  assert.equal((await readJson(responseFile)).ready, true);
  const health = await fetch(controller.ready.url + 'api/health').then(response => response.json());
  assert.equal(health.sourceId, f.config.sourceId); assert.equal(health.instanceId, (await readJson(path.join(f.config.runtimeRoot, 'server.lock'))).instanceId);
  assert.equal((await fetch(controller.ready.url)).status, 200);
  assert.ok(events.some(event => event.type === 'status' && event.state === 'running'));
});

test('native pause and resume commands supervise work without closing the readable frontend', async t => {
  const f = await fixture(t), input = new PassThrough(), events = [];
  const controller = await f.start({ input, request: { openBrowser: false }, emit: value => events.push(value) });
  input.write(JSON.stringify({ command: 'pause' }) + '\n');
  let health = await fetch(controller.ready.url + 'api/health').then(response => response.json());
  assert.equal(health.paused, true);
  assert.equal(health.shutdown.state, 'paused');
  assert.equal((await fetch(controller.ready.url)).status, 200);
  input.write(JSON.stringify({ command: 'resume' }) + '\n');
  health = await fetch(controller.ready.url + 'api/health').then(response => response.json());
  assert.equal(health.paused, false);
  assert.ok(events.some(event => event.type === 'status' && event.state === 'paused'));
  controller.setPaused(true);
  await controller.requestShutdown();
  const reopened = await f.start({ request: { openBrowser: false } });
  assert.equal((await fetch(reopened.ready.url + 'api/health').then(response => response.json())).paused, false);
});

test('v2 profiles share an installation owner and cannot silently start a second processor', async t => {
  const f = await fixture(t), events = [];
  f.config.storageVersion = 2;
  f.config.runtimeRoot = path.join(f.config.localRoot, 'profiles', f.config.sourceId);
  const first = await f.start({ request: { openBrowser: false } });
  const secondConfig = { ...f.config, sourceId: 'cursor-another-profile', runtimeRoot: path.join(f.config.localRoot, 'profiles', 'cursor-another-profile') };
  await assert.rejects(runDesktopController({ config: secondConfig, request: { openBrowser: false }, describeScope: scope, serverOptions: { api: f.api }, pollMs: 0, emit: event => events.push(event) }), { code: 'SERVICE_RESTART_REQUIRED' });
  assert.ok(events.some(event => event.type === 'reused'), 'the transient native launcher must exit rather than becoming another tray owner');
  assert.equal((await fetch(first.ready.url + 'api/health').then(response => response.json())).sourceId, f.config.sourceId);
  await assert.rejects(fs.access(path.join(secondConfig.runtimeRoot, 'server.lock')), { code: 'ENOENT' });
  assert.equal((await readJson(path.join(f.config.localRoot, 'desktop-owner.json'))).sourceId, f.config.sourceId);
});

test('the native worker uses English without verified Chinese fonts, and Chinese only with language and font evidence', async t => {
  for (const [preference, systemLanguage, fontAvailable, expected] of [
    ['auto', 'en-US', true, 'en'],
    ['auto', 'zh-CN', false, 'en'],
    ['zh', 'zh-CN', false, 'en'],
    ['auto', 'zh-CN', true, 'zh'],
    ['zh', 'en-US', true, 'zh'],
    ['en', 'zh-CN', true, 'en'],
  ]) {
    const f = await fixture(t), events = [];
    f.config.uiLanguage = preference;
    const controller = await f.start({ request: { openBrowser: false }, emit: event => events.push(event), languageOptions: { chineseFontAvailable: fontAvailable }, systemLanguages: [systemLanguage] });
    assert.equal(events.find(event => event.type === 'locale').locale, expected);
    assert.equal(events.filter(event => event.type === 'status').some(event => /\p{Script=Han}/u.test(event.message)), expected === 'zh');
    await controller.requestShutdown();
  }
});

test('concurrent repeated openings reuse the same source service and create one browser request each', async t => {
  const f = await fixture(t), opened = [];
  const first = await f.start({ request: { openBrowser: true }, browser: async url => opened.push(url) });
  const before = await readJson(path.join(f.config.runtimeRoot, 'server.lock'));
  const results = await Promise.all(Array.from({ length: 4 }, () => f.start({ request: { openBrowser: true }, browser: async () => assert.fail('Only the owner dispatches browser requests.') })));
  results.forEach(result => { assert.equal(result.reused, true); assert.equal(result.ready.url, first.ready.url); });
  assert.deepEqual(await readJson(path.join(f.config.runtimeRoot, 'server.lock')), before);
  assert.equal(opened.length, 5); assert.ok(opened.every(url => url === first.ready.url));
});

test('foreground commands open a newly started service once and leave synchronization with the command', async t => {
  const f = await fixture(t), opened = [];
  const request = { openBrowser: false, openBrowserOnStart: true };
  const first = await f.start({ request, browser: async url => {
    assert.equal((await fetch(url)).status, 200, 'the frontend must be ready before opening');
    opened.push(url);
  } });
  assert.equal(first.ready.browser_requested, true);
  const token = new URL(opened[0]).hash.slice('#aidiary-action='.length);
  assert.match(token, /^[a-f0-9]{64}$/);
  const consumed = await fetch(first.ready.url + 'api/frontend-actions/consume', {
    method: 'POST', headers: { Origin: first.ready.url.slice(0, -1), 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  }).then(response => response.json());
  assert.deepEqual(consumed, { action: 'none' });
  const originalFetch = globalThis.fetch;
  let forwarded = 0;
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (new URL(url).pathname === '/open') {
      assert.equal(Object.hasOwn(JSON.parse(options.body), 'openBrowserOnStart'), false, 'existing owners receive their compatible opening protocol');
      forwarded++;
    }
    return originalFetch(url, options);
  });
  const reused = await Promise.all(Array.from({ length: 3 }, () => f.start({ request })));
  assert.equal(forwarded, 3);
  assert.ok(reused.every(value => value.reused && !value.ready.browser_requested));
  assert.equal(opened.length, 1, 'commands reusing the owner must not open additional tabs');
  await first.requestShutdown();
  const next = await f.start({ request, browser: async url => opened.push(url) });
  assert.equal(next.ready.browser_requested, true);
  assert.equal(opened.length, 2, 'opening must also work after a full quit');
});

test('a pinned Skill request can reuse a direct-start owner without changing its scope', async t => {
  const f = await fixture(t), first = await f.start({ request: { openBrowser: false } });
  const repeated = await f.start({ request: { openBrowser: false, expectedScope: fingerprint } });
  assert.equal(repeated.reused, true); assert.equal(repeated.ready.url, first.ready.url);
  await assert.rejects(f.start({ request: { openBrowser: false, expectedScope: 'b'.repeat(64) } }), { code: 'SKILL_SERVICE_SCOPE_CHANGED' });
});

test('private control requires its capability and rejects browser origins and invalid bodies', async t => {
  const f = await fixture(t); await f.start({ request: { openBrowser: false } });
  const owner = await readJson(path.join(f.config.runtimeRoot, 'desktop-owner.json')), url = `http://127.0.0.1:${owner.controlPort}/open`;
  for (const headers of [{}, { Authorization: `Bearer ${owner.token}`, Origin: 'http://example.invalid' }]) assert.equal((await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: '{}' })).status, 403);
  assert.equal((await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${owner.token}`, 'Content-Type': 'text/plain' }, body: '{}' })).status, 400);
});

test('agent controls reuse the live owner for status, pause, resume, opening and lifecycle dispatch', async t => {
  const f = await fixture(t), events = [], opened = [], edited = [];
  const controller = await f.start({ request: { openBrowser: false }, emit: value => events.push(value), browser: async url => opened.push(url), editor: async config => edited.push(config.sourceId) });
  assert.equal((await controlDesktop(f.config)).state, 'running');
  assert.equal((await controlDesktop(f.config, 'pause')).paused, true);
  assert.equal((await fetch(controller.ready.url)).status, 200);
  assert.equal((await controlDesktop(f.config, 'resume')).paused, false);
  await controlDesktop(f.config, 'open'); await controlDesktop(f.config, 'open-config');
  assert.equal(opened.length, 1); assert.deepEqual(edited, [f.config.sourceId]);
  await assert.rejects(controlDesktop({ ...f.config, sourceId: 'foreign' }, 'pause'), { code: 'DESKTOP_SCOPE_MISMATCH' });
  await assert.rejects(controlDesktop(f.config, 'unknown'), { code: 'DESKTOP_ACTION_INVALID' });
  const owner = await readJson(path.join(f.config.runtimeRoot, 'desktop-owner.json'));
  const post = (fields, extra = {}) => fetch(`http://127.0.0.1:${owner.controlPort}/control`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${owner.token}`, ...extra }, body: JSON.stringify(fields) });
  const fields = { action: 'restart', instanceId: owner.instanceId, sourceId: owner.sourceId };
  assert.equal((await post(fields, { Origin: 'http://example.invalid' })).status, 403);
  assert.equal((await post({ ...fields, instanceId: 'foreign' })).status, 409);
  assert.equal((await (await post(fields)).json()).state, 'accepted');
  await pause(20); assert.ok(events.some(value => value.type === 'service-control' && value.action === 'restart'));
  await assert.rejects(controlDesktop(f.config, 'quit', { timeoutMs: 50 }), { code: 'DESKTOP_CONTROL_TIMEOUT' });
  assert.ok(events.some(value => value.type === 'service-control' && value.action === 'quit'));
  await controller.requestShutdown();
  assert.deepEqual(await controlDesktop(f.config), { state: 'stopped', running: false });
});

test('configured launches hand off a one-use intent, while unconfigured and session launches cannot bypass the gate', async t => {
  const yes = await fixture(t), opened = [];
  const first = await yes.start({ request: { frontendAction: 'refresh' }, browser: async url => opened.push(url) });
  assert.equal(first.ready.frontend_action.state, 'pending'); assert.match(opened[0], /#aidiary-action=[a-f0-9]{64}$/);
  for (const readiness of [{ configured: false, autonomous: false, canAutoRefresh: false, canManualRefresh: false, reason: 'not_configured' }, { configured: true, autonomous: false, canAutoRefresh: false, canManualRefresh: true, reason: 'agent_required' }]) {
    const f = await fixture(t, readiness), urls = [];
    const controller = await f.start({ request: { frontendAction: 'refresh' }, browser: async url => urls.push(url) });
    assert.equal(controller.ready.frontend_action, undefined); assert.equal(new URL(urls[0]).hash, '');
    const state = await fetch(controller.ready.url + 'api/status').then(response => response.json());
    assert.equal(state.auto_refresh_on_open, false);
    const bypass = await fetch(controller.ready.url + 'api/frontend-actions', { method: 'POST', headers: { Origin: controller.ready.url.replace(/\/$/, ''), 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'refresh' }) });
    assert.ok(bypass.status >= 400); assert.equal(typeof (await bypass.json()).token, 'undefined');
  }
});

test('disabled automatic refresh is a normal running state and browser failure preserves the live service', async t => {
  const f = await fixture(t, { ...configured, canAutoRefresh: false, reason: 'automatic_sync_disabled' }), events = [];
  const first = await f.start({ request: { openBrowser: false }, emit: event => events.push(event) });
  assert.ok(events.some(event => event.type === 'status' && event.state === 'running'));
  assert.equal(events.some(event => event.type === 'status' && event.state === 'attention'), false);
  const failed = await f.start({ request: { openBrowser: true }, browser: async () => { throw new Error('Synthetic dispatch denied'); } });
  // Repeated openings use the first owner's browser transport; the failure case is isolated below.
  assert.equal(failed.reused, true); assert.equal((await fetch(first.ready.url)).status, 200);
  const other = await fixture(t), launched = await other.start({ browser: async () => { throw new Error('Synthetic dispatch denied'); } });
  assert.equal(launched.ready.browser_requested, false); assert.equal(launched.ready.browser_error, 'Synthetic dispatch denied');
  assert.equal((await fetch(launched.ready.url)).status, 200);
});

test('safe quit waits for accepted work, rejects new opens, then removes listeners and owned locks', async t => {
  const f = await fixture(t), pending = Promise.withResolvers();
  f.api.waitForAction = () => pending.promise; f.api.waitForUpdate = async () => {};
  const controller = await f.start({ request: { openBrowser: false } });
  let stopped = false;
  const quitting = controller.requestShutdown(); quitting.then(() => { stopped = true; });
  await pause(30); assert.equal(stopped, false);
  await assert.rejects(f.start({ request: { openBrowser: true } }), { code: 'SERVICE_SHUTTING_DOWN' });
  assert.equal((await fetch(controller.ready.url + 'api/health').then(response => response.json())).shutdown.state, 'draining');
  pending.resolve(); await quitting; await controller.closed;
  for (const name of ['server.lock', 'desktop.lock', 'desktop-owner.json']) await assert.rejects(fs.access(path.join(f.config.runtimeRoot, name)), { code: 'ENOENT' });
  await assert.rejects(fetch(controller.ready.url));
});

test('a closed native channel drains service work instead of leaving an orphan', async t => {
  const f = await fixture(t), input = new PassThrough();
  const controller = await f.start({ request: { openBrowser: false }, input });
  input.end(); await controller.closed;
  await assert.rejects(fetch(controller.ready.url));
});

test('closing the native channel during startup prevents browser dispatch and releases service state', async t => {
  const f = await fixture(t), input = new PassThrough(), original = scope;
  const responseFile = path.join(f.config.runtimeRoot, 'desktop-requests', crypto.randomUUID() + '.response.json');
  await assert.rejects(f.start({ request: { openBrowser: true, responseFile }, input, emit: event => { if (event.type === 'status' && event.state === 'starting') input.end(); }, describeScope: original, browser: async () => assert.fail('An already closed tray cannot dispatch a browser.') }), { code: 'DESKTOP_WINDOW_CLOSED' });
  assert.equal((await readJson(responseFile)).ready, false);
  for (const name of ['server.lock', 'desktop.lock', 'desktop-owner.json']) await assert.rejects(fs.access(path.join(f.config.runtimeRoot, name)), { code: 'ENOENT' });
});

test('settings and scope errors before server startup publish a validated failure receipt', async t => {
  const f = await fixture(t), responseFile = path.join(f.config.runtimeRoot, 'desktop-requests', crypto.randomUUID() + '.response.json');
  const error = Object.assign(new Error('Synthetic configuration lock is busy'), { code: 'DESKTOP_SETTINGS_BUSY' });
  await assert.rejects(runDesktopController({ request: { responseFile, openBrowser: false }, load: async () => f.config, ensureSettings: async () => { throw error; }, describeScope: scope }), { code: 'DESKTOP_SETTINGS_BUSY' });
  assert.equal((await readJson(responseFile)).code, 'DESKTOP_SETTINGS_BUSY');
  await assert.rejects(fs.access(path.join(f.config.runtimeRoot, 'server.lock')), { code: 'ENOENT' });
  await assert.rejects(f.start({ request: { responseFile, expectedScope: 'b'.repeat(64) } }), { code: 'SKILL_SERVICE_SCOPE_CHANGED' });
  assert.equal((await readJson(responseFile)).code, 'SKILL_SERVICE_SCOPE_CHANGED');
});

test('a changed pinned scope stops before creating or migrating an editable settings file', async t => {
  const f = await fixture(t), responseFile = path.join(f.config.runtimeRoot, 'desktop-requests', crypto.randomUUID() + '.response.json');
  let ensured = false;
  await assert.rejects(runDesktopController({ request: { openBrowser: false, responseFile, expectedScope: 'b'.repeat(64) }, load: async () => f.config, ensureSettings: async () => { ensured = true; }, describeScope: scope }), { code: 'SKILL_SERVICE_SCOPE_CHANGED' });
  assert.equal(ensured, false); assert.equal((await readJson(responseFile)).code, 'SKILL_SERVICE_SCOPE_CHANGED');
  await assert.rejects(fs.access(path.join(f.config.runtimeRoot, 'desktop-settings.json')), { code: 'ENOENT' });
});

test('a fresh installation opens a readable service without creating a private source identity', async t => {
  const f = await fixture(t, { configured: false, autonomous: false, canAutoRefresh: false, canManualRefresh: false, reason: 'not_configured' });
  const noIdentity = { ...f.config, writerId: undefined, sourceId: 'viewer', viewer: true };
  const calls = [], events = [];
  const controller = await runDesktopController({ request: { openBrowser: false }, load: async args => { calls.push(args); return noIdentity; }, ensureSettings: async () => {}, describeScope: async () => ({ fingerprint, syncReady: false, reason: 'repository_required' }), serverOptions: { api: f.api }, browser: async () => assert.fail('Browser was deferred.'), emit: event => events.push(event), pollMs: 0 });
  t.after(() => controller.requestShutdown());
  assert.equal(calls.every(args => args.readOnly === true), true);
  assert.equal((await fetch(controller.ready.url)).status, 200); assert.equal(controller.ready.view_only, false);
  assert.ok(events.some(event => event.type === 'status' && event.state === 'attention'));
  await assert.rejects(fs.access(path.join(f.config.runtimeRoot, 'config.json')), { code: 'ENOENT' });
  assert.deepEqual(await fs.readdir(f.config.dataRoot), []);
  await controller.requestShutdown();
});

test('real fresh-install loading serves the first timeline and configuration status without creating a source or Data checkout', async t => {
  const f = await fixture(t);
  await copyRuntimeInstall(f.config.scriptsRoot);
  const { runDesktopController: nativeController } = await import(pathToFileURL(path.join(f.config.scriptsRoot, 'app', 'desktop-controller.mjs')));
  const { loadConfig: nativeLoad } = await import(pathToFileURL(path.join(f.config.scriptsRoot, 'core', 'common.mjs')));
  // Exercise the real fresh-install loader on an OS-assigned test port, so an
  // ordinary diary already running on its default port remains independent.
  const controller = await nativeController({ request: { openBrowser: false }, load: args => nativeLoad({ ...args, port: 0 }), describeScope: async () => ({ fingerprint, syncReady: false, reason: 'repository_required' }), browser: async () => assert.fail('Browser was deferred.'), pollMs: 0 });
  try {
    for (const route of ['api/status', 'api/preferences', 'api/timeline?from=2026-10-01&to=2026-10-29']) {
      const response = await fetch(controller.ready.url + route);
      assert.equal(response.status, 200, `${route}: ${await response.clone().text()}`);
    }
    const status = await fetch(controller.ready.url + 'api/status').then(response => response.json());
    assert.equal(status.auto_refresh_on_open, false); assert.equal(status.processing.configured, false);
    await assert.rejects(fs.access(path.join(f.config.runtimeRoot, 'config.json')), { code: 'ENOENT' });
    await assert.rejects(fs.access(path.join(f.root, 'VibeDaysData')), { code: 'ENOENT' });
  } finally { await controller.requestShutdown(); }
});

test('configuration menu exports and opens the unified private document through the OS text editor', async t => {
  const f = await fixture(t), calls = [];
  await openDesktopConfiguration(f.config, { platform: 'win32', spawnProcess: (command, args, options) => { calls.push({ command, args, options }); const child = new EventEmitter(); child.unref = () => {}; queueMicrotask(() => child.emit('spawn')); return child; } });
  assert.equal(calls[0].command, 'notepad.exe'); assert.deepEqual(calls[0].args, [path.join(f.config.runtimeRoot, 'user-configuration.json')]);
  const document = await readJson(calls[0].args[0]);
  assert.equal(document.schemaVersion, 1);
  assert.deepEqual(document.settings.desktop, { processing: null, autoSyncOnOpen: true, browser: 'system' });
  assert.equal(document.catalog.desktop.browser.default, 'system');
});

test('a restarted worker reloads its profile and opens the ready Web once in the system browser without replaying a consumed action', { timeout: 20000 }, async t => {
  const f = await fixture(t);
  await copyRuntimeInstall(f.config.scriptsRoot);
  const local = f.config.runtimeRoot, sourceId = 'cursor-restart-fixture';
  await fs.mkdir(path.join(f.root, 'AIdiaryData'));
  await atomicJson(path.join(local, 'config.json'), { sourceId: 'codex-default', syncIntervalMs: 0 });
  const profileFile = path.join(local, 'profiles', sourceId + '.json');
  const runtime = path.join(local, 'profiles', sourceId);
  const desktopFile = path.join(runtime, 'desktop-settings.json');
  const desktopSettings = { schemaVersion: 1, processing: null, autoSyncOnOpen: false, browser: 'edge' };
  await atomicJson(desktopFile, desktopSettings);
  const requestFile = path.join(runtime, 'desktop-requests', 'consumed.request.json');
  await atomicJson(requestFile, { sourceId, openBrowser: true, frontendAction: 'refresh', expectedScope: 'a'.repeat(64) });
  await fs.rm(requestFile);
  for (const language of ['zh', 'en']) {
    const reservation = createServer();
    await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
    const port = reservation.address().port;
    await new Promise(resolve => reservation.close(resolve));
    await atomicJson(profileFile, { sourceId, sourceKind: 'cursor', runtimeMode: 'profile', port, syncIntervalMs: 0, uiLanguage: language });
    const events = [], ready = Promise.withResolvers();
    const child = spawn(process.execPath, [path.join(f.config.scriptsRoot, 'app', 'desktop-controller.mjs'), '--request', requestFile], { cwd: f.config.scriptsRoot, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, VIBEDAYS_DESKTOP_UI: 'windows-tray', VIBEDAYS_DESKTOP_RESTART: '1', VIBEDAYS_DESKTOP_SOURCE: sourceId } });
    const exited = Promise.withResolvers(); let pending = '', errors = '';
    child.stderr.on('data', data => { errors += data; });
    child.stdout.on('data', data => {
      pending += data;
      let end;
      while ((end = pending.indexOf('\n')) !== -1) {
        const event = JSON.parse(pending.slice(0, end)); pending = pending.slice(end + 1); events.push(event);
        if (event.type === 'launch') child.stdin.write(JSON.stringify({ command: 'native-result', id: event.id, ok: true }) + '\n');
        if (event.type === 'status' && ['running', 'attention'].includes(event.state)) ready.resolve(event);
      }
    });
    child.once('error', error => { ready.reject(error); exited.reject(error); });
    child.once('exit', code => { ready.reject(new Error('Worker exited before ready: ' + code + ' ' + errors + JSON.stringify(events))); exited.resolve(code); });
    const timeout = setTimeout(() => { child.kill(); ready.reject(new Error('Restart worker did not become ready.')); }, 7000);
    try {
      const state = await ready.promise;
      assert.equal(Number(new URL(state.url).port), port);
      assert.equal(events.find(event => event.type === 'locale').locale, language === 'zh' && systemLanguageOptions().chineseFontAvailable ? 'zh' : 'en');
      assert.ok(events.some(event => event.type === 'runtime' && event.sourceId === sourceId && event.runtimeRoot === runtime));
      const launches = events.filter(event => event.type === 'launch');
      assert.equal(launches.length, 1);
      assert.equal(launches[0].action, 'browser'); assert.equal(launches[0].browser, 'system');
      assert.equal(launches[0].target, state.url);
      assert.equal(events.some(event => event.type === 'reused'), false);
      assert.deepEqual(await readJson(desktopFile), desktopSettings);
      const health = await fetch(state.url + 'api/health').then(response => response.json());
      assert.equal(health.sourceId, sourceId);
      const status = await fetch(state.url + 'api/status').then(response => response.json());
      assert.equal(status.auto_refresh_on_open, false); assert.notEqual(status.data_action?.state, 'running');
      child.stdin.write(JSON.stringify({ command: 'shutdown' }) + '\n');
      assert.equal(await exited.promise, 0, errors);
      for (const file of ['desktop.lock', 'server.lock', 'desktop-owner.json']) await assert.rejects(fs.access(path.join(runtime, file)), { code: 'ENOENT' });
    } finally { clearTimeout(timeout); if (child.exitCode === null) { child.kill(); await exited.promise; } }
  }
  await assert.rejects(fs.access(requestFile), { code: 'ENOENT' });
});
