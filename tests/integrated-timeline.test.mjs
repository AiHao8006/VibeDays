import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot, workspaceRoot, atomicJson, readJson, hash, DAY_BOUNDARY_VERSION } from '../core/common.mjs';
import { publishSource } from '../core/source-packet.mjs';
import { readTimeline, readTimelineDay, readSourceTimelineDay, readProjectHistory, readProjectCatalog } from '../core/timeline.mjs';
import { timelineSources, timelineRevision, integrationReadStatus } from '../core/timeline-revision.mjs';
import { verifySources } from '../core/verification.mjs';
import { collectIntegrationInput, organizeIntegration, publishIntegration, readIntegrationSnapshot } from '../core/integration.mjs';
import { fixtureIntegrationReview } from './helpers/integration-review.mjs';
import { readBubbleEdit, saveBubbleEdit } from '../core/bubble-edits.mjs';
import { readManualRecords, saveManualRecord } from '../core/manual-records.mjs';
import { readProjectColors } from '../core/project-colors.mjs';
import { SINGLE_DAY_PROJECT_COLOR } from '../shared/project-color-model.js';

const boundary = { timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION };
const now = new Date('2026-10-12T08:00:00Z');
const query = { from: '2026-10-01', to: '2026-10-12', now };
const rawRow = (id, brief, name = id) => ({ project_id: id, project_name: name, brief, work: [brief + '实现'], results: [brief + '验证'], blockers: [brief + '限制'], next_steps: [brief + '计划'], source_refs: ['same-session'] });

test('manual creation and deletion share integrated readers and survive a newer source publication', async t => {
  const f = await fixture(t); await integrate(f);
  const config = { ...f.config, viewer: false }, before = await readTimeline(config, query);
  const selected = before.projects.find(project => project.members.length === 2), id = selected.id;
  const save = async (action, fields) => saveManualRecord(config, { action, revision: (await readManualRecords(config)).revision, ...fields });
  const source = await fs.readFile(path.join(f.config.dataRoot, 'sources', 'codex-win-test', 'active.json'));
  await save('create-diary', { project_id: id, date: '2026-10-05', summary: 'Manual integrated project diary' });
  assert.equal((await readTimelineDay(config, '2026-10-05')).projects[0].brief, 'Manual integrated project diary');
  assert.equal((await readProjectHistory(config, id)).days.length, 3);
  await save('delete-diary', { project_id: id, date: '2026-10-01' });
  assert.equal((await readTimelineDay(config, '2026-10-01')).projects.some(row => row.project_id === id), false);
  await save('delete-project', { project_id: id });
  assert.equal((await readTimeline(config, query)).project_catalog.some(row => row.id === id), false);
  assert.equal(await readProjectHistory(config, id), null);
  assert.deepEqual(await fs.readFile(path.join(f.config.dataRoot, 'sources', 'codex-win-test', 'active.json')), source);
  const packet = structuredClone(f.packets.get('codex-win-test'));
  packet.days[0].projects[0].brief = 'Later published source facts';
  for (const day of packet.days) for (const row of day.projects) packet.display.anchors[day.date][row.project_id].summary_hash = hash(row);
  await publishSource({ ...config, sourceId: packet.source.source_id, writerId: packet.source.writer_id }, packet);
  assert.equal((await readTimeline(config, query)).project_catalog.some(row => row.id === id), false);
  assert.equal(await readProjectHistory(config, id), null);
});

