import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, hash, inside, readJson, scriptsRoot, workspaceRoot } from '../core/common.mjs';
import { applyBubbleEdits, BUBBLE_EDITS_FILE, mergeBubbleEditsDocuments, readBubbleEdit, readBubbleEditsDocument, saveBubbleEdit, validateBubbleEditsDocument } from '../core/bubble-edits.mjs';
import { readProjectHistory, readTimeline, readTimelineDay, readTimelineDays } from '../core/timeline.mjs';
import { timelineRevision } from '../core/timeline-revision.mjs';
import { getStatus } from '../core/engine.mjs';
import { withUserDataLock } from '../core/preferences.mjs';
import { fixture as serverFixture } from './helpers/server.mjs';
import { fixture as syncFixture, git, userOptions } from './helpers/sync.mjs';
import { readRemoteSnapshot, runSync } from '../core/sync.mjs';

const date = '2026-10-11', projectId = 'project-one';
const fields = ['summary', 'work', 'results', 'blockers', 'next_steps'];
const row = () => ({ project_id: projectId, project_name: 'Synthetic bubble', brief: 'Published summary', work: ['Published work'], results: ['Published result'], blockers: [], next_steps: ['Published next step'], source_refs: ['synthetic-session'] });
const content = (summary = 'Manual summary') => ({ summary, work: ['Manual work'], results: ['Manual result'], blockers: ['Manual blocker'], next_steps: ['Manual next step'] });
const body = (bubble, patch = {}) => ({ project_id: bubble.project_id, date: bubble.date, revision: bubble.revision, ...Object.fromEntries(fields.map(field => [field, bubble[field]])), ...patch });
const doc = (rows = []) => ({ schema_version: 1, edits: rows });
const edit = (project_id = projectId, summary = 'Manual summary', time = '2026-10-22T00:00:00.000Z', source = 'codex-test') => ({ project_id, date, ...content(summary), version: { updated_at: time, change_id: hash([project_id, summary, time, source]).slice(0, 32), updated_by: source } });

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const runtimeRoot = await fs.mkdtemp(path.join(parent, 'bubble-edits-'));
  t.after(async () => { assert.ok(inside(parent, runtimeRoot)); await fs.rm(runtimeRoot, { recursive: true, force: true }); });
  const config = { workspaceRoot, scriptsRoot, runtimeRoot, dataRoot: path.join(runtimeRoot, 'data'), sourceId: 'codex-test', timezone: 'Asia/Shanghai', dayBoundaryHour: 4 };
  const root = path.join(config.dataRoot, 'sources', config.sourceId);
  const file = path.join(root, 'days', date + '.json');
  const day = { date, input_hash: 'synthetic-input', provisional: false, coverage: { status: 'complete' }, projects: [row()] };
  await atomicJson(path.join(root, 'source.json'), { timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: 'asia-shanghai-0400-v1' });
  await atomicJson(file, day);
  return { config, root, file, day };
}

test('ordered item edits protect only changed entries and leave an untouched summary eligible for regeneration', async t => {
  const f = await fixture(t), original = await readBubbleEdit(f.config, projectId, date);
  assert.equal(original.items.length, 3);
  assert.equal(original.summary_user_modified, false);
  const itemInput = items => items.map(({ id, text, source_members }) => ({ id, text, source_members }));
  const changed = itemInput(original.items);
  changed[0].text = 'My exact corrected detail';
  changed.splice(1, 1);
  changed.push({ text: 'A new human detail', source_members: [] });
  const saved = await saveBubbleEdit(f.config, { project_id: projectId, date, revision: original.revision, summary: original.summary, items: changed });
  assert.equal(saved.summary_user_modified, false);
  assert.deepEqual(saved.items.map(item => item.user_modified), [true, false, true]);
  assert.equal(saved.items[0].id, original.items[0].id);
  assert.match(saved.items[2].id, /^user-/);
  assert.deepEqual(saved.items[0].source_members, original.items[0].source_members);
  const locked = await saveBubbleEdit(f.config, { project_id: projectId, date, revision: saved.revision, summary: 'My exact summary', items: itemInput(saved.items) });
  assert.equal(locked.summary_user_modified, true);
  const again = await saveBubbleEdit(f.config, { project_id: projectId, date, revision: locked.revision, summary: locked.summary, items: itemInput(locked.items) });
  assert.equal(again.summary_user_modified, true);
  assert.deepEqual(again.items, locked.items);
  const stored = await readBubbleEditsDocument(f.config);
  assert.equal(stored.edits[0].summary_user_modified, true);
  assert.deepEqual(stored.edits[0].items, again.items);
});

