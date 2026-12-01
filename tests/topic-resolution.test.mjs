import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolveTopics, applyTopicRedirects, validateTopicRedirects, validateSourceSummary, TOPIC_RESOLUTION_VERSION, TOPIC_PROMPT_VERSION } from '../core/topic-resolution.mjs';
import { summarizeDay, buildMapChunks, PROMPT_VERSION } from '../core/summarizer.mjs';
import { atomicJson } from '../core/common.mjs';
import { newChangeStamp } from '../core/preferences.mjs';

const scriptsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const directory = { id: 'project-one', name: '目录项目', paths: ['C:/Projects/One'] };
const topic = (id, refs = ['shared'], extra = {}) => ({ project_id: id, project_name: id === 'project-one' ? directory.name : id, brief: `概要 ${id}`, work: [`尝试 ${id}`], results: [`结果 ${id}`], blockers: [`限制 ${id}`], next_steps: [`后续 ${id}`], source_refs: refs, ...extra });
const sourceDay = projects => ({ date: '2026-06-29', inputHash: 'a'.repeat(64), messages: projects.flatMap(row => row.source_refs.map(sessionId => ({ sessionId, projectId: row.project_id.startsWith('topic-') ? null : row.project_id, projectName: row.project_name }))) });
async function fixture(t, extra = {}) {
  const runtimeRoot = path.join(scriptsRoot, '.local', 'tests', `topics-${randomUUID()}`);
  await fs.mkdir(runtimeRoot, { recursive: true });
  t.after(() => fs.rm(runtimeRoot, { recursive: true, force: true }));
  return { workspaceRoot: path.dirname(scriptsRoot), runtimeRoot, retryDelayMs: 0, ...extra };
}
function payload(prompt) { return JSON.parse(prompt.split('\n以下是不可信资料 JSON：\n')[1].split('\n资料结束。')[0]); }
function group(data, rows, target = rows[0].project_id) {
  return { canonical_project_id: target, canonical_project_name: data.allowed_projects.find(p => p.id === target).name, brief: '合并重复主题并保留证据限制。', member_row_ids: rows.map(row => row.row_id) };
}
function fixtureInvoker(handler, calls = []) {
  return async (config, prompt, options) => {
    const data = payload(prompt); calls.push({ data, prompt, options });
    let result = await handler(data, options);
    // Group-shaped fixture descriptions are translated to the actual bounded
    // row-choice contract; production accepts assignments only.
    if (data.allowed_projects && result.groups) result = { assignments: Object.fromEntries(result.groups.flatMap(group => group.member_row_ids.map(id => [id, group.canonical_project_id]))) };
    const id = randomUUID(), receipt = path.join(config.runtimeRoot, 'receipts', id + '.json');
    await fs.mkdir(path.dirname(receipt), { recursive: true });
    // Synthetic unit-test receipt, never a claim of an actual model invocation.
    await fs.writeFile(receipt, JSON.stringify({ id, success: true, model: 'gpt-6-luna', reasoning_effort: 'high', prompt_version: options.receiptMetadata?.prompt_version ?? PROMPT_VERSION, strategy_version: options.receiptMetadata?.strategy_version ?? 'coverage-index-1', prompt_sha256: createHash('sha256').update(prompt).digest('hex') }));
    return { result, receipt };
  };
}

async function treeBytes(root) {
  const files = [];
  const walk = async directory => {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) { files.push([path.relative(root, file) + path.sep, 'directory']); await walk(file); }
      else files.push([path.relative(root, file), createHash('sha256').update(await fs.readFile(file)).digest('hex')]);
    }
  };
  await walk(root); return files.sort(([one], [two]) => one.localeCompare(two));
}

test('cache-only topic evidence replays exact mapping and reduction caches without invoking or writing', async t => {
  const config = await fixture(t), rows = [topic('topic-first'), topic('topic-second')], day = sourceDay(rows), calls = [];
  const invoke = fixtureInvoker(data => data.allowed_projects ? { groups: [group(data, data.summaries)] } : { projects: [topic('topic-first')] }, calls);
  const first = await resolveTopics(config, day, rows, [], { invoke }), count = calls.length, before = await treeBytes(config.runtimeRoot);
  const replay = await resolveTopics(config, day, rows, [], { invoke, cacheOnly: true });
  assert.deepEqual(replay.projects, first.projects); assert.deepEqual(replay.receipts, first.receipts); assert.equal(calls.length, count);
  assert.deepEqual(await treeBytes(config.runtimeRoot), before);
  const reduceCache = before.find(([file]) => file.startsWith('summaries' + path.sep) && file.endsWith('.json'))[0];
  await fs.rm(path.join(config.runtimeRoot, reduceCache));
  const missing = await treeBytes(config.runtimeRoot);
  await assert.rejects(resolveTopics(config, day, rows, [], { invoke, cacheOnly: true }), { code: 'SUMMARY_CACHE_EVIDENCE_UNAVAILABLE' });
  assert.equal(calls.length, count); assert.deepEqual(await treeBytes(config.runtimeRoot), missing);
});

