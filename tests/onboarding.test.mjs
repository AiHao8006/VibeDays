import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot, readJson, atomicJson } from '../core/common.mjs';
import { inspectOnboarding, configureOnboarding, readOnboardingStatus, resumeOnboarding, runOnboardingCommand, importSessionResult } from '../app/onboarding.mjs';
import { invokeModel } from '../processing/index.mjs';
import { runAgentCommand } from '../agent.mjs';
import { PREFERENCE_DEFAULTS } from '../core/preferences.mjs';
import { loadConfig } from '../core/common.mjs';
import { updateDesktopSettings } from '../app/desktop-settings.mjs';
import { initializeApiCredentials } from '../processing/backends/openai-api/credentials.mjs';
import { testApiConnection } from '../processing/backends/openai-api/index.mjs';

test('legacy inspection also requires the selected kind instead of assuming Codex', async t => {
  const f = await fixture(t);
  await assert.rejects(inspectOnboarding({}, f.deps), { code: 'ONBOARDING_KIND_REQUIRED' });
  assert.deepEqual(f.calls, []);
});

const REMOTE = 'https://github.com/synthetic-onboarding-test/diary-data.git';
const NOW = new Date('2026-10-13T12:00:00+08:00');
const options = extra => ({ kind: 'codex', remote: REMOTE, backend: 'codex-cli', model: 'gpt-6-luna', reasoning: 'high', history: 'recent', noOpen: true, ...extra });

async function tree(root) {
  const result = {};
  async function walk(directory) {
    for (const entry of await fs.readdir(directory, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(file);
      else result[path.relative(root, file)] = (await fs.readFile(file)).toString('base64');
    }
  }
  await walk(root);
  return result;
}

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'onboarding-'));
  t.after(async () => { assert.ok(root.startsWith(parent + path.sep)); await fs.rm(root, { recursive: true, force: true }); });
  const roots = { workspaceRoot: root, scriptsRoot: path.join(root, 'AIdiaryScripts') };
  await fs.mkdir(roots.scriptsRoot, { recursive: true });
  const calls = [], control = { snapshot: { stats: { messages: 2 }, days: [{ date: '2026-10-12', messages: [] }, { date: '2026-10-13', messages: [] }], errors: [] }, repositoryFailure: false, networkFailure: false, awaitingModel: false, complete: true, verified: true, sourceDays: 2, sourceDates: ['2026-10-12', '2026-10-13'], receipts: true };
  const deps = {
    roots, now: NOW, userHome: path.join(root, 'synthetic-user'), appData: path.join(root, 'synthetic-appdata'),
    findCodexExecutable: async () => null,
    inspectRepository: async () => { calls.push('inspect-repository'); return { state: 'recognized', remote: REMOTE, diary_id: 'synthetic-diary' }; },
    initializeRepository: async (_config, input) => { calls.push('initialize-repository'); if (control.repositoryFailure) throw Object.assign(new Error('Synthetic repository authentication needed'), { code: 'SYNC_AUTH_REQUIRED' }); return { state: 'ready', remote: input.remote, diary_id: 'synthetic-diary' }; },
    createRepository: async (_config, input) => { calls.push('create-repository'); return { state: 'ready', remote: `https://github.com/synthetic-onboarding-test/${input.name}.git`, diary_id: 'synthetic-diary' }; },
    loadConfig: async ({ sourceId }) => {
      const local = path.join(roots.scriptsRoot, '.local');
      const main = await readJson(path.join(local, 'config.json'));
      const saved = main?.sourceId === sourceId ? main : await readJson(path.join(local, 'profiles', sourceId + '.json'));
      assert.ok(saved, 'the isolated source profile must exist before runtime loading');
      return { ...saved, ...roots, localRoot: local, runtimeRoot: saved.runtimeMode === 'root' ? local : path.join(local, 'profiles', sourceId), dataRoot: path.join(root, saved.dataDirectory || 'AIdiaryData'), timezone: 'Asia/Shanghai', dayBoundaryHour: 4, host: '127.0.0.1', viewer: false, codexExe: 'synthetic-unused-codex', isolatedCodexHome: path.join(local, 'synthetic-unused-model-home'), maxPromptBytes: 131072 };
    },
    sync: async (_config, input) => { calls.push(input.pullOnly ? 'pull' : 'sync'); return control.networkFailure ? { state: 'offline', code: 'SYNC_OFFLINE', pending: true } : { state: 'synced', pending: false, revision: 'synthetic-pull-revision' }; },
    collect: async () => { calls.push('collect'); return control.snapshot; },
    registerSkill: async () => { calls.push('discovery'); return { registered: true, scope: 'project', synthetic: true }; },
    refresh: async config => {
      calls.push('refresh');
      if (control.awaitingModel) throw Object.assign(new Error('Synthetic pending request'), { code: 'AGENT_SESSION_REQUIRED', requestPath: path.join(config.runtimeRoot, 'agent-session', 'request-test.json'), resultPath: path.join(config.runtimeRoot, 'agent-session', 'result-test.json'), promptHash: 'a'.repeat(64) });
    },
    status: async () => { calls.push('status'); return { data_action: { state: control.complete ? 'completed' : 'failed' }, sync: { state: 'synced', pending: false, revision: 'synthetic-upload-revision' }, integration: { usable: true } }; },
    verify: async (config, input) => {
      calls.push('verify');
      assert.equal(config.viewer, true); assert.equal(config.codexHome, null); assert.equal(config.codexExe, null);
      assert.deepEqual(input.expectedSources, [config.sourceId]);
      return { verified: control.verified, sources: [{ source_id: config.sourceId, days: control.sourceDays, dates: control.sourceDates, version: 'synthetic-source-version' }] };
    },
    modelEvidence: async config => { calls.push('model-evidence'); return control.receipts ? [{ id: 'synthetic-receipt', provider: config.processing.backend === 'agent-session' ? 'agent_session' : 'codex', model: config.processing.model, reasoning_effort: config.processing.reasoning, verification: 'synthetic_test' }] : []; },
    open: async () => { calls.push('open'); return { ready: true, url: 'http://127.0.0.1:4318/', browser_requested: false }; },
  };
  return { root, roots, deps, control, calls };
}

