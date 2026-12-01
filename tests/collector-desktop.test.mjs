import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot, atomicJson } from '../core/common.mjs';
import { loadDesktopConfig } from '../app/collector-desktop.mjs';
import { buildSkillPlan } from '../app/skill-plan.mjs';
import { runDesktopController } from '../app/desktop-controller.mjs';
import { controlDesktop, runDesktopWork } from '../app/desktop-control.mjs';
import { runCollectorCommand } from '../app/records-command.mjs';
import { startSkill } from '../app/skill-start.mjs';
import { copyRuntimeInstall } from './helpers/install.mjs';
import { launchDesktop } from '../app/desktop-client.mjs';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { stopWindowsTestTrays } from './helpers/windows-tray.mjs';

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'collector-desktop-'));
  const installation = path.join(root, 'scripts'), localRoot = path.join(installation, '.local');
  await fs.mkdir(localRoot, { recursive: true });
  await fs.cp(path.join(scriptsRoot, 'web'), path.join(installation, 'web'), { recursive: true });
  const records = { enabled: true, repository: 'synthetic/diary', intervalMs: 60000, endpoints: [{ endpoint_id: 'd' + 'a'.repeat(32) + '-codex-1', device_id: 'a'.repeat(32), platform: 'codex', slot: 1, writer_id: '11111111-1111-4111-8111-111111111111', recordRoot: path.join(root, 'history'), baseline_at: '2026-11-25T00:00:00Z' }] };
  await atomicJson(path.join(localRoot, 'records-settings.json'), { schema_version: 1, records });
  const roots = { scriptsRoot: installation, workspaceRoot: root };
  t.after(async () => {
    if (process.platform === 'win32') await stopWindowsTestTrays(installation);
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { root, roots, records, installation, localRoot };
}

test('an enrolled uploader loads a tray plan without a main profile, model or data clone', async t => {
  const f = await fixture(t);
  const config = await loadDesktopConfig({ roots: f.roots, readOnly: true });
  assert.equal(config.collectorOnly, true); assert.equal(config.writerId, undefined);
  assert.equal(config.sourceKind, 'viewer'); assert.equal(config.processing, null);
  const plan = await buildSkillPlan(config);
  assert.equal(plan.role, 'upload-only'); assert.equal(plan.service.background_upload.enabled, true);
  assert.equal(plan.service.background_refresh.enabled, false); assert.equal(plan.browser.will_request, false);
  await assert.rejects(fs.access(path.join(f.localRoot, 'config.json')), { code: 'ENOENT' });
  await assert.rejects(fs.access(config.dataRoot), { code: 'ENOENT' });
  assert.equal((await loadDesktopConfig({ roots: f.roots, sourceId: 'collector' })).collectorOnly, true);
});

test('upload-only tray owns manual upload, pause, resume and cancellation without model/browser work', async t => {
  const f = await fixture(t), calls = [];
  let blocking = null;
  const config = await loadDesktopConfig({ roots: f.roots });
  let scheduled = null, stopped = false;
  const clock = { now: () => 0, schedule: fn => { scheduled = fn; return { unref() {} }; }, cancel: () => { scheduled = null; } };
  const controller = await runDesktopController({ config, request: { openBrowser: true }, pollMs: 0, browser: () => assert.fail('An upload-only tray must not open a diary page.'), serverOptions: {
    recordsSettings: config.records, collectorClock: clock,
    collector: async (active, { signal, historyChoice }) => {
      calls.push({ endpointIds: active.records.endpoints.map(row => row.endpoint_id), signal, historyChoice });
      if (blocking) {
        blocking.resolve();
        await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('interrupted'), { code: 'TASK_INTERRUPTED' })), { once: true }));
      }
      return { state: 'completed', pending: false, model_called: false, endpoints: [] };
    },
    api: { getStatus: () => assert.fail('A collector has no main workflow status.'), requestRefresh: () => assert.fail('A collector must not organize diaries.') },
  } });
  t.after(() => controller.requestShutdown());
  assert.equal(controller.ready.collector_only, true); assert.equal(controller.ready.browser_requested, false);
  const health = await fetch(controller.ready.url + 'api/health').then(r => r.json());
  assert.equal(health.background_upload.enabled, true); assert.equal(health.background_refresh.enabled, false);
  const work = action => runDesktopWork(config, action, { open: async () => controller.ready });
  const uploaded = await work('upload'); assert.equal(uploaded.state, 'completed'); assert.equal(calls.length, 1);
  const endpointIds = [f.records.endpoints[0].endpoint_id];
  await runDesktopWork(config, 'upload', { open: async () => controller.ready, endpointIds, historyChoice: '7d' });
  assert.equal(calls.at(-1).historyChoice, '7d');
  await assert.rejects(runDesktopWork(config, 'upload', { open: async () => controller.ready, historyChoice: 'all' }), { code: 'DESKTOP_REQUEST_INVALID' });
  await assert.rejects(runDesktopWork(config, 'upload', { open: async () => controller.ready, endpointIds, historyChoice: 'from-now' }), { code: 'DESKTOP_REQUEST_INVALID' });
  await controlDesktop(config, 'pause'); await assert.rejects(work('upload'), { code: 'SERVICE_PAUSED' });
  assert.equal(calls.length, 2); await controlDesktop(config, 'resume');
  await work('upload'); assert.equal(calls.length, 3);
  await assert.rejects(work('refresh'), { code: 'INTEGRATION_NOT_CONFIGURED' });
  await assert.rejects(work('sync'), { code: 'INTEGRATION_NOT_CONFIGURED' });
  await assert.rejects(runDesktopWork(config, 'revise-briefs', { open: async () => controller.ready, maintenanceOptions: { filename: 'untrusted' } }), { code: 'DESKTOP_REQUEST_INVALID' });
  await assert.rejects(runDesktopWork(config, 'feature-setup', { open: async () => controller.ready, featureChoices: { todo: 'yes' } }), { code: 'DESKTOP_REQUEST_INVALID' });
  assert.equal((await fetch(controller.ready.url + 'api/status').then(r => r.json())).role, 'upload-only');
  blocking = Promise.withResolvers();
  const pending = work('upload'); const rejected = assert.rejects(pending, { code: 'TASK_INTERRUPTED' });
  await blocking.promise;
  await controller.requestShutdown(); stopped = true;
  await rejected;
  assert.equal(stopped, true); assert.equal(scheduled, null);
  assert.equal((await controlDesktop(config)).running, false);
  await assert.rejects(fs.access(config.dataRoot), { code: 'ENOENT' });
});