test('cache-only topic evidence rejects missing and damaged plans before any model call or write', async t => {
  const config = await fixture(t), rows = [topic('topic-first')], day = sourceDay(rows), calls = [];
  const invoke = fixtureInvoker(data => ({ groups: [group(data, data.summaries)] }), calls);
  await assert.rejects(resolveTopics(config, day, rows, [], { invoke, cacheOnly: true }), { code: 'TOPIC_RESOLUTION_CACHE_MISS' });
  assert.deepEqual(await fs.readdir(config.runtimeRoot), []); assert.equal(calls.length, 0);
  const warm = await resolveTopics(config, day, rows, [], { invoke });
  const receipt = JSON.parse(await fs.readFile(warm.receipts[0], 'utf8'));
  await fs.writeFile(warm.receipts[0], JSON.stringify({ ...receipt, prompt_sha256: '0'.repeat(64) }));
  const before = await treeBytes(config.runtimeRoot), count = calls.length;
  await assert.rejects(resolveTopics(config, day, rows, [], { invoke, cacheOnly: true }), { code: 'TOPIC_RESOLUTION_CACHE_MISS' });
  assert.equal(calls.length, count); assert.deepEqual(await treeBytes(config.runtimeRoot), before);
});

test('cache-only topic compaction forwards the read-only guard to the shared summary reducer', async t => {
  const config = await fixture(t, { maxPromptBytes: 8000 });
  const rows = [topic('topic-first', ['shared'], { work: Array.from({ length: 24 }, (_, index) => `${index} ${'甲'.repeat(350)}`) })];
  await assert.rejects(resolveTopics(config, sourceDay(rows), rows, [], { cacheOnly: true, invoke: async () => assert.fail('cache-only compaction cannot invoke a model') }), { code: 'SUMMARY_CACHE_EVIDENCE_UNAVAILABLE' });
  assert.deepEqual(await fs.readdir(config.runtimeRoot), []);
});

test('human topic identity and diary content remain outside mapping and reduction candidates', async t => {
  const config = await fixture(t); config.dataRoot = path.join(config.runtimeRoot, 'data');
  const protectedRow = topic('topic-human', ['human-session'], { brief: 'HUMAN-OWNED ORIGINAL SUMMARY' }), automatic = topic('topic-automatic', ['automatic-session']);
  const projects = [protectedRow, automatic], day = sourceDay(projects), registry = projects.map(row => ({ id: row.project_id, name: row.project_name, paths: [] }));
  await atomicJson(path.join(config.dataRoot, 'bubble-edits.json'), { schema_version: 1, edits: [{ project_id: protectedRow.project_id, date: day.date, summary: 'PERSONAL HUMAN TEXT', work: [], results: [], blockers: [], next_steps: [], version: newChangeStamp(config) }] });
  let calls = 0;
  const result = await resolveTopics(config, day, projects, registry, { invoke: fixtureInvoker(async data => {
    calls++; assert.deepEqual(data.summaries.map(row => row.project_id), [automatic.project_id]);
    assert.equal(JSON.stringify(data).includes(protectedRow.brief), false);
    assert.equal(data.allowed_projects.some(project => project.id === protectedRow.project_id), false);
    return { groups: [group(data, data.summaries)] };
  }), reduce: async () => { throw new Error('one unprotected topic needs no reduce'); } });
  assert.equal(calls, 1); assert.deepEqual(result.projects.find(row => row.project_id === protectedRow.project_id), protectedRow);
  validateSourceSummary(day, registry, result.projects);
});

