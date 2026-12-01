import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, hash, scriptsRoot, workspaceRoot } from '../core/common.mjs';
import { allocateProjectColors, effectiveProjectColorAssignments, mergeProjectColorsDocuments, readProjectColors, saveProjectColors, validateProjectColorsDocument } from '../core/project-colors.mjs';
import { undoUserAction } from '../core/user-undo.mjs';
import { PROJECT_COLOR_PALETTE, SINGLE_DAY_PROJECT_COLOR, projectColorStateSignature } from '../shared/project-color-model.js';
import { readProjectCatalog, readTimeline } from '../core/timeline.mjs';
import { saveManualRecord } from '../core/manual-records.mjs';

const stamp = n => ({ updated_at: `2026-10-25T00:00:00.${String(n).padStart(3, '0')}Z`, updated_by: 'color-test', change_id: `color-${n}` });
const doc = (assignments = [], seed = null) => ({ schema_version: 1, assignments, seed });
const row = (project_id, color, n = 1, members) => ({ project_id, color, version: stamp(n), ...(members ? { members } : {}) });

test('color inheritance follows unanimous members and rejects split, ambiguous and recycled IDs', () => {
  const saved = doc([row('old', '#123456', 1, ['s/a', 's/b'])]);
  const project = (id, members) => ({ id, members });
  assert.equal(effectiveProjectColorAssignments(saved, [project('new', ['s/a', 's/b'])]).get('new').color, '#123456');
  for (const projects of [[project('old', ['s/c'])], [project('old', ['s/a']), project('new', ['s/b'])], [project('x', ['s/a', 's/b']), project('y', ['s/a'])]]) {
    assert.equal(effectiveProjectColorAssignments(saved, projects, { old: projects[0].id }).size, 0);
  }
  assert.equal(effectiveProjectColorAssignments(doc([row('legacy', '#123456')]), [project('new', [])], { legacy: 'new' }).get('new').color, '#123456');
});

test('allocator is stable, distinct and respects pins while reassign changes automatic colors', () => {
  const projects = Array.from({ length: 28 }, (_, i) => ({ id: `p${i}` }));
  const saved = doc([row('p0', '#123456')]);
  const first = allocateProjectColors(projects, saved), second = allocateProjectColors([...projects].reverse(), saved);
  assert.deepEqual([...first].sort(), [...second].sort());
  assert.equal(new Set(first.values()).size, projects.length);
  const next = allocateProjectColors(projects, { ...saved, seed: { value: 1, version: stamp(2) } });
  assert.equal(next.get('p0'), '#123456');
  assert.ok(projects.some(p => first.get(p.id) !== next.get(p.id)));
});

const standalone = (id, extra = {}) => ({ id, kind: 'external', activity_day_count: 1, first_active_day: '2026-10-24', last_active_day: '2026-10-24', ...extra });

test('one-day standalone topics share gray without consuming colors; pins and user projects take precedence', () => {
  const colored = [{ id: 'workspace', kind: 'codex_project', membership_status: 'project' }, standalone('long', { activity_day_count: 2, last_active_day: '2026-10-25' }), standalone('manual-project', { user_created: true }), standalone('unknown', { kind: 'unknown', membership_status: 'project' }), { id: 'missing', kind: 'external' }];
  const topics = Array.from({ length: 150 }, (_, index) => standalone('topic-' + index));
  const base = allocateProjectColors(colored), colors = allocateProjectColors([...colored, ...topics]);
  assert.deepEqual([...colors].filter(([id]) => base.has(id)).sort(), [...base].sort());
  assert.ok(topics.every(project => colors.get(project.id) === SINGLE_DAY_PROJECT_COLOR));
  assert.ok(colored.every(project => colors.get(project.id) !== SINGLE_DAY_PROJECT_COLOR));
  const saved = doc([row('old-topic', '#123456', 1, ['s/one'])]);
  const target = standalone('new-topic', { members: ['s/one'] });
  assert.equal(allocateProjectColors([target], saved).get(target.id), '#123456');
  assert.equal(allocateProjectColors([target], doc([row(target.id, null)])).get(target.id), SINGLE_DAY_PROJECT_COLOR);
  assert.equal(allocateProjectColors(topics, { seed: { value: 7 } }).get(topics[0].id), SINGLE_DAY_PROJECT_COLOR);
  const large = Array.from({ length: 130 }, (_, index) => ({ id: 'large-' + index }));
  const largeColors = allocateProjectColors(large), withGray = allocateProjectColors([...large, ...topics]);
  assert.deepEqual(large.map(project => largeColors.get(project.id)), large.map(project => withGray.get(project.id)), 'gray topics also leave overflow colors unchanged');
});

