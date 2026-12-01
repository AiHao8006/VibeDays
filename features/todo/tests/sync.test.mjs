import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { runSync, readRemoteSnapshot } from '../../../core/sync.mjs';
import { readPreferences, PREFERENCE_DEFAULTS } from '../../../core/preferences.mjs';
import { applyTodoReview, publicTodos, readTodos, todoEntryHash, updateTodos } from '../backend/store.mjs';
import { fixture, userOptions, setPreferences } from '../../../tests/helpers/sync.mjs';

async function editTodo(config, id, text) {
  const board = await publicTodos(config, '2026-10-14');
  return updateTodos(config, { date: board.date, revision: board.revision, operations: [{ type: 'upsert', entry: { id, project_id: 'project-synthetic', project_name: 'Synthetic sync fixture', text } }] });
}

test('shared preferences and todos synchronize without a source publication or model and remain field/item scoped', async t => {
  const f = await fixture(t), [first, second] = await Promise.all(['codex-user-a', 'codex-user-b'].map(id => f.config(id)));
  await setPreferences(first, { todoEnabled: true, uiLanguage: 'en', port: 4411 });
  await editTodo(first, 'first-task', 'Synthetic first task');
  const uploaded = await runSync(first, userOptions());
  assert.equal(uploaded.state, 'synced', JSON.stringify(uploaded)); assert.equal(uploaded.pending, false);
  const downloaded = await runSync(second, userOptions({ pullOnly: true })); assert.equal(downloaded.state, 'synced');
  assert.deepEqual(await readPreferences(second), { ...PREFERENCE_DEFAULTS, todoEnabled: true, uiLanguage: 'en' });
  assert.equal((await readTodos(second, '2026-10-14')).entries[0].text, 'Synthetic first task');
  await setPreferences(second, { uiLanguage: 'zh', port: 4422 });
  await editTodo(second, 'second-task', 'Synthetic second task');
  assert.equal((await runSync(second, userOptions())).pending, false);
  assert.equal((await runSync(first, userOptions({ pullOnly: true }))).state, 'synced');
  assert.equal((await readPreferences(first)).uiLanguage, 'zh');
  assert.equal((await readPreferences(first)).todoEnabled, true);
  assert.deepEqual((await readTodos(first, '2026-10-14')).entries.map(row => row.id).sort(), ['first-task', 'second-task']);
  const remote = await readRemoteSnapshot(first);
  assert.equal(JSON.parse(await fs.readFile(path.join(remote.root, 'preferences', 'sources', first.sourceId + '.json'))).port, 4411);
  assert.equal(JSON.parse(await fs.readFile(path.join(remote.root, 'preferences', 'sources', second.sourceId + '.json'))).port, 4422);
  assert.equal(await fs.stat(path.join(remote.root, 'sources')).catch(() => null), null);
});

test('a non-fast-forward retry retains simultaneous different todo edits and a remote removal tombstone', async t => {
  const f = await fixture(t), [first, second] = await Promise.all(['codex-user-a', 'codex-user-b'].map(id => f.config(id)));
  await setPreferences(first, { todoEnabled: true });
  await editTodo(first, 'remove-me', 'Synthetic completed task');
  const entry = (await readTodos(first, '2026-10-14')).entries[0];
  await applyTodoReview(first, [{ date: '2026-10-14', id: entry.id, entry_hash: todoEntryHash(entry), completed: true, evidence: [{ fact_id: 'fixture-fact', date: '2026-10-14', member_key: 'fixture/project', quote: 'Synthetic test success' }], reason: 'Synthetic fixture only' }]);
  assert.equal((await runSync(first, userOptions())).pending, false);
  await runSync(second, userOptions({ pullOnly: true }));
  await editTodo(first, 'first-added', 'Added concurrently on first');
  await editTodo(second, 'second-added', 'Added concurrently on second');
  const board = await publicTodos(second, '2026-10-14');
  await updateTodos(second, { date: board.date, revision: board.revision, operations: [{ type: 'remove', id: 'remove-me' }] });
  let raced = false;
  const uploaded = await runSync(first, userOptions({ beforePush: async ({ attempt }) => {
    if (attempt || raced) return; raced = true;
    const concurrent = await runSync(second, userOptions()); assert.equal(concurrent.pending, false, JSON.stringify(concurrent));
  } }));
  assert.equal(uploaded.pending, false, JSON.stringify(uploaded));
  const document = await readTodos(first, '2026-10-14');
  assert.deepEqual(document.entries.map(row => row.id).sort(), ['first-added', 'second-added']);
  assert.equal(document.tombstones[0].id, 'remove-me');
  await runSync(second, userOptions({ pullOnly: true }));
  assert.deepEqual((await readTodos(second, '2026-10-14')).entries.map(row => row.id).sort(), ['first-added', 'second-added']);
});

