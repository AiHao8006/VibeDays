import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { acquireLock, atomicJson, hash, readJson, scriptsRoot, workspaceRoot } from '../../../core/common.mjs';
import { newChangeStamp, withUserDataLock, writePreferencePatch } from '../../../core/preferences.mjs';
import { digest, milestoneTrajectories } from '../backend/evidence.mjs';
import { backfillMilestones, reviewMilestones, validateMilestoneReview } from '../backend/review.mjs';
import { annotateManualMilestoneMaintenance, milestoneFileName, mergeMilestoneDocuments, publicMilestones, readMilestoneDocument, updateManualMilestone, validateMilestoneDocument } from '../backend/store.mjs';
import * as sync from '../backend/sync.mjs';
import { MILESTONES_PROMPT_VERSION, MILESTONES_STRATEGY_VERSION } from '../backend/prompt.mjs';
import { validateGrokOutput } from '../../../processing/model-common.mjs';

const member = 'codex-medal-test/project-one';
function data(count = 2) {
  const days = Array.from({ length: count }, (_, index) => ({ date: new Date(Date.UTC(2026, 8, index + 1)).toISOString().slice(0, 10), entries: [{ member_key: member, project_id: 'project-one', project_name: 'Synthetic project', results: ['Synthetic fixture: completed and tested major capability ' + index], blockers: [], next_steps: ['Plan production release ' + index], coverage: { status: 'complete' }, provisional: false }] }));
  const input = { inputHash: hash(days), projects: [{ member_key: member }], days };
  const integrated = { projects: [{ id: 'canonical-one', name: 'Synthetic project', members: [member] }], projectMap: { members: { [member]: 'canonical-one' } } };
  return { input, integrated };
}
async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'milestones-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { workspaceRoot, scriptsRoot, runtimeRoot: path.join(root, 'runtime'), dataRoot: path.join(root, 'data'), sourceId: 'codex-medal-test', writerId: 'medal-fixture-writer', sourceKind: 'codex', model: 'gpt-6-luna', reasoning: 'high' };
}
const enable = (config, value = true) => withUserDataLock(config, () => writePreferencePatch(config, { milestonesEnabled: value }));
const parse = prompt => JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1));
function answer(prompt, award = () => true) {
  return { result: { assessments: Object.fromEntries(parse(prompt).target_days.map(day => {
    const awarded = award(day), fact = day.facts[0];
    return [day.date, { awarded, title: awarded ? 'Synthetic breakthrough' : '', reason: awarded ? 'Fixture result directly supports this narrow achievement.' : 'Routine progress in this fixture.', evidence: awarded ? [{ fact_id: fact.fact_id, quote: fact.results[0] }] : [] }];
  })) } };
}
const run = (config, sample, invoke) => reviewMilestones(config, sample.input, { integrated: sample.integrated, currentInputReader: async () => sample.input, invoke });

test('fixed date keys bind semantic milestone decisions to host-owned dates and fingerprints', async t => {
  const config = await fixture(t), sample = data(); await enable(config);
  const project = milestoneTrajectories(sample.input, sample.integrated)[0];
  await run(config, sample, async (_, prompt, { schemaPath }) => {
    const request = parse(prompt), schema = await readJson(schemaPath);
    assert.deepEqual(schema.properties.assessments.required, project.days.map(day => day.date));
    assert.equal(schema.properties.assessments.additionalProperties, false);
    assert.deepEqual(schema.$defs.assessment.anyOf[0].required, ['awarded', 'title', 'reason', 'evidence']);
    assert.deepEqual(schema.$defs.assessment.anyOf[1].required, ['awarded', 'reason']);
    assert.ok(schema.$defs.assessment.anyOf.every(branch => !Object.hasOwn(branch.properties, 'date') && !Object.hasOwn(branch.properties, 'fingerprint')));
    assert.ok(request.target_days.every(day => !Object.hasOwn(day, 'fingerprint')));
    const response = answer(prompt, day => day.date === project.days[1].date);
    for (const item of Object.values(response.result.assessments)) if (!item.awarded) { delete item.title; delete item.evidence; }
    response.result.assessments = Object.fromEntries(Object.entries(response.result.assessments).reverse());
    assert.equal(validateGrokOutput(response.result, schema), response.result);
    return response;
  });
  const document = await readMilestoneDocument(config, project);
  assert.deepEqual(document.assessments.map(({ date, fingerprint, awarded }) => ({ date, fingerprint, awarded })), project.days.map((day, index) => ({ date: day.date, fingerprint: day.fingerprint, awarded: index === 1 })));
  assert.equal(document.assessments[0].title, ''); assert.deepEqual(document.assessments[0].evidence, []);
});

