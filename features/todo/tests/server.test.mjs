import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { updateSettings } from '../../../core/settings.mjs';
import { withUserDataLock, writePreferencePatch } from '../../../core/preferences.mjs';
import { applyTodoReview, todoEntryHash, updateTodos } from '../backend/store.mjs';
import { fixture } from '../../../tests/helpers/server.mjs';

test('todo endpoints allow active and completed removal while enforcing feature, origin, revision and metadata guards', async () => {
  const f = await fixture();
  try {
    Object.assign(f.config, { localRoot: f.config.runtimeRoot, configFile: path.join(f.config.runtimeRoot, 'config.json'), sourceKind: 'codex' });
    await fs.writeFile(f.config.configFile, JSON.stringify({ sourceId: f.config.sourceId, sourceKind: 'codex', writerId: 'private-identity' }));
    const date = '2026-10-14', route = `${f.service.url}/api/todos`;
    const read = async () => (await fetch(route + '?date=' + date)).json();
    const row = { id: 'todo-one', project_id: 'project-1', project_name: '真实接口项目', text: 'Complete export' };
    const unfinished = { ...row, id: 'todo-active', text: 'No longer needed' };
    const post = (body, extraHeaders = {}) => fetch(route, { method: 'POST', headers: { Origin: f.service.url, 'Content-Type': 'application/json', ...extraHeaders }, body: JSON.stringify(body) });
    let current = await read();
    assert.equal(current.enabled, false); assert.equal(current.entries.length, 0);
    const change = { date, revision: current.revision, operations: [row, unfinished].map(entry => ({ type: 'upsert', entry })) };
    assert.equal((await post(change)).status, 403);
    assert.equal((await post({ date, revision: current.revision, operations: [{ type: 'remove', id: row.id }] })).status, 403);
    assert.equal((await fetch(route, { method: 'POST', body: '{}' })).status, 403);
    assert.equal((await post(change, { Origin: 'https://attacker.example' })).status, 403);
    await updateSettings(f.config, { todoEnabled: true });
    assert.equal((await read()).enabled, true);
    assert.equal((await post(change, { 'Content-Type': 'text/plain' })).status, 400);
    const written = await post(change); assert.equal(written.status, 200); current = await written.json();
    assert.equal(current.entries[0].completed, false);
    const stale = await post(change); assert.equal(stale.status, 409); assert.equal((await stale.json()).current.entries.length, 2);
    assert.equal((await post({ date, revision: current.revision, operations: [{ type: 'upsert', entry: { ...row, completed: true } }] })).status, 400);
    const removeActive = { date, revision: current.revision, operations: [{ type: 'remove', id: unfinished.id }] };
    assert.equal((await post(removeActive, { Origin: 'https://attacker.example' })).status, 403);
    const activeRemoved = await post(removeActive); assert.equal(activeRemoved.status, 200); current = await activeRemoved.json();
    assert.equal(current.entries.length, 1); assert.equal(current.entries[0].id, row.id); assert.equal(current.tombstones[0].id, unfinished.id);
    const staleRemove = await post(removeActive); assert.equal(staleRemove.status, 409); assert.equal((await staleRemove.json()).error, 'TODO_CONFLICT');
    await applyTodoReview(f.config, [{ date, id: row.id, entry_hash: todoEntryHash(current.entries[0]), completed: true, evidence: [{ fact_id: 'fixture', date, member_key: f.config.sourceId + '/project-1', quote: 'Export implemented and tested in a fixture.' }] }], { provider: 'synthetic_test', receipt_id: null, authentication_verified: false });
    current = await read();
    assert.equal(current.entries[0].completed, true);
    assert.equal((await post({ date, revision: current.revision, operations: [{ type: 'remove', id: row.id }] })).status, 200);
    current = await read(); assert.equal(current.entries.length, 0); assert.equal(current.tombstones.length, 2);
    assert.equal((await fetch(route + '?date=2026-02-30')).status, 400);
    assert.equal((await fetch(route, { method: 'POST', headers: { Origin: f.service.url, 'Content-Type': 'application/json' }, body: 'x'.repeat(300000) })).status, 413);
    assert.equal((await fetch(`${f.service.url}/todos.js`)).status, 200);
    assert.equal((await fetch(`${f.service.url}/todo-resize.js`)).status, 200);
    assert.equal(f.updates(), 0);
  } finally { await f.close(); }
});

test('view-only todo endpoints retain readable published tasks and forbid every mutation', async () => {
  const f = await fixture({ viewer: true });
  try {
    const result = await fetch(`${f.service.url}/api/todos?date=2026-10-14`);
    assert.equal(result.status, 200); assert.equal((await result.json()).viewOnly, true);
    const mutation = await fetch(`${f.service.url}/api/todos`, { method: 'POST', headers: { Origin: f.service.url, 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(mutation.status, 403); assert.deepEqual(await mutation.json(), { accepted: false, reason: 'view_only' });
  } finally { await f.close(); }
});

test('reference-only GET validates its representation and serves reviewed tasks without reopening the project archive', async () => {
  const f = await fixture();
  try {
    const date = '2026-10-14', route = `${f.service.url}/api/todos?date=${date}`;
    assert.equal((await fetch(route + '&representation=unknown')).status, 400, 'disabled reads still reject unknown representations');
    await withUserDataLock(f.config, () => writePreferencePatch(f.config, { todoEnabled: true }));
    let board = await (await fetch(route + '&representation=references')).json();
    board = await updateTodos(f.config, { date, revision: board.revision, operations: [{ type: 'upsert', entry: { id: 'referenced', project_ref: 'project-1', text: 'Reviewed task' } }] });
    await applyTodoReview(f.config, [{ date, id: 'referenced', entry_hash: todoEntryHash(board.entries[0]), completed: true, evidence: [{ fact_id: 'fixture', date, member_key: f.config.sourceId + '/project-1', quote: 'Completed synthetic task' }] }], { provider: 'synthetic_test', receipt_id: null });
    const todoFile = path.join(f.config.dataRoot, 'todos', date + '.json'), before = await fs.readFile(todoFile, 'utf8');
    await fs.writeFile(path.join(f.config.dataRoot, 'sources', f.config.sourceId, 'active.json'), JSON.stringify({ schema_version: 99, version: '../invalid' }));
    const response = await fetch(route + '&representation=references'); assert.equal(response.status, 200);
    board = await response.json(); assert.equal(board.entries[0].completed, true);
    assert.equal(board.entries[0].project_id, undefined); assert.equal(board.entries[0].project_name, undefined);
    assert.equal(board.entries[0].content_hash, todoEntryHash(JSON.parse(before).entries[0]));
    assert.equal(await fs.readFile(todoFile, 'utf8'), before);
    assert.equal((await fetch(route)).status, 500, 'default projected reads continue validating the unavailable catalog');
    assert.equal((await fetch(route + '&representation=unknown')).status, 400);
    assert.equal((await fetch(route + '&representation=')).status, 400);
    assert.equal((await fetch(`${f.service.url}/api/todos?date=2026-02-30&representation=references`)).status, 400);
  } finally { await f.close(); }
});
