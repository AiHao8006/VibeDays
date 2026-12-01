import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicJson, hash, readJson, scriptsRoot, workspaceRoot, modelExecution, modelSettings } from '../../../core/common.mjs';
import { withUserDataLock, writePreferencePatch } from '../../../core/preferences.mjs';
import { publicTodos, readTodos, todoEntryHash, updateTodos } from '../backend/store.mjs';
import { backfillTodos, reviewTodos, todoReviewFacts, validateTodoReview } from '../backend/review.mjs';
import { validate as validateSyncedTodo } from '../backend/sync.mjs';
import { sharedProjectKey } from '../../../core/timeline.mjs';
import { runRefresh } from '../../../core/workflow.mjs';
import todoFeature from '../index.mjs';
import { validateGrokOutput } from '../../../processing/model-common.mjs';

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'todo-review-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { workspaceRoot, scriptsRoot, runtimeRoot: path.join(root, 'runtime'), dataRoot: path.join(root, 'data'), sourceId: 'codex-todo-test', writerId: 'todo-test-writer', sourceKind: 'codex', model: 'gpt-6-luna', reasoning: 'high' };
}
const sourceProject = { member_key: 'codex-todo-test/project-one', source_id: 'codex-todo-test', project_id: 'project-one', name: 'AI Diary' };
const sourceRow = { member_key: sourceProject.member_key, source_id: sourceProject.source_id, project_id: 'project-one', project_name: 'AI Diary', brief: 'Synthetic test fixture', work: ['Added export support'], results: ['Export support implemented and verified in the fixture.'], blockers: [], next_steps: ['Plan a production release'], coverage: { status: 'complete' }, provisional: false };
const integration = { projectMap: { schema_version: 1, members: { [sourceProject.member_key]: 'canonical-one' } } };
const input = { inputHash: hash('synthetic-todo-evidence'), projects: [sourceProject], days: [{ date: '2026-10-14', entries: [sourceRow] }], sources: [] };
async function enable(config) { await withUserDataLock(config, () => writePreferencePatch(config, { todoEnabled: true })); }
async function add(config, entries) {
  const current = await publicTodos(config, '2026-10-14');
  return updateTodos(config, { date: current.date, revision: current.revision, operations: entries.map(entry => ({ type: 'upsert', entry: { project_id: 'canonical-one', project_name: 'AI Diary', ...entry } })) });
}
const requestData = prompt => JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1));
function fakeReview(prompt, completed = true) {
  const request = requestData(prompt), first = request.facts[0];
  return { result: { completed, reason: completed ? 'Supported by a published result.' : 'Production release is only planned.', evidence: completed ? [{ fact_id: first.fact_id, quote: first.results[0] }] : [] } };
}

function receiptInvoker(calls, answer = prompt => fakeReview(prompt, false)) {
  return async (config, prompt, options) => {
    calls.push(prompt);
    const response = await answer(prompt, calls.length), id = randomUUID(), execution = modelExecution(config), selected = modelSettings(config);
    const receipt = path.join(config.runtimeRoot, 'receipts', id + '.json');
    // Authentic-format metadata fixture; no live model/authentication is claimed.
    await atomicJson(receipt, { id, source_id: config.sourceId, source_kind: config.sourceKind, success: true, provider: execution.receiptProvider, authentication_verified: execution.authenticationVerified, model: selected.model, reasoning_effort: selected.reasoning, prompt_sha256: hash(prompt), schema_hash: hash(await fs.readFile(options.schemaPath)), ...options.receiptMetadata, fixture_only: true });
    return { ...response, receipt };
  };
}

test('the model controls only the todo decision while the host binds its current entry revision', async t => {
  const config = await fixture(t); await enable(config); await add(config, [{ id: 'task', text: 'Implement export support' }]);
  const entry = (await readTodos(config, '2026-10-14')).entries[0]; let applied;
  const result = await reviewTodos(config, input, {
    integrated: integration, currentInputReader: async () => input,
    invoke: async (_, prompt, { schemaPath }) => {
      const schema = await readJson(schemaPath), todo = requestData(prompt).todo;
      assert.deepEqual(schema.required, ['decision']);
      assert.deepEqual(schema.$defs.decision.anyOf[1].required, ['completed', 'reason']);
      assert.equal(Object.hasOwn(schema.properties, 'entry_hash'), false);
      assert.equal(Object.hasOwn(todo, 'entry_hash'), false);
      const response = fakeReview(prompt);
      assert.deepEqual(Object.keys(response.result).sort(), ['completed', 'evidence', 'reason']);
      const output = { decision: response.result };
      assert.equal(validateGrokOutput(output, schema), output);
      return { result: output };
    },
    applyTodoReview: async (_, decisions) => { applied = decisions[0]; return { completed: 1, skipped: 0 }; },
  });
  assert.equal(result.completed, 1); assert.equal(applied.entry_hash, todoEntryHash(entry));
  assert.equal(applied.id, entry.id); assert.equal(applied.date, '2026-10-14');
});