test('negative milestone decisions cannot request a title or evidence in the model schema', async () => {
  const template = await readJson(new URL('../schemas/review.schema.json', import.meta.url));
  const schema = { ...template, properties: { assessments: { type: 'object', additionalProperties: false, required: ['2026-09-01'], properties: { '2026-09-01': { $ref: '#/$defs/assessment' } } } } };
  const sample = data(1), targets = milestoneTrajectories(sample.input, sample.integrated)[0].days;
  const decision = { awarded: false, reason: 'Routine fixture work.' }, output = { assessments: { '2026-09-01': decision } };
  assert.equal(validateGrokOutput(output, schema), output);
  const [bound] = validateMilestoneReview(output, targets);
  assert.equal(bound.title, ''); assert.deepEqual(bound.evidence, []); assert.equal(bound.fingerprint, targets[0].fingerprint);
  for (const extra of [{ title: '' }, { evidence: [] }, { fingerprint: targets[0].fingerprint }]) assert.throws(() => validateGrokOutput({ assessments: { '2026-09-01': { ...decision, ...extra } } }, schema), { code: 'GROK_RESULT_SCHEMA_INVALID' });
  assert.throws(() => validateMilestoneReview({ assessments: { '2026-09-01': { ...decision, title: 'Unsupported award' } } }, targets), { code: 'MILESTONES_RESULT_INVALID' });
});

test('manual add/remove and edited diary dates never enter milestone targets or earlier model context', async t => {
  const config = await fixture(t), sample = data(4); await enable(config);
  const dependencies = { readIntegrationSnapshot: async () => ({ ...sample.integrated, currentInput: sample.input, stale: false }), readTimelineDay: async (_, date) => ({ date, projects: [{ project_id: 'canonical-one', project_name: 'Synthetic project' }] }) };
  const choose = async (date, awarded) => updateManualMilestone(config, { date, project_id: 'canonical-one', awarded, revision: (await publicMilestones(config, dependencies)).revision }, dependencies);
  await choose(sample.input.days[0].date, true); await choose(sample.input.days[1].date, false);
  await atomicJson(path.join(config.dataRoot, 'bubble-edits.json'), { schema_version: 1, edits: [{ project_id: 'canonical-one', date: sample.input.days[2].date, summary: 'PRIVATE HUMAN CONTENT', work: [], results: [], blockers: [], next_steps: [], version: newChangeStamp(config) }] });
  const before = await fs.readFile(path.join(config.dataRoot, 'features', 'milestones', milestoneFileName('canonical-one')));
  const report = await run(config, sample, async (_, prompt) => {
    const body = parse(prompt);
    assert.deepEqual(body.target_days.map(day => day.date), [sample.input.days[3].date]);
    assert.deepEqual(body.earlier_context, []);
    assert.equal(body.trajectory_context_complete, false);
    assert.equal(prompt.includes('PRIVATE HUMAN CONTENT'), false);
    for (const day of sample.input.days.slice(0, 3)) assert.equal(prompt.includes(day.entries[0].results[0]), false);
    return answer(prompt);
  });
  assert.equal(report.checked, 1); assert.equal(report.model_calls, 1);
  const document = await readMilestoneDocument(config, { project_id: 'canonical-one' });
  assert.deepEqual(document.manual, JSON.parse(before).manual);
  assert.deepEqual(document.assessments.map(item => item.date), [sample.input.days[3].date]);
});