test('inspection is read-only and reports only missing repository, processing and history choices', async t => {
  const { root, deps, calls } = await fixture(t), before = await tree(root);
  const inspected = await inspectOnboarding({ kind: 'codex' }, deps);
  assert.equal(inspected.state, 'not_configured');
  assert.deepEqual(inspected.required_choices, ['repository', 'processing', 'history']);
  assert.equal(inspected.source_id, null);
  const selected = await inspectOnboarding(options(), deps);
  assert.deepEqual(selected.required_choices, []);
  assert.deepEqual(await tree(root), before);
  assert.deepEqual(calls, ['inspect-repository']);
});

test('new Cursor enrollment defaults to Codex while the explicit session option retains Composer standard', async t => {
  const { root, roots, deps } = await fixture(t), before = await tree(root);
  const inspected = await inspectOnboarding({ kind: 'cursor' }, deps);
  const recommendation = inspected.processing_options.filter(value => value.recommended);
  assert.equal(recommendation.length, 1); assert.equal(recommendation[0].backend, 'codex-cli');
  assert.equal(inspected.processing_choice.default_model, 'luna-latest');
  assert.ok(inspected.processing_options.some(value => value.backend === 'openai-api' && value.model === 'luna-latest' && value.reasoning === 'high'));
  assert.ok(inspected.processing_options.some(value => value.backend === 'agent-session' && value.model === 'grok-4.7' && value.reasoning === 'low'));
  assert.deepEqual(await tree(root), before);
  const configured = await configureOnboarding('join', options({ kind: 'cursor', backend: 'agent-session', model: undefined, reasoning: undefined }), deps);
  const expected = { backend: 'agent-session', model: 'composer-2.5', reasoning: 'default', fast: false };
  assert.equal(configured.state, 'ready'); assert.deepEqual(configured.processing, expected);
  const loaded = await loadConfig({ roots, sourceId: configured.source_id, readOnly: true });
  assert.deepEqual(loaded.processing, expected); assert.equal(loaded.codexExe, null); assert.equal(loaded.codexHome, null);
  assert.equal(loaded.desktopProcessing.reason, 'agent_required'); assert.equal(loaded.desktopProcessing.canAutoRefresh, false);
  assert.deepEqual((await readJson(path.join(loaded.runtimeRoot, 'desktop-settings.json'))).processing, expected);
});