test('an incomplete todo decision has no model evidence field and retains a host-owned empty list', async () => {
  const schema = await readJson(new URL('../schemas/todo-review.schema.json', import.meta.url));
  const decision = { completed: false, reason: 'Published facts do not prove completion.' };
  assert.equal(validateGrokOutput({ decision }, schema).decision, decision);
  assert.deepEqual(validateTodoReview({ decision }, {}, []), []);
  assert.deepEqual(validateTodoReview({ ...decision, evidence: [] }, {}, []), [], 'legacy explicit empty evidence stays readable');
  for (const extra of [{ evidence: [] }, { entry_hash: '0'.repeat(64) }]) assert.throws(() => validateGrokOutput({ decision: { ...decision, ...extra } }, schema), { code: 'GROK_RESULT_SCHEMA_INVALID' });
  assert.throws(() => validateTodoReview({ ...decision, evidence: [{ fact_id: 'unknown', quote: 'unsupported' }] }, {}, []), { code: 'TODO_REVIEW_EVIDENCE_REQUIRED' });
  assert.throws(() => validateGrokOutput({ decision: { completed: true, reason: 'unsupported' } }, schema), { code: 'GROK_RESULT_SCHEMA_INVALID' });
});

test('unchanged incomplete todos reuse bound successful receipts without another model or report', async t => {
  const config = await fixture(t); await enable(config); await add(config, [{ id: 'task', text: 'Release to production' }]);
  const calls = [], invoke = receiptInvoker(calls), options = { integrated: integration, currentInputReader: async () => input, invoke };
  const first = await reviewTodos(config, input, options), bytes = await fs.readFile(path.join(config.dataRoot, 'todos', '2026-10-14.json'));
  const reports = await fs.readdir(path.join(config.runtimeRoot, 'todo-reviews'));
  assert.deepEqual(await reviewTodos(config, input, options), first); assert.equal(calls.length, 1);
  assert.deepEqual(await fs.readdir(path.join(config.runtimeRoot, 'todo-reviews')), reports);
  assert.deepEqual(await fs.readFile(path.join(config.dataRoot, 'todos', '2026-10-14.json')), bytes);
  await reviewTodos(config, { ...input, inputHash: hash('unrelated-source-change') }, options);
  assert.equal(calls.length, 1, 'unrelated global input cannot invalidate identical project evidence');
});

test('todo edits, project scope, relevant evidence and selected backend each invalidate decision reuse', async t => {
  const config = await fixture(t); await enable(config); await add(config, [{ id: 'task', text: 'Release to production' }]);
  const calls = [], invoke = receiptInvoker(calls), options = { integrated: integration, currentInputReader: async () => input, invoke };
  await reviewTodos(config, input, options);
  await add(config, [{ id: 'task', text: 'Release to production after review' }]); await reviewTodos(config, input, options); assert.equal(calls.length, 2);
  const extra = { ...sourceProject, member_key: 'second-source/no-results', source_id: 'second-source', project_id: 'no-results' };
  const widened = { ...input, projects: [...input.projects, extra] }, bound = { projectMap: { members: { ...integration.projectMap.members, [extra.member_key]: 'canonical-one' } } };
  await reviewTodos(config, widened, { ...options, integrated: bound }); assert.equal(calls.length, 3, 'a changed member scope is not interchangeable even without new result text');
  const changed = { ...widened, days: [{ ...input.days[0], entries: [{ ...sourceRow, results: [...sourceRow.results, 'A new review result.'] }] }] };
  await reviewTodos(config, changed, { ...options, integrated: bound }); assert.equal(calls.length, 4);
  const other = { ...config, processing: { backend: 'agent-session', model: 'grok-4.7', reasoning: 'low' }, model: 'grok-4.7', reasoning: 'low' };
  await reviewTodos(other, changed, { ...options, integrated: bound }); assert.equal(calls.length, 5);
});

