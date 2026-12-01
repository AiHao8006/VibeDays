import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { scriptsRoot, workspaceRoot, readJson, atomicJson, hash, modelSettings, modelExecution, loadConfig, findCodexExecutable, acquireConfigurationLock, acquireLock, validSourceId, diaryDate, dayBoundaryHour, processAlive } from '../core/common.mjs';
import { getAgent, getDefaultAgents } from '../core/extensions.mjs';
import { createSourceIdentity } from '../core/source-packet.mjs';
import { inspectDiaryRepository, initializeDiaryRepository, createDiaryRepository, readExistingDiaryRemote } from './onboarding-repository.mjs';
import { normalizeHistoryScope, applyHistoryScope } from '../core/history-scope.mjs';
import { assertCollectorPath, assertUpdateWriter, effectiveSourceRoot } from '../core/engine.mjs';
import { runRefresh, getStatus } from '../core/workflow.mjs';
import { runSync } from '../core/sync.mjs';
import { verifySources } from '../core/verification.mjs';
import { registerSkillDiscovery } from './skill-discovery.mjs';
import { openDiary } from './agent.mjs';
import { validateGrokOutput } from '../processing/model-common.mjs';
import { initializeDesktopSettingsForSetup } from './desktop-settings.mjs';
import { initializePreferences, readSourcePreferencesDocument } from '../core/preferences.mjs';
import { beginOptionalFeatureSetup, optionalFeatureSetup, recordOptionalFeatureOpen, configureOptionalFeatures } from './onboarding-features.mjs';
import { resolveInstallationDataRoot } from '../shared/installation-data.mjs';
import { matchesSessionContract } from '../processing/backends/agent-session/protocol.mjs';
import { isLunaBackend, LATEST_LUNA_MODEL } from '../processing/luna-policy.mjs';
import { apiCredentialsFile, inspectApiCredentials, OPENAI_BACKEND } from '../processing/backends/openai-api/credentials.mjs';
import { resolveProcessingModel } from '../processing/registry.mjs';

const fail = (code, message) => Object.assign(new Error(message), { code, category: 'onboarding' });
const exists = async file => Boolean(await fs.stat(file).catch(() => null));
const safeKind = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,59}$/.test(value);
const adapterFor = kind => getDefaultAgents().find(adapter => !adapter.fallback && (adapter.id === kind || adapter.aliases?.includes(kind) || adapter.matches?.(kind))) || getDefaultAgents().find(adapter => adapter.fallback);
const family = kind => { const adapter = adapterFor(kind); return adapter?.fallback ? kind : adapter?.id || kind; };
const canonical = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
const rootsFor = dependencies => dependencies.roots || { scriptsRoot, workspaceRoot };
const statePath = roots => path.join(roots.scriptsRoot, '.local', 'onboarding', 'state.json');
const configuration = async (roots, options = {}) => ({ ...roots, localRoot: path.join(roots.scriptsRoot, '.local'), runtimeRoot: path.join(roots.scriptsRoot, '.local'), ...await resolveInstallationDataRoot(roots, { allowMissing: true, ...options }) });

function rejectCredentialRemote(remote) {
  if (typeof remote !== 'string' || /[\r\n\0]|gh[pousr]_|github_pat_|bearer\s/i.test(remote)) throw fail('ONBOARDING_REMOTE_INVALID', 'Use a repository address without credentials.');
  if (remote.includes('://')) {
    let url;
    try { url = new URL(remote); } catch { throw fail('ONBOARDING_REMOTE_INVALID', 'Use a valid repository address.'); }
    if (url.password || url.username && url.username !== 'git' || url.search || url.hash) throw fail('ONBOARDING_REMOTE_CREDENTIALS', 'Repository addresses cannot contain credentials or query parameters.');
  }
  return remote;
}

async function existingRemote(roots, base = null) {
  const remote = await readExistingDiaryRemote(base || await configuration(roots));
  return remote === null ? null : rejectCredentialRemote(remote);
}

async function profiles(roots) {
  const directory = path.join(roots.scriptsRoot, '.local'), result = new Map();
  for (const file of [path.join(directory, 'config.json'), ...(await fs.readdir(path.join(directory, 'profiles')).catch(error => { if (error.code === 'ENOENT') return []; throw error; })).filter(name => name.endsWith('.json')).map(name => path.join(directory, 'profiles', name))]) {
    const value = await readJson(file);
    if (value && validSourceId(value.sourceId)) result.set(value.sourceId, { value, file });
  }
  return [...result.values()];
}

function collectorOptions(kind, options, dependencies, existing = null) {
  const adapter = adapterFor(kind);
  if (!adapter?.collectorOptions) throw fail('AGENT_UNSUPPORTED', 'No installed record adapter supports this agent.');
  const collector = adapter.collectorOptions(kind, options, dependencies, existing);
  return { ...collector, recordRoot: canonical(collector.recordRoot) };
}

function matchingProfiles(values, kind, collector, dependencies) {
  return values.filter(item => family(item.value.sourceKind || 'codex') === family(kind) && collectorOptions(kind, {}, dependencies, item.value).recordRoot === collector.recordRoot);
}