test('API enrollment stops before repository setup until the user fills private credentials', async t => {
  const { roots, deps, calls } = await fixture(t);
  const args = options({ backend: 'openai-api', model: undefined, reasoning: undefined });
  const pending = await configureOnboarding('join', args, deps);
  assert.equal(pending.state, 'action_required');
  assert.deepEqual(pending.required_choices, ['api_credentials']);
  assert.deepEqual(calls, []);
  const { file } = await initializeApiCredentials(roots);
  const apiKey = 'fictional-onboarding-key', baseUrl = 'https://private-fixture.invalid/routing/v1';
  await atomicJson(file, { apiKey, baseUrl });
  const needsTest = await configureOnboarding('join', args, deps);
  assert.deepEqual(needsTest.required_choices, ['api_connection_test']);
  assert.deepEqual(calls, []);
  await testApiConnection({ ...roots, runtimeRoot: path.dirname(file), processing: { backend: 'openai-api', model: 'luna-latest', reasoning: 'high' } }, {
    fetchImpl: async (_url, request) => Response.json(request.method === 'GET' ? { data: [{ id: 'gpt-6-luna' }] } : {
      model: 'gpt-6-luna', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{"projects":[]}' }] }],
    }),
  });
  const configured = await configureOnboarding('join', args, deps);
  assert.equal(configured.state, 'ready');
  const loaded = await loadConfig({ roots, sourceId: configured.source_id, readOnly: true });
  assert.deepEqual(loaded.processing, { backend: 'openai-api', model: 'luna-latest', reasoning: 'high' });
  assert.equal(loaded.desktopProcessing.canAutoRefresh, true);
  assert.equal(loaded.codexExe, null);
  for (const output of [configured, loaded, await inspectOnboarding({ kind: 'codex' }, deps)]) {
    assert.ok(!JSON.stringify(output).includes(apiKey) && !JSON.stringify(output).includes(baseUrl));
  }
});

test('Cursor Grok selection, interrupted bindings and later desktop overrides survive model-less reconnects', async t => {
  const { roots, deps, control } = await fixture(t);
  control.awaitingModel = true;
  const grok = { backend: 'agent-session', model: 'grok-4.7', reasoning: 'low' };
  const pending = await configureOnboarding('join', options({ kind: 'cursor', ...grok }), deps);
  assert.equal(pending.state, 'awaiting_agent_result');
  const profileFile = path.join(roots.scriptsRoot, '.local', 'config.json'), before = await fs.readFile(profileFile);
  const reconnect = options({ kind: 'cursor', backend: 'agent-session', model: undefined, reasoning: undefined });
  control.awaitingModel = false;
  const completed = await configureOnboarding('join', reconnect, deps);
  assert.equal(completed.state, 'ready'); assert.deepEqual(completed.processing, grok); assert.deepEqual(await fs.readFile(profileFile), before);
  const loaded = await loadConfig({ roots, sourceId: completed.source_id, readOnly: true });
  const desktopChoice = { backend: 'codex-cli', model: 'gpt-6-luna', reasoning: 'high' };
  await updateDesktopSettings(loaded, { processing: desktopChoice });
  const desktopFile = path.join(loaded.runtimeRoot, 'desktop-settings.json'), desktopBefore = await fs.readFile(desktopFile);
  await configureOnboarding('join', reconnect, deps);
  assert.deepEqual(await fs.readFile(profileFile), before); assert.deepEqual(await fs.readFile(desktopFile), desktopBefore);
  assert.deepEqual((await loadConfig({ roots, sourceId: completed.source_id, readOnly: true })).processing, desktopChoice);
});

test('a legacy Cursor profile without a setup binding keeps its Grok model when re-enrolled', async t => {
  const { roots, deps } = await fixture(t);
  const local = path.join(roots.scriptsRoot, '.local'), file = path.join(local, 'config.json');
  const original = { sourceId: 'cursor-legacy-fixture', sourceKind: 'cursor', writerId: 'legacy-writer', sourceLabel: 'Legacy Cursor', model: 'grok-4.7', reasoning: 'low', grokBackend: 'external', dataRemote: REMOTE };
  await fs.mkdir(path.join(roots.workspaceRoot, 'AIdiaryData'));
  await atomicJson(file, original);
  const configured = await configureOnboarding('join', { kind: 'cursor', backend: 'agent-session', remote: REMOTE, noOpen: true }, deps);
  assert.equal(configured.source_id, original.sourceId);
  assert.deepEqual(configured.processing, { backend: 'agent-session', model: 'grok-4.7', reasoning: 'low' });
  assert.equal((await readJson(file)).writerId, original.writerId);
  const inspected = await inspectOnboarding({ kind: 'cursor' }, deps);
  assert.equal(inspected.processing_choice, undefined);
});

