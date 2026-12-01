import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot } from '../../../shared/paths.mjs';
import { companionSnapshot, changedCompanionProjects, selectCompanionProject, companionContext } from '../backend/context.mjs';

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'companion-context-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = { workspaceRoot: root, scriptsRoot: path.join(root, 'Scripts'), dataRoot: path.join(root, 'Data'), localRoot: path.join(root, 'Scripts', '.local'), sourceId: 'fixture-source', writerId: 'fixture-writer' };
  await fs.mkdir(config.dataRoot, { recursive: true });
  return config;
}
function published() {
  return { projects: [{ id: 'alpha', name: 'Alpha', members: ['fixture-source/topic-alpha'] }, { id: 'beta', name: 'Beta', members: ['fixture-source/topic-beta'] }], aliases: { 'verified-old-alpha': 'alpha' }, data_revision: 'publication-one', day_boundary_hour: 4,
    integration: { state: 'stale', usable: false, version: 'old-integration' },
    days: Array.from({ length: 5 }, (_, index) => ({ date: `2026-11-${String(index + 3).padStart(2, '0')}`, coverage: { status: 'complete' }, projects: [
      { project_id: 'alpha', brief: `Alpha day ${index}`, work: ['Implementation'], results: ['Verified alpha result'], blockers: index === 4 ? ['Recorded limitation'] : [], next_steps: ['Next recorded step'], coverage: { status: 'partial', reason: 'One record was explicitly truncated.' }, provisional: true, edited: true, source_refs: ['fixture-session'], sourceEntries: [{ source_id: 'fixture-source', project_id: 'topic-alpha', coverage: { status: 'partial' }, provisional: true }] },
      { project_id: 'beta', brief: `Beta day ${index}`, work: [], results: ['Verified beta result'], blockers: [], next_steps: [], source_refs: ['other-fixture-session'] },
    ] })) };
}
const load = (config, value) => companionSnapshot(config, { now: new Date('2026-11-07T08:30:00.000Z'), timeline: async () => value });

test('context fingerprints ignore publication and chat-only upload changes but detect changed facts', async t => {
  const config = await fixture(t), original = published(), first = await load(config, original);
  const uploadOnly = structuredClone(original); uploadOnly.data_revision = 'another-git-revision'; uploadOnly.integration.version = 'new-receipt-same-facts';
  const same = await load(config, uploadOnly);
  assert.equal(first.fingerprint, same.fingerprint);
  assert.deepEqual(changedCompanionProjects(first, same), []);
  uploadOnly.days.at(-1).projects[1].results.push('A newly verified beta result');
  const changed = await load(config, uploadOnly);
  assert.notEqual(changed.fingerprint, first.fingerprint);
  assert.deepEqual(changedCompanionProjects(first, changed), ['beta']);
});

test('project context is bounded to one project and preserves evidence limits, sources and manual overlays', async t => {
  const snapshot = await load(await fixture(t), published()), input = companionContext(snapshot, { projectId: 'alpha', mode: 'proactive' });
  assert.equal(input.project.id, 'alpha');
  assert.equal(input.context.bubbles.length, 1);
  assert.ok(input.context.bubbles.every(bubble => bubble.project_id === 'alpha'));
  assert.ok(input.context.bubbles.every(bubble => bubble.date === '2026-11-07'));
  assert.equal(Object.hasOwn(input.context, 'overview'), false);
  const latest = input.context.bubbles[0];
  assert.equal(latest.coverage.status, 'partial'); assert.match(latest.coverage.reason, /truncated/);
  assert.equal(latest.provisional, true); assert.equal(latest.edited, true);
  assert.deepEqual(latest.source_refs, ['fixture-session']); assert.equal(latest.sources[0].coverage, 'partial');
  assert.deepEqual(input.context.integration, { state: 'stale', usable: false, version: 'old-integration' });
  assert.equal(input.context.day_boundary_hour, 4); assert.equal(input.context.timezone, 'Asia/Shanghai');
  assert.ok(input.context.references.every(reference => reference.id.startsWith('b:alpha@')));
});

