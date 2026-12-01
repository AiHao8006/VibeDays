import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DAY_BOUNDARY_VERSION, hash, readJson, scriptsRoot, workspaceRoot } from '../core/common.mjs';
import { publishSource } from '../core/source-packet.mjs';
import { collectIntegrationInput, organizeIntegration, publishIntegration, readIntegrationSnapshot, validateIntegrationTree } from '../core/integration.mjs';
import { applyProjectNameReview, prepareProjectNameReview } from '../core/project-name-review.mjs';
import { readManualRecords } from '../core/manual-records.mjs';
import { saveProjectMerge } from '../core/project-merges.mjs';
import { fixtureIntegrationReview } from './helpers/integration-review.mjs';
import { readProjectCatalog } from '../core/timeline.mjs';

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'integration-identity-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { workspaceRoot, scriptsRoot, runtimeRoot: path.join(root, 'runtime'), dataRoot: path.join(root, 'data'), sourceId: 'codex-identity', writerId: 'writer-codex', sourceKind: 'codex', sourceLabel: 'Codex fixture', timezone: 'Asia/Shanghai', dayBoundaryHour: 4, maxPromptBytes: 131072, retryDelayMs: 0 };
}

function packet(config, { id = 'codex-project', name = 'Shared product', kind = 'codex_project', paths = [], repository = null, logical = null, count = 3, fraction = .2, partial = false, brief = `Implement ${name} using ${config.sourceKind}`, date = '2026-10-21' } = {}) {
  const row = { project_id: id, project_name: name, brief, work: [`Implement ${config.sourceKind} adapter`], results: ['Synthetic adapter check passed'], blockers: partial ? ['Some synthetic history unavailable'] : [], next_steps: ['Review integration'], source_refs: ['shared-session'] };
  const inputHash = hash(config.sourceId + date);
  const coverage = { status: partial ? 'partial' : 'complete', errors: partial ? ['synthetic missing history'] : [], user_message_counts: { version: 1, projects: { [id]: { count, input_hash: inputHash, summary_hash: hash(row) } } } };
  const day = { schema_version: 1, source_id: config.sourceId, date, timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION, input_hash: inputHash, generated_at: '2026-10-22T02:00:00Z', model: 'gpt-6-luna', reasoning_effort: 'high', provisional: partial, coverage, projects: [row] };
  return {
    protocol_version: 1,
    source: { source_id: config.sourceId, kind: config.sourceKind, label: config.sourceLabel, writer_id: config.writerId, timezone: 'Asia/Shanghai', day_boundary_hour: 4 },
    projects: [{ id, name, paths, repository, logical_project_id: logical }], days: [day],
    display: { protocol_version: 1, source_id: config.sourceId, timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION, projects: [{ project_id: id, kind, repository, logical_project_id: logical }], anchors: { [date]: { [id]: { summary_hash: hash(row), input_hash: inputHash, fraction, source: 'message', approximate: false, count, kind } } } },
  };
}

function appendPacketProject(value, second) {
  value.projects.push(...second.projects);
  value.days[0].projects.push(...second.days[0].projects);
  Object.assign(value.days[0].coverage.user_message_counts.projects, second.days[0].coverage.user_message_counts.projects);
  value.display.projects.push(...second.display.projects);
  Object.assign(value.display.anchors[value.days[0].date], second.display.anchors[value.days[0].date]);
}

async function sourceFiles(config) {
  const root = path.join(config.dataRoot, 'sources');
  const files = (await fs.readdir(root, { recursive: true })).filter(file => file.endsWith('.json')).sort();
  return Promise.all(files.map(async file => [file, await fs.readFile(path.join(root, file))]));
}

async function sources(config, first = {}, second = {}) {
  const cursor = { ...config, sourceId: 'cursor-identity', writerId: 'writer-cursor', sourceKind: 'cursor', sourceLabel: 'Cursor fixture' };
  await publishSource(config, packet(config, first));
  await publishSource(cursor, packet(cursor, { id: 'cursor-project', name: 'Other adapter name', kind: 'external', count: 1, fraction: .8, ...second }));
  return collectIntegrationInput(config);
}

const groupData = prompt => JSON.parse(prompt.split('\n以下不可信JSON：\n')[1].split('\n资料结束。')[0]);
const members = input => input.projects.map(project => project.member_key).sort();
const independent = input => input.projects.map(project => [project.member_key]);
const merged = input => [members(input)];


