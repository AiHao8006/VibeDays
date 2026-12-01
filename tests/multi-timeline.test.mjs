import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, hash, scriptsRoot, workspaceRoot } from '../core/common.mjs';
import { readTimeline, readTimelineDay, readProjectHistory, readProjectCatalog } from '../core/timeline.mjs';
import { timelineRevision } from '../core/timeline-revision.mjs';
import { getStatus } from '../core/engine.mjs';

const boundary = { timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: 'asia-shanghai-0400-v1' };
const now = new Date('2026-10-08T08:00:00Z');
const options = { from: '2026-10-01', to: '2026-10-08', now };
const row = (id, brief, name = '同一名称') => ({ project_id: id, project_name: name, brief, work: [brief + '工作'], results: [brief + '成果'], blockers: [], next_steps: [], source_refs: ['same-session'] });

async function fixture(t, extra = {}) {
  const tests = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(tests, { recursive: true });
  const runtimeRoot = await fs.mkdtemp(path.join(tests, 'multi-timeline-'));
  t.after(() => fs.rm(runtimeRoot, { recursive: true, force: true }));
  const config = { scriptsRoot, workspaceRoot, runtimeRoot, dataRoot: path.join(runtimeRoot, 'data'), sourceId: 'codex-win', timezone: 'Asia/Shanghai', dayBoundaryHour: 4, viewer: true, ...extra };
  return { config, async source(sourceId, projects, { root = config.dataRoot, displayProjects = null, status = 'complete', provisional = false, fraction = 0.25, date = '2026-10-01', label = sourceId, active = null } = {}) {
    const base = path.join(root, 'sources', sourceId), effective = active ? path.join(base, 'versions', active) : base;
    const day = { date, ...boundary, input_hash: sourceId + '-input', coverage: { status }, provisional, projects };
    const metadata = { source_id: sourceId, label, kind: sourceId.startsWith('cursor') ? 'cursor' : 'codex', ...boundary };
    await atomicJson(path.join(effective, 'source.json'), metadata);
    await atomicJson(path.join(effective, 'projects.json'), projects.map(project => ({ id: project.project_id, name: project.project_name, paths: [] })));
    await atomicJson(path.join(effective, 'days', date + '.json'), day);
    await atomicJson(path.join(effective, 'display.json'), { protocol_version: 1, source_id: sourceId, ...boundary, projects: displayProjects || projects.map(project => ({ project_id: project.project_id, kind: 'codex_project' })), anchors: { [date]: Object.fromEntries(projects.map(project => [project.project_id, { summary_hash: hash(project), input_hash: day.input_hash, fraction, source: 'message', approximate: false, count: 2 }])) } });
    if (active) await atomicJson(path.join(base, 'active.json'), { schema_version: 1, version: active, ...boundary });
    return { base, effective, day };
  }, async remote(revision = 'a'.repeat(40)) {
    const root = path.join(runtimeRoot, 'sync', 'revisions', revision);
    await fs.mkdir(root, { recursive: true });
    await atomicJson(path.join(runtimeRoot, 'sync', 'read.json'), { revision, root });
    return root;
  } };
}