test('setup result accepts Composer v2 and rejects Fast, wrong protocol and foreign model declarations', async t => {
  const { roots, deps } = await fixture(t);
  const configured = await configureOnboarding('join', options({ kind: 'cursor', backend: 'agent-session', model: undefined, reasoning: undefined }), deps);
  const config = await loadConfig({ roots, sourceId: configured.source_id, readOnly: true });
  let pending;
  await assert.rejects(invokeModel(config, 'Synthetic setup session result; no real model.'), error => { pending = error; return error.code === 'AGENT_SESSION_REQUIRED'; });
  const request = await readJson(pending.requestPath), file = path.join(config.runtimeRoot, 'incoming-result.json');
  const result = { protocol_version: 2, fast: false, source_id: config.sourceId, operation: request.operation, prompt_hash: request.prompt_hash, schema_hash: request.schema_hash, model: request.model, reasoning_effort: request.reasoning_effort, provenance: { kind: 'agent_session', producer: 'cursor', generated_at: '2026-11-09T08:00:00Z' }, output: { projects: [] } };
  const actualDeps = { ...deps, loadConfig: options => loadConfig({ ...options, roots, readOnly: true }) };
  for (const delta of [{ fast: true }, { fast: undefined }, { protocol_version: 1 }, { model: 'grok-4.7' }]) {
    await atomicJson(file, { ...result, ...delta });
    await assert.rejects(importSessionResult({ source: config.sourceId, result: file }, actualDeps), { code: 'AGENT_SESSION_RESULT_INVALID' });
  }
  await atomicJson(file, result);
  assert.equal((await importSessionResult({ source: config.sourceId, result: file }, actualDeps)).schema_validated, true);
  assert.deepEqual(await readJson(pending.resultPath), result);
});

test('explicit initial setup applies its selected processor to a preexisting empty desktop template', async t => {
  const { roots, deps } = await fixture(t), settingsFile = path.join(roots.scriptsRoot, '.local', 'desktop-settings.json');
  await atomicJson(settingsFile, { schemaVersion: 1, processing: null, autoSyncOnOpen: false });
  const configured = await configureOnboarding('join', options(), deps);
  assert.equal(configured.state, 'ready');
  assert.deepEqual(await readJson(settingsFile), { schemaVersion: 1, processing: { backend: 'codex-cli', model: 'gpt-6-luna', reasoning: 'high' }, autoSyncOnOpen: false, browser: 'system' });
  const loaded = await loadConfig({ roots, sourceId: configured.source_id, readOnly: true });
  assert.equal(loaded.desktopProcessing.configured, true); assert.equal(loaded.desktopProcessing.canAutoRefresh, false);
});

test('repeating ready setup does not overwrite a later desktop processor choice', async t => {
  const { roots, deps } = await fixture(t);
  const configured = await configureOnboarding('join', options(), deps);
  const loaded = await loadConfig({ roots, sourceId: configured.source_id, readOnly: true });
  const processing = { backend: 'agent-session', model: 'grok-4.7', reasoning: 'low' };
  await updateDesktopSettings(loaded, { processing });
  assert.equal((await configureOnboarding('join', options(), deps)).state, 'ready');
  assert.deepEqual((await readJson(path.join(loaded.runtimeRoot, 'desktop-settings.json'))).processing, processing);
  const state = await readJson(path.join(roots.scriptsRoot, '.local', 'onboarding', 'state.json'));
  assert.deepEqual(Object.values(state.bindings)[0].processing, { backend: 'codex-cli', model: 'gpt-6-luna', reasoning: 'high' }, 'The historical setup binding retains its original producer.');
});

test('missing setup choices are collected together before creating an identity or calling a repository', async t => {
  const { roots, deps, calls } = await fixture(t);
  const missing = await configureOnboarding('join', { kind: 'codex' }, deps);
  assert.equal(missing.state, 'action_required');
  assert.deepEqual(missing.required_choices, ['repository', 'processing', 'history']);
  const remaining = await configureOnboarding('join', { kind: 'codex', remote: REMOTE }, deps);
  assert.deepEqual(remaining.required_choices, ['processing', 'history']);
  assert.equal(await readJson(path.join(roots.scriptsRoot, '.local', 'config.json')), null);
  assert.equal(await readJson(path.join(roots.scriptsRoot, '.local', 'onboarding', 'state.json')), null);
  assert.deepEqual(calls, []);
});

