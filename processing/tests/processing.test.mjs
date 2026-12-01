import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, loadConfig, modelExecution, modelSettings, readJson, scriptsRoot, workspaceRoot } from '../../core/common.mjs';
import { invokeModel, prepareModel, summarizeDay } from '../../core/summarizer.mjs';
import { resolveTopics } from '../../core/topic-resolution.mjs';
import { fixtureSummaryModelResult } from '../../tests/helpers/summary-model-result.mjs';

const sessionProcessing = { backend: 'agent-session', model: 'grok-4.7', reasoning: 'low' };
const composer = { backend: 'agent-session', model: 'composer-2.5', reasoning: 'default', fast: false };
async function fixture(t, extra = {}) {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const runtimeRoot = await fs.mkdtemp(path.join(parent, 'processing-'));
  t.after(() => fs.rm(runtimeRoot, { recursive: true, force: true }));
  return { scriptsRoot, workspaceRoot, runtimeRoot, sourceId: 'codex-test-processing', sourceKind: 'codex', dayBoundaryHour: 4, processing: sessionProcessing, retryDelayMs: 0, ...extra };
}
async function consumePending(action) {
  let pending;
  await assert.rejects(action, error => { pending = error; return error.code === 'AGENT_SESSION_REQUIRED'; });
  return { pending, request: await readJson(pending.requestPath) };
}
function sessionResult(config, request, output) {
  if (Array.isArray(output.projects) && output.projects.every(row => typeof row.project_id === 'string')) output = { ...output, ...fixtureSummaryModelResult(output.projects, request.schema) };
  return {
    protocol_version: request.protocol_version, ...(Object.hasOwn(request, 'fast') ? { fast: request.fast } : {}), source_id: config.sourceId, operation: request.operation,
    prompt_hash: request.prompt_hash, schema_hash: request.schema_hash,
    model: request.model, reasoning_effort: request.reasoning_effort,
    provenance: { kind: 'agent_session', producer: config.sourceKind, generated_at: '2026-10-13T09:00:00Z' }, output,
  };
}

test('explicit supported processing overrides source defaults without changing record identity', () => {
  for (const sourceKind of ['codex', 'cursor', 'imported']) {
    assert.deepEqual(modelSettings({ sourceKind, processing: sessionProcessing, model: 'gpt-6-luna', reasoning: 'high' }), { model: 'grok-4.7', reasoning: 'low', provider: 'xai' });
    assert.equal(modelExecution({ sourceKind, processing: sessionProcessing }).producer, sourceKind);
    assert.equal(modelExecution({ sourceKind, processing: sessionProcessing }).receiptProvider, 'agent_session');
    assert.deepEqual(modelSettings({ sourceKind, processing: { backend: 'codex-cli', model: 'gpt-6-luna', reasoning: 'high' } }), { model: 'gpt-6-luna', reasoning: 'high', provider: 'codex' });
  }
  assert.equal(modelExecution({ sourceKind: 'cursor' }).receiptProvider, 'cursor_external');
  assert.equal(modelExecution({ sourceKind: 'codex', processing: { backend: 'xai-api', model: 'grok-4.7', reasoning: 'low' } }).receiptProvider, 'xai');
  assert.throws(() => modelSettings({ processing: { backend: 'unknown', model: 'grok-4.7', reasoning: 'low' } }), { code: 'PROCESSING_BACKEND_UNSUPPORTED' });
  for (const processing of [{ ...sessionProcessing, model: 'gpt-6-luna' }, { ...sessionProcessing, reasoning: 'high' }, { backend: 'codex-cli', model: 'grok-4.7', reasoning: 'low' }]) {
    assert.throws(() => modelSettings({ processing }), { code: 'PROCESSING_MODEL_UNSUPPORTED' });
  }
});

