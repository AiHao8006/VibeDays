import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DAY_BOUNDARY_VERSION, hash, readJson, scriptsRoot, workspaceRoot } from '../core/common.mjs';
import { publishSource } from '../core/source-packet.mjs';
import { collectIntegrationInput, organizeIntegration, publishIntegration, readIntegrationSnapshot, validateIntegrationTree } from '../core/integration.mjs';
import { fixtureIntegrationReview } from './helpers/integration-review.mjs';

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'integration-workspace-continuity-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { workspaceRoot, scriptsRoot, runtimeRoot: path.join(root, 'runtime'), dataRoot: path.join(root, 'data'), sourceId: 'codex-workspace', writerId: 'writer-codex', sourceKind: 'codex', sourceLabel: 'Codex synthetic source', timezone: 'Asia/Shanghai', dayBoundaryHour: 4, maxPromptBytes: 131072, retryDelayMs: 0 };
}

function packet(config, { id = 'exporter', name = 'Shared workspace', kind = 'codex_project', paths = ['C:\\Projects\\Shared'], repository = null, logical = null, brief = 'Implement the shared product exporter and Linux adapter' } = {}) {
  const date = '2026-10-21', inputHash = hash(config.sourceId + date);
  const row = { project_id: id, project_name: name, brief, work: [brief], results: ['Synthetic fixture implementation checked'], blockers: [], next_steps: ['Review workspace identity'], source_refs: ['synthetic-session'] };
  const day = { schema_version: 1, source_id: config.sourceId, date, timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION, input_hash: inputHash, generated_at: '2026-10-22T02:00:00Z', model: 'gpt-6-luna', reasoning_effort: 'high', provisional: false, coverage: { status: 'complete', errors: [] }, projects: [row] };
  return { protocol_version: 1, source: { source_id: config.sourceId, kind: config.sourceKind, label: config.sourceLabel, writer_id: config.writerId, timezone: 'Asia/Shanghai', day_boundary_hour: 4 }, projects: [{ id, name, paths, repository, logical_project_id: logical }], days: [day], display: { protocol_version: 1, source_id: config.sourceId, timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION, projects: [{ project_id: id, kind, repository, logical_project_id: logical }], anchors: { [date]: { [id]: { summary_hash: hash(row), input_hash: inputHash, fraction: .3, source: 'message', approximate: false, count: 2, kind } } } } };
}

async function sources(config, first = {}, second = {}) {
  const cursor = { ...config, sourceId: 'cursor-workspace', writerId: 'writer-cursor', sourceKind: 'cursor', sourceLabel: 'Cursor synthetic source' };
  const firstPacket = packet(config, first), secondPacket = packet(cursor, { id: 'renderer', name: 'Shared Cursor work', kind: 'external', paths: ['/home/linux/shared-product'], brief: 'Implement the shared product renderer and Cursor adapter', ...second });
  await publishSource(config, firstPacket);
  await publishSource(cursor, secondPacket);
  return { input: await collectIntegrationInput(config), firstPacket, secondPacket, cursor };
}

const members = input => input.projects.map(project => project.member_key).sort();
const independent = input => input.projects.map(project => [project.member_key]);
const merged = input => [members(input)];

function fakeModel(input, { choose = () => merged(input), calls = [] } = {}) {
  let reviews = 0;
  return async (_config, prompt, { schemaPath }) => {
    if (path.basename(schemaPath) === 'integration-name-review.schema.json') {
      const { candidates } = JSON.parse(prompt.split('\n以下不可信JSON：\n')[1].split('\n资料结束。')[0]);
      calls.push({ type: 'name-review', prompt });
      return { result: { reviews: candidates.map(({ candidate }) => ({ candidate, decision: 'uncertain', left_brief: -1, right_brief: -1, reason: 'A shared directory spelling is insufficient to establish identity.' })) } };
    }
    if (path.basename(schemaPath) === 'integration-groups.schema.json') {
      const data = JSON.parse(prompt.split('\n以下不可信JSON：\n')[1].split('\n资料结束。')[0]), groups = choose(reviews++, data);
      const result = fixtureIntegrationReview(prompt, groups.map(group => ({ members: group, name: group.length > 1 ? 'Shared workspace' : input.projects.find(project => project.member_key === group[0]).name, evidence: ['Synthetic explicit review of source work and workspace identity'] })));
      calls.push({ type: 'group', prompt, data, result });
      return { result };
    }
    calls.push({ type: 'reduction', prompt });
    const data = JSON.parse(prompt.split('\n以下是不可信资料 JSON：\n')[1].split('\n资料结束。')[0]), rows = data.summaries;
    return { result: { projects: [{ project_id: rows[0].project_id, project_name: rows[0].project_name, brief: 'Implement the shared synthetic exporter and renderer', ...Object.fromEntries(['work', 'results', 'blockers', 'next_steps', 'source_refs'].map(key => [key, [...new Set(rows.flatMap(row => row[key]))]])) }] } };
  };
}