test('desktop collector watch is rejected and once is handed to the tray with its selected endpoints', async t => {
  const f = await fixture(t);
  await assert.rejects(runCollectorCommand(['watch'], f.roots, { platform: 'win32' }), { code: 'DESKTOP_TRAY_REQUIRED' });
  const calls = [];
  const result = await runCollectorCommand(['once'], f.roots, { platform: 'darwin', desktopWork: async (config, action, options) => { calls.push({ config, action, options }); return { state: 'completed', model_called: false }; } });
  assert.equal(result.state, 'completed'); assert.equal(calls[0].config.collectorOnly, true);
  assert.equal(calls[0].action, 'upload'); assert.deepEqual(calls[0].options.endpointIds, [f.records.endpoints[0].endpoint_id]);
});

test('bare desktop skill plans and opens an enrolled pure uploader without requesting main setup', async t => {
  const f = await fixture(t), calls = [];
  const dependencies = { platform: 'win32', onboarding: { roots: f.roots }, open: async (config, options) => { calls.push({ config, options }); return { ready: true, collector_only: true, browser_requested: false }; } };
  const plan = await startSkill({ kind: 'codex', plan: true }, dependencies);
  assert.equal(plan.role, 'upload-only'); assert.equal(calls.length, 0);
  const result = await startSkill({ kind: 'codex', planId: plan.plan_id }, dependencies);
  assert.equal(result.state, 'completed'); assert.equal(result.role, 'upload-only');
  assert.equal(calls.length, 1); assert.equal(calls[0].options.openBrowser, false);
  await assert.rejects(fs.access(path.join(f.localRoot, 'config.json')), { code: 'ENOENT' });
});

test('the real Windows upload-only tray starts, pauses, resumes and quits without a main profile or data clone', { skip: process.platform !== 'win32', timeout: 45000 }, async t => {
  const f = await fixture(t);
  await copyRuntimeInstall(f.installation);
  await fs.mkdir(path.join(f.installation, 'runtime'), { recursive: true });
  await fs.copyFile(path.join(scriptsRoot, 'runtime', 'node.exe'), path.join(f.installation, 'runtime', 'node.exe'));
  await fs.copyFile(path.join(scriptsRoot, 'VibeDays.exe'), path.join(f.installation, 'VibeDays.exe'));
  const config = await loadDesktopConfig({ roots: f.roots });
  const ready = await launchDesktop(config, { openBrowser: true });
  assert.equal(ready.collector_only, true); assert.equal(ready.browser_requested, false);
  assert.equal((await controlDesktop(config, 'status')).running, true);
  assert.equal((await controlDesktop(config, 'pause')).paused, true);
  assert.equal((await controlDesktop(config, 'resume')).paused, false);
  const quit = await controlDesktop(config, 'quit');
  assert.equal(quit.running, false);
  await assert.rejects(fs.access(path.join(f.localRoot, 'config.json')), { code: 'ENOENT' });
  await assert.rejects(fs.access(config.dataRoot), { code: 'ENOENT' });
});