function fakeModel(input, { choose = () => merged(input), calls = [], reviewNames = () => ({ decision: 'uncertain', reason: 'The supplied briefs provide insufficient evidence of project identity.' }) } = {}) {
  let reviews = 0;
  return async (config, prompt, { schemaPath }) => {
    if (path.basename(schemaPath) === 'integration-groups.schema.json') {
      const data = groupData(prompt);
      calls.push({ type: 'group', prompt, data });
      return { result: fixtureIntegrationReview(prompt, choose(reviews++, data).map(group => ({ members: group, name: input.projects.find(project => project.member_key === group[0]).name, evidence: ['Synthetic source identity and project work reviewed'] }))) };
    }
    if (path.basename(schemaPath) === 'integration-name-review.schema.json') {
      const data = groupData(prompt);
      calls.push({ type: 'name-review', prompt, data });
      return { result: { reviews: data.candidates.map(candidate => ({ candidate: candidate.candidate, left_brief: 0, right_brief: 0, ...reviewNames(candidate) })) } };
    }
    calls.push({ type: 'reduction', prompt });
    const marker = '以下是不可信资料 JSON：\n';
    const data = JSON.parse(prompt.slice(prompt.indexOf(marker) + marker.length, prompt.indexOf('\n资料结束。')));
    const rows = data.summaries;
    return { result: { projects: [{ project_id: rows[0].project_id, project_name: rows[0].project_name, brief: 'Integrated synthetic adapter implementation', ...Object.fromEntries(['work', 'results', 'blockers', 'next_steps', 'source_refs'].map(key => [key, [...new Set(rows.flatMap(row => row[key]))]])) }] } };
  };
}

test('shared engineering repository is an immutable cross-agent unit and preserves publication evidence without retries', async t => {
  const config = await fixture(t), repository = 'github.com/example/shared';
  const input = await sources(config, { repository, paths: ['C:\\Work\\Shared'] }, { repository, paths: ['\\\\?\\c:\\work\\shared\\'], partial: true });
  assert.deepEqual(input.projects.map(project => project.kind), ['codex_project', 'external']);
  const calls = [], progress = [], invoke = fakeModel(input, { calls, choose: review => review === 0 ? independent(input) : merged(input) });
  const result = await organizeIntegration(config, input, { invoke, onProgress: event => progress.push(event) });
  const reviews = calls.filter(call => call.type === 'group');
  assert.equal(reviews.length, 1);
  assert.deepEqual(reviews[0].data.review_units.map(unit => unit.members).filter(group => group.length > 1), [members(input)]);
  assert.deepEqual(reviews[0].data.directory_candidates, [members(input)]);
  assert.equal(reviews[0].data.review_units.length, 1);
  assert.deepEqual(progress.filter(event => event.event === 'validation-failed'), []);
  assert.equal(await fs.stat(path.join(config.runtimeRoot, 'integration', 'rejections')).catch(() => null), null);
  assert.equal(result.projects.length, 1);
  const row = result.days[0].projects[0];
  assert.deepEqual(row.sourceEntries, input.days[0].entries);
  assert.equal(row.sourceEntries.reduce((sum, entry) => sum + entry.coverage.user_message_counts.projects[entry.project_id].count, 0), 4);
  assert.equal(row.source_refs.length, 2, 'equal session names from two agents retain distinct provenance');
  assert.equal(row.coverage.status, 'partial');
  assert.equal(row.provisional, true);
  assert.equal(row.anchor.count, 4);
  assert.ok(Math.abs(row.anchor.fraction - .35) < 1e-12);
  const publication = await publishIntegration(config, result), saved = await validateIntegrationTree(config.dataRoot);
  assert.deepEqual(saved.days[0].projects[0].sourceEntries, input.days[0].entries);
  assert.equal((await readIntegrationSnapshot(config)).stale, false);
  const next = await organizeIntegration(config, input, { invoke });
  assert.equal(calls.filter(call => call.type === 'group').length, 1, 'unchanged accepted identity and name require no new model choice');
  assert.equal(calls.filter(call => call.type === 'reduction').length, 1, 'unchanged fact reduction remains reusable');
  assert.equal((await publishIntegration(config, next)).version, publication.version);
});

