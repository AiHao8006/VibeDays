import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fixture } from './helpers/server.mjs';
import { atomicJson } from '../core/common.mjs';
import { PROJECT_COLORS_FILE } from '../core/project-colors.mjs';
import { captureUserData, mergeUserDataCapture, applyRemoteUserData, isUserDataPath } from '../core/user-data-sync.mjs';

async function setup(t, options) {
  const f = await fixture(options); t.after(() => f.close());
  await atomicJson(path.join(f.config.dataRoot, 'sources', f.config.sourceId, 'source.json'), { timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: 'asia-shanghai-0400-v1' });
  f.get = route => fetch(f.service.url + route).then(async response => ({ status: response.status, value: await response.json() }));
  f.post = (route, body, headers = {}) => fetch(f.service.url + route, { method: 'POST', headers: { Origin: f.service.url, 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) }).then(async response => ({ status: response.status, value: await response.json() }));
  return f;
}

test('project color HTTP writes enforce origin, JSON and revision and persist the sidecar', async t => {
  const f = await setup(t), route = '/api/project-colors', before = await f.get(route);
  assert.equal(before.status, 200); assert.ok(before.value.projects.length);
  const source = path.join(f.config.dataRoot, 'sources', f.config.sourceId, 'days', '2026-10-11.json'), sourceBytes = await fs.readFile(source);
  const input = { action: 'set-manual', revision: before.value.revision, project_id: before.value.projects[0].id, color: '#123456' };
  for (const headers of [{ Origin: 'https://example.com' }, { Origin: '' }, { 'Sec-Fetch-Site': 'cross-site' }]) assert.equal((await f.post(route, input, headers)).status, 403);
  assert.deepEqual(await f.post(route, input, { 'Content-Type': 'text/plain' }), { status: 400, value: { error: 'INVALID_CONTENT_TYPE' } });
  assert.deepEqual(await f.post(route, '{'), { status: 400, value: { error: 'INVALID_JSON' } });
  const saved = await f.post(route, input); assert.equal(saved.status, 200); assert.match(saved.value.undo_token, /^[a-f0-9]{64}$/);
  const persisted = JSON.parse(await fs.readFile(path.join(f.config.dataRoot, PROJECT_COLORS_FILE), 'utf8'));
  assert.equal(persisted.assignments[0].color, '#123456');
  const reread = await f.get(route); assert.equal(reread.value.projects.find(project => project.id === input.project_id).color, '#123456');
  assert.deepEqual(await f.post(route, { action: 'reset', revision: before.value.revision }), { status: 409, value: { error: 'PROJECT_COLORS_CONFLICT' } });
  assert.deepEqual(await fs.readFile(source), sourceBytes);
});

test('read-only HTTP services expose colors but reject color writes and undo', async t => {
  const f = await setup(t, { viewer: true }), read = await f.get('/api/project-colors');
  assert.equal(read.status, 200); assert.equal(read.value.viewOnly, true);
  for (const [route, body] of [['/api/project-colors', { action: 'reset', revision: read.value.revision }], ['/api/undo', { token: 'a'.repeat(64) }]]) {
    const result = await f.post(route, body); assert.equal(result.status, 403); assert.equal(result.value.error, 'VIEW_ONLY');
  }
  await assert.rejects(fs.access(path.join(f.config.dataRoot, PROJECT_COLORS_FILE)), { code: 'ENOENT' });
});

test('undo HTTP boundary rejects forged requests and restores a deleted diary idempotently', async t => {
  const f = await setup(t), route = '/api/undo';
  assert.equal((await f.post(route, { token: 'a'.repeat(64) }, { Origin: 'https://example.com' })).status, 403);
  assert.equal((await f.post(route, {}, { 'Content-Type': 'text/plain' })).value.error, 'INVALID_CONTENT_TYPE');
  assert.equal((await f.post(route, '{')).value.error, 'INVALID_JSON');
  for (const body of [{}, { token: 'bad' }, { token: 'a'.repeat(64), inverse: {} }]) assert.deepEqual(await f.post(route, body), { status: 400, value: { error: 'UNDO_INVALID' } });
  assert.deepEqual(await f.post(route, { token: 'a'.repeat(64) }), { status: 410, value: { error: 'UNDO_EXPIRED' } });
  let state = (await f.get('/api/manual-records')).value;
  const created = await f.post('/api/manual-records', { action: 'create-diary', revision: state.revision, project_name: 'Synthetic HTTP undo', date: '2026-10-11', summary: 'Restore this synthetic text', work: [], results: [], blockers: [], next_steps: [] });
  assert.equal(created.status, 200); state = (await f.get('/api/manual-records')).value;
  const deleted = await f.post('/api/manual-records', { action: 'delete-diary', revision: state.revision, project_id: created.value.project_id, date: '2026-10-11' }); assert.equal(deleted.status, 200);
  const readDiary = () => f.get(`/api/bubble-edit?project=${encodeURIComponent(created.value.project_id)}&date=2026-10-11`);
  assert.equal((await readDiary()).status, 404);
  const undone = await f.post(route, { token: deleted.value.undo_token }); assert.equal(undone.status, 200);
  const restored = await readDiary(); assert.equal(restored.status, 200); assert.equal(restored.value.summary, 'Restore this synthetic text');
  const sidecar = path.join(f.config.dataRoot, 'manual-records.json'), bytes = await fs.readFile(sidecar);
  assert.deepEqual(await f.post(route, { token: deleted.value.undo_token }), undone); assert.deepEqual(await fs.readFile(sidecar), bytes);
});