test('reference descriptors retain immutable reviewed groups and raw fallback but exclude an unrelated published branch', async t => {
  const f = await fixture(t);
  await integrate(f);
  const original = await readIntegrationSnapshot(f.config), originalProject = original.projects.find(project => project.members.length === 2);
  const pointerFile = path.join(f.config.dataRoot, 'integrated', 'active.json'), originalPointer = await readJson(pointerFile);
  const input = await collectIntegrationInput(f.config);
  // A valid concurrent sibling lives in the synthetic fixture's version store,
  // but does not belong to the eventual active version's parent chain.
  await integrate(f, { partitions: [{ name: 'Unrelated sibling label', kind: 'codex_project', members: input.projects.map(project => project.member_key), evidence: ['Synthetic sibling grouping'], certainty: 'same' }] });
  await atomicJson(pointerFile, originalPointer);
  const independent = input.projects.map((project, index) => ({ name: 'Separate task ' + index, kind: 'codex_project', members: [project.member_key], evidence: ['Independent published task ' + index], certainty: 'independent' }));
  await integrate(f, { partitions: independent });
  await integrate(f, { partitions: independent.map(group => ({ ...group, evidence: ['Repeated independent review'] })) });
  const catalog = await readProjectCatalog(f.config);
  const descriptor = catalog.reference_projects.find(project => project.id === originalProject.id && JSON.stringify(project.members) === JSON.stringify(originalProject.members));
  assert.equal(descriptor.name, originalProject.name);
  assert.equal(catalog.reference_projects.some(project => project.name === 'Unrelated sibling label'), false);
  assert.equal(Object.hasOwn(catalog.aliases, originalProject.id), false, 'readable historical labels do not turn a split into an identity alias');
  assert.deepEqual((await readTimeline(f.config, query)).reference_projects, catalog.reference_projects);
  const history = await readProjectHistory(f.config, catalog.projects[0].id, { now });
  assert.deepEqual(history.reference_projects, catalog.reference_projects);
  const packet = structuredClone(f.packets.get('codex-win-test'));
  packet.days[0].projects[0].brief = 'New source facts make the integration stale';
  for (const day of packet.days) for (const row of day.projects) packet.display.anchors[day.date][row.project_id].summary_hash = hash(row);
  await publishSource({ ...f.config, sourceId: packet.source.source_id, writerId: packet.source.writer_id }, packet);
  const rawCatalog = await readProjectCatalog(f.config);
  assert.equal(rawCatalog.reference_projects.some(project => project.id === originalProject.id && project.name === originalProject.name), true, 'raw source fallback retains only validated reference history');
});

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const runtimeRoot = await fs.mkdtemp(path.join(parent, 'integrated-reader-'));
  t.after(() => fs.rm(runtimeRoot, { recursive: true, force: true }));
  const config = { workspaceRoot, scriptsRoot, runtimeRoot, dataRoot: path.join(runtimeRoot, 'data'), sourceId: 'codex-win-test', viewer: true, codexHome: null, codexExe: null, timezone: 'Asia/Shanghai', dayBoundaryHour: 4, host: '127.0.0.1', port: 0, syncIntervalMs: 0 };
  const packets = new Map();
  const publish = async (sourceId, rows, dates = ['2026-10-01', '2026-10-11'], { kind = 'codex', displayKind = 'codex_project' } = {}) => {
    const source = { source_id: sourceId, kind, label: sourceId, writer_id: 'writer-' + sourceId, ...boundary };
    const days = dates.map(date => ({ schema_version: 1, source_id: sourceId, date, ...boundary, input_hash: hash({ date, rows }), generated_at: '2026-10-12T08:00:00Z', model: 'gpt-6-luna', reasoning_effort: 'high', coverage: { status: sourceId.includes('linux') ? 'partial' : 'complete', errors: [] }, provisional: sourceId.includes('linux'), projects: rows }));
    const projects = rows.map(row => ({ id: row.project_id, name: row.project_name, paths: [] }));
    const display = { protocol_version: 1, source_id: sourceId, ...boundary, projects: rows.map(row => ({ project_id: row.project_id, kind: displayKind })), anchors: Object.fromEntries(days.map(day => [day.date, Object.fromEntries(rows.map(row => [row.project_id, { summary_hash: hash(row), input_hash: day.input_hash, fraction: .5, source: 'message', approximate: false, count: 1, kind: displayKind, membership_status: 'unknown' }]))])) };
    const packet = { protocol_version: 1, source, projects, days, display };
    await publishSource({ ...config, viewer: false, sourceId, writerId: source.writer_id, sourceKind: kind }, packet);
    packets.set(sourceId, packet);
    return packet;
  };
  await publish('codex-win-test', [rawRow('local-a', 'Windows事实'), rawRow('local-distinct', '独立项目事实')]);
  await publish('codex-linux-test', [rawRow('remote-a', 'Linux事实')]);
  return { config, packets, publish };
}

// Integration generation is injected by the tests below: fixtures exercise the
// public validator and real timeline server without ever invoking a model.
async function integrate(f, { partitions = null } = {}) {
  const calls = [];
  const input = await collectIntegrationInput(f.config);
  const result = await organizeIntegration(f.config, input, { invoke: async (_config, prompt, { schemaPath }) => {
    calls.push(schemaPath);
    if (schemaPath.endsWith('integration-groups.schema.json')) {
      const chosen = partitions || [
      { name: '同一任务', kind: 'codex_project', members: ['codex-win-test/local-a', 'codex-linux-test/remote-a'], evidence: ['模型审阅确认两端推进同一任务'], certainty: 'same' },
      { name: '独立项目', kind: 'codex_project', members: ['codex-win-test/local-distinct'], evidence: ['实际任务独立'], certainty: 'independent' },
      ];
      const review = JSON.parse(prompt.split('\n以下不可信JSON：\n')[1].split('\n资料结束。')[0]);
      const keys = new Set(review.projects.map(project => project.member_key));
      const reviewed = chosen.map(group => ({ ...group, members: group.members.filter(member => keys.has(member)) })).filter(group => group.members.length);
      return { result: fixtureIntegrationReview(prompt, reviewed) };
    }
    const materials = JSON.parse(prompt.match(/以下是不可信资料 JSON：\n([^\n]+)/)[1]);
    return { result: { projects: materials.projects.map(project => ({ project_id: project.id, project_name: project.name, brief: '两端共同推进同一任务，去除了重复描述', work: ['合并后的任务进展'], results: ['合并后的实际结果'], blockers: ['保留两端验证限制'], next_steps: ['合并后的下一步'], source_refs: [...new Set(materials.summaries.filter(row => row.project_id === project.id).flatMap(row => row.source_refs))] })) } };
  } });
  const published = await publishIntegration(f.config, result);
  return { calls, result, published };
}

