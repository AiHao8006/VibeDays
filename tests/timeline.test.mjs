import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot, workspaceRoot, atomicJson, hash, normalizeSourcePath } from '../core/common.mjs';
import { activitySegments, diaryToday, projectAnchor, readTimeline, readProjectHistory, readTimelineDay, readProjectCatalog } from '../core/timeline.mjs';
import { getStatus } from '../core/engine.mjs';

const now = new Date('2026-10-08T08:00:00Z');
async function fixture(t) {
  await fs.mkdir(path.join(scriptsRoot, '.local', 'tests'), { recursive: true });
  const runtimeRoot = await fs.mkdtemp(path.join(scriptsRoot, '.local', 'tests', 'timeline-'));
  t.after(() => fs.rm(runtimeRoot, { recursive: true, force: true }));
  const config = { scriptsRoot, workspaceRoot, runtimeRoot, dataRoot: path.join(runtimeRoot, 'data'), sourceId: 'codex-test', timezone: 'Asia/Shanghai', dayBoundaryHour: 4 };
  const root = path.join(config.dataRoot, 'sources', config.sourceId);
  await atomicJson(path.join(root, 'source.json'), { timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: 'asia-shanghai-0400-v1' });
  return { config, root, async save(date, projects, extra = {}) {
    await atomicJson(path.join(root, 'days', date + '.json'), { date, input_hash: date + '-hash', provisional: date === '2026-10-08', coverage: { status: 'complete' }, projects, ...extra });
  } };
}
const row = (id = 'project-one', name = '项目一') => ({ project_id: id, project_name: name, brief: '完成事实记录', work: ['实现'], results: ['验证'], blockers: [], next_steps: [], source_refs: ['session-one'] });

test('status and timeline revisions detect same-input fact edits, removals, and version replacement', async t => {
  const f = await fixture(t);
  await f.save('2026-10-01', [row()], { input_hash: 'same-source' });
  const first = await readTimeline(f.config, { from: '2026-10-01', to: '2026-10-08', now });
  const status = await getStatus(f.config);
  assert.equal(first.data_revision, status.timeline_revision);
  assert.equal(first.source_epoch, status.source_epoch);
  assert.equal(first.days[0].content_revision, (await readTimelineDay(f.config, '2026-10-01')).content_revision);
  await f.save('2026-10-01', [{ ...row(), brief: '修订后的事实' }], { input_hash: 'same-source' });
  const revised = await readTimeline(f.config, { from: '2026-10-01', to: '2026-10-08', now });
  assert.notEqual(first.data_revision, revised.data_revision);
  assert.notEqual(first.days[0].content_revision, revised.days[0].content_revision);
  assert.equal(first.source_epoch, revised.source_epoch);
  assert.equal(revised.data_revision, (await getStatus(f.config)).timeline_revision);
  assert.equal((await readProjectHistory(f.config, 'project-one', { now })).data_revision, revised.data_revision);
  await fs.rm(path.join(f.root, 'days', '2026-10-01.json'));
  const empty = await readTimeline(f.config, { from: '2026-10-01', to: '2026-10-08', now });
  assert.notEqual(empty.data_revision, revised.data_revision);
  assert.deepEqual(empty.days, []);
  const replacement = path.join(f.root, 'versions', 'new-version');
  await atomicJson(path.join(replacement, 'source.json'), { timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: 'asia-shanghai-0400-v1' });
  await atomicJson(path.join(f.root, 'active.json'), { schema_version: 1, version: 'new-version', day_boundary_hour: 4, day_boundary_version: 'asia-shanghai-0400-v1', timezone: 'Asia/Shanghai' });
  assert.notEqual(empty.source_epoch, (await readTimeline(f.config, { now })).source_epoch);
});