test('first fixture-material chain becomes ready only after completed publication, upload, integration and reading evidence', async t => {
  const { roots, deps, calls } = await fixture(t);
  const configured = await configureOnboarding('join', options(), deps);
  assert.equal(configured.state, 'ready');
  assert.equal(configured.evidence.model_chain_verified, true);
  assert.equal(configured.evidence.repository_head, 'synthetic-upload-revision');
  assert.deepEqual(configured.evidence.dates, ['2026-10-12', '2026-10-13']);
  assert.ok(configured.completed_steps.includes('web'));
  const saved = await readJson(path.join(roots.scriptsRoot, '.local', 'config.json'));
  assert.equal(saved.sourceId, configured.source_id);
  assert.equal(saved.processing.backend, 'codex-cli');
  for (const key of ['port', 'syncIntervalMs', ...Object.keys(PREFERENCE_DEFAULTS), 'cursorAutoExport']) assert.equal(saved[key], undefined);
  const defaults = await readJson(path.join(roots.workspaceRoot, 'VibeDaysData', 'preferences.json'));
  for (const [key, value] of Object.entries({ ...PREFERENCE_DEFAULTS, heartbeatEnabled: true, milestonesEnabled: true, todoEnabled: false })) assert.equal(defaults[key], value);
  assert.equal(saved.historyScope.startAt, '2026-09-12T20:00:00.000Z');
  assert.ok(calls.includes('model-evidence'));
  const status = await readOnboardingStatus({ source: configured.source_id }, deps);
  assert.equal(status.state, 'ready');
  assert.equal(status.bindings.length, 1);
});

test('a new from-now source without selected records is configured_empty and performs no model or verification', async t => {
  const { deps, control, calls } = await fixture(t);
  control.snapshot = { stats: { messages: 0 }, days: [], errors: [] };
  const configured = await configureOnboarding('create', options({ remote: undefined, repositoryName: 'synthetic-new-diary', history: 'from-now' }), deps);
  assert.equal(configured.state, 'configured_empty');
  assert.equal(configured.history_scope.startAt, NOW.toISOString());
  assert.equal(configured.evidence.model_chain_verified, false);
  assert.ok(calls.includes('create-repository'));
  assert.ok(!calls.some(item => ['refresh', 'verify', 'model-evidence'].includes(item)));
  assert.ok(!configured.completed_steps.includes('processing'));
  assert.equal(configured.optional_features.state, 'awaiting_first_open');
  assert.equal(configured.optional_features.prompt_now, false);
});

test('first setup offers optional features immediately after its successful browser request', async t => {
  const { deps, calls } = await fixture(t);
  deps.open = async () => { calls.push('open'); return { ready: true, browser_requested: true, url: 'http://127.0.0.1:4318/' }; };
  const configured = await configureOnboarding('join', options({ noOpen: false }), deps);
  assert.equal(configured.state, 'ready');
  assert.equal(configured.optional_features.state, 'awaiting_choices');
  assert.equal(configured.optional_features.prompt_now, true);
  assert.equal(configured.optional_features.browser_rendered, false);
  assert.ok(configured.optional_features.questions.length > 0);
  assert.equal(calls.filter(value => value === 'open').length, 1);
  assert.equal(configured.capabilities[0].number, 1);
});

test('pending selected-model requests resume with the same source and writer after fixture result continuation', async t => {
  const { roots, deps, control, calls } = await fixture(t);
  control.awaitingModel = true;
  const pending = await configureOnboarding('join', options({ backend: 'agent-session', model: 'grok-4.7', reasoning: 'low' }), deps);
  assert.equal(pending.state, 'awaiting_agent_result');
  assert.equal(pending.error, 'AGENT_SESSION_REQUIRED');
  assert.equal(pending.pending_request.prompt_hash, 'a'.repeat(64));
  const before = await fs.readFile(path.join(roots.scriptsRoot, '.local', 'config.json'));
  control.awaitingModel = false;
  const completed = await resumeOnboarding({ source: pending.source_id, noOpen: true }, deps);
  assert.equal(completed.state, 'ready');
  assert.equal(completed.source_id, pending.source_id);
  assert.equal(completed.pending_request, undefined);
  assert.deepEqual(await fs.readFile(path.join(roots.scriptsRoot, '.local', 'config.json')), before);
  assert.equal(calls.filter(item => item === 'initialize-repository').length, 1);
});

