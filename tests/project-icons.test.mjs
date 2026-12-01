import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fixture } from './helpers/server.mjs';
import { atomicJson } from '../core/common.mjs';
import { readProjectIcons, saveProjectIcons, readProjectIconsDocument, mergeProjectIconsDocuments, validateProjectIconsDocument, PROJECT_ICONS_FILE } from '../core/project-icons.mjs';
import { readProjectAppearance, saveProjectAppearance } from '../core/project-appearance.mjs';
import { assignMissingProjectIcons } from '../core/project-icon-assignment.mjs';
import { undoUserAction } from '../core/user-undo.mjs';
import { captureUserData, mergeUserDataCapture, applyRemoteUserData, isUserDataPath } from '../core/user-data-sync.mjs';
import { PROJECT_ICONS, effectiveProjectIconAssignments } from '../shared/project-icon-model.js';

async function setup(t, options) {
  const f = await fixture(options); t.after(() => f.close());
  await atomicJson(path.join(f.config.dataRoot, 'sources', f.config.sourceId, 'source.json'), { timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: 'asia-shanghai-0400-v1' });
  f.saveIcon = async icon => { const before = await readProjectIcons(f.config); return saveProjectIcons(f.config, { action: 'set-manual', revision: before.revision, project_id: before.projects[0].id, icon }); };
  f.post = (route, body, extra = {}) => fetch(f.service.url + route, { method: 'POST', headers: { Origin: f.service.url, 'Content-Type': 'application/json', ...extra }, body: JSON.stringify(body) });
  return f;
}