test('the production Agent wrapper sends saved foreground refresh to its tray boundary', { skip: !['win32', 'darwin'].includes(process.platform) }, async t => {
  const f = await fixture(t);
  await copyRuntimeInstall(f.installation);
  const dataRoot = path.join(f.root, 'AIdiaryData'); await fs.mkdir(path.join(dataRoot, 'published'), { recursive: true });
  await atomicJson(path.join(dataRoot, 'published', 'protocol.json'), { schema_version: 2, application: 'vibedays', epoch: 1 });
  await atomicJson(path.join(f.localRoot, 'config.json'), { sourceId: 'main-test', sourceKind: 'codex', writerId: 'synthetic-writer', storageVersion: 2, dataRemote: 'https://github.com/synthetic/diary.git', syncIntervalMs: 0, skillDefaultBehavior: 'refresh', processing: { backend: 'codex-cli', model: 'luna-latest', reasoning: 'high' } });
  const { loadConfig } = await import(pathToFileURL(path.join(f.installation, 'core', 'common.mjs')));
  const { updateSettings } = await import(pathToFileURL(path.join(f.installation, 'core', 'settings.mjs')));
  await updateSettings(await loadConfig(), { skillDefaultBehavior: 'refresh' });
  // Substitute only the tray transport boundary in this isolated checkout.
  // runAgentCommand and its default runRefresh identity remain production code.
  await fs.writeFile(path.join(f.installation, 'app', 'desktop-control.mjs'), `
import fs from 'node:fs/promises';
import path from 'node:path';
export const SERVICE_ACTIONS=['status','open','open-config','pause','resume','restart','quit'];
export const serviceMenu=()=>({actions:[],menu_text:''});
export const controlDesktop=()=>{throw new Error('unexpected direct control');};
export async function runDesktopWork(config,action,options){
  await fs.writeFile(path.join(config.localRoot,'tray-dispatch-test.json'),JSON.stringify({action,source:config.sourceId,...(options?{options}:{})}));
  return {data_action:{state:'completed',action:'refresh'},sync:{state:'synced',pending:false},integration:{usable:true}};
}
`);
  const { runAgentCommand } = await import(pathToFileURL(path.join(f.installation, 'agent.mjs')));
  const result = await runAgentCommand([]);
  assert.equal(result.state, 'completed', JSON.stringify(result.errors)); assert.deepEqual(result.completed_actions, ['refresh']);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(f.localRoot, 'tray-dispatch-test.json'), 'utf8')), { action: 'refresh', source: 'main-test' });
  await runAgentCommand(['start', '--no-open']);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(f.localRoot, 'tray-dispatch-test.json'), 'utf8')), { action: 'refresh', source: 'main-test', options: { openBrowserOnStart: false } });
  await runAgentCommand(['message-counts', '--integrate', '--sync']);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(f.localRoot, 'tray-dispatch-test.json'), 'utf8')), { action: 'message-counts', source: 'main-test', options: { maintenanceOptions: { integrate: true, sync: true } } });
  await runAgentCommand(['revise-briefs', '--from', '2026-11-24', '--to', '2026-11-25', '--sync']);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(f.localRoot, 'tray-dispatch-test.json'), 'utf8')), { action: 'revise-briefs', source: 'main-test', options: { maintenanceOptions: { from: '2026-11-24', to: '2026-11-25', sync: true } } });
});

test('the public desktop CLI routes pure-upload work before requiring a main profile', { skip: !['win32', 'darwin'].includes(process.platform) }, async t => {
  const f = await fixture(t);
  await copyRuntimeInstall(f.installation);
  await fs.writeFile(path.join(f.installation, 'app', 'desktop-control.mjs'), `
export const SERVICE_ACTIONS=['status','open','open-config','pause','resume','restart','quit'];
export const serviceMenu=()=>({actions:[],menu_text:''});
export const controlDesktop=()=>{};
export async function runDesktopWork(config,action){
  if(action!=='upload')throw Object.assign(new Error('INTEGRATION_NOT_CONFIGURED'),{code:'INTEGRATION_NOT_CONFIGURED'});
  return {state:'completed',action,collector_only:config.collectorOnly,source:config.sourceId};
}
`);
  const invoke = command => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(f.installation, 'cli.mjs'), command], { cwd: f.root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = ''; child.stdout.on('data', value => { stdout += value; }); child.stderr.on('data', value => { stderr += value; });
    child.once('error', reject); child.once('close', code => resolve({ code, stdout, stderr }));
  });
  const push = await invoke('push'); assert.equal(push.code, 0, push.stderr);
  assert.deepEqual(JSON.parse(push.stdout), { state: 'completed', action: 'upload', collector_only: true, source: 'collector' });
  for (const command of ['refresh', 'update', 'sync']) {
    const result = await invoke(command); assert.equal(result.code, 1);
    assert.match(result.stderr, /INTEGRATION_NOT_CONFIGURED/); assert.doesNotMatch(result.stderr, /SOURCE_NOT_CONFIGURED|Configure the installation/);
  }
  await assert.rejects(fs.access(path.join(f.localRoot, 'config.json')), { code: 'ENOENT' });
  await assert.rejects(fs.access(path.join(f.root, 'AIdiaryData')), { code: 'ENOENT' });
});