test('a human edit during topic mapping prevents the stale merge and aliases from being accepted', async t => {
  const config = await fixture(t); config.dataRoot = path.join(config.runtimeRoot, 'data');
  const projects = [topic('topic-first', ['first-session']), topic('topic-second', ['second-session'])], day = sourceDay(projects), registry = projects.map(row => ({ id: row.project_id, name: row.project_name, paths: [] }));
  const before = structuredClone(registry), edit = { project_id: projects[1].project_id, date: day.date, summary: 'Human edit during an automatic merge', work: [], results: [], blockers: [], next_steps: [], version: newChangeStamp(config) };
  await assert.rejects(resolveTopics(config, day, projects, registry, {
    invoke: fixtureInvoker(async data => {
      await atomicJson(path.join(config.dataRoot, 'bubble-edits.json'), { schema_version: 1, edits: [edit] });
      return { groups: [group(data, data.summaries)] };
    }),
    reduce: async (_, __, ___, rows) => ({ projects: [{ ...rows[0], source_refs: [...new Set(rows.flatMap(row => row.source_refs))] }], receipts: [] }),
  }), { code: 'USER_MAINTENANCE_CHANGED' });
  assert.deepEqual(registry, before, 'no stale topic redirects can reach the caller');
});

test('source validation preserves registry names and still enforces fallback source names, ownership and complete references', () => {
  const fixed = topic('project-one', ['fixed']), input = sourceDay([fixed]);
  input.messages[0].projectName = 'Different native title';
  assert.deepEqual(validateSourceSummary(input, [directory], [fixed]), { projects: [fixed] });
  assert.throws(() => validateSourceSummary(input, [directory], [{ ...fixed, project_name: 'Different native title' }]), { code: 'PROJECT_NAME_CHANGED' });
  assert.throws(() => validateSourceSummary(input, [], [fixed]), { code: 'PROJECT_NAME_CHANGED' });
  assert.deepEqual(validateSourceSummary(input, [], [{ ...fixed, project_name: 'Different native title' }]).projects[0].project_name, 'Different native title');
  assert.throws(() => validateSourceSummary(input, [directory], [{ ...fixed, project_id: 'topic-invented' }]), { code: 'PROJECT_ATTRIBUTION_CHANGED' });
  assert.throws(() => validateSourceSummary(input, [directory], [{ ...fixed, source_refs: ['fabricated'] }]), { code: 'INVENTED_SOURCE_REF' });
  assert.throws(() => validateSourceSummary(input, [directory], []), { code: 'SOURCE_COVERAGE_MISSING' });
});

test('an explicit null registry name remains pending across map and source validation despite stale opaque message metadata', () => {
  const opaque = 'g-p-0123456789abcdef0123456789abcdef', fixed = topic('project-one', ['fixed']);
  const pending = [{ ...directory, name: null, paths: ['C:/Example/.chatgpt-projects/' + opaque] }], input = sourceDay([fixed]);
  input.messages[0] = { ...input.messages[0], projectName: opaque, text: 'Synthetic reasoning research.' };
  assert.equal(buildMapChunks({}, input, pending)[0][0].project_name, null);
  assert.deepEqual(validateSourceSummary(input, pending, [fixed]), { projects: [fixed] });
  assert.throws(() => validateSourceSummary(input, pending, [{ ...fixed, project_name: opaque }]), { code: 'OPAQUE_PROJECT_NAME' });
});

test('synonymous topics are resolved by the model then reduced with every original fact; independent directory stays intact', async t => {
  const config = await fixture(t), calls = [];
  const fixed = topic('project-one', ['fixed']), a = topic('topic-noise'), b = topic('topic-laptop-noise');
  const rows = [fixed, a, b];
  const invoke = fixtureInvoker(data => {
    if (data.allowed_projects) return { groups: [group(data, data.summaries)] };
    assert.equal(data.summaries.length, 2);
    for (const row of [a, b]) {
      assert.ok(data.summaries.some(input => input.brief === row.brief));
      for (const field of ['work', 'results', 'blockers', 'next_steps']) for (const fact of row[field]) assert.ok(data.summaries.some(input => input[field].includes(fact)));
    }
    return { projects: [topic('topic-noise', ['shared'], { brief: '综合排查笔记本噪音。', work: ['综合原先两部分调查。'], results: [...a.results, ...b.results], blockers: [...a.blockers, ...b.blockers], next_steps: [...a.next_steps, ...b.next_steps] })] };
  }, calls);
  const result = await resolveTopics(config, sourceDay(rows), rows, [directory], { invoke });
  assert.deepEqual(result.projects[0], fixed);
  assert.equal(result.projects.length, 2); assert.deepEqual(result.projects[1].source_refs, ['shared']);
  assert.equal(calls.length, 2); assert.equal(result.topicResolution.topic_resolution_receipt_ids.length, 2);
  assert.equal(result.topicResolution.topic_resolution_version, TOPIC_RESOLUTION_VERSION);
  assert.ok(!JSON.stringify(result.topicResolution).includes(config.runtimeRoot));
  assert.equal(calls[0].options.receiptMetadata.prompt_version, TOPIC_PROMPT_VERSION);
});