test('API metadata uses actual native identities, outside refs and explicit early directory evidence', async t => {
  const f = await fixture(t);
  f.config.codexHome = path.join(f.config.runtimeRoot, 'codex');
  const projectRoot = path.join(f.config.runtimeRoot, 'actual');
  const id = 'project-' + hash(normalizeSourcePath(projectRoot)).slice(0, 12);
  await atomicJson(path.join(f.config.codexHome, '.codex-global-state.json'), {
    'local-projects': { actual: { name: '真实项目', rootPaths: [projectRoot] } },
    'app-server-project-id-by-legacy-project-id-by-host': { ['local:' + f.config.codexHome]: { actual: 'native-id' } },
    'thread-project-assignments': { real: { projectKind: 'local', projectId: 'actual' } },
    'projectless-thread-ids': ['outside'], 'pinned-project-ids': ['actual'],
  });
  await f.save('2026-10-01', [{ ...row(id), source_refs: ['early'] }, { ...row('topic-outside-safe'), source_refs: ['outside'] }]);
  await f.save('2026-10-02', [{ ...row(id), source_refs: ['real'] }]);
  const value = await readTimeline(f.config, { from: '2026-10-01', to: '2026-10-08', now });
  assert.equal(value.projects[0].codex_project_id, 'native-id');
  assert.equal(value.projects[0].pinned, true);
  assert.equal(value.days[0].projects[0].kind, 'codex_project');
  assert.equal(value.days[0].projects[0].membership_status, 'unknown');
  assert.equal(value.days[0].projects[0].evidence[0].source, 'directory_fallback');
  assert.equal(value.projects[1].kind, 'external');
  assert.equal(value.days[0].projects[1].membership_status, 'projectless');
  const history = await readProjectHistory(f.config, id, { now });
  assert.equal(history.project.codex_project_id, 'native-id');
  const detail = await readTimelineDay(f.config, '2026-10-01');
  assert.equal(detail.projects[0].kind, 'codex_project');
  assert.equal(detail.projects[1].kind, 'external');
});

test('04:00 boundary keeps only projects active on the current diary day open', () => {
  assert.equal(diaryToday({ timezone: 'Asia/Shanghai' }, '2026-10-07T19:59:59Z'), '2026-10-07');
  assert.equal(diaryToday({ timezone: 'Asia/Shanghai' }, '2026-10-07T20:00:00Z'), '2026-10-08');
  const active = new Map([['project-one', ['2026-10-01', '2026-10-03', '2026-10-06']]]);
  const segments = activitySegments(active, '2026-10-08');
  assert.equal(segments.length, 2);
  assert.equal(segments[0].start, '2026-10-01');
  assert.equal(segments[0].end, '2026-10-03');
  assert.equal(segments[0].end_kind, 'pause');
  assert.equal(segments[1].start_kind, 'resume');
  assert.equal(segments[1].open, false);
  assert.equal(segments[1].end, '2026-10-06');
  assert.equal(segments[1].end_kind, 'stop');
  assert.deepEqual(segments[0].next, { segment_id: segments[1].id, project_id: 'project-one', date: '2026-10-06' });
  assert.deepEqual(segments[1].previous, { segment_id: segments[0].id, project_id: 'project-one', date: '2026-10-03' });
  assert.equal(activitySegments(active, '2026-10-09')[1].end_kind, 'stop');
});

test('inactive latest-day tails stop on their last active day across day and year boundaries', () => {
  const active = new Map([
    ['today-project', ['2026-01-01']],
    ['yesterday-project', ['2025-12-31']],
    ['two-days-ago-project', ['2025-12-30']],
  ]);
  const segments = new Map(activitySegments(active, '2026-01-01').map(segment => [segment.project_id, segment]));
  assert.equal(segments.get('today-project').open, true);
  assert.equal(segments.get('today-project').end_kind, 'open');
  for (const [id, date] of [['yesterday-project', '2025-12-31'], ['two-days-ago-project', '2025-12-30']]) {
    assert.equal(segments.get(id).open, false);
    assert.equal(segments.get(id).end, date);
    assert.equal(segments.get(id).end_kind, 'stop');
  }
  const beforeBoundary = diaryToday({ timezone: 'Asia/Shanghai' }, '2025-12-31T19:59:59Z');
  const afterBoundary = diaryToday({ timezone: 'Asia/Shanghai' }, '2025-12-31T20:00:00Z');
  const project = new Map([['project', ['2025-12-31']]]);
  assert.equal(activitySegments(project, beforeBoundary)[0].end_kind, 'open');
  assert.equal(activitySegments(project, afterBoundary)[0].end_kind, 'stop');
  assert.equal(activitySegments(project, afterBoundary)[0].end, '2025-12-31');
});