test('legacy manual choices are annotated without model receipts or change-stamp edits', async t => {
  const config = await fixture(t), sample = data(1); await enable(config);
  await run(config, sample, async (_, prompt) => answer(prompt));
  const project = { project_id: 'canonical-one' }, original = await readMilestoneDocument(config, project);
  const manual = { date: sample.input.days[0].date, awarded: false, title: '', reason: '', version: newChangeStamp(config) };
  const file = path.join(config.dataRoot, 'features', 'milestones', milestoneFileName(project.project_id));
  await atomicJson(file, { ...original, schema_version: 2, manual: [manual] });
  assert.deepEqual(await annotateManualMilestoneMaintenance(config), { annotated: 1 });
  const next = await readMilestoneDocument(config, project);
  assert.equal(next.schema_version, 3); assert.deepEqual(next.assessments, original.assessments);
  assert.deepEqual(next.manual[0].version, manual.version);
  assert.deepEqual(next.manual[0].maintenance, { actor: 'user', fields: ['medal'], operation: 'remove' });
  assert.deepEqual(await annotateManualMilestoneMaintenance(config), { annotated: 0 });
  assert.deepEqual((await run(config, sample, async () => { throw new Error('manual removal must never call a model'); })).model_calls, 0);
});

test('editing diary content preserves an existing valid medal without requesting another assessment', async t => {
  const config = await fixture(t), sample = data(1); await enable(config);
  await run(config, sample, async (_, prompt) => answer(prompt));
  const dependencies = { readIntegrationSnapshot: async () => ({ ...sample.integrated, currentInput: sample.input, stale: false }) };
  const before = await publicMilestones(config, dependencies);
  await atomicJson(path.join(config.dataRoot, 'bubble-edits.json'), { schema_version: 1, edits: [{ project_id: 'canonical-one', date: sample.input.days[0].date, summary: 'Human diary update', work: [], results: [], blockers: [], next_steps: [], version: newChangeStamp(config) }] });
  assert.deepEqual((await publicMilestones(config, dependencies)).marks, before.marks);
  assert.equal((await run(config, sample, async () => { throw new Error('a human diary must not be reassessed'); })).model_calls, 0);
});

test('missing or false shared opt-in never invokes model, prepares it or reads integration', async t => {
  const config = await fixture(t); let calls = 0;
  const options = { invoke: async () => { calls++; }, prepare: async () => { calls++; }, currentInputReader: async () => { calls++; } };
  assert.equal((await reviewMilestones(config, null, options)).state, 'disabled');
  await enable(config, false); assert.equal((await reviewMilestones(config, null, options)).state, 'disabled'); assert.equal(calls, 0);
});

test('explicit backfill respects action/collector locks and releases acquired locks on failure', async t => {
  const config = await fixture(t); await enable(config);
  const actionPath = path.join(config.runtimeRoot, 'data-action.lock'), collectorPath = path.join(config.runtimeRoot, 'collector.lock');
  const action = await acquireLock(config, actionPath, { kind: 'fixture-action' });
  try { await assert.rejects(backfillMilestones(config), { code: 'LOCKED' }); } finally { await action.release(); }
  const collector = await acquireLock(config, collectorPath, { kind: 'fixture-collector' });
  try { await assert.rejects(backfillMilestones(config), { code: 'LOCKED' }); assert.equal(await fs.stat(actionPath).catch(() => null), null); } finally { await collector.release(); }
  await assert.rejects(backfillMilestones(config), { code: 'MILESTONES_CURRENT_INTEGRATION_REQUIRED' });
  for (const file of [actionPath, collectorPath]) assert.equal(await fs.stat(file).catch(() => null), null);
});

