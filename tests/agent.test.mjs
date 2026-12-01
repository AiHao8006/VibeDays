import { copyRuntimeInstall } from './helpers/install.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { capabilities, menuText, agentMenu, resolveMenuChoice, openDefaultBrowser, assertActionComplete, resolveAgentSource, serviceHealth, openDiaryService as openDiary, syncPublished } from '../app/agent.mjs';
import { APPLICATION_VERSION } from '../core/common.mjs';
import { fixture as serverFixture } from './helpers/server.mjs';
import { desktopExecutable } from '../app/desktop-client.mjs';

test('opening hands a server-issued intent to the OS browser without executing refresh or waiting', async () => {
  const f = await serverFixture(); const launched = [];
  f.api.requestRefresh = () => assert.fail('Opening cannot perform refresh');
  try {
    const result = await openDiary(f.config, { frontendAction: 'refresh', browser: async url => launched.push(url) });
    assert.equal(result.browser_requested, true); assert.equal(result.frontend_action.state, 'pending');
    assert.equal(result.frontend_action.action, 'refresh');
    assert.equal(result.url.includes('#'), false);
    const token = new URL(launched[0]).hash.slice('#aidiary-action='.length);
    assert.match(token, /^[0-9a-f]{64}$/);
    const consumed = await fetch(f.service.url + '/api/frontend-actions/consume', { method: 'POST', headers: { Origin: f.service.url, 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
    assert.deepEqual(await consumed.json(), { action: 'refresh' });
    const skipped = await openDiary(f.config, { frontendAction: 'sync', openBrowser: false });
    assert.deepEqual(skipped.frontend_action, { state: 'skipped', action: 'sync', reason: 'browser_not_requested' });
    assert.equal(launched.length, 1);
  } finally { await f.close(); }
});

test('menu selections keep full synchronization distinct from published-data sync', () => {
  assert.equal(resolveMenuChoice('4'), 'refresh');
  assert.equal(resolveMenuChoice('同步'), 'refresh');
  assert.equal(resolveMenuChoice('4.'), 'refresh');
  assert.equal(resolveMenuChoice('7'), 'sync');
  assert.equal(resolveMenuChoice('只同步已发布数据'), 'sync');
  assert.equal(resolveMenuChoice('5'), 'status');
  assert.equal(resolveMenuChoice('查看状态'), 'status');
  assert.equal(resolveMenuChoice('6'), 'settings');
  assert.equal(resolveMenuChoice('设置'), 'settings');
  assert.equal(resolveMenuChoice('Settings'), 'settings');
  assert.equal(resolveMenuChoice('open diary'), 'open');
  assert.equal(resolveMenuChoice('Synchronize'), 'refresh');
  assert.equal(resolveMenuChoice('Sync published data only'), 'sync');
  assert.equal(resolveMenuChoice('999'), null);
  assert.equal(resolveMenuChoice('4 再推送'), null);
  assert.deepEqual(capabilities.filter(row => row.number <= 7).map(row => row.number), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(capabilities.map(row => row.number), capabilities.map(row => row.number).toSorted((one, two) => one - two));
  assert.equal(menuText().split('\n').filter(line => /^\d+\./.test(line)).length, capabilities.length);
});

test('agent menus use English unless Chinese use and font support are established', () => {
  const fonts = { chineseFontAvailable: true }, noFonts = { chineseFontAvailable: false };
  assert.equal(agentMenu('auto', ['zh-CN'], false, {}, fonts).ui_language, 'zh');
  assert.equal(agentMenu('auto', ['zh-CN'], false, {}, noFonts).ui_language, 'en');
  assert.equal(agentMenu('zh', ['en-US'], false, {}, noFonts).ui_language, 'en');
  assert.equal(agentMenu('auto', ['en-GB']).ui_language, 'en');
  assert.equal(agentMenu('auto', []).ui_language, 'en');
  assert.equal(agentMenu('auto', ['fr-FR', 'zh-CN']).ui_language, 'en');
  assert.equal(agentMenu('en', ['zh-CN']).ui_language, 'en');
  const menu = agentMenu('zh', ['en-US'], false, {}, fonts);
  assert.equal(menu.ui_language, 'zh');
  assert.match(menu.menu_text, /6\. 设置：.*界面语言/);
  assert.match(agentMenu('en').menu_text, /6\. Settings: .*interface language/);
  assert.deepEqual(agentMenu('en').capabilities.map(row => row.action).sort(), capabilities.map(row => row.action).sort());
});

test('skill sections expose each installed action once while preserving fixed numbers and tray routes', async () => {
  for (const locale of ['en', 'zh']) {
    const menu = agentMenu(locale, ['en'], false, {}, { chineseFontAvailable: true });
    assert.deepEqual(menu.sections.flatMap(section => section.actions).sort((a, b) => a - b), menu.capabilities.map(row => row.number));
    assert.deepEqual(menu.capabilities.slice(0, 7).map(row => row.action), ['open', 'read', 'push', 'refresh', 'status', 'settings', 'sync']);
    for (const section of menu.sections) assert.ok(menu.menu_text.includes(section.name + '\n'));
    const service = menu.capabilities.find(row => row.action === 'service');
    assert.equal(resolveMenuChoice(String(service.number)), 'service');
    assert.equal(resolveMenuChoice(service.name), 'service');
  }
  const { runAgentCommand } = await import('../agent.mjs');
  const submenu = await runAgentCommand(['service']);
  assert.deepEqual(submenu.actions.map(row => row.action), ['status', 'open', 'open-config', 'pause', 'resume', 'restart', 'quit']);
  for (const args of [['service', 'restart'], ['service', '--choice', '6']]) {
    const result = await runAgentCommand(args, { desktopControl: async (_config, action) => ({ action }) });
    assert.equal(result.action, 'restart');
  }
});

test('an identified older service requires a verified restart without opening a browser or spawning another service', async t => {
  const parent = path.join(import.meta.dirname, '..', '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'agent-version-'));
  const config = { workspaceRoot: root, scriptsRoot: path.join(root, 'AIdiaryScripts'), runtimeRoot: path.join(root, 'AIdiaryScripts', '.local'), dataRoot: path.join(root, 'AIdiaryData'), sourceId: 'codex-version', viewer: false };
  await fs.mkdir(config.runtimeRoot, { recursive: true });
  let applicationVersion = 'skill-entry-v1', sourceId = config.sourceId, opened = false, startupScope = null, localOnly = false;
  const instanceId = 'old-service-instance';
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ application: 'aidiary', applicationVersion, sourceId, dataRoot: config.dataRoot, viewOnly: false, localOnly, instanceId, startupScope }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  config.port = server.address().port;
  t.after(async () => { await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); await fs.rm(root, { recursive: true, force: true }); });
  const lock = { port: config.port, instanceId, pid: process.pid };
  await fs.writeFile(path.join(config.runtimeRoot, 'server.lock'), JSON.stringify(lock));
  await assert.rejects(serviceHealth(config, config.port, instanceId), { code: 'SERVICE_RESTART_REQUIRED' });
  await assert.rejects(openDiary(config, { browser: async () => { opened = true; } }), { code: 'SERVICE_RESTART_REQUIRED' });
  assert.equal(opened, false);
  assert.deepEqual(await fs.readdir(config.runtimeRoot), ['server.lock']);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(config.runtimeRoot, 'server.lock'), 'utf8')), lock);
  sourceId = 'unrelated-source';
  assert.equal(await serviceHealth(config, config.port, instanceId), null);
  sourceId = config.sourceId; applicationVersion = APPLICATION_VERSION;
  const reused = await openDiary(config, { openBrowser: false });
  assert.equal(reused.ready, true); assert.equal(reused.reused, true);
  await assert.rejects(openDiary(config, { openBrowser: false, expectedScope: 'a'.repeat(64) }), { code: 'SERVICE_RESTART_REQUIRED' });
  startupScope = 'a'.repeat(64);
  assert.equal((await openDiary(config, { openBrowser: false, expectedScope: startupScope })).reused, true);
  localOnly = true;
  assert.equal(await serviceHealth(config, config.port, instanceId), null);
});