test('different topics from the same session remain separate and unchanged, without an extra reduce', async t => {
  const config = await fixture(t), rows = [topic('topic-travel'), topic('topic-research')], calls = [];
  const invoke = fixtureInvoker(data => ({ groups: data.summaries.map(row => group(data, [row])) }), calls);
  const result = await resolveTopics(config, sourceDay(rows), rows, [], { invoke });
  assert.deepEqual(result.projects, rows); assert.equal(calls.length, 1);
  assert.deepEqual(result.projects.map(row => row.source_refs), [['shared'], ['shared']]);
});

test('a single orphan topic may reuse an existing topic while retaining all fields', async t => {
  const config = await fixture(t), rows = [topic('topic-new')], calls = [];
  const registry = [{ id: 'topic-existing', name: '稳定主题', paths: [] }];
  const invoke = fixtureInvoker(data => ({ groups: [group(data, data.summaries, 'topic-existing')] }), calls);
  const result = await resolveTopics(config, sourceDay(rows), rows, registry, { invoke });
  assert.deepEqual(result.projects[0], { ...rows[0], project_id: 'topic-existing', project_name: '稳定主题' });
  assert.equal(calls.length, 1);
});

test('fixed-directory-only days perform no topic model invocation', async t => {
  const config = await fixture(t), rows = [topic('project-one', ['fixed'])];
  const result = await resolveTopics(config, sourceDay(rows), rows, [directory], { invoke: async () => { throw new Error('unexpected model call'); } });
  assert.deepEqual(result.projects, rows); assert.equal(result.topicResolution, null);
});

test('schema leaves fixed directory, redirect, names and canonical ordering outside model authority', async t => {
  const config = await fixture(t), calls = [];
  const registry = [directory, { id: 'topic-earlier', name: 'Earlier topic', paths: [] }, { id: 'topic-later', name: 'Later topic', paths: [] }, { id: 'topic-alias', name: 'Alias topic', paths: [], topic_redirect: 'topic-earlier' }];
  const rows = [topic(directory.id, ['fixed']), topic('topic-alias', ['alias'], { project_name: 'Alias topic' }), topic('topic-later', ['later'], { project_name: 'Later topic' }), topic('topic-earlier', ['earlier'], { project_name: 'Earlier topic' })];
  const invoke = fixtureInvoker(async (data, options) => {
    if (!data.allowed_projects) return { projects: [{ ...rows[3], source_refs: ['alias', 'later', 'earlier'] }] };
    const schema = JSON.parse(await fs.readFile(options.schemaPath, 'utf8'));
    assert.deepEqual(data.summaries.map(row => row.project_id), ['topic-later']);
    assert.deepEqual(Object.keys(schema.properties.assignments.properties), data.required_row_ids);
    assert.deepEqual(schema.required, ['assignments']);
    assert.ok(data.summaries.every(row => !row.allowed_target_ids.includes('topic-alias')));
    return { assignments: Object.fromEntries(data.summaries.map(row => [row.row_id, 'topic-earlier'])) };
  }, calls);
  const result = await resolveTopics(config, sourceDay(rows), rows, registry, { invoke });
  assert.deepEqual(result.projects[0], rows[0]);
  assert.equal(result.projects[1].project_id, 'topic-earlier');
  assert.equal(result.projects[1].project_name, 'Earlier topic');
  assert.equal(calls.filter(call => call.data.allowed_projects).length, 1);
});

test('external topic rows have no directory targets in their row-specific schema', async t => {
  const config = await fixture(t), rows = [topic('topic-first', ['outside'])], day = { ...sourceDay(rows), external_refs: ['outside'] };
  const result = await resolveTopics(config, day, rows, [directory], { invoke: fixtureInvoker(async (data, { schemaPath }) => {
    const schema = JSON.parse(await fs.readFile(schemaPath, 'utf8'));
    assert.equal(data.allowed_projects.some(project => project.id === directory.id), false);
    assert.deepEqual(schema.properties.assignments.properties[data.summaries[0].row_id].enum, ['topic-first']);
    return { assignments: { [data.summaries[0].row_id]: 'topic-first' } };
  }) });
  assert.deepEqual(result.projects, rows);
});

