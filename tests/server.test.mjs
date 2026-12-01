import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { scriptsRoot, workspaceRoot } from '../core/common.mjs';
import { startServer } from '../app/server.mjs';
import { updateSettings } from '../core/settings.mjs';

import { PREFERENCE_DEFAULTS } from '../core/preferences.mjs';
import { fixture, request } from './helpers/server.mjs';

test('accepted writes invalidate publication metadata while diagnostics and rejected requests do not',async()=>{
  const f=await fixture();let invalidated=0;
  f.api.invalidatePublicationStatus=()=>{invalidated++;};
  const post=(route,body,origin=f.service.url)=>fetch(f.service.url+route,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(body)});
  try{
    assert.equal((await post('/api/update',{})).status,202);assert.equal(invalidated,1);
    assert.equal((await post('/api/update',{},'https://example.com')).status,403);assert.equal(invalidated,1);
    assert.equal((await post('/api/undo',{})).status,400);assert.equal(invalidated,1);
    assert.equal((await post('/api/diagnostics',{event:'status-read-failed',code:'TEST_READ',operation:'status'})).status,202);
    assert.equal(invalidated,1);
  }finally{await f.close();}
});

test('status enables page-owned automatic refresh only for actionable services', async () => {
  for (const viewer of [false, true]) {
    const f = await fixture({ viewer });
    try {
      const status = await fetch(f.service.url + '/api/status').then(response => response.json());
      assert.equal(status.auto_refresh_on_open, !viewer);
      assert.equal(f.updates(), 0, 'reading status alone must not start model work');
    } finally { await f.close(); }
  }
});

test('detail source labels are served as a browser module without Node dependencies', async () => {
  const f = await fixture();
  try {
    const response = await fetch(f.service.url + '/diary-source-labels.js');
    assert.equal(response.status, 200); assert.match(response.headers.get('content-type'), /javascript/);
    const text = await response.text(); assert.match(text, /export function diaryDetailText/); assert.doesNotMatch(text, /node:/);
  } finally { await f.close(); }
});

test('color revision tracks atomic saves and the browser model is served without Node dependencies', async () => {
  const f = await fixture();
  try {
    const readStatus = () => fetch(f.service.url + '/api/status').then(response => response.json());
    const before = await readStatus();
    assert.match(before.project_colors_revision, /^[a-f0-9]{64}$/);
    assert.equal((await readStatus()).project_colors_revision, before.project_colors_revision);
    const model = await fetch(f.service.url + '/shared/project-color-model.js');
    assert.equal(model.status, 200); assert.match(model.headers.get('content-type'), /javascript/);
    assert.ok(!(await model.text()).includes('node:'));
    const colors = await fetch(f.service.url + '/api/project-colors').then(response => response.json());
    const response = await fetch(f.service.url + '/api/project-colors', { method: 'POST', headers: { Origin: f.service.url, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'apply', revision: colors.revision, seed: 0, changes: [{ project_id: colors.projects[0].id, color: '#112233' }] }) });
    assert.equal(response.status, 200);
    const saved = await response.json(); assert.ok(saved.undo_token);
    assert.notEqual((await readStatus()).project_colors_revision, before.project_colors_revision);
    assert.equal(saved.projects[0].color, '#112233');
  } finally { await f.close(); }
});

test('frontend launch intents require same-origin JSON and do not dispatch until the frontend acts', async () => {
  const f = await fixture(); let refreshes = 0;
  f.api.requestRefresh = () => { refreshes++; return { accepted: true, action: 'refresh' }; };
  const post = (route, body, origin = f.service.url) => fetch(f.service.url + route, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    assert.equal((await post('/api/frontend-actions', { action: 'refresh' }, 'https://example.com')).status, 403);
    assert.equal((await post('/api/frontend-actions', { action: 'push' })).status, 400);
    const response = await post('/api/frontend-actions', { action: 'refresh' });
    assert.equal(response.status, 201);
    const intent = await response.json();
    assert.equal(refreshes, 0);
    const consumed = await post('/api/frontend-actions/consume', { token: intent.token });
    assert.equal(consumed.status, 200); assert.deepEqual(await consumed.json(), { action: 'refresh' });
    assert.equal(refreshes, 0);
    assert.equal((await post('/api/frontend-actions/consume', { token: intent.token })).status, 410);
    assert.equal((await post('/api/refresh', {})).status, 202);
    assert.equal(refreshes, 1);
    assert.equal((await fetch(f.service.url + '/frontend-action.js')).status, 200);
  } finally { await f.close(); }
});