test('browser dispatch uses the OS default opener and reports failures', async () => {
  for (const [platform, executable] of [['win32', 'explorer.exe'], ['darwin', 'open'], ['linux', 'xdg-open']]) {
    let observed;
    await openDefaultBrowser('http://127.0.0.1:4318/', { runtimeRoot: '/project' }, { platform, spawnProcess(command, args, options) {
      observed = { command, args, options };
      const child = new EventEmitter(); child.unref = () => {};
      queueMicrotask(() => { child.emit('spawn'); child.emit('close', 0); }); return child;
    } });
    assert.equal(observed.command, executable);
    assert.deepEqual(observed.args, ['http://127.0.0.1:4318/']);
    assert.equal(observed.options.windowsHide, true);
    assert.equal(observed.options.cwd, '/project');
  }
  await assert.rejects(openDefaultBrowser('https://example.com/', {}), /local/);
  await assert.rejects(openDefaultBrowser('http://127.0.0.1:4318/', {}, { platform: 'linux', spawnProcess() {
    const child = new EventEmitter(); queueMicrotask(() => child.emit('close', 3)); return child;
  } }), /could not start/);
  await assert.rejects(openDefaultBrowser('http://127.0.0.1:4318/', {}, { platform: 'linux', timeoutMs: 1, spawnProcess() {
    const child = new EventEmitter(); child.kill = () => {}; return child;
  } }), /timed out/);
});