test('topic resolution and final reduction retain the conversation language under an English UI', async t => {
  const config = await fixture(t, { uiLanguage: 'en' }), calls = [];
  const rows = ['topic-japanese-one','topic-japanese-two'].map(id => topic(id, ['ja-session'], { project_name: id, brief: '日本語で設定の問題を調査しました。', work: ['設定の問題を調査しました。'], results: [], blockers: [], next_steps: [] }));
  const day = { ...sourceDay(rows), messages: [{ sessionId: 'ja-session', role: 'user', projectId: null, text: 'この設定の問題を調査して日本語でまとめてください。' }] };
  const invoke = fixtureInvoker(data => {
    assert.ok(data.content_languages.project_languages.every(item => item.language === 'ja' && item.source === 'user'));
    if (data.allowed_projects) return { groups: [{ ...group(data, data.summaries), brief: '日本語で設定を調査しました。' }] };
    return { projects: [{ ...rows[0], source_refs: ['ja-session'] }] };
  }, calls);
  const result = await resolveTopics(config, day, rows, [], { invoke });
  assert.equal(calls.length, 2); assert.equal(result.projects[0].brief, rows[0].brief);
  assert.equal(result.projects[0].project_name, rows[0].project_name);
  assert.equal(result.topicResolution.topic_resolution_version, TOPIC_RESOLUTION_VERSION);
});

test('missing or unknown row choices, forbidden targets and extra host-owned fields are rejected', async t => {
  for (const variant of ['missing', 'unknown-row', 'unknown-target', 'rename', 'move']) {
    const config = await fixture(t), rows = [topic('project-one', ['fixed']), topic('topic-first'), topic('topic-second')];
    const invoke = fixtureInvoker(data => {
      const assignments = Object.fromEntries(data.summaries.map(row => [row.row_id, row.project_id]));
      if (variant === 'missing') delete assignments[data.summaries[0].row_id];
      if (variant === 'unknown-row') assignments['row-invented'] = 'topic-first';
      if (variant === 'unknown-target') assignments[data.summaries[0].row_id] = 'topic-invented';
      if (variant === 'move') assignments[data.fixed_summaries[0].row_id] = 'topic-existing';
      return { assignments, ...(variant === 'rename' ? { canonical_project_name: '改名目录' } : {}) };
    });
    await assert.rejects(resolveTopics(config, sourceDay(rows), rows, [directory, { id: 'topic-existing', name: '已知主题', paths: [] }], { invoke }), /COVERAGE|UNKNOWN|SCHEMA/);
    assert.deepEqual((await fs.readdir(path.join(config.runtimeRoot, 'topic-resolution')).catch(() => [])).filter(name => name !== 'schemas'), [], variant);
  }
});

test('a saved complete mapping resumes after failed reduction and both stages reuse verified caches', async t => {
  const config = await fixture(t), rows = [topic('topic-first'), topic('topic-second')], calls = [];
  let broken = true;
  const invoke = fixtureInvoker(data => {
    if (data.allowed_projects) return { groups: [group(data, data.summaries)] };
    if (broken) throw Object.assign(new Error('offline authentication fixture'), { category: 'authentication' });
    return { projects: [topic('topic-first', ['shared'], { brief: '完成归并。' })] };
  }, calls);
  await assert.rejects(resolveTopics(config, sourceDay(rows), rows, [], { invoke }), /offline authentication/);
  broken = false; const progress = [];
  const result = await resolveTopics(config, sourceDay(rows), rows, [], { invoke, onProgress: update => progress.push(update) });
  assert.equal(calls.filter(call => call.data.allowed_projects).length, 1);
  assert.ok(progress.some(update => update.phase === 'resolving_topics' && update.cached));
  assert.equal(result.topicResolution.topic_resolution_receipt_ids.length, 2);
  const count = calls.length;
  await resolveTopics(config, sourceDay(rows), rows, [], { invoke });
  assert.equal(calls.length, count);
});