test('the monochrome catalog is unique, bilingual and provides a useful default without persisting', async t => {
  assert.ok(PROJECT_ICONS.length >= 50); assert.equal(new Set(PROJECT_ICONS.map(row => row.id)).size, PROJECT_ICONS.length);
  assert.ok(PROJECT_ICONS.every(row => row.label && row.labelZh && row.path && !/[<>#]/.test(row.path)));
  const f = await setup(t), state = await readProjectIcons(f.config);
  assert.equal(state.projects[0].icon, 'folder'); assert.equal(state.projects[0].assigned, false);
  assert.equal(await readProjectIconsDocument(f.config), null);
});

test('manual selections are revision checked, undoable and never modify source facts or colors', async t => {
  const f = await setup(t), before = await readProjectAppearance(f.config);
  const source = path.join(f.config.dataRoot, 'sources', f.config.sourceId, 'days', '2026-10-11.json'), sourceBytes = await fs.readFile(source);
  const saved = await f.saveIcon('atom');
  assert.equal(saved.projects[0].icon, 'atom'); assert.equal(saved.projects[0].manual, true);
  assert.equal((await readProjectAppearance(f.config)).projects[0].color, before.projects[0].color);
  await assert.rejects(saveProjectIcons(f.config, { action: 'apply', revision: before.icon_revision, changes: [] }), { code: 'PROJECT_ICONS_CONFLICT' });
  await undoUserAction(f.config, { token: saved.undo_token });
  assert.equal((await readProjectIcons(f.config)).projects[0].assigned, false);
  assert.deepEqual(await fs.readFile(source), sourceBytes);
});

test('Luna assigns absent icons once, may reuse an icon and never receives existing manual choices', async t => {
  const f = await setup(t), source = path.join(f.config.dataRoot, 'sources', f.config.sourceId, 'days', '2026-10-11.json');
  const day = JSON.parse(await fs.readFile(source));
  day.projects.push({ ...day.projects[0], project_id: 'second-project', project_name: 'Second code project' });
  await atomicJson(source, day);
  const before = await readProjectIcons(f.config), id = before.projects[0].id;
  let calls = 0;
  const invoke = async (_, prompt, options) => {
    calls++; assert.match(prompt, /catalog/);
    const schema = JSON.parse(await fs.readFile(options.schemaPath));
    return { result: { icons: Object.fromEntries(schema.properties.icons.required.map(id => [id, 'code'])) } };
  };
  assert.deepEqual(await assignMissingProjectIcons(f.config, { invoke }), { assigned: 2 });
  assert.equal(calls, 1); assert.equal((await readProjectIcons(f.config)).projects[0].icon, 'code');
  assert.ok((await readProjectIcons(f.config)).projects.every(project => project.icon === 'code'));
  assert.equal((await readProjectIcons(f.config)).projects[0].manual, false);
  assert.deepEqual(await assignMissingProjectIcons(f.config, { invoke }), { assigned: 0 }); assert.equal(calls, 1);
  await f.saveIcon('heart'); await assignMissingProjectIcons(f.config, { invoke }); assert.equal(calls, 1);
  assert.equal((await readProjectIcons(f.config)).projects.find(project => project.id === id).icon, 'heart');
});

test('a manual edit during icon inference wins and an invalid model response persists nothing', async t => {
  const f = await setup(t);
  await assert.rejects(assignMissingProjectIcons(f.config, { invoke: async () => ({ result: { icons: { wrong: 'evil' } } }) }), { code: 'PROJECT_ICONS_MODEL_INVALID' });
  assert.equal(await readProjectIconsDocument(f.config), null);
  const result = await assignMissingProjectIcons(f.config, { invoke: async (_, prompt, options) => {
    const ids = JSON.parse(await fs.readFile(options.schemaPath)).properties.icons.required;
    await f.saveIcon('leaf');
    return { result: { icons: Object.fromEntries(ids.map(id => [id, 'code'])) } };
  } });
  assert.equal(result.assigned, 0); assert.equal((await readProjectIcons(f.config)).projects[0].icon, 'leaf');
});

test('a joint appearance save uses both revisions and one undo restores color and icon together', async t => {
  const f = await setup(t), before = await readProjectAppearance(f.config), project_id = before.projects[0].id;
  const saved = await saveProjectAppearance(f.config, { action: 'apply', revision: before.revision, icon_revision: before.icon_revision, seed: 0, changes: [{ project_id, color: '#123456' }], icon_changes: [{ project_id, icon: 'brain' }] });
  assert.equal(saved.projects[0].color, '#123456'); assert.equal(saved.projects[0].icon, 'brain'); assert.ok(saved.undo_token);
  await assert.rejects(saveProjectAppearance(f.config, { action: 'apply', revision: before.revision, icon_revision: before.icon_revision, seed: 0, changes: [], icon_changes: [] }), { code: 'PROJECT_APPEARANCE_CONFLICT' });
  const restored = await undoUserAction(f.config, { token: saved.undo_token });
  assert.equal(restored.projects[0].color, before.projects[0].color); assert.equal(restored.projects[0].icon, 'folder'); assert.equal(restored.projects[0].iconManual, false);
});

test('returning an appearance to automatic releases both pins while retaining the icon and protecting the release on sync', async t => {
  const f = await setup(t), initial = await readProjectAppearance(f.config), project_id = initial.projects[0].id;
  const fixed = await saveProjectAppearance(f.config, { action:'apply', revision:initial.revision, icon_revision:initial.icon_revision, seed:0, changes:[{project_id,color:'#123456'}], icon_changes:[{project_id,icon:'brain'}] });
  const fixedDocument = await readProjectIconsDocument(f.config);
  const automatic = await saveProjectAppearance(f.config, { action:'apply', revision:fixed.revision, icon_revision:fixed.icon_revision, seed:0, changes:[{project_id,color:null}], icon_changes:[{project_id,icon:null}] });
  const project = automatic.projects.find(project=>project.id===project_id);
  assert.equal(project.manual,false); assert.equal(project.iconManual,false); assert.equal(project.icon,'brain');
  const releasedDocument = await readProjectIconsDocument(f.config);
  const merged = mergeProjectIconsDocuments(releasedDocument,fixedDocument);
  assert.equal(merged.assignments.find(row=>row.project_id===project_id).manual,false);
  await assert.rejects(saveProjectAppearance(f.config, { action:'apply', revision:fixed.revision, icon_revision:fixed.icon_revision, seed:0, changes:[], icon_changes:[{project_id,icon:'code'}] }), {code:'PROJECT_APPEARANCE_CONFLICT'});
  await undoUserAction(f.config,{token:automatic.undo_token});
  const restored = (await readProjectAppearance(f.config)).projects.find(project=>project.id===project_id);
  assert.equal(restored.color,'#123456'); assert.equal(restored.manual,true); assert.equal(restored.icon,'brain'); assert.equal(restored.iconManual,true);
});

test('a rejected color batch rolls back an icon change, and invalid icon batches do not write colors', async t => {
  const f = await setup(t), before = await readProjectAppearance(f.config), project_id = before.projects[0].id;
  for (const [color, icon, code] of [['invalid', 'code', 'PROJECT_COLORS_INVALID'], ['#123456', 'invalid', 'PROJECT_ICONS_INVALID']]) {
    await assert.rejects(saveProjectAppearance(f.config, { action: 'apply', revision: before.revision, icon_revision: before.icon_revision, seed: 0, changes: [{ project_id, color }], icon_changes: [{ project_id, icon }] }), { code });
    const after = await readProjectAppearance(f.config); assert.equal(after.revision, before.revision); assert.equal(after.icon_revision, before.icon_revision);
  }
});

test('joint undo preserves an unrelated later icon edit and rejects a changed target', async t => {
  const f = await setup(t), source = path.join(f.config.dataRoot, 'sources', f.config.sourceId, 'days', '2026-10-11.json');
  const day = JSON.parse(await fs.readFile(source)); day.projects.push({ ...day.projects[0], project_id: 'second-project', project_name: 'Second' }); await atomicJson(source, day);
  let before = await readProjectAppearance(f.config); const [first, second] = before.projects;
  const save = (state, id, icon) => saveProjectAppearance(f.config, { action: 'apply', revision: state.revision, icon_revision: state.icon_revision, seed: 0, changes: [{ project_id: id, color: '#123456' }], icon_changes: [{ project_id: id, icon }] });
  const batch = await save(before, first.id, 'brain');
  const iconState = await readProjectIcons(f.config);
  await saveProjectIcons(f.config, { action: 'set-manual', revision: iconState.revision, project_id: second.id, icon: 'leaf' });
  await undoUserAction(f.config, { token: batch.undo_token });
  before = await readProjectAppearance(f.config);
  assert.equal(before.projects.find(project => project.id === first.id).icon, 'folder');
  assert.equal(before.projects.find(project => project.id === second.id).icon, 'leaf');
  const another = await save(before, first.id, 'brain'), state = await readProjectIcons(f.config);
  await saveProjectIcons(f.config, { action: 'set-manual', revision: state.revision, project_id: first.id, icon: 'atom' });
  await assert.rejects(undoUserAction(f.config, { token: another.undo_token }), { code: 'UNDO_CONFLICT' });
  assert.equal((await readProjectAppearance(f.config)).projects.find(project => project.id === first.id).color, '#123456');
});

test('HTTP appearance and icon APIs enforce origin, revision, view-only and valid icon IDs', async t => {
  const f = await setup(t), route = '/api/project-icons', before = await fetch(f.service.url + route).then(response => response.json());
  const body = { action: 'set-manual', revision: before.revision, project_id: before.projects[0].id, icon: 'code' };
  assert.equal((await f.post(route, body, { Origin: 'https://example.com' })).status, 403);
  assert.equal((await f.post(route, { ...body, icon: '<svg>' })).status, 400);
  assert.equal((await f.post(route, body)).status, 200); assert.equal((await f.post(route, body)).status, 409);
  const view = await setup(t, { viewer: true }); assert.equal((await view.post(route, body)).status, 403);
  assert.equal((await fetch(f.service.url + '/shared/project-icon-model.js')).status, 200);
  assert.equal((await fetch(f.service.url + '/api/project-appearance')).status, 200);
  const status = await fetch(f.service.url + '/api/status').then(response => response.json()); assert.match(status.project_icons_revision, /^[a-f0-9]{64}$/);
});

test('icon synchronization preserves manual ownership, undo tombstones and independent assignments', async t => {
  const f = await setup(t), saved = await f.saveIcon('atom');
  const captured = await captureUserData(f.config), iconFile = captured.files.find(file => file.path === PROJECT_ICONS_FILE); assert.ok(iconFile); assert.equal(isUserDataPath(f.config, PROJECT_ICONS_FILE), true);
  const document = JSON.parse(iconFile.bytes), human = document.assignments[0];
  const remoteAutomatic = { ...human, icon: 'code', manual: false, origin: 'model', version: { ...human.version, updated_at: '2099-01-01T00:00:00.000Z' } };
  const merged = mergeProjectIconsDocuments(document, { schema_version: 1, assignments: [remoteAutomatic] });
  assert.equal(merged.assignments[0].icon, 'atom'); assert.deepEqual(merged, mergeProjectIconsDocuments({ schema_version: 1, assignments: [remoteAutomatic] }, document));
  await undoUserAction(f.config, { token: saved.undo_token });
  const undone = await readProjectIconsDocument(f.config); assert.equal(mergeProjectIconsDocuments(document, undone).assignments[0].icon, null);
  const remote = path.join(f.config.runtimeRoot, 'synthetic-remote'); await fs.mkdir(remote);
  await atomicJson(path.join(remote, PROJECT_ICONS_FILE), { schema_version: 1, assignments: [{ ...human, project_id: 'other', members: [], icon: 'code' }] });
  const roundtrip = await mergeUserDataCapture(f.config, await captureUserData(f.config), remote), icons = roundtrip.files.find(file => file.path === PROJECT_ICONS_FILE);
  assert.equal(JSON.parse(icons.bytes).assignments.length, 2);
  for (const file of roundtrip.files) { const target = path.join(remote, ...file.path.split('/')); await fs.mkdir(path.dirname(target), { recursive: true }); await fs.writeFile(target, file.bytes); }
  await applyRemoteUserData(f.config, remote); assert.equal((await readProjectIconsDocument(f.config)).assignments.length, 2);
});

test('icon identity follows verified membership but refuses to inherit across splits', () => {
  const stamp = { updated_at: '2026-10-25T00:00:00.000Z', change_id: 'test', updated_by: 'test' };
  const document = { schema_version: 1, assignments: [{ project_id: 'old', icon: 'atom', manual: true, members: ['source/a', 'source/b'], version: stamp }] };
  assert.equal(effectiveProjectIconAssignments(document, [{ id: 'new', members: ['source/a', 'source/b'] }]).get('new').icon, 'atom');
  const automatic = { project_id: 'new', icon: 'code', manual: false, origin: 'model', version: { ...stamp, updated_at: '2099-01-01T00:00:00.000Z' } };
  assert.equal(effectiveProjectIconAssignments({ ...document, assignments: [...document.assignments, automatic] }, [{ id: 'new', members: ['source/a', 'source/b'] }]).get('new').icon, 'atom', 'an inherited human pin wins against a newer current-ID suggestion');
  assert.equal(effectiveProjectIconAssignments(document, [{ id: 'left', members: ['source/a'] }, { id: 'right', members: ['source/b'] }]).size, 0);
  assert.throws(() => validateProjectIconsDocument({ ...document, assignments: [{ ...document.assignments[0], icon: 'unknown' }] }), { code: 'PROJECT_ICONS_INVALID' });
});
