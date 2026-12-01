import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot, workspaceRoot, acquireLock, atomicJson } from '../../../core/common.mjs';
import { withUserDataLock, writePreferencePatch } from '../../../core/preferences.mjs';
import { readTodos, readAllTodos, publicTodos, updateTodos, applyTodoReview, todoEntryHash, mergeTodoDocuments, validateTodoDocument } from '../backend/store.mjs';
import { undoUserAction } from '../../../core/user-undo.mjs';
import { list as syncTodoFiles, validate as validateSyncedTodo } from '../backend/sync.mjs';

const date = '2026-10-14';
async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'todos-'));
  const config = { workspaceRoot, scriptsRoot, runtimeRoot: path.join(root, 'runtime'), dataRoot: path.join(root, 'data'), sourceId: 'codex-todo-test', model: 'gpt-6-luna', reasoning: 'high' };
  t.after(() => fs.rm(root, { recursive: true, force: true })); return config;
}
const enable = config => withUserDataLock(config, () => writePreferencePatch(config, { todoEnabled: true }));
const entry = (id = 'entry-one', text = 'Implement export') => ({ id, project_id: 'project-canonical', project_name: 'AI Diary', text });
async function add(config, items = [entry()], day = date) {
  const board = await publicTodos(config, day);
  return updateTodos(config, { date: day, revision: board.revision, operations: items.map(item => ({ type: 'upsert', entry: item })) });
}
async function mark(config, row, day = date) {
  return applyTodoReview(config, [{ date: day, id: row.id, entry_hash: todoEntryHash(row), completed: true, reason: 'Published result supports completion.', evidence: [{ fact_id: 'fact-fixture', date, member_key: 'codex-todo-test/project-canonical', quote: 'Export implemented and tested.' }] }], { provider: 'synthetic_test', authentication_verified: false, receipt_id: null });
}
async function reorder(config, id, ids, day = date) {
  const board = await publicTodos(config, day);
  return updateTodos(config, { date: day, revision: board.revision, operations: [{ type: 'reorder', id, ids }] });
}
async function peer(config) {
  const other = { ...config, dataRoot: path.join(config.runtimeRoot, 'peer-data'), sourceId: 'codex-todo-peer' };
  await fs.cp(config.dataRoot, other.dataRoot, { recursive: true });
  return other;
}

test('todo defaults off and read queries never create a public document', async t => {
  const config = await fixture(t), result = await publicTodos(config, date);
  assert.equal(result.enabled, false); assert.equal(result.revision, 0); assert.deepEqual(result.entries, []);
  await assert.rejects(fs.access(config.dataRoot), { code: 'ENOENT' });
  await assert.rejects(add(config), { code: 'TODO_DISABLED' });
  await assert.rejects(publicTodos(config, '2026-02-30'), { code: 'TODO_INVALID' });
});

test('storage layout v2 writes and transfers only the module-owned todo directory', async t => {
  const config = { ...await fixture(t), storageVersion: 2 };
  await enable(config);
  const board = await add(config);
  const relative = 'features/todo/' + date + '.json';
  const saved = JSON.parse(await fs.readFile(path.join(config.dataRoot, ...relative.split('/')), 'utf8'));
  assert.equal(saved.entries[0].text, board.entries[0].text);
  assert.deepEqual(await syncTodoFiles(config, config.dataRoot), [relative]);
  assert.equal(validateSyncedTodo(relative, saved), saved);
  assert.throws(() => validateSyncedTodo('features/todo/2026-10-15.json', saved), { code: 'TODOS_INVALID' });
  await assert.rejects(fs.access(path.join(config.dataRoot, 'todos')), { code: 'ENOENT' });
  assert.equal((await readAllTodos(config))[0].entries[0].id, board.entries[0].id);
});

