import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, hash, scriptsRoot, workspaceRoot } from '../core/common.mjs';
import { readManualRecords, saveManualRecord } from '../core/manual-records.mjs';
import { undoUserAction } from '../core/user-undo.mjs';
import { requestUpdate, runUpdate, requestPush, requestRefresh, runPush, runRefresh } from '../core/workflow.mjs';
import { createDemoConfig, createDemoSessions, startDemoServer } from '../app/demo/service.mjs';
import { startServer } from '../app/server.mjs';

const boundary = { timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: 'asia-shanghai-0400-v1' };
const date = '2026-10-25';
async function sample(config) {
  const root = path.join(config.dataRoot, 'sources', config.sourceId);
  const name = config.demoLocale === 'en' ? 'Sample project' : '示例项目';
  const row = { project_id: 'sample-project', project_name: name, brief: name, work: ['Synthetic work'], results: [], blockers: [], next_steps: [], source_refs: ['synthetic-demo'] };
  await atomicJson(path.join(root, 'source.json'), { source_id: config.sourceId, label: 'Synthetic demo', kind: 'codex', ...boundary });
  await atomicJson(path.join(root, 'projects.json'), [{ id: row.project_id, name, paths: [] }]);
  await atomicJson(path.join(root, 'days', date + '.json'), { date, ...boundary, input_hash: 'synthetic-demo', coverage: { status: 'complete' }, provisional: false, projects: [row] });
  await atomicJson(path.join(root, 'display.json'), { protocol_version: 1, source_id: config.sourceId, ...boundary, projects: [{ project_id: row.project_id, kind: 'codex_project' }], anchors: {} });
  await atomicJson(path.join(config.dataRoot, 'preferences.json'), { schema_version: 1, uiLanguage: config.demoLocale, field_versions: {} });
}

async function fixture(t, extra = {}) {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'demo-server-'));
  const installation = path.join(root, 'installation');
  await fs.mkdir(path.join(installation, 'web'), { recursive: true });
  await fs.copyFile(path.join(scriptsRoot, 'web', 'index.html'), path.join(installation, 'web', 'index.html'));
  await fs.mkdir(path.join(installation, '.local'), { recursive: true });
  // Any attempt to load ordinary setup configuration must fail, and its bytes
  // must remain untouched by the demo service and normal edit handlers.
  const poison = path.join(installation, '.local', 'config.json');
  await fs.writeFile(poison, 'invalid private configuration sentinel');
  const options = { scriptsRoot: installation, workspaceRoot, materialize: sample, openBrowser: false, featureModules: [], ...extra };
  const service = await startDemoServer(options);
  t.after(async () => { await service.close(); await fs.rm(root, { recursive: true, force: true }); });
  const post = (route, fields, token, origin = service.url) => fetch(service.url + route, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...(token ? { 'x-aidiary-demo-session': token } : {}) }, body: JSON.stringify(fields) });
  const session = async (locale = 'en') => {
    const response = await post('/api/demo/session', { locale });
    assert.equal(response.status, 201);
    return response.json();
  };
  const get = (route, token) => fetch(service.url + route, { headers: token ? { 'x-aidiary-demo-session': token } : {} });
  const read = async (route, token) => { const response = await get(route, token); assert.equal(response.status, 200, await response.clone().text()); return response.json(); };
  return { root, installation, poison, options, service, session, get, read, post };
}

