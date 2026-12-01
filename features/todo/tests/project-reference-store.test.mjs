import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, DAY_BOUNDARY_VERSION, scriptsRoot, workspaceRoot } from '../../../core/common.mjs';
import { withUserDataLock, writePreferencePatch } from '../../../core/preferences.mjs';
import { readProjectCatalog } from '../../../core/timeline.mjs';
import { resolveTodoProject } from '../backend/projects.mjs';
import { applyTodoReview, mergeTodoDocuments, migrateTodoProjectReferences, publicTodos, readTodos, todoEntryHash, updateTodos, validateTodoDocument } from '../backend/store.mjs';

const date = '2026-10-14';
async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'todo-references-'));
  const config = { workspaceRoot, scriptsRoot, runtimeRoot: path.join(root, 'runtime'), dataRoot: path.join(root, 'data'), sourceId: 'codex-todo-reference', sourceKind: 'codex' };
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await withUserDataLock(config, () => writePreferencePatch(config, { todoEnabled: true }));
  return config;
}
async function publishProject(config, name, logical = 'one', sourceId = config.sourceId, projectId = 'topic-one') {
  const root = path.join(config.dataRoot, 'sources', sourceId);
  const boundary = { day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION, timezone: 'Asia/Shanghai' };
  await atomicJson(path.join(root, 'source.json'), { source_id: sourceId, ...boundary });
  await atomicJson(path.join(root, 'projects.json'), [{ id: projectId, name, paths: [] }]);
  await atomicJson(path.join(root, 'display.json'), { protocol_version: 1, source_id: sourceId, ...boundary, projects: [{ project_id: projectId, kind: 'external', logical_project_id: logical }] });
  await atomicJson(path.join(root, 'days', date + '.json'), { date, projects: [{ project_id: projectId, project_name: name, brief: 'Synthetic result', work: [], results: ['Completed synthetic task'], blockers: [], next_steps: [], source_refs: [] }] });
  return (await readProjectCatalog(config)).projects[0];
}
async function upsert(config, entry) {
  const board = await publicTodos(config, date);
  return updateTodos(config, { date, revision: board.revision, operations: [{ type: 'upsert', entry }] });
}
async function complete(config, entry) {
  return applyTodoReview(config, [{ date, id: entry.id, entry_hash: todoEntryHash(entry), completed: true, evidence: [{ fact_id: 'fixture', date, member_key: config.sourceId + '/topic-one', quote: 'Completed synthetic task' }] }], { provider: 'synthetic_test', receipt_id: null });
}

test('linked rows persist member references and follow renames and corrected display IDs without writes or lost completion', async t => {
  const config = await fixture(t), project = await publishProject(config, 'Original name');
  let board = await upsert(config, { id: 'task', project_id: project.id, project_name: project.name, text: 'Complete synthetic task' });
  const saved = (await readTodos(config, date)).entries[0];
  assert.deepEqual(saved.project_ref, { id: project.id, members: [config.sourceId + '/topic-one'] });
  assert.equal(saved.project_name, undefined); assert.equal(saved.project_id, undefined);
  assert.equal((await readTodos(config, date)).schema_version, 2);
  await complete(config, board.entries[0]);
  const before = await fs.readFile(path.join(config.dataRoot, 'todos', date + '.json'), 'utf8');
  const hash = todoEntryHash((await readTodos(config, date)).entries[0]);
  const renamed = await publishProject(config, 'Renamed project', 'corrected-identity');
  assert.notEqual(renamed.id, project.id);
  board = await publicTodos(config, date);
  assert.equal(board.entries[0].project_name, 'Renamed project'); assert.equal(board.entries[0].project_id, renamed.id);
  assert.equal(board.entries[0].completed, true); assert.equal(todoEntryHash(board.entries[0]), hash);
  assert.equal(await fs.readFile(path.join(config.dataRoot, 'todos', date + '.json'), 'utf8'), before);
  const unchanged = await upsert(config, { id: 'task', project_id: renamed.id, project_name: 'Stale old browser name', text: saved.text });
  assert.equal(unchanged.entries[0].completed, true);
  assert.equal(await fs.readFile(path.join(config.dataRoot, 'todos', date + '.json'), 'utf8'), before);
  board = await upsert(config, { id: 'task', project_ref: board.entries[0].project_ref, text: 'Changed task text' });
  const edited = (await readTodos(config, date)).entries[0];
  assert.deepEqual(edited.project_ref, saved.project_ref); assert.equal(edited.completed, false);
  assert.equal(edited.project_name, undefined); assert.equal(edited.project_id, undefined);
});

