import test from 'node:test';
import assert from 'node:assert/strict';
import { addProjectSourceLabels, withProjectDisplayNames, withDiarySourceLabels } from '../core/project-display-names.mjs';

test('independent homonyms use stable display numbers without turning sources into project names', () => {
  const windows = { sourceId: 'codex-windows', label: 'Local Codex', metadata: { kind: 'codex' } };
  const linux = { sourceId: 'codex-linux', label: 'Linux Codex', metadata: { kind: 'codex' } };
  const cursor = { sourceId: 'cursor-windows', label: 'Windows Cursor', metadata: { kind: 'cursor' } };
  const labels = new Map();
  addProjectSourceLabels(labels, windows, [{ id: 'primary', paths: ['C:/work/Desk'] }, { id: 'literal', paths: [] }]);
  addProjectSourceLabels(labels, linux, [{ id: 'first' }, { id: 'second' }]);
  addProjectSourceLabels(labels, cursor, [{ id: 'local', paths: ['C:/work/Desk'] }]);
  const rows = [
    { id: '1', name: 'Desk', members: ['codex-windows/primary'] },
    { id: '2', name: 'Desk', members: ['codex-linux/first'] },
    { id: '3', name: 'Desk', members: ['codex-linux/second'] },
    { id: '4', name: 'Desk (2)', members: ['codex-windows/literal'] },
    { id: '5', name: 'Desk', members: ['cursor-windows/local'] },
  ];
  const activities = new Map(rows.map(row => [row.id, [row.id === '1' ? '2026-10-01' : '2026-10-02']]));
  const projects = new Map(rows.map(row => [row.id, row]));
  const index = { projects, activities, projectSourceLabels: labels };
  const names = value => [...value.projects.values()].map(row => [row.id, row.name, row.base_name]).sort();
  const expected = [
    ['1', 'Desk', undefined], ['2', 'Desk (3)', 'Desk'], ['3', 'Desk (4)', 'Desk'],
    ['4', 'Desk (2)', undefined], ['5', 'Desk (5)', 'Desk'],
  ];
  assert.deepEqual(names(withProjectDisplayNames(index)), expected);
  assert.deepEqual(names(withProjectDisplayNames({ ...index, projects: new Map([...projects].reverse()) })), expected);
  assert.deepEqual([...projects.values()].map(row => row.name), ['Desk', 'Desk', 'Desk', 'Desk (2)', 'Desk']);
});

test('published platform paths can distinguish projects inside the same source', () => {
  const source = { sourceId: 'codex-shared', label: 'Coding diary', metadata: { kind: 'codex' } };
  const labels = addProjectSourceLabels(new Map(), source, [
    { id: 'a', paths: ['//?/C:/work/shared'] }, { id: 'b', paths: ['/home/lab/shared'] }, { id: 'c', paths: ['/Users/lab/shared'] },
  ]);
  assert.deepEqual([...labels.values()], ['codex', 'win-codex', 'linux-codex', 'mac-codex']);
});

test('a real user-maintained project name containing Codex stays unchanged', () => {
  const project = { id: 'manual-name', name: 'AIdiary-Codex', manual: true };
  const result = withProjectDisplayNames({ projects: new Map([[project.id, project]]), activities: new Map() });
  assert.equal(result.projects.get(project.id).name, 'AIdiary-Codex');
  assert.equal(Object.hasOwn(result.projects.get(project.id), 'base_name'), false);
});

test('merged original names remain literal while source hints and duplicate display names are separate', () => {
  const members = ['desktop/p', 'laptop/p'];
  const project = { id: 'merged', name: 'AIdiary', members };
  const index = { projects: new Map([[project.id, project]]), activities: new Map(), publishedKeys: new Map(members.map(member => [member, { identity: { name: 'AIdiary' } }])), projectSourceLabels: new Map(members.map(member => [member, 'win-codex'])) };
  const displayed = withProjectDisplayNames(index).projects.get('merged');
  assert.equal(displayed.name, 'AIdiary');
  assert.deepEqual(displayed.original_projects.map(source => source.name), ['AIdiary', 'AIdiary']);
  assert.deepEqual(displayed.original_projects.map(source => source.source_label), ['win-codex-1', 'win-codex-2']);
  assert.equal(displayed.original_projects[1].display_name, 'AIdiary (2)');
});

test('unknown or conflicting OS evidence never inherits the reader host and Work virtual paths imply no OS', () => {
  const labels = addProjectSourceLabels(new Map(), { sourceId: 'codex-win', label: 'Local Codex', metadata: { kind: 'codex' } }, [{ id: 'unknown', paths: [] }, { id: 'mixed', paths: ['C:/repo', '/home/lab/repo'] }]);
  assert.deepEqual([...labels.values()], ['codex', 'codex', 'codex']);
  const chatgpt = addProjectSourceLabels(new Map(), { sourceId: 'chatgpt', metadata: { kind: 'chatgpt' } }, [{ id: 'work', paths: ['C:/work/.chatgpt-projects/g-p-opaque'] }]);
  assert.deepEqual([...chatgpt.values()], ['chatgpt', 'chatgpt']);
});

test('diary source labels are read-only, day-scoped and disambiguate same-platform endpoints by their registered slot', () => {
  const endpoint = slot => `d${'a'.repeat(32)}-codex-${slot}`;
  const entries = [2, 4].map(slot => ({ source_id: endpoint(slot), project_id: 'p', work: ['Unchanged fact'] }));
  const index = { projectSourceLabels: new Map(entries.map(entry => [`${entry.source_id}/p`, 'win-codex'])) };
  const original = [{ date: '2026-11-22', projects: [{ sourceEntries: entries }, { sourceEntries: [entries[0]] }] }];
  const displayed = withDiarySourceLabels(index, original);
  assert.deepEqual(Object.values(displayed[0].projects[0].source_labels), ['win-codex-2', 'win-codex-4']);
  assert.deepEqual(Object.values(displayed[0].projects[1].source_labels), ['win-codex'], 'single-source details also carry their source');
  assert.equal(Object.hasOwn(original[0].projects[0], 'source_labels'), false);
  assert.equal(displayed[0].projects[0].sourceEntries, entries);
});