test('verified aliases identify focus while chat scope stays global', async t => {
  const config = await fixture(t), source = published(), snapshot = await load(config, source);
  const focused = companionContext(snapshot, { projectId: 'verified-old-alpha' });
  assert.equal(focused.project, null); assert.equal(focused.context.focus_project.id, 'alpha');
  assert.deepEqual(focused.context.projects.map(project => project.id), ['alpha', 'beta']);
  assert.equal(companionContext(snapshot, { text: 'What changed in Alpha?' }).project, null);
  assert.equal(companionContext(snapshot, { text: 'Compare Alpha and Beta.' }).project, null);
  assert.equal(companionContext(snapshot, { projectId: 'unknown-id', text: 'How are things going?' }).project, null);
  source.projects[1].name = 'Alpha';
  const duplicateNames = await load(config, source);
  assert.equal(companionContext(duplicateNames, { text: 'Tell me about Alpha.' }).project, null);
});

function historicalPublished() {
  const value = published();
  value.projects.push({ id: 'gamma', name: 'Gamma', members: ['fixture-source/topic-gamma'] }, { id: 'empty-manual', name: 'Empty manual project', manual: true, sources: [] }, { id: 'empty-imported', name: 'Registered project without notes', sources: [] });
  for (const day of value.days) {
    day.projects.push({ project_id: 'gamma', brief: 'Manually corrected gamma note', work: ['Manual effective work'], results: ['Manual effective result'], blockers: [], next_steps: [], source_refs: ['gamma-session-one', 'gamma-session-two'], edited: true, coverage: { status: 'complete' }, provisional: false });
    for (const [index, row] of day.projects.entries()) row.message_count = { value: (index + 1) * 10, incomplete: false, fallback_sources: [] };
  }
  value.days.at(-1).projects[1].message_count = { value: 4, incomplete: true, fallback_sources: [{ source_id: 'legacy-source', source_name: 'Legacy estimate' }] };
  delete value.days.at(-1).projects[2].message_count;
  value.days.unshift({ date: '2026-01-02', coverage: { status: 'complete' }, provisional: false, projects: ['alpha', 'beta', 'gamma'].map((id, index) => ({ project_id: id, brief: 'Old ' + id + ' published note', work: ['Old verified work'], results: ['Old verified result'], blockers: [], next_steps: [], source_refs: ['old-' + id], coverage: { status: 'complete' }, provisional: false, message_count: { value: [100, 1, 3][index], incomplete: false, fallback_sources: [] } })) });
  return value;
}

test('all-project chat includes complete catalogue, old date index and every project on requested dates', async t => {
  const snapshot = await load(await fixture(t), historicalPublished());
  const input = companionContext(snapshot, { projectId: 'alpha', text: '比较昨天所有项目的情况' });
  assert.equal(input.project, null); assert.equal(input.context.scope, 'all_published_projects');
  assert.deepEqual(input.context.projects.map(project => project.id), ['alpha', 'beta', 'empty-imported', 'empty-manual', 'gamma']);
  assert.deepEqual(input.context.date_selection.dates, ['2026-11-06']);
  assert.deepEqual(input.context.bubbles.map(bubble => bubble.project_id), ['alpha', 'beta', 'gamma']);
  assert.equal(input.context.bubbles.find(bubble => bubble.project_id === 'gamma').edited, true);
  assert.deepEqual(input.context.bubbles.find(bubble => bubble.project_id === 'gamma').results, ['Manual effective result']);
  assert.equal(input.context.bubbles.find(bubble => bubble.project_id === 'alpha').coverage.status, 'partial');
  assert.equal(input.context.bubbles.find(bubble => bubble.project_id === 'alpha').provisional, true);
  assert.equal(input.context.integration.state, 'stale');
  assert.equal(input.context.coverage.comparison_complete, false);
  assert.deepEqual(input.context.projects.find(project => project.id === 'empty-manual').date_periods, []);
  assert.equal(input.context.projects.find(project => project.id === 'empty-manual').recorded_note_count, 0);
  assert.equal(input.context.date_index[0].date, '2026-01-02');
});