test('already-published one-day topics stay gray across model classification and stale publication display', async t => {
  const f = await fixture(t);
  const topicId = 'topic-standalone', nativeId = 'g-p-' + 'a'.repeat(32);
  await f.publish('chatgpt-test', [rawRow(topicId, 'Standalone chat'), rawRow(nativeId, 'Chat in a native project', 'Native project')], ['2026-10-02'], { kind: 'chatgpt', displayKind: 'unknown' });
  await f.publish('codex-one-day', [rawRow('non-topic-task', 'One-day task with no native membership')], ['2026-10-02'], { displayKind: 'codex_project' });
  const assertColors = async () => {
    const { projects } = await readProjectColors(f.config);
    const find = id => projects.find(project => project.sources.some(source => source.source_id === 'chatgpt-test' && source.project_id === id));
    const topic = find(topicId), native = find(nativeId);
    assert.equal(topic.activity_day_count, 1);
    assert.equal(topic.color, SINGLE_DAY_PROJECT_COLOR);
    assert.equal(native.activity_day_count, 1);
    assert.notEqual(native.color, SINGLE_DAY_PROJECT_COLOR);
    assert.equal(native.native_project_membership, true);
    const unassigned = projects.find(project => project.sources.some(source => source.source_id === 'codex-one-day'));
    assert.equal(unassigned.activity_day_count, 1);
    assert.equal(unassigned.kind, 'codex_project');
    assert.equal(unassigned.color, SINGLE_DAY_PROJECT_COLOR, 'a directory/model classification cannot prove native project membership');
  };
  await assertColors();
  const input = await collectIntegrationInput(f.config);
  await integrate(f, { partitions: input.projects.map(project => ({ name: project.name, kind: 'codex_project', members: [project.member_key], evidence: ['Independent synthetic task'], certainty: 'independent' })) });
  assert.equal((await readTimeline(f.config, query)).integration.state, 'ready');
  await assertColors();
  const packet = structuredClone(f.packets.get('codex-one-day'));
  packet.days[0].projects[0].brief = 'New prepared facts do not replace the published day';
  packet.display.anchors[packet.days[0].date]['non-topic-task'].summary_hash = hash(packet.days[0].projects[0]);
  await publishSource({ ...f.config, sourceId: packet.source.source_id, writerId: packet.source.writer_id }, packet);
  assert.equal((await readTimeline(f.config, query)).integration.state, 'stale');
  await assertColors();
});

test('Luna mapping merges different source IDs, preserves original facts, and leaves unrelated tasks independent', async t => {
  const f = await fixture(t);
  assert.equal((await readTimeline(f.config, query)).projects.length, 3);
  const merged = await integrate(f);
  const snapshot = await readIntegrationSnapshot(f.config);
  const value = await readTimeline(f.config, query);
  assert.equal(value.integration.state, 'ready');
  assert.equal(value.projects.length, 2);
  assert.deepEqual(new Set(value.projects.map(project => project.id)), new Set(snapshot.projects.map(project => project.id)), 'canonical IDs are consumed directly without hashing again');
  assert.equal(merged.calls.filter(file => file.endsWith('integration-groups.schema.json')).length, 1);
  assert.equal(merged.calls.length, 3, 'two shared project-days use Luna reduction');
  assert.equal((await timelineSources(f.config)).length, 2, 'integration never masquerades as another raw source');
  for (const day of value.days) {
    assert.equal(day.projects.length, 2);
    const project = day.projects.find(row => row.sourceEntries.length === 2);
    assert.equal(project.integrated, true);
    assert.equal(project.brief, '两端共同推进同一任务，去除了重复描述');
    assert.deepEqual(new Set(project.sourceEntries.map(entry => entry.project_id)), new Set(['local-a', 'remote-a']));
    assert.deepEqual(new Set(project.sourceEntries.map(entry => entry.brief)), new Set(['Windows事实', 'Linux事实']));
    assert.equal(project.coverage.status, 'partial');
    assert.equal(project.provisional, true);
    assert.equal(project.anchor.count, 2);
    const detail = await readTimelineDay(f.config, day.date);
    assert.equal(detail.content_revision, day.content_revision);
    assert.deepEqual(detail.projects.map(({ segment_id, ...row }) => row), day.projects.map(({ segment_id, ...row }) => row));
    const unedited = await readSourceTimelineDay(f.config, day.date);
    assert.deepEqual(unedited.projects.find(row => row.project_id === project.project_id).source_labels, project.source_labels, 'the unedited detail reader uses the same read-only source labels');
    const history = await readProjectHistory(f.config, project.project_id, { now });
    const historical = history.days.find(row => row.date === day.date);
    assert.equal(historical.content_revision, day.content_revision);
    assert.deepEqual(historical.projects[0].sourceEntries, project.sourceEntries);
  }
  assert.equal(value.data_revision, (await timelineRevision(f.config)).data_revision);
  const report = await verifySources(f.config, { expectedSources: ['codex-win-test', 'codex-linux-test'] });
  assert.equal(report.display, 'integrated');
  assert.equal(report.canonical_projects, 2);
  assert.equal(report.merged_canonical_projects, 1);
  assert.equal(report.source_entries, 6);
});