test('first-open onboarding permits an evidenced empty diary without inventing a milestone assessment', async t => {
  const config = await fixture(t); await enable(config);
  let models = 0;
  const result = await backfillMilestones(config, { allowEmpty: true, invoke: async () => { models++; throw new Error('Empty published history must not call a model'); } });
  assert.equal(result.state, 'empty');
  assert.equal(result.model_calls, 0); assert.equal(models, 0);
  await assert.rejects(backfillMilestones(config, { allowEmpty: true, currentInputReader: async () => data(1).input }), { code: 'MILESTONES_CURRENT_INTEGRATION_REQUIRED' });
  assert.equal(await readJson(path.join(config.runtimeRoot, 'collector.lock')), null);
  assert.equal(await readJson(path.join(config.runtimeRoot, 'data-action.lock')), null);
});

test('same-project trajectories are chronological, preserve coverage and invalidate changed later evidence only', () => {
  const sample = data(3), original = milestoneTrajectories(sample.input, sample.integrated)[0];
  const changed = structuredClone(sample); changed.input.days[1].entries[0].results.push('Updated result');
  const next = milestoneTrajectories(changed.input, changed.integrated)[0];
  assert.equal(original.days[0].fingerprint, next.days[0].fingerprint);
  assert.notEqual(original.days[1].fingerprint, next.days[1].fingerprint); assert.notEqual(original.days[2].fingerprint, next.days[2].fingerprint);
  changed.input.days.reverse(); assert.deepEqual(milestoneTrajectories(changed.input, changed.integrated)[0].days.map(day => day.date), next.days.map(day => day.date));
  assert.throws(() => milestoneTrajectories(sample.input, {}), { code: 'MILESTONES_INTEGRATION_REQUIRED' });
});

test('awards require exact current-day published results and exactly one decision per requested date', () => {
  const sample = data(), project = milestoneTrajectories(sample.input, sample.integrated)[0], targets = project.days;
  const output = answer('\n' + JSON.stringify({ target_days: targets })).result;
  assert.equal(validateMilestoneReview(output, targets)[0].evidence[0].member_key, member);
  const nextStep = structuredClone(output); nextStep.assessments[targets[0].date].evidence[0].quote = targets[0].facts[0].next_steps[0];
  assert.throws(() => validateMilestoneReview(nextStep, targets), { code: 'MILESTONES_EVIDENCE_INVALID' });
  const earlier = structuredClone(output); earlier.assessments[targets[1].date].evidence[0] = output.assessments[targets[0].date].evidence[0];
  assert.throws(() => validateMilestoneReview(earlier, targets), { code: 'MILESTONES_EVIDENCE_INVALID' });
  const duplicate = structuredClone(output); duplicate.assessments['2099-01-01'] = duplicate.assessments[targets[0].date];
  assert.throws(() => validateMilestoneReview(duplicate, targets), { code: 'MILESTONES_RESULT_INVALID' });
  const empty = structuredClone(output); empty.assessments[targets[0].date].evidence = [];
  assert.throws(() => validateMilestoneReview(empty, targets), { code: 'MILESTONES_RESULT_INVALID' });
  const inflated = structuredClone(output); inflated.assessments[targets[0].date].private_prompt = 'unexpected';
  assert.throws(() => validateMilestoneReview(inflated, targets), { code: 'MILESTONES_RESULT_INVALID' });
});

test('positive and negative assessments cache unchanged inputs; changed trajectory reassesses suffix', async t => {
  const config = await fixture(t), sample = data(3); await enable(config); let calls = 0;
  const invoke = async (_, prompt) => { calls++; return answer(prompt, day => day.date.endsWith('01')); };
  const first = await run(config, sample, invoke); assert.equal(first.checked, 3); assert.equal(first.awarded, 1); assert.equal(calls, 1);
  const second = await run(config, sample, invoke); assert.equal(second.cached, 3); assert.equal(second.model_calls, 0); assert.equal(calls, 1);
  const changed = structuredClone(sample); changed.input.days[1].entries[0].results.push('New evidence'); changed.input.inputHash = hash(changed.input.days);
  const third = await run(config, changed, invoke); assert.equal(third.cached, 1); assert.equal(third.checked, 3); assert.equal(calls, 2);
  const document = await readMilestoneDocument(config, { project_id: 'canonical-one' }); validateMilestoneDocument(document);
  assert.equal(document.assessments.length, 3); assert.equal(document.assessments[0].review.provider, 'synthetic_test');
  assert.ok((await fs.readdir(path.join(config.runtimeRoot, 'features', 'milestones', 'reviews'))).length >= 2);
});

