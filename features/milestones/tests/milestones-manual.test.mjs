import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot, workspaceRoot } from '../../../core/common.mjs';
import { withUserDataLock, writePreferencePatch } from '../../../core/preferences.mjs';
import { startServer } from '../../../app/server.mjs';
import descriptor from '../index.mjs';
import { milestoneTrajectories } from '../backend/evidence.mjs';
import { mergeMilestoneDocuments, publicMilestones, readMilestoneDocument, saveMilestoneAssessments, updateManualMilestone, validateMilestoneDocument } from '../backend/store.mjs';
import * as sync from '../backend/sync.mjs';

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'manual-medals-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = { workspaceRoot, scriptsRoot, runtimeRoot: path.join(root, 'runtime'), dataRoot: path.join(root, 'data'), sourceId: 'manual-medal-test' };
  const project = { project_id: 'canonical-one', project_name: 'Synthetic diary' }, dates = ['2026-10-01', '2026-10-02'];
  const input = { days: dates.map(date => ({ date, entries: [{ member_key: 'source/project', project_name: project.project_name, results: ['Synthetic tested result.'] }] })) };
  const snapshot = { projects: [{ id: project.project_id, name: project.project_name, members: ['source/project'] }], projectMap: { members: { 'source/project': project.project_id } }, currentInput: input, stale: false };
  const dependencies = { readIntegrationSnapshot: async () => snapshot, readTimelineDay: async (_, date) => dates.includes(date) ? { date, projects: [project] } : null };
  await withUserDataLock(config, () => writePreferencePatch(config, { milestonesEnabled: true }));
  const state = () => publicMilestones(config, dependencies);
  const choose = async (awarded, date = dates[0], extra = {}) => updateManualMilestone(config, { date, project_id: project.project_id, revision: (await state()).revision, awarded, ...extra }, dependencies);
  const award = date => ({ date, fingerprint: milestoneTrajectories(input, snapshot)[0].days.find(day => day.date === date).fingerprint, awarded: true, title: 'Synthetic model award', reason: 'Synthetic fixture assessment.', evidence: [{ fact_id: 'fact-' + '0'.repeat(24), date, member_key: 'source/project', quote: 'Synthetic tested result.' }], context_complete: true, coverage: 'complete', review: { reviewed_at: '2026-10-01T00:00:00.000Z', model: 'synthetic', reasoning_effort: 'test', provider: 'synthetic_test', authentication_verified: false, receipt_id: null, source_input_hash: '0'.repeat(64), prompt_version: 'test', strategy_version: 'test' } });
  return { config, project, dates, snapshot, dependencies, state, choose, award };
}

test('manual add/remove preserves model receipts and removal survives newer model assessment and stale integration', async t => {
  const f = await fixture(t);
  await saveMilestoneAssessments(f.config, f.project, [f.award(f.dates[0])]);
  const before = await readMilestoneDocument(f.config, f.project);
  const added = await f.choose(true, f.dates[0], { title: '我的奖章', reason: '由用户确认。' });
  assert.equal(added.viewOnly, false); assert.equal(added.marks[0].source, 'manual'); assert.equal(added.marks[0].title, '我的奖章');
  let document = await readMilestoneDocument(f.config, f.project);
  assert.equal(document.schema_version, 3); assert.deepEqual(document.assessments, before.assessments);
  assert.deepEqual(Object.keys(document.manual[0]).sort(), ['awarded', 'date', 'maintenance', 'reason', 'title', 'version']);
  assert.deepEqual(document.manual[0].maintenance, { actor: 'user', fields: ['medal'], operation: 'add' });
  const removed = await f.choose(false); assert.deepEqual(removed.marks, []); assert.notEqual(removed.revision, added.revision);
  await saveMilestoneAssessments(f.config, f.project, [{ ...f.award(f.dates[0]), title: 'Newer model award' }]);
  assert.deepEqual((await f.state()).marks, []);
  document = await readMilestoneDocument(f.config, f.project); assert.equal(document.manual[0].awarded, false); assert.equal(document.assessments[0].title, before.assessments[0].title, 'a late model save cannot replace an assessment beneath a human choice');
  assert.deepEqual(document.manual[0].maintenance, { actor: 'user', fields: ['medal'], operation: 'remove' });
  f.snapshot.stale = true; assert.equal((await f.choose(true)).marks[0].source, 'manual');
  assert.equal((await f.state()).state, 'integration_unavailable');
});

