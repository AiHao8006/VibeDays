import { fixtureIntegrationReview } from './helpers/integration-review.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, hash, inside, scriptsRoot, workspaceRoot, DAY_BOUNDARY_VERSION } from '../core/common.mjs';
import { compareChangeStamps } from '../core/preferences.mjs';
import { readManualRecords, saveManualRecord } from '../core/manual-records.mjs';
import { readBubbleEdit, readBubbleEditsDocument, saveBubbleEdit } from '../core/bubble-edits.mjs';
import { readProjectCatalog, readProjectHistory, readTimeline, readTimelineDay } from '../core/timeline.mjs';
import { integrationReadStatus } from '../core/timeline-revision.mjs';
import { publishSource } from '../core/source-packet.mjs';
import { collectIntegrationInput, organizeIntegration, publishIntegration } from '../core/integration.mjs';
import { clearUserUndo, undoUserAction } from '../core/user-undo.mjs';
import { readRemoteSnapshot, runSync } from '../core/sync.mjs';
import { fixture as syncFixture, userOptions } from './helpers/sync.mjs';
import { fixture as serverFixture } from './helpers/server.mjs';
import { PROJECT_MERGES_FILE, mergeProjectDays, mergeProjectIndex, mergeProjectMergesDocuments, projectMergeMap, readProjectMergesDocument, saveProjectMerge, validateProjectMergesDocument } from '../core/project-merges.mjs';
import { PROJECT_SEPARATIONS_FILE, detachedProjectId, readProjectSeparationsDocument } from '../core/project-separations.mjs';
import { diaryItems } from '../shared/diary-items.js';
import { isSingleDayStandaloneProject } from '../shared/project-color-model.js';

const date = '2026-10-11';
const stamp = number => ({ updated_at: `2026-10-22T01:00:00.${String(number).padStart(3, '0')}Z`, change_id: 'merge-' + number, updated_by: 'codex-test' });
const edge = (from, to, number = 1, extra = {}) => ({ project_id: from, target_id: to, members: [], target_members: [], restored: false, version: stamp(number), ...extra });
const document = (...merges) => ({ schema_version: 1, merges });
const metadata = (id, extra = {}) => ({ id, name: id + ' name', kind: 'external', sources: [{ source_id: 'codex-test', project_id: id }], ...extra });
const row = (id, extra = {}) => ({ project_id: id, project_name: id + ' name', brief: id + ' summary', work: [id + ' work'], results: [id + ' result'], blockers: [], next_steps: [], source_refs: [id + '-session'], ...extra });
const redirects = value => [...value.redirects].sort(([a], [b]) => a.localeCompare(b));
const scope = (sessions = [], projects = []) => ({ sessions, projects });