test('the frontend published-data action is accepted asynchronously without model refresh', async () => {
  const f = await fixture(), gate = Promise.withResolvers(); let transfers = 0;
  f.api.runSync = config => { assert.equal(config.sourceId, f.config.sourceId); transfers++; return gate.promise; };
  f.api.requestRefresh = () => assert.fail('Published-data sync must not refresh');
  const post = route => fetch(f.service.url + route, { method: 'POST', headers: { Origin: f.service.url, 'Content-Type': 'application/json' }, body: '{}' });
  try {
    const response = await post('/api/sync');
    assert.equal(response.status, 202); const accepted = await response.json();
    assert.equal(accepted.accepted, true); assert.equal(accepted.action, 'sync'); assert.match(accepted.action_id, /^[0-9a-f-]{36}$/);
    const status = await (await fetch(f.service.url + '/api/status')).json();
    assert.equal(status.published_sync.action_id, accepted.action_id); assert.equal(status.published_sync.state, 'running');
    assert.equal(transfers, 1);
    assert.equal((await post('/api/sync')).status, 409);
    assert.equal((await post('/api/refresh')).status, 409);
  } finally { gate.resolve({ state: 'synced', pending: false }); await f.service.requestShutdown(); await f.close(); }
});

test('a frontend published-data request waits for an existing background owner and then runs its own transfer', async () => {
  const f = await fixture(), gate = Promise.withResolvers(); let calls = 0;
  f.api.getStatus = async () => ({ state: 'idle', sync: { state: 'syncing', started_at: 'earlier-transfer' } });
  f.api.runSync = async (_, options) => {
    if (++calls === 1) return { state: 'syncing', busy: true };
    options.onProgress({ phase: 'sync-fetching' });
    return gate.promise;
  };
  try {
    const response = await fetch(f.service.url + '/api/sync', { method: 'POST', headers: { Origin: f.service.url, 'Content-Type': 'application/json' }, body: '{}' });
    const accepted = await response.json(); assert.equal(response.status, 202);
    const waiting = await (await fetch(f.service.url + '/api/status')).json();
    assert.equal(waiting.published_sync.action_id, accepted.action_id); assert.equal(waiting.published_sync.state, 'running'); assert.equal(waiting.published_sync.phase, 'waiting_sync');
    const transferDeadline = Date.now() + 5000;
    while (calls < 2 && Date.now() < transferDeadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(calls, 2);
    const active = await (await fetch(f.service.url + '/api/status')).json();
    assert.equal(active.published_sync.action_id, accepted.action_id); assert.equal(active.published_sync.phase, 'sync-fetching');
    gate.resolve({ state: 'synced', pending: false, revision: 'completed-transfer' });
    const completionDeadline = Date.now() + 5000;
    let completed;
    do {
      completed = await (await fetch(f.service.url + '/api/status')).json();
      if (completed.published_sync.state !== 'running') break;
      await new Promise(resolve => setTimeout(resolve, 10));
    } while (Date.now() < completionDeadline);
    assert.equal(completed.published_sync.state, 'completed'); assert.equal(completed.published_sync.revision, 'completed-transfer');
  } finally {
    gate.resolve({ state: 'synced', pending: false });
    // Completion status can precede the action log/lease finalizer. Drain the
    // accepted transfer before fixture deletion, just as the native owner does.
    await f.service.requestShutdown();
    await f.close();
  }
});

test('local-only viewers coexist with ordinary services and suppress startup pull, timers and write actions', async t => {
  const runtimeRoot = await fs.mkdtemp(path.join(scriptsRoot, '.local', 'server-local-only-'));
  const config = { workspaceRoot, scriptsRoot, runtimeRoot, dataRoot: path.join(runtimeRoot, 'data'), sourceId: 'codex-local-only', sourceKind: 'codex', host: '127.0.0.1', port: 0, viewer: false, syncIntervalMs: 1, featureModules: [] };
  await fs.mkdir(config.dataRoot);
  let normal, local, ordinaryViewer, syncCalls = 0;
  t.after(async () => { await local?.close(); await ordinaryViewer?.close(); await normal?.close(); await fs.rm(runtimeRoot, { recursive: true, force: true }); });
  normal = await startServer(config, { openBrowser: false, api: { getStatus: async () => ({ state: 'idle' }) } });
  const normalLock = await fs.readFile(path.join(runtimeRoot, 'server.lock'), 'utf8');
  const original = structuredClone(config);
  local = await startServer({ ...config, port: normal.server.address().port, localOnly: true }, { openBrowser: false, sync: async () => { syncCalls++; } });
  const health = await (await fetch(local.url + '/api/health')).json();
  assert.notEqual(local.url, normal.url);
  assert.equal(health.localOnly, true); assert.equal(health.viewOnly, true); assert.equal(health.actions, false);
  assert.equal(await fs.readFile(path.join(runtimeRoot, 'server.lock'), 'utf8'), normalLock);
  assert.equal((await (await fetch(normal.url + '/api/health')).json()).localOnly, false);
  for (const route of ['/api/update', '/api/push', '/api/refresh', '/api/sync', '/api/frontend-actions', '/api/frontend-actions/consume']) {
    const response = await fetch(local.url + route, { method: 'POST', headers: { Origin: local.url, 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(response.status, 403); assert.equal((await response.json()).reason, 'view_only');
  }
  await new Promise(resolve => setTimeout(resolve, 35));
  assert.equal(syncCalls, 0);
  assert.deepEqual(config, original);
  const reused = await startServer({ ...config, localOnly: true }, { openBrowser: false, sync: async () => { syncCalls++; } });
  assert.equal(reused.reused, true); assert.equal(reused.url, local.url);
  const pulled = Promise.withResolvers();
  ordinaryViewer = await startServer({ ...config, viewer: true }, { openBrowser: false, sync: async () => { syncCalls++; pulled.resolve(); } });
  // Startup first reads status from disk. Wait for the actual transfer seam,
  // rather than assuming asynchronous validation finishes within 25 ms.
  let timeout;
  try { await Promise.race([pulled.promise, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('The ordinary viewer did not start its published-data pull.')), 5000); })]); }
  finally { clearTimeout(timeout); }
  assert.ok(syncCalls > 0, 'ordinary viewer startup pull and timers retain their saved behavior');
});