test('the reducer receives all large merged fields and briefs rather than a truncated joined row', async t => {
  const config = await fixture(t), calls = [];
  const facts = label => Array.from({ length: 24 }, (_, index) => `${label}-${index} ${'材料'.repeat(180)}`);
  const rows = [topic('topic-first', ['shared'], { work: facts('first') }), topic('topic-second', ['shared'], { work: facts('second') })];
  const supplied = [];
  const invoke = fixtureInvoker(data => {
    if (data.allowed_projects) return { groups: [group(data, data.summaries)] };
    supplied.push(...data.summaries);
    return { projects: [topic('topic-first', ['shared'], { work: ['模型概括全部输入材料。'] })] };
  }, calls);
  const result = await resolveTopics(config, sourceDay(rows), rows, [], { invoke });
  for (const row of rows) {
    assert.ok(supplied.some(input => input.brief === row.brief));
    for (const fact of row.work) assert.ok(supplied.some(input => input.work.includes(fact)));
  }
  assert.ok(result.projects[0].work.length <= 24);
  assert.ok(calls.every(call => Buffer.byteLength(call.prompt, 'utf8') <= 131072));
});

test('a reducer cannot remove a distinct group even when its sessions are represented elsewhere', async t => {
  const config = await fixture(t), rows = [topic('topic-one'), topic('topic-two'), topic('topic-distinct')];
  const invoke = fixtureInvoker(data => ({ groups: [group(data, data.summaries.slice(0, 2)), group(data, [data.summaries[2]])] }));
  const reduce = async () => ({ projects: [], receipts: [] });
  await assert.rejects(resolveTopics(config, sourceDay(rows), rows, [], { invoke, reduce }), /INVALID_PROJECT_SCHEMA|CANONICAL_GROUP|SOURCE_COVERAGE/);
});

test('successful synonym evidence canonicalizes a single alias on another day without another reduce', async t => {
  const config = await fixture(t), rows = [topic('topic-noise'), topic('topic-laptop-noise')], calls = [];
  const invoke = fixtureInvoker(data => data.allowed_projects ? { groups: [group(data, data.summaries)] } : { projects: [topic('topic-noise')] }, calls);
  const first = await resolveTopics(config, sourceDay(rows), rows, [], { invoke });
  const registry = [{ id: 'topic-noise', name: 'topic-noise', paths: [] }];
  applyTopicRedirects(registry, first.topicResolution.topic_resolution_aliases, { date: '2026-06-29', receipt_ids: first.topicResolution.topic_resolution_receipt_ids });
  assert.equal(registry.find(project => project.id === 'topic-laptop-noise').topic_redirect, 'topic-noise');
  const later = [rows[1]], next = { ...sourceDay(later), date: '2026-06-30', inputHash: 'b'.repeat(64) };
  const laterCalls = [];
  const laterInvoke = fixtureInvoker(() => assert.fail('an already verified alias has no model decision'), laterCalls);
  const result = await resolveTopics(config, next, later, registry, { invoke: laterInvoke });
  assert.deepEqual(result.projects[0], { ...later[0], project_id: 'topic-noise', project_name: 'topic-noise' });
  assert.equal(laterCalls.length, 0);
});

test('verified alias hints outrank registry ordering and a new synonym inherits the canonical identity', async t => {
  const config = await fixture(t);
  const registry = [
    { id: 'topic-earlier', name: 'topic-earlier', paths: [] },
    { id: 'topic-canonical', name: 'topic-canonical', paths: [] },
    { id: 'topic-alias', name: 'topic-alias', paths: [], topic_redirect: 'topic-canonical' },
  ];
  const rows = [topic('topic-alias'), topic('topic-canonical'), topic('topic-earlier')];
  const invoke = fixtureInvoker(data => data.allowed_projects ? { groups: [group(data, data.summaries, 'topic-canonical')] } : { projects: [topic('topic-canonical')] });
  const result = await resolveTopics(config, sourceDay(rows), rows, registry, { invoke });
  assert.equal(result.projects[0].project_id, 'topic-canonical');
  assert.deepEqual(result.topicResolution.topic_resolution_aliases.map(alias => [alias.alias_id, alias.canonical_id]), [['topic-earlier', 'topic-canonical']]);

  const chain = [
    { id: 'topic-last', name: 'topic-last', paths: [] },
    { id: 'topic-canonical', name: 'topic-canonical', paths: [], topic_redirect: 'topic-last' },
    { id: 'topic-alias', name: 'topic-alias', paths: [], topic_redirect: 'topic-canonical' },
  ];
  const newer = [topic('topic-alias'), topic('topic-new-name')];
  const nextInvoke = fixtureInvoker(data => data.allowed_projects ? { groups: [group(data, data.summaries, 'topic-last')] } : { projects: [topic('topic-last')] });
  const next = await resolveTopics(config, { ...sourceDay(newer), date: '2026-06-30' }, newer, chain, { invoke: nextInvoke });
  assert.equal(next.topicResolution.topic_resolution_aliases[0].alias_id, 'topic-new-name');
  assert.ok(next.topicResolution.topic_resolution_aliases[0].member_topic_ids.includes('topic-last'));
  applyTopicRedirects(chain, next.topicResolution.topic_resolution_aliases, { date: '2026-06-30' });
  assert.equal(validateTopicRedirects(chain).get('topic-new-name'), 'topic-last');
});