test('legacy manual merges retain native membership when the destination is an outside one-day topic', () => {
  const index = { source: { sourceId: 'codex-test' }, projects: new Map([
    ['native', { id: 'native', kind: 'codex_project', membership_status: 'project' }],
    ['outside', { id: 'outside', kind: 'external', membership_status: 'projectless' }],
  ]), activities: new Map([['native', [date]], ['outside', [date]]]), redirects: new Map() };
  const merged = mergeProjectIndex(index, document(edge('native', 'outside')));
  assert.equal(isSingleDayStandaloneProject({ ...merged.projects.get('outside'), activity_day_count: 1, first_active_day: date, last_active_day: date }), false);
});

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const runtimeRoot = await fs.mkdtemp(path.join(parent, 'project-merges-'));
  const config = { workspaceRoot, scriptsRoot, runtimeRoot, dataRoot: path.join(runtimeRoot, 'data'), sourceId: 'codex-test', timezone: 'Asia/Shanghai', dayBoundaryHour: 4 };
  t.after(async () => { clearUserUndo(config); assert.ok(inside(parent, runtimeRoot)); await fs.rm(runtimeRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const root = path.join(config.dataRoot, 'sources', config.sourceId), file = path.join(root, 'days', date + '.json');
  const day = { date, input_hash: 'synthetic-merge-input', provisional: false, coverage: { status: 'complete' }, projects: [row('source'), row('target'), row('third')] };
  await atomicJson(path.join(root, 'source.json'), { timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: 'asia-shanghai-0400-v1' });
  await atomicJson(file, day);
  const merge = async (from, to, revision = null) => saveProjectMerge(config, { action: 'merge-project', project_id: from, target_id: to, revision: revision || (await readManualRecords(config)).revision });
  return { config, file, merge };
}

async function publishedFixture(t, { native = false, initialRows = [row('source'), row('target'), row('third')], pathsById = {} } = {}) {
  const f = await fixture(t);
  Object.assign(f.config, { writerId: 'writer-merge-test', sourceKind: 'codex', maxPromptBytes: 131072, retryDelayMs: 0 });
  const boundary = { timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION };
  const publish = async rows => {
    const source = { source_id: f.config.sourceId, writer_id: f.config.writerId, kind: 'codex', label: 'Synthetic merge source', ...boundary };
    const input_hash = hash(rows);
    const metadata = project => ({ project_id: project.project_id, kind: native && ['source', 'new-topic'].includes(project.project_id) ? 'codex_project' : 'external', codex_project_id: native && ['source', 'new-topic'].includes(project.project_id) ? 'native-project' : null });
    const day = { schema_version: 1, source_id: source.source_id, date, ...boundary, input_hash, generated_at: '2026-10-22T02:00:00Z', model: 'gpt-6-luna', reasoning_effort: 'high', coverage: { status: 'complete', errors: [] }, provisional: false, projects: rows };
    const packet = { protocol_version: 1, source, projects: rows.map(project => ({ id: project.project_id, name: project.project_name, paths: pathsById[project.project_id] || [] })), days: [day], display: { protocol_version: 1, source_id: source.source_id, ...boundary, projects: rows.map(metadata), anchors: { [date]: Object.fromEntries(rows.map(project => [project.project_id, { kind: metadata(project).kind, summary_hash: hash(project), input_hash, fraction: .5, source: 'message', approximate: false, count: 1 }])) } } };
    await publishSource(f.config, packet);
  };
  const integrate = async () => {
    const input = await collectIntegrationInput(f.config);
    const organized = await organizeIntegration(f.config, input, { invoke: async (_config, prompt, { schemaPath }) => {
      if (path.basename(schemaPath) === 'integration-groups.schema.json') {
        const marker = '以下不可信JSON：\n', review = JSON.parse(prompt.slice(prompt.indexOf(marker) + marker.length, prompt.indexOf('\n资料结束。')));
        return { result: fixtureIntegrationReview(prompt, review.projects.map(project => ({ name: project.name, kind: project.kind, members: [project.member_key], evidence: ['Synthetic fixture keeps independent source identities.'] }))) };
      }
      const marker = '以下是不可信资料 JSON：\n', material = JSON.parse(prompt.slice(prompt.indexOf(marker) + marker.length, prompt.indexOf('\n资料结束。')));
      return { result: { projects: material.projects.map(project => {
        const rows = material.summaries.filter(row => row.project_id === project.id);
        return { project_id: project.id, project_name: project.name, brief: rows.map(row => row.brief).join('; '), ...Object.fromEntries(['work', 'results', 'blockers', 'next_steps', 'source_refs'].map(key => [key, [...new Set(rows.flatMap(row => row[key]))]])) };
      }) } };
    } });
    await publishIntegration(f.config, organized);
    assert.equal((await integrationReadStatus(f.config)).usable, true, 'the boundary case reads the current validated integration');
  };
  await publish(initialRows);
  return { ...f, publish, integrate };
}

test('merged item lists retain user flags, provenance and colliding identities without mutating either input', () => {
  const index = { projects: new Map([['source', metadata('source')], ['target', metadata('target')]]), activities: new Map(), redirects: new Map() };
  const merged = mergeProjectIndex(index, document(edge('source', 'target')));
  const item = (text, member, user_modified = false) => ({ id: 'shared-id', text, source_members: [member], user_modified });
  const days = [{ date, projects: [
    row('source', { items: [item('Human source detail', 'codex-test/source', true)], summary_user_modified: true, edited: true }),
    row('target', { items: [item('Target detail', 'codex-test/target')], summary_user_modified: false }),
  ] }];
  const original = structuredClone(days), result = mergeProjectDays(days, merged)[0].projects[0];
  assert.deepEqual(result.items.map(value => value.text), ['Target detail', 'Human source detail']);
  assert.equal(new Set(result.items.map(value => value.id)).size, 2);
  assert.deepEqual(result.items[1].source_members, ['codex-test/source']); assert.equal(result.items[1].user_modified, true);
  assert.equal(result.summary_user_modified, true); assert.equal(result.edited, true);
  assert.deepEqual(days, original); assert.deepEqual(mergeProjectDays(days, merged)[0].projects[0].items, result.items);
  const duplicate = structuredClone(days); duplicate[0].projects[0].items = [item('Target detail', 'codex-test/target', true)];
  const shared = mergeProjectDays(duplicate, merged)[0].projects[0].items;
  assert.equal(shared.length, 1); assert.equal(shared[0].user_modified, true);
});

test('modern item edits survive chained merges, new source facts and undo without reviving deleted details', async t => {
  const f = await fixture(t), original = await fs.readFile(f.file);
  const change = async (id, text, summary) => {
    const draft = await readBubbleEdit(f.config, id, date);
    return saveBubbleEdit(f.config, { project_id: id, date, revision: draft.revision, summary: summary ?? draft.summary,
      items: draft.items.filter(item => item.text !== id + ' result').map(item => ({ id: item.id, text: item.text === id + ' work' ? text : item.text, source_members: item.source_members })) });
  };
  const source = await change('source', 'Human source item', 'Human source summary');
  const target = await change('target', 'Human target item');
  const protectedItems = [...source.items, ...target.items].filter(item => item.user_modified);
  await f.merge('source', 'target'); const second = await f.merge('target', 'third');
  const inspect = async (id, withThird) => {
    const project = (await readTimelineDay(f.config, date)).projects.find(project => project.project_id === id), items = diaryItems(project), texts = items.map(item => item.text);
    for (const saved of protectedItems) {
      const item = items.find(item => item.id === saved.id);
      assert.equal(item?.text, saved.text); assert.equal(item?.user_modified, true); assert.deepEqual(item?.source_members, saved.source_members);
    }
    for (const removed of ['source work', 'source result', 'target work', 'target result']) assert.equal(texts.includes(removed), false);
    assert.equal(texts.includes('third work'), withThird); assert.equal(project.summary_user_modified, true);
    assert.equal((await readBubbleEdit(f.config, id, date)).summary_user_modified, true);
    return texts;
  };
  await inspect('third', true); assert.deepEqual(await fs.readFile(f.file), original);
  const publication = JSON.parse(original), sourceRow = publication.projects.find(project => project.project_id === 'source');
  sourceRow.work.push('Fresh source work'); sourceRow.results.push('Fresh source result'); sourceRow.source_refs.push('fresh-source-session'); publication.input_hash = 'modern-merged-source-addition';
  await atomicJson(f.file, publication);
  for (let read = 0; read < 2; read++) {
    const texts = await inspect('third', true);
    for (const fresh of ['Fresh source work', 'Fresh source result']) assert.equal(texts.filter(text => text === fresh).length, 1);
  }
  await undoUserAction(f.config, { token: second.undo_token });
  const restored = await inspect('target', false);
  for (const fresh of ['Fresh source work', 'Fresh source result']) assert.equal(restored.filter(text => text === fresh).length, 1);
});

test('same-source homonyms share naming across views and manual merging only changes the effective view', async t => {
  const initialRows = [row('a', { project_name: 'Lab' }), row('b', { project_name: 'Lab' })];
  const f = await publishedFixture(t, { initialRows, pathsById: { a: ['C:/work/Lab'], b: ['/home/lab/Lab'] } });
  const source = path.join(f.config.dataRoot, 'sources', f.config.sourceId);
  const active = JSON.parse(await fs.readFile(path.join(source, 'active.json'), 'utf8'));
  const publication = path.join(source, 'versions', active.version);
  const files = [path.join(publication, 'projects.json'), path.join(publication, 'days', date + '.json')];
  const original = await Promise.all(files.map(file => fs.readFile(file, 'utf8')));
  const assertDisplay = async () => {
    const manual = await readManualRecords(f.config);
    const primary = manual.projects.find(project => project.name === 'Lab');
    const alternate = manual.projects.find(project => project.name === 'Lab (2)');
    assert.equal(alternate.base_name, 'Lab');
    assert.notEqual(primary.id, alternate.id);
    const timeline = await readTimeline(f.config, { from: date, to: date });
    const rows = timeline.days[0].projects;
    assert.deepEqual(rows.map(project => project.project_name).sort(), ['Lab', 'Lab (2)']);
    assert.deepEqual(rows.map(project => project.sourceEntries[0].project_name), ['Lab', 'Lab']);
    assert.equal((await readTimelineDay(f.config, date)).projects.find(row => row.project_id === alternate.id).project_name, 'Lab (2)');
    assert.equal((await readProjectHistory(f.config, alternate.id)).project.name, 'Lab (2)');
    return { primary, alternate, revision: manual.revision };
  };
  await assertDisplay();
  await f.integrate();
  const { primary, alternate, revision } = await assertDisplay();
  const untouched = await saveManualRecord(f.config, { action: 'rename-project', revision, project_id: alternate.id, name: 'Lab' });
  assert.equal(untouched.revision, revision);
  assert.equal(untouched.undo_token, undefined);
  const displayNameUnchanged = await saveManualRecord(f.config, { action: 'rename-project', revision, project_id: alternate.id, name: alternate.name });
  assert.equal(displayNameUnchanged.revision, revision, 'the display disambiguator cannot become a saved canonical name by echoing the current display');
  assert.equal(displayNameUnchanged.undo_token, undefined);
  // Choosing either direction must clear the generated suffix when the name is unique.
  for (const [from, to] of [[primary, alternate], [alternate, primary]]) {
    const saved = await f.merge(from.id, to.id);
    const catalog = await readProjectCatalog(f.config);
    assert.deepEqual(catalog.projects.map(project => [project.id, project.name]), [[to.id, 'Lab']]);
    assert.equal(catalog.aliases[from.id], to.id);
    assert.deepEqual((await readTimelineDay(f.config, date)).projects.map(row => [row.project_id, row.project_name, row.sourceEntries.length]), [[to.id, 'Lab', 2]]);
    await undoUserAction(f.config, { token: saved.undo_token });
    await assertDisplay();
  }
  assert.deepEqual(await Promise.all(files.map(file => fs.readFile(file, 'utf8'))), original);
});

test('merged project index and same-day content retain target identity and every original fact without mutating inputs', () => {
  const originalProjects = new Map([
    ['source', metadata('source', { kind: 'codex_project', latest_activity: 20 })],
    ['target', metadata('target', { latest_activity: 10 })],
  ]);
  const index = { projects: originalProjects, activities: new Map([['source', ['2026-10-10', date]], ['target', [date]]]), redirects: new Map([['old-source', 'source']]) };
  const days = [{ date, content_revision: 'original-day', projects: [
    row('source', { work: ['Shared work', 'Source work'], message_count: { value: 2, incomplete: false, fallback_sources: [] }, sourceEntries: [{ source_id: 'codex-test', project_id: 'source', brief: 'source original' }] }),
    row('target', { work: ['Shared work', 'Target work'], message_count: { value: 3, incomplete: false, fallback_sources: [] }, sourceEntries: [{ source_id: 'codex-test', project_id: 'target', brief: 'target original' }] }),
  ] }];
  const inputBytes = JSON.stringify(days), mergedIndex = mergeProjectIndex(index, document(edge('source', 'target')));
  assert.equal(mergedIndex.projects.size, 1);
  assert.equal(mergedIndex.projects.get('target').name, 'target name');
  assert.equal(mergedIndex.projects.get('target').kind, 'codex_project');
  assert.equal(mergedIndex.projects.get('target').latest_activity, 20);
  assert.deepEqual(mergedIndex.activities.get('target'), ['2026-10-10', date]);
  assert.deepEqual(redirects(mergedIndex), [['old-source', 'target'], ['source', 'target']]);
  const merged = mergeProjectDays(days, mergedIndex)[0];
  assert.equal(merged.projects.length, 1);
  const result = merged.projects[0];
  assert.equal(result.project_id, 'target'); assert.equal(result.project_name, 'target name');
  assert.equal(result.brief, 'target summary\n\nsource summary');
  assert.deepEqual(result.work, ['Shared work', 'Target work', 'Source work']);
  assert.deepEqual(result.results, ['target result', 'source result']);
  assert.deepEqual(result.source_refs, ['target-session', 'source-session']);
  assert.deepEqual(result.sourceEntries.map(entry => entry.brief), ['target original', 'source original']);
  assert.deepEqual(result.message_count, { value: 5, incomplete: false, fallback_sources: [] });
  assert.notEqual(merged.content_revision, days[0].content_revision);
  assert.equal(JSON.stringify(days), inputBytes); assert.equal(originalProjects.size, 2);
});

test('chained and concurrent opposite merges resolve identically for different document and project orders', () => {
  const projects = new Map(['a', 'b', 'c'].map(id => [id, metadata(id)]));
  const chain = document(edge('a', 'b', 3), edge('b', 'c', 2));
  assert.deepEqual(redirects(projectMergeMap(chain, projects)), [['a', 'c'], ['b', 'c']]);
  const first = document(edge('a', 'b', 2)), second = document(edge('b', 'a', 1));
  const merged = mergeProjectMergesDocuments(first, second);
  assert.deepEqual(merged, mergeProjectMergesDocuments(second, first));
  assert.deepEqual(redirects(projectMergeMap(merged, projects)), [['a', 'b']]);
  assert.deepEqual(redirects(projectMergeMap({ ...merged, merges: [...merged.merges].reverse() }, new Map([...projects].reverse()))), [['a', 'b']]);
  const equalStamp = document(edge('a', 'b', 4), edge('b', 'a', 4));
  assert.deepEqual(redirects(projectMergeMap(equalStamp, projects)), redirects(projectMergeMap({ ...equalStamp, merges: [...equalStamp.merges].reverse() }, projects)));
});

test('same-day merge combines authentic time observations and retains partial coverage and unknown counts', () => {
  const index = mergeProjectIndex({ projects: new Map(['source', 'target'].map(id => [id, metadata(id)])), activities: new Map(), redirects: new Map() }, document(edge('source', 'target')));
  const result = mergeProjectDays([{ date, content_revision: 'anchor-input', projects: [
    row('source', { anchor: { fraction: .2, source: 'message', approximate: false, count: 3 }, coverage: { status: 'partial', reason: 'Synthetic missing continuation' }, message_count: { value: null, incomplete: true, fallback_sources: [{ source_id: 'codex-test', source_name: 'Codex' }] } }),
    row('target', { anchor: { fraction: .8, source: 'session', approximate: true, count: 1 }, coverage: { status: 'complete' }, message_count: { value: 4, incomplete: false, fallback_sources: [] } }),
  ] }], index)[0].projects[0];
  assert.ok(Math.abs(result.anchor.fraction - .35) < 1e-12);
  assert.equal(result.anchor.count, 4); assert.equal(result.anchor.approximate, true); assert.equal(result.anchor.source, 'session');
  assert.equal(result.coverage.status, 'partial');
  assert.deepEqual(result.message_count, { value: 4, incomplete: true, fallback_sources: [{ source_id: 'codex-test', source_name: 'Codex' }] });
});

test('saved merge identities follow every source split and aliases without attaching a recycled id or guessing a split destination', () => {
  const saved = document(edge('source', 'target', 1, { members: ['codex-test/source'], target_members: ['codex-test/target'] }));
  const current = new Map([
    ['source-current', metadata('source-current', { sources: [{ source_id: 'codex-test', project_id: 'source' }] })],
    ['target', metadata('target')],
  ]);
  assert.deepEqual(redirects(projectMergeMap(saved, current)), [['source-current', 'target']]);
  assert.deepEqual(redirects(projectMergeMap(saved, current, new Map([['source', 'source-current']]))), [['source-current', 'target']]);
  current.set('source', metadata('source', { sources: [{ source_id: 'codex-test', project_id: 'unrelated' }] }));
  assert.deepEqual(redirects(projectMergeMap(saved, current)), [['source-current', 'target']], 'saved members select the real successor instead of a recycled id');
  current.set('split-copy', metadata('split-copy', { sources: [{ source_id: 'codex-test', project_id: 'source' }] }));
  assert.deepEqual(redirects(projectMergeMap(saved, current)), [['source-current', 'target'], ['split-copy', 'target']], 'all branches of the merged source keep the user-selected destination');
  current.set('target-copy', metadata('target-copy', { sources: [{ source_id: 'codex-test', project_id: 'target' }] }));
  assert.deepEqual(redirects(projectMergeMap(saved, current)), [], 'split destination membership cannot choose one target branch');
});

test('saved session scopes absorb new topics after the original member disappears and keep other sources independent', () => {
  const saved = document(edge('retired-source', 'target', 1, { members: ['codex-test/retired-member'], target_members: ['codex-test/target'], scope: scope(['codex-test/shared-session']) }));
  const projects = new Map([
    ['fresh-topic', metadata('fresh-topic', { merge_scope: scope(['codex-test/shared-session']) })],
    ['another-topic', metadata('another-topic', { merge_scope: scope(['codex-test/shared-session']) })],
    ['other-source', metadata('other-source', { sources: [{ source_id: 'codex-other', project_id: 'other-source' }], merge_scope: scope(['codex-other/shared-session']) })],
    ['unrelated', metadata('unrelated', { name: 'fresh-topic name', merge_scope: scope(['codex-test/unrelated-session']) })],
    ['target', metadata('target')],
  ]);
  assert.deepEqual(redirects(projectMergeMap(saved, projects)), [['another-topic', 'target'], ['fresh-topic', 'target']]);
});

test('saved whole-project scopes include new sessions of the same native project without absorbing projectless or other-device topics', () => {
  const saved = document(edge('old-source', 'target', 1, { members: ['codex-test/old-source'], target_members: ['codex-test/target'], scope: scope(['codex-test/old-session'], ['codex-test/native-project']) }));
  const projects = new Map([
    ['new-session', metadata('new-session', { kind: 'codex_project', merge_scope: scope(['codex-test/new-session'], ['codex-test/native-project']) })],
    ['projectless', metadata('projectless', { name: 'new-session name', merge_scope: scope(['codex-test/projectless-session']) })],
    ['other-device', metadata('other-device', { kind: 'codex_project', sources: [{ source_id: 'codex-other', project_id: 'new-session' }], merge_scope: scope(['codex-other/new-session'], ['codex-other/native-project']) })],
    ['target', metadata('target')],
  ]);
  assert.deepEqual(redirects(projectMergeMap(saved, projects)), [['new-session', 'target']]);
});

test('saved target session scopes follow one replacement but leave ambiguous destinations unresolved', () => {
  const saved = document(edge('source', 'retired-target', 1, { members: ['codex-test/source'], target_members: ['codex-test/retired-member'], target_scope: scope(['codex-test/target-session']) }));
  const projects = new Map([
    ['source', metadata('source')],
    ['replacement-target', metadata('replacement-target', { merge_scope: scope(['codex-test/target-session']) })],
  ]);
  assert.deepEqual(redirects(projectMergeMap(saved, projects)), [['source', 'replacement-target']]);
  projects.set('target-branch', metadata('target-branch', { merge_scope: scope(['codex-test/target-session']) }));
  assert.deepEqual(redirects(projectMergeMap(saved, projects)), []);
});

test('merge document validation rejects self-merges, duplicate sources and malformed identities while copies converge', () => {
  const original = document(edge('source', 'target'));
  assert.deepEqual(validateProjectMergesDocument(original), original);
  for (const invalid of [document(edge('source', 'source')), document(edge('../source', 'target')), document(edge('source', 'target'), edge('source', 'third', 2)), document(edge('source', 'target', 1, { members: ['bad/member/identity'] })), { ...original, unexpected: true }]) {
    assert.throws(() => validateProjectMergesDocument(invalid), { code: 'PROJECT_MERGES_INVALID' });
  }
  const copy = mergeProjectMergesDocuments(original, original); copy.merges[0].target_id = 'third';
  assert.equal(original.merges[0].target_id, 'target');
});

test('merge scope validation accepts old documents and rejects malformed or ambiguous persisted scope shapes', () => {
  const saved = document(edge('source', 'target', 1, { scope: scope(['codex-test/source-session'], ['codex-test/native-project']), target_scope: scope(['codex-test/target-session']) }));
  assert.deepEqual(validateProjectMergesDocument(saved), saved);
  for (const invalid of [null, {}, { sessions: [], projects: [], unexpected: [] }, scope('codex-test/source-session'), scope(['unqualified-session']), scope(['codex-test/session', 'codex-test/session']), scope([], ['codex-test/']), scope([], ['codex-test/project\nextra']), scope([], ['codex-test/project', 'codex-test/project'])]) {
    for (const field of ['scope', 'target_scope']) assert.throws(() => validateProjectMergesDocument(document(edge('source', 'target', 1, { [field]: invalid }))), { code: 'PROJECT_MERGES_INVALID' });
  }
  const copy = mergeProjectMergesDocuments(saved, saved);
  copy.merges[0].scope.sessions.push('codex-test/copy-only');
  assert.deepEqual(saved.merges[0].scope.sessions, ['codex-test/source-session']);
});

test('concurrent scope captures union deterministically without changing the semantic merge timestamp', () => {
  const first = document(edge('source', 'target', 1, { scope: scope(['codex-test/session-a']), target_scope: scope(['codex-test/target-a']) }));
  const second = document(edge('source', 'target', 1, { scope: scope(['codex-test/session-b'], ['codex-test/native-project']), target_scope: scope(['codex-test/target-b']) }));
  const merged = mergeProjectMergesDocuments(first, second);
  assert.deepEqual(merged, mergeProjectMergesDocuments(second, first));
  assert.deepEqual(merged.merges[0].version, stamp(1));
  assert.deepEqual(merged.merges[0].scope, scope(['codex-test/session-a', 'codex-test/session-b'], ['codex-test/native-project']));
  assert.deepEqual(merged.merges[0].target_scope, scope(['codex-test/target-a', 'codex-test/target-b']));
});

test('saving a merge combines source and target days across readers, preserves target name and original source bytes', async t => {
  const f = await fixture(t), before = await fs.readFile(f.file), initial = await readManualRecords(f.config);
  const saved = await f.merge('source', 'target');
  assert.equal(saved.project_id, 'source'); assert.equal(saved.target_id, 'target'); assert.match(saved.undo_token, /^[a-f0-9]{64}$/);
  const persisted = (await readProjectMergesDocument(f.config)).merges[0];
  assert.deepEqual(persisted.scope, scope(['codex-test/source-session']));
  assert.deepEqual(persisted.target_scope, scope(['codex-test/target-session']));
  const catalog = await readProjectCatalog(f.config);
  assert.equal(catalog.projects.some(project => project.id === 'source'), false);
  assert.equal(catalog.projects.find(project => project.id === 'target').name, 'target name');
  assert.equal(catalog.aliases.source, 'target');
  assert.notEqual((await readManualRecords(f.config)).revision, initial.revision);
  for (const day of [await readTimelineDay(f.config, date), (await readProjectHistory(f.config, 'target')).days[0], (await readProjectHistory(f.config, 'source')).days[0]]) {
    assert.equal(day.projects.some(project => project.project_id === 'source'), false);
    const target = day.projects.find(project => project.project_id === 'target');
    assert.equal(target.project_name, 'target name');
    assert.ok(target.brief.includes('source summary')); assert.ok(target.brief.includes('target summary'));
    assert.deepEqual(target.work, ['target work', 'source work']);
  }
  assert.deepEqual(await fs.readFile(f.file), before);
});

test('detaching any original member of a manual merge keeps the other originals together', async t => {
  for (const original of ['source', 'target']) await t.test(original, async t => {
    const f = await publishedFixture(t);
    if (original === 'target') await f.integrate();
    const catalog = await readProjectCatalog(f.config);
    const idFor = member => catalog.projects.find(project => project.sources.some(source => source.project_id === member)).id;
    const target = idFor('target');
    await f.merge(idFor('source'), target);
    await f.merge(idFor('third'), target);
    const sourceRoot = path.join(f.config.dataRoot, 'sources', f.config.sourceId);
    const activeFile = path.join(sourceRoot, 'active.json');
    const pointer = JSON.parse(await fs.readFile(activeFile, 'utf8'));
    const dayFile = path.join(sourceRoot, 'versions', pointer.version, 'days', date + '.json');
    const files = [activeFile, dayFile, path.join(f.config.dataRoot, PROJECT_MERGES_FILE)];
    const before = await Promise.all(files.map(file => fs.readFile(file)));
    const selected = await readManualRecords(f.config);
    assert.deepEqual(selected.projects.find(project => project.id === target).original_projects.map(project => project.project_id).sort(), ['source', 'target', 'third']);
    const input = { action: 'detach-project-source', project_id: target, source_id: f.config.sourceId, source_project_id: original, revision: selected.revision };
    await assert.rejects(saveManualRecord(f.config, { ...input, source_project_id: 'unrelated' }), { code: 'PROJECT_NOT_FOUND' });
    const saved = await saveManualRecord(f.config, input);
    assert.notEqual(saved.detached_project_id, saved.project_id);
    assert.deepEqual(await Promise.all(files.map(file => fs.readFile(file))), before, 'detaching writes its own user data without rewriting merge history or source facts');
    await assert.rejects(saveManualRecord(f.config, input), { code: 'MANUAL_RECORDS_CONFLICT' });
    const membersAt = async projectId => (await readProjectHistory(f.config, projectId)).days[0].projects[0].sourceEntries.map(entry => entry.project_id).sort();
    assert.deepEqual(await membersAt(saved.detached_project_id), [original]);
    assert.deepEqual(await membersAt(saved.project_id), ['source', 'target', 'third'].filter(member => member !== original));
    assert.equal((await readTimelineDay(f.config, date)).projects.length, 2);

    const remerged = await f.merge(saved.detached_project_id, saved.project_id);
    assert.deepEqual(await membersAt(saved.project_id), ['source', 'target', 'third']);
    await undoUserAction(f.config, { token: remerged.undo_token });
    assert.deepEqual(await membersAt(saved.detached_project_id), [original]);
    await undoUserAction(f.config, { token: saved.undo_token });
    assert.deepEqual(await membersAt(target), ['source', 'target', 'third']);
    assert.equal((await readProjectSeparationsDocument(f.config)).separations[0].restored, true);
    assert.deepEqual(await Promise.all([activeFile, dayFile].map(file => fs.readFile(file))), before.slice(0, 2));
  });
});

test('detaching a manual merge destination leaves human names, diaries and edits with the retained project', async t => {
  const f = await publishedFixture(t);
  const catalog = await readProjectCatalog(f.config);
  const idFor = member => catalog.projects.find(project => project.sources.some(source => source.project_id === member)).id;
  const target = idFor('target');
  await f.merge(idFor('source'), target);
  await f.merge(idFor('third'), target);
  const save = async (action, fields) => saveManualRecord(f.config, { action, project_id: target, revision: (await readManualRecords(f.config)).revision, ...fields });
  await save('rename-project', { name: 'Human project heading' });
  const manualDate = '2026-10-12';
  await save('create-diary', { date: manualDate, summary: 'Human diary added to the merged project' });
  const draft = await readBubbleEdit(f.config, target, date);
  await saveBubbleEdit(f.config, { project_id: target, date, revision: draft.revision, summary: 'Human edit of the merged day', work: [], results: [], blockers: [], next_steps: [] });

  const saved = await save('detach-project-source', { source_id: f.config.sourceId, source_project_id: 'target' });
  const parent = await readProjectHistory(f.config, saved.project_id);
  const standalone = await readProjectHistory(f.config, saved.detached_project_id);
  assert.equal(parent.project.name, 'Human project heading');
  assert.equal(parent.days.find(day => day.date === date).projects[0].brief, 'Human edit of the merged day');
  assert.equal(parent.days.find(day => day.date === manualDate).projects[0].brief, 'Human diary added to the merged project');
  assert.equal(standalone.project.name, 'target name');
  assert.deepEqual(standalone.days.map(day => day.date), [date]);
  assert.equal(standalone.days[0].projects[0].brief, 'target summary');
});

test('a later legacy publication keeps new topics from the merged session together and undo restores every topic', async t => {
  const f = await fixture(t), merged = await f.merge('source', 'target');
  const publication = JSON.parse(await fs.readFile(f.file, 'utf8'));
  publication.input_hash = 'synthetic-session-topic-replacement';
  publication.projects[0] = row('replacement-topic', { source_refs: ['source-session'] });
  publication.projects.push(row('followup-topic', { source_refs: ['source-session'] }), row('independent-topic'));
  await atomicJson(f.file, publication);
  const bytes = await fs.readFile(f.file);
  const catalog = await readProjectCatalog(f.config);
  assert.deepEqual(catalog.projects.map(project => project.id).sort(), ['independent-topic', 'target', 'third']);
  assert.equal(catalog.aliases.source, 'target', 'the retired display ID remains a valid link to its merged session');
  assert.equal(catalog.aliases['replacement-topic'], 'target');
  assert.equal(catalog.aliases['followup-topic'], 'target');
  assert.ok(catalog.projects.find(project => project.id === 'target').identity_members.includes('codex-test/source'), 'saved source identities remain bound for anchored references');
  const oldHistory = await readProjectHistory(f.config, 'source');
  assert.ok(oldHistory, 'opening the retired source still reaches the merged history');
  for (const day of [await readTimelineDay(f.config, date), (await readProjectHistory(f.config, 'target')).days[0], oldHistory.days[0]]) {
    const target = day.projects.find(project => project.project_id === 'target');
    assert.ok(target.work.includes('replacement-topic work'));
    assert.ok(target.work.includes('followup-topic work'));
    assert.equal(target.work.includes('independent-topic work'), false);
    assert.equal(day.projects.some(project => project.project_id === 'replacement-topic' || project.project_id === 'followup-topic'), false);
  }
  await undoUserAction(f.config, { token: merged.undo_token });
  assert.deepEqual((await readProjectCatalog(f.config)).projects.map(project => project.id).sort(), ['followup-topic', 'independent-topic', 'replacement-topic', 'target', 'third']);
  assert.deepEqual((await readTimelineDay(f.config, date)).projects.map(project => project.project_id).sort(), ['followup-topic', 'independent-topic', 'replacement-topic', 'target', 'third']);
  assert.deepEqual(await fs.readFile(f.file), bytes, 'scope overlays and undo do not rewrite published facts');
});

test('retired source aliases never replace a recycled current display identity', () => {
  const saved = document(edge('retired-source', 'target', 1, { members: ['codex-test/old-member'], target_members: ['codex-test/target'], scope: scope(['codex-test/source-session']) }));
  const projects = new Map([
    ['retired-source', metadata('retired-source', { sources: [{ source_id: 'codex-test', project_id: 'unrelated' }], merge_scope: scope(['codex-test/unrelated-session']) })],
    ['new-topic', metadata('new-topic', { merge_scope: scope(['codex-test/source-session']) })],
    ['target', metadata('target')],
  ]);
  const index = mergeProjectIndex({ projects, activities: new Map(), redirects: new Map() }, saved);
  assert.ok(index.projects.has('retired-source'));
  assert.equal(index.redirects.has('retired-source'), false, 'a current unrelated display ID cannot become a saved alias');
  assert.equal(index.redirects.get('new-topic'), 'target');
  assert.equal(index.projects.size, 2);
});

test('conflicting saved claims leave a retired target alias unresolved while source aliases remain valid', () => {
  const projects = new Map([
    ['source-a-current', metadata('source-a-current', { merge_scope: scope(['codex-test/session-a']) })],
    ['source-b-current', metadata('source-b-current', { merge_scope: scope(['codex-test/session-b']) })],
    ['target-a', metadata('target-a')],
    ['target-b', metadata('target-b')],
  ]);
  const saved = document(
    edge('retired-source-a', 'retired-target', 1, { members: ['codex-test/old-source-a'], target_members: ['codex-test/target-a'], scope: scope(['codex-test/session-a']) }),
    edge('retired-source-b', 'retired-target', 2, { members: ['codex-test/old-source-b'], target_members: ['codex-test/target-b'], scope: scope(['codex-test/session-b']) }),
  );
  const result = projectMergeMap(saved, projects);
  assert.deepEqual(redirects(result), [['source-a-current', 'target-a'], ['source-b-current', 'target-b']]);
  assert.equal(result.aliases.has('retired-target'), false, 'a recycled retired target cannot choose between two independently proven identities');
  assert.equal(result.aliases.get('retired-source-a'), 'target-a');
  assert.equal(result.aliases.get('retired-source-b'), 'target-b');
  const reordered = projectMergeMap(document(...[...saved.merges].reverse()), new Map([...projects].reverse()));
  assert.deepEqual([...result.aliases].sort(), [...reordered.aliases].sort());
});

test('merging two topics from the same session uses the selected target identity and can be undone', async t => {
  const f = await fixture(t), publication = JSON.parse(await fs.readFile(f.file, 'utf8'));
  publication.input_hash = 'synthetic-same-session-topics';
  publication.projects.find(project => project.project_id === 'target').source_refs = ['source-session'];
  await atomicJson(f.file, publication);
  const saved = await f.merge('source', 'target');
  const catalog = await readProjectCatalog(f.config);
  assert.deepEqual(catalog.projects.map(project => project.id).sort(), ['target', 'third']);
  assert.equal(catalog.aliases.source, 'target');
  const merged = (await readTimelineDay(f.config, date)).projects.find(project => project.project_id === 'target');
  assert.deepEqual(merged.work, ['target work', 'source work']);
  assert.deepEqual(merged.source_refs, ['source-session']);
  await undoUserAction(f.config, { token: saved.undo_token });
  assert.deepEqual((await readProjectCatalog(f.config)).projects.map(project => project.id).sort(), ['source', 'target', 'third']);
});

test('published and integrated readers preserve merged session and whole-project ownership through new publications', async t => {
  for (const integrated of [false, true]) for (const native of [false, true]) await t.test(`${integrated ? 'integrated' : 'published'} ${native ? 'native project' : 'session'}`, async t => {
    const f = await publishedFixture(t, { native });
    if (integrated) await f.integrate();
    const initial = await readProjectCatalog(f.config);
    const find = id => initial.projects.find(project => project.sources.some(source => source.source_id === f.config.sourceId && source.project_id === id));
    const source = find('source'), target = find('target');
    const saved = await f.merge(source.id, target.id);
    const merge = (await readProjectMergesDocument(f.config)).merges[0];
    assert.deepEqual(merge.scope.sessions, ['codex-test/source-session']);
    assert.deepEqual(merge.scope.projects, native ? ['codex-test/native-project'] : []);
    await f.publish([row('new-topic', { source_refs: [native ? 'new-project-session' : 'source-session'] }), row('target'), row('third'), row('projectless', { project_name: 'new-topic name' })]);
    if (integrated) await f.integrate();
    const current = await readProjectCatalog(f.config);
    assert.equal(current.projects.some(project => project.sources.some(source => source.project_id === 'new-topic') && project.id !== target.id), false);
    assert.equal(current.projects.length, 3);
    const day = await readTimelineDay(f.config, date), merged = day.projects.find(project => project.project_id === target.id);
    assert.ok(merged.work.includes('new-topic work'));
    assert.equal(merged.work.includes('projectless work'), false);
    assert.equal(day.projects.length, 3);
    await undoUserAction(f.config, { token: saved.undo_token });
    const restored = await readProjectCatalog(f.config);
    assert.equal(restored.projects.length, 4);
    assert.ok(restored.projects.some(project => project.sources.some(source => source.project_id === 'new-topic')));
  });
});

test('merge saves reject self, missing, read-only and stale requests without publishing a sidecar', async t => {
  const f = await fixture(t), revision = (await readManualRecords(f.config)).revision;
  await assert.rejects(f.merge('source', 'source'), { code: 'MANUAL_RECORDS_INVALID' });
  await assert.rejects(f.merge('missing', 'target'), { code: 'PROJECT_NOT_FOUND' });
  await assert.rejects(f.merge('source', 'missing'), { code: 'PROJECT_NOT_FOUND' });
  for (const mode of ['viewer', 'localOnly', 'readOnly']) await assert.rejects(saveProjectMerge({ ...f.config, [mode]: true }, { action: 'merge-project', project_id: 'source', target_id: 'target', revision }), { code: 'VIEW_ONLY' });
  await saveManualRecord(f.config, { action: 'rename-project', project_id: 'target', name: 'Renamed target', revision });
  await assert.rejects(f.merge('source', 'target', revision), { code: 'MANUAL_RECORDS_CONFLICT' });
  assert.equal(await readProjectMergesDocument(f.config), null);
});

test('undo restores both projects with a newer compensating stamp that wins against stale synchronized merge data', async t => {
  const f = await fixture(t), bytes = await fs.readFile(f.file), saved = await f.merge('source', 'target');
  const stale = await readProjectMergesDocument(f.config);
  const undone = await undoUserAction(f.config, { token: saved.undo_token });
  assert.equal(undone.kind, 'project-merge'); assert.equal(undone.undone, true);
  assert.deepEqual(await undoUserAction(f.config, { token: saved.undo_token }), undone, 'repeated undo is idempotent');
  const restored = await readProjectMergesDocument(f.config);
  assert.equal(restored.merges[0].restored, true);
  assert.ok(compareChangeStamps(restored.merges[0].version, stale.merges[0].version) > 0);
  const merged = mergeProjectMergesDocuments(stale, restored);
  assert.deepEqual(merged, mergeProjectMergesDocuments(restored, stale));
  await atomicJson(path.join(f.config.dataRoot, PROJECT_MERGES_FILE), merged);
  assert.deepEqual((await readTimelineDay(f.config, date)).projects.map(project => project.project_id).sort(), ['source', 'target', 'third']);
  assert.equal((await readProjectCatalog(f.config)).aliases.source, undefined);
  assert.deepEqual(await fs.readFile(f.file), bytes);
});

test('Ctrl+Z style LIFO undo reverses chained merges one step at a time', async t => {
  const f = await fixture(t), first = await f.merge('source', 'target'), second = await f.merge('target', 'third');
  assert.deepEqual((await readProjectCatalog(f.config)).projects.map(project => project.id), ['third']);
  await undoUserAction(f.config, { token: second.undo_token });
  assert.deepEqual((await readProjectCatalog(f.config)).projects.map(project => project.id).sort(), ['target', 'third']);
  assert.equal((await readProjectCatalog(f.config)).aliases.source, 'target');
  await undoUserAction(f.config, { token: first.undo_token });
  assert.deepEqual((await readProjectCatalog(f.config)).projects.map(project => project.id).sort(), ['source', 'target', 'third']);
});

test('editing a merged diary replaces its combined text once and undo restores the combined view and separate projects', async t => {
  const f = await fixture(t), merged = await f.merge('source', 'target');
  const draft = await readBubbleEdit(f.config, 'target', date);
  const edited = await saveBubbleEdit(f.config, { project_id: 'target', date, revision: draft.revision, summary: 'Human replacement', work: ['Human work'], results: [], blockers: [], next_steps: [] });
  const changed = await readTimelineDay(f.config, date), target = changed.projects.find(project => project.project_id === 'target');
  assert.equal(changed.projects.filter(project => project.project_id === 'target').length, 1);
  assert.equal(changed.projects.some(project => project.project_id === 'source'), false);
  assert.equal(target.brief, 'Human replacement'); assert.deepEqual(target.work, ['Human work']);
  await undoUserAction(f.config, { token: edited.undo_token });
  const restored = (await readTimelineDay(f.config, date)).projects.find(project => project.project_id === 'target');
  assert.ok(restored.brief.includes('source summary')); assert.ok(restored.brief.includes('target summary'));
  await undoUserAction(f.config, { token: merged.undo_token });
  assert.deepEqual((await readTimelineDay(f.config, date)).projects.map(project => project.project_id).sort(), ['source', 'target', 'third']);
});

test('deleting a merged diary or project hides all its members and Ctrl+Z restores the combined view', async t => {
  for (const action of ['delete-diary', 'delete-project']) {
    await t.test(action, async t => {
      const f = await fixture(t), merged = await f.merge('source', 'target');
      const deleted = await saveManualRecord(f.config, { action, project_id: 'target', ...(action === 'delete-diary' ? { date } : {}), revision: (await readManualRecords(f.config)).revision });
      assert.deepEqual((await readTimelineDay(f.config, date)).projects.map(project => project.project_id), ['third']);
      if (action === 'delete-project') {
        assert.deepEqual((await readProjectCatalog(f.config)).projects.map(project => project.id), ['third']);
        assert.equal(await readProjectHistory(f.config, 'target'), null);
      }
      await undoUserAction(f.config, { token: deleted.undo_token });
      const restored = (await readTimelineDay(f.config, date)).projects.find(project => project.project_id === 'target');
      assert.ok(restored.brief.includes('source summary')); assert.ok(restored.brief.includes('target summary'));
      await undoUserAction(f.config, { token: merged.undo_token });
      assert.deepEqual((await readTimelineDay(f.config, date)).projects.map(project => project.project_id).sort(), ['source', 'target', 'third']);
    });
  }
});

test('deleting a merged user-created destination keeps its source hidden through a new publication and undo restores it', async t => {
  const f = await fixture(t);
  const created = await saveManualRecord(f.config, { action: 'create-diary', project_name: 'User destination', date, summary: 'Manual destination text', revision: (await readManualRecords(f.config)).revision });
  const id = created.project_id, merged = await f.merge('source', id);
  const deleted = await saveManualRecord(f.config, { action: 'delete-project', project_id: id, revision: (await readManualRecords(f.config)).revision });
  const assertHidden = async () => {
    const catalog = await readProjectCatalog(f.config);
    assert.equal(catalog.projects.some(project => project.id === 'source' || project.id === id), false);
    assert.equal((await readTimelineDay(f.config, date)).projects.some(project => project.project_id === 'source' || project.project_id === id), false);
  };
  await assertHidden();
  const publication = JSON.parse(await fs.readFile(f.file, 'utf8'));
  publication.input_hash = 'synthetic-new-publication'; publication.projects[0].work.push('New source work');
  await atomicJson(f.file, publication);
  await assertHidden();
  await undoUserAction(f.config, { token: deleted.undo_token });
  const restored = (await readTimelineDay(f.config, date)).projects.find(project => project.project_id === id);
  assert.ok(restored); assert.ok(restored.brief.includes('Manual destination text')); assert.ok(restored.work.includes('New source work'));
  await undoUserAction(f.config, { token: merged.undo_token });
  assert.equal((await readProjectCatalog(f.config)).projects.some(project => project.id === 'source'), true);
});

test('a later legacy publication appends only new source facts after editing a merged diary', async t => {
  const f = await fixture(t); await f.merge('source', 'target');
  const draft = await readBubbleEdit(f.config, 'target', date);
  await saveBubbleEdit(f.config, { project_id: 'target', date, revision: draft.revision, summary: 'Human original', work: ['Human work'], results: [], blockers: [], next_steps: [] });
  const saved = await readBubbleEditsDocument(f.config);
  assert.equal(saved.edits[0].source_baseline.length, 2, 'both original source projects remain in the human baseline');
  const publication = JSON.parse(await fs.readFile(f.file, 'utf8'));
  publication.input_hash = 'synthetic-source-addition';
  publication.projects[0].work.push('New source work'); publication.projects[0].results.push('New source result'); publication.projects[0].source_refs.push('new-source-session');
  await atomicJson(f.file, publication);
  const target = (await readTimelineDay(f.config, date)).projects.find(project => project.project_id === 'target');
  assert.ok(target.brief.startsWith('Human original'));
  assert.deepEqual(target.work, ['Human work', 'New source work']);
  assert.deepEqual(target.results, ['New source result']);
  assert.equal(target.sourceEntries.length, 2);
  assert.deepEqual(await readBubbleEditsDocument(f.config), saved, 'reading additions never rewrites the human original');
});

test('a later chained merge preserves the edited combined original, appends fresh facts once and undoes to the edited group', async t => {
  const f = await fixture(t), original = await fs.readFile(f.file);
  await f.merge('source', 'target');
  const draft = await readBubbleEdit(f.config, 'target', date);
  await saveBubbleEdit(f.config, { project_id: 'target', date, revision: draft.revision, summary: 'Human only', work: ['Human work'], results: [], blockers: [], next_steps: [] });
  const humanDocument = await readBubbleEditsDocument(f.config);
  const second = await f.merge('target', 'third');
  const assertCombined = async (projectId, includeThird) => {
    const project = (await readTimelineDay(f.config, date)).projects.find(row => row.project_id === projectId);
    assert.ok(project.brief.includes('Human only'));
    assert.ok(!project.brief.includes('source summary')); assert.ok(!project.brief.includes('target summary'));
    assert.ok(!project.work.includes('source work')); assert.ok(!project.work.includes('target work'));
    assert.ok(!project.results.includes('source result')); assert.ok(!project.results.includes('target result'));
    assert.equal(project.work.filter(value => value === 'Human work').length, 1);
    assert.equal(project.work.includes('third work'), includeThird);
    return project;
  };
  await assertCombined('third', true);
  assert.deepEqual(await fs.readFile(f.file), original, 'merges and human edits never rewrite source publications');
  const publication = JSON.parse(original);
  publication.input_hash = 'synthetic-chain-source-addition';
  const source = publication.projects.find(row => row.project_id === 'source');
  source.work.push('New chained source work'); source.results.push('New chained source result'); source.source_refs.push('new-chained-source-session');
  await atomicJson(f.file, publication);
  for (let read = 0; read < 2; read++) {
    const project = await assertCombined('third', true);
    assert.equal(project.work.filter(value => value === 'New chained source work').length, 1);
    assert.equal(project.results.filter(value => value === 'New chained source result').length, 1);
  }
  assert.deepEqual(await readBubbleEditsDocument(f.config), humanDocument, 'new facts append without replacing the human sidecar');
  await undoUserAction(f.config, { token: second.undo_token });
  const restored = await assertCombined('target', false);
  assert.equal(restored.work.filter(value => value === 'New chained source work').length, 1);
  assert.equal(restored.results.filter(value => value === 'New chained source result').length, 1);
  const catalog = await readProjectCatalog(f.config);
  assert.equal(catalog.aliases.source, 'target'); assert.equal(catalog.aliases.target, undefined);
  assert.ok(catalog.projects.some(project => project.id === 'third'));
});

test('upgrading legacy merge scopes preserves human edit and deletion ordering during later merges', async t => {
  for (const action of ['human-edit', 'delete-diary']) await t.test(action, async t => {
    const f = await fixture(t);
    await f.merge('source', 'target');
    const legacy = await readProjectMergesDocument(f.config), originalVersion = structuredClone(legacy.merges[0].version);
    for (const merge of legacy.merges) for (const field of ['scope', 'target_scope', 'scope_version']) delete merge[field];
    await atomicJson(path.join(f.config.dataRoot, PROJECT_MERGES_FILE), legacy);
    if (action === 'human-edit') {
      const draft = await readBubbleEdit(f.config, 'target', date);
      await saveBubbleEdit(f.config, { project_id: 'target', date, revision: draft.revision, summary: 'Human combined original', work: ['Human selected work'], results: [], blockers: [], next_steps: [] });
      await f.merge('target', 'third');
      const combined = (await readTimelineDay(f.config, date)).projects.find(project => project.project_id === 'third');
      assert.ok(combined.brief.includes('Human combined original'));
      assert.ok(combined.work.includes('Human selected work'));
      assert.ok(combined.work.includes('third work'));
      assert.equal(combined.brief.includes('source summary'), false);
      assert.equal(combined.brief.includes('target summary'), false);
      assert.equal(combined.work.includes('source work'), false);
      assert.equal(combined.work.includes('target work'), false);
    } else {
      await saveManualRecord(f.config, { action: 'delete-diary', project_id: 'target', date, revision: (await readManualRecords(f.config)).revision });
      const created = await saveManualRecord(f.config, { action: 'create-diary', project_name: 'Unrelated destination', date, summary: 'Unrelated destination content', revision: (await readManualRecords(f.config)).revision });
      await f.merge('third', created.project_id);
      const day = await readTimelineDay(f.config, date);
      assert.equal(day.projects.some(project => project.project_id === 'target' || project.project_id === 'source'), false, 'scope capture cannot revive the deleted merged diary');
    }
    const upgraded = (await readProjectMergesDocument(f.config)).merges.find(merge => merge.project_id === 'source');
    assert.deepEqual(upgraded.version, originalVersion, 'capturing identity metadata does not create a newer semantic merge action');
    assert.deepEqual(upgraded.scope.sessions, ['codex-test/source-session']);
  });
});

test('merge and separation documents make a model-free Git round trip and newer undo markers win', async t => {
  const f = await syncFixture(t), first = await f.config('codex-merge-a'), second = await f.config('codex-merge-b');
  const active = document(edge('source', 'target', 1, { scope: scope(['codex-test/source-session'], ['codex-test/native-project']), target_scope: scope(['codex-test/target-session']) }));
  const member = 'codex-test/source';
  const separation = { schema_version: 1, separations: [{ member_key: member, project_id: 'target', detached_project_id: detachedProjectId(member), remaining_members: ['codex-test/target'], restored: false, detached_version: stamp(2), version: stamp(2) }] };
  await atomicJson(path.join(first.dataRoot, PROJECT_MERGES_FILE), active);
  await atomicJson(path.join(first.dataRoot, PROJECT_SEPARATIONS_FILE), separation);
  assert.equal((await runSync(first, userOptions())).state, 'synced');
  assert.equal((await runSync(second, userOptions({ pullOnly: true }))).state, 'synced');
  assert.deepEqual(await readProjectMergesDocument(second), active);
  assert.deepEqual(await readProjectSeparationsDocument(second), separation);
  const restored = document({ ...active.merges[0], restored: true, version: stamp(2) });
  const reattached = { schema_version: 1, separations: [{ ...separation.separations[0], restored: true, version: stamp(3) }] };
  await atomicJson(path.join(second.dataRoot, PROJECT_MERGES_FILE), restored);
  await atomicJson(path.join(second.dataRoot, PROJECT_SEPARATIONS_FILE), reattached);
  assert.equal((await runSync(second, userOptions())).state, 'synced');
  await atomicJson(path.join(first.dataRoot, PROJECT_MERGES_FILE), active);
  await atomicJson(path.join(first.dataRoot, PROJECT_SEPARATIONS_FILE), separation);
  const synced = await runSync(first, userOptions());
  assert.equal(synced.state, 'synced'); assert.equal(synced.pending, false);
  assert.deepEqual(await readProjectMergesDocument(first), restored);
  assert.deepEqual(await readProjectSeparationsDocument(first), reattached);
  const remote = await readRemoteSnapshot(first);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(remote.root, PROJECT_MERGES_FILE), 'utf8')), restored);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(remote.root, PROJECT_SEPARATIONS_FILE), 'utf8')), reattached);
});