test('multiple project rows persist, edit resets completion and completed rows may be removed', async t => {
  const config = await fixture(t); await enable(config);
  let board = await add(config, [entry(), entry('entry-two', 'Ship release')]);
  assert.equal(board.entries.length, 2);
  const original = board.entries[0]; await mark(config, original);
  board = await publicTodos(config, date); assert.equal(board.entries[0].completed, true);
  const completion = board.entries[0].completion;
  assert.equal(completion.provider, 'synthetic_test'); assert.equal(completion.authentication_verified, false); assert.equal(completion.receipt_id, null);
  board = await add(config, [entry('entry-one', 'Implement export and CSV')]);
  assert.equal(board.entries[0].completed, false); assert.equal(board.entries[0].completion, undefined);
  assert.equal(board.entries[0].created_at, original.created_at);
  await mark(config, board.entries[0]); board = await publicTodos(config, date);
  board = await updateTodos(config, { date, revision: board.revision, operations: [{ type: 'remove', id: 'entry-one' }] });
  assert.equal(board.entries.length, 1); assert.equal(board.tombstones[0].id, 'entry-one');
  await assert.rejects(add(config, [entry()]), { code: 'TODO_CONFLICT' });
  assert.equal((await readAllTodos(config)).length, 1);
});

test('removing an unfinished row persists a tombstone and rejects stale removal or resurrection', async t => {
  const config = await fixture(t); await enable(config);
  const original = await add(config), originalDoc = await readTodos(config, date);
  assert.equal(original.entries[0].completed, false);
  const removed = await updateTodos(config, { date, revision: original.revision, operations: [{ type: 'remove', id: 'entry-one' }] });
  const removedDoc = await readTodos(config, date);
  assert.deepEqual(removedDoc.entries, []);
  assert.equal(removedDoc.tombstones.length, 1); assert.equal(removedDoc.tombstones[0].id, 'entry-one');
  assert.equal(removedDoc.revision, originalDoc.revision + 1);
  await assert.rejects(updateTodos(config, { date, revision: original.revision, operations: [{ type: 'remove', id: 'entry-one' }] }), error => error.code === 'TODO_CONFLICT' && error.current.entries.length === 0 && error.current.tombstones[0].id === 'entry-one');
  await assert.rejects(updateTodos(config, { date, revision: original.revision, operations: [{ type: 'upsert', entry: entry('entry-one', 'Stale in-flight edit') }] }), { code: 'TODO_CONFLICT' });
  await assert.rejects(add(config, [entry('entry-one', 'Fresh request with a removed ID')]), { code: 'TODO_CONFLICT' });
  const duplicate = await updateTodos(config, { date, revision: removed.revision, operations: [{ type: 'remove', id: 'entry-one' }] });
  assert.equal(duplicate.revision, removed.revision); assert.equal(duplicate.tombstones.length, 1);
  const lateReview = await mark(config, original.entries[0]);
  assert.equal(lateReview.completed, 0); assert.equal(lateReview.skipped, 1);
  const remoteEdit = structuredClone(originalDoc);
  remoteEdit.entries[0].text = 'Concurrent edit received after deletion';
  remoteEdit.entries[0].updated_at = new Date(Date.parse(removedDoc.tombstones[0].updated_at) + 1000).toISOString();
  remoteEdit.entries[0].change_id = 'late-active-edit'; remoteEdit.revision++;
  for (const merged of [mergeTodoDocuments(remoteEdit, removedDoc), mergeTodoDocuments(removedDoc, remoteEdit)]) {
    assert.deepEqual(merged.entries, []); assert.deepEqual(merged.tombstones, removedDoc.tombstones);
  }
  assert.deepEqual(await readTodos(config, date), removedDoc);
});

test('stale board revisions reject edits and sequential operations persist atomically', async t => {
  const config = await fixture(t); await enable(config);
  const stale = await publicTodos(config, date), current = await add(config);
  await assert.rejects(updateTodos(config, { date, revision: stale.revision, operations: [{ type: 'upsert', entry: entry('entry-two') }] }), error => error.code === 'TODO_CONFLICT' && error.current.entries.length === 1);
  await assert.rejects(updateTodos(config, { date, revision: current.revision, operations: [{ type: 'upsert', entry: entry('entry-two') }, { type: 'remove', id: 'missing' }] }), { code: 'TODO_NOT_FOUND' });
  assert.equal((await readTodos(config, date)).entries.length, 1);
  const lock = await acquireLock(config, path.join(config.dataRoot, '.runtime', 'shared', 'user-data.lock'));
  try { await assert.rejects(add(config), { code: 'USER_DATA_BUSY' }); }
  finally { await lock.release(); }
});