test('an invalid application result retries with trusted precise feedback and preserves the rejected response privately', async t => {
  const config = await fixture(t), sample = data(2); await enable(config); const prompts = [], marker = 'UNTRUSTED_REJECTED_MODEL_INSTRUCTION';
  const result = await run(config, sample, async (_, prompt) => {
    prompts.push(prompt);
    const response = answer(prompt, () => false);
    if (prompts.length === 1) response.result.assessments[parse(prompt).target_days[1].date].title = marker;
    else {
      assert.equal(prompt.includes(marker), false);
      const feedback = JSON.parse(prompt.split('\n').find(line => line.startsWith('{"trusted_validation_feedback":'))).trusted_validation_feedback;
      assert.deepEqual(feedback.failed_validation, { field: 'assessments[1].title', rule: 'empty_string_if_not_awarded', assessment_index: 1, evidence_index: null });
      assert.deepEqual(feedback.required_targets, parse(prompt).target_days.map(({ date }) => ({ date })));
      assert.equal(feedback.attempt, 2); assert.equal(feedback.attempt_total, 3);
    }
    return response;
  });
  assert.equal(result.checked, 2); assert.equal(result.model_calls, 2); assert.equal(prompts.length, 2);
  const directory = path.join(config.runtimeRoot, 'features/milestones/rejections'), files = await fs.readdir(directory); assert.equal(files.length, 1);
  const report = await readJson(path.join(directory, files[0])); assert.equal(Object.values(report.result.assessments)[1].title, marker); assert.equal(report.prompt_hash, hash(prompts[0])); assert.equal(report.result_hash, digest(report.result)); assert.equal(report.receipt_id, null); assert.equal(report.attempt, 1);
  const cached = await run(config, sample, async () => assert.fail('unchanged successful assessment must remain cached'));
  assert.equal(cached.cached, 2); assert.equal(cached.model_calls, 0);
});

test('three invalid responses retain old assessments byte-for-byte and report the exact failed citation field', async t => {
  const config = await fixture(t), sample = data(1); await enable(config); await run(config, sample, async (_, prompt) => answer(prompt));
  const file = path.join(config.dataRoot, 'features/milestones', milestoneFileName('canonical-one')), before = await fs.readFile(file);
  const changed = structuredClone(sample); changed.input.days[0].entries[0].results.push('Changed fixture evidence'); changed.input.inputHash = hash(changed.input.days); let calls = 0;
  await assert.rejects(run(config, changed, async (_, prompt) => {
    calls++; const response = answer(prompt); response.result.assessments[parse(prompt).target_days[0].date].evidence[0].quote = 'Invented quotation'; return response;
  }), error => {
    assert.equal(error.code, 'MILESTONES_EVIDENCE_INVALID'); assert.equal(error.attempts, 3); assert.equal(error.validator.field, 'assessments[0].evidence[0].quote'); assert.equal(error.validator.rule, 'exact_published_result_quote'); assert.ok(error.rejectionReport); return true;
  });
  assert.equal(calls, 3); assert.deepEqual(await fs.readFile(file), before);
  assert.equal((await fs.readdir(path.join(config.runtimeRoot, 'features/milestones/rejections'))).length, 3);
});