test('the initial document and both transparent loading illustrations are served before any diary read',async()=>{
  const f=await fixture({viewer:true});
  try {
    const html=await (await fetch(f.service.url)).text();
    assert.match(html,/<script src="\/loading.js" defer><\/script>/);
    assert.match(html,/<div id="loading" role="status"/);
    for(const resource of ['/loading.js','/assets/loading-r08.svg','/assets/loading-r12.svg']){
      const response=await fetch(f.service.url+resource);
      assert.equal(response.status,200);
      assert.match(response.headers.get('content-type'),resource.endsWith('.svg')?/image\/svg\+xml/:/text\/javascript/);
      const body=await response.text();
      assert.ok(body.length>100);
      if(resource.endsWith('.svg')){
        assert.match(body,/mask="url\(#cutouts\)"/);
        assert.match(body,/stroke="#c4c4c4"/);
        assert.doesNotMatch(body,/<image|<script|<foreignObject/);
      }
    }
    assert.equal(f.updates(),0);
  }finally{await f.close();}
});

test('public preferences expose live feature/interface settings and accept no Web writes', async () => {
  const f = await fixture({ viewer: true });
  try {
    Object.assign(f.config, { localRoot: f.config.runtimeRoot, configFile: path.join(f.config.runtimeRoot, 'config.json'), sourceKind: 'codex' });
    await fs.writeFile(f.config.configFile, JSON.stringify({ sourceId: f.config.sourceId, sourceKind: 'codex', writerId: 'private-identity', port: 4318 }));
    const read = async () => (await fetch(`${f.service.url}/api/preferences`)).json();
    assert.deepEqual(await read(), { ...PREFERENCE_DEFAULTS, uiLanguage: 'auto' });
    const changed = await updateSettings(f.config, { uiLanguage: 'en' });
    assert.equal(changed.restart_required, false);
    assert.deepEqual(await read(), { ...PREFERENCE_DEFAULTS, uiLanguage: 'en' });
    await updateSettings(f.config, { uiLanguage: 'zh' });
    assert.deepEqual(await read(), { ...PREFERENCE_DEFAULTS, uiLanguage: 'zh' });
    assert.equal((await fetch(`${f.service.url}/api/preferences`, { method: 'POST', body: '{}' })).status, 405);
    const module = await fetch(`${f.service.url}/i18n.js`);
    assert.equal(module.status, 200);
    assert.match(await module.text(), /export function resolveLocale/);
    assert.equal(f.updates(), 0);
  } finally { await f.close(); }
});