test('month responses retain full-history pause links and clip edges without inventing termination', async t => {
  const f = await fixture(t);
  for (const date of ['2026-10-01', '2026-10-03', '2026-10-06', '2026-10-08']) await f.save(date, [row()]);
  const value = await readTimeline(f.config, { from: '2026-10-02', to: '2026-10-07', now });
  assert.equal(value.days.length, 2);
  assert.equal(value.projects.length, 1);
  assert.equal(value.segments[0].clipped_start, true);
  assert.equal(value.segments[0].start, '2026-10-01');
  assert.equal(value.segments[0].display_start, '2026-10-02');
  assert.equal(value.segments[1].clipped_end, true);
  assert.equal(value.segments[1].end_kind, 'open');
  assert.equal(value.days[0].projects[0].segment_id, value.segments[0].id);
  const narrow = await readTimeline(f.config, { from: '2026-10-01', to: '2026-10-03', now });
  assert.equal(narrow.segments.length, 1);
  assert.equal(narrow.segments[0].next.date, '2026-10-06');
  assert.equal(narrow.range.from, '2026-10-01');
});

test('timeline and project history do not invent activity today, and new activity updates termination', async t => {
  const f = await fixture(t);
  await f.save('2026-10-06', [row('project-two-days-ago')]);
  await f.save('2026-10-07', [row('project-yesterday')]);
  await f.save('2026-10-08', [row('project-today')]);
  const range = { from: '2026-10-06', to: '2026-10-08', now };
  const timeline = await readTimeline(f.config, range);
  for (const [id, end] of [['project-two-days-ago', '2026-10-06'], ['project-yesterday', '2026-10-07']]) {
    const segment = timeline.segments.find(segment => segment.project_id === id);
    assert.equal(segment.end, end);
    assert.equal(segment.display_end, end);
    assert.equal(segment.end_kind, 'stop');
    const history = await readProjectHistory(f.config, id, { now });
    assert.equal(history.range.to, end);
    assert.equal(history.segments.at(-1).end_kind, 'stop');
  }
  assert.equal(timeline.segments.find(segment => segment.project_id === 'project-today').end_kind, 'open');
  await f.save('2026-10-08', [row('project-today'), row('project-two-days-ago'), row('project-yesterday')]);
  const updated = await readTimeline(f.config, range);
  assert.equal(updated.segments.length, 3);
  assert.equal(updated.segments.every(segment => segment.end === '2026-10-08' && segment.end_kind === 'open'), true);
  // One empty day remains one historical run when activity arrives again.
  assert.equal(updated.segments.find(segment => segment.project_id === 'project-two-days-ago').start, '2026-10-06');
});

test('new activity turns a formerly stopped endpoint into a linked pause and invalidates cached days', async t => {
  const f = await fixture(t);
  await f.save('2026-10-01', [row()]);
  assert.equal((await readTimeline(f.config, { from: '2026-10-01', to: '2026-10-08', now })).segments[0].end_kind, 'stop');
  await f.save('2026-10-06', [row()]);
  const resumed = await readTimeline(f.config, { from: '2026-10-01', to: '2026-10-08', now });
  assert.equal(resumed.segments[0].end_kind, 'pause');
  assert.equal(resumed.segments[1].previous.date, '2026-10-01');
  await f.save('2026-10-06', [row('project-two', '项目二')]);
  const changed = await readTimeline(f.config, { from: '2026-10-01', to: '2026-10-08', now });
  assert.deepEqual(changed.projects.map(project => project.id), ['project-two', 'project-one']);
  assert.equal(changed.segments.find(segment => segment.project_id === 'project-one').end_kind, 'stop');
});