test('user mutations reject completion metadata, invalid IDs and unsupported shapes', async t => {
  const config = await fixture(t); await enable(config);
  for (const invalid of [{ ...entry(), completed: true }, { ...entry(), id: '../escape' }, { ...entry(), project_name: '' }, { ...entry(), project_id: '' }, { ...entry(), text: 3 }]) await assert.rejects(add(config, [invalid]), { code: 'TODO_INVALID' });
  await assert.rejects(updateTodos(config, { date, operations: [] }), { code: 'TODO_INVALID' });
  await assert.rejects(add({ ...config, viewer: true }), { code: 'TODO_VIEW_ONLY' });
  await assert.rejects(writePreferencePatch(config, { secret: 'private' }), { code: 'SETTINGS_UNKNOWN_KEY' });
});

test('current-day board retains earlier unfinished and completed rows without GET writes', async t => {
  const config = await fixture(t); await enable(config);
  const yesterday = '2026-10-13';
  let board = await add(config, [entry(), entry('entry-two')], yesterday);
  await mark(config, board.entries[0], yesterday);
  const before = await fs.readFile(path.join(config.dataRoot, 'todos', yesterday + '.json'), 'utf8');
  board = await publicTodos(config, date);
  assert.equal(board.entries.length, 2); assert.equal(board.entries[0].completed, true); assert.equal(board.entries[0].origin_date, yesterday);
  assert.equal(await fs.readFile(path.join(config.dataRoot, 'todos', yesterday + '.json'), 'utf8'), before);
  await assert.rejects(fs.access(path.join(config.dataRoot, 'todos', date + '.json')), { code: 'ENOENT' });
  board = await updateTodos(config, { date, revision: board.revision, operations: [{ type: 'remove', id: 'entry-two' }, { type: 'upsert', entry: entry('entry-one', 'Still working') }, { type: 'upsert', entry: entry('entry-three', 'New day work') }] });
  assert.equal(board.entries.length, 2);
  const previousDay = await readTodos(config, yesterday), currentDay = await readTodos(config, date);
  assert.equal(previousDay.entries[0].text, 'Still working');
  assert.equal(previousDay.tombstones[0].id, 'entry-two');
  assert.equal(currentDay.entries[0].id, 'entry-three'); assert.deepEqual(currentDay.tombstones, []);
});

test('an explicit reopen saves unchanged completed content, merges over stale completion and supports undo', async t => {
  const config = await fixture(t); await enable(config);
  const yesterday = '2026-10-13', added = await add(config, [entry(), entry('entry-two')], yesterday);
  await mark(config, added.entries[0], yesterday);
  const completed = await readTodos(config, yesterday), before = completed.entries[0];
  const board = await publicTodos(config, date);
  const reopened = await updateTodos(config, { date, revision: board.revision, operations: [{ type: 'upsert', entry: entry(), reopen: true }] });
  const saved = (await readTodos(config, yesterday)).entries[0];
  assert.equal(saved.completed, false); assert.equal(saved.completion, undefined); assert.equal(saved.text, before.text);
  assert.equal(saved.project_id, before.project_id); assert.equal(saved.project_name, before.project_name);
  assert.equal(saved.created_at, before.created_at); assert.deepEqual(saved.position, before.position);
  assert.notEqual(todoEntryHash(saved), todoEntryHash(before)); assert.ok(reopened.undo_token);
  const current = await readTodos(config, yesterday);
  for (const merged of [mergeTodoDocuments(current, completed), mergeTodoDocuments(completed, current)]) assert.equal(merged.entries[0].completed, false);
  const late = await mark(config, before, yesterday); assert.equal(late.completed, 0); assert.equal(late.skipped, 1);
  const unchanged = await add(config, [entry()]); assert.equal(unchanged.revision, reopened.revision);
  for (const reopen of [false, 'true', 1, null]) await assert.rejects(updateTodos(config, { date, revision: reopened.revision, operations: [{ type: 'upsert', entry: entry(), reopen }] }), { code: 'TODO_INVALID' });
  await undoUserAction(config, { token: reopened.undo_token });
  const restored = (await publicTodos(config, date)).entries[0]; assert.equal(restored.completed, true); assert.deepEqual(restored.completion, before.completion);
});