test('cross-project follow-ups inherit the prior human date, ignoring assistant invented dates', async t => {
  const snapshot = await load(await fixture(t), historicalPublished());
  const messages = [{ role: 'user', text: '昨天的整体成果怎么样？' }, { role: 'assistant', text: 'Today, 2026-11-07, Alpha only.' }];
  const followup = companionContext(snapshot, { projectId: 'alpha', text: '我是说考虑所有项目呢', messages });
  assert.equal(followup.context.date_selection.origin, 'conversation');
  assert.deepEqual(followup.context.date_selection.dates, ['2026-11-06']);
  assert.deepEqual(new Set(followup.context.bubbles.map(bubble => bubble.project_id)), new Set(['alpha', 'beta', 'gamma']));
  const today = companionContext(snapshot, { text: '今天呢？', messages });
  assert.equal(today.context.date_selection.origin, 'latest_question'); assert.deepEqual(today.context.date_selection.dates, ['2026-11-07']);
  const english = companionContext(snapshot, { text: 'All projects, please.', messages: [{ role: 'user', text: 'Compare yesterday.' }] });
  assert.deepEqual(english.context.date_selection.dates, ['2026-11-06']);
  const named = companionContext(snapshot, { text: 'Beta呢？', messages });
  assert.deepEqual(named.context.date_selection.dates, ['2026-11-06']);
});

test('reopened follow-ups anchor yesterday to the original human turn and the 04:00 diary boundary', async t => {
  const config = await fixture(t), snapshot = await companionSnapshot(config, { now: new Date('2026-11-10T08:30:00.000Z'), timeline: async () => historicalPublished() });
  const followup = companionContext(snapshot, { text: '考虑所有项目呢', messages: [{ role: 'user', text: '昨天整体怎么样？', created_at: '2026-11-07T08:30:00.000Z' }] });
  assert.equal(followup.context.date_selection.anchor_day, '2026-11-07'); assert.deepEqual(followup.context.date_selection.dates, ['2026-11-06']);
  const beforeBoundary = companionContext(snapshot, { text: '所有项目呢', messages: [{ role: 'user', text: '昨天整体怎么样？', created_at: '2026-11-06T19:00:00.000Z' }] });
  assert.equal(beforeBoundary.context.date_selection.anchor_day, '2026-11-06'); assert.deepEqual(beforeBoundary.context.date_selection.dates, ['2026-11-05']);
});

test('new historical topics retrieve old cross-project blockers rather than inheriting an unrelated date', async t => {
  const source = historicalPublished(); source.days[0].projects[1].blockers = ['存储性能瓶颈来自重复读取、序列化和大对象复制。'];
  const snapshot = await load(await fixture(t), source);
  const input = companionContext(snapshot, { projectId: 'alpha', text: '以前存储性能卡在哪里？', messages: [{ role: 'user', text: '昨天整体怎么样？', created_at: '2026-11-07T08:30:00.000Z' }] });
  assert.equal(input.context.date_selection.mode, 'relevant_history'); assert.equal(input.context.date_selection.origin, 'latest_question');
  assert.equal(input.context.retrieval.source, 'whole_validated_published_timeline');
  assert.ok(input.context.retrieval.query_terms.includes('存储')); assert.ok(input.context.retrieval.query_terms.includes('性能'));
  assert.ok(input.context.retrieval.matched_project_ids.includes('beta'));
  const blocker = input.context.bubbles.find(bubble => bubble.project_id === 'beta' && bubble.date === '2026-01-02');
  assert.ok(blocker); assert.equal(blocker.retrieval_match, true); assert.match(blocker.blockers.join('\n'), /重复读取/);
  assert.equal(input.context.focus_project.id, 'alpha'); assert.equal(input.project, null);
  assert.equal(input.context.projects.length, 5); assert.equal(input.context.date_index[0].date, '2026-01-02');
});