test('normalized repository aliases enforce the same identity across adapter classifications', async t => {
  const config = await fixture(t);
  const input = await sources(config, { paths: ['/home/one/shared'] }, { paths: ['/home/two/shared'] });
  // Public packets already canonicalize repository identities. This synthetic
  // boundary input also covers adapters that pass raw remote spellings.
  input.projects[0].repository = 'https://GitHub.com/Example/Shared.git';
  input.projects[1].repository = 'git@github.com:example/shared.git';
  const calls = [];
  const result = await organizeIntegration(config, input, { invoke: fakeModel(input, { calls, choose: () => independent(input) }) });
  assert.equal(result.projects.length, 1);
  assert.equal(calls.filter(call => call.type === 'group').length, 1);
  assert.deepEqual(calls[0].data.review_units.map(unit => unit.members), [members(input)]);
});

test('a native continuation joins the existing user merge without changing its chosen destination', async t => {
  const config = await fixture(t), id = 'g-p-' + 'c'.repeat(32);
  const old = { ...config, sourceKind: 'chatgpt', sourceId: 'chatgpt-previous' };
  await publishSource(config, packet(config, { name: 'Workspace', paths: ['/projects/research'] }));
  await publishSource(old, packet(old, { id, name: 'Native research', kind: 'unknown' }));
  let input = await collectIntegrationInput(config);
  await publishIntegration(config, await organizeIntegration(config, input, { invoke: fakeModel(input, { choose: () => independent(input) }) }));
  const state = await readManualRecords(config);
  const from = state.projects.find(p => p.name === 'Native research'), to = state.projects.find(p => p.name === 'Workspace');
  await saveProjectMerge(config, { action: 'merge-project', project_id: from.id, target_id: to.id, revision: state.revision });
  const fresh = { ...old, sourceId: 'chatgpt-continuation', writerId: 'new-writer' };
  await publishSource(fresh, packet(fresh, { id, name: 'Native research', kind: 'unknown', date: '2026-10-22' }));
  input = await collectIntegrationInput(config);
  const result = await organizeIntegration(config, input, { invoke: fakeModel(input) });
  assert.equal(result.projectMap.members[old.sourceId + '/' + id], result.projectMap.members[fresh.sourceId + '/' + id]);
  await publishIntegration(config, result);
  const catalog = await readProjectCatalog(config);
  assert.equal(catalog.projects.length, 1);
  assert.equal(catalog.projects[0].id, to.id);
});

test('provider native projects retain identity across legacy, migrated and backfill sources', async t => {
  const config = await fixture(t), id = 'g-p-' + 'a'.repeat(32);
  const old = { ...config, sourceId: 'chatgpt-old', sourceKind: 'chatgpt' };
  const fresh = { ...config, sourceId: 'chatgpt-new', sourceKind: 'chatgpt', writerId: 'new-writer' };
  await publishSource(old, packet(old, { id, name: 'Native research', kind: 'unknown' }));
  await publishSource(fresh, packet(fresh, { id, name: 'Renamed research', kind: 'unknown', date: '2026-10-22' }));
  const input = await collectIntegrationInput(config), calls = [];
  assert.ok(input.projects.every(project => project.native_project_identity === 'chatgpt:' + id));
  assert.ok(input.projects.every(project => !project.logical_project_id));
  const result = await organizeIntegration(config, input, { invoke: fakeModel(input, { calls, choose: attempt => attempt ? merged(input) : independent(input) }) });
  assert.equal(result.projects.length, 1);
  assert.equal(calls.filter(call => call.type === 'group').length, 1, 'the native identity is never offered as separate model decisions');
  assert.deepEqual(calls[0].data.review_units.map(unit => unit.members).filter(group => group.length > 1), [members(input)]);
  const publication = await publishIntegration(config, result);
  assert.equal((await readIntegrationSnapshot(config)).stale, false);
  assert.equal((await publishIntegration(config, result)).version, publication.version);
  // Equal names or source-local theme IDs are never a provider identity.
  assert.equal((await import('../agents/chatgpt/continuity.mjs')).integrationProjectIdentity({ id: 'topic-research' }), null);
});