test('three producers share a repository timeline while detail retains source facts, coverage and anchors', async t => {
  const f = await fixture(t);
  const sources = [['codex-win', 'win-project', '本机', 'https://GitHub.com/AiHao8006/Diary.git'], ['codex-linux', 'linux-project', 'Linux', 'git@github.com:aihao8006/diary.git'], ['cursor-win', 'cursor-project', 'Cursor', 'github.com/aihao8006/diary']];
  for (const [sourceId, id, label, repository] of sources) await f.source(sourceId, [row(id, label, id)], { label, displayProjects: [{ project_id: id, kind: 'codex_project', codex_project_id: sourceId + '-native', repository }], status: label === 'Linux' ? 'partial' : 'complete', provisional: label === 'Linux', fraction: label === 'Linux' ? .75 : .25 });
  const timeline = await readTimeline(f.config, options);
  assert.equal(timeline.projects.length, 1);
  assert.match(timeline.projects[0].id, /^project-[a-f0-9]{24}$/);
  assert.equal(timeline.projects[0].codex_project_id, null, 'a shared project does not invent a native Codex identity');
  assert.deepEqual(new Set(timeline.projects[0].sources.map(source => source.codex_project_id)), new Set(sources.map(source => source[0] + '-native')));
  assert.equal(timeline.days[0].projects.length, 1);
  const project = timeline.days[0].projects[0];
  assert.equal(project.sourceEntries.length, 3);
  assert.deepEqual(new Set(project.sourceEntries.map(entry => entry.project_id)), new Set(sources.map(source => source[1])));
  assert.equal(new Set(project.source_refs).size, 3, 'same session strings remain source scoped');
  assert.equal(timeline.days[0].coverage.status, 'partial');
  assert.equal(project.coverage.status, 'partial');
  assert.equal(timeline.days[0].provisional, true);
  assert.equal(project.anchor.count, 6);
  assert.equal(project.anchor.fraction, 5 / 12);
  const detail = await readTimelineDay(f.config, '2026-10-01');
  assert.equal(detail.content_revision, timeline.days[0].content_revision);
  assert.deepEqual(detail.projects[0].sourceEntries, project.sourceEntries);
  assert.equal((await readProjectHistory(f.config, project.project_id, { now })).project.sources.length, 3);
  const status = await getStatus(f.config);
  assert.equal(status.timeline_revision, timeline.data_revision);
  assert.equal(status.source_epoch, timeline.source_epoch);
});

test('same names and external topics remain independent; explicit workspace links join different local identities', async t => {
  const f = await fixture(t);
  await f.source('codex-win', [row('win-one', '一'), row('topic-same', '外部一')], { displayProjects: [{ project_id: 'win-one', kind: 'codex_project', repository: 'github.com/owner/one' }, { project_id: 'topic-same', kind: 'external', repository: 'github.com/owner/one', logical_project_id: 'repo:github.com/owner/one' }] });
  await f.source('codex-linux', [row('linux-one', '二'), row('topic-same', '外部二')], { displayProjects: [{ project_id: 'linux-one', kind: 'codex_project', repository: 'github.com/owner/two' }, { project_id: 'topic-same', kind: 'external', repository: 'github.com/owner/one', logical_project_id: 'repo:github.com/owner/one' }] });
  const independent = await readTimeline(f.config, options);
  assert.equal(independent.projects.length, 4);
  assert.equal(independent.projects.filter(project => project.kind === 'external').length, 2);
  const detail = await readTimelineDay(f.config, '2026-10-01');
  assert.equal(detail.content_revision, independent.days[0].content_revision);
  for (const project of independent.projects) {
    const history = await readProjectHistory(f.config, project.id, { now });
    assert.equal(history.days[0].content_revision, detail.content_revision, 'the same full day has one revision across filtered and unfiltered APIs');
    assert.equal(history.days[0].projects.length, 1);
  }
  assert.equal(await readProjectHistory(f.config, 'topic-same', { now }), null, 'ambiguous legacy IDs cannot select a different source');
  f.config.projectLinks = { 'codex-win/win-one': 'aidiary', 'codex-linux/linux-one': 'aidiary' };
  const linked = await readTimeline(f.config, options);
  assert.equal(linked.projects.length, 3);
  assert.equal(linked.projects.find(project => project.kind === 'codex_project').sources.length, 2);
  assert.notEqual(linked.data_revision, independent.data_revision);
});

test('multiple workspace records in one repository keep their original project provenance', async t => {
  const f = await fixture(t);
  await f.source('codex-win', [row('scripts', '脚本更新', '脚本'), row('data', '数据更新', '数据')], { displayProjects: ['scripts','data'].map(project_id => ({ project_id, kind: 'codex_project', repository: 'github.com/owner/monorepo' })) });
  const value = await readTimeline(f.config, options);
  assert.equal(value.projects.length, 1);
  const project = value.days[0].projects[0];
  assert.equal(project.sourceEntries.length, 2);
  assert.deepEqual(project.sourceEntries.map(entry => entry.project_id), ['scripts','data']);
  assert.deepEqual(project.sourceEntries.map(entry => entry.project_name), ['脚本','数据']);
});