function selectedProcessing(options, existing = null) {
  if (!options.backend) return null;
  const defaults = existing?.backend === options.backend ? existing : options.backend === 'agent-session' ? adapterFor(options.kind)?.defaultSessionProcessing : null;
  const model = options.model || defaults?.model || (isLunaBackend(options.backend) ? LATEST_LUNA_MODEL : 'grok-4.7');
  const defaultReasoning = model === defaults?.model ? defaults.reasoning : model === 'composer-2.5' ? 'default' : isLunaBackend(options.backend) ? 'high' : 'low';
  const processing = { backend: options.backend, model, reasoning: options.reasoning || defaultReasoning, ...(model === 'composer-2.5' ? { fast: false } : {}) };
  modelSettings({ processing });
  return processing;
}

/** Does not call loadConfig, scan history, create identities, or write directories. */
export async function inspectOnboarding(options = {}, dependencies = {}) {
  const roots = rootsFor(dependencies), base = await configuration(roots, { dataDirectory: options.dataDirectory ?? null }), savedProfiles = await profiles(roots);
  const namedProfile = options.source ? savedProfiles.find(item => item.value.sourceId === options.source) : null;
  if (options.source && !namedProfile) throw fail('ONBOARDING_SOURCE_NOT_FOUND', 'The requested source has not been configured in this installation.');
  const kind = options.kind || namedProfile?.value.sourceKind || savedProfiles[0]?.value.sourceKind;
  if (!kind) throw fail('ONBOARDING_KIND_REQUIRED', 'Identify the actual selected record platform using --kind.');
  if (!safeKind(kind)) throw fail('ONBOARDING_KIND_INVALID', 'Provide the actual coding agent kind.');
  const sameFamily = savedProfiles.filter(item => family(item.value.sourceKind || 'codex') === family(kind));
  const collector = collectorOptions(kind, options, dependencies, namedProfile?.value || (sameFamily.length === 1 ? sameFamily[0].value : null));
  const state = await readJson(statePath(roots), { schema_version: 1, bindings: {} });
  const bindingKey = hash({ kind: family(kind), recordRoot: collector.recordRoot });
  const bound = state.bindings?.[bindingKey];
  const candidateProfiles = matchingProfiles(savedProfiles, kind, collector, dependencies);
  const adapter = adapterFor(kind);
  const originalCodex = adapter.processingHome?.(collector, dependencies) || path.join(dependencies.userHome || os.homedir(), '.codex');
  const executable = dependencies.findCodexExecutable ? await dependencies.findCodexExecutable(originalCodex) : await findCodexExecutable(originalCodex);
  const executableFound = Boolean(executable && (path.isAbsolute(executable) ? await exists(executable) : (await Promise.all((process.env.PATH || '').split(path.delimiter).filter(Boolean).map(directory => exists(path.join(directory, executable))))).some(Boolean)));
  const codexLogin = await exists(path.join(originalCodex, 'auth.json'));
  const api = await inspectApiCredentials(base, { backend: OPENAI_BACKEND, model: LATEST_LUNA_MODEL });
  const processingOptions = [
    { backend: 'codex-cli', model: LATEST_LUNA_MODEL, reasoning: 'high', executable_found: executableFound, login_present: codexLogin, verified: false, requires_session: false, recommended: true },
    { backend: OPENAI_BACKEND, model: LATEST_LUNA_MODEL, reasoning: 'high', verified: api.verified === true, requires_session: false, requires_api_key: true, credential_present: api.configured },
    ...(adapter.defaultSessionProcessing ? [{ ...adapter.defaultSessionProcessing, verified: false, requires_session: true, requires_selected_model: true, evidence: 'producer_attested' }] : []),
    { backend: 'xai-api', model: 'grok-4.7', reasoning: 'low', credential_present: Boolean(process.env.XAI_API_KEY), verified: false, requires_session: false, requires_api_key: true },
    { backend: 'agent-session', model: 'grok-4.7', reasoning: 'low', verified: false, requires_session: true, requires_selected_model: true, evidence: 'producer_attested' },
  ];
  const existing = candidateProfiles.length === 1 ? candidateProfiles[0].value : null;
  const configuredRemote = bound?.remote || state.remote || existing?.dataRemote || await existingRemote(roots, base);
  const requiredChoices = [!options.remote && !options.repositoryName && !configuredRemote && 'repository', !options.backend && !bound?.processing && !existing && 'processing', !options.history && !bound?.history_scope && !existing && 'history'].filter(Boolean);
  const result = { state: bound?.state || 'not_configured', installation: roots.workspaceRoot, data_directory: base.dataDirectory, data_root: base.dataRoot, kind, collector, binding_key: bindingKey, source_id: bound?.source_id || null, existing_sources: candidateProfiles.map(item => ({ source_id: item.value.sourceId, kind: item.value.sourceKind, label: item.value.sourceLabel, processing: item.value.processing || null, history_scope: item.value.historyScope || { mode: 'all' } })), node: { version: process.version, supported: Number(process.versions.node.split('.')[0]) >= 24 }, processing_options: processingOptions, required_choices: requiredChoices, next: 'Choose only missing repository, model and history values, then run setup create or setup join.' };
  if (requiredChoices.includes('processing')) {
    result.processing_choice = {
      default_backend: 'codex-cli', default_model: LATEST_LUNA_MODEL, default_reasoning: 'high',
      prompt: 'Use the latest Luna through Codex (default) or an API key? Both default to high reasoning. You can tell your Agent to change the backend or model later.',
      api_setup: { init: 'processing --api-init', test: 'processing --api-test', file: apiCredentialsFile(base) },
    };
  }
  if (options.remote) {
    try { result.repository = await (dependencies.inspectRepository || inspectDiaryRepository)(base, { remote: options.remote, ...(dependencies.repositoryOptions || {}) }); }
    catch (error) { result.repository = { state: 'action_required', code: error.code || 'REPOSITORY_INSPECTION_FAILED' }; }
  }
  return result;
}