test('demo boots without real setup, uses locale-bound isolated sessions, and freezes only business dates', async t => {
  const f = await fixture(t), en = await f.session('en'), zh = await f.session('zh');
  const health = await f.read('/api/health');
  assert.equal(health.mode, 'demo'); assert.equal(health.dataset_id, en.dataset_id);
  assert.equal(health.actions, false); assert.equal(health.frontendActions, false); assert.equal(health.model, null);
  assert.match(await (await f.get('/')).text(), /<meta name="aidiary-mode" content="demo">/);
  assert.equal((await f.read('/api/status', en.token)).auto_refresh_on_open, false);
  assert.equal((await f.read('/api/preferences', en.token)).uiLanguage, 'en');
  assert.equal((await f.read('/api/preferences', zh.token)).uiLanguage, 'zh');
  const english = await f.read('/api/timeline', en.token), chinese = await f.read('/api/timeline', zh.token);
  assert.equal(english.today, date); assert.equal(chinese.today, date);
  assert.equal(english.projects[0].name, 'Sample project'); assert.equal(chinese.projects[0].name, '示例项目');
  const history = await f.read('/api/projects/' + english.projects[0].id + '/history', en.token);
  assert.equal(history.today, date); assert.equal(history.segments.at(-1).open, true);
  assert.equal(await fs.readFile(f.poison, 'utf8'), 'invalid private configuration sentinel');
  assert.equal((await fs.readdir(path.join(f.installation, '.local'))).includes('sources.json'), false);
});

test('page reload and separate page sessions retain independent real CRUD, rename, color and undo behavior', async t => {
  const f = await fixture(t), a = await f.session(), b = await f.session();
  const before = await f.read('/api/manual-records', a.token), id = before.projects[0].id;
  const renameResponse = await f.post('/api/manual-records', { action: 'rename-project', revision: before.revision, project_id: id, name: 'Renamed in this page' }, a.token);
  assert.equal(renameResponse.status, 200); const rename = await renameResponse.json();
  assert.equal((await f.read('/api/manual-records', a.token)).projects[0].name, 'Renamed in this page');
  assert.equal((await f.read('/api/manual-records', b.token)).projects[0].name, 'Sample project');
  const palette = await f.read('/api/project-colors', a.token);
  const changedColor = await f.post('/api/project-colors', { action: 'set-manual', project_id: id, color: '#934266', revision: palette.revision }, a.token);
  assert.equal(changedColor.status, 200);
  assert.equal((await f.read('/api/project-colors', a.token)).projects[0].color, '#934266');
  const appearance = await f.read('/api/project-appearance', a.token);
  const changedIcon = await f.post('/api/project-appearance', { action: 'apply', revision: appearance.revision, icon_revision: appearance.icon_revision, changes: [], seed: 0, icon_changes: [{ project_id: id, icon: 'atom' }] }, a.token);
  assert.equal(changedIcon.status, 200);
  assert.equal((await f.read('/api/project-icons', a.token)).projects[0].icon, 'atom');
  assert.equal((await f.read('/api/project-icons', b.token)).projects[0].icon, 'folder');
  const draft = await f.read('/api/bubble-edit?project=' + id + '&date=' + date, a.token);
  const edit = await f.post('/api/bubble-edit', { project_id: id, date, revision: draft.revision, summary: 'Edited in this page', work: ['A manual edit'], results: [], blockers: [], next_steps: [] }, a.token);
  assert.equal(edit.status, 200); const edited = await edit.json();
  assert.equal((await f.read('/api/days/' + date, a.token)).projects[0].brief, 'Edited in this page');
  assert.equal((await f.read('/api/days/' + date, b.token)).projects[0].brief, 'Sample project');
  assert.equal((await f.post('/api/undo', { token: edited.undo_token }, b.token)).status, 410, 'undo capabilities cannot cross page data roots');
  assert.equal((await f.post('/api/undo', { token: edited.undo_token }, a.token)).status, 200);
  assert.equal((await f.read('/api/days/' + date, a.token)).projects[0].brief, 'Sample project');
  assert.equal((await f.post('/api/undo', { token: rename.undo_token }, a.token)).status, 200);
  const catalog = await f.read('/api/manual-records', a.token);
  const created = await f.post('/api/manual-records', { action: 'create-diary', revision: catalog.revision, date, project_name: 'New manual project', summary: 'A new diary', items: [{ text: 'A manual detail', source_members: [] }] }, a.token);
  assert.equal(created.status, 200); const createdValue = await created.json();
  assert.ok((await f.read('/api/manual-records', a.token)).projects.some(row => row.id === createdValue.project_id));
  const diary = await f.read(`/api/bubble-edit?project=${createdValue.project_id}&date=${date}`, a.token);
  assert.equal(diary.items[0].text, 'A manual detail'); assert.equal(diary.items[0].user_modified, true); assert.deepEqual(diary.items[0].source_members, []);
  const current = await f.read('/api/manual-records', a.token);
  const deleted = await f.post('/api/manual-records', { action: 'delete-project', revision: current.revision, project_id: createdValue.project_id }, a.token);
  assert.equal(deleted.status, 200); const deletedValue = await deleted.json();
  assert.equal((await f.get('/api/projects/' + createdValue.project_id + '/history', a.token)).status, 404);
  assert.equal((await f.post('/api/undo', { token: deletedValue.undo_token }, a.token)).status, 200);
  const reloaded = await f.session();
  assert.equal((await f.read('/api/manual-records', reloaded.token)).projects.length, 1);
  assert.equal((await f.read('/api/manual-records', reloaded.token)).projects[0].name, 'Sample project');
  assert.notEqual((await f.read('/api/project-colors', reloaded.token)).projects[0].color, '#934266');
  assert.equal((await f.read('/api/project-icons', reloaded.token)).projects[0].icon, 'folder');
});