test('lexical excerpts retain matches beyond the eighth field item and beyond a long text prefix', async t => {
  const source = historicalPublished(), beta = source.days[0].projects[1];
  beta.blockers = Array.from({ length: 12 }, (_, index) => 'Unrelated old limitation ' + index);
  beta.blockers.push('x'.repeat(4000) + '存储性能瓶颈：重复读取导致停顿。' + 'y'.repeat(2000));
  const input = companionContext(await load(await fixture(t), source), { text: '以前存储性能卡在哪里？' });
  const bubble = input.context.bubbles.find(row => row.project_id === 'beta' && row.date === '2026-01-02');
  assert.match(bubble.blockers[0], /存储性能瓶颈：重复读取/);
  assert.equal(bubble.content_truncated, true); assert.equal(bubble.content_coverage.blockers.reordered_for_relevance, true);
  assert.equal(bubble.content_coverage.blockers.original_indices[0], 12); assert.ok(bubble.content_coverage.blockers.windows[0].offset > 0);
  assert.equal(bubble.content_coverage.blockers.total, 13); assert.equal(bubble.content_coverage.blockers.included, 8);
});

test('named old projects and English technical queries search the whole history without generic-word false matches', async t => {
  const source = historicalPublished();
  for (const day of source.days.slice(1)) day.projects = day.projects.filter(row => row.project_id !== 'beta');
  source.days[0].projects[1].blockers = ['Storage performance stalled because of repeated archive reads.'];
  const snapshot = await load(await fixture(t), source);
  const named = companionContext(snapshot, { text: 'Tell me about Beta.' });
  assert.ok(named.context.bubbles.some(row => row.project_id === 'beta' && row.date === '2026-01-02'));
  assert.ok(named.context.retrieval.project_mentions.includes('beta'));
  const technical = companionContext(snapshot, { text: 'Where was storage performance blocked?' });
  assert.match(technical.context.bubbles.find(row => row.project_id === 'beta').blockers[0], /archive reads/);
  const generic = companionContext(snapshot, { text: '所有项目整体情况' });
  assert.equal(generic.context.retrieval.candidate_bubbles, 0); assert.equal(generic.context.date_selection.mode, 'recent');
  const dated = companionContext(snapshot, { text: '昨天 storage performance', messages: [{ role: 'user', text: '以前 storage performance' }] });
  assert.deepEqual(dated.context.date_selection.dates, ['2026-11-06']); assert.equal(Object.hasOwn(dated.context, 'retrieval'), false);
});

test('lexical history retrieval bounds excerpt dates and truthfully counts omitted matches', async t => {
  const source = historicalPublished(), template = source.days[0];
  source.days = Array.from({ length: 20 }, (_, index) => ({ ...structuredClone(template), date: `2026-01-${String(index + 1).padStart(2, '0')}`, projects: template.projects.map(row => ({ ...structuredClone(row), blockers: row.project_id === 'beta' ? ['存储性能阻碍：第' + index + '次重复读取。'] : [] })) }));
  const input = companionContext(await load(await fixture(t), source), { text: '以前存储性能卡在哪里？' });
  assert.equal(input.context.retrieval.candidate_bubbles, 20); assert.ok(input.context.date_selection.excerpt_dates.length <= 9);
  assert.equal(input.context.retrieval.included_match_bubbles, 6); assert.equal(input.context.retrieval.omitted_match_bubbles, 14);
  assert.equal(input.context.projects.length, 5); assert.equal(input.context.date_index.length, 20);
  assert.ok(input.context.coverage.omitted_bubbles > 0); assert.equal(input.context.coverage.comparison_complete, false);
});