test('manual writes validate existing bubble, reject stale revisions and arbitrary review metadata', async t => {
  const f = await fixture(t), revision = (await f.state()).revision;
  const base = { date: f.dates[0], project_id: f.project.project_id, revision, awarded: true };
  await assert.rejects(updateManualMilestone(f.config, { ...base, project_id: 'unrelated' }, f.dependencies), { code: 'MILESTONES_NOT_FOUND' });
  await assert.rejects(updateManualMilestone(f.config, { ...base, date: '2026-10-03' }, f.dependencies), { code: 'MILESTONES_NOT_FOUND' });
  for (const extra of [{ date: '2026-02-30' }, { review: {} }, { awarded: 'true' }, { title: '\u0000' }, { reason: 'x'.repeat(601) }]) await assert.rejects(updateManualMilestone(f.config, { ...base, ...extra }, f.dependencies), { code: 'MILESTONES_INVALID' });
  await f.choose(true);
  await assert.rejects(updateManualMilestone(f.config, base, f.dependencies), error => error.code === 'MILESTONES_CONFLICT' && error.current.marks.length === 1);
  await assert.rejects(updateManualMilestone({ ...f.config, viewer: true }, base, f.dependencies), { code: 'MILESTONES_VIEW_ONLY' });
  await assert.rejects(updateManualMilestone({ ...f.config, localOnly: true }, base, f.dependencies), { code: 'MILESTONES_VIEW_ONLY' });
  assert.equal((await publicMilestones({ ...f.config, viewer: true }, f.dependencies)).viewOnly, true);
  assert.equal((await publicMilestones({ ...f.config, localOnly: true }, f.dependencies)).viewOnly, true);
  await withUserDataLock(f.config, () => writePreferencePatch(f.config, { milestonesEnabled: false }));
  await assert.rejects(updateManualMilestone(f.config, base, f.dependencies), { code: 'MILESTONES_DISABLED' });
  assert.equal((await f.state()).enabled, false);
});

test('sync merges independent manual dates and latest choices without replacing assessments', async t => {
  const f = await fixture(t);
  await saveMilestoneAssessments(f.config, f.project, f.dates.map(f.award));
  await f.choose(true); const first = await readMilestoneDocument(f.config, f.project);
  await f.choose(false); await f.choose(true, f.dates[1]); const second = await readMilestoneDocument(f.config, f.project);
  const merged = mergeMilestoneDocuments(first, second);
  assert.deepEqual(merged, mergeMilestoneDocuments(second, first)); assert.deepEqual(merged.assessments, second.assessments);
  assert.deepEqual(merged.manual.map(item => [item.date, item.awarded]), [[f.dates[0], false], [f.dates[1], true]]);
  assert.deepEqual(sync.merge('', first, second), merged);
  const relative = (await sync.list(f.config, f.config.dataRoot))[0]; assert.equal(sync.validate(relative, merged), merged);
  const invalid = structuredClone(merged); invalid.manual[0].review = {};
  assert.throws(() => validateMilestoneDocument(invalid), { code: 'MILESTONES_INVALID' });
  const duplicate = structuredClone(merged); duplicate.manual.push(duplicate.manual[0]);
  assert.throws(() => validateMilestoneDocument(duplicate), { code: 'MILESTONES_INVALID' });
});