test('missing or mismatched receipt proof and invalid cached result require fresh review', async t => {
  const config = await fixture(t); await enable(config); await add(config, [{ id: 'task', text: 'Release to production' }]);
  const calls = [], options = { integrated: integration, invoke: receiptInvoker(calls) };
  const run = () => reviewTodos(config, input, options), cacheFile = async () => path.join(config.runtimeRoot, 'todo-review-cache', (await fs.readdir(path.join(config.runtimeRoot, 'todo-review-cache')))[0]);
  await run(); let saved = await readJson(await cacheFile());
  await fs.rm(path.join(config.runtimeRoot, 'receipts', saved.receipt_id + '.json')); await run(); assert.equal(calls.length, 2);
  saved = await readJson(await cacheFile()); const receiptFile = path.join(config.runtimeRoot, 'receipts', saved.receipt_id + '.json');
  await atomicJson(receiptFile, { ...await readJson(receiptFile), authentication_verified: false }); await run(); assert.equal(calls.length, 3);
  saved = await readJson(await cacheFile()); saved.result = { ...saved.result, completed: true, evidence: [] }; saved.result_hash = hash(Object.fromEntries(Object.keys(saved.result).sort().map(key => [key, saved.result[key]])));
  await atomicJson(await cacheFile(), saved); await run(); assert.equal(calls.length, 4); assert.equal((await readTodos(config, '2026-10-14')).entries[0].completed, false);
});

test('failed reviews are not cached and a successful corrective retry replays its exact receipt prompt', async t => {
  const config = await fixture(t); await enable(config); await add(config, [{ id: 'task', text: 'Release to production' }]);
  const failed = [], bad = receiptInvoker(failed, prompt => { const response = fakeReview(prompt, false); response.result.completed = 'invalid'; return response; });
  assert.equal((await reviewTodos(config, input, { integrated: integration, invoke: bad })).failed, 1);
  assert.equal(await fs.stat(path.join(config.runtimeRoot, 'todo-review-cache')).catch(() => null), null);
  const calls = [], invoke = receiptInvoker(calls, (prompt, count) => { const response = fakeReview(prompt, false); if (count === 1) response.result.completed = 'invalid'; return response; });
  const first = await reviewTodos(config, input, { integrated: integration, invoke }); assert.equal(first.retries, 1); assert.equal(calls.length, 2);
  await reviewTodos(config, input, { integrated: integration, invoke }); assert.equal(calls.length, 2, 'validated retry feedback and its successful receipt remain reusable');
});

test('cached completion retains published-input and concurrent task-content checks before writing', async t => {
  const config = await fixture(t); await enable(config); await add(config, [{ id: 'task', text: 'Implement export support' }]);
  const original = (await readTodos(config, '2026-10-14')).entries[0], calls = [], invoke = receiptInvoker(calls, prompt => fakeReview(prompt, true));
  await reviewTodos(config, input, { integrated: integration, invoke, currentInputReader: async () => input, applyTodoReview: async () => ({ completed: 1, skipped: 0 }) });
  await assert.rejects(reviewTodos(config, input, { integrated: integration, invoke, currentInputReader: async () => ({ ...input, inputHash: hash('concurrent-evidence-change') }) }), { code: 'INTEGRATION_INPUT_CHANGED' });
  assert.equal(calls.length, 1);
  const result = await reviewTodos(config, input, { integrated: integration, invoke, readAllTodos: async () => [{ date: '2026-10-14', entries: [original] }], currentInputReader: async () => { await add(config, [{ id: 'task', text: 'Implement export support and deploy' }]); return input; } });
  assert.equal(calls.length, 1); assert.equal(result.completed, 0); assert.equal(result.skipped, 1);
  assert.equal((await readTodos(config, '2026-10-14')).entries[0].completed, false);
});

test('feature defaults off and completed todos are reviewed only when enabled', async t => {
  const config = await fixture(t); let models = 0;
  assert.equal((await reviewTodos(config, input, { invoke: async () => { models++; } })).state, 'disabled');
  assert.equal(models, 0);
  await enable(config); await add(config, [{ id: 'done', text: 'Implement export support' }, { id: 'plan', text: 'Release to production' }]);
  const result = await reviewTodos(config, input, { integrated: integration, currentInputReader: async () => input, invoke: async (_, prompt) => { models++; return fakeReview(prompt, requestData(prompt).todo.id === 'done'); } });
  assert.equal(result.checked, 2); assert.equal(result.completed, 1); assert.equal(models, 2);
  const saved = await readTodos(config, '2026-10-14');
  assert.equal(saved.entries.find(entry => entry.id === 'done').completed, true);
  assert.equal(saved.entries.find(entry => entry.id === 'done').completion.evidence[0].member_key, sourceProject.member_key);
  assert.equal(saved.entries.find(entry => entry.id === 'plan').completed, false);
});