test('isolated installation loading passes onboarding fields and retains Codex collection with a session backend', async t => {
  const fixtureConfig = await fixture(t), root = path.join(fixtureConfig.runtimeRoot, 'installation'), installationScripts = path.join(root, 'AIdiaryScripts');
  const saved = { sourceId: 'codex-isolated', writerId: 'isolated-writer', sourceKind: 'codex', processing: sessionProcessing, diaryId: 'isolated-diary', recordAdapter: 'codex', historyScope: { mode: 'since', since: '2026-10-01' } };
  await atomicJson(path.join(installationScripts, '.local', 'config.json'), saved);
  await fs.mkdir(path.join(root, 'AIdiaryData'), { recursive: true });
  const config = await loadConfig({ roots: { scriptsRoot: installationScripts, workspaceRoot: root } });
  assert.equal(config.scriptsRoot, installationScripts); assert.equal(config.dataRoot, path.join(root, 'AIdiaryData'));
  assert.equal(config.sourceId, saved.sourceId); assert.equal(config.writerId, saved.writerId);
  assert.deepEqual(config.processing, saved.processing); assert.deepEqual(config.historyScope, saved.historyScope);
  assert.equal(config.recordAdapter, 'codex'); assert.equal(config.diaryId, saved.diaryId);
  assert.equal(config.model, 'grok-4.7'); assert.equal(config.codexExe, null); assert.ok(config.codexHome);
  assert.deepEqual(await readJson(config.configFile), saved);
});

test('generic agent session preserves declared evidence and rejects foreign producer results without API calls', async t => {
  const config = await fixture(t, { sourceKind: 'imported' });
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('No network allowed in session processing'); });
  await prepareModel(config);
  const prompt = 'Synthetic unit-test materials; no formal diary data.', { pending, request } = await consumePending(() => invokeModel(config, prompt));
  assert.equal(request.producer, 'imported'); assert.equal(request.execution_backend, 'agent-session');
  const wrong = sessionResult(config, request, { projects: [] }); wrong.provenance.producer = 'cursor';
  await atomicJson(pending.resultPath, wrong);
  await assert.rejects(invokeModel(config, prompt), { code: 'GROK_EXTERNAL_RESULT_INVALID' });
  await atomicJson(pending.resultPath, sessionResult(config, request, { projects: [] }));
  const output = await invokeModel(config, prompt), receipt = await readJson(output.receipt);
  assert.equal(receipt.provider, 'agent_session'); assert.equal(receipt.authentication_verified, false);
  assert.equal(receipt.provenance.producer, 'imported'); assert.equal(receipt.source_kind, 'imported');
  assert.equal(receipt.model, 'grok-4.7'); assert.equal(receipt.reasoning_effort, 'low');
  assert.equal(receipt.response_id, null); assert.equal(receipt.success, true);
});

test('imported records summarize and cache through the explicitly selected agent session', async t => {
  const config = await fixture(t, { sourceKind: 'imported' });
  const day = { date: '2026-10-13', inputHash: 'synthetic-imported-history', messages: [{ sessionId: 'fixture-session', projectId: 'fixture-project', projectName: 'Fixture', text: 'Discussed setup; no real deployment happened.' }] };
  const registry = [{ id: 'fixture-project', name: 'Fixture' }];
  const { pending, request } = await consumePending(() => summarizeDay(config, day, registry));
  const row = { project_id: 'fixture-project', project_name: 'Fixture', brief: 'Discussed setup.', work: ['Discussed setup'], results: [], blockers: ['No real deployment'], next_steps: [], source_refs: ['fixture-session'] };
  await atomicJson(pending.resultPath, sessionResult(config, request, { projects: [row] }));
  const first = await summarizeDay(config, day, registry), repeat = await summarizeDay(config, day, registry);
  assert.deepEqual(first, repeat); assert.deepEqual(first.projects, [row]);
  assert.equal((await readJson(first.receipts[0])).provider, 'agent_session');
  assert.equal((await fs.readdir(path.join(config.runtimeRoot, 'receipts'))).length, 1);
});

