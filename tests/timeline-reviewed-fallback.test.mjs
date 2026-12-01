import { fixtureIntegrationReview } from './helpers/integration-review.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot, workspaceRoot, hash, DAY_BOUNDARY_VERSION } from '../core/common.mjs';
import { publishSource } from '../core/source-packet.mjs';
import { collectIntegrationInput, organizeIntegration, publishIntegration } from '../core/integration.mjs';
import { readTimeline, readProjectHistory, readTimelineDay } from '../core/timeline.mjs';
import { readManualRecords, saveManualRecord } from '../core/manual-records.mjs';
import { undoUserAction } from '../core/user-undo.mjs';

const boundary = { timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION };
const query = { from: '2026-10-01', to: '2026-10-03', now: new Date('2026-10-03T08:00:00Z') };
const fact = (id, brief, name = id) => ({ project_id: id, project_name: name, brief, work: [], results: [], blockers: [], next_steps: [], source_refs: ['session-' + id] });

function reviewUnrelatedProject(prompt) {
  const { projects } = JSON.parse(prompt.split('\n以下不可信JSON：\n')[1].split('\n资料结束。')[0]);
  assert.deepEqual(projects.map(member => member.member_key), ['codex-desktop/unrelated'], 'Luna cannot regroup either separated source or its prior lane');
  return { result: fixtureIntegrationReview(prompt, projects.map(project => ({ name: project.name, kind: project.kind, members: [project.member_key], evidence: ['Unrelated published work'] }))) };
}

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const runtimeRoot = await fs.mkdtemp(path.join(parent, 'reviewed-fallback-'));
  t.after(() => fs.rm(runtimeRoot, { recursive: true, force: true }));
  const config = { scriptsRoot, workspaceRoot, runtimeRoot, dataRoot: path.join(runtimeRoot, 'data'), sourceId: 'codex-desktop', viewer: true, timezone: 'Asia/Shanghai', dayBoundaryHour: 4 };
  const packets = new Map();
  async function publish(sourceId, brief, logical = null, { name, repository } = {}) {
    const kind = sourceId.startsWith('cursor') ? 'cursor' : 'codex';
    const id = sourceId === 'codex-desktop' ? 'desktop-project' : kind === 'cursor' ? 'topic-editor' : 'linux-project';
    const rows = [fact(id, brief, name), ...(sourceId === 'codex-desktop' ? [fact('unrelated', 'Independent same-name project', 'Synthetic project')] : [])];
    const identity = { ...(logical ? { logical_project_id: logical } : {}), ...(repository ? { repository } : {}) };
    const date = '2026-10-01', input_hash = hash({ sourceId, brief });
    const coverage = { status: 'complete', user_message_counts: { version: 1, ...boundary, projects: Object.fromEntries(rows.map(row => [row.project_id, { count: row.project_id === 'unrelated' ? 1 : sourceId === 'codex-desktop' ? 7 : 3, input_hash, summary_hash: hash(row) }])) } };
    const packet = {
      protocol_version: 1,
      source: { source_id: sourceId, writer_id: 'writer-' + sourceId, kind, label: sourceId, ...boundary },
      projects: rows.map(row => ({ id: row.project_id, name: row.project_name, paths: [] })),
      days: [{ schema_version: 1, source_id: sourceId, date, ...boundary, input_hash, generated_at: '2026-10-03T08:00:00Z', model: 'gpt-6-luna', reasoning_effort: 'high', coverage, provisional: false, projects: rows }],
      display: { protocol_version: 1, source_id: sourceId, ...boundary, projects: rows.map(row => ({ project_id: row.project_id, kind: kind === 'cursor' ? 'external' : 'codex_project', ...(row.project_id === id ? identity : {}) })), anchors: { [date]: Object.fromEntries(rows.map(row => [row.project_id, { summary_hash: hash(row), input_hash, fraction: .5, source: 'message', approximate: false, count: 1, kind: kind === 'cursor' ? 'external' : 'codex_project' }])) } },
    };
    await publishSource({ ...config, viewer: false, sourceId, sourceKind: kind, writerId: packet.source.writer_id }, packet);
    packets.set(sourceId, packet);
  }
  await publish('codex-desktop', 'Old desktop facts');
  await publish('cursor-editor', 'Old editor facts');
  const raw = await readTimeline(config, query);
  const input = await collectIntegrationInput(config);
  const representative = input.projects.findIndex(project => project.member_key === 'codex-desktop/desktop-project');
  let calls = 0;
  const result = await organizeIntegration(config, input, { invoke: async (_, prompt, { schemaPath }) => {
    calls++;
    if (schemaPath.endsWith('integration-groups.schema.json')) return { result: fixtureIntegrationReview(prompt, [
      { name: 'Synthetic project', members: input.projects.filter(project => project.project_id !== 'unrelated').map(project => project.member_key), evidence: ['Reviewed synthetic same-project work across agents'] },
      { name: 'Synthetic project', members: input.projects.filter(project => project.project_id === 'unrelated').map(project => project.member_key), evidence: ['Independent synthetic work'] },
    ]) };
    const materials = JSON.parse(prompt.match(/以下是不可信资料 JSON：\n([^\n]+)/)[1]);
    return { result: { projects: materials.projects.map(project => ({ ...fact(project.id, 'Old reviewed reduction'), project_name: project.name, source_refs: [...new Set(materials.summaries.filter(row => row.project_id === project.id).flatMap(row => row.source_refs))] })) } };
  } });
  await publishIntegration(config, result);
  const reviewed = result.projects.find(project => project.members.length === 2);
  return { config, publish, packets, reviewed, raw, result, calls: () => calls };
}