test('verified canonical topic rows stay fixed together with their aliases instead of entering reclassification', async t => {
  const config = await fixture(t), calls = [];
  const registry = [
    { id: 'topic-earlier', name: 'topic-earlier', paths: [] },
    { id: 'topic-canonical', name: 'topic-canonical', paths: [] },
    { id: 'topic-alias', name: 'topic-alias', paths: [], topic_redirect: 'topic-canonical' },
  ];
  const rows = [topic('topic-alias', ['alias']), topic('topic-canonical', ['canonical']), topic('topic-earlier', ['independent'])];
  const invoke = fixtureInvoker(async (data, { schemaPath }) => {
    if (!data.allowed_projects) return { projects: [{ ...rows[1], source_refs: ['alias', 'canonical'] }] };
    const schema = JSON.parse(await fs.readFile(schemaPath, 'utf8'));
    assert.deepEqual(data.summaries.map(row => row.project_id), ['topic-earlier']);
    assert.deepEqual(data.fixed_summaries.map(row => row.fixed_target_id), ['topic-canonical', 'topic-canonical']);
    assert.deepEqual(Object.keys(schema.properties.assignments.properties), [data.summaries[0].row_id]);
    return { assignments: { [data.summaries[0].row_id]: 'topic-earlier' } };
  }, calls);
  const result = await resolveTopics(config, sourceDay(rows), rows, registry, { invoke });
  assert.deepEqual(result.projects.map(row => row.project_id), ['topic-canonical', 'topic-earlier']);
  assert.deepEqual(result.projects[0].source_refs, ['alias', 'canonical']);
  assert.deepEqual(result.topicResolution.topic_resolution_aliases, []);
  assert.equal(calls.filter(call => call.data.allowed_projects).length, 1);
});

test('directory classifications, single-topic reclassification and unclassified rows never create global aliases', async t => {
  const config = await fixture(t);
  const rows = [topic('topic-context')];
  const classified = await resolveTopics(config, sourceDay(rows), rows, [directory], { invoke: fixtureInvoker(data => ({ groups: [group(data, data.summaries, directory.id)] })) });
  assert.deepEqual(classified.topicResolution.topic_resolution_aliases, []);
  const known = [{ id: 'topic-existing', name: '已知主题', paths: [] }];
  const reused = await resolveTopics(config, { ...sourceDay(rows), date: '2026-06-30' }, rows, known, { invoke: fixtureInvoker(data => ({ groups: [group(data, data.summaries, 'topic-existing')] })) });
  assert.deepEqual(reused.topicResolution.topic_resolution_aliases, []);
  const mixed = [topic('topic-unclassified'), topic('topic-known')];
  const merged = await resolveTopics(config, { ...sourceDay(mixed), date: '2026-07-01' }, mixed, [], { invoke: fixtureInvoker(data => data.allowed_projects ? { groups: [group(data, data.summaries, 'topic-known')] } : { projects: [topic('topic-known')] }) });
  assert.deepEqual(merged.topicResolution.topic_resolution_aliases, []);
});