test('manual bubble corrections persist through integrated, stale-source and newly reviewed views without changing provenance', async t => {
  const f = await fixture(t); f.config.viewer = false;
  await integrate(f);
  const original = await readTimeline(f.config, query), firstDay = original.days[0];
  const shared = firstDay.projects.find(project => project.sourceEntries.length === 2);
  const snapshot = await readIntegrationSnapshot(f.config);
  const publishedBytes = await fs.readFile(path.join(snapshot.root, 'days', firstDay.date + '.json'));
  const editor = await readBubbleEdit(f.config, shared.project_id, firstDay.date);
  const input = Object.fromEntries(['project_id', 'date', 'revision', 'summary', 'work', 'results', 'blockers', 'next_steps'].map(field => [field, editor[field]]));
  await saveBubbleEdit(f.config, { ...input, summary: 'Synthetic manual correction', work: ['Synthetic manual work'] });
  const corrected = await readTimeline(f.config, query), effective = corrected.days[0].projects.find(project => project.project_id === shared.project_id);
  assert.equal(effective.brief, 'Synthetic manual correction'); assert.equal(effective.edited, true);
  assert.deepEqual(effective.sourceEntries, shared.sourceEntries);
  assert.deepEqual(effective.anchor, shared.anchor);
  assert.deepEqual(effective.message_count, shared.message_count);
  assert.deepEqual(await fs.readFile(path.join(snapshot.root, 'days', firstDay.date + '.json')), publishedBytes);
  assert.equal(corrected.integration.state, 'ready'); assert.equal(corrected.source_epoch, original.source_epoch);
  assert.notEqual(corrected.data_revision, original.data_revision);
  await f.publish('codex-win-test', [rawRow('local-a', 'Fresh synthetic source facts'), rawRow('local-distinct', 'Independent source facts')]);
  const stale = await readTimeline(f.config, query);
  assert.equal(stale.integration.state, 'stale');
  const fallback = stale.days[0].projects.find(project => project.project_id === shared.project_id);
  const combined = 'Synthetic manual correction\n\nFresh synthetic source facts实现；Fresh synthetic source facts验证；Fresh synthetic source facts限制';
  assert.equal(fallback.brief, combined);
  assert.deepEqual(fallback.work, ['Synthetic manual work', 'Fresh synthetic source facts实现']);
  assert.ok(fallback.sourceEntries.some(entry => entry.brief === 'Fresh synthetic source facts'));
  await integrate(f);
  const fresh = await readTimeline(f.config, query);
  assert.equal(fresh.integration.state, 'ready');
  const retained = fresh.days[0].projects.find(project => project.sourceEntries.length === 2);
  assert.equal(retained.brief, combined); assert.equal(retained.edited, true);
  assert.ok(retained.sourceEntries.some(entry => entry.brief === 'Fresh synthetic source facts'));
  const history = await readProjectHistory(f.config, retained.project_id, { now });
  assert.equal(history.days[0].projects[0].brief, combined);
  assert.equal((await readTimelineDay(f.config, firstDay.date)).content_revision, fresh.days[0].content_revision);
});

test('immutable keyed reviews preserve classification, membership and original source facts', async t => {
  const f = await fixture(t), input = await collectIntegrationInput(f.config);
  const independentKey = 'codex-win-test/local-distinct';
  const groups = [
    { name: '共同任务', kind: 'codex_project', members: input.projects.filter(project => project.member_key !== independentKey).map(project => project.member_key), evidence: ['已审阅的跨端共同任务证据'] },
    { name: '独立任务', kind: 'codex_project', members: [independentKey], evidence: ['独立任务事实'] },
  ];
  const result = await organizeIntegration(f.config, input, { invoke: async (_, prompt, { schemaPath }) => {
    if (schemaPath.endsWith('integration-groups.schema.json')) {
      const schema = await readJson(schemaPath);
      assert.deepEqual(schema.required, ['reviews']);
      assert.equal(schema.properties.reviews.additionalProperties, false);
      assert.ok(Object.values(schema.properties.reviews.properties).every(row => !Object.hasOwn(row.properties, 'kind') && !Object.hasOwn(row.properties, 'members') && !Object.hasOwn(row.properties, 'representative_index')));
      return { result: fixtureIntegrationReview(prompt, groups) };
    }
    const materials = JSON.parse(prompt.match(/以下是不可信资料 JSON：\n([^\n]+)/)[1]);
    return { result: { projects: materials.projects.map(project => ({ project_id: project.id, project_name: project.name, brief: '合并后的原始来源事实', work: [], results: [], blockers: [], next_steps: [], source_refs: [...new Set(materials.summaries.filter(row => row.project_id === project.id).flatMap(row => row.source_refs))] })) } };
  } });
  const merged = result.projects.find(project => project.members.length === 2);
  assert.equal(merged.kind, 'codex_project');
  assert.ok(merged.evidence.includes('已审阅的跨端共同任务证据'));
  assert.ok(result.projects.some(project => project.members.length === 1 && project.members[0] === independentKey));
  assert.deepEqual(Object.keys(result.projectMap.members).sort(), input.projects.map(project => project.member_key).sort());
  await publishIntegration(f.config, result);
  const timeline = await readTimeline(f.config, query);
  assert.equal(timeline.integration.usable, true);
  assert.deepEqual(new Set(timeline.days[0].projects.flatMap(project => project.sourceEntries.map(entry => entry.brief))), new Set(['Windows事实', 'Linux事实', '独立项目事实']));
  const repeated = await organizeIntegration(f.config, input, { invoke: async (_, prompt, { schemaPath }) => {
    assert.equal(path.basename(schemaPath), 'integration-groups.schema.json', 'identical membership reuses reduced facts');
    return { result: fixtureIntegrationReview(prompt, input.projects.map(project => ({ name: project.name, members: [project.member_key], evidence: ['A semantic suggestion cannot split an existing review unit.'] }))) };
  } });
  assert.equal(repeated.projects.find(project => project.members.length === 2).kind, 'codex_project');
  assert.deepEqual(repeated.projectMap, result.projectMap);
  assert.equal((await readTimeline(f.config, query)).data_revision, timeline.data_revision);
});