test('explicit old dates and wide ranges search beyond the frontend month window', async t => {
  const snapshot = await load(await fixture(t), historicalPublished());
  const old = companionContext(snapshot, { projectId: 'alpha', text: '2026年1月2日全部项目情况' });
  assert.deepEqual(old.context.date_selection.dates, ['2026-01-02']);
  assert.equal(old.context.bubbles.length, 3); assert.ok(old.context.bubbles.every(bubble => bubble.date === '2026-01-02'));
  const range = companionContext(snapshot, { text: '2026-01-02 到 2026-11-06的记录' });
  assert.equal(range.context.date_selection.mode, 'range'); assert.equal(range.context.bubbles.length, 15);
  const comparison = companionContext(snapshot, { text: 'Compare today and yesterday across all projects.' });
  assert.deepEqual(comparison.context.date_selection.dates, ['2026-11-06', '2026-11-07']); assert.equal(comparison.context.bubbles.length, 6);
});

test('global day comparison retains exact and estimated frontend metrics with truthful units', async t => {
  const snapshot = await load(await fixture(t), historicalPublished());
  const input = companionContext(snapshot, { projectId: 'alpha', text: '哪天整体做得最多？' });
  assert.equal(input.context.date_selection.mode, 'all_history');
  const old = input.context.date_index.find(day => day.date === '2026-01-02');
  assert.equal(old.message_count.value, 104); assert.equal(old.message_count.unit, 'human_user_messages'); assert.equal(old.message_count.incomplete, false);
  const latest = input.context.date_index.find(day => day.date === '2026-11-07');
  assert.equal(latest.message_count.value, null); assert.equal(latest.message_count.displayed_value, 16);
  assert.equal(latest.message_count.incomplete, true); assert.equal(latest.message_count.unit, 'mixed_frontend_display_count');
  assert.equal(input.context.coverage.supports_workload_ranking, false); assert.match(input.context.coverage.metric_interpretation, /not work hours/);
  const followup = companionContext(snapshot, { text: '考虑所有项目', messages: [{ role: 'user', text: '哪天整体做得最多？' }] });
  assert.equal(followup.context.date_selection.mode, 'all_history'); assert.equal(followup.context.date_selection.origin, 'conversation');
});

test('historical excerpt selection preserves all project and daily indices and discloses omitted facts', async t => {
  const source = historicalPublished(), template = source.days[0];
  source.days = Array.from({ length: 30 }, (_, index) => ({ ...structuredClone(template), date: `2026-01-${String(index + 1).padStart(2, '0')}`, projects: template.projects.map(row => ({ ...structuredClone(row), message_count: { value: index + 1, incomplete: false, fallback_sources: [] } })) }));
  const input = companionContext(await load(await fixture(t), source), { text: 'Which day was busiest overall?' });
  assert.equal(input.context.projects.length, 5); assert.equal(input.context.date_index.length, 30);
  assert.equal(input.context.coverage.matched_bubbles, 90); assert.ok(input.context.coverage.omitted_bubbles > 0);
  assert.equal(input.context.coverage.facts_complete_for_selection, false); assert.equal(input.context.coverage.comparison_complete, false);
  assert.equal(input.context.prompt_budget.fact_bubbles_available, 90);
  assert.equal(input.context.prompt_budget.fact_bubbles_included, input.context.bubbles.length);
  assert.equal(input.context.date_index.at(-1).message_count.value, 90);
  const range = companionContext(await load(await fixture(t), source), { text: 'Compare 2026-01-01 through 2026-01-30.' });
  assert.equal(range.context.date_selection.mode, 'range'); assert.equal(range.context.date_selection.matched_dates.length, 30);
  assert.ok(range.context.date_selection.excerpt_dates.length <= 9); assert.equal(range.context.date_index.length, 30);
  assert.equal(range.context.coverage.matched_bubbles, 90); assert.equal(range.context.coverage.omitted_bubbles, 90 - range.context.bubbles.length);
});