test('one-day projects require positive native membership, regardless of kind, canonical ID or repository', () => {
  const legacy = (id, extra) => standalone(id, { kind: 'unknown', ...extra });
  const topic = legacy('project-topic', { sources: [{ source_id: 'chatgpt-test', project_id: 'topic-one' }] });
  const mergedTopic = legacy('project-merged-topic', { members: ['chatgpt-test/topic-one', 'codex-test/topic-two'] });
  const native = legacy('project-native', { sources: [{ source_id: 'codex-test', project_id: 'workspace', membership_status: 'project' }] });
  const mixed = legacy('project-mixed', { sources: [{ source_id: 'codex-test', project_id: 'workspace', membership_status: 'mixed' }] });
  const acrossDays = { ...topic, id: 'project-across-days', activity_day_count: 2, last_active_day: '2026-10-25' };
  const manual = { ...topic, id: 'project-manual', user_created: true };
  const missing = legacy('project-no-members');
  const aliasOnly = legacy('project-alias-only', { identity_members: ['chatgpt-test/topic-former'] });
  const modelKind = legacy('project-model-kind', { kind: 'codex_project', repository: 'github.com/example/project' });
  const directory = legacy('project-directory', { kind: 'codex_project', codex_project_id: 'native-directory', membership_status: 'unknown' });
  const oldNative = legacy('project-old-native', { kind: 'codex_project', codex_project_id: 'old-id-without-membership' });
  const projectless = legacy('project-explicit-projectless', { codex_project_id: 'old-native', membership_status: 'projectless' });
  const provider = legacy('project-provider', { sources: [{ project_id: 'native-provider', native_project_membership: true }] });
  const colors = allocateProjectColors([legacy('topic-direct'), topic, mergedTopic, native, mixed, acrossDays, manual, missing, aliasOnly, modelKind, directory, oldNative, projectless, provider]);
  for (const id of ['topic-direct', topic.id, mergedTopic.id, missing.id, aliasOnly.id, modelKind.id, directory.id, oldNative.id, projectless.id]) assert.equal(colors.get(id), SINGLE_DAY_PROJECT_COLOR, id);
  for (const { id } of [native, mixed, acrossDays, manual, provider]) assert.notEqual(colors.get(id), SINGLE_DAY_PROJECT_COLOR, id);
  assert.equal(allocateProjectColors([topic], doc([row(topic.id, '#123456')])).get(topic.id), '#123456');
});

test('recent neighbors receive separated colors independent of IDs, input order and old gray topics', () => {
  const projects = Array.from({ length: 18 }, (_, index) => ({ id: 'p-' + (100 - index), latest_activity: Date.parse('2026-10-28') - index * 86400000 }));
  const colors = allocateProjectColors(projects);
  const rgbDistance = (one, two) => Math.hypot(...[1, 3, 5].map(start => parseInt(one.slice(start, start + 2), 16) - parseInt(two.slice(start, start + 2), 16)));
  const recent = projects.slice(0, 5).map(project => colors.get(project.id));
  assert.ok(recent.slice(1).every((color, index) => rgbDistance(color, recent[index]) > 140), 'the latest adjacent colors remain visibly different');
  assert.deepEqual([...colors].sort(), [...allocateProjectColors([...projects].reverse())].sort());
  const renamed = projects.map((project, index) => ({ ...project, id: 'renamed-' + index }));
  assert.deepEqual(renamed.map(project => allocateProjectColors(renamed).get(project.id)), projects.map(project => colors.get(project.id)), 'recency controls priority before canonical ID');
  const pin = doc([row(projects[0].id, '#4870b7')]);
  assert.ok(rgbDistance(allocateProjectColors(projects, pin).get(projects[1].id), '#4870b7') > 140);
  const mixed = [{ id: 'workspace-a', kind: 'codex_project' }, { id: 'topic-a', kind: 'external' }, { id: 'workspace-b', kind: 'codex_project' }, { id: 'topic-b', kind: 'external' }, { id: 'workspace-c', kind: 'codex_project' }].map(project => ({ ...project, latest_activity: Date.parse('2026-10-28') }));
  const mixedColors = allocateProjectColors(mixed), workspaceColors = mixed.filter(project => project.kind === 'codex_project').map(project => mixedColors.get(project.id));
  assert.ok(workspaceColors.slice(1).every((color, index) => rgbDistance(color, workspaceColors[index]) > 140), 'equal-date user projects remain separated in display order');
});