test('project merge HTTP route enforces origin, conflicts and viewers and provides a working undo capability', async t => {
  const f = await serverFixture(); t.after(() => f.close());
  await atomicJson(path.join(f.config.dataRoot, 'sources', f.config.sourceId, 'source.json'), { timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: 'asia-shanghai-0400-v1' });
  const target = await saveManualRecord(f.config, { action: 'create-diary', project_name: 'Manual destination', date, summary: 'Destination original', revision: (await readManualRecords(f.config)).revision });
  const endpoint = f.service.url + '/api/manual-records';
  const get = async () => (await fetch(endpoint)).json();
  const body = { action: 'merge-project', project_id: 'project-1', target_id: target.project_id, revision: (await get()).revision };
  const post = (body, headers = {}) => fetch(endpoint, { method: 'POST', headers: { Origin: f.service.url, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  assert.equal((await post(body, { Origin: 'http://untrusted.example' })).status, 403);
  const response = await post(body); assert.equal(response.status, 200);
  const merged = await response.json(); assert.match(merged.undo_token, /^[a-f0-9]{64}$/);
  assert.equal((await get()).projects.some(project => project.id === 'project-1'), false);
  assert.equal((await post(body)).status, 409);
  const undo = await fetch(f.service.url + '/api/undo', { method: 'POST', headers: { Origin: f.service.url, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: merged.undo_token }) });
  assert.equal(undo.status, 200); assert.equal((await undo.json()).undone, true);
  assert.equal((await get()).projects.some(project => project.id === 'project-1'), true);
  const viewer = await serverFixture({ viewer: true }); t.after(() => viewer.close());
  assert.equal((await fetch(viewer.service.url + '/api/manual-records', { method: 'POST', headers: { Origin: viewer.service.url, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).status, 403);
});