test('OpenAI API completions retain their receipt provenance through save and sync validation', async t => {
  const config = await fixture(t);
  config.processing = { backend: 'openai-api', model: 'gpt-6-luna', reasoning: 'high' };
  await enable(config);
  await add(config, [{ id: 'done', text: 'Implement export support' }]);
  const calls = [], invoke = receiptInvoker(calls, prompt => fakeReview(prompt));
  const result = await reviewTodos(config, input, { integrated: integration, currentInputReader: async () => input, invoke });
  assert.equal(result.completed, 1);
  assert.equal(calls.length, 1);
  const document = await readTodos(config, '2026-10-14');
  const { provider, authentication_verified, receipt_id } = document.entries[0].completion;
  assert.equal(provider, 'openai');
  assert.equal(authentication_verified, true);
  assert.equal((await readJson(path.join(config.runtimeRoot, 'receipts', receipt_id + '.json'))).provider, provider);
  assert.equal(validateSyncedTodo('todos/2026-10-14.json', document), document);
});

test('onboarding backfill keeps empty boards model-free and requires current evidence for saved tasks', async t => {
  const config = await fixture(t);
  assert.equal((await backfillTodos(config)).state, 'disabled');
  await enable(config);
  assert.equal((await backfillTodos(config)).state, 'empty');
  assert.equal(await readJson(path.join(config.runtimeRoot, 'data-action.lock')), null);
  await add(config, [{ id: 'task', text: 'Implement export support' }]);
  await assert.rejects(backfillTodos(config), { code: 'TODO_CURRENT_INTEGRATION_REQUIRED' });
  assert.equal(await readJson(path.join(config.runtimeRoot, 'collector.lock')), null);
  assert.equal(await readJson(path.join(config.runtimeRoot, 'data-action.lock')), null);
  assert.equal((await readTodos(config, '2026-10-14')).entries[0].completed, false);
});

test('evidence resolves canonical, source-qualified, raw timeline and unique manual identities', () => {
  const entry = { id: 'task', project_id: 'canonical-one', project_name: 'AI Diary', text: 'Task' }, day = { date: '2026-10-14' };
  assert.equal(todoReviewFacts(day, entry, input, integration).length, 1);
  assert.equal(todoReviewFacts(day, { ...entry, project_id: sourceProject.member_key }, input).length, 1);
  const source = { sourceId: sourceProject.source_id, display: { projects: [{ project_id: 'project-one', kind: 'codex_project', repository: 'github.com/example/aidiary' }] } };
  const rawId = 'project-' + hash(sharedProjectKey({}, source, 'project-one', source.display.projects[0])).slice(0, 24);
  assert.equal(todoReviewFacts(day, { ...entry, project_id: rawId }, { ...input, sources: [source] }).length, 1);
  assert.equal(todoReviewFacts(day, { ...entry, project_id: 'manual:AI%20Diary' }, input, integration).length, 1);
  const other = { ...sourceProject, member_key: 'codex-other/project-other', source_id: 'codex-other', project_id: 'project-other' };
  assert.equal(todoReviewFacts(day, { ...entry, project_id: 'manual:AI%20Diary' }, { ...input, projects: [...input.projects, other] }, integration).length, 0);
  assert.equal(todoReviewFacts(day, { ...entry, project_id: 'unknown-id' }, input, integration).length, 0);
});