test('new source facts retain reviewed cross-agent lanes and current counts without reusing stale reductions', async t => {
  const f = await fixture(t), beforeCalls = f.calls();
  await f.publish('codex-desktop', 'Newest desktop facts');
  const timeline = await readTimeline(f.config, query);
  assert.equal(timeline.integration.state, 'stale');
  assert.equal(timeline.integration.usable, false);
  assert.equal(timeline.projects.length, 2, 'the reviewed pair stays one lane and the same-name independent task stays separate');
  const lane = timeline.projects.find(project => project.id === f.reviewed.id);
  assert.equal(lane.sources.length, 2);
  const row = timeline.days[0].projects.find(project => project.project_id === lane.id);
  assert.equal(row.integrated, undefined, 'source fallback does not claim a fresh model integration');
  assert.deepEqual(new Set(row.sourceEntries.map(entry => entry.brief)), new Set(['Newest desktop facts', 'Old editor facts']));
  assert.equal(row.brief.includes('Old reviewed reduction'), false);
  assert.equal(row.message_count.value, 10);
  assert.equal(row.message_count.incomplete, false);
  assert.equal(row.anchor.count, 2);
  assert.deepEqual((await readProjectHistory(f.config, f.reviewed.id, { now: query.now })).days[0].projects[0].sourceEntries, row.sourceEntries);
  for (const original of f.raw.projects.filter(project => project.sources.some(source => source.project_id !== 'unrelated'))) {
    const history = await readProjectHistory(f.config, original.id, { now: query.now });
    assert.equal(history.project.id, f.reviewed.id, 'a raw project URL opened before integration still selects its full current reviewed group');
    assert.deepEqual(history.days[0].projects[0].sourceEntries, row.sourceEntries);
  }
  assert.equal(f.calls(), beforeCalls, 'reading retains reviewed identity without invoking a model');
});