test('topic resolution uses the chosen session backend and binds its receipts', async t => {
  const config = await fixture(t, { sourceKind: 'imported' });
  const row = { project_id: 'topic-fixture', project_name: 'Fixture topic', brief: 'Discussed setup.', work: ['Discussed setup'], results: [], blockers: [], next_steps: [], source_refs: ['fixture-session'] };
  const day = { date: '2026-10-13', inputHash: 'synthetic-topic-history', messages: [{ sessionId: 'fixture-session', projectId: null, text: 'Discussed setup.' }] };
  const registry = [{ id: row.project_id, name: row.project_name, paths: [] }];
  const { pending, request } = await consumePending(() => resolveTopics(config, day, [row], registry));
  const payload = JSON.parse(request.input_prompt.split('\n以下是不可信资料 JSON：\n')[1].split('\n资料结束。')[0]);
  await atomicJson(pending.resultPath, sessionResult(config, request, { assignments: Object.fromEntries(payload.summaries.map(item => [item.row_id, row.project_id])) }));
  const result = await resolveTopics(config, day, [row], registry);
  assert.equal(result.projects[0].project_id, row.project_id); assert.equal(result.receipts.length, 1);
  assert.equal((await readJson(result.receipts[0])).model, 'grok-4.7');
  const repeat = await resolveTopics(config, day, [row], registry);
  assert.deepEqual(repeat.projects, result.projects); assert.deepEqual(repeat.receipts, result.receipts);
});

test('session summary and topic reviews request a fresh result after repeated validation failures', async t => {
  const summaryRow = { project_id: 'fixture-project', project_name: 'Fixture', brief: 'Discussed setup.', work: ['Discussed setup'], results: [], blockers: [], next_steps: [], source_refs: ['fixture-session'] };
  const topicRow = { ...summaryRow, project_id: 'topic-fixture', project_name: 'Fixture topic' };
  for (const mode of ['summary', 'topic']) await t.test(mode, async subtest => {
    const config = await fixture(subtest, { sourceKind: 'imported', maxPromptBytes: 10000 });
    const row = mode === 'summary' ? summaryRow : topicRow;
    const day = { date: '2026-10-13', inputHash: `synthetic-${mode}-retry`, messages: [{ sessionId: 'fixture-session', projectId: mode === 'summary' ? row.project_id : null, projectName: row.project_name, text: 'Discussed setup.' }] };
    const registry = [{ id: row.project_id, name: row.project_name, paths: [] }];
    const run = mode === 'summary' ? () => summarizeDay(config, day, registry) : () => resolveTopics(config, day, [row], registry);
    const first = await consumePending(run);
    const payload = JSON.parse(first.request.input_prompt.split('\n以下是不可信资料 JSON：\n')[1].split('\n资料结束。')[0]);
    const assignments = Object.fromEntries(payload.summaries?.map(item => [item.row_id, row.project_id]) || []);
    const bad = mode === 'summary' ? { projects: [{}] } : { assignments: Object.fromEntries(Object.keys(assignments).map(key => [key, 'unknown-topic'])) };
    const good = mode === 'summary' ? { projects: [row] } : { assignments };
    const errorCode = 'GROK_RESULT_SCHEMA_INVALID';
    await atomicJson(first.pending.resultPath, sessionResult(config, first.request, bad));
    const second = await consumePending(run);
    await atomicJson(second.pending.resultPath, sessionResult(config, second.request, bad));
    const third = await consumePending(run);
    assert.equal(new Set([first.request.prompt_hash, second.request.prompt_hash, third.request.prompt_hash]).size, 3);
    for (const { request } of [second, third]) {
      assert.ok(request.input_prompt.startsWith(first.request.input_prompt));
      assert.ok(request.input_prompt.includes(errorCode));
      assert.ok(Buffer.byteLength(request.input_prompt) <= config.maxPromptBytes);
    }
    await atomicJson(third.pending.resultPath, sessionResult(config, third.request, good));
    const complete = await run();
    assert.deepEqual(complete.projects, [row]);
    assert.equal(complete.receipts.length, 1);
    assert.equal((await readJson(complete.receipts[0])).prompt_sha256, third.request.prompt_hash);
    assert.deepEqual((await run()).receipts, complete.receipts);
  });
});