test('review results skip stale edited or removed entries and need published evidence', async t => {
  const config = await fixture(t); await enable(config);
  const old = (await add(config)).entries[0]; await add(config, [entry('entry-one', 'Changed during review')]);
  const result = await mark(config, old); assert.equal(result.completed, 0); assert.equal(result.skipped, 1);
  assert.equal((await readTodos(config, date)).entries[0].completed, false);
  await assert.rejects(applyTodoReview(config, [{ date, id: old.id, entry_hash: todoEntryHash(old), completed: true, evidence: [] }]), { code: 'TODO_INVALID' });
});

test('merge retains concurrent entries, deletion tombstones and remains idempotent', async t => {
  const config = await fixture(t); await enable(config);
  const original = (await add(config)).entries[0], originalDoc = await readTodos(config, date);
  await mark(config, original); let completed = await readTodos(config, date);
  const board = await publicTodos(config, date);
  await updateTodos(config, { date, revision: board.revision, operations: [{ type: 'remove', id: original.id }] });
  const removed = await readTodos(config, date);
  assert.equal(mergeTodoDocuments(originalDoc, removed).entries.length, 0);
  assert.equal(mergeTodoDocuments(completed, removed).entries.length, 0);
  const staleEdited = structuredClone(originalDoc);
  staleEdited.entries[0].text = 'A late edit without receiving removal';
  staleEdited.entries[0].updated_at = new Date(Date.parse(removed.tombstones[0].updated_at) + 1000).toISOString();
  staleEdited.entries[0].change_id = 'late-edit';
  assert.equal(mergeTodoDocuments(staleEdited, removed).entries.length, 0);
  assert.equal(mergeTodoDocuments(removed, staleEdited).entries.length, 0);
  assert.deepEqual(mergeTodoDocuments(removed, removed), removed);
  const independent = structuredClone(originalDoc); independent.entries[0].id = 'entry-other';
  const merged = mergeTodoDocuments(removed, independent);
  assert.equal(merged.entries[0].id, 'entry-other'); assert.equal(merged.tombstones[0].id, original.id);
  assert.deepEqual(mergeTodoDocuments(independent, removed), merged);
  assert.deepEqual(mergeTodoDocuments(merged, merged), merged);
});

test('a remote content edit made during review wins the later completion mark', async t => {
  const config = await fixture(t); await enable(config);
  const original = (await add(config)).entries[0], remote = await readTodos(config, date);
  const edited = remote.entries[0]; edited.text = 'Export plus another feature';
  edited.updated_at = new Date(Date.parse(original.updated_at) + 1).toISOString(); edited.change_id = 'remote-edit'; edited.updated_by = 'codex-remote'; remote.revision++;
  await new Promise(resolve => setTimeout(resolve, 5));
  await mark(config, original); const completed = await readTodos(config, date);
  assert.ok(completed.entries[0].updated_at > edited.updated_at);
  const merged = mergeTodoDocuments(remote, completed);
  assert.equal(merged.entries[0].text, edited.text); assert.equal(merged.entries[0].completed, false);
  assert.deepEqual(mergeTodoDocuments(completed, remote), merged);
  const restored = structuredClone(remote); restored.entries[0].text = original.text;
  assert.equal(mergeTodoDocuments(restored, completed).entries[0].completed, false);
  assert.equal(mergeTodoDocuments(completed, restored).entries[0].completed, false);
  const forged = structuredClone(completed); forged.entries[0].text = 'Altered after review';
  assert.throws(() => validateTodoDocument(forged), { code: 'TODO_INVALID' });
});