test('ordered item input rejects forged IDs, sources and human flags, while allowing an empty list', async t => {
  const f = await fixture(t), original = await readBubbleEdit(f.config, projectId, date);
  const item = (({ id, text, source_members }) => ({ id, text, source_members }))(original.items[0]);
  const input = items => ({ project_id: projectId, date, revision: original.revision, summary: original.summary, items });
  for (const items of [[{ ...item, id: 'foreign-item' }], [item, item], [{ ...item, source_members: ['forged/project'] }], [{ ...item, user_modified: false }], [{ text: 'new', source_members: ['forged/project'] }], [{ text: 'bad\u0000', source_members: [] }]]) {
    await assert.rejects(saveBubbleEdit(f.config, input(items)), { code: 'BUBBLE_EDIT_INVALID' });
  }
  const empty = await saveBubbleEdit(f.config, input([]));
  assert.deepEqual(empty.items, []);
  assert.equal(empty.summary_user_modified, false);
});

test('undo restores ordered content and its exact summary/item protection markers', async t => {
  const { undoUserAction } = await import('../core/user-undo.mjs');
  const f = await fixture(t), original = await readBubbleEdit(f.config, projectId, date);
  const saved = await saveBubbleEdit(f.config, { project_id: projectId, date, revision: original.revision, summary: 'Locked summary', items: [{ text: 'Human only', source_members: [] }] });
  await undoUserAction(f.config, { token: saved.undo_token });
  const restored = await readBubbleEdit(f.config, projectId, date);
  assert.equal(restored.summary, original.summary);
  assert.deepEqual(restored.items, original.items);
  assert.equal(restored.summary_user_modified, false);
});

test('manual bubble edits reach timeline, history, date detail and revisions without modifying published facts', async t => {
  const f = await fixture(t), beforeBytes = await fs.readFile(f.file), before = await timelineRevision(f.config);
  const original = await readBubbleEdit(f.config, projectId, date);
  assert.equal(original.edited, false); assert.equal(original.viewOnly, false);
  const saved = await saveBubbleEdit(f.config, body(original, content()));
  assert.equal(saved.edited, true); assert.notEqual(saved.revision, original.revision);
  const timeline = await readTimeline(f.config, { from: date, to: date });
  const history = await readProjectHistory(f.config, projectId);
  const day = await readTimelineDay(f.config, date), allDays = await readTimelineDays(f.config);
  for (const effective of [timeline.days[0], history.days[0], day, allDays.days[0]]) {
    assert.equal(effective.projects[0].brief, 'Manual summary');
    assert.deepEqual(effective.projects[0].work, ['Manual work']);
    assert.deepEqual(effective.projects[0].source_refs, ['synthetic-session']);
    assert.equal(effective.projects[0].edited, true);
    assert.equal(effective.content_revision, day.content_revision);
  }
  assert.notEqual(timeline.data_revision, before.data_revision);
  assert.equal(timeline.source_epoch, before.source_epoch);
  assert.equal(timeline.data_revision, (await getStatus(f.config)).timeline_revision);
  assert.equal(history.data_revision, timeline.data_revision);
  assert.deepEqual(await fs.readFile(f.file), beforeBytes);
  assert.equal(await fs.stat(path.join(f.config.dataRoot, 'integrated')).catch(() => null), null);
  const overlay = await readBubbleEditsDocument(f.config);
  assert.equal(overlay.edits.length, 1); assert.equal(overlay.edits[0].version.updated_by, f.config.sourceId);
  assert.equal(Object.hasOwn(overlay.edits[0], 'review'), false);
});