test('anchors use authentic user send means relative to 04:00 without clipping raw times', () => {
  const config = { timezone: 'Asia/Shanghai' };
  const published = { date: '2026-10-01', input_hash: 'verified' };
  const message = (timestamp, projectId = 'project-one', sessionId = 'session-one') => ({ id: timestamp, role: 'user', text: 'Sent content', timestamp, projectId, sessionId });
  const compute = saved => projectAnchor(config, published, row(), saved, 4, () => 'human');
  const saved = { inputHash: 'verified', messages: [message('2026-10-01T04:00:00Z'), message('2026-10-01T12:00:00Z'), message('2026-10-01T20:00:00Z'), message('2026-10-01T12:00:00Z', 'project-two'), message('2026-10-01T12:00:00Z', 'project-one', 'other')] };
  const anchor = compute(saved);
  assert.equal(anchor.source, 'message');
  assert.equal(anchor.count, 2);
  assert.equal(anchor.fraction, 0.5);
  assert.equal(compute({ inputHash: 'verified', messages: [message('2026-09-30T20:00:00Z')] }).fraction, 0);
  assert.equal(compute({ inputHash: 'verified', messages: [message('2026-10-01T19:59:00Z')] }).fraction, 1439 / 1440);
  assert.deepEqual(compute({ ...saved, inputHash: 'stale' }), { fraction: 0.5, source: 'missing', approximate: false, count: 0 });
  const approximate = projectAnchor(config, published, row('topic-discussion'), { inputHash: 'verified', messages: [message('2026-10-01T04:00:00Z', null)] }, 4, () => 'human');
  assert.equal(approximate.source, 'session');
  assert.equal(approximate.approximate, true);
});

test('only matching 04:00 local snapshots supply anchors; midnight snapshots remain centered', async t => {
  const f = await fixture(t);
  await f.save('2026-10-01', [row()]);
  const snapshot = { days: [{ date: '2026-10-01', messages: [{ id: 'real-send', role: 'user', text: 'Sent content', timestamp: '2026-10-01T04:00:00Z', projectId: 'project-one', sessionId: 'session-one' }] }] };
  await atomicJson(path.join(f.config.runtimeRoot, 'source-cache', 'one.json'), { header: { id: 'session-one', threadSource: 'user' } });
  snapshot.days[0].inputHash = hash({ version: 4, messages: snapshot.days[0].messages, coverage: snapshot.days[0].coverage });
  await f.save('2026-10-01', [row()], { input_hash: snapshot.days[0].inputHash });
  await atomicJson(path.join(f.config.runtimeRoot, 'snapshot.json'), snapshot);
  const options = { from: '2026-10-01', to: '2026-10-08', now };
  assert.equal((await readTimeline(f.config, options)).days[0].projects[0].anchor.source, 'missing');
  await atomicJson(path.join(f.config.runtimeRoot, 'snapshot.json'), { ...snapshot, day_boundary_hour: 4, day_boundary_version: 'asia-shanghai-0400-v1' });
  assert.equal((await readTimeline(f.config, options)).days[0].projects[0].anchor.source, 'message');
  snapshot.days[0].messages[0].timestamp = '2026-10-01T12:00:00Z';
  await atomicJson(path.join(f.config.runtimeRoot, 'snapshot.json'), { ...snapshot, day_boundary_hour: 4, day_boundary_version: 'asia-shanghai-0400-v1' });
  assert.equal((await readTimeline(f.config, options)).days[0].projects[0].anchor.source, 'missing');
});

test('first load requests exactly the recent 31 days while a project history returns every active day', async t => {
  const f = await fixture(t);
  await f.save('2025-12-31', [row()]);
  await f.save('2026-01-01', [row()]);
  await f.save('2026-10-01', [row()]);
  await f.save('2026-10-07', [row('project-two', '项目二')]);
  const month = await readTimeline(f.config, { now });
  assert.equal(month.from, '2026-09-08');
  assert.equal(month.to, '2026-10-08');
  assert.equal(month.days.length, 2);
  const history = await readProjectHistory(f.config, 'project-one', { now });
  assert.deepEqual(history.days.map(day => day.date), ['2025-12-31', '2026-01-01', '2026-10-01']);
  assert.equal(history.segments.length, 2);
  assert.equal(history.days.every(day => day.projects.length === 1), true);
  assert.equal(await readProjectHistory(f.config, '../outside', { now }), null);
  assert.equal(await readProjectHistory(f.config, 'project-absent', { now }), null);
});