test('a receipt bound to the first prompt is rejected for a retry prompt without a third call', async t => {
  const config = await fixture(t), sample = data(1); await enable(config); let calls = 0, firstPromptHash;
  await assert.rejects(run(config, sample, async (_, prompt, { schemaPath }) => {
    calls++; firstPromptHash ??= hash(prompt);
    const id = crypto.randomUUID(), receipt = path.join(config.runtimeRoot, 'receipts', id + '.json');
    // Synthetic execution metadata exercises exact receipt binding only; no model is run.
    await atomicJson(receipt, { id, success: true, source_id: config.sourceId, model: 'gpt-6-luna', reasoning_effort: 'high', provider: 'codex', authentication_verified: true, prompt_sha256: firstPromptHash, schema_hash: hash(await fs.readFile(schemaPath)), prompt_version: MILESTONES_PROMPT_VERSION, strategy_version: MILESTONES_STRATEGY_VERSION });
    const response = answer(prompt); if (calls === 1) response.result.assessments[parse(prompt).target_days[0].date].fingerprint = '0'.repeat(64);
    return { ...response, receipt };
  }), { code: 'MILESTONES_RECEIPT_INVALID' });
  assert.equal(calls, 2); assert.equal((await fs.readdir(path.join(config.runtimeRoot, 'features/milestones/rejections'))).length, 1);
  assert.equal((await readMilestoneDocument(config, { project_id: 'canonical-one' })).assessments.length, 0);
});

test('network, receipt and changed-input failures never trigger an application retry', async t => {
  const config = await fixture(t), sample = data(1); await enable(config); let calls = 0;
  await assert.rejects(run(config, sample, async () => { calls++; throw Object.assign(new Error('fixture offline'), { code: 'FIXTURE_OFFLINE' }); }), { code: 'FIXTURE_OFFLINE' }); assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(run(config, sample, async (_, prompt) => { calls++; return { ...answer(prompt), receipt: path.join(config.runtimeRoot, 'receipts', 'invalid.json') }; }), { code: 'MILESTONES_RECEIPT_INVALID' }); assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(reviewMilestones(config, sample.input, { integrated: sample.integrated, currentInputReader: async () => ({ inputHash: hash('changed') }), invoke: async (_, prompt) => { calls++; const response = answer(prompt); response.result.assessments = []; return response; } }), { code: 'INTEGRATION_INPUT_CHANGED' }); assert.equal(calls, 1);
  assert.equal(await fs.stat(path.join(config.runtimeRoot, 'features/milestones/rejections')).catch(() => null), null);
});

test('retry feedback fits an exact byte budget without losing any milestone evidence', async t => {
  const config = await fixture(t), sample = data(1); await enable(config);
  const transportError = Object.assign(new Error('fixture only'), { code: 'FIXTURE_OFFLINE' });
  let first;
  await assert.rejects(run(config, sample, async (_, prompt) => { first = prompt; throw transportError; }), { code: 'FIXTURE_OFFLINE' });
  const limited = { ...config, maxPromptBytes: Buffer.byteLength(first) }, prompts = [];
  const result = await run(limited, sample, async (_, prompt) => {
    prompts.push(prompt);
    assert.ok(Buffer.byteLength(prompt) <= limited.maxPromptBytes);
    assert.deepEqual(parse(prompt), parse(first));
    const response = answer(prompt);
    if (prompts.length < 3) response.result.assessments[parse(prompt).target_days[0].date].evidence[0].quote = 'Invented quotation';
    return response;
  });
  assert.equal(prompts[0], first);
  assert.equal(new Set(prompts).size, 3);
  assert.equal(result.model_calls, 3);
  assert.equal(result.awarded, 1);
  assert.equal((await fs.readdir(path.join(config.runtimeRoot, 'features/milestones/rejections'))).length, 2);
  assert.equal((await readMilestoneDocument(config, { project_id: 'canonical-one' })).assessments.length, 1);
});

