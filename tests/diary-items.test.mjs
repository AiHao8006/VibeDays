import test from 'node:test';
import assert from 'node:assert/strict';
import { diaryItems } from '../shared/diary-items.js';

test('legacy detail categories flatten to one stable list with exact member attribution', () => {
  const sourceEntries = [{ source_id: 'codex-win', project_id: 'project', work: ['Task'], results: ['Result'] }, { source_id: 'cursor-linux', project_id: 'project', work: ['Task'], results: [] }];
  const project = { work: ['Task', 'Task'], results: ['Result'], blockers: ['Blocked'], next_steps: [], sourceEntries, item_sources: { work: [['codex-win/project', 'cursor-linux/project'], ['codex-win/project']], results: [['codex-win/project']], blockers: [[]], next_steps: [] } };
  const items = diaryItems(project);
  assert.deepEqual(items.map(item => item.text), ['Task', 'Result', 'Blocked']);
  assert.deepEqual(items[0].source_members, ['codex-win/project', 'cursor-linux/project']);
  assert.deepEqual(items[2].source_members, []);
  assert.deepEqual(diaryItems(project), items);
  assert.notEqual(diaryItems({ work: ['10²', '102'] }).length, 1);
  assert.deepEqual(diaryItems({ items }), items);
});