test('browser color model preserves persisted digest ties and accepts unstamped canonical drafts', () => {
  const projects = [{ id: 'current', members: ['s/a'] }, { id: 'other' }];
  const rows = Array.from({ length: 24 }, (_, index) => row('former-' + index, PROJECT_COLOR_PALETTE[index % PROJECT_COLOR_PALETTE.length], 1, ['s/a']));
  const expected = [...rows].sort((a, b) => hash(a).localeCompare(hash(b))).at(-1);
  for (const assignments of [rows, [...rows].reverse()]) assert.deepEqual(effectiveProjectColorAssignments(doc(assignments), projects).get('current'), expected);
  for (const first of rows) for (const second of rows) {
    const winner = hash(first) > hash(second) ? first : second;
    assert.deepEqual(effectiveProjectColorAssignments(doc([first, second]), projects).get('current'), winner);
  }
  const draft = doc([{ project_id: 'current', color: '#ABCDEF' }], { value: 4 });
  assert.equal(allocateProjectColors(projects, draft).get('current'), '#abcdef');
  const state = { revision: 'one', projects: [{ id: 'current', color: '#ABCDEF', manual: true }, { id: 'other', color: '#123456', manual: false }], document: draft };
  assert.equal(projectColorStateSignature(state), projectColorStateSignature({ ...state, revision: 'two', projects: [...state.projects].reverse().map(project => ({ ...project, name: 'Renamed', color: project.color.toLowerCase() })) }));
  assert.notEqual(projectColorStateSignature(state), projectColorStateSignature({ ...state, projects: state.projects.map(project => ({ ...project, color: project.manual ? project.color : SINGLE_DAY_PROJECT_COLOR })) }));
  assert.notEqual(projectColorStateSignature(state), projectColorStateSignature({ ...state, document: { ...draft, seed: { value: 5 } } }));
  assert.notEqual(projectColorStateSignature(state), projectColorStateSignature({ ...state, projects: state.projects.map(project => ({ ...project, manual: false })) }));
});

test('sync merge retains newer release tombstones and seed independent of argument order', () => {
  const first = doc([row('a', '#ABCDEF')], { value: 8, version: stamp(1) });
  const second = doc([row('a', null, 2), row('b', '#123456', 2)], { value: 9, version: stamp(2) });
  const merged = mergeProjectColorsDocuments(first, second);
  assert.deepEqual(merged, mergeProjectColorsDocuments(second, first));
  assert.equal(merged.assignments[0].color, null); assert.equal(merged.seed.value, 9);
  assert.throws(() => validateProjectColorsDocument(doc([row('a', '#abc')])) , { code: 'PROJECT_COLORS_INVALID' });
});