const publicBinding = binding => ({ source_id: binding.source_id, kind: binding.kind, label: binding.label, state: binding.state, completed_steps: binding.completed_steps || [], processing: binding.processing, history_scope: binding.history_scope, remote: binding.remote, diary_id: binding.diary_id, evidence: binding.evidence || null, error: binding.error || null, next: binding.next || null, ...(binding.pending_request ? { pending_request: binding.pending_request } : {}) });

export async function readOnboardingStatus(options = {}, dependencies = {}) {
  const roots = rootsFor(dependencies), state = await readJson(statePath(roots));
  if (!state) return { state: 'not_configured', bindings: [], next: 'setup inspect' };
  const bindings = [];
  for (const item of Object.values(state.bindings || {}).filter(value => !options.source || value.source_id === options.source)) {
    let current = item;
    if (['running', 'processing'].includes(item.state) && item.config_file) {
      const profile = await readJson(item.config_file, {}), local = path.join(roots.scriptsRoot, '.local');
      const runtime = profile.runtimeMode === 'root' ? local : path.join(local, 'profiles', item.source_id);
      const owner = await readJson(path.join(runtime, 'onboarding.lock'));
      if (!owner || processAlive(owner.pid) === false) current = { ...item, state: 'action_required', error: 'ONBOARDING_INTERRUPTED', next: 'setup resume --source ' + item.source_id };
    }
    bindings.push(current);
  }
  return { state: bindings.length === 1 ? bindings[0].state : 'configured_sources', remote: state.remote, diary_id: state.diary_id, bindings: await Promise.all(bindings.map(async binding => {
    const followup = await optionalFeatureSetup({ ...await configuration(roots), sourceId: binding.source_id });
    const active = binding.config_file ? await loadConfig({ roots, sourceId: binding.source_id, readOnly: true }).catch(() => null) : null;
    return { ...publicBinding(binding), ...(active ? { effective_processing: active.desktopSettings.processing } : {}), ...(followup ? { optional_features: followup.optional_features } : {}) };
  })) };
}

function validateExistingChoices(existing, options, processing) {
  if (processing && hash(processing) !== hash(existing.processing || modelExecution(existing.value || {}).backend)) throw fail('ONBOARDING_PROCESSING_ALREADY_BOUND', 'Use the processing command to change the saved model for this source, then continue with setup resume --source <source-id>.');
  if (options.history && options.history !== (existing.history_scope?.mode || 'all')) throw fail('ONBOARDING_HISTORY_ALREADY_BOUND', 'This source already has a history range. Reconnecting keeps it; use an explicit history migration to change it.');
}

async function loadBoundConfig(roots, binding, dependencies) {
  return (dependencies.loadConfig || loadConfig)({ sourceId: binding.source_id, roots });
}

async function findBinding(options, dependencies) {
  const roots = rootsFor(dependencies), state = await readJson(statePath(roots));
  if (!state) throw fail('ONBOARDING_NOT_CONFIGURED', 'Run setup inspect and configure the source first.');
  const matches = Object.entries(state.bindings || {}).filter(([, value]) => options.source ? value.source_id === options.source : options.kind ? family(value.kind) === family(options.kind) && (!options.recordRoot || value.record_root === canonical(options.recordRoot)) : true);
  if (matches.length !== 1) throw fail('ONBOARDING_SOURCE_REQUIRED', 'Specify the actual source ID when multiple configured sources exist.');
  await configuration(roots, { dataDirectory: options.dataDirectory ?? null });
  return { roots, state, bindingKey: matches[0][0], binding: matches[0][1] };
}