test('an edit made while uploading stays local and pending, then uploads on the next model-free sync', async t => {
  const f = await fixture(t), first = await f.config('codex-user-a');
  await setPreferences(first, { todoEnabled: true }); await editTodo(first, 'task', 'Before networking');
  const uploading = await runSync(first, userOptions({ beforePush: async () => { await editTodo(first, 'task', 'Edited while Git was networking'); } }));
  assert.equal(uploading.pending, true); assert.equal(uploading.state, 'pending');
  assert.equal((await readTodos(first, '2026-10-14')).entries[0].text, 'Edited while Git was networking');
  const oldRemote = await readRemoteSnapshot(first);
  assert.equal(JSON.parse(await fs.readFile(path.join(oldRemote.root, 'todos', '2026-10-14.json'))).entries[0].text, 'Before networking');
  const completed = await runSync(first, userOptions()); assert.equal(completed.pending, false);
  const newRemote = await readRemoteSnapshot(first);
  assert.equal(JSON.parse(await fs.readFile(path.join(newRemote.root, 'todos', '2026-10-14.json'))).entries[0].text, 'Edited while Git was networking');
});

test('model-free sync preserves rolling-board manual order through a push race with content review and deletion', async t => {
  const f = await fixture(t), [first, second] = await Promise.all(['codex-order-a', 'codex-order-b'].map(id => f.config(id)));
  const yesterday = '2026-10-13', today = '2026-10-14';
  await setPreferences(first, { todoEnabled: true });
  let board = await publicTodos(first, yesterday);
  await updateTodos(first, { date: yesterday, revision: board.revision, operations: ['old-one', 'old-two'].map(id => ({ type: 'upsert', entry: { id, project_id: 'project-synthetic', project_name: 'Order sync fixture', text: id } })) });
  await editTodo(first, 'today-task', 'Original content');
  assert.equal((await runSync(first, userOptions())).pending, false);
  assert.equal((await runSync(second, userOptions({ pullOnly: true }))).state, 'synced');
  board = await publicTodos(first, today);
  await updateTodos(first, { date: today, revision: board.revision, operations: [{ type: 'reorder', id: 'today-task', ids: ['today-task', 'old-one', 'old-two'] }] });
  await editTodo(second, 'today-task', 'Content edited on the other device');
  const reviewed = (await publicTodos(second, today)).entries.find(row => row.id === 'today-task');
  await applyTodoReview(second, [{ date: today, id: reviewed.id, entry_hash: todoEntryHash(reviewed), completed: true, evidence: [{ fact_id: 'order-fixture-fact', date: today, member_key: 'fixture/project', quote: 'Synthetic completion after the content edit.' }], reason: 'Synthetic fixture only' }], { provider: 'synthetic_test', authentication_verified: false, receipt_id: null });
  await editTodo(second, 'new-task', 'Added independently');
  board = await publicTodos(second, today);
  await updateTodos(second, { date: today, revision: board.revision, operations: [{ type: 'remove', id: 'old-two' }] });
  let raced = false;
  const uploaded = await runSync(first, userOptions({ beforePush: async ({ attempt }) => {
    if (attempt || raced) return; raced = true;
    const concurrent = await runSync(second, userOptions()); assert.equal(concurrent.pending, false, JSON.stringify(concurrent));
  } }));
  assert.equal(raced, true); assert.equal(uploaded.state, 'synced', JSON.stringify(uploaded)); assert.equal(uploaded.pending, false);
  board = await publicTodos(first, today);
  assert.deepEqual(board.entries.map(row => row.id), ['today-task', 'old-one', 'new-task']);
  assert.equal(board.entries[0].text, 'Content edited on the other device'); assert.equal(board.entries[0].completed, true);
  assert.equal(board.entries[1].origin_date, yesterday);
  assert.equal(board.tombstones[0].id, 'old-two');
  assert.equal((await runSync(second, userOptions({ pullOnly: true }))).state, 'synced');
  assert.deepEqual((await publicTodos(second, today)).entries, board.entries);
  const before = await f.head();
  assert.equal((await runSync(first, userOptions())).pending, false);
  assert.equal(await f.head(), before, 'repeating an unchanged ordering upload creates no commit');
});