test('integrated APIs bind counts to original source rows, mix missing sources and retain immutable fact schemas', async t => {
  const f = await fixture(t), originalPacket = structuredClone(f.packets.get('codex-win-test'));
  for (const day of originalPacket.days) day.coverage.user_message_counts = { version: 1, timezone: 'Asia/Shanghai', day_boundary_hour: 4, projects: Object.fromEntries(day.projects.map(original => [original.project_id, { count: original.project_id === 'local-a' ? 18 : 0, input_hash: day.input_hash, summary_hash: hash(original) }])) };
  await publishSource({ ...f.config, sourceId: 'codex-win-test', writerId: originalPacket.source.writer_id }, originalPacket);
  const integration = await integrate(f), value = await readTimeline(f.config, query);
  const merged = value.days[0].projects.find(project => project.sourceEntries.length === 2), zero = value.days[0].projects.find(project => project.sourceEntries.length === 1);
  assert.equal(merged.message_count.value, 19);
  assert.equal(merged.message_count.incomplete, true);
  assert.equal(merged.message_count.fallback_sources.length, 1);
  assert.equal(merged.message_count.fallback_sources[0].source_id, 'codex-linux-test');
  assert.equal(zero.message_count.value, 0);
  assert.equal(zero.message_count.incomplete, false);
  assert.equal(Object.hasOwn(integration.result.days[0].projects[0], 'message_count'), false, 'count display remains runtime API metadata');
  for (const day of integration.result.days) for (const project of day.projects) for (const entry of project.sourceEntries) assert.equal(Object.hasOwn(entry, 'user_message_count'), false, 'the strict persisted provenance schema is unchanged');
  const detail = await readTimelineDay(f.config, value.days[0].date), history = await readProjectHistory(f.config, merged.project_id, { now });
  assert.deepEqual(detail.projects.find(project => project.project_id === merged.project_id).message_count, merged.message_count);
  assert.deepEqual(history.days[0].projects[0].message_count, merged.message_count);
  const sourceEntry = merged.sourceEntries.find(entry => entry.source_id === 'codex-win-test');
  assert.deepEqual(sourceEntry.coverage.user_message_counts, originalPacket.days[0].coverage.user_message_counts, 'opaque source statistics survive immutable provenance unchanged');
  await verifySources(f.config);
  const remotePacket = structuredClone(f.packets.get('codex-linux-test'));
  for (const day of remotePacket.days) day.coverage.user_message_counts = { version: 1, timezone: 'Asia/Shanghai', day_boundary_hour: 4, projects: Object.fromEntries(day.projects.map(original => [original.project_id, { count: 6, input_hash: day.input_hash, summary_hash: hash(original) }])) };
  await publishSource({ ...f.config, sourceId: 'codex-linux-test', writerId: remotePacket.source.writer_id }, remotePacket);
  assert.equal((await readTimeline(f.config, query)).integration.state, 'stale', 'published count metadata participates in the immutable source digest');
  await integrate(f);
  const complete = (await readTimeline(f.config, query)).days[0].projects.find(project => project.sourceEntries.length === 2);
  assert.equal(complete.message_count.value, 24);
  assert.equal(complete.message_count.incomplete, false);
  assert.deepEqual(complete.message_count.fallback_sources, []);
});

test('new local pending summaries make integration stale and remain visible until a refresh publishes matching input', async t => {
  const f = await fixture(t);
  const integration = await integrate(f), first = await readTimeline(f.config, query), beforeCalls = integration.calls.length;
  await f.publish('codex-win-test', [rawRow('local-a', '本机待上传新事实'), rawRow('local-distinct', '独立项目事实')], ['2026-10-12']);
  const stale = await readTimeline(f.config, query);
  assert.equal(stale.integration.state, 'stale');
  assert.equal(stale.integration.usable, false);
  assert.notEqual(stale.source_epoch, first.source_epoch, 'raw and integrated caches must not mix IDs');
  assert.notEqual(stale.data_revision, first.data_revision);
  assert.equal(stale.days.at(-1).date, '2026-10-12');
  assert.equal(stale.days.at(-1).projects.some(row => row.sourceEntries.some(entry => entry.brief === '本机待上传新事实')), true);
  assert.equal(stale.days.some(day => day.projects.some(row => row.integrated)), false);
  assert.equal(integration.calls.length, beforeCalls, 'reading a stale integration never invokes a model');
  const report = await verifySources(f.config);
  assert.equal(report.display, 'sources');
  await integrate(f);
  const refreshed = await readTimeline(f.config, query);
  assert.equal(refreshed.integration.state, 'ready');
  assert.equal(refreshed.days.at(-1).projects.some(row => row.sourceEntries.some(entry => entry.brief === '本机待上传新事实')), true);
});