test('evidence excludes earlier occurrences, other projects, plans and invented quotations', () => {
  const day = { date: '2026-10-14' }, entry = { id: 'task', project_id: 'canonical-one', project_name: 'AI Diary', text: 'Task' };
  const facts = todoReviewFacts(day, entry, { ...input, days: [{ date: '2026-10-13', entries: [sourceRow] }, { date: '2026-10-14', entries: [{ ...sourceRow, member_key: 'other/other' }, sourceRow] }] }, integration);
  assert.equal(facts.length, 1);
  const output = fakeReview(JSON.stringify({ todo: { entry_hash: todoEntryHash(entry) }, facts })).result;
  assert.equal(validateTodoReview(output, entry, facts).length, 1);
  assert.throws(() => validateTodoReview({ ...output, evidence: [] }, entry, facts), { code: 'TODO_REVIEW_EVIDENCE_REQUIRED' });
  assert.throws(() => validateTodoReview({ ...output, evidence: [{ fact_id: facts[0].fact_id, quote: sourceRow.next_steps[0] }] }, entry, facts), { code: 'TODO_REVIEW_EVIDENCE_INVALID' });
  assert.throws(() => validateTodoReview({ ...output, evidence: [{ fact_id: 'fact-' + '0'.repeat(24), quote: sourceRow.results[0] }] }, entry, facts), { code: 'TODO_REVIEW_EVIDENCE_INVALID' });
  assert.throws(() => validateTodoReview({ ...output, evidence: [output.evidence[0], output.evidence[0]] }, entry, facts), { code: 'TODO_REVIEW_EVIDENCE_INVALID' });
  assert.throws(() => validateTodoReview({ ...output, evidence: [{ fact_id: facts[0].fact_id, quote: 'x'.repeat(1201) }] }, entry, facts), { code: 'TODO_REVIEW_EVIDENCE_INVALID' });
  assert.throws(() => validateTodoReview({ ...output, completed: false }, entry, facts), { code: 'TODO_REVIEW_EVIDENCE_REQUIRED' });
  assert.throws(() => validateTodoReview({ ...output, entry_hash: '0'.repeat(64) }, entry, facts), { code: 'TODO_REVIEW_RESULT_INVALID' });
});

test('a user edit during model work keeps the changed entry active', async t => {
  const config = await fixture(t); await enable(config); await add(config, [{ id: 'task', text: 'Implement export support' }]);
  const result = await reviewTodos(config, input, { integrated: integration, currentInputReader: async () => input, invoke: async (_, prompt) => {
    await add(config, [{ id: 'task', text: 'Implement export support and release to production' }]);
    return fakeReview(prompt);
  } });
  assert.equal(result.completed, 0); assert.equal(result.skipped, 1);
  assert.equal((await readTodos(config, '2026-10-14')).entries[0].completed, false);
});

test('external producer keeps its exact backend and pending request until a bound result arrives', async t => {
  const initial = await fixture(t), config = { ...initial, processing: { backend: 'agent-session', model: 'grok-4.7', reasoning: 'low' }, model: 'grok-4.7', reasoning: 'low' };
  await enable(config); await add(config, [{ id: 'task', text: 'Implement export support' }]);
  const run = () => reviewTodos(config, input, { integrated: integration, currentInputReader: async () => input });
  const requests = [];
  for (let attempt = 1; attempt <= 3; attempt++) {
    let pending;
    await assert.rejects(run(), error => { pending = error; return error.code === 'AGENT_SESSION_REQUIRED'; });
    const request = await readJson(pending.requestPath);
    requests.push(request.prompt_hash);
    assert.equal(request.model, 'grok-4.7'); assert.equal(request.reasoning_effort, 'low'); assert.equal(request.execution_backend, 'agent-session');
    const output = fakeReview(request.input_prompt).result;
    if (attempt < 3) delete output.reason;
    await atomicJson(pending.resultPath, { protocol_version: 1, source_id: config.sourceId, operation: request.operation, prompt_hash: request.prompt_hash, schema_hash: request.schema_hash, model: request.model, reasoning_effort: request.reasoning_effort, provenance: { kind: 'agent_session', producer: 'codex', generated_at: new Date().toISOString() }, output: { decision: output } });
  }
  assert.equal(new Set(requests).size, 3, 'each retry can accept a distinct session response');
  const result = await run();
  assert.equal(result.completed, 1);
  const reports = await fs.readdir(path.join(config.runtimeRoot, 'todo-reviews'));
  const report = await readJson(path.join(config.runtimeRoot, 'todo-reviews', reports.find(name => name.endsWith('.json'))));
  assert.equal(report.provider, 'agent_session'); assert.equal(report.authentication_verified, false); assert.ok(report.receipt_id);
  assert.equal((await readJson(path.join(config.runtimeRoot, 'agent-session', 'pending.json'))).state, 'completed');
});

test('published evidence changing during review never marks the todo from the old version', async t => {
  const config = await fixture(t); await enable(config); await add(config, [{ id: 'task', text: 'Implement export support' }]);
  await assert.rejects(reviewTodos(config, input, { integrated: integration, currentInputReader: async () => ({ ...input, inputHash: hash('changed-public-results') }), invoke: async (_, prompt) => fakeReview(prompt) }), { code: 'INTEGRATION_INPUT_CHANGED' });
  assert.equal((await readTodos(config, '2026-10-14')).entries[0].completed, false);
});