test('an order changed during upload remains pending locally and uploads on the next model-free sync', async t => {
  const f = await fixture(t), first = await f.config('codex-order-a');
  await setPreferences(first, { todoEnabled: true });
  await editTodo(first, 'one', 'First'); await editTodo(first, 'two', 'Second');
  let moved = false;
  const uploading = await runSync(first, userOptions({ beforePush: async () => {
    if (moved) return; moved = true;
    const board = await publicTodos(first, '2026-10-14');
    await updateTodos(first, { date: board.date, revision: board.revision, operations: [{ type: 'reorder', id: 'two', ids: ['two', 'one'] }] });
  } }));
  assert.equal(uploading.pending, true); assert.equal(uploading.state, 'pending');
  assert.deepEqual((await publicTodos(first, '2026-10-14')).entries.map(row => row.id), ['two', 'one']);
  const oldRemote = await readRemoteSnapshot(first);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(oldRemote.root, 'todos', '2026-10-14.json'))).entries.map(row => row.id), ['one', 'two']);
  const completed = await runSync(first, userOptions()); assert.equal(completed.state, 'synced'); assert.equal(completed.pending, false);
  const newRemote = await readRemoteSnapshot(first);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(newRemote.root, 'todos', '2026-10-14.json'))).entries.map(row => row.id), ['two', 'one']);
});

test('reference-only rows and legacy rows synchronize together without copying display-name snapshots', async t => {
  const f = await fixture(t), [first, second] = await Promise.all(['codex-reference-a', 'codex-reference-b'].map(id => f.config(id)));
  await setPreferences(first, { todoEnabled: true });
  await editTodo(first, 'legacy', 'Legacy custom project task');
  let board = await publicTodos(first, '2026-10-14');
  const project_ref = { id: 'former-display-id', members: ['source-one/project-one', 'source-two/project-two'] };
  await updateTodos(first, { date: board.date, revision: board.revision, operations: [{ type: 'upsert', entry: { id: 'linked', project_ref, text: 'Referenced task' } }] });
  assert.equal((await runSync(first, userOptions())).pending, false);
  assert.equal((await runSync(second, userOptions({ pullOnly: true }))).state, 'synced');
  let document = await readTodos(second, '2026-10-14');
  assert.equal(document.schema_version, 2); assert.equal(document.entries.length, 2);
  const linked = document.entries.find(entry => entry.id === 'linked');
  assert.deepEqual(linked.project_ref, project_ref); assert.equal(linked.project_name, undefined); assert.equal(linked.project_id, undefined);
  assert.equal(document.entries.find(entry => entry.id === 'legacy').project_name, 'Synthetic sync fixture');
  board = await publicTodos(second, '2026-10-14');
  await updateTodos(second, { date: board.date, revision: board.revision, operations: [{ type: 'upsert', entry: { id: 'linked', project_ref, text: 'Edited on second device' } }] });
  assert.equal((await runSync(second, userOptions())).pending, false);
  assert.equal((await runSync(first, userOptions({ pullOnly: true }))).state, 'synced');
  document = await readTodos(first, '2026-10-14');
  assert.equal(document.entries.find(entry => entry.id === 'linked').text, 'Edited on second device');
  assert.deepEqual(document, await readTodos(second, '2026-10-14'));
  const remote = await readRemoteSnapshot(first);
  const transferred = JSON.parse(await fs.readFile(path.join(remote.root, 'todos', '2026-10-14.json'))).entries.find(entry => entry.id === 'linked');
  assert.deepEqual(transferred.project_ref, project_ref); assert.equal(transferred.project_name, undefined);
});