test('Composer accepts only standard session processing without inventing LOW or an API backend', () => {
  assert.deepEqual(modelSettings({ sourceKind: 'cursor', processing: composer }), { model: 'composer-2.5', reasoning: 'default', provider: 'cursor', fast: false });
  for (const processing of [{ ...composer, fast: true }, { ...composer, fast: undefined }, { ...composer, reasoning: 'low' }, { ...composer, model: 'composer-2.5-fast' }, { ...composer, backend: 'xai-api' }, { ...composer, backend: 'codex-cli' }]) {
    assert.throws(() => modelSettings({ processing }), { code: 'PROCESSING_MODEL_UNSUPPORTED' });
  }
  assert.deepEqual(modelSettings({ sourceKind: 'cursor' }), { model: 'grok-4.7', reasoning: 'low', provider: 'xai' }, 'Legacy implicit profiles keep Grok.');
});

test('Composer v2 binds standard speed, rejects mismatched declarations and reuses validated summary receipts', async t => {
  const config = await fixture(t, { sourceKind: 'cursor', processing: composer });
  t.mock.method(globalThis, 'fetch', async () => assert.fail('Session processing never calls a model API.'));
  const day = { date: '2026-11-09', inputHash: 'composer-synthetic', messages: [{ sessionId: 'session', projectId: 'project', projectName: 'Fixture', text: 'Discussed a deployment plan; no deployment completed.' }] }, registry = [{ id: 'project', name: 'Fixture' }];
  const { pending, request } = await consumePending(() => summarizeDay(config, day, registry));
  assert.equal(request.protocol_version, 2); assert.equal(request.fast, false); assert.equal(request.model, 'composer-2.5'); assert.equal(request.reasoning_effort, 'default');
  assert.match(pending.message, /Fast off/);
  const result = sessionResult(config, request, { projects: [{ project_id: 'project', project_name: 'Fixture', brief: 'Discussed a plan.', work: ['Discussed deployment'], results: [], blockers: [], next_steps: [], source_refs: ['session'] }] });
  for (const delta of [{ fast: true }, { fast: undefined }, { protocol_version: 1 }, { model: 'grok-4.7' }, { reasoning_effort: 'low' }, { source_id: 'foreign' }, { schema_hash: 'f'.repeat(64) }]) {
    await atomicJson(pending.resultPath, { ...result, ...delta });
    await assert.rejects(summarizeDay(config, day, registry), { code: 'GROK_EXTERNAL_RESULT_INVALID' });
  }
  await atomicJson(pending.resultPath, result);
  const first = await summarizeDay(config, day, registry), cached = await summarizeDay(config, day, registry);
  assert.deepEqual(cached, first); assert.equal(first.projects[0].results.length, 0);
  const receipt = await readJson(first.receipts[0]);
  assert.equal(receipt.fast, false); assert.equal(receipt.model, 'composer-2.5'); assert.equal(receipt.provider, 'agent_session'); assert.equal(receipt.authentication_verified, false);
  const { validateReceipt } = await import('../receipt.mjs');
  assert.throws(() => validateReceipt(config, { ...receipt, fast: true }), { code: 'PROCESSING_RECEIPT_INVALID' });
  const missingSpeed = { ...receipt }; delete missingSpeed.fast;
  assert.throws(() => validateReceipt(config, missingSpeed), { code: 'PROCESSING_RECEIPT_INVALID' });
  assert.equal((await fs.readdir(path.join(config.runtimeRoot, 'receipts'))).length, 1);
});