test('anchored references review the current project after identity changes and never select a split branch', async t => {
  const config = await fixture(t), day = { date: '2026-10-14' };
  const entry = { id: 'anchored', project_ref: { id: 'retired-display-id', members: [sourceProject.member_key] }, text: 'Implement export support' };
  const catalog = { projects: [{ id: 'canonical-one', name: 'Current project name', members: [sourceProject.member_key] }], aliases: {} };
  assert.equal(todoReviewFacts(day, entry, input, integration, config, catalog).length, 1);
  let models = 0;
  const dependencies = { readPreferences: async () => ({ todoEnabled: true }), readAllTodos: async () => [{ ...day, entries: [entry] }], readProjectCatalog: async () => catalog, currentInputReader: async () => input, applyTodoReview: async (_, decisions) => {
    assert.equal(decisions[0].entry_hash, todoEntryHash(entry)); return { completed: 1, skipped: 0 };
  }, invoke: async (_, prompt) => {
    models++; const todo = requestData(prompt).todo;
    assert.equal(todo.project_id, 'canonical-one'); assert.equal(todo.project_name, 'Current project name');
    assert.equal(Object.hasOwn(todo, 'entry_hash'), false); return fakeReview(prompt);
  } };
  assert.equal((await reviewTodos(config, input, { ...dependencies, integrated: integration })).completed, 1);
  assert.equal(models, 1);
  const splitEntry = { ...entry, project_ref: { id: 'canonical-one', members: [sourceProject.member_key, 'second/project'] } };
  const splitCatalog = { projects: [...catalog.projects, { id: 'other-branch', name: 'Other branch', members: ['second/project'] }], aliases: {} };
  assert.equal(todoReviewFacts(day, splitEntry, input, integration, config, splitCatalog).length, 0);
  assert.equal(todoReviewFacts(day, splitEntry, input, integration, config, catalog).length, 0, 'a missing member cannot be dropped to reuse the surviving branch');
  const skipped = await reviewTodos(config, input, { ...dependencies, integrated: integration, readAllTodos: async () => [{ ...day, entries: [splitEntry] }], readProjectCatalog: async () => splitCatalog });
  assert.equal(skipped.skipped, 1); assert.equal(models, 1);
});

test('todo review uses the selected catalog members when same-named projects are separate or manually merged', () => {
  const day = { date: '2026-10-14' };
  const peer = { ...sourceProject, member_key: 'second/project', source_id: 'second', project_id: 'project' };
  const publicInput = { ...input, projects: [sourceProject, peer], days: [{ ...day, entries: [sourceRow, { ...sourceRow, ...peer }] }] };
  const project = { id: 'source-display-id', name: sourceProject.name + '-Linux', members: [sourceProject.member_key] };
  const other = { id: 'peer-display-id', name: sourceProject.name, members: [peer.member_key] };
  const entry = { project_ref: { id: project.id, members: project.members } };
  const evidence = projects => todoReviewFacts(day, entry, publicInput, integration, {}, { projects }).map(row => row.member_key);
  assert.deepEqual(evidence([project, other]), [sourceProject.member_key]);
  assert.deepEqual(new Set(evidence([{ ...other, members: [...other.members, ...project.members] }])), new Set([peer.member_key, sourceProject.member_key]));
});

test('invalid evidence gets bounded corrective retries and private diagnostics before a valid decision is applied', async t => {
  const config = await fixture(t); await enable(config); await add(config, [{ id: 'task', text: 'Implement export support' }]);
  let calls = 0;
  const result = await reviewTodos(config, input, { integrated: integration, currentInputReader: async () => input, invoke: async (_, prompt) => {
    calls++;
    const response = fakeReview(prompt);
    if (calls === 1) response.result.evidence[0].quote = 'Invented completion evidence';
    else {
      assert.match(prompt, /exact_results_substring/);
      assert.equal(prompt.includes('Invented completion evidence'), false, 'rejected model text never becomes retry instructions');
    }
    return response;
  } });
  assert.equal(calls, 2); assert.equal(result.completed, 1); assert.equal(result.retries, 1); assert.equal(result.failed, 0);
  const directory = path.join(config.runtimeRoot, 'todo-reviews', 'rejections'), files = await fs.readdir(directory);
  assert.equal(files.length, 1);
  const report = await readJson(path.join(directory, files[0]));
  assert.equal(report.id, 'task'); assert.equal(report.attempt, 1); assert.equal(report.attempt_total, 3);
  assert.deepEqual(report.validation, { field: 'quote', rule: 'exact_results_substring', evidence_index: 0 });
  assert.equal(report.result.evidence[0].quote, 'Invented completion evidence');
  assert.equal(report.fact_ids.length, 1); assert.match(report.prompt_hash, /^[0-9a-f]{64}$/); assert.match(report.result_hash, /^[0-9a-f]{64}$/);
  assert.equal(report.source_input_hash, input.inputHash); assert.equal(report.prompt, undefined);
  assert.equal((await readTodos(config, '2026-10-14')).entries[0].completed, true);
});