test('repeating setup reuses identity and freezes the original history range and model binding', async t => {
  const { roots, deps } = await fixture(t);
  const first = await configureOnboarding('join', options(), deps);
  const file = path.join(roots.scriptsRoot, '.local', 'config.json'), identity = await readJson(file);
  const repeated = await configureOnboarding('join', options(), deps);
  assert.equal(repeated.source_id, first.source_id);
  assert.equal((await readJson(file)).writerId, identity.writerId);
  assert.deepEqual(repeated.history_scope, first.history_scope);
  await assert.rejects(configureOnboarding('join', options({ history: 'all' }), deps), { code: 'ONBOARDING_HISTORY_ALREADY_BOUND' });
  await assert.rejects(configureOnboarding('join', options({ backend: 'agent-session', model: 'grok-4.7', reasoning: 'low' }), deps), { code: 'ONBOARDING_PROCESSING_ALREADY_BOUND' });
  assert.deepEqual(await readJson(file), identity);
});

test('network failure retains the configured identity and resumes without repeating repository creation', async t => {
  const { roots, deps, control, calls } = await fixture(t);
  control.networkFailure = true;
  const offline = await configureOnboarding('join', options(), deps);
  assert.equal(offline.state, 'action_required'); assert.equal(offline.error, 'SYNC_OFFLINE');
  assert.ok(!calls.includes('collect'));
  const identity = await fs.readFile(path.join(roots.scriptsRoot, '.local', 'config.json'));
  control.networkFailure = false;
  const completed = await resumeOnboarding({ source: offline.source_id, noOpen: true }, deps);
  assert.equal(completed.state, 'ready');
  assert.deepEqual(await fs.readFile(path.join(roots.scriptsRoot, '.local', 'config.json')), identity);
  assert.equal(calls.filter(item => item === 'initialize-repository').length, 1);
});

test('first repository authentication failure resumes the originally created repository and source instead of creating duplicates', async t => {
  const { roots, deps, control, calls } = await fixture(t);
  control.repositoryFailure = true;
  const pending = await configureOnboarding('create', options({ remote: undefined, repositoryName: 'synthetic-auth-retry' }), deps);
  assert.equal(pending.state, 'action_required'); assert.equal(pending.error, 'SYNC_AUTH_REQUIRED');
  const stateFile = path.join(roots.scriptsRoot, '.local', 'onboarding', 'state.json'), state = await readJson(stateFile);
  const binding = Object.values(state.bindings)[0];
  assert.equal(binding.source_id, pending.source_id);
  assert.equal(await readJson(path.join(roots.scriptsRoot, '.local', 'config.json')), null);
  assert.equal(binding.repository_request.remote, 'https://github.com/synthetic-onboarding-test/synthetic-auth-retry.git');
  control.repositoryFailure = false;
  const completed = await resumeOnboarding({ source: pending.source_id, noOpen: true }, deps);
  assert.equal(completed.state, 'ready'); assert.equal(completed.source_id, pending.source_id);
  assert.equal((await readJson(path.join(roots.scriptsRoot, '.local', 'config.json'))).writerId, binding.writer_id);
  assert.equal(calls.filter(item => item === 'create-repository').length, 1);
  assert.equal(calls.filter(item => item === 'initialize-repository').length, 2);
});