test('window validation rejects malformed dates, reversed ranges, and payloads wider than 31 days', async t => {
  const f = await fixture(t);
  for (const options of [{ from: '2026-02-30', to: '2026-03-02' }, { from: '2026-10-08', to: '2026-10-01' }, { from: '2026-09-01', to: '2026-10-08' }, { from: '', to: '2026-10-08' }]) {
    await assert.rejects(readTimeline(f.config, { ...options, now }), { code: 'INVALID_TIMELINE_RANGE' });
  }
});

test('project catalog includes inactive projects, current registry names and source identities without requiring a visible date range', async t => {
  const f = await fixture(t);
  await f.save('2025-01-01', [row('topic-earlier', 'Old heading')]);
  await f.save('2026-10-07', [row('project-recent', 'Recent project')]);
  await atomicJson(path.join(f.root, 'projects.json'), [
    { id: 'topic-earlier', name: 'Old heading', paths: [], topic_redirect: 'topic-current' },
    { id: 'topic-current', name: 'Current heading', paths: [] },
    { id: 'project-recent', name: 'Recent project', paths: [] },
  ]);
  const visible = await readTimeline(f.config, { now }), catalog = await readProjectCatalog(f.config);
  assert.deepEqual(visible.projects.map(project => project.id), ['project-recent']);
  assert.equal(catalog.projects.length, 2, 'a linked inactive project remains resolvable outside the loaded month');
  const project = catalog.projects.find(project => project.id === 'topic-current');
  assert.equal(project.name, 'Current heading');
  assert.deepEqual(project.sources, [{ source_id: f.config.sourceId, project_id: 'topic-current' }]);
  assert.deepEqual(project.identity_members, [f.config.sourceId + '/topic-earlier'], 'legacy catalog retains a validated redirected source identity');
  assert.deepEqual(visible.project_catalog, catalog.projects, 'extension identities are complete without changing the visible project subset');
  assert.equal(catalog.aliases['topic-earlier'], project.id);
  assert.deepEqual(visible.aliases, catalog.aliases, 'aliases do not depend on the currently visible month');
  const history = await readProjectHistory(f.config, 'topic-earlier', { now });
  assert.deepEqual(history.aliases, catalog.aliases);
  assert.deepEqual(history.project_catalog, catalog.projects, 'a project page still supplies the complete current identity catalog');
  await atomicJson(path.join(f.root, 'projects.json'), [
    { id: 'topic-earlier', name: 'Old heading', paths: [], topic_redirect: 'topic-current' },
    { id: 'topic-current', name: 'Renamed again', paths: [] },
    { id: 'project-recent', name: 'Recent project', paths: [] },
  ]);
  const renamed = await readTimeline(f.config, { now });
  assert.equal(renamed.project_catalog.find(current => current.id === project.id).name, 'Renamed again');
  assert.deepEqual(renamed.projects.map(current => current.id), ['project-recent'], 'the refreshed inactive heading does not add a visible timeline row');
});

test('project catalog is empty for a source with no published diary days', async t => {
  const f = await fixture(t);
  assert.deepEqual(await readProjectCatalog(f.config), { projects: [], aliases: {}, reference_projects: [] });
});