test('optimistic concurrency rejects an old editor after manual edits or a source refresh and corrections survive refresh', async t => {
  const f = await fixture(t), original = await readBubbleEdit(f.config, projectId, date);
  const saved = await saveBubbleEdit(f.config, body(original, content('First correction')));
  await assert.rejects(saveBubbleEdit(f.config, body(original, content('Stale correction'))), { code: 'BUBBLE_EDIT_CONFLICT' });
  await atomicJson(f.file, { ...f.day, projects: [{ ...row(), brief: 'New model summary', source_refs: ['fresh-synthetic-session'] }] });
  await assert.rejects(saveBubbleEdit(f.config, body(saved, content('Stale after refresh'))), { code: 'BUBBLE_EDIT_CONFLICT' });
  const current = await readBubbleEdit(f.config, projectId, date);
  assert.equal(current.summary, 'First correction', 'a rewritten overview with unchanged details is not new work');
  assert.deepEqual((await readTimelineDay(f.config, date)).projects[0].source_refs, ['fresh-synthetic-session']);
  const updated = await saveBubbleEdit(f.config, body(current, content('Correction after refresh')));
  assert.equal(updated.summary, 'Correction after refresh');
});

test('manual edits enforce body fields, text limits, real dates, viewer mode and the shared sync lock', async t => {
  const f = await fixture(t), original = await readBubbleEdit(f.config, projectId, date);
  for (const patch of [{ extra: true }, { project_id: '../outside' }, { date: '2026-02-30' }, { revision: 'no' }, { summary: 3 }, { work: ['x'.repeat(4001)] }, { results: Array(101).fill('x') }, { blockers: [null] }, { next_steps: ['bad\u0000text'] }, { summary: 'x'.repeat(12001) }]) {
    await assert.rejects(saveBubbleEdit(f.config, body(original, patch)), { code: 'BUBBLE_EDIT_INVALID' });
  }
  await assert.rejects(readBubbleEdit(f.config, projectId, '2026-02-30'), { code: 'BUBBLE_EDIT_INVALID' });
  await assert.rejects(readBubbleEdit(f.config, 'missing-project', date), { code: 'BUBBLE_NOT_FOUND' });
  for (const config of [{ ...f.config, viewer: true }, { ...f.config, localOnly: true }]) {
    assert.equal((await readBubbleEdit(config, projectId, date)).viewOnly, true);
    await assert.rejects(saveBubbleEdit(config, body(original)), { code: 'VIEW_ONLY' });
  }
  await withUserDataLock(f.config, async () => {
    await assert.rejects(saveBubbleEdit(f.config, body(original)), { code: 'USER_DATA_BUSY' });
  });
  assert.equal(await readBubbleEditsDocument(f.config), null);
});