export async function configureOnboarding(action, options = {}, dependencies = {}) {
  if (!['create', 'join'].includes(action)) throw fail('ONBOARDING_ACTION_INVALID', 'Use setup create or setup join.');
  const roots = rootsFor(dependencies), base = await configuration(roots, { dataDirectory: options.dataDirectory ?? null }), kind = options.kind;
  if (options.remote) rejectCredentialRemote(options.remote);
  if (!safeKind(kind)) throw fail('ONBOARDING_KIND_REQUIRED', 'Identify the actual coding agent using --kind.');
  const known = await profiles(roots), sameFamily = known.filter(item => family(item.value.sourceKind || 'codex') === family(kind));
  const preferred = options.source ? sameFamily.find(item => item.value.sourceId === options.source) : sameFamily.length === 1 ? sameFamily[0] : null;
  const collector = collectorOptions(kind, options, dependencies, preferred?.value), bindingKey = hash({ kind: family(kind), recordRoot: collector.recordRoot });
  const lock = await acquireConfigurationLock(base);
  try {
    const state = await readJson(statePath(roots), { schema_version: 1, bindings: {} });
    // Recheck under the same lock used by source creation. The selected path
    // survives interrupted setup and cannot change with an added Agent.
    const selectedDirectory = await configuration(roots, { dataDirectory: base.dataDirectory });
    if (selectedDirectory.dataRoot !== base.dataRoot) throw fail('DATA_ROOT_BINDING_CONFLICT', 'The installation data-directory binding changed.');
    let binding = state.bindings[bindingKey];
    let selected = selectedProcessing(options, binding?.processing);
    const alreadyReady = binding?.state === 'ready';
    if (binding && options.source && options.source !== binding.source_id) throw fail('ONBOARDING_SOURCE_CONFLICT', 'The selected source does not match this existing record endpoint.');
    if (binding) validateExistingChoices(binding, options, selected);
    if (binding?.config_file) {
      const currentProfile = await readJson(binding.config_file, {});
      const runtime = currentProfile.runtimeMode === 'root' ? base.localRoot : path.join(base.localRoot, 'profiles', binding.source_id);
      for (const name of ['onboarding.lock', 'data-action.lock', 'collector.lock']) {
        const owner = await readJson(path.join(runtime, name));
        if (owner?.pid && processAlive(owner.pid) !== false) return { ...publicBinding(binding), state: 'running', busy: true, next: 'setup status --source ' + binding.source_id };
      }
    }
    const candidates = matchingProfiles(await profiles(roots), kind, collector, dependencies);
    if (!binding && candidates.length > 1 && !options.source) throw fail('ONBOARDING_SOURCE_REQUIRED', 'Multiple sources match this record endpoint; specify the real source ID.');
    const adopted = options.source ? candidates.find(item => item.value.sourceId === options.source) : candidates[0];
    if (options.source && !adopted && !binding) throw fail('ONBOARDING_SOURCE_NOT_FOUND', 'The requested existing source is not associated with this record endpoint.');
    if (!binding && adopted) {
      const value = adopted.value, execution = modelExecution(value), oldProcessing = value.processing || { backend: execution.backend, model: modelSettings(value).model, reasoning: modelSettings(value).reasoning };
      binding = { source_id: value.sourceId, writer_id: value.writerId, kind: value.sourceKind || kind, record_root: collector.recordRoot, label: value.sourceLabel || kind, config_file: adopted.file, processing: oldProcessing, history_scope: value.historyScope || normalizeHistoryScope('all'), completed_steps: [], state: 'configuring' };
      if (!binding.writer_id) throw fail('ONBOARDING_IDENTITY_RECOVERY_REQUIRED', 'Recover the original writer identity before reconnecting this source.');
      selected = selectedProcessing(options, binding.processing);
      validateExistingChoices(binding, options, selected);
    }
    const proposedRemote = options.remote || binding?.remote || state.remote || adopted?.value.dataRemote || await existingRemote(roots, base);
    const missing = [!proposedRemote && !(action === 'create' && (options.repositoryName || binding?.repository_request?.name)) && 'repository', !binding && !selected && 'processing', !binding && !options.history && 'history'].filter(Boolean);
    if (missing.length) return { state: 'action_required', required_choices: missing, next: 'Select the missing repository, model and history values together; no source has been created.' };
    if (!binding && selected?.backend === OPENAI_BACKEND) {
      const api = await inspectApiCredentials(base, selected);
      if (!api.verified) {
        const test = selected.model === LATEST_LUNA_MODEL ? 'processing --api-test' : 'processing --api-test --model ' + selected.model;
        return { state: 'action_required', required_choices: [api.configured ? 'api_connection_test' : 'api_credentials'], error: api.error_code, file: apiCredentialsFile(base), next: api.configured ? 'Run ' + test + ' and resume setup after it passes.' : 'Run processing --api-init. Fill in the trusted HTTPS endpoint and API key in the private file, then run ' + test + ' and continue setup.' };
      }
    }
    if (!binding) {
      const identity = createSourceIdentity({ kind, label: options.label || `${os.hostname()} ${kind}`, sourceId: `${adapterFor(kind).sourcePrefix || kind}-${crypto.randomUUID().slice(0, 12)}` });
      binding = { source_id: identity.sourceId, writer_id: identity.writerId, kind, record_root: collector.recordRoot, label: identity.sourceLabel, data_directory: base.dataDirectory, processing: selected, history_scope: normalizeHistoryScope(options.history, { now: dependencies.now || new Date() }), completed_steps: [], state: 'configuring' };
    }
    const remote = proposedRemote || binding.repository_request?.remote;
    if (action === 'join' && !remote || action === 'create' && !remote && !options.repositoryName) return { state: 'action_required', required_choices: ['repository'], next: 'Provide --remote for your diary repository, or --repository-name to create a private one.' };
    binding.repository_request ||= { action, remote: remote || null, owner: options.owner || null, name: options.repositoryName || null };
    if (options.repositoryName && options.repositoryName !== binding.repository_request.name) throw fail('ONBOARDING_REPOSITORY_ALREADY_SELECTED', 'Continue the originally selected repository instead of creating another one.');
    state.bindings[bindingKey] = binding;
    state.data_directory = base.dataDirectory;
    await atomicJson(await assertCollectorPath(base, statePath(roots)), state);
    let repository;
    try {
      const repositoryConfig = { ...base, dataRemote: state.remote || adopted?.value.dataRemote, diaryId: state.diary_id || adopted?.value.diaryId };
      const repositoryOptions = { ...(dependencies.repositoryOptions || {}), remote };
      if (remote) repository = await (dependencies.initializeRepository || initializeDiaryRepository)(repositoryConfig, repositoryOptions);
      else {
        const created = await (dependencies.createRepository || createDiaryRepository)(repositoryConfig, { ...repositoryOptions, owner: binding.repository_request.owner, name: binding.repository_request.name, create: true });
        binding.repository_request.remote = created.remote;
        await atomicJson(statePath(roots), state);
        repository = await (dependencies.initializeRepository || initializeDiaryRepository)(repositoryConfig, { ...repositoryOptions, remote: created.remote });
      }
      if (state.diary_id && state.diary_id !== repository.diary_id) throw fail('ONBOARDING_DIARY_CONFLICT', 'This installation is already bound to another diary.');
      state.remote = repository.remote; state.diary_id = repository.diary_id;
      Object.assign(binding, { remote: state.remote, diary_id: state.diary_id, state: 'configured', next: 'setup resume', error: null });
      binding.completed_steps = [...new Set([...binding.completed_steps, 'repository', 'source'])];
      const allProfiles = await profiles(roots), mainFile = path.join(roots.scriptsRoot, '.local', 'config.json');
      const file = binding.config_file || (allProfiles.length ? path.join(roots.scriptsRoot, '.local', 'profiles', binding.source_id + '.json') : mainFile);
      const old = await readJson(file, {});
      const stored = await readSourcePreferencesDocument({ ...base, sourceId: binding.source_id });
      const profilePorts = await Promise.all(allProfiles.map(async item => (await readSourcePreferencesDocument({ ...base, sourceId: item.value.sourceId }))?.port ?? item.value.port ?? (adapterFor(item.value.sourceKind || 'codex').defaultPort || 4318)));
      const port = options.port ? Number(options.port) : stored?.port ?? old.port ?? (() => { const used = new Set(profilePorts); let value = adapterFor(kind).defaultPort || 4318; while (used.has(value)) value++; return value; })();
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw fail('ONBOARDING_PORT_INVALID', 'Invalid diary service port.');
      const profileProcessing = old.processing || (adopted ? null : binding.processing);
      const profile = { ...old, ...(!old.sourceId ? { dataDirectory: base.dataDirectory } : {}), sourceId: binding.source_id, writerId: binding.writer_id, sourceKind: binding.kind, sourceLabel: binding.label, recordRoot: binding.record_root, recordAdapter: collector.recordAdapter, historyScope: binding.history_scope, processing: profileProcessing, model: modelSettings({ processing: binding.processing }).model, reasoning: binding.processing.reasoning, grokBackend: binding.processing.backend === 'xai-api' ? 'api' : 'external', dataRemote: binding.remote, diaryId: binding.diary_id, port, runtimeMode: old.runtimeMode || (file === mainFile ? 'root' : 'profile'), ...adapterFor(kind).profileFields?.(binding, old, options, dependencies) };
      if (profile.runtimeMode === 'profile') profile.runtimeProfile = binding.source_id;
      binding.config_file = file;
      const initialized = await initializePreferences(base, profile, options.port ? { port } : {});
      await atomicJson(await assertCollectorPath(base, file), initialized.local);
      if (!alreadyReady && !binding.desktop_processing_initialized) {
        const runtimeRoot = profile.runtimeMode === 'root' ? base.localRoot : path.join(base.localRoot, 'profiles', binding.source_id);
        await initializeDesktopSettingsForSetup({ ...base, scriptsRoot: roots.scriptsRoot, runtimeRoot, configFile: file, sourceId: binding.source_id, sourceKind: binding.kind, writerId: binding.writer_id }, binding.processing, lock);
        binding.desktop_processing_initialized = true;
      }
      await adapterFor(kind).afterConfigure?.(base, profile, file);
      await atomicJson(await assertCollectorPath(base, path.join(base.dataRoot, '.aidiary.json')), { schema_version: 1, application: 'aidiary', diary_id: binding.diary_id });
      await atomicJson(statePath(roots), state);
    } catch (error) {
      const next = error.code === 'ONBOARDING_GITHUB_CLI_REQUIRED' ? 'Reuse an authenticated gh CLI or install it inside this project, then complete the normal GitHub login and run setup resume --source ' + binding.source_id : 'Complete the indicated repository login or fix the target, then run setup resume --source ' + binding.source_id;
      Object.assign(binding, { state: 'action_required', error: error.code || 'REPOSITORY_CONFIGURATION_FAILED', next });
      await atomicJson(statePath(roots), state);
      return publicBinding(binding);
    }
  } finally { await lock.release(); }
  return resumeOnboarding({ ...options, source: (await readJson(statePath(roots))).bindings[bindingKey].source_id }, dependencies);
}