test('manual order crosses rollover dates, preserves completion, and appends new rows after the chosen tail', async t => {
  const config = await fixture(t); await enable(config);
  const yesterday = '2026-10-13';
  const old = await add(config, [entry('old-one'), entry('old-two')], yesterday);
  await mark(config, old.entries[0], yesterday);
  let board = await add(config, [entry('new-one')]);
  const completed = structuredClone(board.entries[0]), contentHash = todoEntryHash(completed);
  const todayBefore = await fs.readFile(path.join(config.dataRoot, 'todos', date + '.json'), 'utf8');
  board = await reorder(config, 'old-one', ['old-two', 'new-one', 'old-one']);
  assert.deepEqual(board.entries.map(row => row.id), ['old-two', 'new-one', 'old-one']);
  const moved = board.entries.at(-1);
  assert.equal(moved.completed, true); assert.deepEqual(moved.completion, completed.completion);
  assert.equal(todoEntryHash(moved), contentHash); assert.equal(moved.updated_at, completed.updated_at);
  assert.equal(await fs.readFile(path.join(config.dataRoot, 'todos', date + '.json'), 'utf8'), todayBefore, 'moving an earlier task writes only its origin document');
  board = await add(config, [entry('new-two')]);
  assert.deepEqual(board.entries.map(row => row.id), ['old-two', 'new-one', 'old-one', 'new-two']);
  assert.deepEqual((await publicTodos(config, '2026-10-15')).entries.map(row => row.id), board.entries.map(row => row.id));
  const before = await fs.readFile(path.join(config.dataRoot, 'todos', yesterday + '.json'), 'utf8');
  await publicTodos(config, date);
  assert.equal(await fs.readFile(path.join(config.dataRoot, 'todos', yesterday + '.json'), 'utf8'), before);
});

test('batch edits, deletions, new rows and multiple single-row moves use the preceding working order', async t => {
  const config = await fixture(t); await enable(config);
  const initial = await add(config, [entry('one'), entry('two'), entry('three')]);
  const board = await updateTodos(config, { date, revision: initial.revision, operations: [
    { type: 'upsert', entry: entry('one', 'Edited while moving') },
    { type: 'remove', id: 'two' },
    { type: 'upsert', entry: entry('four') },
    { type: 'reorder', id: 'four', ids: ['four', 'one', 'three'] },
    { type: 'reorder', id: 'three', ids: ['four', 'three', 'one'] },
  ] });
  assert.deepEqual(board.entries.map(row => row.id), ['four', 'three', 'one']);
  assert.equal(board.entries.at(-1).text, 'Edited while moving');
  assert.equal(board.tombstones[0].id, 'two');
  const unchanged = await reorder(config, 'one', ['four', 'three', 'one']);
  assert.equal(unchanged.revision, board.revision);
});

test('a removed earlier-day row cannot be resurrected or redirected to today within the same batch', async t => {
  const config = await fixture(t); await enable(config);
  const yesterday = '2026-10-13';
  await add(config, [entry('old-task')], yesterday);
  const board = await publicTodos(config, date), before = await readTodos(config, yesterday);
  await assert.rejects(updateTodos(config, { date, revision: board.revision, operations: [
    { type: 'remove', id: 'old-task' }, { type: 'upsert', entry: entry('old-task', 'Resurrection attempt') },
  ] }), { code: 'TODO_CONFLICT' });
  assert.deepEqual(await readTodos(config, yesterday), before);
  await assert.rejects(fs.access(path.join(config.dataRoot, 'todos', date + '.json')), { code: 'ENOENT' });
  const removed = await updateTodos(config, { date, revision: board.revision, operations: [
    { type: 'remove', id: 'old-task' }, { type: 'remove', id: 'old-task' },
  ] });
  assert.deepEqual(removed.entries, []); assert.equal(removed.tombstones.length, 1);
});