async function fixture(t, { ids = ['a', 'b', 'c'], registry = null } = {}) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const runtimeRoot = await fs.mkdtemp(path.join(parent, 'project-colors-'));
  t.after(() => fs.rm(runtimeRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const config = { workspaceRoot, scriptsRoot, runtimeRoot, dataRoot: path.join(runtimeRoot, 'data'), sourceId: 'color-test', timezone: 'Asia/Shanghai', dayBoundaryHour: 4 };
  const root = path.join(config.dataRoot, 'sources', config.sourceId);
  await atomicJson(path.join(root, 'source.json'), { timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: 'asia-shanghai-0400-v1' });
  await atomicJson(path.join(root, 'days', '2026-10-24.json'), { date: '2026-10-24', input_hash: 'synthetic-input', provisional: false, coverage: { status: 'complete' }, projects: ids.map(project_id => ({ project_id, project_name: project_id, brief: 'Synthetic', work: [], results: [], blockers: [], next_steps: [], source_refs: [] })) });
  if (registry) await atomicJson(path.join(root, 'projects.json'), registry);
  const save = async (action, fields = {}) => saveProjectColors(config, { action, revision: (await readProjectColors(config)).revision, ...fields });
  return { config, save };
}

test('full-history eligibility follows day growth, deletion, manual creation and pin release', async t => {
  const { config, save } = await fixture(t, { ids: ['topic-one', 'topic-many'], registry: [{ id: 'topic-one', name: 'One' }, { id: 'topic-many', name: 'Many' }] });
  const root = path.join(config.dataRoot, 'sources', config.sourceId, 'days');
  const firstDay = JSON.parse(await fs.readFile(path.join(root, '2026-10-24.json'), 'utf8'));
  await atomicJson(path.join(root, '2026-10-25.json'), { ...firstDay, date: '2026-10-25', projects: firstDay.projects.filter(project => project.project_id === 'topic-many') });
  let state = await readProjectColors(config);
  assert.equal(state.projects.find(project => project.id === 'topic-one').color, SINGLE_DAY_PROJECT_COLOR);
  assert.notEqual(state.projects.find(project => project.id === 'topic-many').color, SINGLE_DAY_PROJECT_COLOR);
  const window = await readTimeline(config, { from: '2026-10-25', to: '2026-10-25' });
  assert.equal(window.project_catalog.find(project => project.id === 'topic-many').activity_day_count, 2, 'a one-day window cannot hide older bubbles');
  const oldRevision = state.revision;
  await atomicJson(path.join(root, '2026-10-26.json'), { ...firstDay, date: '2026-10-26', projects: firstDay.projects.filter(project => project.project_id === 'topic-one') });
  state = await readProjectColors(config);
  assert.notEqual(state.revision, oldRevision);
  assert.notEqual(state.projects.find(project => project.id === 'topic-one').color, SINGLE_DAY_PROJECT_COLOR);
  await assert.rejects(saveProjectColors(config, { action: 'reassign', revision: oldRevision }), { code: 'PROJECT_COLORS_CONFLICT' });
  const { readManualRecords } = await import('../core/manual-records.mjs');
  const mutate = async (action, extra) => saveManualRecord(config, { action, revision: (await readManualRecords(config)).revision, ...extra });
  await mutate('delete-diary', { project_id: 'topic-one', date: '2026-10-26' });
  assert.equal((await readProjectColors(config)).projects.find(project => project.id === 'topic-one').color, SINGLE_DAY_PROJECT_COLOR);
  await save('set-manual', { project_id: 'topic-one', color: '#aa3355' });
  assert.equal((await readProjectColors(config)).projects.find(project => project.id === 'topic-one').color, '#aa3355');
  await save('set-auto', { project_id: 'topic-one' });
  assert.equal((await readProjectColors(config)).projects.find(project => project.id === 'topic-one').color, SINGLE_DAY_PROJECT_COLOR);
  await mutate('create-diary', { project_name: 'User created', date: '2026-10-24', summary: 'Synthetic' });
  const catalog = await readProjectCatalog(config), created = catalog.projects.find(project => project.user_created);
  assert.equal(created.activity_day_count, 1);
  assert.notEqual((await readProjectColors(config)).projects.find(project => project.id === created.id).color, SINGLE_DAY_PROJECT_COLOR);
});

test('persistent gestures, reset and sequential undo restore colors without overwriting source records', async t => {
  const { config, save } = await fixture(t), start = await readProjectColors(config), id = start.projects[0].id;
  const sourceFile = path.join(config.dataRoot, 'sources', config.sourceId, 'days', '2026-10-24.json'), sourceBytes = await fs.readFile(sourceFile);
  const pinned = await save('set-manual', { project_id: id, color: '#123456' });
  const reassigned = await save('reassign');
  assert.equal(reassigned.projects.find(p => p.id === id).color, '#123456');
  const reset = await save('reset'); assert.ok(reset.projects.every(p => !p.manual));
  await undoUserAction(config, { token: reset.undo_token });
  await undoUserAction(config, { token: reassigned.undo_token });
  assert.deepEqual((await readProjectColors(config)).projects.map(p => [p.id, p.color, p.manual]), pinned.projects.map(p => [p.id, p.color, p.manual]));
  await undoUserAction(config, { token: pinned.undo_token });
  assert.deepEqual((await readProjectColors(config)).projects.map(p => [p.id, p.color, p.manual]), start.projects.map(p => [p.id, p.color, p.manual]));
  assert.deepEqual(await fs.readFile(sourceFile), sourceBytes);
});

test('stale editors and read-only modes reject writes; undo detects a later gesture', async t => {
  const { config, save } = await fixture(t), before = await readProjectColors(config), id = before.projects[0].id;
  const pinned = await save('set-manual', { project_id: id, color: '#123456' });
  await assert.rejects(saveProjectColors(config, { action: 'reset', revision: before.revision }), { code: 'PROJECT_COLORS_CONFLICT' });
  for (const flag of ['readOnly', 'viewer', 'localOnly']) await assert.rejects(saveProjectColors({ ...config, [flag]: true }, { action: 'reset', revision: pinned.revision }), { code: 'VIEW_ONLY' });
  await save('set-manual', { project_id: id, color: '#abcdef' });
  await assert.rejects(undoUserAction(config, { token: pinned.undo_token }), { code: 'UNDO_CONFLICT' });
});

test('apply commits multiple modes, colors and seed together and one undo restores all targets', async t => {
  const { config, save } = await fixture(t);
  await save('set-manual', { project_id: 'a', color: '#123456' });
  const file = path.join(config.dataRoot, 'project-colors.json'), document = JSON.parse(await fs.readFile(file, 'utf8'));
  document.assignments.push(row('hidden-project', '#654321'));
  await atomicJson(file, document);
  const before = await readProjectColors(config), sourceFile = path.join(config.dataRoot, 'sources', config.sourceId, 'days', '2026-10-24.json'), source = await fs.readFile(sourceFile);
  const saved = await saveProjectColors(config, { action: 'apply', revision: before.revision, changes: [{ project_id: 'a', color: null }, { project_id: 'b', color: '#ABCDEF' }, { project_id: 'c', color: '#775544' }], seed: 3 });
  assert.equal(saved.projects.find(project => project.id === 'a').manual, false);
  assert.equal(saved.projects.find(project => project.id === 'b').color, '#abcdef');
  assert.equal(saved.projects.find(project => project.id === 'c').color, '#775544');
  assert.equal(saved.document.seed.value, 3);
  assert.equal(new Set([...saved.document.assignments.filter(row => row.project_id !== 'hidden-project').map(row => row.version.change_id), saved.document.seed.version.change_id]).size, 1, 'the batch uses one shared change stamp');
  assert.deepEqual(saved.document.assignments.find(row => row.project_id === 'hidden-project'), document.assignments.find(row => row.project_id === 'hidden-project'));
  assert.equal((await readProjectColors(config)).revision, saved.revision, 'the reused catalog produces the same durable revision as a fresh read');
  assert.deepEqual(mergeProjectColorsDocuments(saved.document, before.document), saved.document, 'a stale synchronization cannot undo part of a saved batch');
  assert.match(saved.undo_token, /^[a-f0-9]{64}$/);
  const undone = await undoUserAction(config, { token: saved.undo_token });
  assert.deepEqual(undone.projects.map(project => [project.id, project.color, project.manual]), before.projects.map(project => [project.id, project.color, project.manual]));
  assert.equal(undone.document.seed.value, 0);
  assert.deepEqual(undone.document.assignments.find(row => row.project_id === 'hidden-project'), document.assignments.find(row => row.project_id === 'hidden-project'));
  assert.deepEqual(mergeProjectColorsDocuments(saved.document, undone.document), undone.document, 'fresh undo stamps survive a stale color capture');
  assert.deepEqual(await fs.readFile(sourceFile), source);
});

test('apply no-ops leave missing or existing files untouched and issue no undo token', async t => {
  const { config, save } = await fixture(t), file = path.join(config.dataRoot, 'project-colors.json');
  const emptyState = await readProjectColors(config), emptyReceipt = await save('apply', { changes: [{ project_id: 'a', color: null }], seed: 0 });
  assert.equal(emptyReceipt.revision, emptyState.revision); assert.equal(emptyReceipt.undo_token, undefined);
  assert.equal(await fs.stat(file).catch(error => error.code), 'ENOENT');
  await save('set-manual', { project_id: 'a', color: '#abcdef' });
  const before = await fs.readFile(file), stat = await fs.stat(file, { bigint: true }), snapshot = await readProjectColors(config);
  const receipt = await saveProjectColors(config, { action: 'apply', revision: snapshot.revision, changes: [{ project_id: 'a', color: '#ABCDEF' }, { project_id: 'b', color: null }], seed: 0 });
  assert.equal(receipt.revision, snapshot.revision); assert.equal(receipt.undo_token, undefined);
  assert.deepEqual(await fs.readFile(file), before); assert.equal((await fs.stat(file, { bigint: true })).mtimeNs, stat.mtimeNs);
});

test('invalid, missing and stale apply targets cannot leave a partial batch on disk', async t => {
  const { config, save } = await fixture(t);
  const current = await save('set-manual', { project_id: 'a', color: '#123456' }), file = path.join(config.dataRoot, 'project-colors.json'), before = await fs.readFile(file);
  const input = { action: 'apply', revision: current.revision, changes: [{ project_id: 'a', color: null }], seed: 1 };
  for (const fields of [
    { changes: [...input.changes, { project_id: 'b', color: '#abc' }] },
    { changes: [...input.changes, { project_id: 'a', color: '#654321' }] },
    { changes: [{ project_id: 'a', color: null, version: stamp(2) }] },
    { seed: -1 }, { seed: 1.5 }, { seed: Number.MAX_SAFE_INTEGER + 1 }, { extra: true },
  ]) await assert.rejects(saveProjectColors(config, { ...input, ...fields }), { code: 'PROJECT_COLORS_INVALID' });
  await assert.rejects(saveProjectColors(config, { ...input, changes: [...input.changes, { project_id: 'missing', color: '#abcdef' }] }), { code: 'PROJECT_NOT_FOUND' });
  await assert.rejects(saveProjectColors(config, { ...input, revision: '0'.repeat(64) }), { code: 'PROJECT_COLORS_CONFLICT' });
  assert.deepEqual(await fs.readFile(file), before);
  for (const flag of ['readOnly', 'viewer', 'localOnly']) await assert.rejects(saveProjectColors({ ...config, [flag]: true }, input), { code: 'VIEW_ONLY' });
});

test('apply rejects duplicate verified aliases and undo restores a member-inherited pin', async t => {
  const { config } = await fixture(t, { ids: ['topic-old', 'topic-new'], registry: [{ id: 'topic-old', name: 'Old', topic_redirect: 'topic-new' }, { id: 'topic-new', name: 'New' }] });
  const file = path.join(config.dataRoot, 'project-colors.json');
  await atomicJson(file, doc([row('former-pin', '#345678', 1, ['color-test/topic-new'])]));
  const before = await readProjectColors(config);
  assert.equal(before.aliases['topic-old'], 'topic-new'); assert.equal(before.projects[0].manual, true);
  const input = { action: 'apply', revision: before.revision, changes: [{ project_id: 'topic-old', color: null }], seed: 0 };
  await assert.rejects(saveProjectColors(config, { ...input, changes: [...input.changes, { project_id: 'topic-new', color: '#987654' }] }), { code: 'PROJECT_COLORS_INVALID' });
  const saved = await saveProjectColors(config, input);
  assert.equal(saved.projects[0].manual, false); assert.equal(saved.document.assignments.find(row => row.project_id === 'former-pin').color, '#345678');
  await undoUserAction(config, { token: saved.undo_token });
  const restored = await readProjectColors(config);
  assert.deepEqual(restored.projects.map(project => [project.id, project.color, project.manual]), before.projects.map(project => [project.id, project.color, project.manual]));
});

test('apply undo preserves later unrelated changes and rejects a later changed batch target', async t => {
  const { config, save } = await fixture(t), start = await readProjectColors(config);
  const batch = await save('apply', { changes: [{ project_id: 'a', color: '#123456' }, { project_id: 'b', color: '#abcdef' }], seed: 0 });
  const later = await save('set-manual', { project_id: 'c', color: '#775544' });
  const undone = await undoUserAction(config, { token: batch.undo_token });
  for (const id of ['a', 'b']) assert.equal(undone.projects.find(project => project.id === id).manual, false);
  assert.equal(undone.projects.find(project => project.id === 'c').color, '#775544');
  assert.equal(undone.projects.find(project => project.id === 'c').manual, true);
  await undoUserAction(config, { token: later.undo_token });
  assert.deepEqual((await readProjectColors(config)).projects.map(project => [project.id, project.color, project.manual]), start.projects.map(project => [project.id, project.color, project.manual]));
  const next = await save('apply', { changes: [{ project_id: 'a', color: '#123456' }, { project_id: 'b', color: '#abcdef' }], seed: 0 });
  await save('set-manual', { project_id: 'a', color: '#654321' });
  await assert.rejects(undoUserAction(config, { token: next.undo_token }), { code: 'UNDO_CONFLICT' });
  assert.equal((await readProjectColors(config)).projects.find(project => project.id === 'b').color, '#abcdef');
});