test('published topic redirects join history and day rows without duplicating activity', async t => {
  const f = await fixture(t);
  await atomicJson(path.join(f.root, 'projects.json'), [{ id: 'topic-earlier', name: '旧名', paths: [], topic_redirect: 'topic-current' }, { id: 'topic-current', name: '规范项目', paths: [] }]);
  await f.save('2026-10-01', [row('topic-earlier', '旧名'), row('topic-current', '规范项目')]);
  const value = await readTimeline(f.config, { from: '2026-10-01', to: '2026-10-08', now });
  assert.equal(value.projects.length, 1);
  assert.equal(value.days[0].projects.length, 1);
  assert.equal(value.days[0].projects[0].project_name, '规范项目');
  assert.equal((await readProjectHistory(f.config, 'topic-earlier', { now })).project.id, 'topic-current');
  const detail = await readTimelineDay(f.config, '2026-10-01');
  assert.equal(detail.projects.length, 1);
  assert.equal(detail.projects[0].project_id, value.days[0].projects[0].project_id);
  assert.deepEqual(detail.projects[0].work, value.days[0].projects[0].work);
});

test('legacy timeline, day detail and history display valid user counts including zero and reject stale row bindings', async t => {
  const f = await fixture(t), date = '2026-10-01', inputHash = hash('original-input');
  const first = row(), empty = row('project-zero', '仅助手输出');
  const coverage = { status: 'complete', user_message_counts: { version: 1, timezone: 'Asia/Shanghai', day_boundary_hour: 4, projects: Object.fromEntries([[first, 15], [empty, 0]].map(([project, count]) => [project.project_id, { count, input_hash: inputHash, summary_hash: hash(project) }])) } };
  await f.save(date, [first, empty], { input_hash: inputHash, coverage });
  const value = await readTimeline(f.config, { from: date, to: '2026-10-08', now });
  for (const [id, count] of [['project-one', 15], ['project-zero', 0]]) {
    const project = value.days[0].projects.find(project => project.project_id === id);
    assert.equal(project.message_count.value, count);
    assert.equal(project.message_count.incomplete, false);
    assert.deepEqual(project.message_count.fallback_sources, []);
    assert.deepEqual((await readTimelineDay(f.config, date)).projects.find(project => project.project_id === id).message_count, project.message_count);
    assert.deepEqual((await readProjectHistory(f.config, id, { now })).days[0].projects[0].message_count, project.message_count);
  }
  await f.save(date, [{ ...first, brief: '修订后的事实' }, empty], { input_hash: inputHash, coverage });
  const stale = (await readTimelineDay(f.config, date)).projects.find(project => project.project_id === first.project_id);
  assert.equal(stale.message_count.value, 1, 'an invalid fact binding falls back to the existing session count');
  assert.equal(stale.message_count.incomplete, true);
  assert.equal(stale.message_count.fallback_sources.length, 1);
});

test('legacy aliases preserve count provenance before canonical remapping and deduplicate unavailable sessions', async t => {
  const f = await fixture(t), date = '2026-10-01', inputHash = hash('alias-input');
  const original = row('topic-earlier', '旧名'), current = { ...row('topic-current', '规范项目'), source_refs: ['current-session'] };
  await atomicJson(path.join(f.root, 'projects.json'), [{ id: 'topic-earlier', name: '旧名', paths: [], topic_redirect: 'topic-current' }, { id: 'topic-current', name: '规范项目', paths: [] }]);
  const coverage = { status: 'complete', user_message_counts: { version: 1, timezone: 'Asia/Shanghai', day_boundary_hour: 4, projects: { [original.project_id]: { count: 5, input_hash: inputHash, summary_hash: hash(original) }, [current.project_id]: { count: 3, input_hash: inputHash, summary_hash: hash(current) } } } };
  await f.save(date, [original, current], { input_hash: inputHash, coverage });
  const complete = (await readTimelineDay(f.config, date)).projects[0];
  assert.equal(complete.project_id, 'topic-current');
  assert.equal(complete.message_count.value, 8);
  assert.equal(complete.message_count.incomplete, false);
  await f.save(date, [original, { ...current, source_refs: original.source_refs }]);
  const fallback = (await readTimelineDay(f.config, date)).projects[0];
  assert.equal(fallback.message_count.value, 1);
  assert.equal(fallback.message_count.incomplete, true);
});