test('reorder rejects stale revisions, incomplete sets and multi-row permutations without partial writes', async t => {
  const config = await fixture(t); await enable(config);
  const initial = await add(config, [entry('one'), entry('two'), entry('three'), entry('four')]);
  const current = await reorder(config, 'four', ['four', 'one', 'two', 'three']);
  await assert.rejects(updateTodos(config, { date, revision: initial.revision, operations: [{ type: 'reorder', id: 'one', ids: ['one', 'four', 'two', 'three'] }] }), error => error.code === 'TODO_CONFLICT' && error.current.entries[0].id === 'four');
  const before = await readTodos(config, date);
  for (const invalid of [
    { type: 'reorder', id: 'one', ids: ['one', 'two'] },
    { type: 'reorder', id: 'one', ids: ['one', 'one', 'two', 'three'] },
    { type: 'reorder', id: 'one', ids: ['one', 'missing', 'two', 'three'] },
    { type: 'reorder', id: 'missing', ids: ['four', 'one', 'two', 'three'] },
    { type: 'reorder', id: 'four', ids: ['one', 'three', 'two', 'four'] },
    { type: 'reorder', id: 'one', ids: ['one', 'four', 'two', 'three'], position: 0 },
  ]) {
    await assert.rejects(updateTodos(config, { date, revision: current.revision, operations: [invalid] }), { code: 'TODO_INVALID' });
    await assert.rejects(updateTodos(config, { date, revision: current.revision, operations: [{ type: 'upsert', entry: entry('new-unsaved') }, invalid] }), { code: 'TODO_INVALID' });
    assert.deepEqual(await readTodos(config, date), before);
  }
});

test('legacy documents without positions remain readable and migrate only through explicit moves', async t => {
  const config = await fixture(t); await enable(config);
  await add(config, [entry('one'), entry('two'), entry('three')]);
  const legacy = await readTodos(config, date);
  for (const row of legacy.entries) delete row.position;
  await atomicJson(path.join(config.dataRoot, 'todos', date + '.json'), legacy);
  validateTodoDocument(legacy);
  assert.deepEqual((await publicTodos(config, date)).entries.map(row => row.id), ['one', 'two', 'three']);
  assert.deepEqual(mergeTodoDocuments(legacy, legacy), legacy);
  await reorder(config, 'three', ['three', 'one', 'two']);
  const saved = await readTodos(config, date);
  assert.deepEqual(saved.entries.map(row => row.id), ['three', 'one', 'two']);
  assert.equal(saved.entries[0].position.updated_by, config.sourceId);
  assert.equal(saved.entries[1].position, undefined);
});

test('merge retains a move independently from remote content editing and completion evidence', async t => {
  const config = await fixture(t); await enable(config);
  const initial = await add(config, [entry('one'), entry('two'), entry('three')]);
  const other = await peer(config);
  await reorder(config, 'three', ['three', 'one', 'two']);
  const moved = await readTodos(config, date);
  await add(other, [entry('three', 'Concurrent remote edit')]);
  const editedBoard = await publicTodos(other, date);
  await mark(other, editedBoard.entries.find(row => row.id === 'three'));
  const edited = await readTodos(other, date);
  const merged = mergeTodoDocuments(moved, edited);
  assert.deepEqual(merged.entries.map(row => row.id), ['three', 'one', 'two']);
  assert.equal(merged.entries[0].text, 'Concurrent remote edit');
  assert.equal(merged.entries[0].completed, true); validateTodoDocument(merged);
  assert.deepEqual(merged.entries[0].position, moved.entries[0].position);
  assert.deepEqual(mergeTodoDocuments(edited, moved), merged);
  assert.deepEqual(mergeTodoDocuments(merged, merged), merged);
  assert.equal(todoEntryHash(initial.entries[2]), todoEntryHash(moved.entries[0]), 'a move does not invalidate an in-flight content review');
  const board = await publicTodos(other, date);
  await updateTodos(other, { date, revision: board.revision, operations: [{ type: 'remove', id: 'three' }] });
  const removed = mergeTodoDocuments(moved, await readTodos(other, date));
  assert.equal(removed.entries.some(row => row.id === 'three'), false);
  assert.equal(removed.tombstones[0].id, 'three');
});