test('bubble edit HTTP guards preserve same-origin JSON, validation, conflicts and read-only viewers', async t => {
  const f = await serverFixture(); t.after(() => f.close());
  const endpoint = '/api/bubble-edit?project=project-1&date=' + date;
  const response = await fetch(f.service.url + endpoint), original = await response.json();
  assert.equal(response.status, 200); assert.equal(original.summary, '<script>不要执行</script>');
  const post = (input, headers = {}) => fetch(f.service.url + '/api/bubble-edit', { method: 'POST', headers: { Origin: f.service.url, 'Content-Type': 'application/json', ...headers }, body: typeof input === 'string' ? input : JSON.stringify(input) });
  assert.equal((await post(body(original), { Origin: 'https://example.com' })).status, 403);
  assert.equal((await post(body(original), { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await post(body(original), { 'Content-Type': 'text/plain' })).status, 400);
  assert.equal((await post('{')).status, 400);
  assert.equal((await post(body(original, { results: [42] }))).status, 400);
  assert.equal((await post(JSON.stringify(body(original, { summary: 'x'.repeat(270000) })))).status, 413);
  const saved = await post(body(original, content('<script>Manual text</script>')));
  assert.equal(saved.status, 200); assert.equal((await saved.json()).edited, true);
  const conflict = await post(body(original)); assert.equal(conflict.status, 409); assert.equal((await conflict.json()).error, 'BUBBLE_EDIT_CONFLICT');
  const detail = await (await fetch(f.service.url + '/api/days/' + date)).json();
  assert.equal(detail.projects[0].brief, '<script>Manual text</script>');
  assert.equal((await (await fetch(f.service.url + '/api/days')).json()).days[0].projects[0].brief, '<script>Manual text</script>');
  assert.equal((await fetch(f.service.url + '/api/bubble-edit?project=project-1&date=2026-02-30')).status, 400);
  assert.equal((await fetch(f.service.url + '/api/bubble-edit?project=missing&date=' + date)).status, 404);
  const viewer = await serverFixture({ viewer: true }); t.after(() => viewer.close());
  await atomicJson(path.join(viewer.config.dataRoot, 'sources', viewer.config.sourceId, 'source.json'), { timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: 'asia-shanghai-0400-v1' });
  assert.equal((await (await fetch(viewer.service.url + endpoint)).json()).viewOnly, true);
  assert.equal((await fetch(viewer.service.url + '/api/bubble-edit', { method: 'POST', headers: { Origin: viewer.service.url, 'Content-Type': 'application/json' }, body: JSON.stringify(body(original)) })).status, 403);
});

test('merge is deterministic per project/date, applies only validated aliases and never mutates the source document', () => {
  const first = doc([edit(projectId, 'First'), edit('independent-project', 'Independent')]);
  const second = doc([edit(projectId, 'Newer', '2026-10-22T01:00:00.000Z', 'codex-other')]);
  const merged = mergeBubbleEditsDocuments(first, second);
  assert.deepEqual(merged, mergeBubbleEditsDocuments(second, first));
  assert.equal(merged.edits.find(row => row.project_id === projectId).summary, 'Newer');
  assert.equal(first.edits[0].summary, 'First');
  const days = [{ date, content_revision: 'published', projects: [{ ...row(), project_id: 'new-canonical' }, { ...row(), project_id: 'unrelated' }] }];
  const effective = applyBubbleEdits(merged, days, new Map([[projectId, 'new-canonical']]));
  assert.equal(effective[0].projects[0].brief, 'Newer');
  assert.equal(effective[0].projects[1].brief, 'Published summary');
  assert.equal(days[0].projects[0].brief, 'Published summary');
  assert.equal(applyBubbleEdits(merged, days)[0].projects[0].brief, 'Published summary');
  assert.throws(() => validateBubbleEditsDocument(doc([edit(), edit()])), { code: 'BUBBLE_EDITS_INVALID' });
  assert.throws(() => validateBubbleEditsDocument({ ...first, forged: true }), { code: 'BUBBLE_EDITS_INVALID' });
});

test('shared bubble edits make a model-free local Git round trip and preserve independent edits across a push retry', async t => {
  const f = await syncFixture(t), [first, second] = await Promise.all(['codex-bubble-a', 'codex-bubble-b'].map(id => f.config(id)));
  await atomicJson(path.join(first.dataRoot, BUBBLE_EDITS_FILE), doc([edit(projectId, 'Initial')]));
  const initial = await runSync(first, userOptions()); assert.equal(initial.state, 'synced', JSON.stringify(initial));
  assert.equal((await runSync(second, userOptions({ pullOnly: true }))).state, 'synced');
  assert.deepEqual(await readBubbleEditsDocument(second), await readBubbleEditsDocument(first));
  await atomicJson(path.join(first.dataRoot, BUBBLE_EDITS_FILE), doc([edit(projectId, 'Initial'), edit('first-added', 'First concurrent')]));
  await atomicJson(path.join(second.dataRoot, BUBBLE_EDITS_FILE), doc([edit(projectId, 'Second wins', '2026-10-22T02:00:00.000Z'), edit('second-added', 'Second concurrent')]));
  let raced = false;
  const uploaded = await runSync(first, userOptions({ beforePush: async ({ attempt }) => {
    if (attempt || raced) return; raced = true;
    const other = await runSync(second, userOptions()); assert.equal(other.pending, false, JSON.stringify(other));
  } }));
  assert.equal(uploaded.pending, false, JSON.stringify(uploaded)); assert.equal(uploaded.state, 'synced');
  const merged = await readBubbleEditsDocument(first);
  assert.deepEqual(merged.edits.map(row => row.project_id), ['first-added', projectId, 'second-added']);
  assert.equal(merged.edits.find(row => row.project_id === projectId).summary, 'Second wins');
  await runSync(second, userOptions({ pullOnly: true }));
  assert.deepEqual(await readBubbleEditsDocument(second), merged);
  const remote = await readRemoteSnapshot(first);
  assert.deepEqual(await readJson(path.join(remote.root, BUBBLE_EDITS_FILE)), merged);
  assert.equal(await fs.stat(path.join(remote.root, 'sources')).catch(() => null), null);
  assert.deepEqual((await git(f.remote, ['diff-tree', '--no-commit-id', '--name-only', '-r', 'main'], f.root)).split('\n'), [BUBBLE_EDITS_FILE]);
});

test('an edit made while Git transfers remains local and pending for the next sync', async t => {
  const f = await syncFixture(t), config = await f.config('codex-bubble-pending');
  await atomicJson(path.join(config.dataRoot, BUBBLE_EDITS_FILE), doc([edit(projectId, 'Captured before transfer')]));
  const uploaded = await runSync(config, userOptions({ beforePush: async () => {
    await atomicJson(path.join(config.dataRoot, BUBBLE_EDITS_FILE), doc([edit(projectId, 'Edited during transfer', '2026-10-22T03:00:00.000Z')]));
  } }));
  assert.equal(uploaded.pending, true); assert.equal(uploaded.state, 'pending');
  assert.equal((await readBubbleEditsDocument(config)).edits[0].summary, 'Edited during transfer');
  const remote = await readRemoteSnapshot(config);
  assert.equal((await readJson(path.join(remote.root, BUBBLE_EDITS_FILE))).edits[0].summary, 'Captured before transfer');
  const completed = await runSync(config, userOptions()); assert.equal(completed.pending, false);
  assert.equal((await readJson(path.join((await readRemoteSnapshot(config)).root, BUBBLE_EDITS_FILE))).edits[0].summary, 'Edited during transfer');
});

test('manual edit reads reject symbolic links and malformed sidecars', async t => {
  const f = await fixture(t), target = path.join(f.config.dataRoot, BUBBLE_EDITS_FILE);
  await atomicJson(target, { schema_version: 1, edits: [{ project_id: '../forged' }] });
  await assert.rejects(readBubbleEditsDocument(f.config), { code: 'BUBBLE_EDITS_INVALID' });
  await fs.unlink(target);
  const other = path.join(f.config.runtimeRoot, 'synthetic-target.json'); await atomicJson(other, doc([edit()]));
  try { await fs.symlink(other, target, 'file'); }
  catch (error) {
    if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) throw error;
    const directory = path.join(f.config.runtimeRoot, 'synthetic-data-target'), link = path.join(f.config.runtimeRoot, 'linked-data');
    await fs.mkdir(directory); await fs.symlink(directory, link, 'junction');
    await assert.rejects(readBubbleEditsDocument({ ...f.config, writerDataRoot: link }), { code: 'SOURCE_SYMLINK' });
    t.diagnostic('File symlink creation unavailable; directory junction path rejection verified instead.');
    return;
  }
  await assert.rejects(readBubbleEditsDocument(f.config), { code: 'SOURCE_SYMLINK' });
});