test('demo blocks workflow endpoints and rejects missing, fabricated, cross-origin or malformed page sessions', async t => {
  const f = await fixture(t), session = await f.session();
  for (const route of ['/api/update', '/api/push', '/api/refresh', '/api/sync', '/api/frontend-actions', '/api/frontend-actions/consume']) {
    const response = await f.post(route, {}, session.token);
    assert.equal(response.status, 403); assert.equal((await response.json()).error, 'DEMO_FROZEN');
  }
  for (const token of [undefined, 'a'.repeat(64), '../private', session.token.toUpperCase()]) assert.equal((await f.get('/api/manual-records', token)).status, 410);
  assert.equal((await f.post('/api/demo/session', { locale: 'en' }, null, 'https://attacker.example')).status, 403);
  for (const input of [{}, { locale: 'auto' }, { locale: 'en', dataRoot: '../private' }, null, []]) assert.equal((await f.post('/api/demo/session', input)).status, 400);
  const invalid = await fetch(f.service.url + '/api/demo/session', { method: 'POST', headers: { Origin: f.service.url, 'Content-Type': 'application/json' }, body: '{' });
  assert.equal(invalid.status, 400);
  for (const route of ['/.local/config.json', '/app/demo/seed.mjs', '/api/projects/%2e%2e%2fprivate/history']) assert.ok([404, 400].includes((await f.get(route, session.token)).status));
  assert.equal(await fs.readFile(f.poison, 'utf8'), 'invalid private configuration sentinel');
});

test('repeat opening reuses only the independent demo service and does not purge its page edits', async t => {
  const f = await fixture(t), a = await f.session();
  const before = await f.read('/api/manual-records', a.token);
  await f.post('/api/manual-records', { action: 'rename-project', revision: before.revision, project_id: before.projects[0].id, name: 'Still here' }, a.token);
  const reused = await startDemoServer(f.options);
  assert.equal(reused.reused, true); assert.equal(reused.url, f.service.url);
  await reused.close();
  assert.equal((await f.read('/api/manual-records', a.token)).projects[0].name, 'Still here');
  const normalRuntime = path.join(f.root, 'normal-runtime');
  const normal = await startServer({ workspaceRoot, scriptsRoot, runtimeRoot: normalRuntime, dataRoot: path.join(f.root, 'real-data'), sourceId: 'codex-normal', host: '127.0.0.1', port: 0 }, { openBrowser: false, api: { getStatus: async () => ({ state: 'idle' }) } });
  t.after(() => normal.close());
  assert.notEqual(normal.url, f.service.url);
  assert.equal((await (await fetch(normal.url + '/api/health')).json()).sourceId, 'codex-normal');
  assert.doesNotMatch(await (await fetch(normal.url)).text(), /name="aidiary-mode" content="demo"/);
  await normal.close();
});

