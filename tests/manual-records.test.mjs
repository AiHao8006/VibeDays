import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, hash, inside, readJson, scriptsRoot, workspaceRoot } from '../core/common.mjs';
import { annotateManualMaintenance, effectiveManualRecords, MANUAL_RECORDS_FILE, mergeManualRecordsDocuments, readManualRecords, readManualRecordsDocument, saveManualRecord, validateManualRecordsDocument } from '../core/manual-records.mjs';
import { annotateBubbleMaintenance, BUBBLE_EDITS_FILE, mergeBubbleEditsDocuments, readBubbleEdit, saveBubbleEdit } from '../core/bubble-edits.mjs';
import { readProjectCatalog, readProjectHistory, readTimeline, readTimelineDay, readTimelineDays } from '../core/timeline.mjs';
import { timelineRevision } from '../core/timeline-revision.mjs';
import { loadHistory } from '../core/history.mjs';
import { withUserDataLock } from '../core/preferences.mjs';
import { fixture as serverFixture } from './helpers/server.mjs';
import { fixture as syncFixture, userOptions } from './helpers/sync.mjs';
import { readRemoteSnapshot, runSync } from '../core/sync.mjs';
import { undoUserAction } from '../core/user-undo.mjs';
import { readProjectColors, saveProjectColors } from '../core/project-colors.mjs';

