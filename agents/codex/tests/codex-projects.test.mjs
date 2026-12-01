import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { scriptsRoot, workspaceRoot, atomicJson, hash } from '../../../core/common.mjs';
import { readCodexProjects, sortDiaryProjects, codexMetadataRevision, workProjectDirectory } from '../projects.mjs';
import { isOpaqueProjectName } from '../../../shared/project-names.mjs';

async function fixture(t, { migrated = false } = {}) {
  const temporary = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(temporary, { recursive: true });
  const root = await fs.mkdtemp(path.join(temporary, 'membership-'));
  const config = { scriptsRoot, workspaceRoot, runtimeRoot: path.join(root, 'runtime'), codexHome: path.join(root, 'source') };
  await fs.mkdir(config.codexHome, { recursive: true });
  const actualRoot = path.join(root, 'actual');
  const db = new DatabaseSync(path.join(config.codexHome, 'state_5.sqlite'));
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE projects(id TEXT,name TEXT,position INTEGER); CREATE TABLE project_roots(project_id TEXT,path TEXT,position INTEGER); CREATE TABLE threads(id TEXT,cwd TEXT,project_id TEXT,source TEXT,recency_at_ms INTEGER); CREATE TABLE thread_spawn_edges(parent_thread_id TEXT,child_thread_id TEXT);');
  for (const [id, name, directory] of [['native-real', 'Actual', actualRoot], ['native-projection', 'Cloud projection', path.join(root, 'cloud')]]) {
    db.prepare('INSERT INTO projects VALUES(?,?,?)').run(id, name, 0);
    db.prepare('INSERT INTO project_roots VALUES(?,?,0)').run(id, directory);
  }
  for (const [id, projectId, recency] of [['native', 'native-real', 20], ['legacy', null, 40], ['outside', 'native-real', 90], ['early', null, 10], ['child', null, 30]]) db.prepare('INSERT INTO threads VALUES(?,?,?,?,?)').run(id, actualRoot, projectId, '{}', recency);
  db.prepare('INSERT INTO thread_spawn_edges VALUES(?,?)').run('outside', 'child');
  const global = {
    'local-projects': { 'legacy-real': { name: 'Actual', rootPaths: [actualRoot] } },
    'pinned-project-ids': ['legacy-real'],
    'app-server-project-id-by-legacy-project-id-by-host': { ['local:' + config.codexHome]: { 'legacy-real': 'native-real', 'g-p-cloud': 'native-projection' } },
    'app-server-projects-migration-by-host': { ['local:' + config.codexHome]: { projectsMigrated: true, threadAssignmentsMigrated: migrated } },
    'thread-project-assignments': { legacy: { projectId: 'legacy-real', projectKind: 'local' } },
    'projectless-thread-ids': ['outside'],
  };
  await atomicJson(path.join(config.codexHome, '.codex-global-state.json'), global);
  t.after(async () => { db.close(); assert.ok(root.startsWith(temporary + path.sep)); await fs.rm(root, { recursive: true, force: true }); });
  return { config, db, global, actualRoot };
}

async function sourceHashes(config) {
  const result = {};
  for (const name of await fs.readdir(config.codexHome)) result[name] = hash(await fs.readFile(path.join(config.codexHome, name)));
  return result;
}

test('safe main plus WAL snapshots expose native and legacy membership without modifying Codex files', async t => {
  const f = await fixture(t), before = await sourceHashes(f.config);
  // All project and thread inserts are still in WAL: ignoring WAL loses membership.
  const catalog = await readCodexProjects(f.config);
  assert.equal(catalog.projects.length, 1);
  assert.equal(catalog.projects[0].codex_project_id, 'native-real');
  assert.equal(catalog.projects[0].pinned, true);
  assert.equal(catalog.projects[0].latest_activity, 40);
  assert.equal(catalog.resolveMembership('native').status, 'project');
  assert.equal(catalog.resolveMembership('legacy').evidence[0].source, 'legacy_thread_assignment');
  assert.deepEqual(await sourceHashes(f.config), before);
  assert.deepEqual(await fs.readdir(path.join(f.config.runtimeRoot, 'project-metadata')), []);
});

test('explicit outside wins over a native project, children inherit it, and migration null stays unknown', async t => {
  const f = await fixture(t), catalog = await readCodexProjects(f.config);
  assert.equal(catalog.resolveMembership('outside').status, 'projectless');
  assert.equal(catalog.resolveMembership('child').status, 'projectless');
  const unknown = catalog.resolveMembership('early');
  assert.equal(unknown.status, 'unknown');
  assert.equal(unknown.project_id, catalog.projects[0].id);
  assert.equal(unknown.evidence[0].source, 'directory_fallback');
  const original = { id: 'message', sessionId: 'outside', cwd: f.actualRoot, projectId: catalog.projects[0].id, projectName: 'Actual', title: 'Outside', text: 'Content' };
  const assigned = catalog.assignMessageProject(original);
  assert.match(assigned.projectId, /^topic-outside-/);
  assert.deepEqual(Object.keys(assigned), Object.keys(original));
  assert.equal(catalog.assignMessageProject({ ...original, sessionId: 'child' }).projectId, assigned.projectId);
  assert.equal(catalog.classifyProjectRow({ project_id: catalog.projects[0].id, source_refs: ['early'] }).membership_status, 'unknown');
  assert.equal(catalog.classifyProjectRow({ project_id: catalog.projects[0].id, source_refs: ['early'] }).kind, 'codex_project');
});