async function collectFirst(config, options) {
  await assertUpdateWriter(config);
  const adapter = await getAgent(config);
  const lock = await acquireLock(config, await assertCollectorPath(config, path.join(config.runtimeRoot, 'collector.lock')), { kind: 'onboarding-collector', sourceId: config.sourceId });
  try { return await adapter.collect(config, { records: options.records, heldLock: lock }); }
  finally { await lock.release(); }
}

export async function resumeOnboarding(options = {}, dependencies = {}) {
  const { roots, state, bindingKey, binding } = await findBinding(options, dependencies), base = await configuration(roots, { dataDirectory: options.dataDirectory ?? null });
  if (!binding.config_file || !binding.diary_id) {
    if (binding.repository_request) return configureOnboarding(binding.repository_request.action, { ...options, dataDirectory: base.dataDirectory, kind: binding.kind, recordRoot: binding.record_root, remote: binding.repository_request.remote || undefined, repositoryName: binding.repository_request.name || undefined, owner: binding.repository_request.owner || undefined }, dependencies);
    return { ...publicBinding(binding), next: 'Repeat setup create/join after completing the repository requirement.' };
  }
  let config = await loadBoundConfig(roots, binding, dependencies);
  if (binding.state !== 'ready' && !binding.desktop_processing_initialized) {
    const configurationLock = await acquireConfigurationLock(base);
    try {
      await initializeDesktopSettingsForSetup({ ...config, configFile: binding.config_file }, binding.processing, configurationLock);
      binding.desktop_processing_initialized = true;
      const current = await readJson(statePath(roots), state);
      current.bindings[bindingKey] = binding;
      await atomicJson(statePath(roots), current);
    } finally { await configurationLock.release(); }
    config = await loadBoundConfig(roots, binding, dependencies);
  }
  let lock;
  try { lock = await acquireLock(config, await assertCollectorPath(config, path.join(config.runtimeRoot, 'onboarding.lock')), { kind: 'onboarding', sourceId: config.sourceId }); }
  catch (error) { if (error.code === 'LOCKED') return { ...publicBinding(binding), state: 'running', busy: true, next: 'setup status --source ' + binding.source_id }; throw error; }
  const save = async patch => {
    Object.assign(binding, patch);
    const configurationLock = await acquireConfigurationLock(base);
    try { const current = await readJson(statePath(roots), state); current.bindings[bindingKey] = binding; await atomicJson(statePath(roots), current); }
    finally { await configurationLock.release(); }
  };
  try {
    await save({ state: 'running', error: null, pending_request: null, next: null });
    if (config.processing?.backend === OPENAI_BACKEND && config.desktopProcessing?.canManualRefresh === false) {
      throw fail(config.desktopProcessing.errorCode || 'OPENAI_API_TEST_REQUIRED', 'Verify the private OpenAI API settings before resuming.');
    }
    const synchronization = await (dependencies.sync || runSync)(config, { pullOnly: true });
    if (synchronization.code || synchronization.busy || ['offline', 'failed', 'pending'].includes(synchronization.state)) throw fail(synchronization.code || 'SYNC_NOT_COMPLETED', 'Repository synchronization has not completed.');
    const snapshot = await (dependencies.collect || collectFirst)(config, options), count = snapshot.stats?.messages ?? snapshot.messages?.length ?? snapshot.days?.reduce((sum, item) => sum + item.messages.length, 0) ?? 0;
    const scopeEvidence = { records: count, dates: snapshot.days?.map(item => item.date).sort() || [], coverage: snapshot.errors?.length ? 'partial' : snapshot.evidenceCoverage || 'partial', omissions: snapshot.errors?.map(item => item.code) || [] };
    const discovery = await (dependencies.registerSkill || registerSkillDiscovery)({ ...roots, userDirectory: dependencies.userSkillDirectory }, { scope: options.skillScope || 'user' });
    if (!count) {
      await save({ state: 'configured_empty', evidence: { ...scopeEvidence, model_chain_verified: false, repository_head: synchronization.revision || null, discovery }, completed_steps: [...new Set([...binding.completed_steps, 'discovery'])], next: 'The installation is configured. Collect new records, then synchronize; the model/publication chain has not yet been verified.' });
      await beginOptionalFeatureSetup(config);
      const opened = options.noOpen ? null : await recordOptionalFeatureOpen(config, await (dependencies.open || openDiary)(config));
      return { ...publicBinding(binding), effective_processing: config.processing ?? null, ...await optionalFeatureSetup(config), ...(opened ? { diary: opened } : {}) };
    }
    await save({ state: 'processing', evidence: scopeEvidence });
    if (!dependencies.refresh) {
      await resolveProcessingModel(config);
      config.lunaOperationPinned = true;
    }
    await (dependencies.refresh || (value => runRefresh(value, { resumeLocalPublication: true })))(config);
    const status = await (dependencies.status || getStatus)(config);
    if (status.data_action?.state !== 'completed' || status.sync?.state !== 'synced' || status.sync?.pending !== false || status.integration?.usable !== true) throw fail('ONBOARDING_FIRST_RUN_INCOMPLETE', 'Processing, upload and integration must all complete before onboarding is ready.');
    const verification = await (dependencies.verify || verifySources)({ ...config, viewer: true, codexHome: null, codexExe: null }, { expectedSources: [config.sourceId] });
    const source = verification.sources?.find(item => item.source_id === config.sourceId);
    if (!verification.verified || !source || source.days < scopeEvidence.dates.length || !Array.isArray(source.dates) || scopeEvidence.dates.some(date => !source.dates.includes(date))) throw fail('ONBOARDING_COVERAGE_NOT_VERIFIED', 'The published diary does not cover all selected dates.');
    const modelEvidence = dependencies.modelEvidence ? await dependencies.modelEvidence(config) : await readModelEvidence(config);
    if (!modelEvidence.length) throw fail('ONBOARDING_MODEL_NOT_VERIFIED', 'No successful model receipts were found for the selected execution backend.');
    await save({ state: 'ready', evidence: { ...scopeEvidence, model_chain_verified: true, model_receipts: modelEvidence, repository_head: status.sync.revision, source_version: source.version, web_data_verified: true, verification_type: 'http_published_data', verification, discovery }, completed_steps: [...new Set([...binding.completed_steps, 'discovery', 'collection', 'processing', 'publication', 'upload', 'integration', 'web'])], next: 'Open diary, Synchronize diary, or View status through the vibedays skill.' });
    await beginOptionalFeatureSetup(config);
    const opened = options.noOpen ? null : await recordOptionalFeatureOpen(config, await (dependencies.open || openDiary)(config));
    return { ...publicBinding(binding), effective_processing: config.processing ?? null, ...await optionalFeatureSetup(config), ...(opened ? { diary: opened } : {}) };
  } catch (error) {
    const awaiting = ['AGENT_SESSION_REQUIRED', 'GROK_EXTERNAL_REQUIRED'].includes(error.code);
    const blocker = error.code || (/Codex.*登录|登录.*Codex|Codex.*login|login.*Codex/i.test(error.message || '') ? 'ONBOARDING_CODEX_AUTH_REQUIRED' : 'ONBOARDING_FAILED');
    const next = awaiting ? 'Read the pending request, fulfill it using the selected real model, import its result, and run setup resume.' : blocker === 'ONBOARDING_CODEX_AUTH_REQUIRED' ? 'Complete the normal Codex login in this device’s user environment, then run setup resume. Do not paste credentials into chat.' : 'Resolve the indicated authentication, export, network or validation requirement, then run setup resume. Existing diaries and checkpoints are retained.';
    await save({ state: awaiting ? 'awaiting_agent_result' : 'action_required', error: blocker, ...(error.requestPath ? { pending_request: { request_path: error.requestPath, result_path: error.resultPath, prompt_hash: error.promptHash } } : {}), next });
    return publicBinding(binding);
  } finally { await lock.release(); }
}