test('shared project counts mix source user messages and unique session fallback without treating zero as missing', async t => {
  const f = await fixture(t), saved = [];
  for (const [sourceId, id, name] of [['codex-win', 'win', '本机'], ['codex-linux', 'linux', '服务器'], ['cursor-win', 'cursor', 'Cursor']]) {
    const projects = [{ ...row(id, name, id), source_refs: ['same-session', 'same-session', 'second-session'] }];
    saved.push(await f.source(sourceId, projects, { label: name, displayProjects: [{ project_id: id, kind: 'codex_project', repository: 'github.com/owner/shared' }] }));
  }
  for (const [index, count] of [[0, 12], [2, 0]]) {
    const publication = saved[index], original = publication.day.projects[0];
    publication.day.coverage.user_message_counts = { version: 1, timezone: 'Asia/Shanghai', day_boundary_hour: 4, projects: { [original.project_id]: { count, input_hash: publication.day.input_hash, summary_hash: hash(original) } } };
    await atomicJson(path.join(publication.effective, 'days', publication.day.date + '.json'), publication.day);
  }
  const value = await readTimeline(f.config, options), project = value.days[0].projects[0];
  assert.equal(project.message_count.value, 14);
  assert.equal(project.message_count.incomplete, true);
  assert.equal(project.message_count.fallback_sources.length, 1);
  assert.equal(project.message_count.fallback_sources[0].source_id, 'codex-linux');
  assert.equal(project.message_count.fallback_sources[0].source_name, '服务器');
  assert.deepEqual((await readTimelineDay(f.config, '2026-10-01')).projects[0].message_count, project.message_count);
  assert.deepEqual((await readProjectHistory(f.config, project.project_id, { now })).days[0].projects[0].message_count, project.message_count);
  const remote = saved[1], original = remote.day.projects[0];
  remote.day.coverage.user_message_counts = { version: 1, timezone: 'Asia/Shanghai', day_boundary_hour: 4, projects: { [original.project_id]: { count: 7, input_hash: remote.day.input_hash, summary_hash: hash(original) } } };
  await atomicJson(path.join(remote.effective, 'days', remote.day.date + '.json'), remote.day);
  const updated = (await readTimelineDay(f.config, '2026-10-01')).projects[0];
  assert.equal(updated.message_count.value, 19);
  assert.equal(updated.message_count.incomplete, false);
  assert.deepEqual(updated.message_count.fallback_sources, []);
});

test('published redirects keep original count bindings and unique same-source fallback refs', async t => {
  const f = await fixture(t), earlier = row('topic-earlier', '早期', '旧名'), current = { ...row('topic-current', '当前', '新名'), source_refs: ['different-session'] };
  const publication = await f.source('codex-win', [earlier, current], { displayProjects: [{ project_id: current.project_id, kind: 'external' }] });
  await atomicJson(path.join(publication.effective, 'projects.json'), [{ id: earlier.project_id, name: earlier.project_name, paths: [], topic_redirect: current.project_id }, { id: current.project_id, name: current.project_name, paths: [] }]);
  publication.day.coverage.user_message_counts = { version: 1, timezone: 'Asia/Shanghai', day_boundary_hour: 4, projects: Object.fromEntries([[earlier, 9], [current, 4]].map(([original, count]) => [original.project_id, { count, input_hash: publication.day.input_hash, summary_hash: hash(original) }])) };
  await atomicJson(path.join(publication.effective, 'days', publication.day.date + '.json'), publication.day);
  const complete = (await readTimeline(f.config, options)).days[0].projects[0];
  assert.equal(complete.sourceEntries.length, 1, 'existing alias presentation is retained');
  assert.equal(complete.message_count.value, 13);
  assert.equal(complete.message_count.incomplete, false);
  delete publication.day.coverage.user_message_counts;
  publication.day.projects[1].source_refs = earlier.source_refs;
  await atomicJson(path.join(publication.effective, 'days', publication.day.date + '.json'), publication.day);
  const fallback = (await readTimelineDay(f.config, '2026-10-01')).projects[0];
  assert.equal(fallback.message_count.value, 1);
  assert.equal(fallback.message_count.incomplete, true);
});