test('expired sessions are removed with undo state while in-flight handlers keep their sandbox until release', async t => {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'demo-sessions-'));
  const config = createDemoConfig({ scriptsRoot, workspaceRoot, runtimeRoot: root });
  let clock = 100;
  let active;
  const manager = createDemoSessions(config, { now: () => clock, sessionTtlMs: 10, maxSessions: 1, cleanupIntervalMs: 60_000, materialize: sample });
  await manager.start();
  t.after(async () => { active?.release(); await manager.close(); await fs.rm(root, { recursive: true, force: true }); });
  const first = await manager.create(); active = manager.acquire(first.token);
  assert.ok(active); const dataRoot = active.config.dataRoot;
  const catalog = await readManualRecords(active.config);
  const edited = await saveManualRecord(active.config, { action: 'rename-project', revision: catalog.revision, project_id: catalog.projects[0].id, name: 'Temporary rename' });
  await assert.rejects(manager.create(), { code: 'DEMO_SESSION_LIMIT' });
  clock = 111; await manager.cleanup();
  assert.ok(await fs.stat(dataRoot)); assert.equal(manager.acquire(first.token), null);
  active.release(); active.release(); await manager.cleanup();
  await assert.rejects(fs.stat(dataRoot), { code: 'ENOENT' });
  await assert.rejects(undoUserAction(active.config, { token: edited.undo_token }), { code: 'UNDO_EXPIRED' });
  await assert.rejects(fs.stat(dataRoot), { code: 'ENOENT' });
  const next = await manager.create(); assert.notEqual(next.token, first.token);
  assert.equal(manager.acquire('../sessions'), null);
});

test('demo limits survive concurrent page creation and failed materialization leaves no readable session', async t => {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'demo-session-concurrency-'));
  const config = createDemoConfig({ scriptsRoot, workspaceRoot, runtimeRoot: root });
  let release; const gate = new Promise(resolve => { release = resolve; });
  const manager = createDemoSessions(config, { maxSessions: 1, materialize: async () => { await gate; throw new Error('bad seed'); } });
  await manager.start();
  t.after(async () => { release(); await manager.close(); await fs.rm(root, { recursive: true, force: true }); });
  const pending = manager.create();
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(manager.create(), { code: 'DEMO_SESSION_LIMIT' });
  release(); await assert.rejects(pending, /bad seed/);
  assert.deepEqual(await fs.readdir(path.join(root, 'sessions')), []);
  assert.throws(() => createDemoConfig({ runtimeRoot: path.join(workspaceRoot, 'AIdiaryData') }), { code: 'DEMO_RUNTIME_INVALID' });
});

test('retired page sessions release their sandbox and capacity across more than 32 reload cycles', async t => {
  const f = await fixture(t, { maxSessions: 2 });
  const sessionsRoot = path.join(createDemoConfig(f.options).runtimeRoot, 'sessions');
  for (let index = 0; index < 35; index++) {
    const session = await f.session();
    assert.equal((await f.get('/api/preferences', session.token)).status, 200);
    const closed = await f.post('/api/demo/session/close', {}, session.token);
    assert.equal(closed.status, 200); assert.deepEqual(await closed.json(), { closed: true });
    assert.equal((await f.get('/api/preferences', session.token)).status, 410);
    assert.deepEqual(await fs.readdir(sessionsRoot), []);
  }
  const session = await f.session();
  assert.equal((await f.post('/api/demo/session/close', {}, session.token, 'https://attacker.example')).status, 403);
  assert.equal((await f.post('/api/demo/session/close', { token: session.token }, session.token)).status, 400);
  assert.equal((await f.post('/api/demo/session/close', {})).status, 410);
  assert.equal((await f.get('/api/preferences', session.token)).status, 200, 'invalid close requests do not retire another page');
});