test('native null is explicit outside only after thread membership migration completes', async t => {
  const f = await fixture(t, { migrated: true }), catalog = await readCodexProjects(f.config);
  assert.equal(catalog.resolveMembership('early').status, 'projectless');
  assert.equal(catalog.resolveMembership('legacy').status, 'project');
  assert.equal(catalog.resolveMembership('unknown-unrecorded', { cwd: f.actualRoot }).status, 'unknown');
});

test('project and outside rows are classified separately; pinned groups use activity then order', async t => {
  const f = await fixture(t), catalog = await readCodexProjects(f.config), id = catalog.projects[0].id;
  assert.equal(catalog.classifyProjectRow({ project_id: id, source_refs: ['native', 'outside'] }).membership_status, 'mixed');
  assert.equal(catalog.classifyProjectRow({ project_id: id, source_refs: ['native', 'early'] }).membership_status, 'mixed', 'an unknown directory fallback cannot erase another thread’s explicit native membership');
  assert.equal(catalog.classifyProjectRow({ project_id: id, source_refs: ['outside', 'early'] }).membership_status, 'projectless', 'projectless and directory fallback records contain no positive native assignment');
  assert.equal(catalog.classifyProjectRow({ project_id: 'topic-nature', source_refs: ['outside'] }).kind, 'external');
  assert.equal(catalog.classifyProjectRow({ project_id: 'native-projection', source_refs: [] }).kind, 'external');
  const rows = [{ id: 'outside', kind: 'external', latest_activity: 100 }, { id: 'old-pin', kind: 'codex_project', pinned: true, pinned_order: 0, latest_activity: 1 }, { id: 'new-pin', kind: 'codex_project', pinned: true, pinned_order: 2, latest_activity: 20 }, { id: 'new-unpinned', kind: 'codex_project', latest_activity: 90 }];
  assert.deepEqual(sortDiaryProjects(rows).map(row => row.id), ['new-pin', 'old-pin', 'new-unpinned', 'outside']);
});

test('only selected global metadata changes the revision and existing membership cache refreshes', async t => {
  const f = await fixture(t);
  const first = await codexMetadataRevision(f.config);
  await atomicJson(path.join(f.config.codexHome, '.codex-global-state.json'), { ...f.global, 'unrelated-window-position': { x: 99, y: 101 } });
  assert.equal((await codexMetadataRevision(f.config)).revision, first.revision);
  const catalog = await readCodexProjects(f.config);
  assert.equal(catalog.resolveMembership('native').status, 'project');
  await atomicJson(path.join(f.config.codexHome, '.codex-global-state.json'), { ...f.global, 'projectless-thread-ids': ['outside', 'native'] });
  assert.notEqual((await codexMetadataRevision(f.config)).revision, first.revision);
  assert.equal((await readCodexProjects(f.config)).resolveMembership('native').status, 'projectless');
});

test('Work storage roots retain stable identity without adopting their storage ID as a fixed name', async t => {
  const f = await fixture(t), opaque = 'g-p-0123456789abcdef0123456789abcdef';
  const workRoot = path.join(f.config.codexHome, '.chatgpt-projects', opaque);
  const ordinaryRoot = path.join(path.dirname(f.config.codexHome), 'engineering', opaque);
  await fs.mkdir(path.join(ordinaryRoot, '.git'), { recursive: true });
  const metadata = { projects: [], parents: new Map(), threads: new Map([
    ['work-one', { cwd: workRoot }], ['work-two', { cwd: path.join(workRoot, 'nested') }], ['ordinary', { cwd: ordinaryRoot }],
  ]) };
  const catalog = await readCodexProjects(f.config, { metadata });
  const work = catalog.byIdentity.get(catalog.resolveMembership('work-one').project_id);
  assert.equal(work.name, null);
  assert.equal(catalog.resolveMembership('work-two').project_id, work.id);
  assert.equal(catalog.assignMessageProject({ sessionId: 'work-one', cwd: workRoot }).projectName, null);
  const ordinary = catalog.byIdentity.get(catalog.resolveMembership('ordinary').project_id);
  assert.equal(ordinary.name, opaque);
  assert.notEqual(work.id, ordinary.id);
  assert.equal(workProjectDirectory('\\\\?\\C:\\Users\\Example\\.codex\\.chatgpt-projects\\' + opaque + '\\nested'), 'C:/Users/Example/.codex/.chatgpt-projects/' + opaque);
  assert.equal(workProjectDirectory('/home/example/.codex/.chatgpt-projects/' + opaque), '/home/example/.codex/.chatgpt-projects/' + opaque);
  assert.equal(workProjectDirectory('/projects/' + opaque), null);
  assert.equal(workProjectDirectory('/projects/.chatgpt-projects/human-name'), null);
  assert.equal(isOpaqueProjectName(opaque), true);
  assert.equal(isOpaqueProjectName('g-p-short'), false);
  assert.equal(isOpaqueProjectName('Work on ' + opaque), false);
});

test('readable native Work project names remain fixed while opaque native names request content naming', async t => {
  const f = await fixture(t), opaque = 'g-p-fedcba9876543210fedcba9876543210';
  const workRoot = path.join(f.config.codexHome, '.chatgpt-projects', opaque);
  for (const name of [opaque, 'Research planning']) {
    const catalog = await readCodexProjects(f.config, { metadata: {
      projects: [{ id: 'native-work', name, paths: [workRoot] }], parents: new Map(),
      threads: new Map([['work', { cwd: workRoot, projectId: 'native-work' }]]),
    } });
    const work = catalog.byIdentity.get(catalog.resolveMembership('work').project_id);
    assert.equal(work.name, name === opaque ? null : name);
    assert.equal(catalog.resolveMembership('work').status, 'project');
    assert.equal(work.codex_project_id, 'native-work');
  }
});