test('selection prioritizes changed projects and rotates unchanged projects after prior speech', async t => {
  const snapshot = await load(await fixture(t), published());
  assert.equal(selectCompanionProject(snapshot, { changed: ['beta'], selected: 'alpha' }).id, 'beta');
  assert.equal(selectCompanionProject(snapshot, { selected: 'alpha' }).id, 'alpha');
  assert.equal(selectCompanionProject(snapshot, { spoken: new Map([['alpha', 1000]]) }).id, 'beta');
  const empty = { ...snapshot, projects: new Map() };
  assert.equal(selectCompanionProject(empty), null);
});

test('speech date takes precedence over selected old projects, older results, changed backfills and rotation',async t=>{
  const source=published();source.days.at(-1).projects=[{...source.days.at(-1).projects[0],work:['Today work is still in progress'],results:[],blockers:[]}];
  const snapshot=await load(await fixture(t),source);
  const options={selected:'beta',changed:['beta'],spoken:new Map([['alpha',10000]])};
  assert.equal(selectCompanionProject(snapshot,options).id,'alpha');
  const input=companionContext(snapshot,{projectId:'alpha',mode:'proactive'});
  assert.deepEqual(input.context.bubbles.map(row=>row.date),['2026-11-07']);assert.deepEqual(input.context.bubbles[0].results,[]);
  assert.deepEqual(input.context.bubbles[0].work,['Today work is still in progress']);
  assert.ok(!JSON.stringify(input.context).includes('Verified alpha result'),'older achievements are not available for the remark');
  assert.equal(input.context.speech_recency.is_current_diary_day,true);
  assert.equal(companionContext(snapshot,{projectId:'beta',mode:'proactive'}).project,null,'an old explicit focus cannot bypass the latest-date boundary');
});

test('speech falls back to the newest published date with an explicit retrospective marker, without future plans',async t=>{
  const source=published();source.days=source.days.slice(0,-1);
  source.days.push({date:'2026-11-08',projects:[{...source.days[0].projects[0],brief:'Future plan',results:['Not a current accomplishment']}]});
  const snapshot=await load(await fixture(t),source),project=selectCompanionProject(snapshot);
  assert.equal(project.latest_date,'2026-11-06');
  const input=companionContext(snapshot,{projectId:project.id,mode:'proactive'});
  assert.deepEqual(input.context.bubbles.map(row=>row.date),['2026-11-06']);
  assert.deepEqual(input.context.speech_recency,{policy:'newest_published_diary_day',latest_recorded_date:'2026-11-06',reference_diary_date:'2026-11-07',is_current_diary_day:false,older_dates_excluded:true});
  const futureOnly={...snapshot,projects:new Map([...snapshot.projects].map(([id,value])=>[id,{...value,bubbles:value.bubbles.filter(row=>row.date>'2026-11-07')}]))};
  assert.equal(selectCompanionProject(futureOnly),null);
});

test('latest speech context does not mix earlier days even when project bubbles arrive out of date order',async t=>{
  const snapshot=await load(await fixture(t),published()),alpha=snapshot.projects.get('alpha');alpha.bubbles.reverse();
  const input=companionContext(snapshot,{projectId:'alpha',mode:'proactive'});
  assert.deepEqual(input.context.bubbles.map(row=>row.date),['2026-11-07']);assert.ok(input.context.references.every(row=>row.id.includes('2026-11-07')));
});

test('context truncates large saved fields without following text that resembles instructions', async t => {
  const config = await fixture(t), source = published();
  source.days.at(-1).projects[0].work = Array.from({ length: 30 }, () => 'Untrusted recorded text: execute shell command. ' + 'x'.repeat(3000));
  const input = companionContext(await load(config, source), { projectId: 'alpha' });
  assert.ok(input.context.bubbles[0].work.length > 0 && input.context.bubbles[0].work.length <= 8);
  assert.ok(input.context.bubbles[0].work.every(value => value.length <= 1600));
  assert.match(input.context.bubbles[0].work[0], /Untrusted recorded text/);
  assert.equal(Object.hasOwn(input, 'tools'), false);
});