export async function readModelEvidence(config) {
  const execution = modelExecution(config), selected = modelSettings(config), receipts = [];
  const sourceRoot = await effectiveSourceRoot(config), publication = await readJson(path.join(sourceRoot, 'publication.json'));
  const integrated = await readJson(path.join(config.dataRoot, 'integrated', 'active.json'));
  if (!publication?.packet_digest || !integrated?.version || !/^[a-z0-9-]+$/.test(integrated.version)) return [];
  const manifest = await readJson(await assertCollectorPath(config, path.join(config.dataRoot, 'integrated', 'versions', integrated.version, 'manifest.json')));
  if (manifest?.created_by !== config.sourceId || manifest.model !== selected.model || manifest.reasoning_effort !== selected.reasoning || !Array.isArray(manifest.receipt_ids) || !manifest.receipt_ids.length || new Set(manifest.receipt_ids).size !== manifest.receipt_ids.length || manifest.receipt_ids.some(id => typeof id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))) return [];
  const groups = [];
  // Integrated facts can retain receipts from other sources/devices. Their
  // missing private files remain historical manifest references, not evidence
  // that this source executed a model. Present local files still validate fully.
  groups.push({ stage: 'integration', allowMissing: true, files: manifest.receipt_ids.map(id => path.join(config.runtimeRoot, 'receipts', id + '.json')) });
  const adapter = await getAgent(config);
  const sourceReceipts = await adapter.publicationReceipts?.(config, { sourceRoot, selected }) || [];
  if (sourceReceipts.length) groups.push({ stage: 'source_publication', files: sourceReceipts });
  const curationRoot = path.join(config.runtimeRoot, 'source-curation');
  for (const directory of await fs.readdir(curationRoot).catch(error => { if (error.code === 'ENOENT') return []; throw error; })) {
    if (!/^[a-f0-9-]+$/.test(directory)) continue;
    const report = await readJson(path.join(curationRoot, directory, 'report.json'));
    if (report?.source_id === config.sourceId && report.output_hash === publication.packet_digest && report.model === selected.model && report.reasoning_effort === selected.reasoning && Array.isArray(report.receipts) && report.receipts.length) groups.push({ stage: 'source_publication', files: report.receipts });
  }
  if (groups.length < 2) return [];
  for (const group of groups) for (const file of group.files) {
    if (typeof file !== 'string' || !file.includes(path.sep + 'receipts' + path.sep) || !/^[a-f0-9-]+\.json$/i.test(path.basename(file))) return [];
    const target = await assertCollectorPath(config, file);
    let value;
    try { value = await readJson(target); } catch (error) { if (error instanceof SyntaxError) return []; throw error; }
    if (value === null && group.allowMissing && !await exists(target)) continue;
    if (value?.success !== true || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value.id || '') || value.id !== path.basename(file, '.json') || value.source_id !== config.sourceId || value.source_kind != null && value.source_kind !== config.sourceKind || config.processing && value.source_kind !== config.sourceKind || value.provider !== execution.receiptProvider || value.model !== selected.model || value.reasoning_effort !== selected.reasoning || selected.fast === false && value.fast !== false || value.authentication_verified !== execution.authenticationVerified) return [];
    receipts.push({ id: value.id, stage: group.stage, provider: value.provider, model: value.model, reasoning_effort: value.reasoning_effort, verification: execution.verification });
  }
  return ['integration', 'source_publication'].every(stage => receipts.some(receipt => receipt.stage === stage)) ? receipts : [];
}