test('provider identity does not merge different native IDs or override declared conflicts', async t => {
  const config = await fixture(t);
  for (const [sourceId, id, logical] of [['chatgpt-one', 'a', 'human:one'], ['chatgpt-two', 'a', 'human:two'], ['chatgpt-three', 'b', null]]) {
    const source = { ...config, sourceId, sourceKind: 'chatgpt' };
    await publishSource(source, packet(source, { id: 'g-p-' + id.repeat(32), name: 'Coincident name', kind: 'unknown', logical }));
  }
  const input = await collectIntegrationInput(config), calls = [];
  const result = await organizeIntegration(config, input, { invoke: fakeModel(input, { calls, choose: () => independent(input) }) });
  assert.equal(result.projects.length, 3);
  assert.deepEqual(calls.find(call => call.type === 'group').data.review_units.map(unit => unit.members).filter(group => group.length > 1), []);
});

test('different provider IDs remain eligible for a grounded semantic merge', async t => {
  const config = await fixture(t);
  for (const [sourceId, id] of [['chatgpt-one', 'd'], ['chatgpt-two', 'e']]) {
    const source = { ...config, sourceId, sourceKind: 'chatgpt' };
    await publishSource(source, packet(source, { id: 'g-p-' + id.repeat(32), name: 'Shared research', kind: 'unknown' }));
  }
  const input = await collectIntegrationInput(config);
  const result = await organizeIntegration(config, input, { invoke: fakeModel(input) });
  assert.equal(result.projects.length, 1, 'unequal native IDs are not contrary logical identity evidence');
});

test('an exact logical project identity requires merging across kinds and repository migration', async t => {
  const config = await fixture(t), logical = 'product:shared-stable-id';
  const input = await sources(config, { logical, repository: 'github.com/example/old' }, { logical, repository: 'github.com/example/new' });
  const calls = [], result = await organizeIntegration(config, input, { invoke: fakeModel(input, { calls, choose: review => review === 0 ? independent(input) : merged(input) }) });
  assert.equal(result.projects.length, 1);
  assert.equal(calls.filter(call => call.type === 'group').length, 1);
  assert.deepEqual(calls[0].data.review_units.map(unit => unit.members).filter(group => group.length > 1), [members(input)]);
});

test('two explicitly independent members of one source are not forcibly merged by repository or directory', async t => {
  const config = await fixture(t), identity = { repository: 'github.com/example/shared', paths: ['C:\\Work\\Shared'] };
  const value = packet(config, { ...identity, id: 'first-task', name: 'First independent task' });
  const second = packet(config, { ...identity, id: 'second-task', name: 'Second independent task' });
  appendPacketProject(value, second);
  await publishSource(config, value);
  const input = await collectIntegrationInput(config), calls = [];
  const result = await organizeIntegration(config, input, { invoke: fakeModel(input, { calls, choose: () => independent(input) }) });
  assert.equal(result.projects.length, 2);
  assert.equal(calls.filter(call => call.type === 'group').length, 1);
  assert.deepEqual(calls[0].data.review_units.map(unit => unit.members).filter(group => group.length > 1), []);
  assert.deepEqual(calls[0].data.directory_candidates, []);
});

test('same-name projects remain independent when the name review finds distinct or uncertain work', async t => {
  for (const [label, sameSource, decision] of [
    ['different sources and clearly distinct work', false, 'distinct'],
    ['distinct projects published by one source and uncertain relationship', true, 'uncertain'],
  ]) await t.test(label, async t => {
    const config = await fixture(t);
    const first = { name: 'Shared Product', paths: ['C:\\Work\\Shared'], brief: 'Test the receipt scanner and merchant reconciliation in a point-of-sale application.' };
    const second = { name: 'shared product', paths: ['/home/shared'], brief: 'Summarize pollen sampling results and label the species photographs.' };
    let input;
    if (sameSource) {
      const value = packet(config, first);
      appendPacketProject(value, packet(config, { ...second, id: 'same-source-project', paths: ['C:\\Other\\Shared'] }));
      await publishSource(config, value);
      input = await collectIntegrationInput(config);
    } else {
      input = await sources(config, first, second);
    }
    const before = await sourceFiles(config);
    const calls = [], invoke = fakeModel(input, { calls, choose: () => independent(input), reviewNames: () => ({ decision, reason: decision === 'distinct' ? 'The published work concerns unrelated activities.' : 'The same-name briefs are not sufficient to infer a shared identity.' }) });
    const result = await organizeIntegration(config, input, { invoke });
    assert.deepEqual(calls[0].data.projects.map(project => project.member_key).sort(), members(input));
    const review = calls.find(call => call.type === 'name-review');
    assert.equal(review?.data.candidates.length, 1);
    assert.deepEqual([review.data.candidates[0].left.member_key, review.data.candidates[0].right.member_key].sort(), members(input));
    await publishIntegration(config, result);
    const saved = await readIntegrationSnapshot(config);
    assert.equal(saved.projects.length, 2);
    assert.deepEqual(saved.projects.map(project => project.members).flat().sort(), members(input));
    assert.ok(saved.days[0].projects.every(row => row.sourceEntries.length === 1));
    assert.deepEqual(saved.days[0].projects.flatMap(row => row.sourceEntries).sort((a, b) => a.member_key.localeCompare(b.member_key)), input.days[0].entries);
    assert.deepEqual(await sourceFiles(config), before, 'integration leaves all source JSON byte-for-byte unchanged');
  });
});