async function publishReviewed(config, input) {
  const result = await organizeIntegration(config, input, { invoke: fakeModel(input) });
  const publication = await publishIntegration(config, result);
  return { result, publication };
}

test('reviewed physical workspaces remain whole without model split decisions or retries', async t => {
  const config = await fixture(t), { input } = await sources(config);
  const prior = await publishReviewed(config, input), pointer = await readJson(path.join(config.dataRoot, 'integrated', 'active.json'));
  const calls = [], progress = [];
  const result = await organizeIntegration(config, input, { invoke: fakeModel(input, { calls, choose: () => independent(input) }), onProgress: event => progress.push(event) });
  assert.equal(calls.filter(call => call.type === 'group').length, 0, 'published identity and readable name need no further model decisions');
  assert.deepEqual(progress.filter(event => event.event === 'validation-failed'), []);
  assert.deepEqual(result.projectMap, prior.result.projectMap);
  assert.deepEqual(await readJson(path.join(config.dataRoot, 'integrated', 'active.json')), pointer);
  assert.equal(result.projects.length, 1);
  assert.deepEqual(result.days[0].projects[0].sourceEntries, input.days[0].entries);
});

test('host continuity preserves reviewed cross-agent workspaces across different machine directories', async t => {
  const config = await fixture(t), { input } = await sources(config), prior = await publishReviewed(config, input), calls = [];
  assert.notDeepEqual(input.projects[0].paths, input.projects[1].paths);
  const result = await organizeIntegration(config, input, { invoke: fakeModel(input, { calls, choose: () => independent(input) }) });
  assert.equal(calls.filter(call => call.type === 'group').length, 0);
  assert.deepEqual(result.projectMap, prior.result.projectMap);
  assert.deepEqual(result.days[0].projects[0].sourceEntries, input.days[0].entries);
  assert.equal((await publishIntegration(config, result)).version, prior.publication.version);
});

test('selected parent lineage repairs an accepted legacy workspace split without reviving its retired project ID', async t => {
  const config = await fixture(t), { input } = await sources(config), original = await publishReviewed(config, input);
  // Synthetic pre-upgrade review: remove only private input directory hints,
  // preserving the exact public source digests and provenance in the archive.
  const legacyInput = structuredClone(input);
  for (const project of legacyInput.projects) project.paths = [];
  const legacyConfig = { ...config, dataRoot: path.join(config.runtimeRoot, 'synthetic-legacy-data') };
  const split = await organizeIntegration(legacyConfig, legacyInput, { invoke: fakeModel(legacyInput, { choose: () => independent(legacyInput) }) });
  assert.equal(split.projects.length, 2);
  assert.ok(split.projects.every(project => project.id !== original.result.projects[0].id));
  const splitPublication = await publishIntegration(config, split);
  assert.equal((await validateIntegrationTree(config.dataRoot)).projects.length, 2);
  const calls = [], repaired = await organizeIntegration(config, input, { invoke: fakeModel(input, { calls, choose: review => review === 0 ? independent(input) : merged(input) }) });
  assert.equal(calls.filter(call => call.type === 'group').length, 0, 'parent workspace continuity is applied before model review');
  assert.equal(repaired.projects.length, 1);
  assert.notEqual(repaired.projects[0].id, original.result.projects[0].id, 'lineage protects member relationships without reopening a retired identity');
  assert.deepEqual(repaired.days[0].projects[0].sourceEntries, input.days[0].entries);
  await publishIntegration(config, repaired);
  const saved = await readIntegrationSnapshot(config);
  assert.equal(saved.projects.length, 1);
  assert.ok(saved.versions.some(version => version.manifest.version === original.publication.version));
  assert.ok(saved.versions.some(version => version.manifest.version === splitPublication.version));
});

test('current explicit repository or logical identity conflicts permit a grounded workspace split', async t => {
  for (const field of ['repository', 'logical_project_id']) await t.test(field, async t => {
    const config = await fixture(t), fixtures = await sources(config), prior = await publishReviewed(config, fixtures.input);
    for (const [value, suffix] of [[fixtures.firstPacket, 'one'], [fixtures.secondPacket, 'two']]) {
      const identity = field === 'repository' ? `github.com/synthetic/${suffix}` : `product:${suffix}`;
      value.projects[0][field] = identity;
      value.display.projects[0][field] = identity;
    }
    await publishSource(config, fixtures.firstPacket);
    await publishSource(fixtures.cursor, fixtures.secondPacket);
    const input = await collectIntegrationInput(config), calls = [];
    const result = await organizeIntegration(config, input, { invoke: fakeModel(input, { calls, choose: () => independent(input) }) });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].data.review_units.length, 2);
    assert.ok(calls[0].data.review_units.every(unit => unit.merge_targets.length === 1));
    assert.equal(Object.hasOwn(calls[0].result, 'split_decisions'), false);
    assert.equal(result.projects.length, 2);
    assert.ok(result.projects.every(project => project.id !== prior.result.projects[0].id));
    assert.deepEqual(result.days[0].projects.flatMap(row => row.sourceEntries).sort((a, b) => a.member_key.localeCompare(b.member_key)), input.days[0].entries);
    await publishIntegration(config, result);
    assert.equal((await readIntegrationSnapshot(config)).projects.length, 2);
  });
});