test('project color user data capture merges independent assignments and applies a roundtrip', async t => {
  const f = await setup(t), initial = (await f.get('/api/project-colors')).value;
  await f.post('/api/project-colors', { action: 'set-manual', revision: initial.revision, project_id: initial.projects[0].id, color: '#123456' });
  const captured = await captureUserData(f.config), colorFile = captured.files.find(file => file.path === PROJECT_COLORS_FILE);
  assert.ok(colorFile); assert.equal(isUserDataPath(f.config, PROJECT_COLORS_FILE), true);
  assert.equal(captured.files.some(file => file.path.startsWith('sources/')), false);
  const remote = path.join(f.config.runtimeRoot, 'synthetic-remote'); await fs.mkdir(remote);
  const document = JSON.parse(colorFile.bytes.toString('utf8'));
  const other = structuredClone(document.assignments[0]); other.project_id = 'other-synthetic'; other.color = '#abcdef'; delete other.members;
  await atomicJson(path.join(remote, PROJECT_COLORS_FILE), { ...document, assignments: [other] });
  const merged = await mergeUserDataCapture(f.config, captured, remote), result = merged.files.find(file => file.path === PROJECT_COLORS_FILE);
  const colors = JSON.parse(result.bytes.toString('utf8')); assert.equal(colors.assignments.length, 2);
  for (const file of merged.files) { const target = path.join(remote, ...file.path.split('/')); await fs.mkdir(path.dirname(target), { recursive: true }); await fs.writeFile(target, file.bytes); }
  await applyRemoteUserData(f.config, remote);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(f.config.dataRoot, PROJECT_COLORS_FILE), 'utf8')), colors);
  assert.equal((await mergeUserDataCapture(f.config, await captureUserData(f.config), remote)).pending, false);
});

test('HTTP creation stores ordered user details, then editing and undo preserve their identities', async t => {
  const f = await setup(t), catalog = (await f.get('/api/manual-records')).value;
  const input = { action: 'create-diary', revision: catalog.revision, project_name: 'HTTP detail diary', date: '2026-10-12', summary: '总概括', items: [{ id: null, text: 'First detail', source_members: [] }, { text: '第二条\nPlain <script>text</script>', source_members: [] }] };
  for (const items of [[{ ...input.items[0], id: 'forged-id' }], [{ ...input.items[0], source_members: ['forged/project'] }], null]) {
    const rejected = await f.post('/api/manual-records', { ...input, items }); assert.equal(rejected.status, 400); assert.equal(rejected.value.error, 'MANUAL_RECORDS_INVALID');
  }
  const created = await f.post('/api/manual-records', input); assert.equal(created.status, 200);
  const route = `/api/bubble-edit?project=${created.value.project_id}&date=${input.date}`;
  const read = (await f.get(route)).value;
  assert.equal(read.summary, input.summary); assert.equal(read.summary_user_modified, true);
  assert.deepEqual(read.items.map(item => item.text), input.items.map(item => item.text));
  assert.ok(read.items.every(item => /^user-/.test(item.id) && item.user_modified && !item.source_members.length));
  assert.equal((await f.post('/api/manual-records', input)).status, 409);
  const items = read.items.map(({ id, text, source_members }) => ({ id, text, source_members })); items[0].text = 'Edited first';
  const edited = await f.post('/api/bubble-edit', { project_id: created.value.project_id, date: input.date, revision: read.revision, summary: read.summary, items }); assert.equal(edited.status, 200);
  assert.equal(edited.value.items[0].id, read.items[0].id); assert.equal(edited.value.items[0].text, 'Edited first');
  assert.equal((await f.post('/api/undo', { token: edited.value.undo_token })).status, 200);
  assert.deepEqual((await f.get(route)).value.items, read.items);
  assert.equal((await f.post('/api/undo', { token: created.value.undo_token })).status, 200);
  assert.equal((await f.get(route)).status, 404);
});