test('a failed configured browser leaves a reused service available', async () => {
  const f = await serverFixture();
  try {
    const { startServer } = await import('../app/server.mjs');
    const result = await startServer({ ...f.config, desktopSettings: { browser: 'invalid-browser' } }, { openBrowser: true });
    assert.equal(result.reused, true); assert.equal(result.browser_requested, false);
    assert.match(result.browser_error, /browser must be/);
    assert.equal((await fetch(result.url + '/api/health')).status, 200);
  } finally { await f.close(); }
});

test('completion requires the requested action, finished sync and usable integration', () => {
  const value = { data_action: { state: 'completed', action: 'refresh' }, sync: { state: 'synced', pending: false }, integration: { usable: true } };
  assert.equal(assertActionComplete('refresh', value), value);
  for (const invalid of [{ ...value, data_action: { state: 'running', action: 'refresh' } }, { ...value, sync: { state: 'synced', pending: true } }, { ...value, integration: { usable: false } }]) assert.throws(() => assertActionComplete('refresh', invalid));
  assert.throws(() => assertActionComplete('push', value));
  assert.ok(capabilities.some(row => row.action === 'settings'));
});

test('agent sync waits for a background owner and rejects pending or offline completion', async () => {
  let calls = 0, pauses = 0;
  const final = { state: 'synced', pending: false, revision: 'remote-sha' };
  assert.equal(await syncPublished({}, { pullOnly: true }, { sync: async (_, options) => { assert.equal(options.pullOnly, true); return ++calls === 1 ? { busy: true, state: 'syncing' } : final; }, pause: async () => { pauses++; } }), final);
  assert.equal(calls, 2); assert.equal(pauses, 1);
  for (const state of [{ state: 'synced', pending: true }, { state: 'offline', pending: false }, { state: 'syncing', busy: true }]) await assert.rejects(syncPublished({}, {}, { sync: async () => state, timeoutMs: 0 }), /incomplete/);
});

test('published-data synchronization drains only a diagnosed user-data race and remains bounded', async () => {
  const pending = { state: 'pending', pending: true, pending_source: false, pending_user_data: true };
  let calls = 0;
  assert.equal((await syncPublished({}, {}, { sync: async () => ++calls === 1 ? pending : { state: 'synced', pending: false } })).state, 'synced');
  assert.equal(calls, 2); calls = 0;
  await assert.rejects(syncPublished({}, {}, { sync: async () => { calls++; return pending; } }), { code: 'SYNC_INCOMPLETE' });
  assert.equal(calls, 3);
});

test('new branded Skill menus inspect an empty installation without creating configuration or data', async t => {
  const parent = path.join(import.meta.dirname, '..', '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'vibedays-menu-'));
  const scripts = path.join(root, 'VibeDaysScripts');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await copyRuntimeInstall(scripts);
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(scripts, '.agents', 'skills', 'vibedays', 'scripts', 'diary.mjs'), 'menu'], { cwd: root, windowsHide: true, env: { ...process.env, TMP: root, TEMP: root, TMPDIR: root } });
    let output = '', errors = '';
    child.stdout.on('data', value => output += value); child.stderr.on('data', value => errors += value);
    child.on('error', reject); child.on('close', code => code === 0 ? resolve(JSON.parse(output)) : reject(new Error(errors)));
  });
  assert.equal(result.skill, 'vibedays');
  for (const file of [path.join(scripts, '.local'), path.join(root, 'AIdiaryData'), path.join(root, 'VibeDaysData')]) await assert.rejects(fs.access(file), { code: 'ENOENT' });
});