test('retiring a page denies new requests but preserves in-flight work until final release', async t => {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'demo-retirement-'));
  const config = createDemoConfig({ runtimeRoot: root });
  const manager = createDemoSessions(config, { maxSessions: 1, materialize: sample });
  let active; const held = [];
  await manager.start();
  t.after(async () => { active?.release(); for (const session of held) session.release(); await manager.close(); await fs.rm(root, { recursive: true, force: true }); });
  const session = await manager.create(); active = manager.acquire(session.token);
  assert.equal(await manager.retire(session.token), true);
  assert.equal(manager.acquire(session.token), null);
  assert.ok(await fs.stat(active.config.dataRoot));
  const next = await manager.create();
  assert.notEqual(next.token, session.token, 'a retiring page immediately frees its active-page capacity');
  active.release(); await manager.cleanup();
  await assert.rejects(fs.stat(active.config.dataRoot), { code: 'ENOENT' });
  assert.equal(await manager.retire(next.token), true);
  for (let index = 0; index < 4; index++) {
    const value = await manager.create(); held.push(manager.acquire(value.token));
    assert.equal(await manager.retire(value.token), true);
  }
  await assert.rejects(manager.create(), { code: 'DEMO_SESSION_LIMIT' }, 'the retired in-flight backlog remains bounded');
  for (const session of held) session.release();
  await manager.cleanup(); assert.ok((await manager.create()).token);
});

test('workflow entrypoints reject demo work before invoking collectors, models or synchronization', async () => {
  const config = createDemoConfig();
  let called = 0;
  const unexpected = async () => { called++; throw new Error('workflow must not run'); };
  const dependencies = { getAgent: unexpected, acquireCollectorLock: unexpected, acquireActionLock: unexpected, runSync: unexpected, runUpdate: unexpected, prepareSourcePacket: unexpected };
  for (const request of [requestUpdate, requestPush, requestRefresh]) assert.deepEqual(request(config, dependencies), { accepted: false, reason: 'demo_frozen', error: 'DEMO_FROZEN' });
  for (const run of [runUpdate, runPush, runRefresh]) await assert.rejects(run(config, dependencies), { code: 'DEMO_FROZEN' });
  assert.equal(called, 0);
});