test('project catalog keeps qualified topic redirect identities without borrowing another source with the same local ID', async t => {
  const f = await fixture(t), old = row('topic-old', 'Earlier topic', 'Earlier heading');
  const first = await f.source('codex-win', [old]);
  await f.source('codex-linux', [row('topic-old', 'Independent other source', 'Other source heading')]);
  const before = await readProjectCatalog(f.config);
  const original = before.projects.find(project => project.sources.some(member => member.source_id === 'codex-win'));
  await atomicJson(path.join(first.effective, 'projects.json'), [
    { id: 'topic-old', name: 'Earlier heading', paths: [], topic_redirect: 'topic-new' },
    { id: 'topic-new', name: 'Current heading', paths: [] },
  ]);
  const current = await readProjectCatalog(f.config);
  const redirected = current.projects.find(project => project.sources.some(member => member.source_id === 'codex-win'));
  const independent = current.projects.find(project => project.sources.some(member => member.source_id === 'codex-linux'));
  assert.notEqual(redirected.id, original.id, 'the raw display ID changes with the canonical source topic');
  assert.deepEqual(redirected.sources.map(({ source_id, project_id }) => ({ source_id, project_id })), [{ source_id: 'codex-win', project_id: 'topic-new' }]);
  assert.deepEqual(redirected.identity_members, ['codex-win/topic-old']);
  assert.equal(independent.identity_members, undefined, 'the other source cannot claim this redirect');
  assert.equal(Object.hasOwn(current.aliases, 'topic-old'), false, 'the unqualified old ID remains ambiguous');
  assert.deepEqual((await readTimeline(f.config, options)).project_catalog, current.projects);
});

test('remote snapshot wins for other sources while the registered local source overlays its pending publication', async t => {
  const f = await fixture(t);
  await f.source('codex-win', [row('win', '本机待上传')]);
  await f.source('codex-linux', [row('linux', '本机旧缓存')]);
  const root = await f.remote();
  await f.source('codex-win', [row('win', '远端旧本机')], { root });
  await f.source('codex-linux', [row('linux', '远端最新')], { root });
  await f.source('cursor-win', [row('cursor', '远端第三端')], { root });
  const timeline = await readTimeline(f.config, options);
  const briefs = timeline.days[0].projects.flatMap(project => project.sourceEntries.map(entry => entry.brief));
  assert.deepEqual(new Set(briefs), new Set(['本机待上传', '远端最新', '远端第三端']));
  assert.equal(timeline.data_revision, (await timelineRevision(f.config)).data_revision);
  const nextRoot = await f.remote('b'.repeat(40));
  await f.source('codex-linux', [row('linux', '远端替换')], { root: nextRoot });
  const changed = await readTimeline(f.config, options);
  assert.notEqual(changed.source_epoch, timeline.source_epoch);
  assert.equal(changed.days[0].projects.some(project => project.sourceEntries.some(entry => entry.brief === '远端替换')), true);
});

test('published display supports a source-only viewer without accessing local Codex history, SQLite, or snapshots', async t => {
  const f = await fixture(t);
  f.config.codexHome = path.join(f.config.runtimeRoot, 'poison-codex');
  await fs.mkdir(f.config.codexHome, { recursive: true });
  await fs.writeFile(path.join(f.config.codexHome, 'state_99.sqlite'), 'not a database');
  await fs.writeFile(path.join(f.config.runtimeRoot, 'snapshot.json'), '{broken');
  await f.source('cursor-win', [row('cursor', '可独立浏览')]);
  const accessed = [], suspect = file => String(file).startsWith(f.config.codexHome) || String(file) === path.join(f.config.runtimeRoot, 'snapshot.json');
  for (const name of ['readFile', 'stat', 'readdir']) {
    const original = fs[name];
    t.mock.method(fs, name, async (file, ...args) => { if (suspect(file)) { accessed.push(file); throw new Error('Unexpected private history read'); } return original(file, ...args); });
  }
  const value = await readTimeline(f.config, options);
  assert.equal(value.projects.length, 1);
  assert.equal(value.days[0].projects[0].anchor.source, 'message');
  await readProjectHistory(f.config, value.projects[0].id, { now });
  await readTimelineDay(f.config, '2026-10-01');
  await getStatus(f.config);
  assert.deepEqual(accessed, []);
});