test('legacy migration preserves review provenance, versions and ordering while leaving unresolved and manual names alone', async t => {
  const config = await fixture(t);
  await upsert(config, { id: 'legacy', project_id: 'topic-one', project_name: 'Legacy snapshot', text: 'Complete synthetic task' });
  await upsert(config, { id: 'unresolved', project_id: 'missing-project', project_name: 'Unknown project', text: 'Retain this task' });
  await upsert(config, { id: 'manual', project_id: 'manual:Custom', project_name: 'Custom', text: 'Manual task' });
  await complete(config, (await publicTodos(config, date)).entries[0]);
  const original = await readTodos(config, date), before = await fs.readFile(path.join(config.dataRoot, 'todos', date + '.json'), 'utf8');
  await publishProject(config, 'Current name');
  const projected = (await publicTodos(config, date)).entries[0];
  assert.equal(projected.project_name, 'Current name'); assert.equal(todoEntryHash(projected), todoEntryHash(original.entries[0]));
  assert.equal(await fs.readFile(path.join(config.dataRoot, 'todos', date + '.json'), 'utf8'), before);
  const result = await migrateTodoProjectReferences(config);
  assert.deepEqual(result, { migrated: 1, unresolved: 1, manual: 1, documents: [date] });
  const migrated = await readTodos(config, date), old = original.entries[0], current = migrated.entries[0];
  assert.equal(current.project_name, undefined); assert.equal(current.project_id, undefined);
  assert.equal(current.project_ref.id, old.project_id); assert.deepEqual(current.project_ref.members, [config.sourceId + '/topic-one']);
  for (const key of ['id', 'text', 'updated_at', 'change_id', 'updated_by', 'created_at', 'position', 'completed']) assert.deepEqual(current[key], old[key]);
  assert.equal(current.completion.legacy_entry_hash, old.completion.entry_hash);
  for (const key of ['reviewed_at', 'evidence', 'reason', 'reviewed_version', 'provider', 'receipt_id']) assert.deepEqual(current.completion[key], old.completion[key]);
  assert.deepEqual(migrated.entries.slice(1), original.entries.slice(1)); validateTodoDocument(migrated);
  for (const merged of [mergeTodoDocuments(original, migrated), mergeTodoDocuments(migrated, original)]) assert.deepEqual(merged.entries, migrated.entries);
  const after = await fs.readFile(path.join(config.dataRoot, 'todos', date + '.json'), 'utf8');
  assert.deepEqual(await migrateTodoProjectReferences(config), { migrated: 0, unresolved: 1, manual: 1, documents: [] });
  assert.equal(await fs.readFile(path.join(config.dataRoot, 'todos', date + '.json'), 'utf8'), after);
});

test('reference validation rejects duplicated display names, malformed anchors and public hash metadata', async t => {
  const config = await fixture(t); await publishProject(config, 'Project');
  for (const project_ref of [null, {}, { id: 'project', members: ['source/member', 'source/member'] }, { id: 'project', members: ['source/member'], name: 'Snapshot' }, { id: 'project', members: ['no-member-separator'] }, { id: 'project', members: ['source/member/extra'] }]) await assert.rejects(upsert(config, { id: 'task', project_ref, text: 'Task' }), { code: 'TODO_INVALID' });
  await assert.rejects(upsert(config, { id: 'task', project_ref: 'project', project_name: 'Snapshot', text: 'Task' }), { code: 'TODO_INVALID' });
  await assert.rejects(upsert(config, { id: 'task', project_ref: 'project', content_hash: '0'.repeat(64), text: 'Task' }), { code: 'TODO_INVALID' });
  await upsert(config, { id: 'task', project_ref: 'missing-reference', text: 'Keep orphan task' });
  const document = await readTodos(config, date), invalid = structuredClone(document);
  invalid.entries[0].project_name = 'Duplicated name'; assert.throws(() => validateTodoDocument(invalid), { code: 'TODO_INVALID' });
  assert.equal((await publicTodos(config, date)).entries[0].project_name, '');
  await upsert(config, { id: 'empty-members', project_ref: { id: 'missing-id', members: [] }, text: 'Memberless compatibility' });
  assert.equal((await readTodos(config, date)).entries.find(entry => entry.id === 'empty-members').project_ref, 'missing-id');
});

test('old clients editing text cannot replace an unresolved whole-project reference with one split branch', async t => {
  const config = await fixture(t), project = await publishProject(config, 'Surviving branch');
  const project_ref = { id: project.id, members: [config.sourceId + '/topic-one', 'missing-source/other-project'] };
  await upsert(config, { id: 'split', project_ref, text: 'Original task' });
  await upsert(config, { id: 'split', project_id: project.id, project_name: project.id, text: 'Edited in an older client' });
  assert.deepEqual((await readTodos(config, date)).entries[0].project_ref, project_ref);
});

test('explicitly selecting a merged whole project replaces a subset anchor and later refuses a split', async t => {
  const config = await fixture(t), project = await publishProject(config, 'Merged project');
  await publishProject(config, 'Peer name', 'one', 'codex-reference-peer', 'topic-two');
  const subset = { id: project.id, members: [config.sourceId + '/topic-one'] };
  await upsert(config, { id: 'rebound', project_ref: subset, text: 'Task for the project' });
  const whole = { id: project.id, members: ['codex-reference-peer/topic-two', config.sourceId + '/topic-one'].sort() };
  await upsert(config, { id: 'rebound', project_ref: whole, text: 'Task for the project' });
  const saved = (await readTodos(config, date)).entries[0];
  assert.deepEqual(saved.project_ref, whole);
  await publishProject(config, 'Split peer', 'different', 'codex-reference-peer', 'topic-two');
  assert.equal(resolveTodoProject(await readProjectCatalog(config), saved.project_ref), null);
});