test('model failure and changing input preserve old assessments; stale marks are hidden', async t => {
  const config = await fixture(t), sample = data(); await enable(config); await run(config, sample, async (_, prompt) => answer(prompt));
  const project = { project_id: 'canonical-one' }, original = await readMilestoneDocument(config, project), changed = structuredClone(sample);
  changed.input.days[0].entries[0].results.push('Changed evidence'); changed.input.inputHash = hash(changed.input.days);
  await assert.rejects(run(config, changed, async () => { throw Object.assign(new Error('offline'), { code: 'FIXTURE_OFFLINE' }); }), { code: 'FIXTURE_OFFLINE' });
  assert.deepEqual(await readMilestoneDocument(config, project), original);
  await assert.rejects(reviewMilestones(config, changed.input, { integrated: changed.integrated, currentInputReader: async () => ({ inputHash: hash('concurrent-change') }), invoke: async (_, prompt) => answer(prompt) }), { code: 'INTEGRATION_INPUT_CHANGED' });
  assert.deepEqual(await readMilestoneDocument(config, project), original);
  const result = await publicMilestones(config, { readIntegrationSnapshot: async () => ({ ...changed.integrated, currentInput: changed.input, stale: false }) });
  assert.equal(result.state, 'partial'); assert.equal(result.marks.length, 0);
  const stale = await publicMilestones(config, { readIntegrationSnapshot: async () => ({ stale: true }) }); assert.equal(stale.state, 'integration_unavailable');
});

test('batching stays sequential, <=24 target days and inside prompt budget', async t => {
  const config = await fixture(t), sample = data(30); await enable(config); const batches = []; let active = 0;
  const result = await run(config, sample, async (_, prompt) => {
    assert.equal(active++, 0); const request = parse(prompt); batches.push(request); assert.ok(request.target_days.length <= 24); assert.ok(Buffer.byteLength(prompt) <= config.maxPromptBytes || config.maxPromptBytes === undefined);
    await new Promise(resolve => setImmediate(resolve)); active--; return answer(prompt, () => false);
  });
  assert.equal(result.checked, 30); assert.equal(batches.length, 2); assert.equal(batches[1].earlier_context.length, 24);
});

test('oversized context is explicitly partial, while an oversized target fails without publication', async t => {
  const config = await fixture(t), sample = data(3); await enable(config);
  await run(config, sample, async (_, prompt) => answer(prompt, () => false));
  const changed = structuredClone(sample); changed.input.days[2].entries[0].results.push('Changed target evidence'); changed.input.inputHash = hash(changed.input.days);
  const limited = { ...config, maxPromptBytes: 3000 }; let request;
  await run(limited, changed, async (_, prompt) => { request = parse(prompt); assert.ok(Buffer.byteLength(prompt) <= limited.maxPromptBytes); return answer(prompt, () => false); });
  assert.equal(request.trajectory_context_complete, false);
  const original = await readMilestoneDocument(config, { project_id: 'canonical-one' }), huge = structuredClone(changed);
  huge.input.days[2].entries[0].results = ['x'.repeat(10000)]; huge.input.inputHash = hash(huge.input.days);
  await assert.rejects(run(limited, huge, async () => { throw new Error('must not invoke'); }), { code: 'MILESTONES_PROMPT_EXCEEDS_BUDGET' });
  assert.deepEqual(await readMilestoneDocument(config, { project_id: 'canonical-one' }), original);
});

test('same-name unrelated projects never share evidence; partial/provisional awards preserve boundary', async t => {
  const config = await fixture(t), sample = data(1); await enable(config);
  sample.input.days[0].entries.push({ ...sample.input.days[0].entries[0], member_key: 'other-source/unrelated', results: ['Another project result'] });
  sample.input.days[0].entries[0].coverage.status = 'partial'; sample.input.days[0].entries[0].provisional = true;
  await run(config, sample, async (_, prompt) => { assert.equal(parse(prompt).target_days[0].facts.length, 1); return answer(prompt); });
  const document = await readMilestoneDocument(config, { project_id: 'canonical-one' }); assert.equal(document.assessments[0].coverage, 'partial');
});