test('same-name engineering projects still require merging when their normalized repository matches', async t => {
  const config = await fixture(t), name = 'Shared engineering', repository = 'github.com/example/shared';
  const input = await sources(config, { name, repository, paths: ['C:\\Work\\Shared'] }, { name, repository, paths: ['/home/shared'] });
  const calls = [];
  const result = await organizeIntegration(config, input, { invoke: fakeModel(input, { calls, choose: review => review === 0 ? independent(input) : merged(input) }) });
  assert.deepEqual(calls[0].data.review_units.map(unit => unit.members).filter(group => group.length > 1), [members(input)]);
  assert.equal(calls.filter(call => call.type === 'group').length, 1);
  assert.equal(calls[0].data.review_units.length, 1);
  assert.equal(calls.some(call => call.type === 'name-review'), false);
  assert.equal(result.projects.length, 1);
});

test('an explicit repository conflict blocks same-name merging before further review', async t => {
  const config = await fixture(t), name = 'Shared title';
  const input = await sources(config, { name, repository: 'github.com/example/first', paths: ['C:\\Work\\Shared'] }, { name, repository: 'github.com/example/second', paths: ['/home/shared'] });
  const calls = [];
  const result = await organizeIntegration(config, input, { invoke: fakeModel(input, { calls, choose: review => review === 0 ? merged(input) : independent(input) }) });
  assert.equal(calls.filter(call => call.type === 'group').length, 1);
  assert.ok(calls[0].data.review_units.every(unit => unit.merge_targets.length === 1 && unit.merge_targets[0] === unit.key));
  assert.equal(calls.some(call => call.type === 'name-review'), false);
  assert.equal(result.projects.length, 2);
});

test('focused review validates its brief citations and refuses contradictory merge chains', async t => {
  const config = await fixture(t), name = 'Shared title';
  await sources(config, { name, repository: 'github.com/example/first', paths: ['C:\\Work\\Shared'] }, { name, paths: ['/home/shared'] });
  const third = { ...config, sourceId: 'codex-third-fixture', writerId: 'writer-third' };
  await publishSource(third, packet(third, { name, repository: 'github.com/example/third', paths: ['/home/third/shared'] }));
  const input = await collectIntegrationInput(config);
  const groups = input.projects.map(project => ({ name, kind: project.kind, members: [project.member_key], certainty: 'independent', evidence: ['Primary review kept this project separate.'] }));
  const review = prepareProjectNameReview(input, groups, 32_768);
  assert.equal(review?.candidates.length, 2, 'the two explicitly conflicting repositories are not directly reviewed as a pair');
  const reviews = review.candidates.map(({ material }) => ({ candidate: material.candidate, decision: 'same', left_brief: 0, right_brief: 0, reason: 'The model proposed a common identity for these two members.' }));
  const invalid = { reviews: reviews.map((row, index) => index ? row : { ...row, left_brief: 1 }) };
  assert.throws(() => applyProjectNameReview(invalid, review, groups, input), { code: 'INVALID_INTEGRATION_NAME_REVIEW' });
  assert.deepEqual(applyProjectNameReview({ reviews }, review, groups, input), groups, 'an unknown repository cannot bridge two conflicting known repositories');

  const unlinked = { ...input, projects: input.projects.map(project => ({ ...project, repository: null, logical_project_id: null })) };
  const reopened = prepareProjectNameReview(unlinked, groups, 32_768);
  assert.equal(reopened?.candidates.length, 3);
  const contradictory = reopened.candidates.map(({ material }) => {
    const bridge = [material.left, material.right].some(member => member.source_id === 'cursor-identity');
    return { candidate: material.candidate, decision: bridge ? 'same' : 'distinct', left_brief: 0, right_brief: 0, reason: 'The pair was independently reviewed from both source briefs.' };
  });
  assert.deepEqual(applyProjectNameReview({ reviews: contradictory }, reopened, groups, unlinked), groups, 'an accepted bridge cannot erase a distinct decision');
});