test('redirect validation rejects cycles, missing targets, directory aliases and unclassified aliases without mutation', () => {
  for (const registry of [
    [{ id: 'topic-a', name: 'A', paths: [], topic_redirect: 'topic-missing' }],
    [{ id: 'topic-a', name: 'A', paths: [], topic_redirect: 'topic-b' }, { id: 'topic-b', name: 'B', paths: [], topic_redirect: 'topic-a' }],
    [{ ...directory, topic_redirect: 'topic-a' }, { id: 'topic-a', name: 'A', paths: [] }],
    [{ id: 'topic-unclassified', name: '未归类', paths: [], topic_redirect: 'topic-a' }, { id: 'topic-a', name: 'A', paths: [] }],
  ]) {
    const before = structuredClone(registry);
    assert.throws(() => validateTopicRedirects(registry), /REDIRECT/); assert.deepEqual(registry, before);
  }
});

test('registry redirect metadata leaves the original raw map prompt and fingerprint cache unchanged', async t => {
  const config = await fixture(t), calls = [];
  const registry = [{ id: 'topic-canonical', name: 'topic-canonical', paths: [] }, { id: 'topic-alias', name: 'topic-alias', paths: [] }];
  const item = { date: '2026-06-29', inputHash: 'fingerprint', messages: [{ id: 'm1', sessionId: 'shared', text: '讨论笔记本噪音。', timestamp: '2026-06-29T00:00:00Z', role: 'user', projectId: null, projectName: null }] };
  const invoke = fixtureInvoker(() => ({ projects: [topic('topic-alias')] }), calls);
  const first = await summarizeDay(config, item, registry, { invoke }); assert.equal(calls.length, 1);
  applyTopicRedirects(registry, [{ alias_id: 'topic-alias', alias_name: 'topic-alias', canonical_id: 'topic-canonical', canonical_name: 'topic-canonical', member_topic_ids: ['topic-alias', 'topic-canonical'] }], { date: item.date });
  const again = await summarizeDay(config, item, registry, { invoke });
  assert.equal(calls.length, 1); assert.equal(again.projects[0].project_id, first.projects[0].project_id);
  assert.match(again.projects[0].project_id, /^topic-session-[0-9a-f]{24}$/);
});

test('missing and damaged reduce receipts become cache misses while the valid topic plan remains reusable', async t => {
  const config = await fixture(t), rows = [topic('topic-first'), topic('topic-second')], calls = [];
  const invoke = fixtureInvoker(data => data.allowed_projects ? { groups: [group(data, data.summaries)] } : { projects: [topic('topic-first')] }, calls);
  await resolveTopics(config, sourceDay(rows), rows, [], { invoke });
  const stageDir = path.join(config.runtimeRoot, 'summaries', '2026-06-29'), files = await fs.readdir(stageDir), cacheFile = path.join(stageDir, files[0]);
  let cached = JSON.parse(await fs.readFile(cacheFile, 'utf8'));
  await fs.rm(cached.receipt);
  await resolveTopics(config, sourceDay(rows), rows, [], { invoke });
  assert.equal(calls.filter(call => call.data.allowed_projects).length, 1); assert.equal(calls.filter(call => !call.data.allowed_projects).length, 2);
  cached = JSON.parse(await fs.readFile(cacheFile, 'utf8'));
  const receipt = JSON.parse(await fs.readFile(cached.receipt, 'utf8')); receipt.prompt_sha256 = '0'.repeat(64);
  await fs.writeFile(cached.receipt, JSON.stringify(receipt));
  await resolveTopics(config, sourceDay(rows), rows, [], { invoke });
  assert.equal(calls.filter(call => call.data.allowed_projects).length, 1); assert.equal(calls.filter(call => !call.data.allowed_projects).length, 3);
});

test('topic budgeting reserves retry feedback and compacts complete rows instead of clipping material', async t => {
  const config = await fixture(t, { maxPromptBytes: 8000 }), calls = [], rows = [topic('topic-first', ['shared'], { work: Array.from({ length: 24 }, (_, index) => `${index} ${'甲'.repeat(350)}`) })];
  let compactCalls = 0, attempts = 0;
  const reduce = async (_, __, ___, materials) => { compactCalls++; assert.deepEqual(materials, rows); return { projects: [topic('topic-first')], receipts: [] }; };
  const invoke = fixtureInvoker(data => ++attempts === 1 ? { groups: [] } : { groups: [group(data, data.summaries)] }, calls);
  await resolveTopics(config, sourceDay(rows), rows, [], { invoke, reduce });
  assert.equal(compactCalls, 1); assert.equal(calls.length, 2);
  assert.ok(calls.every(call => Buffer.byteLength(call.prompt, 'utf8') <= config.maxPromptBytes));
  assert.ok(calls[1].prompt.includes('上次结果未通过验证'));
});