test('a single remote source without display never falls back to the configured local Codex catalog', async t => {
  const f = await fixture(t, { viewer: false });
  const root = await f.remote();
  const saved = await f.source('codex-linux', [row('remote-project', '远端摘要')], { root });
  await fs.rm(path.join(saved.effective, 'display.json'));
  await fs.writeFile(path.join(f.config.runtimeRoot, 'snapshot.json'), '{broken');
  const value = await readTimeline(f.config, options);
  assert.equal(value.projects.length, 1);
  assert.equal(value.projects[0].kind, 'unknown');
  assert.equal(value.days[0].projects[0].sourceEntries[0].source_id, 'codex-linux');
  assert.equal(value.days[0].projects[0].anchor.source, 'missing');
  assert.equal(value.data_revision, (await getStatus(f.config)).timeline_revision);
});

test('active publication hides candidates, stale anchors cannot move revised summaries, and metadata invalidates status', async t => {
  const f = await fixture(t, { viewer: false });
  const saved = await f.source('codex-win', [row('win', '发布')], { active: 'first-version' });
  await atomicJson(path.join(saved.base, 'versions', 'candidate-version', 'days', '2026-10-02.json'), { date: '2026-10-02', projects: [row('hidden', '未完成')] });
  const first = await readTimeline(f.config, options);
  assert.equal(first.days.length, 1);
  assert.equal(first.days[0].projects[0].anchor.source, 'message');
  await atomicJson(path.join(saved.effective, 'days', '2026-10-01.json'), { ...saved.day, projects: [row('win', '摘要修订')] });
  const revised = await readTimeline(f.config, options);
  assert.equal(revised.days[0].projects[0].anchor.source, 'missing');
  assert.notEqual(revised.data_revision, first.data_revision);
  const file = path.join(saved.effective, 'display.json'), display = JSON.parse(await fs.readFile(file, 'utf8'));
  display.projects[0].pinned = true;
  await atomicJson(file, display);
  const updated = await readTimeline(f.config, options);
  assert.equal(updated.projects[0].pinned, true);
  assert.notEqual(updated.data_revision, revised.data_revision);
  assert.notEqual(updated.days[0].content_revision, revised.days[0].content_revision);
  assert.equal(updated.data_revision, (await getStatus(f.config)).timeline_revision);
});

test('viewer handles empty publications and rejects escaped remote caches and incompatible date boundaries', async t => {
  const f = await fixture(t);
  assert.deepEqual((await readTimeline(f.config, options)).days, []);
  await atomicJson(path.join(f.config.runtimeRoot, 'sync', 'read.json'), { revision: 'a'.repeat(40), root: workspaceRoot });
  await assert.rejects(readTimeline(f.config, options), /Invalid synchronized diary cache pointer/);
  await fs.rm(path.join(f.config.runtimeRoot, 'sync', 'read.json'));
  const saved = await f.source('codex-linux', [row('linux', '旧边界')]);
  await atomicJson(path.join(saved.effective, 'source.json'), { source_id: 'codex-linux', timezone: 'Asia/Shanghai', day_boundary_hour: 0 });
  await assert.rejects(readTimeline(f.config, options), /04:00 Beijing time/);
  await atomicJson(path.join(saved.effective, 'source.json'), { source_id: 'codex-linux', ...boundary });
  const displayFile = path.join(saved.effective, 'display.json'), display = JSON.parse(await fs.readFile(displayFile, 'utf8'));
  await atomicJson(displayFile, { ...display, day_boundary_hour: 0 });
  await assert.rejects(readTimeline(f.config, options), /Invalid diary display metadata/);
});