test('three invalid answers leave that todo unchanged, continue other todos and allow refresh upload and verification', async t => {
  const config = await fixture(t); await enable(config); await add(config, [{ id: 'bad', text: 'Implement export support' }, { id: 'good', text: 'Implement export support' }]);
  const before = (await readTodos(config, '2026-10-14')).entries.find(entry => entry.id === 'bad');
  config.featureModules = [todoFeature];
  const calls = [], modelCalls = [];
  const result = await runRefresh(config, {
    readPreferences: async () => ({ todoEnabled: true }),
    runLocalUpdate: async () => {}, prepareSourcePacket: async () => ({ days: [] }), organizeSourcePacket: async (_, packet) => packet,
    publishSource: async () => ({ version: 'source-one' }), collectIntegrationInput: async () => input,
    organizeIntegration: async () => integration, publishIntegration: async () => ({ version: 'integrated-one' }),
    captureIntegration: async () => ({ files: [], inputHash: input.inputHash }),
    integrationReadStatus: async () => { calls.push('verify'); return { usable: true, version: 'integrated-one', input_hash: input.inputHash, current_input_hash: input.inputHash }; },
    runSync: async (_, options) => { calls.push(options.pullOnly ? 'pull' : 'upload'); return { state: 'synced', pending: false, revision: 'synthetic-revision' }; },
    invoke: async (_, prompt) => {
      const id = requestData(prompt).todo.id; modelCalls.push(id);
      const response = fakeReview(prompt);
      if (id === 'bad') response.result.evidence[0].fact_id = 'fact-' + '0'.repeat(24);
      return response;
    },
  });
  assert.deepEqual(modelCalls, ['bad', 'bad', 'bad', 'good']); assert.deepEqual(calls, ['pull', 'upload', 'verify']);
  assert.equal(result.sync.pending, false); assert.equal(result.todo_review.checked, 2); assert.equal(result.todo_review.failed, 1); assert.equal(result.todo_review.completed, 1);
  assert.equal(result.todo_review.retries, 2); assert.equal(result.todo_review.failures[0].id, 'bad'); assert.equal(result.todo_review.failures[0].attempts, 3);
  const saved = await readTodos(config, '2026-10-14');
  assert.deepEqual(saved.entries.find(entry => entry.id === 'bad'), before); assert.equal(saved.entries.find(entry => entry.id === 'good').completed, true);
  const action = await readJson(path.join(config.runtimeRoot, 'action-status.json'));
  assert.equal(action.state, 'completed'); assert.equal(action.todo_review.failed, 1);
  const privateReport = await readJson(path.join(config.runtimeRoot, action.todo_review.failures[0].diagnostic_log));
  assert.equal(privateReport.validation.rule, 'supplied_fact_id'); assert.equal(privateReport.attempt, 3);
  const actionLog = await fs.readFile(path.join(config.runtimeRoot, action.diagnostic_log), 'utf8');
  assert.match(actionLog, /todo-review-completed-with-warnings/); assert.match(actionLog, /TODO_REVIEW_EVIDENCE_INVALID/);
  assert.equal(actionLog.includes(sourceRow.results[0]), false); assert.equal(actionLog.includes('Implement export support'), false);
});

test('malformed model JSON and transient invocation failures also have a finite retry budget', async t => {
  const config = await fixture(t); await enable(config); await add(config, [{ id: 'task', text: 'Implement export support' }]);
  let calls = 0;
  const result = await reviewTodos(config, input, { integrated: integration, currentInputReader: async () => input, invoke: async () => {
    calls++;
    throw Object.assign(new Error('private provider failure text'), calls === 1 ? { code: 'MODEL_RESULT_NOT_JSON', category: 'validation' } : { code: 'CODEX_EXEC_FAILED', category: 'transient' });
  } });
  assert.equal(calls, 3); assert.equal(result.failed, 1); assert.equal(result.retries, 2); assert.equal(result.completed, 0);
  const report = await fs.readFile(path.join(config.runtimeRoot, result.failures[0].diagnostic_log), 'utf8');
  assert.equal(report.includes('private provider failure text'), false); assert.equal(JSON.parse(report).error.category, 'transient');
  assert.equal((await readTodos(config, '2026-10-14')).entries[0].completed, false);
});