test('focused name review recovers a missed Linux member of a reviewed Windows project', async t => {
  const config = await fixture(t), name = 'Synthetic Graph Research';
  const windows = { ...config, sourceId: 'codex-windows-workstation', writerId: 'writer-windows', sourceLabel: 'Windows workstation' };
  await publishSource(config, packet(config, { name, paths: ['C:\\Work\\GraphResearch'], date: '2026-10-01', brief: 'Clean up the legacy graph result visualizer and check node labels.' }));
  await publishSource(windows, packet(windows, { name, paths: ['D:\\Graphs\\GraphResearch'], brief: 'Prepare the RSNN weight-mapping handoff for the STDP navigation experiment.' }));
  const oldInput = await collectIntegrationInput(config);
  const prior = await organizeIntegration(config, oldInput, { invoke: fakeModel(oldInput) });
  await publishIntegration(config, prior);

  const linux = { ...config, sourceId: 'codex-linux-fixture', writerId: 'writer-linux', sourceLabel: 'Linux fixture' };
  await publishSource(linux, packet(linux, { name, paths: ['/home/linux/graph-research'], brief: 'Use the RSNN weight-mapping handoff to run the STDP navigation experiment on Linux.' }));
  const input = await collectIntegrationInput(config);
  const before = await sourceFiles(config), calls = [];
  const partitions = [members(oldInput), [linux.sourceId + '/codex-project']];
  const invoke = fakeModel(input, { calls, choose: () => partitions, reviewNames: candidate => {
    assert.equal(candidate.left.name, name);
    assert.equal(candidate.right.name, name);
    assert.deepEqual([candidate.left.source_id, candidate.right.source_id].sort(), [linux.sourceId, windows.sourceId].sort());
    assert.ok([candidate.left, candidate.right].every(member => member.briefs[0].brief.includes('RSNN')));
    return { decision: 'same', reason: 'Both sides recorded the RSNN weight-mapping handoff and follow-through for the STDP navigation experiment.' };
  } });
  const result = await organizeIntegration(config, input, { invoke });
  assert.ok(calls.some(call => call.type === 'name-review'), 'the valid initial split should receive a focused review');
  await publishIntegration(config, result);

  const saved = await readIntegrationSnapshot(config);
  assert.equal(saved.projects.length, 1);
  assert.equal(saved.projects[0].id, prior.projects[0].id);
  assert.deepEqual(saved.projects[0].members, members(input));
  assert.deepEqual(saved.days.map(day => day.projects[0].sourceEntries), input.days.map(day => day.entries));
  assert.deepEqual(await sourceFiles(config), before, 'integration leaves all source JSON byte-for-byte unchanged');
});

test('canonical directory aliases are useful review candidates without forcing identity across unknown hosts', async t => {
  for (const [label, first, second] of [
    ['Windows extended drive spelling', 'C:\\Work\\Shared', '\\\\?\\c:/work/./shared/'],
    ['Windows extended UNC spelling', '\\\\Server\\Share\\Project', '\\\\?\\UNC\\server\\share\\project\\'],
    ['POSIX normalized spelling', '/home/user/shared', '/home/user/./shared/'],
  ]) await t.test(label, async t => {
    const config = await fixture(t), input = await sources(config, { paths: [first] }, { paths: [second] }), calls = [];
    const separate = await organizeIntegration(config, input, { invoke: fakeModel(input, { calls, choose: () => independent(input) }) });
    assert.equal(separate.projects.length, 2);
    assert.equal(calls.filter(call => call.type === 'group').length, 1);
    assert.deepEqual(calls[0].data.review_units.map(unit => unit.members).filter(group => group.length > 1), []);
    assert.deepEqual(calls[0].data.directory_candidates, [members(input)]);
    const reviewed = await organizeIntegration(config, input, { invoke: fakeModel(input) });
    assert.equal(reviewed.projects.length, 1, 'the model can confirm matching project work from the directory evidence');
  });
});