test('restoring old source bytes after an accepted explicit identity split does not reopen the earlier merged workspace', async t => {
  const config = await fixture(t), fixtures = await sources(config), originalPackets = [structuredClone(fixtures.firstPacket), structuredClone(fixtures.secondPacket)];
  const original = await publishReviewed(config, fixtures.input);
  for (const [value, suffix] of [[fixtures.firstPacket, 'one'], [fixtures.secondPacket, 'two']]) {
    value.projects[0].repository = `github.com/synthetic/${suffix}`;
    value.display.projects[0].repository = `github.com/synthetic/${suffix}`;
  }
  await publishSource(config, fixtures.firstPacket);
  await publishSource(fixtures.cursor, fixtures.secondPacket);
  const conflictingInput = await collectIntegrationInput(config);
  const split = await organizeIntegration(config, conflictingInput, { invoke: fakeModel(conflictingInput, { choose: () => independent(conflictingInput) }) });
  assert.equal(split.projects.length, 2);
  const splitPublication = await publishIntegration(config, split);
  const splitSnapshot = await readIntegrationSnapshot(config);
  assert.ok(splitSnapshot.manifest.parent_versions.includes(original.publication.version), 'the formerly merged workspace is an actual selected ancestor');
  await publishSource(config, originalPackets[0]);
  await publishSource(fixtures.cursor, originalPackets[1]);
  const restored = await collectIntegrationInput(config);
  assert.deepEqual(restored.sourceDigests, fixtures.input.sourceDigests, 'the original semantic source bytes have returned after the explicit split');
  const calls = [];
  const result = await organizeIntegration(config, restored, { invoke: fakeModel(restored, { calls, choose: () => independent(restored) }) });
  assert.equal(calls.length, 1, 'an intervening source identity change remains a lineage barrier even after exact restoration');
  assert.equal(calls[0].data.review_units.length, 2);
  assert.equal(Object.hasOwn(calls[0].result, 'split_decisions'), false);
  assert.deepEqual(result.projectMap, split.projectMap);
  assert.ok(result.projects.every(project => project.id !== original.result.projects[0].id));
  assert.deepEqual(result.days[0].projects.flatMap(row => row.sourceEntries).sort((a, b) => a.member_key.localeCompare(b.member_key)), restored.days[0].entries);
  await publishIntegration(config, result);
  const saved = await readIntegrationSnapshot(config);
  assert.equal(saved.projects.length, 2);
  assert.ok(saved.versions.some(version => version.manifest.version === splitPublication.version));
});

test('accepted topic groups are immutable even without physical directory metadata', async t => {
  const virtual = 'C:\\Users\\fixture\\.chatgpt-projects\\g-p-0123456789abcdef0123456789abcdef';
  for (const [label, paths] of [['no directory metadata', []], ['Work virtual storage directory', [virtual]]]) await t.test(label, async t => {
    const config = await fixture(t), { input } = await sources(config, { kind: 'external', paths }, { kind: 'external', paths });
    await publishReviewed(config, input);
    const calls = [], result = await organizeIntegration(config, input, { invoke: fakeModel(input, { calls, choose: () => independent(input) }) });
    assert.equal(calls.filter(call => call.type === 'group').length, 0);
    assert.equal(result.projects.length, 1);
    assert.deepEqual(result.projects[0].members, members(input));
  });
});

test('a first review can keep identical directory spellings independent without prior workspace grouping', async t => {
  const config = await fixture(t), paths = ['C:\\Projects\\Shared'], { input } = await sources(config, { paths }, { paths }), calls = [];
  const result = await organizeIntegration(config, input, { invoke: fakeModel(input, { calls, choose: () => independent(input) }) });
  assert.deepEqual(calls.map(call => call.type), ['group', 'name-review']);
  assert.deepEqual(calls[0].data.directory_candidates, [members(input)]);
  assert.deepEqual(calls[0].data.review_units.map(unit => unit.members).sort(), independent(input).sort());
  assert.equal(result.projects.length, 2);
});
