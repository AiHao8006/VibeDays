import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, scriptsRoot, workspaceRoot } from '../../../core/common.mjs';
import { withUserDataLock, writePreferencePatch } from '../../../core/preferences.mjs';
import todo from '../index.mjs';
import { historyAnnotations } from '../backend/history.mjs';
import { todoEntryHash, validateTodoDocument } from '../backend/store.mjs';

const date = '2026-10-23';
const stamp = { updated_at: '2026-10-22T08:00:00.000Z', change_id: 'synthetic-history-change', updated_by: 'codex-todo-history' };
const catalog = {
  projects: [{ id: 'canonical', name: 'Shared name', members: ['source/one', 'source/two'] }, { id: 'other', name: 'Shared name', members: ['source/other'] }],
  aliases: { 'old-id': 'canonical' },
};
async function fixture(t, enabled = true) {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'todo-history-'));
  const config = { workspaceRoot, scriptsRoot, runtimeRoot: path.join(root, 'runtime'), dataRoot: path.join(root, 'data'), sourceId: stamp.updated_by };
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  if (enabled) await withUserDataLock(config, () => writePreferencePatch(config, { todoEnabled: true }));
  return { root, config };
}
function entry(id, project_ref = { id: 'old-id', members: ['source/one', 'source/two'] }, completed = false) {
  const row = { id, project_ref, text: 'Synthetic retained task', completed, ...stamp };
  if (completed) row.completion = {
    reviewed_at: stamp.updated_at, model: 'synthetic-test', reasoning: 'test', reason: 'Synthetic evidence supports completion.',
    evidence: [{ fact_id: 'synthetic-fact', date: '2026-10-22', member_key: 'source/one', quote: 'Synthetic task completed.' }],
    entry_hash: todoEntryHash(row), reviewed_version: { ...stamp }, provider: 'synthetic_test', authentication_verified: false, receipt_id: null,
  };
  return row;
}
async function save(config, day, entries, tombstones = []) {
  const document = { schema_version: 2, date: day, revision: 1, entries, tombstones };
  validateTodoDocument(document);
  await atomicJson(path.join(config.dataRoot, 'todos', day + '.json'), document);
}
async function snapshot(root, prefix = '') {
  const result = [];
  for (const item of (await fs.readdir(root, { withFileTypes: true })).sort((one, two) => one.name.localeCompare(two.name))) {
    const relative = prefix + item.name, absolute = path.join(root, item.name);
    if (item.isDirectory()) result.push([relative + '/'], ...await snapshot(absolute, relative + '/'));
    else result.push([relative, (await fs.readFile(absolute)).toString('base64')]);
  }
  return result;
}

test('history counts active and completed retained tasks, excludes deletion and future days, and writes nothing', async t => {
  const { root, config } = await fixture(t);
  await save(config, '2026-10-21', [entry('retained'), entry('finished', 'old-id', true), entry('deleted')]);
  await save(config, date, [entry('current', 'canonical'), entry('other-project', 'other')], [{ id: 'deleted', ...stamp }]);
  await save(config, '2026-10-24', [entry('future')]);
  // An unusable archive confirms that the supplied catalog is reused rather
  // than independently loading the timeline for Todo presentation.
  await atomicJson(path.join(config.dataRoot, 'integrated', 'active.json'), { invalid: 'synthetic archive' });
  const before = await snapshot(root);
  assert.deepEqual(await todo.historyAnnotations({ config, catalog, date }), {
    state: 'ready', projects: { canonical: { active: 2, completed: 1 }, other: { active: 1, completed: 0 } }, unresolved: 0,
  });
  assert.deepEqual(await snapshot(root), before);
});

test('history binds verified aliases and complete members without inferring identity from names or surviving split branches', async t => {
  const { config } = await fixture(t);
  const split = { ...catalog, projects: [
    { id: 'canonical', name: 'Shared name', members: ['source/one'] },
    { id: 'other', name: 'Shared name', members: ['source/two'] },
  ] };
  const legacy = (id, project_id, project_name) => ({ id, project_id, project_name, text: 'Synthetic legacy task', completed: false, ...stamp });
  await save(config, date, [
    entry('alias', 'old-id'), entry('member', { id: 'renamed-id', members: ['source/one'] }),
    entry('split'), entry('missing-member', { id: 'canonical', members: ['source/one', 'source/missing'] }),
    entry('unknown', 'Shared name'), legacy('legacy-id', 'old-id', 'Historical name'),
    legacy('manual', 'manual:canonical', 'Shared name'), legacy('namesake', 'missing-project', 'Shared name'),
  ]);
  assert.deepEqual(await historyAnnotations({ config, catalog: split, date }), {
    state: 'ready', projects: { canonical: { active: 3, completed: 0 }, other: { active: 0, completed: 0 } }, unresolved: 5,
  });
});

test('history keeps retained completed tasks on a later empty diary-day board', async t => {
  const { config } = await fixture(t);
  await save(config, '2026-10-21', [entry('finished', 'canonical', true)]);
  assert.deepEqual(await historyAnnotations({ config, catalog, date }), {
    state: 'ready', projects: { canonical: { active: 0, completed: 1 }, other: { active: 0, completed: 0 } }, unresolved: 0,
  });
});

test('an enabled empty Todo history read creates no board or runtime files', async t => {
  const { root, config } = await fixture(t), before = await snapshot(root);
  assert.deepEqual(await historyAnnotations({ config, catalog, date }), {
    state: 'ready', projects: { canonical: { active: 0, completed: 0 }, other: { active: 0, completed: 0 } }, unresolved: 0,
  });
  assert.deepEqual(await snapshot(root), before);
});

test('disabled Todo history is explicit and does not create a data directory', async t => {
  const { root, config } = await fixture(t, false);
  assert.deepEqual(await historyAnnotations({ config, catalog, date }), { state: 'disabled', projects: {}, unresolved: 0 });
  assert.deepEqual(await fs.readdir(root), []);
});

test('invalid Todo documents and dates remain errors for the host to report unavailable', async t => {
  const { config } = await fixture(t);
  await atomicJson(path.join(config.dataRoot, 'todos', date + '.json'), { schema_version: 2, date, revision: 0, entries: [{ invalid: true }], tombstones: [] });
  await assert.rejects(historyAnnotations({ config, catalog, date }), { code: 'TODO_INVALID' });
  await assert.rejects(historyAnnotations({ config, catalog, date: '2026-02-30' }), { code: 'TODO_INVALID' });
});