export async function importSessionResult(options, dependencies = {}) {
  const { roots, binding } = await findBinding(options, dependencies), config = await loadBoundConfig(roots, binding, dependencies);
  if (!options.result) throw fail('ONBOARDING_RESULT_REQUIRED', 'Provide a project-local result file for the pending request.');
  const lock = await acquireLock(config, await assertCollectorPath(config, path.join(config.runtimeRoot, 'collector.lock')), { kind: 'agent-result', sourceId: config.sourceId });
  try {
    const result = await readJson(await assertCollectorPath(config, options.result)), selected = modelSettings(config), execution = modelExecution(config);
    if (execution.backend !== 'agent-session' || !/^[a-f0-9]{64}$/.test(result?.prompt_hash || '') || options.request && options.request !== result.prompt_hash) throw fail('AGENT_SESSION_RESULT_INVALID', 'The result must belong to this source and its real pending request.');
    const directory = config.grokExternalResultsDir, request = await readJson(await assertCollectorPath(config, path.join(directory, 'request-' + result.prompt_hash + '.json')));
    if (!request || !matchesSessionContract(request, selected) || request.prompt_hash !== result.prompt_hash || request.source_id !== config.sourceId || result.source_id !== config.sourceId || !matchesSessionContract(result, selected) || result.operation !== request.operation || result.schema_hash !== request.schema_hash || result.model !== selected.model || result.reasoning_effort !== selected.reasoning || result.provenance?.kind !== execution.receiptProvider || result.provenance?.producer !== execution.producer || !Number.isFinite(Date.parse(result.provenance?.generated_at || ''))) throw fail('AGENT_SESSION_RESULT_INVALID', 'Model, speed, producer, request hashes and source must exactly match the pending request.');
    validateGrokOutput(result.output, request.schema);
    const target = await assertCollectorPath(config, path.join(directory, 'result-' + result.prompt_hash + '.json'));
    await atomicJson(target, result);
    const followup = await optionalFeatureSetup(config);
    const next = followup?.optional_features.pending_request?.prompt_hash === result.prompt_hash ? 'setup features --source ' : 'setup resume --source ';
    return { stored: true, schema_validated: true, evidence: 'producer_attested', result_path: target, next: next + config.sourceId };
  } finally { await lock.release(); }
}