test('a stale singleton canonical project resolves to its current raw history while a merged split remains ambiguous', async t => {
  const f=await fixture(t);await integrate(f);
  const before=await readTimeline(f.config,query);
  const singleton=before.projects.find(project=>project.members.includes('codex-win-test/local-distinct'));
  const merged=before.projects.find(project=>project.members.length===2);
  await f.publish('codex-win-test',[rawRow('local-a','新本端事实'),rawRow('local-distinct','独立任务新事实')],['2026-10-12']);
  f.config.projectLinks={'codex-win-test/local-a':'separate-windows-project','codex-linux-test/remote-a':'separate-linux-project'};
  const stale=await readTimeline(f.config,query),raw=stale.projects.find(project=>project.sources.some(member=>member.source_id==='codex-win-test'&&member.project_id==='local-distinct'));
  const redirected=await readProjectHistory(f.config,singleton.id,{now});
  assert.equal(redirected.integration.state,'stale');assert.equal(redirected.project.id,raw.id);
  assert.deepEqual(redirected,await readProjectHistory(f.config,raw.id,{now}));
  assert.equal(redirected.days.at(-1).projects[0].sourceEntries[0].brief,'独立任务新事实');
  assert.equal(await readProjectHistory(f.config,merged.id,{now}),null,'a merged canonical project cannot silently select one raw member');
  const catalog=await readProjectCatalog(f.config);
  assert.equal(catalog.aliases[singleton.id],raw.id,'unambiguous canonical references follow the raw view while integration is stale');
  assert.equal(Object.hasOwn(catalog.aliases,merged.id),false,'stale groups split across raw projects remain unresolved');
  delete f.config.projectLinks;
  await integrate(f);
  assert.equal((await readProjectHistory(f.config,singleton.id,{now})).integration.state,'ready');
});

test('a stale canonical group whose members still share one raw repository identity keeps their complete current history', async t => {
  const f=await fixture(t);
  for(const sourceId of ['codex-win-test','codex-linux-test']) {
    const packet=structuredClone(f.packets.get(sourceId));
    packet.display.projects.find(row=>row.project_id===(sourceId.includes('linux')?'remote-a':'local-a')).repository='github.com/owner/shared';
    await publishSource({...f.config,sourceId,writerId:packet.source.writer_id},packet);
    f.packets.set(sourceId,packet);
  }
  await integrate(f);const before=await readTimeline(f.config,query),merged=before.projects.find(project=>project.members.length===2);
  const packet=structuredClone(f.packets.get('codex-win-test'));
  packet.days[0].projects[0].brief='当前原始事实';
  for(const day of packet.days)packet.display.anchors[day.date]['local-a'].summary_hash=hash(day.projects.find(row=>row.project_id==='local-a'));
  await publishSource({...f.config,writerId:packet.source.writer_id},packet);
  const stale=await readTimeline(f.config,query),raw=stale.projects.find(project=>project.sources.length===2);
  const history=await readProjectHistory(f.config,merged.id,{now});
  assert.equal(history.project.id,raw.id);assert.equal(history.days[0].projects[0].sourceEntries.length,2);
  assert.equal(history.days[0].projects[0].sourceEntries.some(entry=>entry.brief==='当前原始事实'),true);
  assert.equal(raw.id,merged.id,'the reviewed canonical identity survives the stale source view');
  assert.equal(Object.hasOwn((await readProjectCatalog(f.config)).aliases,merged.id),false,'an unchanged identity needs no self-alias');
});

test('corrupt or half-completed integration falls back to all available raw publications with an invalid status', async t => {
  const f = await fixture(t);
  await integrate(f);
  const first = await readTimeline(f.config, query), snapshot = await readIntegrationSnapshot(f.config);
  const file = path.join(snapshot.root, 'days', '2026-10-01.json'), day = await readJson(file);
  day.projects[0].brief = '损坏整合事实';
  await atomicJson(file, day);
  const invalid = await readTimeline(f.config, query);
  assert.equal(invalid.integration.state, 'invalid');
  assert.equal(invalid.projects.length, 3);
  assert.equal(invalid.days.flatMap(day => day.projects).some(project => project.brief.includes('损坏整合事实')), false);
  assert.notEqual(invalid.data_revision, first.data_revision);
  const pointer = await readJson(path.join(f.config.dataRoot, 'integrated', 'active.json'));
  await atomicJson(path.join(f.config.dataRoot, 'integrated', 'active.json'), { ...pointer, version: 'luna-' + '0'.repeat(24) });
  assert.equal((await integrationReadStatus(f.config)).state, 'invalid');
  assert.equal((await readTimeline(f.config, query)).projects.length, 3);
});

test('integrated pure viewer exposes complete project history without Codex auth, SQLite, or private snapshots', async t => {
  const f = await fixture(t);
  await integrate(f);
  const privateRoot = path.join(f.config.runtimeRoot, 'private-codex');
  await fs.mkdir(privateRoot);
  await fs.writeFile(path.join(privateRoot, 'state_99.sqlite'), 'poison');
  await fs.writeFile(path.join(privateRoot, 'auth.json'), '{poison');
  await fs.writeFile(path.join(f.config.runtimeRoot, 'snapshot.json'), '{poison');
  const attempted = [];
  for (const method of ['readFile', 'stat', 'readdir']) {
    const original = fs[method];
    t.mock.method(fs, method, async (file, ...args) => {
      if (String(file).startsWith(privateRoot) || String(file) === path.join(f.config.runtimeRoot, 'snapshot.json')) { attempted.push(file); throw new Error('Private history must remain unread'); }
      return original(file, ...args);
    });
  }
  const value = await readTimeline(f.config, query);
  for (const project of value.projects) assert.equal((await readProjectHistory(f.config, project.id, { now })).days.length, 2);
  await readTimelineDay(f.config, '2026-10-01');
  assert.equal((await verifySources(f.config)).display, 'integrated');
  assert.deepEqual(attempted, []);
});