test('authentication, configuration, invalid receipts and cancellation are never retried or hidden as item warnings', async t => {
  for (const error of [
    { code: 'CHATGPT_LOGIN_REQUIRED', category: 'authentication' },
    { code: 'CODEX_SPAWN_FAILED', category: 'configuration' },
    { code: 'TASK_INTERRUPTED', category: 'cancelled' },
    { code: 'AGENT_SESSION_REQUIRED', category: 'configuration' },
  ]) {
    const config = await fixture(t); await enable(config); await add(config, [{ id: 'task', text: 'Implement export support' }]);
    let calls = 0;
    await assert.rejects(reviewTodos(config, input, { integrated: integration, invoke: async () => { calls++; throw Object.assign(new Error('stop'), error); } }), { code: error.code });
    assert.equal(calls, 1);
  }
  const config = await fixture(t); await enable(config); await add(config, [{ id: 'task', text: 'Implement export support' }]);
  let calls = 0;
  const receipt = path.join(config.runtimeRoot, 'receipts', '00000000-0000-0000-0000-000000000000.json');
  await atomicJson(receipt, { success: true, id: 'forged' });
  await assert.rejects(reviewTodos(config, input, { integrated: integration, invoke: async (_, prompt) => { calls++; return { ...fakeReview(prompt), receipt }; } }), { code: 'TODO_REVIEW_RECEIPT_INVALID' });
  assert.equal(calls, 1); assert.equal((await readTodos(config, '2026-10-14')).entries[0].completed, false);
});

test('cancellation during retry backoff stops before the next model call', async t => {
  const config = await fixture(t), controller = new AbortController(); config.signal = controller.signal;
  await enable(config); await add(config, [{ id: 'task', text: 'Implement export support' }]);
  let calls = 0;
  await assert.rejects(reviewTodos(config, input, { integrated: integration,
    onProgress: change => { if (change.event === 'todo-review-rejected') controller.abort(); },
    invoke: async () => { calls++; throw Object.assign(new Error('timeout'), { code: 'MODEL_TIMEOUT', category: 'transient' }); },
  }), { code: 'TASK_INTERRUPTED' });
  assert.equal(calls, 1);
});

test('rejection log write failures remain fatal and never mark an unvalidated todo completed', async t => {
  const config = await fixture(t); await enable(config); await add(config, [{ id: 'task', text: 'Implement export support' }]);
  const rename = fs.rename;
  t.mock.method(fs, 'rename', async (from, to) => {
    if (String(to).includes(path.join('todo-reviews', 'rejections'))) throw Object.assign(new Error('disk unavailable'), { code: 'EIO' });
    return rename(from, to);
  });
  await assert.rejects(reviewTodos(config, input, { integrated: integration, invoke: async (_, prompt) => {
    const response = fakeReview(prompt); response.result.evidence[0].quote = 'not a result'; return response;
  } }), { code: 'EIO' });
  assert.equal((await readTodos(config, '2026-10-14')).entries[0].completed, false);
});

test('retry feedback respects prompt limits and concurrent todo edits still invalidate the old decision', async t => {
  const config = await fixture(t); await enable(config); await add(config, [{ id: 'task', text: 'Implement export support' }]);
  config.maxPromptBytes = 4000;
  const manyFacts = { ...input, days: Array.from({ length: 15 }, (_, index) => ({ date: '2026-10-' + String(14 + index).padStart(2, '0'), entries: [sourceRow] })) };
  let calls = 0;
  const result = await reviewTodos(config, manyFacts, { integrated: integration, currentInputReader: async () => manyFacts, invoke: async (_, prompt) => {
    calls++; assert.ok(Buffer.byteLength(prompt) <= config.maxPromptBytes);
    const response = fakeReview(prompt);
    if (calls === 1) { response.result.evidence[0].quote = 'invented'; await add(config, [{ id: 'task', text: 'Implement export support and deploy it' }]); }
    return response;
  } });
  assert.equal(calls, 2); assert.equal(result.completed, 0); assert.equal(result.skipped, 1);
  assert.equal((await readTodos(config, '2026-10-14')).entries[0].text, 'Implement export support and deploy it');
});