test('a data action running in a separate process is rejected before another action is scheduled',async()=>{
  const f=await fixture();let scheduled=0;
  try {
    f.api.getStatus=async()=>({state:'running',data_action:{action:'push'}});
    f.api.requestRefresh=()=>{scheduled++;return {accepted:true};};
    const response=await fetch(`${f.service.url}/api/refresh`,{method:'POST',headers:{Origin:f.service.url,'Content-Type':'application/json'},body:'{}'});
    assert.equal(response.status,409);assert.equal((await response.json()).reason,'running');assert.equal(scheduled,0);
  }finally{await f.close();}
});

test('action identity survives HTTP acceptance and request failures have private diagnostics', async () => {
  const f = await fixture();
  try {
    const id = '10203040-1111-4222-8333-123456789abc';
    f.api.requestRefresh = () => ({ accepted: true, action: 'refresh', action_id: id });
    const post = () => fetch(`${f.service.url}/api/refresh`, { method: 'POST', headers: { Origin: f.service.url }, body: '{}' });
    const accepted = await post();
    assert.equal(accepted.status, 202); assert.equal((await accepted.json()).action_id, id);
    const log = await fs.readFile(path.join(f.config.runtimeRoot, 'logs', 'actions', id + '.jsonl'), 'utf8');
    assert.match(log, /http-request/); assert.match(log, /accepted/);
    f.api.getStatus = async () => ({ state: 'idle', data_action: { state: 'running', phase: 'uploading' } });
    assert.equal((await post()).status, 409);
    f.api.getStatus = async () => { throw Object.assign(new Error('secret-token must never be recorded'), { code: 'EACCES' }); };
    const failed = await post(); const payload = await failed.json();
    assert.equal(failed.status, 503); assert.match(payload.diagnostic_log, /^logs\/actions\/[0-9a-f-]+\.jsonl$/);
    const errorLog = await fs.readFile(path.join(f.config.runtimeRoot, payload.diagnostic_log), 'utf8');
    assert.match(errorLog, /EACCES/); assert.doesNotMatch(errorLog, /secret-token/);
  } finally { await f.close(); }
});

test('browser diagnostics enforce origin, bounded metadata and private-only access', async () => {
  const f = await fixture();
  try {
    const id = '10203040-1111-4222-8333-123456789abc';
    const route = `${f.service.url}/api/diagnostics`;
    const post = (value, origin = f.service.url) => fetch(route, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(value) });
    const fields = { action_id: id, event: 'status-read-failed', code: 'HTTP_503', http_status: 503, operation: 'status', elapsed_ms: 42, password: 'secret-password', message: 'private diary content' };
    assert.equal((await post(fields, 'https://example.com')).status, 403);
    assert.equal((await post({ ...fields, event: 'arbitrary' })).status, 400);
    const response = await post(fields); assert.equal(response.status, 202);
    const result = await response.json(); assert.equal(result.action_id, id);
    const log = await fs.readFile(path.join(f.config.runtimeRoot, result.diagnostic_log), 'utf8');
    assert.match(log, /HTTP_503/); assert.match(log, /42/); assert.equal(JSON.parse(log.trim()).http_status, 503); assert.doesNotMatch(log, /secret-password|private diary/);
    assert.equal((await fetch(`${f.service.url}/.local/${result.diagnostic_log}`)).status, 404);
    for (const event of ['extension-decoration-failed', 'extension-cleanup-failed', 'extension-lifecycle-failed']) {
      const response = await post({ action_id: id, event, extension: 'private-probe', operation: 'configure', code: 'EXTENSION_LIFECYCLE_FAILED' });
      assert.equal(response.status, 202);
    }
    const extensionLog = await fs.readFile(path.join(f.config.runtimeRoot, result.diagnostic_log), 'utf8');
    assert.match(extensionLog, /private-probe/); assert.match(extensionLog, /extension-lifecycle-failed/);
    f.config.viewer = true;
    assert.equal((await post(fields)).status, 403);
  } finally { await f.close(); }
});