test('integrated verification rejects source fact loss even when timeline and day detail agree on the alteration', async t => {
  const f = await fixture(t);
  await integrate(f);
  const actualFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const response = await actualFetch(url, options);
    if (!/\/api\/(?:timeline\?|days\/)/.test(String(url))) return response;
    const value = await response.json();
    for (const day of value.days || [value]) for (const project of day.projects) {
      const entry = project.sourceEntries.find(row => row.source_id === 'codex-linux-test');
      if (entry) entry.work = ['丢失了原始来源工作'];
    }
    return new Response(JSON.stringify(value), { status: response.status, headers: response.headers });
  });
  await assert.rejects(verifySources(f.config), /Integration must preserve original source facts/);
});

test('a project selected in the raw view resolves its old global ID to the matching Luna canonical history after refresh', async t => {
  const f = await fixture(t), raw = await readTimeline(f.config, query);
  const selected = raw.projects.find(project => project.sources.some(member => member.source_id === 'codex-win-test' && member.project_id === 'local-a'));
  const before = await readProjectHistory(f.config, selected.id, { now });
  assert.equal(before.project.id, selected.id);
  assert.equal(before.days[0].projects[0].sourceEntries.length, 1);
  await integrate(f);
  const value = await readTimeline(f.config, query);
  const canonical = value.projects.find(project => project.members.includes('codex-win-test/local-a'));
  assert.notEqual(canonical.id, selected.id);
  const redirected = await readProjectHistory(f.config, selected.id, { now });
  const direct = await readProjectHistory(f.config, canonical.id, { now });
  assert.equal(redirected.project.id, canonical.id);
  assert.deepEqual(redirected, direct);
  assert.equal(redirected.days[0].projects[0].sourceEntries.length, 2);
  assert.deepEqual(await readProjectHistory(f.config, 'local-a', { now }), direct, 'the unique original source project alias still resolves');
  assert.deepEqual(await readProjectHistory(f.config, 'remote-a', { now }), direct);
  const linuxRaw = raw.projects.find(project => project.sources.some(member => member.source_id === 'codex-linux-test'));
  assert.deepEqual(await readProjectHistory(f.config, linuxRaw.id, { now }), direct, 'both old raw IDs resolve to their one shared canonical group');
  const catalog = await readProjectCatalog(f.config);
  assert.equal(catalog.aliases[selected.id], canonical.id);
  assert.equal(catalog.aliases[linuxRaw.id], canonical.id);
  assert.equal(catalog.aliases['local-a'], canonical.id);
  assert.deepEqual(value.aliases, catalog.aliases);
  assert.deepEqual(direct.aliases, catalog.aliases);
});

test('an old shared raw global ID is not redirected after contrary repository identities establish distinct canonical branches', async t => {
  const f = await fixture(t);
  for (const sourceId of ['codex-win-test', 'codex-linux-test']) {
    const packet = structuredClone(f.packets.get(sourceId));
    packet.display.projects.find(row => row.project_id === (sourceId.includes('linux') ? 'remote-a' : 'local-a')).repository = 'github.com/owner/shared';
    await publishSource({ ...f.config, sourceId, writerId: packet.source.writer_id }, packet);
  }
  const raw = await readTimeline(f.config, query), shared = raw.projects.find(project => project.sources.length === 2);
  for (const sourceId of ['codex-win-test', 'codex-linux-test']) {
    const packet = structuredClone(f.packets.get(sourceId));
    packet.display.projects.find(row => row.project_id === (sourceId.includes('linux') ? 'remote-a' : 'local-a')).repository = 'github.com/owner/' + sourceId;
    await publishSource({ ...f.config, sourceId, writerId: packet.source.writer_id }, packet);
  }
  const input = await collectIntegrationInput(f.config);
  await integrate(f, { partitions: input.projects.map((project, i) => ({ name: '独立任务' + i, kind: 'codex_project', members: [project.member_key], evidence: ['模型此次将任务分别保留'], certainty: 'independent' })) });
  assert.equal(await readProjectHistory(f.config, shared.id, { now }), null, 'a formerly shared display identity must not select an arbitrary split branch');
  const integrated = await readTimeline(f.config, query);
  for (const project of integrated.projects) {
    const history = await readProjectHistory(f.config, project.id, { now });
    assert.equal(history.project.id, project.id, 'an explicit canonical request always selects that exact project');
    assert.equal(history.days[0].projects[0].sourceEntries.length, 1);
  }
});

test('repeated original source IDs remain ambiguous while their distinct raw global IDs preserve each member association', async t => {
  const f = await fixture(t);
  await f.publish('codex-third-test', [rawRow('local-a', '第三端独立事实', '第三端独立项目')], ['2026-10-01']);
  const raw = await readTimeline(f.config, query);
  await integrate(f, { partitions: [
    { name: '共同任务', kind: 'codex_project', members: ['codex-win-test/local-a', 'codex-linux-test/remote-a'], evidence: ['跨端同一任务'], certainty: 'same' },
    { name: '独立同名任务', kind: 'codex_project', members: ['codex-win-test/local-distinct'], evidence: ['内容独立'], certainty: 'independent' },
    { name: '第三端独立任务', kind: 'codex_project', members: ['codex-third-test/local-a'], evidence: ['原始ID重名但内容独立'], certainty: 'independent' },
  ] });
  assert.equal(await readProjectHistory(f.config, 'local-a', { now }), null, 'an original ID shared by different canonical groups cannot choose a source');
  assert.equal(Object.hasOwn((await readProjectCatalog(f.config)).aliases, 'local-a'), false, 'the shared catalog preserves source-ID ambiguity');
  const value = await readTimeline(f.config, query);
  for (const sourceId of ['codex-win-test', 'codex-third-test']) {
    const previous = raw.projects.find(project => project.sources.some(member => member.source_id === sourceId && member.project_id === 'local-a'));
    const canonical = value.projects.find(project => project.members.includes(sourceId + '/local-a'));
    assert.equal((await readProjectHistory(f.config, previous.id, { now })).project.id, canonical.id);
  }
});