const date = '2026-10-11', projectId = 'project-one';
const doc = () => ({ schema_version: 1, projects: [], diaries: [], deleted_projects: [], deleted_diaries: [] });
const stamp = (number = 1) => ({ updated_at: `2026-10-22T01:00:00.${String(number).padStart(3, '0')}Z`, change_id: 'change-' + number, updated_by: 'codex-test' });
const manualId = 'manual-11111111-1111-4111-8111-111111111111';
async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const runtimeRoot = await fs.mkdtemp(path.join(parent, 'manual-records-'));
  t.after(async () => { assert.ok(inside(parent, runtimeRoot)); await fs.rm(runtimeRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const config = { workspaceRoot, scriptsRoot, runtimeRoot, dataRoot: path.join(runtimeRoot, 'data'), sourceId: 'codex-test', timezone: 'Asia/Shanghai', dayBoundaryHour: 4 };
  const root = path.join(config.dataRoot, 'sources', config.sourceId), file = path.join(root, 'days', date + '.json');
  const row = { project_id: projectId, project_name: 'Published project', brief: 'Original summary', work: ['Original work'], results: [], blockers: [], next_steps: [], source_refs: ['synthetic-session'] };
  const day = { date, input_hash: 'synthetic-input', provisional: false, coverage: { status: 'complete' }, projects: [row] };
  await atomicJson(path.join(root, 'source.json'), { timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: 'asia-shanghai-0400-v1' });
  await atomicJson(file, day);
  const save = async (action, fields = {}) => {
    const saved = await saveManualRecord(config, { action, revision: (await readManualRecords(config)).revision, ...fields });
    assert.equal(saved.revision, (await readManualRecords(config)).revision, 'save acknowledgement matches the next catalog without another post-write archive scan');
    return saved;
  };
  return { config, root, file, day, save };
}

test('manual project choices carry the current diary colors without making an unrelated color change a record conflict', async t => {
  const f = await fixture(t), before = await readManualRecords(f.config), palette = await readProjectColors(f.config);
  assert.equal(before.projects[0].color, palette.projects[0].color);
  await saveProjectColors(f.config, { action: 'set-manual', project_id: before.projects[0].id, color: '#9c4266', revision: palette.revision });
  const after = await readManualRecords(f.config);
  assert.equal(after.projects[0].color, '#9c4266'); assert.equal(after.revision, before.revision);
});

test('new project and its first diary are created atomically and all readers share manual edits', async t => {
  const f = await fixture(t), bytes = await fs.readFile(f.file), before = await timelineRevision(f.config);
  const created = await f.save('create-diary', { project_name: '  手动项目  ', date, summary: '<script>Manual text</script>' }), id = created.project_id;
  assert.match(id, /^manual-/); assert.equal(created.project.name, '手动项目');
  const historyAtCreation = await readProjectHistory(f.config, id);
  assert.equal(historyAtCreation.days.length, 1); assert.equal(historyAtCreation.segments.length, 1);
  assert.ok((await readTimeline(f.config)).project_catalog.some(row => row.id === id));
  assert.ok((await readProjectCatalog(f.config)).projects.some(row => row.id === id));
  const manual = (await readTimelineDay(f.config, date)).projects.find(row => row.project_id === id);
  assert.equal(manual.brief, '<script>Manual text</script>'); assert.equal(manual.manual, true);
  assert.deepEqual(manual.sourceEntries, []); assert.deepEqual(manual.source_refs, []);
  const draft = await readBubbleEdit(f.config, id, date);
  await saveBubbleEdit(f.config, { project_id: id, date, revision: draft.revision, summary: 'Edited diary', work: ['One'], results: [], blockers: [], next_steps: [] });
  for (const days of [(await readTimeline(f.config, { from: date, to: date })).days, (await readTimelineDays(f.config)).days, (await readProjectHistory(f.config, id)).days, [await readTimelineDay(f.config, date)]]) {
    const row = days[0].projects.find(row => row.project_id === id);
    assert.equal(row.brief, 'Edited diary'); assert.deepEqual(row.work, ['One']);
  }
  const history = await loadHistory({ dataRoot: f.config.dataRoot, now: new Date('2026-10-25T08:00:00Z') });
  assert.ok(history.projects.has(id));
  assert.deepEqual(await fs.readFile(f.file), bytes);
  const after = await timelineRevision(f.config);
  assert.notEqual(after.data_revision, before.data_revision); assert.notEqual(after.source_epoch, before.source_epoch);
});

test('new detail diaries persist stable user items through every reader, editing and undo', async t => {
  const f = await fixture(t), bytes = await fs.readFile(f.file), texts = ['  第一条\nExact spacing  ', '<script>Plain text</script>', 'Repeated detail', 'Repeated detail'];
  const created = await f.save('create-diary', { project_name: 'Summary and items', date, summary: 'A human overview', items: texts.map(text => ({ id: null, text, source_members: [] })) });
  const id = created.project_id, stored = (await readManualRecordsDocument(f.config)).diaries[0];
  assert.equal(stored.summary_user_modified, true); assert.equal(stored.items.length, 4);
  assert.equal(new Set(stored.items.map(item => item.id)).size, 4, 'identical text still has independent identities');
  assert.ok(stored.items.every(item => /^user-/.test(item.id) && item.user_modified && !item.source_members.length));
  const check = row => { assert.equal(row.brief, 'A human overview'); assert.deepEqual(row.items, stored.items); assert.deepEqual(row.work, texts); assert.equal(row.summary_user_modified, true); };
  for (const days of [(await readTimeline(f.config, { from: date, to: date })).days, (await readTimelineDays(f.config)).days, (await readProjectHistory(f.config, id)).days, [await readTimelineDay(f.config, date)]]) check(days[0].projects.find(row => row.project_id === id));
  const history = await loadHistory({ dataRoot: f.config.dataRoot, now: new Date('2026-10-25T08:00:00Z') }); assert.ok(history.projects.has(id));
  const draft = await readBubbleEdit(f.config, id, date); assert.equal(draft.summary, 'A human overview'); assert.deepEqual(draft.items, stored.items);
  const items = draft.items.map(({ id, text, source_members }) => ({ id, text, source_members })); items[0].text = 'Edited first'; items.splice(1, 1); items.push({ text: 'A new detail', source_members: [] });
  const edited = await saveBubbleEdit(f.config, { project_id: id, date, revision: draft.revision, summary: draft.summary, items });
  assert.equal(edited.items[0].id, stored.items[0].id); assert.equal(edited.items[0].text, 'Edited first'); assert.equal(edited.items.length, 4);
  assert.notEqual(edited.items[3].id, stored.items[3].id);
  await undoUserAction(f.config, { token: edited.undo_token }); check((await readTimelineDay(f.config, date)).projects.find(row => row.project_id === id));
  const deleted = await f.save('delete-diary', { project_id: id, date });
  await undoUserAction(f.config, { token: deleted.undo_token }); check((await readTimelineDay(f.config, date)).projects.find(row => row.project_id === id));
  await undoUserAction(f.config, { token: created.undo_token }); assert.equal((await readProjectCatalog(f.config)).projects.some(row => row.id === id), false);
  assert.deepEqual(await fs.readFile(f.file), bytes);
});

test('existing project creation and recreation accept optional detail lists without legacy rewrites', async t => {
  const f = await fixture(t), nextDate = '2026-10-12';
  await f.save('create-diary', { project_id: projectId, date: nextDate, summary: 'Summary only', items: [] });
  let row = await readBubbleEdit(f.config, projectId, nextDate); assert.deepEqual(row.items, []); assert.equal(row.summary_user_modified, true);
  await f.save('delete-diary', { project_id: projectId, date });
  await f.save('create-diary', { project_id: projectId, date, summary: 'Recreated', items: [{ text: 'New user detail', source_members: [] }] });
  row = await readBubbleEdit(f.config, projectId, date);
  assert.deepEqual(row.items.map(item => item.text), ['New user detail']); assert.ok(row.items.every(item => item.user_modified && !item.source_members.length));
  const legacy = await f.save('create-diary', { project_name: 'Legacy creation', date, summary: 'Legacy', work: ['Old detail'] });
  const stored = (await readManualRecordsDocument(f.config)).diaries.find(row => row.project_id === legacy.project_id);
  assert.equal('items' in stored, false); assert.equal((await readBubbleEdit(f.config, legacy.project_id, date)).items[0].text, 'Old detail');
});

test('new detail validation rejects malformed or forged content before creating a project', async t => {
  const f = await fixture(t), item = { text: 'Detail', source_members: [] }, before = await readManualRecords(f.config);
  const badItems = [null, {}, [null], ['text'], [{ text: 'Missing sources' }], [{ ...item, id: 'user-forged' }], [{ ...item, source_members: ['forged/project'] }], [{ ...item, user_modified: false }], [{ ...item, text: 'bad\u0000' }], [{ ...item, text: 'x'.repeat(12001) }], Array(401).fill(item), Array(12).fill({ ...item, text: '汉'.repeat(4000) })];
  for (const items of badItems) await assert.rejects(f.save('create-diary', { project_name: 'No orphan', date, summary: 'Summary', items }), { code: 'MANUAL_RECORDS_INVALID' });
  for (const patch of [{ work: [] }, { summary: '' }, { summary_user_modified: false }]) await assert.rejects(f.save('create-diary', { project_name: 'No orphan', date, summary: 'Summary', items: [item], ...patch }), { code: 'MANUAL_RECORDS_INVALID' });
  assert.equal((await readManualRecords(f.config)).revision, before.revision); assert.equal(await readManualRecordsDocument(f.config), null);
  const saved = await f.save('create-diary', { project_name: 'Valid long detail', date, summary: 'Summary', items: [{ ...item, text: 'x'.repeat(12000) }] });
  assert.equal((await readBubbleEdit(f.config, saved.project_id, date)).items[0].text.length, 12000);
  const document = await readManualRecordsDocument(f.config);
  for (const patch of [{ summary_user_modified: undefined }, { items: [{ ...document.diaries[0].items[0], extra: true }] }, { items: [document.diaries[0].items[0], document.diaries[0].items[0]] }]) {
    const invalid = structuredClone(document); Object.assign(invalid.diaries[0], patch);
    assert.throws(() => validateManualRecordsDocument(invalid), { code: 'MANUAL_RECORDS_INVALID' });
  }
});

test('source diary deletion, recreation and whole-project deletion preserve original bytes through later source refresh', async t => {
  const f = await fixture(t), bytes = await fs.readFile(f.file);
  const draft = await readBubbleEdit(f.config, projectId, date);
  await saveBubbleEdit(f.config, { project_id: projectId, date, revision: draft.revision, summary: 'Old edit', work: [], results: [], blockers: [], next_steps: [] });
  await f.save('delete-diary', { project_id: projectId, date });
  assert.deepEqual((await readTimelineDay(f.config, date)).projects, []);
  assert.deepEqual((await readProjectHistory(f.config, projectId)).days, []);
  await f.save('create-diary', { project_id: projectId, date, summary: 'Recreated diary' });
  assert.equal((await readTimelineDay(f.config, date)).projects[0].brief, 'Recreated diary', 'older text correction must not overwrite a recreated diary');
  await f.save('delete-project', { project_id: projectId });
  assert.equal(await readProjectHistory(f.config, projectId), null);
  assert.deepEqual((await readProjectCatalog(f.config)).projects, []);
  assert.deepEqual((await readTimelineDay(f.config, date)).projects, []);
  assert.deepEqual(await fs.readFile(f.file), bytes);
  await atomicJson(f.file, { ...f.day, projects: [{ ...f.day.projects[0], brief: 'A newer model summary' }] });
  assert.deepEqual((await readTimelineDay(f.config, date)).projects, []);
  assert.deepEqual((await readTimeline(f.config)).project_catalog, []);
});

test('manual-only days join date ranges, history segments and existing source projects without fake source statistics', async t => {
  const f = await fixture(t), manualDate = '2026-11-20';
  await f.save('create-diary', { project_id: projectId, date: manualDate, summary: 'Outside published dates' });
  const day = await readTimelineDay(f.config, manualDate), history = await readProjectHistory(f.config, projectId);
  assert.equal(day.date, manualDate); assert.equal(day.day_boundary_hour, 4);
  assert.equal(day.projects[0].brief, 'Outside published dates'); assert.deepEqual(day.projects[0].source_refs, []);
  assert.equal(history.days.length, 2); assert.equal(history.segments.length, 2);
  const view = await readTimeline(f.config, { from: manualDate, to: manualDate, now: new Date(manualDate + 'T08:00:00Z') });
  assert.equal(view.days.length, 1); assert.equal(view.range.to, manualDate); assert.ok(view.days[0].projects[0].segment_id);
});

test('recreating a diary supersedes a saved edit from a device with a clock ahead', async t => {
  const f = await fixture(t);
  await atomicJson(path.join(f.config.dataRoot, BUBBLE_EDITS_FILE), { schema_version: 1, edits: [{ project_id: projectId, date, summary: 'Old edit from a clock ahead', work: [], results: [], blockers: [], next_steps: [], version: { ...stamp(), updated_at: '2099-01-01T00:00:00.000Z' } }] });
  assert.equal((await readTimelineDay(f.config, date)).projects[0].brief, 'Old edit from a clock ahead');
  await f.save('delete-diary', { project_id: projectId, date });
  await f.save('create-diary', { project_id: projectId, date, summary: 'Recreated after the saved edit' });
  const project = (await readTimelineDay(f.config, date)).projects[0];
  assert.equal(project.brief, 'Recreated after the saved edit'); assert.equal(project.edited, undefined);
  const draft = await readBubbleEdit(f.config, projectId, date);
  await saveBubbleEdit(f.config, { project_id: projectId, date, revision: draft.revision, summary: 'New correction', work: [], results: [], blockers: [], next_steps: [] });
  assert.equal((await readTimelineDay(f.config, date)).projects[0].brief, 'New correction');
});

test('optimistic guards reject relevant manual changes but allow confirmed deletion across unrelated source refresh', async t => {
  const f = await fixture(t), initial = await readManualRecords(f.config);
  await f.save('create-diary', { project_name: 'One', date, summary: 'First diary' });
  await assert.rejects(saveManualRecord(f.config, { action: 'create-diary', revision: initial.revision, project_name: 'Stale', date, summary: 'Text' }), { code: 'MANUAL_RECORDS_CONFLICT' });
  await assert.rejects(f.save('create-diary', { project_name: 'one', date, summary: 'Text' }), { code: 'PROJECT_EXISTS' });
  await assert.rejects(f.save('create-project', { name: 'Orphan' }), { code: 'PROJECT_REQUIRES_DIARY' });
  await assert.rejects(f.save('create-diary', { project_id: projectId, date, summary: 'Duplicate' }), { code: 'DIARY_EXISTS' });
  await assert.rejects(f.save('delete-diary', { project_id: projectId, date: '2026-10-12' }), { code: 'DIARY_NOT_FOUND' });
  await assert.rejects(f.save('create-diary', { project_id: 'missing', date, summary: 'Missing' }), { code: 'PROJECT_NOT_FOUND' });
  for (const fields of [{ name: '' }, { name: 'x'.repeat(201) }, { name: 'Bad\u0000name' }, { name: 'One', extra: true }]) await assert.rejects(f.save('rename-project', { project_id: projectId, ...fields }), { code: 'MANUAL_RECORDS_INVALID' });
  for (const action of ['toString', '__proto__', { toString: null }, null]) await assert.rejects(f.save(action, { name: 'Invalid action' }), { code: 'MANUAL_RECORDS_INVALID' });
  for (const fields of [{ date: '2026-02-30' }, { project_id: '../outside' }, { summary: '' }, { summary: 'x'.repeat(12001) }, { work: [null] }, { blockers: Array(101).fill('') }]) await assert.rejects(f.save('create-diary', { project_id: projectId, date: '2026-10-12', summary: 'Text', ...fields }), { code: 'MANUAL_RECORDS_INVALID' });
  const revision = (await readManualRecords(f.config)).revision;
  await atomicJson(f.file, { ...f.day, projects: [{ ...f.day.projects[0], brief: 'Source refresh' }] });
  assert.equal((await readManualRecords(f.config)).revision, revision);
  for (const config of [{ ...f.config, viewer: true }, { ...f.config, localOnly: true }]) await assert.rejects(saveManualRecord(config, { action: 'delete-project', revision, project_id: projectId }), { code: 'VIEW_ONLY' });
  await withUserDataLock(f.config, async () => { await assert.rejects(f.save('delete-project', { project_id: projectId }), { code: 'USER_DATA_BUSY' }); });
  await saveManualRecord(f.config, { action: 'delete-project', revision, project_id: projectId });
  assert.equal(await readProjectHistory(f.config, projectId), null);
});

test('manual document merge converges with tombstones, newer recreation and verified aliases', () => {
  const first = doc(), second = doc();
  first.projects.push({ id: manualId, name: 'A', version: stamp() });
  first.diaries.push({ project_id: 'old', date, summary: 'Before', work: [], results: [], blockers: [], next_steps: [], version: stamp() });
  second.deleted_diaries.push({ project_id: 'old', date, version: stamp(2) });
  second.deleted_projects.push({ project_id: manualId, version: stamp(3) });
  const merged = mergeManualRecordsDocuments(first, second);
  assert.deepEqual(merged, mergeManualRecordsDocuments(second, first));
  const resolved = effectiveManualRecords(merged, new Map([['old', 'current']]));
  assert.equal(resolved.deleted_diaries[0].project_id, 'current'); assert.equal(merged.deleted_diaries[0].project_id, 'old');
  assert.equal(mergeManualRecordsDocuments(merged, first).deleted_diaries.length, 1);
  assert.throws(() => validateManualRecordsDocument({ ...first, extra: true }), { code: 'MANUAL_RECORDS_INVALID' });
  assert.throws(() => validateManualRecordsDocument({ ...first, projects: [first.projects[0], first.projects[0]] }), { code: 'MANUAL_RECORDS_INVALID' });
});

test('manual records HTTP enforces origin, JSON, size limits, conflict responses and viewers', async t => {
  const f = await serverFixture(); t.after(() => f.close());
  const endpoint = f.service.url + '/api/manual-records';
  const get = async () => (await fetch(endpoint)).json();
  const revision = (await get()).revision, body = { action: 'create-diary', revision, project_name: 'HTTP project', date, summary: 'HTTP first diary' };
  const post = (input, headers = {}) => fetch(endpoint, { method: 'POST', headers: { Origin: f.service.url, 'Content-Type': 'application/json', ...headers }, body: typeof input === 'string' ? input : JSON.stringify(input) });
  assert.equal((await post(body, { Origin: 'https://example.com' })).status, 403);
  assert.equal((await post(body, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await post(body, { 'Content-Type': 'text/plain' })).status, 400);
  assert.equal((await post('{broken')).status, 400);
  assert.equal((await post({ ...body, project_name: 'x'.repeat(270000) })).status, 413);
  const created = await post(body); assert.equal(created.status, 200); assert.match((await created.json()).project_id, /^manual-/);
  const rejectedOrphan = await post({ action: 'create-project', revision: (await get()).revision, name: 'Orphan' });
  assert.equal(rejectedOrphan.status, 400); assert.equal((await rejectedOrphan.json()).error, 'PROJECT_REQUIRES_DIARY');
  const stale = await post(body); assert.equal(stale.status, 409); assert.equal((await stale.json()).error, 'MANUAL_RECORDS_CONFLICT');
  assert.equal((await post({ action: 'delete-project', revision: (await get()).revision, project_id: 'missing' })).status, 404);
  const viewer = await serverFixture({ viewer: true }); t.after(() => viewer.close());
  await atomicJson(path.join(viewer.config.dataRoot, 'sources', viewer.config.sourceId, 'source.json'), { timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: 'asia-shanghai-0400-v1' });
  assert.equal((await (await fetch(viewer.service.url + '/api/manual-records')).json()).viewOnly, true);
  assert.equal((await fetch(viewer.service.url + '/api/manual-records', { method: 'POST', headers: { Origin: viewer.service.url, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).status, 403);
});

test('manual additions and deletion markers make a model-free Git round trip and survive stale concurrent captures', async t => {
  const f = await syncFixture(t), first = await f.config('codex-manual-a'), second = await f.config('codex-manual-b');
  const initial = { ...doc(), schema_version: 2, project_names: [{ project_id: manualId, name: 'Human chosen shared name', members: [], version: stamp(2), maintenance: { actor: 'user', fields: ['name'], operation: 'rename' } }] };
  initial.projects.push({ id: manualId, name: 'Shared manual project', version: stamp(), maintenance: { actor: 'user', fields: ['name'], operation: 'create' } });
  await atomicJson(path.join(first.dataRoot, MANUAL_RECORDS_FILE), initial);
  assert.equal((await runSync(first, userOptions())).state, 'synced');
  assert.equal((await runSync(second, userOptions({ pullOnly: true }))).state, 'synced');
  const deleted = structuredClone(initial); deleted.deleted_projects.push({ project_id: manualId, version: stamp(4) });
  await atomicJson(path.join(second.dataRoot, MANUAL_RECORDS_FILE), deleted);
  const concurrent = structuredClone(initial); concurrent.diaries.push({ project_id: manualId, date, summary: 'Stale device diary', work: [], results: [], blockers: [], next_steps: [], version: stamp(2) });
  await atomicJson(path.join(first.dataRoot, MANUAL_RECORDS_FILE), concurrent);
  let raced = false;
  const uploaded = await runSync(first, userOptions({ beforePush: async ({ attempt }) => { if (attempt || raced) return; raced = true; assert.equal((await runSync(second, userOptions())).state, 'synced'); } }));
  assert.equal(uploaded.state, 'synced'); assert.equal(uploaded.pending, false);
  const merged = await readManualRecordsDocument(first);
  assert.equal(merged.projects.length, 1); assert.equal(merged.deleted_projects.length, 1); assert.equal(merged.diaries.length, 1);
  assert.equal(merged.project_names[0].name, 'Human chosen shared name');
  assert.deepEqual(merged.project_names[0].maintenance, { actor: 'user', fields: ['name'], operation: 'rename' });
  await runSync(second, userOptions({ pullOnly: true }));
  assert.deepEqual(await readManualRecordsDocument(second), merged);
  assert.deepEqual(await readJson(path.join((await readRemoteSnapshot(first)).root, MANUAL_RECORDS_FILE)), merged);
  assert.deepEqual((await readManualRecords(first)).projects, []);
});

test('created detail diaries retain exact items across a local Git transfer and later edits', async t => {
  const f = await syncFixture(t), first = await f.config('codex-detail-a'), second = await f.config('codex-detail-b');
  const created = await saveManualRecord(first, { action: 'create-diary', revision: (await readManualRecords(first)).revision, project_name: 'Shared detail diary', date, summary: 'Shared overview', items: [{ text: 'First detail', source_members: [] }, { text: '第二条\nKeep formatting', source_members: [] }] });
  const original = await readManualRecordsDocument(first);
  assert.equal((await runSync(first, userOptions())).state, 'synced');
  assert.equal((await runSync(second, userOptions({ pullOnly: true }))).state, 'synced');
  assert.deepEqual(await readManualRecordsDocument(second), original);
  const draft = await readBubbleEdit(second, created.project_id, date);
  assert.deepEqual(draft.items, original.diaries[0].items); assert.equal(draft.summary_user_modified, true);
  const items = draft.items.map(({ id, text, source_members }) => ({ id, text, source_members })); items[1].text = 'Edited on another device';
  await saveBubbleEdit(second, { project_id: created.project_id, date, revision: draft.revision, summary: draft.summary, items });
  assert.equal((await runSync(second, userOptions())).state, 'synced');
  assert.equal((await runSync(first, userOptions({ pullOnly: true }))).state, 'synced');
  const reread = await readBubbleEdit(first, created.project_id, date);
  assert.equal(reread.items[1].id, original.diaries[0].items[1].id); assert.equal(reread.items[1].text, 'Edited on another device');
  assert.deepEqual(await readManualRecordsDocument(first), original, 'editing retains the original creation sidecar');
});

test('manual record reads reject malformed documents and symbolic data paths', async t => {
  const f = await fixture(t), target = path.join(f.config.dataRoot, MANUAL_RECORDS_FILE);
  await atomicJson(target, { schema_version: 1, diaries: [] });
  await assert.rejects(readManualRecordsDocument(f.config), { code: 'MANUAL_RECORDS_INVALID' });
  await fs.unlink(target);
  const directory = path.join(f.config.runtimeRoot, 'target'), link = path.join(f.config.runtimeRoot, 'link');
  await fs.mkdir(directory); await fs.symlink(directory, link, 'junction');
  await assert.rejects(readManualRecordsDocument({ ...f.config, writerDataRoot: link }), { code: 'SOURCE_SYMLINK' });
});

test('invalid first diaries leave no orphan project and creation persists one shared user change', async t => {
  const f = await fixture(t), target = path.join(f.config.dataRoot, MANUAL_RECORDS_FILE);
  for (const patch of [{ summary: '' }, { date: '2026-02-30' }, { project_id: projectId }, { project_name: '' }, { project_name: null }]) {
    await assert.rejects(f.save('create-diary', { project_name: 'No orphan', date, summary: 'First diary', ...patch }), { code: 'MANUAL_RECORDS_INVALID' });
    assert.equal(await fs.stat(target).then(() => true, () => false), false);
  }
  const created = await f.save('create-diary', { project_name: 'New project', date, summary: 'Its first diary' });
  const document = await readManualRecordsDocument(f.config);
  assert.equal(document.schema_version, 2); assert.equal(document.projects.length, 1); assert.equal(document.diaries.length, 1);
  assert.equal(document.diaries[0].project_id, created.project_id);
  assert.deepEqual(document.projects[0].version, document.diaries[0].version);
  assert.deepEqual(document.projects[0].maintenance, { actor: 'user', fields: ['name'], operation: 'create' });
  assert.deepEqual(document.diaries[0].maintenance, { actor: 'user', fields: ['content'], operation: 'create' });
  const original = await fs.readFile(target);
  await assert.rejects(f.save('create-diary', { project_name: 'new project', date, summary: 'Duplicate name' }), { code: 'PROJECT_EXISTS' });
  assert.deepEqual(await fs.readFile(target), original);
});

test('concurrent first-diary submissions cannot commit an empty or duplicate project', async t => {
  const f = await fixture(t), revision = (await readManualRecords(f.config)).revision;
  const input = { action: 'create-diary', revision, project_name: 'One user project', date, summary: 'One first diary' };
  const results = await Promise.allSettled([saveManualRecord(f.config, input), saveManualRecord(f.config, input)]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const rejected = results.find(result => result.status === 'rejected').reason;
  assert.ok(['USER_DATA_BUSY', 'MANUAL_RECORDS_CONFLICT'].includes(rejected.code));
  const document = await readManualRecordsDocument(f.config);
  assert.equal(document.projects.length, 1); assert.equal(document.diaries.length, 1);
  assert.equal(document.projects[0].id, document.diaries[0].project_id);
});

test('a stale deletion cannot discard newer human diary edits', async t => {
  const f = await fixture(t), revision = (await readManualRecords(f.config)).revision;
  const draft = await readBubbleEdit(f.config, projectId, date);
  await saveBubbleEdit(f.config, { project_id: projectId, date, revision: draft.revision, summary: 'Human correction made after deletion was opened', work: [], results: [], blockers: [], next_steps: [] });
  await assert.rejects(saveManualRecord(f.config, { action: 'delete-diary', project_id: projectId, date, revision }), { code: 'MANUAL_RECORDS_CONFLICT' });
  assert.equal((await readTimelineDay(f.config, date)).projects[0].brief, 'Human correction made after deletion was opened');
});

test('renaming any project changes all display readers while stable identity and source bytes survive refresh', async t => {
  const f = await fixture(t), bytes = await fs.readFile(f.file);
  const renamed = await f.save('rename-project', { project_id: projectId, name: '  用户项目名称  ' });
  assert.equal(renamed.project_id, projectId); assert.equal(renamed.project.name, '用户项目名称');
  const saved = await readManualRecordsDocument(f.config);
  assert.deepEqual(saved.project_names[0].members, ['codex-test/' + projectId]);
  assert.deepEqual(saved.project_names[0].maintenance, { actor: 'user', fields: ['name'], operation: 'rename' });
  for (const days of [(await readTimeline(f.config, { from: date, to: date })).days, (await readTimelineDays(f.config)).days, (await readProjectHistory(f.config, projectId)).days, [await readTimelineDay(f.config, date)]]) {
    assert.equal(days[0].projects[0].project_id, projectId); assert.equal(days[0].projects[0].project_name, '用户项目名称');
  }
  assert.equal((await readProjectCatalog(f.config)).projects[0].name, '用户项目名称');
  assert.equal((await readBubbleEdit(f.config, projectId, date)).project_name, '用户项目名称');
  assert.equal([...(await loadHistory({ dataRoot: f.config.dataRoot })).projects.values()][0].name, '用户项目名称');
  assert.deepEqual(await fs.readFile(f.file), bytes);
  await atomicJson(f.file, { ...f.day, projects: [{ ...f.day.projects[0], project_name: 'New model name', brief: 'Model refresh' }] });
  assert.equal((await readProjectHistory(f.config, projectId)).project.name, '用户项目名称');
  const other = await f.save('create-diary', { project_name: 'Other', date, summary: 'First' });
  await assert.rejects(f.save('rename-project', { project_id: other.project_id, name: '用户项目名称' }), { code: 'PROJECT_EXISTS' });
});

test('legacy orphan projects remain bounded and can be renamed or deleted in one attempt', { timeout: 10000 }, async t => {
  const f = await fixture(t), document = doc();
  document.projects.push({ id: manualId, name: 'Legacy empty project', version: stamp() });
  await atomicJson(path.join(f.config.dataRoot, MANUAL_RECORDS_FILE), document);
  const before = await readProjectHistory(f.config, manualId);
  assert.deepEqual(before.days, []); assert.deepEqual(before.segments, []);
  assert.equal(before.range.from, before.range.to);
  await f.save('rename-project', { project_id: manualId, name: 'Recovered legacy project' });
  assert.equal((await readProjectHistory(f.config, manualId)).project.name, 'Recovered legacy project');
  const revision = (await readManualRecords(f.config)).revision;
  await atomicJson(f.file, { ...f.day, projects: [{ ...f.day.projects[0], brief: 'Background source refresh' }] });
  await saveManualRecord(f.config, { action: 'delete-project', project_id: manualId, revision });
  assert.equal(await readProjectHistory(f.config, manualId), null);
  assert.equal((await readManualRecords(f.config)).projects.some(project => project.id === manualId), false);
});

test('explicit legacy provenance migration is idempotent and stale transfers cannot remove the marker', async t => {
  const f = await fixture(t), manual = doc();
  manual.projects.push({ id: manualId, name: 'Legacy', version: stamp() });
  manual.deleted_projects.push({ project_id: manualId, version: stamp(2) });
  const edits = { schema_version: 1, edits: [{ project_id: projectId, date, summary: 'Legacy correction', work: [], results: [], blockers: [], next_steps: [], version: stamp() }] };
  await atomicJson(path.join(f.config.dataRoot, MANUAL_RECORDS_FILE), manual);
  await atomicJson(path.join(f.config.dataRoot, BUBBLE_EDITS_FILE), edits);
  assert.deepEqual(await annotateManualMaintenance(f.config), { changed: true, records: 2 });
  assert.deepEqual(await annotateBubbleMaintenance(f.config), { changed: true, records: 1 });
  assert.deepEqual(await annotateManualMaintenance(f.config), { changed: false, records: 0 });
  assert.deepEqual(await annotateBubbleMaintenance(f.config), { changed: false, records: 0 });
  const marked = await readManualRecordsDocument(f.config), markedEdits = await readJson(path.join(f.config.dataRoot, BUBBLE_EDITS_FILE));
  assert.deepEqual(marked.projects[0].version, manual.projects[0].version);
  assert.deepEqual(marked.deleted_projects[0].maintenance, { actor: 'user', fields: ['record'], operation: 'delete' });
  assert.deepEqual(markedEdits.edits[0].version, edits.edits[0].version);
  assert.deepEqual(mergeManualRecordsDocuments(marked, manual), marked);
  assert.deepEqual(mergeManualRecordsDocuments(manual, marked), marked);
  assert.deepEqual(mergeBubbleEditsDocuments(edits, markedEdits), markedEdits);
  assert.deepEqual(mergeBubbleEditsDocuments(markedEdits, edits), markedEdits);
});

test('undo chains create edit rename and delete while preserving published bytes and unrelated projects', async t => {
  const f = await fixture(t), bytes = await fs.readFile(f.file);
  const created = await f.save('create-diary', { project_name: 'Undo chain', date, summary: 'Created' }), id = created.project_id;
  const draft = await readBubbleEdit(f.config, id, date);
  const edited = await saveBubbleEdit(f.config, { project_id: id, date, revision: draft.revision, summary: 'Edited', work: [], results: [], blockers: [], next_steps: [] });
  const renamed = await f.save('rename-project', { project_id: id, name: 'Renamed' });
  const deleted = await f.save('delete-project', { project_id: id });
  const unrelated = await f.save('create-diary', { project_name: 'Unrelated', date, summary: 'Keep me' });
  await undoUserAction(f.config, { token: deleted.undo_token });
  const restored = await readManualRecordsDocument(f.config);
  const stale = mergeManualRecordsDocuments(restored, { ...doc(), deleted_projects: [{ project_id: id, version: stamp() }] });
  assert.deepEqual(mergeManualRecordsDocuments(restored, stale), mergeManualRecordsDocuments(stale, restored));
  assert.equal(stale.deleted_projects.find(row => row.project_id === id).restored, true);
  await undoUserAction(f.config, { token: renamed.undo_token });
  assert.equal((await readProjectCatalog(f.config)).projects.find(row => row.id === id).name, 'Undo chain');
  await undoUserAction(f.config, { token: edited.undo_token });
  assert.equal((await readTimelineDay(f.config, date)).projects.find(row => row.project_id === id).brief, 'Created');
  const result = await undoUserAction(f.config, { token: created.undo_token });
  const sidecar = await fs.readFile(path.join(f.config.dataRoot, MANUAL_RECORDS_FILE));
  assert.deepEqual(await undoUserAction(f.config, { token: created.undo_token }), result);
  assert.deepEqual(await fs.readFile(path.join(f.config.dataRoot, MANUAL_RECORDS_FILE)), sidecar);
  assert.equal((await readProjectCatalog(f.config)).projects.some(row => row.id === id), false);
  assert.equal((await readProjectCatalog(f.config)).projects.some(row => row.id === unrelated.project_id), true);
  assert.deepEqual(await fs.readFile(f.file), bytes);
});

test('undo rejects conflicting edits and rejects forged or read-only requests', async t => {
  const f = await fixture(t), draft = await readBubbleEdit(f.config, projectId, date);
  const first = await saveBubbleEdit(f.config, { project_id: projectId, date, revision: draft.revision, summary: 'One', work: [], results: [], blockers: [], next_steps: [] });
  const latest = await readBubbleEdit(f.config, projectId, date);
  await saveBubbleEdit(f.config, { project_id: projectId, date, revision: latest.revision, summary: 'Two', work: [], results: [], blockers: [], next_steps: [] });
  await assert.rejects(undoUserAction(f.config, { token: first.undo_token }), { code: 'UNDO_CONFLICT' });
  await assert.rejects(undoUserAction(f.config, { token: 'bad' }), { code: 'UNDO_INVALID' });
  await assert.rejects(undoUserAction(f.config, { token: 'a'.repeat(64) }), { code: 'UNDO_EXPIRED' });
  await assert.rejects(undoUserAction({ ...f.config, viewer: true }, { token: first.undo_token }), { code: 'VIEW_ONLY' });
});

test('undo diary deletion restores overlay and stale tombstones cannot delete it again', async t => {
  const f = await fixture(t), draft = await readBubbleEdit(f.config, projectId, date);
  const edited = await saveBubbleEdit(f.config, { project_id: projectId, date, revision: draft.revision, summary: 'Human edit', work: [], results: [], blockers: [], next_steps: [] });
  const deleted = await f.save('delete-diary', { project_id: projectId, date });
  const stale = await readManualRecordsDocument(f.config);
  await undoUserAction(f.config, { token: deleted.undo_token });
  const restored = await readManualRecordsDocument(f.config);
  for (const merged of [mergeManualRecordsDocuments(stale, restored), mergeManualRecordsDocuments(restored, stale)]) assert.equal(merged.deleted_diaries[0].restored, true);
  assert.equal((await readTimelineDay(f.config, date)).projects[0].brief, 'Human edit');
  await undoUserAction(f.config, { token: edited.undo_token });
  assert.equal((await readTimelineDay(f.config, date)).projects[0].brief, 'Original summary');
});

test('undo multiple dates follows compensating tombstones without covering concurrent changes', async t => {
  const f = await fixture(t), first = await f.save('create-diary', { project_name: 'Several dates', date, summary: 'First' }), id = first.project_id;
  const laterDate = '2026-10-12';
  const second = await f.save('create-diary', { project_id: id, date: laterDate, summary: 'Second' });
  const draft = await readBubbleEdit(f.config, id, laterDate);
  const edit = await saveBubbleEdit(f.config, { project_id: id, date: laterDate, revision: draft.revision, summary: 'Edited second', work: [], results: [], blockers: [], next_steps: [] });
  await undoUserAction(f.config, { token: edit.undo_token });
  await undoUserAction(f.config, { token: second.undo_token });
  await undoUserAction(f.config, { token: first.undo_token });
  assert.equal((await readProjectCatalog(f.config)).projects.some(row => row.id === id), false);
});

test('undo multi-date creation cannot rebase over a concurrent other-date edit', async t => {
  const f = await fixture(t), first = await f.save('create-diary', { project_name: 'Concurrent dates', date, summary: 'First' }), id = first.project_id;
  const second = await f.save('create-diary', { project_id: id, date: '2026-10-12', summary: 'Second' });
  await f.save('create-diary', { project_id: id, date: '2026-10-13', summary: 'Concurrent third' });
  await undoUserAction(f.config, { token: second.undo_token });
  await assert.rejects(undoUserAction(f.config, { token: first.undo_token }), { code: 'UNDO_CONFLICT' });
  assert.equal((await readTimelineDay(f.config, '2026-10-13')).projects.find(row => row.project_id === id).brief, 'Concurrent third');
});