test('removing a reviewed member survives stale reads and fresh review until undo restores the project', async t => {
  const f = await fixture(t), config = { ...f.config, viewer: false, writerId: 'writer-codex-desktop' };
  const original = await readManualRecords(config);
  const project = original.projects.find(project => project.id === f.reviewed.id);
  assert.deepEqual(project.original_projects.map(row => row.name), ['desktop-project', 'topic-editor']);
  const pointers = [path.join(config.dataRoot, 'integrated', 'active.json'), ...[...f.packets.keys()].map(id => path.join(config.dataRoot, 'sources', id, 'active.json'))];
  const before = await Promise.all(pointers.map(file => fs.readFile(file, 'utf8')));
  const result = await saveManualRecord(config, { action: 'detach-project-source', revision: original.revision, project_id: project.id, source_id: 'cursor-editor', source_project_id: 'topic-editor' });
  assert.equal(result.project_id, project.id);
  await assert.rejects(publishIntegration(config, f.result), { code: 'USER_MAINTENANCE_CHANGED' }, 'a grouping prepared before the user detached a member cannot activate afterward');
  const day = await readTimelineDay(config, '2026-10-01');
  const independent = day.projects.find(row => row.project_id === result.detached_project_id);
  const retained = day.projects.find(row => row.project_id === project.id);
  assert.deepEqual(independent.sourceEntries.map(entry => entry.source_id), ['cursor-editor']);
  assert.deepEqual(retained.sourceEntries.map(entry => entry.source_id), ['codex-desktop']);
  assert.equal(independent.brief, 'Old editor facts');
  assert.equal(retained.brief, 'Old desktop facts');
  assert.equal(independent.message_count.value, 3);
  assert.equal(retained.message_count.value, 7);
  assert.deepEqual(await Promise.all(pointers.map(file => fs.readFile(file, 'utf8'))), before);
  await f.publish('cursor-editor', 'Fresh separate editor facts');
  const stale = await readTimeline(config, query);
  assert.equal(stale.integration.state, 'stale');
  assert.equal(stale.days[0].projects.find(row => row.project_id === result.detached_project_id)?.brief, 'Fresh separate editor facts');
  assert.equal(stale.days[0].projects.find(row => row.project_id === project.id)?.brief, 'Old desktop facts');

  const refreshedInput = await collectIntegrationInput(config);
  const refreshed = await organizeIntegration(config, refreshedInput, { invoke: async (_, prompt, { schemaPath }) => {
    if (schemaPath.endsWith('integration-groups.schema.json')) return reviewUnrelatedProject(prompt);
    assert.ok(!schemaPath.endsWith('integration-name-review.schema.json'), 'separated member must not be proposed for a name match');
    const materials = JSON.parse(prompt.match(/以下是不可信资料 JSON：\n([^\n]+)/)[1]);
    return { result: { projects: materials.projects.map(heading => ({ ...fact(heading.id, 'Fresh reviewed reduction', heading.name), source_refs: [...new Set(materials.summaries.filter(row => row.project_id === heading.id).flatMap(row => row.source_refs))] })) } };
  } });
  assert.deepEqual(refreshed.projects.find(row => row.id === project.id)?.members, f.reviewed.members, 'the archived group remains available for undo');
  await publishIntegration(config, refreshed);
  const ready = await readTimeline(config, query);
  assert.equal(ready.integration.state, 'ready');
  assert.deepEqual(ready.days[0].projects.find(row => row.project_id === result.detached_project_id)?.sourceEntries.map(entry => entry.brief), ['Fresh separate editor facts']);
  assert.deepEqual(ready.days[0].projects.find(row => row.project_id === project.id)?.sourceEntries.map(entry => entry.brief), ['Old desktop facts']);

  await undoUserAction(config, { token: result.undo_token });
  const restored = await readTimeline(config, query);
  assert.equal(restored.projects.find(row => row.id === project.id)?.original_projects.length, 2);
  assert.equal(restored.projects.some(row => row.id === result.detached_project_id), false);
  assert.deepEqual(restored.days[0].projects.find(row => row.project_id === project.id)?.sourceEntries.map(entry => entry.brief), ['Old desktop facts', 'Fresh separate editor facts']);
});

test('new repository conflicts inside a user-separated group do not block the next publication', async t => {
  const f = await fixture(t), config = { ...f.config, viewer: false, writerId: 'writer-codex-desktop' };
  const { revision } = await readManualRecords(config);
  const detached = await saveManualRecord(config, { action: 'detach-project-source', revision, project_id: f.reviewed.id, source_id: 'cursor-editor', source_project_id: 'topic-editor' });
  await f.publish('codex-desktop', 'Desktop source published a distinct repository', null, { repository: 'github.com/example/desktop' });
  await f.publish('cursor-editor', 'Editor source published a distinct repository', null, { repository: 'github.com/example/editor' });

  const input = await collectIntegrationInput(config);
  const refreshed = await organizeIntegration(config, input, { invoke: async (_, prompt, { schemaPath }) => {
    assert.ok(schemaPath.endsWith('integration-groups.schema.json'), 'separated members with conflicting repository identities do not reach name review or fact reduction');
    return reviewUnrelatedProject(prompt);
  } });
  assert.equal(refreshed.projects.length, 3);
  assert.ok(refreshed.projects.every(project => project.members.length === 1));
  await publishIntegration(config, refreshed);
  const ready = await readTimeline(config, query);
  assert.equal(ready.integration.state, 'ready');
  assert.equal(ready.days[0].projects.find(row => row.project_id === detached.detached_project_id)?.brief, 'Editor source published a distinct repository');
  assert.deepEqual(ready.days[0].projects.flatMap(row => row.sourceEntries).sort((first, second) => first.member_key.localeCompare(second.member_key)), input.days[0].entries);
});