test('concurrent independent moves converge deterministically and a subsequent move resolves a shared gap', async t => {
  const config = await fixture(t); await enable(config);
  await add(config, [entry('one'), entry('two'), entry('three'), entry('four')]);
  const other = await peer(config);
  await reorder(config, 'four', ['one', 'four', 'two', 'three']);
  await reorder(other, 'three', ['one', 'three', 'two', 'four']);
  const first = await readTodos(config, date), second = await readTodos(other, date);
  const merged = mergeTodoDocuments(first, second);
  assert.deepEqual(mergeTodoDocuments(second, first), merged);
  assert.deepEqual(mergeTodoDocuments(merged, merged), merged);
  assert.deepEqual(merged.entries.map(row => row.id), ['one', 'four', 'three', 'two']);
  assert.equal(merged.entries[1].position.rank, merged.entries[2].position.rank, 'simultaneous moves into one gap have a stable ID tie-break');
  await atomicJson(path.join(config.dataRoot, 'todos', date + '.json'), merged);
  const board = await reorder(config, 'one', ['four', 'one', 'three', 'two']);
  assert.deepEqual(board.entries.map(row => row.id), ['four', 'one', 'three', 'two']);
  assert.equal(new Set(board.entries.map(row => row.position.rank)).size, 4);
  assert.deepEqual((await publicTodos(config, date)).entries.map(row => row.id), ['four', 'one', 'three', 'two']);
});

test('position metadata is validated at the persistence boundary and cannot be supplied as user content', async t => {
  const config = await fixture(t); await enable(config);
  await add(config);
  const original = await readTodos(config, date);
  for (const rank of ['1/0', '2/2', '-0/1', 'NaN/1', '1', '1/' + '9'.repeat(4096)]) {
    const malformed = structuredClone(original); malformed.entries[0].position.rank = rank;
    assert.throws(() => validateTodoDocument(malformed), { code: 'TODO_INVALID' });
  }
  const malformed = structuredClone(original); malformed.entries[0].position.secret = 'unsupported';
  assert.throws(() => validateTodoDocument(malformed), { code: 'TODO_INVALID' });
  await assert.rejects(add(config, [{ ...entry(), position: original.entries[0].position }]), { code: 'TODO_INVALID' });
});

test('linked todo folders are rejected before any public write', async t => {
  const config = await fixture(t); await enable(config);
  const target = path.join(config.runtimeRoot, 'actual-todos'); await fs.mkdir(target, { recursive: true });
  try { await fs.symlink(target, path.join(config.dataRoot, 'todos'), process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) { t.skip('Directory symlinks unavailable'); return; } throw error; }
  await assert.rejects(add(config), { code: 'SOURCE_SYMLINK' });
  assert.deepEqual(await fs.readdir(target), []);
});

test('undo todo edits and deletion restores the same identity and wins stale tombstones in both directions', async t => {
  const config = await fixture(t); await enable(config);
  const created = await add(config);
  const edited = await add(config, [entry('entry-one', 'Changed')]);
  const deleted = await updateTodos(config, { date, revision: edited.revision, operations: [{ type: 'remove', id: 'entry-one' }] });
  const stale = await readTodos(config, date);
  await undoUserAction(config, { token: deleted.undo_token });
  const restored = await readTodos(config, date);
  for (const merged of [mergeTodoDocuments(stale, restored), mergeTodoDocuments(restored, stale)]) {
    assert.equal(merged.entries[0].id, 'entry-one'); assert.equal(merged.entries[0].text, 'Changed'); assert.equal(merged.tombstones.length, 0);
  }
  await undoUserAction(config, { token: edited.undo_token });
  assert.equal((await publicTodos(config, date)).entries[0].text, 'Implement export');
  await add(config, [entry('unrelated', 'Preserved')]);
  await undoUserAction(config, { token: created.undo_token });
  assert.deepEqual((await publicTodos(config, date)).entries.map(row => row.id), ['unrelated']);
});

test('undo editing a completed todo preserves its original completion receipt', async t => {
  const config = await fixture(t); await enable(config); const added = await add(config);
  await mark(config, added.entries[0]); const completed = (await readTodos(config, date)).entries[0];
  const edited = await add(config, [entry('entry-one', 'A newer content')]);
  await undoUserAction(config, { token: edited.undo_token });
  const restored = await readTodos(config, date);
  assert.equal(restored.entries[0].completed, true); assert.deepEqual(restored.entries[0].completion, completed.completion);
  const merged = mergeTodoDocuments(restored, { ...restored, entries: [completed] });
  assert.equal(merged.entries[0].completed, true); assert.equal(merged.entries[0].text, completed.text);
});