export async function runOnboardingCommand(args = [], dependencies = {}) {
  const action = args[0] || 'inspect', options = {}, names = { '--kind': 'kind', '--source': 'source', '--remote': 'remote', '--repository-name': 'repositoryName', '--owner': 'owner', '--record-root': 'recordRoot', '--records': 'records', '--result': 'result', '--request': 'request', '--backend': 'backend', '--model': 'model', '--reasoning': 'reasoning', '--history': 'history', '--label': 'label', '--port': 'port', '--skill-scope': 'skillScope', '--data-directory': 'dataDirectory', '--set': 'featureChoices' };
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--no-open' && !options.noOpen) { options.noOpen = true; continue; }
    const name = names[args[i]];
    if (!name || Object.hasOwn(options, name) || !args[i + 1] || args[i + 1].startsWith('--')) throw fail('ONBOARDING_ARGUMENT_INVALID', 'Unknown, duplicate or missing setup argument.');
    options[name] = args[++i];
  }
  if (!['inspect', 'create', 'join', 'resume', 'status', 'result', 'features'].includes(action)) throw fail('ONBOARDING_ACTION_INVALID', 'Use setup inspect / create / join / resume / status / result / features.');
  if (options.dataDirectory != null && !['inspect', 'create', 'join', 'resume'].includes(action)) throw fail('ONBOARDING_ARGUMENT_INVALID', '--data-directory is supported by setup inspect/create/join/resume only.');
  if (options.featureChoices != null && action !== 'features') throw fail('ONBOARDING_ARGUMENT_INVALID', '--set is only supported by setup features.');
  if (action === 'features') {
    for (const key of Object.keys(options)) if (!['source', 'featureChoices'].includes(key)) throw fail('ONBOARDING_ARGUMENT_INVALID', 'setup features supports --source and --set only.');
    const { roots, binding } = await findBinding(options, dependencies);
    let choices;
    try { choices = options.featureChoices == null ? null : JSON.parse(options.featureChoices); }
    catch { throw fail('ONBOARDING_FEATURE_CHOICES_INVALID', '--set requires a JSON object of optional feature IDs and boolean values.'); }
    const config = await loadBoundConfig(roots, binding, dependencies);
    const followup = await optionalFeatureSetup(config);
    const needsWork = choices != null || ['action_required', 'initializing'].includes(followup?.optional_features?.state);
    if (needsWork && (dependencies.desktopWork || Object.keys(dependencies).length === 0 && ['win32', 'darwin'].includes(process.platform))) return (dependencies.desktopWork || (await import('./desktop-control.mjs')).runDesktopWork)(config, 'feature-setup', { featureChoices: choices });
    return configureOptionalFeatures(config, choices, dependencies);
  }
  if (action === 'inspect') return inspectOnboarding(options, dependencies);
  if (action === 'status') return readOnboardingStatus(options, dependencies);
  if (action === 'resume') return resumeOnboarding(options, dependencies);
  if (action === 'result') return importSessionResult(options, dependencies);
  return configureOnboarding(action, options, dependencies);
}