test('loopback serves real API shapes and an allowlisted, UTF-8 frontend', async () => {
  const f = await fixture();
  try {
    const health = await (await fetch(`${f.service.url}/api/health`)).json();
    assert.equal(health.application, 'aidiary');
    assert.equal(health.instanceId, f.service.instanceId);
    assert.equal(health.sourceId, f.config.sourceId);
    assert.equal(health.autoUpdateOnOpen, false);
    const status = await (await fetch(`${f.service.url}/api/status`)).json();
    assert.equal(status.mode, 'local');
    const days = await (await fetch(`${f.service.url}/api/days`)).json();
    assert.equal(days.days[0].projects[0].brief, '<script>不要执行</script>');
    assert.equal((await fetch(`${f.service.url}/api/days/2026-10-11`)).status, 200);
    assert.equal((await fetch(`${f.service.url}/api/days/2026-10-10`)).status, 404);
    const front = await fetch(f.service.url);
    assert.match(front.headers.get('content-type'), /utf-8/);
    const html=await front.text();
    assert.match(html, /Project diary/);
    assert.match(html, /id="sync"[^>]*aria-label="Sync diary"/);
    assert.match(front.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    const store = await fetch(`${f.service.url}/timeline-store.js`);
    assert.equal(store.status, 200);
    assert.match(store.headers.get('content-type'), /text\/javascript; charset=utf-8/);
    const pan = await fetch(`${f.service.url}/timeline-pan.js`);
    assert.equal(pan.status, 200);
    assert.match(pan.headers.get('content-type'), /text\/javascript; charset=utf-8/);
    assert.match(await pan.text(), /export function installTimelinePan/);
    const scrollActivity = await fetch(`${f.service.url}/scroll-activity.js`);
    assert.equal(scrollActivity.status, 200);
    assert.match(scrollActivity.headers.get('content-type'), /text\/javascript; charset=utf-8/);
    assert.match(await scrollActivity.text(), /export function installScrollActivity/);
    assert.equal((await fetch(`${f.service.url}/lib/engine.mjs`)).status, 404);
    assert.equal((await fetch(`${f.service.url}/.local/config.json`)).status, 404);
  } finally { await f.close(); }
});

test('timeline and project history endpoints expose bounded windows and complete project rows', async () => {
  const f = await fixture();
  try {
    const response = await fetch(`${f.service.url}/api/timeline?from=2026-10-01&to=2026-10-11`);
    assert.equal(response.status, 200);
    const value = await response.json();
    assert.equal(value.from, '2026-10-01');
    assert.equal(value.days[0].projects[0].brief, '<script>不要执行</script>');
    assert.equal(value.days[0].projects[0].anchor.fraction, 0.5);
    assert.equal((await fetch(`${f.service.url}/api/timeline?from=2026-09-01&to=2026-10-11`)).status, 400);
    assert.equal((await fetch(`${f.service.url}/api/timeline?from=2026-02-30&to=2026-03-02`)).status, 400);
    const history = await (await fetch(`${f.service.url}/api/projects/project-1/history`)).json();
    assert.equal(history.project.name, '真实接口项目');
    assert.equal(history.days.length, 1);
    assert.equal((await fetch(`${f.service.url}/api/projects/project-absent/history`)).status, 404);
    assert.equal((await fetch(`${f.service.url}/api/projects/%FF/history`)).status, 400);
  } finally { await f.close(); }
});

test('canonical timeline IDs resolve to the same merged facts in the date detail endpoint', async () => {
  const f = await fixture();
  try {
    const root = path.join(f.config.dataRoot, 'sources', f.config.sourceId);
    const published = { date: '2026-10-11', projects: [
      { project_id: 'topic-earlier', project_name: '旧名', brief: '早期事实', work: ['早期工作'], results: [], blockers: [], next_steps: [], source_refs: ['one'] },
      { project_id: 'topic-current', project_name: '规范项目', brief: '后续事实', work: ['后续工作'], results: [], blockers: [], next_steps: [], source_refs: ['two'] },
    ] };
    await fs.writeFile(path.join(root, 'days', published.date + '.json'), JSON.stringify(published));
    await fs.writeFile(path.join(root, 'projects.json'), JSON.stringify([{ id: 'topic-earlier', name: '旧名', paths: [], topic_redirect: 'topic-current' }, { id: 'topic-current', name: '规范项目', paths: [] }]));
    f.api.readDay = async () => published;
    const month = await (await fetch(`${f.service.url}/api/timeline?from=2026-10-01&to=2026-10-11`)).json();
    const detail = await (await fetch(`${f.service.url}/api/days/2026-10-11`)).json();
    assert.equal(month.days[0].projects[0].project_id, 'topic-current');
    assert.equal(detail.projects.length, 1);
    assert.equal(detail.projects[0].project_id, month.days[0].projects[0].project_id);
    assert.deepEqual(detail.projects[0].work, ['早期工作', '后续工作']);
    assert.equal(detail.projects[0].brief, month.days[0].projects[0].brief);
  } finally { await f.close(); }
});

test('normal services expose actions without advertising model work on page opening', async () => {
  const f = await fixture({ update: true });
  try {
    await new Promise(resolve => setImmediate(resolve));
    const health = await (await fetch(`${f.service.url}/api/health`)).json();
    assert.equal(health.autoUpdateOnOpen, false);
    assert.equal(health.actions, true);
    assert.equal(f.updates(), 0);
    await fetch(f.service.url);
    await fetch(`${f.service.url}/app.js`);
    await fetch(`${f.service.url}/api/status`);
    assert.equal(f.updates(), 0, 'GET page and status requests never start model work');
    await fetch(`${f.service.url}/api/update`, { method: 'POST', headers: { Origin: f.service.url, 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(f.updates(), 1);
  } finally { await f.close(); }
});

test('restoring a service can suppress startup work while retaining the manual update endpoint', async () => {
  const f = await fixture({ update: true, updateOnStart: false });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.updates(), 0);
    const health = await (await fetch(`${f.service.url}/api/health`)).json();
    assert.equal(health.autoUpdateOnOpen, false);
    const reused = await startServer({ ...f.config, port: f.service.server.address().port }, { openBrowser: false, update: true, updateOnStart: false, api: f.api });
    assert.equal(reused.reused, true);
    assert.equal(f.updates(), 0);
    assert.equal((await fetch(`${f.service.url}/api/update`, { method: 'POST', headers: { Origin: f.service.url, 'Content-Type': 'application/json' }, body: '{}' })).status, 202);
    assert.equal(f.updates(), 1);
  } finally { await f.close(); }
});

test('Host and Origin guards reject rebinding and cross-site writes', async () => {
  const f = await fixture();
  try {
    const rebinding = await request(`${f.service.url}/api/health`, { Host: 'attacker.example' });
    assert.equal(rebinding.status, 403);
    for(const route of ['update','refresh']) {
      assert.equal((await fetch(`${f.service.url}/api/${route}`, { method: 'POST' })).status, 403);
      assert.equal((await fetch(`${f.service.url}/api/${route}`, { method: 'POST', headers: { Origin: 'https://attacker.example' } })).status, 403);
      assert.equal((await fetch(`${f.service.url}/api/${route}`, { method: 'POST', headers: { Origin: f.service.url, 'Sec-Fetch-Site':'cross-site' } })).status, 403);
    }
    const allowed = await fetch(`${f.service.url}/api/update`, { method: 'POST', headers: { Origin: f.service.url, 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(allowed.status, 202);
    assert.deepEqual(await allowed.json(), { accepted: true });
    assert.equal(f.updates(), 1);
    assert.equal(allowed.headers.get('access-control-allow-origin'), null);
  } finally { await f.close(); }
});

test('a repeated launch reuses the verified instance without starting model work', async () => {
  const f = await fixture();
  try {
    const repeated = await startServer({ ...f.config, port: f.service.server.address().port }, { openBrowser: false, update: true, api: f.api });
    assert.equal(repeated.reused, true);
    assert.equal(repeated.instanceId, f.service.instanceId);
    assert.equal(repeated.server, null);
    assert.equal(f.updates(), 0);
    await repeated.close();
    assert.equal((await fetch(`${f.service.url}/api/health`)).status, 200);
  } finally { await f.close(); }
});

test('push and refresh dispatch distinct actions and return 409 while one is running', async () => {
  const f = await fixture({ update: true });
  try {
    const invoked = []; let busy = false;
    for (const action of ['push', 'refresh']) f.api[action === 'push' ? 'requestPush' : 'requestRefresh'] = config => {
      assert.equal(config, f.config);
      if (busy) return { accepted: false, reason: 'running' };
      busy = true; invoked.push(action); return { accepted: true, action };
    };
    const post = route => fetch(`${f.service.url}/api/${route}`, { method: 'POST', headers: { Origin: f.service.url, 'Content-Type': 'application/json' }, body: '{}' });
    const pushed = await post('push');
    assert.equal(pushed.status, 202); assert.deepEqual(await pushed.json(), { accepted: true, action: 'push' });
    for (const action of ['push', 'refresh']) {
      const running = await post(action);
      assert.equal(running.status, 409); assert.deepEqual(await running.json(), { accepted: false, reason: 'running' });
    }
    assert.deepEqual(invoked, ['push']); busy = false;
    const refreshed = await post('refresh');
    assert.equal(refreshed.status, 202); assert.deepEqual(await refreshed.json(), { accepted: true, action: 'refresh' });
    assert.deepEqual(invoked, ['push', 'refresh']); assert.equal(f.updates(), 0, 'new endpoints do not invoke the legacy model action');
  } finally { await f.close(); }
});

test('view-only services reject both data actions before dispatch and all actions enforce Origin', async () => {
  const f = await fixture({ viewer: true });
  try {
    f.api.requestPush = f.api.requestRefresh = () => assert.fail('Viewer must not invoke model work');
    const health = await (await fetch(`${f.service.url}/api/health`)).json();
    assert.equal(health.viewOnly, true); assert.equal(health.actions, false);
    for (const action of ['push', 'refresh']) {
      const response = await fetch(`${f.service.url}/api/${action}`, { method: 'POST', headers: { Origin: f.service.url }, body: '{}' });
      assert.equal(response.status, 403); assert.deepEqual(await response.json(), { accepted: false, reason: 'view_only' });
      const crossSite = await fetch(`${f.service.url}/api/${action}`, { method: 'POST', headers: { Origin: 'https://attacker.example' }, body: '{}' });
      assert.equal(crossSite.status, 403); assert.deepEqual(await crossSite.json(), { error: 'INVALID_ORIGIN' });
      assert.equal((await fetch(`${f.service.url}/api/${action}`, { method: 'GET' })).status, 404);
    }
    assert.equal(f.updates(), 0);
  } finally { await f.close(); }
});

test('an occupied unrelated port is rejected and does not leave a service lock', async () => {
  const runtimeRoot = await fs.mkdtemp(path.join(scriptsRoot, '.local', 'server-test-'));
  const occupied = http.createServer((_, response) => { response.writeHead(404); response.end(); });
  await new Promise(resolve => occupied.listen(0, '127.0.0.1', resolve));
  const config = { workspaceRoot, scriptsRoot, runtimeRoot, dataRoot: path.join(runtimeRoot, 'data'), sourceId: 'codex-test', host: '127.0.0.1', port: occupied.address().port };
  try {
    await assert.rejects(startServer(config, { openBrowser: false, update: false, api: {} }), /already in use by another program/);
    await assert.rejects(fs.access(path.join(runtimeRoot, 'server.lock')), { code: 'ENOENT' });
  } finally { await new Promise(resolve => occupied.close(resolve)); await fs.rm(runtimeRoot, { recursive: true, force: true }); }
});

test('simultaneous starts share one service and release the owned lock', async () => {
  const runtimeRoot = await fs.mkdtemp(path.join(scriptsRoot, '.local', 'server-test-'));
  const config = { workspaceRoot, scriptsRoot, runtimeRoot, dataRoot: path.join(runtimeRoot, 'data'), sourceId: 'codex-test', host: '127.0.0.1', port: 0 };
  const api = { getStatus: async () => ({ state: 'idle' }), readDays: async () => ({ days: [], projects: [] }), requestUpdate: () => ({ accepted: true }) };
  const services = await Promise.all([startServer(config, { openBrowser: false, update: false, api }), startServer(config, { openBrowser: false, update: false, api })]);
  try {
    assert.equal(services.filter(service => !service.reused).length, 1);
    assert.equal(services[0].instanceId, services[1].instanceId);
    assert.equal(services[0].url, services[1].url);
  } finally {
    for (const service of services) await service.close();
    await assert.rejects(fs.access(path.join(runtimeRoot, 'server.lock')), { code: 'ENOENT' });
    await fs.rm(runtimeRoot, { recursive: true, force: true });
  }
});