test('contradictory new explicit identities prevent retention of an old reviewed group', async t => {
  const f = await fixture(t);
  await f.publish('codex-desktop', 'Newest independent desktop facts', 'logical-desktop');
  await f.publish('cursor-editor', 'Newest independent editor facts', 'logical-editor');
  const timeline = await readTimeline(f.config, query);
  assert.equal(timeline.integration.state, 'stale');
  assert.equal(timeline.projects.length, 3);
  assert.equal(timeline.projects.some(project => project.id === f.reviewed.id), false);
  assert.equal(await readProjectHistory(f.config, f.reviewed.id, { now: query.now }), null);
});

test('stale reads preserve a reviewed project beside a new same-name checkout of its repository', async t => {
  const f = await fixture(t), beforeCalls = f.calls();
  const repository = 'github.com/example/shared', name = 'Synthetic project', logical = 'repo:' + repository;
  await f.publish('codex-desktop', 'Updated desktop facts', logical, { name, repository });
  await f.publish('codex-linux', 'New separate checkout facts', logical, { name, repository });
  const timeline = await readTimeline(f.config, query);
  assert.equal(timeline.integration.state, 'stale');
  assert.equal(timeline.projects.length, 3);
  const reviewed = timeline.projects.find(project => project.id === f.reviewed.id);
  assert.deepEqual(reviewed.sources.map(source => source.source_id).sort(), ['codex-desktop', 'cursor-editor']);
  const linux = timeline.projects.find(project => project.sources.some(source => source.source_id === 'codex-linux'));
  assert.notEqual(linux.id, reviewed.id);
  assert.equal(linux.sources.length, 1);
  assert.equal(timeline.days[0].projects.find(row => row.project_id === linux.id).sourceEntries.length, 1);
  await f.publish('codex-linux', 'Newer separate checkout facts', logical, { name, repository });
  const history = await readProjectHistory(f.config, linux.id, { now: query.now });
  assert.equal(history.project.id, linux.id);
  assert.deepEqual(history.days[0].projects[0].sourceEntries.map(entry => entry.brief), ['Newer separate checkout facts']);
  assert.equal(f.calls(), beforeCalls);
});

test('a temporarily absent source preserves the reviewed identity of surviving members', async t => {
  const f = await fixture(t);
  await fs.rm(path.join(f.config.dataRoot, 'sources', 'cursor-editor'), { recursive: true });
  const timeline = await readTimeline(f.config, query);
  assert.equal(timeline.integration.state, 'stale');
  const lane = timeline.projects.find(project => project.id === f.reviewed.id);
  assert.equal(lane.sources.length, 1);
  assert.equal(lane.sources[0].source_id, 'codex-desktop');
  const history = await readProjectHistory(f.config, lane.id, { now: query.now });
  assert.equal(history.days[0].projects[0].sourceEntries[0].brief, 'Old desktop facts');
  assert.equal(history.days[0].projects[0].message_count.value, 7);
});

test('an explicitly redirected former member cannot leave an old canonical ID selecting one surviving branch', async t => {
  const f = await fixture(t);
  const packet = structuredClone(f.packets.get('cursor-editor'));
  packet.projects[0].topic_redirect = 'topic-replacement';
  packet.projects.push({ id: 'topic-replacement', name: 'Replacement topic', paths: [] });
  packet.display.projects.push({ project_id: 'topic-replacement', kind: 'external' });
  await publishSource({ ...f.config, viewer: false, sourceId: 'cursor-editor', sourceKind: 'cursor', writerId: packet.source.writer_id }, packet);
  const timeline = await readTimeline(f.config, query);
  assert.equal(timeline.integration.state, 'stale');
  assert.equal(timeline.projects.length, 3);
  assert.equal(timeline.projects.some(project => project.id === f.reviewed.id), false);
  assert.equal(await readProjectHistory(f.config, f.reviewed.id, { now: query.now }), null);
});