test('names, conflicting explicit identities, and non-project directories do not create mandatory groups or directory candidates', async t => {
  const samePath = { paths: ['C:\\Work\\Shared'] };
  const virtual = 'C:\\Users\\fixture\\.chatgpt-projects\\g-p-0123456789abcdef0123456789abcdef';
  for (const [label, first, second] of [
    ['different repositories at the same path', { ...samePath, repository: 'github.com/example/one' }, { ...samePath, repository: 'github.com/example/two' }],
    ['different logical identities at the same path', { ...samePath, logical: 'product:one' }, { ...samePath, logical: 'product:two' }],
    ['case-sensitive logical identities', { logical: 'product:Shared' }, { logical: 'product:shared' }],
    ['same repository with contradictory logical identities', { ...samePath, repository: 'github.com/example/shared', logical: 'product:one' }, { ...samePath, repository: 'github.com/example/shared', logical: 'product:two' }],
    ['POSIX case differences', { paths: ['/home/user/Shared'] }, { paths: ['/home/user/shared'] }],
    ['relative directories', { paths: ['shared/project'] }, { paths: ['shared/project'] }],
    ['drive-relative directories', { paths: ['C:shared'] }, { paths: ['c:shared'] }],
    ['drive roots', { paths: ['C:\\'] }, { paths: ['c:/'] }],
    ['POSIX roots', { paths: ['/'] }, { paths: ['/'] }],
    ['UNC share roots', { paths: ['\\\\server\\share'] }, { paths: ['\\\\SERVER\\SHARE\\'] }],
    ['Work storage directories', { paths: [virtual] }, { paths: [virtual.toLowerCase()] }],
    ['repository-labeled external topics without a directory', { repository: 'github.com/example/shared' }, { repository: 'github.com/example/shared' }],
  ]) await t.test(label, async t => {
    const config = await fixture(t), input = await sources(config, first, second), calls = [];
    const result = await organizeIntegration(config, input, { invoke: fakeModel(input, { calls, choose: () => independent(input) }) });
    assert.equal(result.projects.length, 2);
    assert.equal(calls.filter(call => call.type === 'group').length, 1);
    assert.deepEqual(calls[0].data.review_units.map(unit => unit.members).filter(group => group.length > 1), []);
    assert.deepEqual(calls[0].data.directory_candidates, []);
  });
});

test('legacy snapshots with wrongly separate shared identities remain readable and the next refresh repairs their grouping', async t => {
  const config = await fixture(t), repository = 'github.com/example/shared';
  const input = await sources(config, { repository, paths: ['C:\\Work\\Shared'] }, { repository, paths: ['C:\\Work\\Shared'] });
  // Reproduce an old reviewed partition while retaining the exact current
  // source digests and immutable provenance. No real diary files participate.
  const legacyInput = structuredClone(input);
  for (const project of legacyInput.projects) { project.repository = null; project.logical_project_id = null; project.paths = []; }
  const legacy = await organizeIntegration(config, legacyInput, { invoke: fakeModel(legacyInput, { choose: () => independent(legacyInput) }) });
  const oldPublication = await publishIntegration(config, legacy);
  assert.equal((await validateIntegrationTree(config.dataRoot)).projects.length, 2);
  assert.equal((await readIntegrationSnapshot(config)).projects.length, 2);
  const calls = [], repaired = await organizeIntegration(config, input, { invoke: fakeModel(input, { calls }) });
  assert.equal(calls.filter(call => call.type === 'group').length, 0, 'current explicit identity repairs the two legacy groups before model work');
  assert.equal(repaired.projects.length, 1);
  const current = await publishIntegration(config, repaired);
  assert.notEqual(current.version, oldPublication.version);
  const saved = await readIntegrationSnapshot(config);
  assert.equal(saved.projects.length, 1);
  assert.deepEqual(saved.days[0].projects[0].sourceEntries, input.days[0].entries);
  assert.ok(saved.versions.some(version => version.manifest.version === oldPublication.version), 'the old immutable archive remains retained');
});