test('frozen full demo exercises both languages and real optional-feature reads, writes, undo and fresh resets', async t => {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'demo-full-seed-'));
  const service = await startDemoServer({ runtimeRoot: root });
  t.after(async () => { await service.close(); await fs.rm(root, { recursive: true, force: true }); });
  const seeds = ['app/demo/seed.mjs', 'app/demo/corpus.mjs', 'app/demo/aidiary.mjs', 'app/demo/activity.mjs', 'features/heartbeat/demo/seed.mjs', 'features/todo/demo/seed.mjs', 'features/milestones/demo/seed.mjs'];
  const fingerprints = async () => Promise.all(seeds.map(async file => hash(await fs.readFile(path.join(scriptsRoot, file)))));
  const before = await fingerprints();
  const call = async (route, token, body) => {
    const response = await fetch(service.url + route, { method: body ? 'POST' : 'GET', headers: { Origin: service.url, 'Content-Type': 'application/json', ...(token ? { 'x-aidiary-demo-session': token } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const value = await response.json(); assert.ok(response.ok, JSON.stringify(value)); return value;
  };
  let enToken, zhToken, enTodos, enMarks, enStatus;
  for (const locale of ['en', 'zh']) {
    const session = await call('/api/demo/session', null, { locale });
    const early = await call('/api/timeline?from=2026-08-27&to=2026-09-26', session.token);
    const late = await call('/api/timeline?from=2026-09-25&to=2026-10-25', session.token);
    assert.equal(late.project_catalog.length, 32); assert.equal(late.today, date); assert.equal(late.range.from, '2026-08-27');
    const appearance = await call('/api/project-appearance', session.token);
    assert.ok(appearance.projects.every(project => project.iconAssigned && !project.iconManual));
    assert.ok(new Set(appearance.projects.map(project => project.icon)).size >= 15, 'sample choices illustrate varied monochrome icon semantics');
    assert.equal(late.range.to, date); assert.ok(early.days.length > 5); assert.ok(late.days.length > 5);
    assert.ok([...early.segments, ...late.segments].some(segment => ['pause', 'resume'].includes(segment.start_kind) || ['pause', 'resume'].includes(segment.end_kind)));
    const extensionManifest = await call('/api/extensions', session.token);
    assert.deepEqual(new Set(extensionManifest.extensions.map(extension => extension.id)), new Set(['companion', 'heartbeat', 'milestones', 'todo']));
    assert.equal((await call('/api/preferences', session.token)).companionEnabled, false);
    assert.equal((await call('/api/companion/history', session.token)).enabled, false);
    const todos = await call('/api/todos?date=' + date, session.token), marks = await call('/api/milestones', session.token), heartbeat = await call('/api/heartbeat?date=' + date, session.token);
    assert.equal(todos.enabled, true); assert.equal(todos.viewOnly, false); assert.ok(todos.entries.some(entry => entry.completed)); assert.ok(todos.entries.some(entry => !entry.completed));
    assert.equal(marks.enabled, true); assert.ok(marks.marks.length > 0);
    assert.equal(heartbeat.enabled, true); assert.ok(heartbeat.rows.length > 0);
    if (locale === 'en') {
      enToken = session.token; enTodos = todos; enMarks = marks; enStatus = await call('/api/status', session.token);
      assert.equal(/[\u4e00-\u9fff]/.test(JSON.stringify(late.days)), false);
      assert.equal(/[\u4e00-\u9fff]/.test(JSON.stringify(todos.entries)), false);
    } else { zhToken = session.token; assert.equal(/[\u4e00-\u9fff]/.test(JSON.stringify(late.days)), true); }
  }
  const removed = await call('/api/todos', enToken, { date, revision: enTodos.revision, operations: [{ type: 'remove', id: enTodos.entries[0].id }] });
  assert.equal(removed.entries.length, enTodos.entries.length - 1);
  assert.equal((await call('/api/todos?date=' + date, zhToken)).entries.length, enTodos.entries.length);
  await call('/api/undo', enToken, { token: removed.undo_token });
  assert.equal((await call('/api/todos?date=' + date, enToken)).entries.length, enTodos.entries.length);
  const mark = enMarks.marks[0];
  const without = await call('/api/milestones', enToken, { date: mark.date, project_id: mark.project_id, revision: enMarks.revision, awarded: false });
  assert.equal(without.marks.length, enMarks.marks.length - 1);
  assert.equal((await call('/api/milestones', zhToken)).marks.length, enMarks.marks.length);
  const catalog = await call('/api/manual-records', enToken);
  await call('/api/manual-records', enToken, { action: 'rename-project', revision: catalog.revision, project_id: catalog.projects[0].id, name: 'Edited sample project' });
  assert.notEqual((await call('/api/status', enToken)).timeline_revision, enStatus.timeline_revision);
  const fresh = await call('/api/demo/session', null, { locale: 'en' });
  assert.equal((await call('/api/milestones', fresh.token)).marks.length, enMarks.marks.length);
  assert.equal((await call('/api/todos?date=' + date, fresh.token)).entries.length, enTodos.entries.length);
  assert.deepEqual(await fingerprints(), before, 'normal APIs never rewrite the frozen authored seed');
});