test('an unchanged human name stays readable after a model-style member split without rebinding or altering completed evidence', async t => {
  const config = await fixture(t), project = await publishProject(config, 'Diary project');
  await publishProject(config, 'Diary project', 'one', 'codex-reference-peer', 'topic-two');
  const project_ref = { id: project.id, members: ['codex-reference-peer/topic-two', config.sourceId + '/topic-one'].sort() };
  let board = await upsert(config, { id: 'split-name', project_ref, text: 'Completed task for the whole project' });
  await complete(config, board.entries[0]);
  const before = await fs.readFile(path.join(config.dataRoot, 'todos', date + '.json'), 'utf8');
  const saved = (await readTodos(config, date)).entries[0];
  await publishProject(config, 'Diary project', 'different', 'codex-reference-peer', 'topic-two');
  const catalog = await readProjectCatalog(config); assert.equal(resolveTodoProject(catalog, project_ref), null);
  board = await publicTodos(config, date);
  assert.equal(board.entries[0].project_name, 'Diary project');
  assert.equal(board.entries[0].project_id, project_ref.id, 'presentation cannot choose an actionable branch');
  assert.equal(board.entries[0].project_color_id, catalog.projects.find(project => project.name === 'Diary project').id);
  assert.deepEqual(board.entries[0].project_ref, project_ref); assert.equal(board.entries[0].completed, true);
  assert.deepEqual(board.entries[0].completion, saved.completion); assert.equal(todoEntryHash(board.entries[0]), todoEntryHash(saved));
  assert.equal(await fs.readFile(path.join(config.dataRoot, 'todos', date + '.json'), 'utf8'), before);
});

test('manual-only boards remain editable when the diary catalog is unavailable', async t => {
  const config = await fixture(t);
  await upsert(config, { id: 'manual', project_id: 'manual:Personal', project_name: 'Personal', text: 'Manual task' });
  await atomicJson(path.join(config.dataRoot, 'sources', config.sourceId, 'active.json'), { schema_version: 99, version: '../invalid' });
  assert.equal((await publicTodos(config, date)).entries[0].project_name, 'Personal');
  assert.equal((await upsert(config, { id: 'manual', project_id: 'manual:Personal', project_name: 'Personal', text: 'Updated manual task' })).entries[0].text, 'Updated manual task');
  assert.deepEqual(await migrateTodoProjectReferences(config), { migrated: 0, unresolved: 0, manual: 1, documents: [] });
});

test('reference-only reads validate todo content and preserve completion without loading an unavailable project catalog', async t => {
  const config = await fixture(t), project = await publishProject(config, 'Catalog project');
  await upsert(config, { id: 'completed-ref', project_ref: project.id, text: 'Completed referenced task' });
  await upsert(config, { id: 'manual-ref', project_id: 'manual:Personal', project_name: 'Personal', text: 'Manual task' });
  const beforeReview = await publicTodos(config, date); await complete(config, beforeReview.entries[0]);
  const raw = await readTodos(config, date), file = path.join(config.dataRoot, 'todos', date + '.json');
  const before = await fs.readFile(file, 'utf8');
  await atomicJson(path.join(config.dataRoot, 'sources', config.sourceId, 'active.json'), { schema_version: 99, version: '../invalid' });
  const board = await publicTodos(config, date, { representation: 'references' });
  assert.equal(board.enabled, true); assert.equal(board.entries.length, 2);
  for (let index = 0; index < raw.entries.length; index++) {
    const saved = raw.entries[index], returned = board.entries[index];
    assert.deepEqual(returned, { ...saved, origin_date: date, content_hash: todoEntryHash(saved) });
  }
  assert.equal(board.entries[0].project_name, undefined); assert.equal(board.entries[0].project_id, undefined); assert.equal(board.entries[0].project_color_id, undefined);
  assert.deepEqual(board.entries[0].completion, raw.entries[0].completion); assert.equal(board.entries[1].project_name, 'Personal');
  assert.equal(await fs.readFile(file, 'utf8'), before);
  await assert.rejects(publicTodos(config, date), /Invalid active diary version pointer/);
  await assert.rejects(publicTodos(config, date, { representation: 'unknown' }), { code: 'TODO_INVALID' });
  const invalid = structuredClone(raw); invalid.entries[0].completion.entry_hash = '0'.repeat(64);
  await atomicJson(file, invalid);
  await assert.rejects(publicTodos(config, date, { representation: 'references' }), { code: 'TODO_INVALID' });
});