test('merging two previous canonical groups keeps the discarded old ID readable through the validated parent chain', async t => {
  const f = await fixture(t), input = await collectIntegrationInput(f.config);
  await integrate(f, { partitions: input.projects.map((project, i) => ({ name: '旧任务' + i, kind: 'codex_project', members: [project.member_key], evidence: ['此前独立分组'], certainty: 'independent' })) });
  const before = await readTimeline(f.config, query);
  const previousIds = before.projects.filter(project => project.members.some(member => ['codex-win-test/local-a', 'codex-linux-test/remote-a'].includes(member))).map(project => project.id);
  assert.equal(previousIds.length, 2);
  await integrate(f);
  const current = await readTimeline(f.config, query);
  const canonical = current.projects.find(project => project.members.includes('codex-win-test/local-a'));
  const discarded = previousIds.find(id => id !== canonical.id);
  assert.ok(discarded && !current.projects.some(project => project.id === discarded));
  const oldRequest = await readProjectHistory(f.config, discarded, { now });
  const direct = await readProjectHistory(f.config, canonical.id, { now });
  assert.deepEqual(oldRequest, direct);
  assert.equal(oldRequest.days[0].projects[0].sourceEntries.length, 2);
  const catalog = await readProjectCatalog(f.config);
  assert.equal(catalog.aliases[discarded], canonical.id, 'references to the discarded integrated ID follow only the validated parent chain');
  assert.deepEqual(catalog.projects.find(project => project.id === canonical.id).members, canonical.members);
});

test('a canonical retired by changed explicit identities cannot be revived by an older singleton ancestor', async t => {
  const f = await fixture(t), input = await collectIntegrationInput(f.config);
  const independent = input.projects.map((project, i) => ({ name: '独立任务' + i, kind: 'codex_project', members: [project.member_key], evidence: ['独立任务事实'], certainty: 'independent' }));
  await integrate(f, { partitions: independent });
  const initial = await readTimeline(f.config, query);
  await integrate(f);
  const merged = await readTimeline(f.config, query), old = merged.projects.find(project => project.members.length === 2);
  assert.ok(initial.projects.some(project => project.id === old.id && project.members.length === 1), 'the merged ID has a singleton incarnation in an older ancestor');
  for (const [sourceId, projectId] of [['codex-win-test', 'local-a'], ['codex-linux-test', 'remote-a']]) {
    const packet = structuredClone(f.packets.get(sourceId));
    packet.display.projects.find(project => project.project_id === projectId).logical_project_id = 'explicit-' + sourceId;
    await publishSource({ ...f.config, sourceId, writerId: packet.source.writer_id }, packet);
  }
  await integrate(f, { partitions: independent });
  const split = await readTimeline(f.config, query);
  assert.equal(split.projects.some(project => project.id === old.id), false, 'a split cannot inherit the mixed old identity');
  assert.equal(await readProjectHistory(f.config, old.id, { now }), null, 'an older singleton must not resurrect a now-ambiguous historical identity');
  assert.equal(Object.hasOwn((await readProjectCatalog(f.config)).aliases, old.id), false, 'a project reference cannot silently follow one branch after a historical split');
  for (const project of split.projects) assert.equal((await readProjectHistory(f.config, project.id, { now })).project.id, project.id);
});

test('integrated catalog scopes published topic redirects to their source and keeps a conflicting split distinguishable', async t => {
  const f = await fixture(t);
  const packet = await f.publish('codex-win-test', [rawRow('topic-old', 'Earlier topic'), rawRow('topic-new', 'Current topic')]);
  packet.projects.find(project => project.id === 'topic-old').topic_redirect = 'topic-new';
  await publishSource({ ...f.config, sourceId: 'codex-win-test', writerId: packet.source.writer_id }, packet);
  const input = await collectIntegrationInput(f.config);
  // Keep the actual model partition separate from the published source redirect:
  // consumers must detect both claimants instead of discarding a split branch.
  await integrate(f, { partitions: input.projects.map((project, index) => ({ name: 'Independent topic ' + index, kind: 'codex_project', members: [project.member_key], evidence: ['Synthetic distinct grouping'], certainty: 'independent' })) });
  const catalog = await readProjectCatalog(f.config);
  const current = catalog.projects.find(project => project.members.includes('codex-win-test/topic-new'));
  const earlier = catalog.projects.find(project => project.members.includes('codex-win-test/topic-old'));
  assert.deepEqual(current.identity_members, ['codex-win-test/topic-old']);
  assert.equal(earlier.identity_members, undefined);
  assert.notEqual(current.id, earlier.id, 'the catalog does not silently merge independently published integration branches');
});