async function availablePort() {
  const server = net.createServer(); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port; await new Promise(resolve => server.close(resolve)); return port;
}

test('service transport starts durably and public commands read isolated diaries', async t => {
  const parent = path.join(import.meta.dirname, '..', '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'agent-')), scripts = path.join(root, 'AIdiaryScripts'), runtime = path.join(scripts, '.local');
  let pid, localPid, directService;
  t.after(async () => {
    await directService?.requestShutdown();
    for (const owned of [pid, localPid]) if (owned) { try { process.kill(owned); } catch {} }
    // Wait for the service handles to close before deleting Windows log files.
    for (let attempt = 0; attempt < 30; attempt++) {
      try { await fs.rm(root, { recursive: true, force: true }); return; }
      catch (error) { if (!['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(error.code)) throw error; await new Promise(resolve => setTimeout(resolve, 100)); }
    }
    throw new Error('isolated service cleanup did not finish');
  });
  await fs.mkdir(runtime, { recursive: true });
  await fs.mkdir(path.join(root, 'AIdiaryData'), { recursive: true });
  await copyRuntimeInstall(scripts);
  // The shared Darwin fixture includes a real app for native worker tests.
  // This HTTP-transport fixture deliberately has no native launcher.
  const isolatedLauncher = desktopExecutable(scripts);
  if (isolatedLauncher) await fs.rm(isolatedLauncher, { force: true });
  for (const file of ['cli.mjs', 'agent.mjs']) await fs.copyFile(path.join(import.meta.dirname, '..', file), path.join(scripts, file));
  const configFile = path.join(runtime, 'config.json');
  await fs.writeFile(configFile, JSON.stringify({ sourceId: 'codex-isolated', sourceKind: 'codex', writerId: 'original-writer', processing: { backend: 'codex-cli', model: 'gpt-6-luna', reasoning: 'high' }, port: await availablePort(), syncIntervalMs: 0, dataRemote: 'https://github.com/synthetic-agent-test/diary.git', privateProof: 'retained' }));
  const run = args => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(scripts, '.agents', 'skills', 'vibedays', 'scripts', 'diary.mjs'), ...args], { cwd: root, windowsHide: true, env: { ...process.env, TMP: runtime, TEMP: runtime, TMPDIR: runtime } });
    let output = '', errors = ''; child.stdout.on('data', value => output += value); child.stderr.on('data', value => errors += value);
    child.on('error', reject); child.on('close', code => code === 0 ? resolve(JSON.parse(output)) : reject(new Error(args.join(' ') + ': ' + errors)));
  });
  const mismatched = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(scripts, 'cli.mjs'), 'start', '--no-open', '--source', 'codex-isolated', '--expected-scope', '0'.repeat(64)], { cwd: root, windowsHide: true, env: { ...process.env, TMP: runtime, TEMP: runtime, TMPDIR: runtime } });
    let errors = ''; child.stderr.on('data', value => errors += value); child.on('error', reject); child.on('close', code => resolve({ code, errors }));
  });
  assert.equal(mismatched.code, 1); assert.match(mismatched.errors, /scope changed or could not be verified/);
  assert.equal(await fs.stat(path.join(runtime, 'server.lock')).catch(() => null), null);
  const moduleConfigLoader = (await import(pathToFileURL(path.join(scripts, 'core', 'common.mjs')))).loadConfig;
  const nativeOpen = (await import(pathToFileURL(path.join(scripts, 'app', 'agent.mjs')))).openDiaryService;
  const { beginOptionalFeatureSetup, optionalFeatureSetup } = await import(pathToFileURL(path.join(scripts, 'app', 'onboarding-features.mjs')));
  await beginOptionalFeatureSetup(await moduleConfigLoader());
  const serviceScope = await (await import(pathToFileURL(path.join(scripts, 'app', 'service-scope.mjs')))).describeServiceScope(await moduleConfigLoader());
  if (['win32', 'darwin'].includes(process.platform)) {
    await assert.rejects(nativeOpen(await moduleConfigLoader(), { openBrowser: false }), { code: 'DESKTOP_TRAY_REQUIRED' });
    // Exercise the internal HTTP transport in-process; native lifecycle is
    // covered by desktop-controller tests rather than an unowned worker.
    directService = await (await import(pathToFileURL(path.join(scripts, 'app', 'server.mjs')))).startServer({ ...await moduleConfigLoader(), serviceScope: serviceScope.fingerprint }, { openBrowser: false });
  }
  const first = await nativeOpen(await moduleConfigLoader(), { openBrowser: false, expectedScope: serviceScope.fingerprint });
  const lock = JSON.parse(await fs.readFile(path.join(runtime, 'server.lock'), 'utf8')); if (!directService) pid = lock.pid;
  assert.equal(first.ready, true); assert.equal(first.reused, Boolean(directService)); assert.equal(first.browser_requested, false);
  assert.equal((await optionalFeatureSetup(await moduleConfigLoader())).optional_features.state, 'awaiting_first_open');
  if (isolatedLauncher) {
    await assert.rejects(fs.access(isolatedLauncher), { code: 'ENOENT' });
    await assert.rejects(run(['open', '--no-open']), /desktop application is missing/, 'A missing native application cannot silently fall back to a hidden service.');
    for (const entry of ['desktop-requests', 'desktop-owner.json']) await assert.rejects(fs.access(path.join(runtime, entry)), { code: 'ENOENT' });
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(runtime, 'server.lock'), 'utf8')), lock, 'A failed public open must preserve the isolated service owner.');
  }
  const second = await nativeOpen(await moduleConfigLoader(), { openBrowser: false }); assert.equal(second.reused, true); assert.equal(second.url, first.url);
  assert.equal(first.menu_text, (await run(['menu'])).menu_text);
  const firstBrowser = await nativeOpen(await moduleConfigLoader(), { browser: async () => {} });
  assert.equal(firstBrowser.optional_features.state, 'awaiting_choices');
  assert.equal(firstBrowser.optional_features.prompt_now, true);
  assert.equal(firstBrowser.optional_features.browser_rendered, false);
  assert.equal((await run(['6'])).settings.syncIntervalMs, 0);
  assert.equal((await run(['设置'])).source_id, 'codex-isolated');
  assert.equal((await fetch(first.url + 'api/health').then(response => response.json())).autoUpdateOnOpen, false);
  assert.equal((await fetch(first.url + 'api/health').then(response => response.json())).startupScope, serviceScope.fingerprint);
  const savedBeforeLocalView = await fs.readFile(configFile, 'utf8');
  const localScope = await (await import(pathToFileURL(path.join(scripts, 'app', 'service-scope.mjs')))).describeServiceScope(await moduleConfigLoader(), { localOnly: true });
  const local = await nativeOpen(await moduleConfigLoader(), { openBrowser: false, localOnly: true, expectedScope: localScope.fingerprint });
  localPid = JSON.parse(await fs.readFile(path.join(runtime, 'local-viewer.lock'), 'utf8')).pid;
  assert.notEqual(local.url, first.url); assert.equal(local.local_only, true); assert.equal(local.view_only, true);
  const localHealth = await (await fetch(local.url + 'api/health')).json();
  assert.equal(localHealth.localOnly, true); assert.equal(localHealth.startupScope, localScope.fingerprint); assert.equal(localHealth.actions, false);
  assert.equal((await fetch(local.url)).status, 200);
  for (const flag of ['--local-only', '--view-only']) await assert.rejects(run(['open', flag, '--no-open']), /does not support parameter/);
  const repeatedOrdinary = await nativeOpen(await moduleConfigLoader(), { openBrowser: false });
  assert.equal(repeatedOrdinary.reused, true); assert.equal(repeatedOrdinary.url, first.url);
  assert.equal(repeatedOrdinary.view_only, false); assert.equal(repeatedOrdinary.local_only, false);
  assert.equal((await fetch(first.url + 'api/status').then(response => response.json())).auto_refresh_on_open, true);
  assert.equal(await fs.readFile(configFile, 'utf8'), savedBeforeLocalView);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(runtime, 'server.lock'), 'utf8')), lock);
  const dayRoot = path.join(root, 'AIdiaryData', 'sources', 'codex-isolated', 'days'); await fs.mkdir(dayRoot, { recursive: true });
  const day = { schema_version: 1, source_id: 'codex-isolated', date: '2026-10-13', timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: 'asia-shanghai-0400-v1', coverage: { status: 'partial' }, projects: [{ project_id: 'project-one', project_name: '示例', brief: '已发布事实', work: ['工作'], results: [], blockers: [], next_steps: [], source_refs: ['session-public'] }] };
  await fs.writeFile(path.join(dayRoot, '..', 'source.json'), JSON.stringify({ source_id: 'codex-isolated', label: 'isolated', timezone: day.timezone, day_boundary_hour: 4, day_boundary_version: day.day_boundary_version }));
  await fs.writeFile(path.join(dayRoot, '2026-10-13.json'), JSON.stringify(day));
  assert.equal((await run(['read', '--date', '2026-10-13'])).projects[0].brief, '已发布事实');
  const timeline = await run(['read', '--from', '2026-10-13', '--to', '2026-10-13']);
  assert.equal((await run(['read', '--project', timeline.projects[0].id])).project.id, timeline.projects[0].id);
  await assert.rejects(run(['read', '--date', '../config']), /No published diary/);
  await assert.rejects(run(['push', '--set', '{}']), /does not support/);
  const changed = await run(['settings', '--set', JSON.stringify({ syncIntervalMs: 600000 })]);
  assert.equal(changed.settings.syncIntervalMs, 600000); assert.equal(changed.restart_required, true);
  const reread = await run(['settings']); assert.equal(reread.settings.syncIntervalMs, 600000); assert.equal(JSON.stringify(reread).includes('privateProof'), false);
  const language = await run(['settings', '--set', JSON.stringify({ uiLanguage: 'en' })]);
  assert.equal(language.settings.uiLanguage, 'en'); assert.equal(language.restart_required, false);
  assert.equal((await run(['settings'])).settings.uiLanguage, 'en');
  const menu = await run(['menu']);
  assert.equal(menu.ui_language, 'en'); assert.match(menu.menu_text, /Open diary/);
  assert.equal((await nativeOpen(await moduleConfigLoader(), { openBrowser: false })).menu_text, menu.menu_text);
  assert.equal(JSON.parse(await fs.readFile(configFile, 'utf8')).privateProof, 'retained');
  await assert.rejects(run(['settings', '--set', '{"model":"other"}']), /unsupported/);
  const { loadConfig } = await import(pathToFileURL(path.join(scripts, 'core', 'common.mjs')));
  const { openDiaryService: openDiary } = await import(pathToFileURL(path.join(scripts, 'app', 'agent.mjs')));
  const { runAgentCommand } = await import(pathToFileURL(path.join(scripts, 'agent.mjs')));
  const performed = [];
  for (const choice of ['4', '同步']) {
    await runAgentCommand([choice], {
      refresh: async config => { performed.push(config.sourceId); },
      push: async () => { throw new Error('selection incorrectly pushed'); },
      status: async () => ({ data_action: { state: 'completed', action: 'refresh' }, sync: { state: 'synced', pending: false }, integration: { usable: true } }),
    });
  }
  assert.deepEqual(performed, ['codex-isolated', 'codex-isolated']);
  const opened = await openDiary(await loadConfig(), { browser: async () => { throw new Error('browser unavailable'); } });
  assert.equal(opened.ready, true); assert.equal(opened.browser_requested, false); assert.equal(opened.browser_error, 'browser unavailable');
  await fs.mkdir(path.join(runtime, 'profiles'), { recursive: true });
  await fs.writeFile(path.join(runtime, 'profiles', 'codex-isolated.json'), await fs.readFile(configFile));
  await fs.writeFile(configFile, JSON.stringify({ sourceId: 'cursor-default', sourceKind: 'cursor' }));
  assert.equal(await resolveAgentSource(scripts, 'codex'), 'codex-isolated');
  await assert.rejects(resolveAgentSource(scripts, 'cursor'), /has not been initialized/);
  await fs.writeFile(configFile, 'private-config-value-invalid');
  await assert.rejects(run(['settings']), error => /JSON file is invalid/.test(error.message) && !error.message.includes('private-config-value'));
});