test('manual HTTP capability delegates validation and declares guarded writes with actionable status codes', () => {
  const route = descriptor.http.find(route => route.method === 'POST' && route.path === '/api/milestones');
  assert.equal(route.write, true); assert.equal(route.disabledError, 'MILESTONES_DISABLED');
  for (const [code, status] of [['MILESTONES_INVALID', 400], ['MILESTONES_INVALID_CONTENT_TYPE', 400], ['MILESTONES_CONFLICT', 409], ['USER_DATA_BUSY', 409], ['MILESTONES_NOT_FOUND', 404], ['MILESTONES_DISABLED', 403], ['MILESTONES_VIEW_ONLY', 403]]) assert.equal(route.status({ code }), status);
  assert.deepEqual(route.errorBody({ code: 'MILESTONES_CONFLICT', current: { revision: 'fixture' } }), { error: 'MILESTONES_CONFLICT', current: { revision: 'fixture' } });
});

test('automatic milestone commit waits for a held data lock and revalidates opt-in after admission', async t => {
  const f = await fixture(t), entered = Promise.withResolvers(), release = Promise.withResolvers();
  const competingCommit = withUserDataLock(f.config, async () => { entered.resolve(); await release.promise; });
  await entered.promise;
  let settled = false;
  const saving = saveMilestoneAssessments(f.config, f.project, [f.award(f.dates[0])]).finally(() => { settled = true; });
  try {
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(settled, false, 'short concurrent user-data writes do not fail an assessed batch');
  } finally { release.resolve(); await competingCommit; }
  const saved = await saving;
  assert.equal(saved.assessments.length, 1);
  assert.equal(saved.assessments[0].title, 'Synthetic model award');
  const enteredAgain = Promise.withResolvers(), releaseAgain = Promise.withResolvers();
  const disabling = withUserDataLock(f.config, async () => { enteredAgain.resolve(); await releaseAgain.promise; await writePreferencePatch(f.config, { milestonesEnabled: false }); });
  await enteredAgain.promise;
  const rejected = assert.rejects(saveMilestoneAssessments(f.config, f.project, [f.award(f.dates[1])]), { code: 'MILESTONES_DISABLED' });
  releaseAgain.resolve(); await disabling; await rejected;
  assert.equal((await readMilestoneDocument(f.config, f.project)).assessments.length, 1, 'waiting does not bypass a newer disable choice');
});

test('loopback HTTP persists add/remove and enforces origin, viewer, opt-in and optimistic revision', async t => {
  const f = await fixture(t), date = f.dates[0], directory = path.join(f.config.dataRoot, 'sources', f.config.sourceId, 'days');
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, date + '.json'), JSON.stringify({ schema_version: 1, date, coverage: { status: 'complete' }, provisional: true, projects: [{ ...f.project, brief: 'Synthetic manual-medal HTTP fixture', work: [], results: [], blockers: [], next_steps: [], source_refs: [] }] }));
  Object.assign(f.config, { host: '127.0.0.1', port: 0 });
  const service = await startServer(f.config, { openBrowser: false, update: false, api: {} });
  t.after(() => service.close());
  const read = async () => (await fetch(service.url + '/api/milestones')).json();
  const post = (body, origin = service.url) => fetch(service.url + '/api/milestones', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const base = { date, project_id: f.project.project_id, revision: (await read()).revision, awarded: true };
  assert.equal((await post(base, 'https://untrusted.example')).status, 403);
  assert.equal((await fetch(service.url + '/api/milestones', { method: 'POST', headers: { Origin: service.url, 'Content-Type': 'text/plain' }, body: '{}' })).status, 400);
  const added = await post(base); assert.equal(added.status, 200); assert.equal((await added.json()).marks[0].source, 'manual');
  assert.equal((await post(base)).status, 409);
  const removed = await post({ ...base, revision: (await read()).revision, awarded: false }); assert.equal(removed.status, 200); assert.deepEqual((await removed.json()).marks, []);
  f.config.viewer = true; assert.equal((await post({ ...base, revision: (await read()).revision })).status, 403); assert.equal((await read()).viewOnly, true);
  f.config.viewer = false; await withUserDataLock(f.config, () => writePreferencePatch(f.config, { milestonesEnabled: false }));
  assert.equal((await post(base)).status, 403); assert.equal((await read()).enabled, false);
  await service.close();
});