test('a migrated active pointer replaces the complete visible dataset and activity index together', async t => {
  const f = await fixture(t);
  await f.save('2026-10-01', [row('project-old', '旧午夜数据')]);
  assert.equal((await readTimeline(f.config, { from: '2026-10-01', to: '2026-10-08', now })).projects[0].id, 'project-old');
  const version = path.join(f.root, 'versions', 'day-0400-v1');
  await atomicJson(path.join(version, 'days', '2026-10-02.json'), { date: '2026-10-02', day_boundary_hour: 4, projects: [row('project-current', '凌晨四点数据')] });
  await atomicJson(path.join(f.root, 'active.json'), { schema_version: 1, version: 'day-0400-v1', timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: 'asia-shanghai-0400-v1' });
  const value = await readTimeline(f.config, { from: '2026-10-01', to: '2026-10-08', now });
  assert.equal(value.projects.length, 1);
  assert.equal(value.projects[0].id, 'project-current');
  assert.equal(value.days.length, 1);
  assert.equal(value.days[0].date, '2026-10-02');
  assert.equal(await readProjectHistory(f.config, 'project-old', { now }), null);
});

test('an unpublished 04:00 candidate cannot relabel midnight history or supply its anchors', async t => {
  const f = await fixture(t);
  await atomicJson(path.join(f.root, 'source.json'), { schema_version: 1, timezone: 'Asia/Shanghai' });
  await f.save('2026-10-02', [row()], { brief: '旧版完整数据' });
  await atomicJson(path.join(f.root, 'versions', 'day-0400-v1', 'days', '2026-10-01.json'), { date: '2026-10-01', day_boundary_hour: 4, projects: [row('project-private', '候选日期')] });
  await atomicJson(path.join(f.config.runtimeRoot, 'snapshot.json'), { day_boundary_hour: 4, day_boundary_version: 'asia-shanghai-0400-v1', days: [{ date: '2026-10-02', inputHash: '2026-10-02-hash', messages: [{ timestamp: '2026-10-02T04:00:00Z', projectId: 'project-one', sessionId: 'session-one' }] }] });
  const value = await readTimeline(f.config, { now: new Date('2026-10-01T19:00:00Z') });
  assert.equal(value.today, '2026-10-02');
  assert.equal(value.day_boundary_hour, 0);
  assert.equal(value.migration_pending, true);
  assert.equal(value.requested_day_boundary_hour, 4);
  assert.equal(value.days[0].projects[0].anchor.source, 'missing');
  assert.equal(value.projects.some(project => project.id === 'project-private'), false);
  assert.equal((await readTimelineDay(f.config, '2026-10-02')).day_boundary_hour, 0);
});

test('date detail retains one version if the active pointer switches while it is loading', async t => {
  const f = await fixture(t);
  await atomicJson(path.join(f.root, 'source.json'), { timezone: 'Asia/Shanghai' });
  await f.save('2026-10-01', [{ ...row(), brief: '原完整版本' }]);
  const version = path.join(f.root, 'versions', 'day-0400-v1');
  await atomicJson(path.join(version, 'source.json'), { timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: 'asia-shanghai-0400-v1' });
  await atomicJson(path.join(version, 'days', '2026-10-01.json'), { date: '2026-10-01', day_boundary_hour: 4, projects: [{ ...row(), brief: '新完整版本' }] });
  const detail = await readTimelineDay(f.config, '2026-10-01', async (config, date) => {
    await atomicJson(path.join(f.root, 'active.json'), { schema_version: 1, version: 'day-0400-v1', day_boundary_hour: 4, day_boundary_version: 'asia-shanghai-0400-v1' });
    return JSON.parse(await fs.readFile(path.join(config.effectiveRoot, 'days', date + '.json'), 'utf8'));
  });
  assert.equal(detail.projects[0].brief, '原完整版本');
  assert.equal(detail.day_boundary_hour, 0);
  const next = await readTimelineDay(f.config, '2026-10-01');
  assert.equal(next.projects[0].brief, '新完整版本');
  assert.equal(next.day_boundary_hour, 4);
});