test('joining Cursor on the same installation adds a separate profile without altering the Codex source', async t => {
  const { roots, deps } = await fixture(t);
  const codex = await configureOnboarding('join', options(), deps);
  const mainFile = path.join(roots.scriptsRoot, '.local', 'config.json'), original = await fs.readFile(mainFile);
  const cursor = await configureOnboarding('join', options({ kind: 'cursor', recordRoot: path.join(roots.workspaceRoot, 'synthetic-cursor-history') }), deps);
  assert.equal(cursor.state, 'ready'); assert.notEqual(cursor.source_id, codex.source_id);
  assert.deepEqual(await fs.readFile(mainFile), original);
  const profile = await readJson(path.join(roots.scriptsRoot, '.local', 'profiles', cursor.source_id + '.json'));
  assert.equal(profile.sourceKind, 'cursor'); assert.equal(profile.port, undefined);
  assert.equal((await readJson(path.join(roots.workspaceRoot, 'VibeDaysData', 'preferences', 'sources', cursor.source_id + '.json'))).port, 4319);
  assert.notEqual(profile.writerId, (await readJson(mainFile)).writerId);
  assert.equal((await readJson(path.join(roots.scriptsRoot, '.local', 'cursor-profile.json'))).sourceId, cursor.source_id);
  assert.equal((await readOnboardingStatus({}, deps)).bindings.length, 2);
});

test('unknown coding agents require a genuine export and never fabricate a first ready diary', async t => {
  const { deps, calls } = await fixture(t);
  delete deps.collect;
  const configured = await configureOnboarding('join', options({ kind: 'synthetic-agent' }), deps);
  assert.equal(configured.state, 'action_required');
  assert.equal(configured.error, 'AGENT_EXPORT_REQUIRED');
  assert.ok(!calls.includes('refresh'));
  assert.ok(!calls.includes('model-evidence'));
});

test('ready rejects incomplete workflow, insufficient published dates and missing model receipts', async t => {
  const { deps, control } = await fixture(t);
  control.complete = false;
  const first = await configureOnboarding('join', options(), deps);
  assert.equal(first.error, 'ONBOARDING_FIRST_RUN_INCOMPLETE');
  control.complete = true; control.verified = false;
  assert.equal((await resumeOnboarding({ source: first.source_id }, deps)).error, 'ONBOARDING_COVERAGE_NOT_VERIFIED');
  control.verified = true; control.sourceDays = 1;
  assert.equal((await resumeOnboarding({ source: first.source_id }, deps)).error, 'ONBOARDING_COVERAGE_NOT_VERIFIED');
  control.sourceDays = 2; control.sourceDates = ['2026-10-10', '2026-10-13'];
  assert.equal((await resumeOnboarding({ source: first.source_id }, deps)).error, 'ONBOARDING_COVERAGE_NOT_VERIFIED');
  control.sourceDates = ['2026-10-12', '2026-10-13']; control.receipts = false;
  assert.equal((await resumeOnboarding({ source: first.source_id }, deps)).error, 'ONBOARDING_MODEL_NOT_VERIFIED');
  control.receipts = true;
  assert.equal((await resumeOnboarding({ source: first.source_id }, deps)).state, 'ready');
});

test('an existing legacy Codex profile is adopted with its original writer and all-history behavior', async t => {
  const { roots, deps, control } = await fixture(t);
  const profile = { sourceId: 'codex-legacy-test', writerId: 'legacy-original-writer', sourceKind: 'codex', sourceLabel: 'Synthetic legacy source', port: 4318, dataRemote: REMOTE };
  await fs.mkdir(path.join(roots.workspaceRoot, 'AIdiaryData'), { recursive: true });
  await atomicJson(path.join(roots.scriptsRoot, '.local', 'config.json'), profile);
  control.snapshot = { stats: { messages: 0 }, days: [], errors: [] };
  const configured = await configureOnboarding('join', { kind: 'codex', noOpen: true }, deps);
  assert.equal(configured.source_id, profile.sourceId);
  assert.equal(configured.state, 'configured_empty');
  assert.equal(configured.history_scope.mode, 'all');
  const saved = await readJson(path.join(roots.scriptsRoot, '.local', 'config.json'));
  assert.equal(saved.writerId, profile.writerId);
  assert.equal(saved.sourceLabel, profile.sourceLabel);
  assert.equal((await readOnboardingStatus({}, deps)).bindings.length, 1);
});

test('the public agent setup entry dispatches read-only inspection and isolated join configuration', async t => {
  const { deps, root } = await fixture(t), before = await tree(root);
  const inspected = await runAgentCommand(['setup', 'inspect', '--kind', 'codex'], { onboarding: deps });
  assert.equal(inspected.state, 'not_configured');
  assert.deepEqual(await tree(root), before);
  const configured = await runAgentCommand(['setup', 'join', '--kind', 'codex', '--remote', REMOTE, '--backend', 'codex-cli', '--history', 'recent', '--no-open'], { onboarding: deps });
  assert.equal(configured.state, 'ready');
  const status = await runOnboardingCommand(['status', '--source', configured.source_id], deps);
  assert.equal(status.state, 'ready');
  await assert.rejects(runAgentCommand(['setup', 'inspect', '--unknown', 'value'], { onboarding: deps }), { code: 'ONBOARDING_ARGUMENT_INVALID' });
});