test('sync merges dates independently and binds filename to project identity', async t => {
  const config = await fixture(t), sample = data(); await enable(config); await run(config, sample, async (_, prompt) => answer(prompt));
  const document = await readMilestoneDocument(config, { project_id: 'canonical-one' }), newer = structuredClone(document);
  newer.assessments = [newer.assessments[0]]; newer.assessments[0].version.updated_at = '2099-01-01T00:00:00.000Z'; newer.assessments[0].reason = 'A newer fixture review.';
  const merged = mergeMilestoneDocuments(document, newer); assert.equal(merged.assessments.length, 2); assert.equal(merged.assessments[0].reason, newer.assessments[0].reason);
  assert.deepEqual(sync.merge('', newer, document), merged);
  const relative = 'features/milestones/' + milestoneFileName(document.project_id);
  assert.deepEqual(await sync.list(config, config.dataRoot), [relative]); assert.equal(sync.validate(relative, document), document);
  assert.throws(() => sync.validate('features/milestones/' + '0'.repeat(24) + '.json', document), { code: 'MILESTONES_INVALID' });
  await enable(config, false); assert.equal((await publicMilestones(config)).enabled, false); assert.deepEqual(await readMilestoneDocument(config, { project_id: 'canonical-one' }), document);
});

test('OpenAI API reviews retain their receipt provenance through save and sync validation', async t => {
  const config = await fixture(t), sample = data(1);
  config.processing = { backend: 'openai-api', model: 'gpt-6-luna', reasoning: 'high' };
  await enable(config);
  const id = crypto.randomUUID(), receipt = path.join(config.runtimeRoot, 'receipts', id + '.json');
  const report = await run(config, sample, async (_, prompt, { schemaPath }) => {
    await atomicJson(receipt, {
      id, success: true, source_id: config.sourceId, model: 'gpt-6-luna', reasoning_effort: 'high',
      provider: 'openai', authentication_verified: true, prompt_sha256: hash(prompt),
      schema_hash: hash(await fs.readFile(schemaPath)),
      prompt_version: MILESTONES_PROMPT_VERSION, strategy_version: MILESTONES_STRATEGY_VERSION,
    });
    return { ...answer(prompt), receipt };
  });
  assert.equal(report.awarded, 1);
  const document = await readMilestoneDocument(config, { project_id: 'canonical-one' });
  const { provider, authentication_verified, receipt_id } = document.assessments[0].review;
  assert.deepEqual({ provider, authentication_verified, receipt_id }, { provider: 'openai', authentication_verified: true, receipt_id: id });
  assert.equal(sync.validate('features/milestones/' + milestoneFileName(document.project_id), document), document);
});

test('agent-session retries a rejected schema with a distinct request and validates the bound receipt', async t => {
  const initial = await fixture(t), config = { ...initial, processing: { backend: 'agent-session', model: 'grok-4.7', reasoning: 'low' }, model: 'grok-4.7', reasoning: 'low' }, sample = data(1);
  await enable(config);
  const review = () => reviewMilestones(config, sample.input, { integrated: sample.integrated, currentInputReader: async () => sample.input });
  const requestHashes = [];
  for (const valid of [false, true]) {
    let pending;
    await assert.rejects(review(), error => { pending = error; return error.code === 'AGENT_SESSION_REQUIRED'; });
    const request = await readJson(pending.requestPath);
    assert.equal(request.model, 'grok-4.7'); assert.equal(request.reasoning_effort, 'low');
    requestHashes.push(request.prompt_hash);
    await atomicJson(pending.resultPath, { protocol_version: 1, source_id: config.sourceId, operation: request.operation, prompt_hash: request.prompt_hash, schema_hash: request.schema_hash, model: request.model, reasoning_effort: request.reasoning_effort, provenance: { kind: 'agent_session', producer: 'codex', generated_at: new Date().toISOString() }, output: valid ? answer(request.input_prompt).result : {} });
  }
  assert.notEqual(requestHashes[0], requestHashes[1]);
  const result = await review(); assert.equal(result.awarded, 1);
  assert.equal(await fs.stat(path.join(config.runtimeRoot, 'features/milestones/rejections')).catch(() => null), null);
  const document = await readMilestoneDocument(config, { project_id: 'canonical-one' }); assert.equal(document.assessments[0].review.provider, 'agent_session'); assert.equal(document.assessments[0].review.authentication_verified, false); assert.ok(document.assessments[0].review.receipt_id);
});