async function localCursorExport(roots, messages) {
  const file = path.join(roots.scriptsRoot, '.local', 'synthetic-cursor-export.json');
  await atomicJson(file, { schema_version: 1, provenance: { producer: 'cursor', export_method: 'synthetic-onboarding-cursor-fixture', exported_at: NOW.toISOString(), coverage: 'partial' }, messages: messages.map((timestamp, index) => ({ id: `synthetic-${index}`, session_id: 'synthetic-session', timestamp, role: 'user', text: 'Synthetic onboarding fixture only.', project: { key: 'synthetic-project', name: 'Synthetic project' } })) });
  return file;
}

test('Cursor first collection applies from-now scope to authentic-format local imports before deciding to process', async t => {
  const { roots, deps, calls } = await fixture(t);
  delete deps.collect;
  const records = await localCursorExport(roots, ['2026-10-12T10:00:00+08:00']);
  const configured = await configureOnboarding('join', options({ kind: 'cursor', history: 'from-now', records }), deps);
  assert.equal(configured.state, 'configured_empty');
  assert.equal(configured.evidence.records, 0);
  assert.deepEqual(configured.evidence.dates, []);
  assert.ok(!calls.includes('refresh'));
});

test('Cursor first collection counts selected diary dates from real message timestamps', async t => {
  const { roots, deps, control } = await fixture(t);
  delete deps.collect;
  control.sourceDates = ['2026-10-11', '2026-10-12'];
  const records = await localCursorExport(roots, ['2026-10-12T03:59:59+08:00', '2026-10-12T04:00:00+08:00']);
  const configured = await configureOnboarding('join', options({ kind: 'cursor', history: 'recent', records }), deps);
  assert.equal(configured.state, 'ready');
  assert.equal(configured.evidence.records, 2);
  assert.deepEqual(configured.evidence.dates, ['2026-10-11', '2026-10-12']);
});

test('new setup records one directory across profiles and state and rejects later directory changes', async t => {
  const { root, roots, deps } = await fixture(t);
  const configured = await configureOnboarding('join', options({ dataDirectory: 'VibeDaysData' }), deps);
  assert.equal(configured.state, 'ready');
  const main = await readJson(path.join(roots.scriptsRoot, '.local', 'config.json'));
  const state = await readJson(path.join(roots.scriptsRoot, '.local', 'onboarding', 'state.json'));
  assert.equal(main.dataDirectory, 'VibeDaysData'); assert.equal(state.data_directory, 'VibeDaysData');
  assert.equal(Object.values(state.bindings)[0].data_directory, 'VibeDaysData');
  const before = await tree(root);
  await assert.rejects(configureOnboarding('join', options({ dataDirectory: 'AIdiaryData' }), deps), { code: 'DATA_ROOT_BINDING_CONFLICT' });
  await assert.rejects(resumeOnboarding({ source: main.sourceId, dataDirectory: 'AIdiaryData', noOpen: true }, deps), { code: 'DATA_ROOT_BINDING_CONFLICT' });
  assert.deepEqual(await tree(root), before);
});

test('interrupted initial setup resumes only its saved directory choice', async t => {
  const { root, roots, deps, control } = await fixture(t);
  control.repositoryFailure = true;
  const pending = await configureOnboarding('join', options({ dataDirectory: 'AIdiaryData' }), deps);
  assert.equal(pending.state, 'action_required');
  assert.equal((await readJson(path.join(roots.scriptsRoot, '.local', 'onboarding', 'state.json'))).data_directory, 'AIdiaryData');
  const before = await tree(root);
  await assert.rejects(resumeOnboarding({ source: pending.source_id, dataDirectory: 'VibeDaysData', noOpen: true }, deps), { code: 'DATA_ROOT_BINDING_CONFLICT' });
  assert.deepEqual(await tree(root), before);
  control.repositoryFailure = false;
  assert.equal((await resumeOnboarding({ source: pending.source_id, dataDirectory: 'AIdiaryData', noOpen: true }, deps)).state, 'ready');
});
