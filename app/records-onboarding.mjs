import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { scriptsRoot, workspaceRoot, atomicJson, readJson, acquireLock, acquireConfigurationLock, loadConfig, validSourceId, hash, modelSettings, normalizeSourcePath } from '../core/common.mjs';
import { getAgent } from '../core/extensions.mjs';
import { assertCollectorPath } from '../core/engine.mjs';
import { makeGit } from '../core/sync.mjs';
import { resolveInstallationDataRoot } from '../shared/installation-data.mjs';
import { inspectDiaryRepository, initializeDiaryRepository, createDiaryRepository, describeDiaryRemote } from './onboarding-repository.mjs';
import { configureRecordsSettings, readRecordsSettings } from './records-settings.mjs';
import { createGitHubClient } from '../core/records/github-client.mjs';
import { validateProtocol } from '../core/records/archive.mjs';
import { validateDesktopSettings, initializeDesktopSettingsForSetup, readDesktopProcessingChoice } from './desktop-settings.mjs';
import { initializePreferences } from '../core/preferences.mjs';
import { LATEST_LUNA_MODEL, isLunaBackend } from '../processing/luna-policy.mjs';
import { beginOptionalFeatureSetup, optionalFeatureSetup, recordOptionalFeatureOpen } from './onboarding-features.mjs';
import { registerSkillDiscovery } from './skill-discovery.mjs';
import { privatePath, validateGrokOutput, MAX_RESPONSE_BYTES, validTimestamp } from '../processing/model-common.mjs';
import { matchesSessionContract } from '../processing/backends/agent-session/protocol.mjs';
import { recordHistoryScope, RECORD_HISTORY_CHOICES } from '../core/records/history.mjs';

const fail = (code, message) => Object.assign(new Error(message), { code, category: 'onboarding' });
const stateFile = roots => path.join(roots.scriptsRoot, '.local', 'onboarding', 'state.json');
const selected = state => Object.values(state?.bindings || {}).find(binding => binding.storage_version === 2 && binding.role === 'main');
const publicBinding = binding => binding ? Object.fromEntries(['source_id', 'kind', 'label', 'state', 'remote', 'diary_id', 'processing', 'processing_deferred', 'upload_local', 'history_scope', 'storage_version', 'role', 'first_integration_verified', 'evidence', 'error', 'pending_request', 'next'].filter(key => binding[key] !== undefined).map(key => [key, binding[key]])) : { state: 'not_configured', next: 'setup inspect' };
const changed = () => fail('ONBOARDING_BINDING_CONFLICT', 'This installation already belongs to another diary or main profile. Preserve it and ask the Agent to inspect the binding.');

async function mainProtocol(base, saved) {
  if (saved?.storageVersion !== 2) return null;
  const protocol = await readJson(path.join(base.dataRoot, 'published', 'protocol.json'));
  if (!protocol) return null;
  validateProtocol(protocol);
  if (saved.diaryId && protocol.diary_id && saved.diaryId !== protocol.diary_id) throw changed();
  return protocol;
}

/** Startup inspects only local enrollment; it must not clone, authenticate or call a model. */
export async function inspectRecordsOnboarding(options = {}, dependencies = {}) {
  const args = ['inspect'];
  for (const [key, flag] of Object.entries({ kind: '--kind', source: '--source', dataDirectory: '--data-directory' })) if (options[key]) args.push(flag, options[key]);
  return runRecordsOnboardingCommand(args, { ...dependencies, inspectRemote: false });
}

function parse(args) {
  const action = args[0] || 'inspect', options = {};
  const fields = { '--kind': 'kind', '--source': 'source', '--remote': 'remote', '--repository-name': 'repositoryName', '--owner': 'owner', '--record-root': 'recordRoot', '--records': 'records', '--backend': 'backend', '--model': 'model', '--reasoning': 'reasoning', '--upload-local': 'uploadLocal', '--history': 'history', '--label': 'label', '--port': 'port', '--skill-scope': 'skillScope', '--data-directory': 'dataDirectory', '--result': 'result', '--request': 'request' };
  if (!['inspect', 'create', 'join', 'status', 'resume', 'result'].includes(action)) throw fail('ONBOARDING_ACTION_INVALID', 'Use setup inspect/create/join/status/resume/result; optional-feature actions use their existing handler.');
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--no-open' && options.noOpen === undefined) { options.noOpen = true; continue; }
    const field = fields[args[i]];
    if (!field || options[field] !== undefined || !args[i + 1] || args[i + 1].startsWith('--')) throw fail('ONBOARDING_ARGUMENT_INVALID', 'Unknown, duplicate or missing setup argument.');
    options[field] = args[++i];
  }
  if (options.history && !['7d', '30d', 'all', 'from-now'].includes(options.history)) throw fail('ONBOARDING_HISTORY_INVALID', 'Choose --history 7d, 30d or all from the Agent selection dialog.');
  if (options.uploadLocal !== undefined) {
    if (!['yes', 'no'].includes(options.uploadLocal)) throw fail('ONBOARDING_UPLOAD_INVALID', 'Use --upload-local yes or no for the submitted local-upload choice.');
    options.uploadLocal = options.uploadLocal === 'yes';
  }
  if (options.kind && !/^[a-z][a-z0-9-]{0,59}$/.test(options.kind) || options.source && !validSourceId(options.source)) throw fail('ONBOARDING_ARGUMENT_INVALID', 'Invalid agent kind or source identity.');
  if (options.recordRoot && !path.isAbsolute(options.recordRoot)) throw fail('ONBOARDING_RECORD_ROOT_INVALID', 'Use an absolute local record root.');
  if (options.skillScope && !['user', 'project'].includes(options.skillScope)) throw fail('ONBOARDING_ARGUMENT_INVALID', 'Skill scope must be user or project.');
  if (options.port && (!/^\d+$/.test(options.port) || Number(options.port) < 1 || Number(options.port) > 65535)) throw fail('ONBOARDING_ARGUMENT_INVALID', 'Port must be an integer from 1 to 65535.');
  if (action !== 'result' && (options.result || options.request)) throw fail('ONBOARDING_ARGUMENT_INVALID', '--request and --result require setup result.');
  return { action, options };
}

function processingChoice(options, existing = null) {
  if (options.backend === 'none') {
    if (options.model || options.reasoning || existing) throw fail('ONBOARDING_PROCESSING_INVALID', 'Deferring processing accepts no model/reasoning and cannot clear an existing processor. Use processing to change it.');
    return null;
  }
  if (!options.backend) {
    if (options.model || options.reasoning) throw fail('ONBOARDING_PROCESSING_INVALID', 'Select an explicit integration backend before its model or reasoning.');
    return existing;
  }
  const model = options.model || (isLunaBackend(options.backend) ? LATEST_LUNA_MODEL : options.backend === 'agent-session' && options.kind === 'cursor' ? 'composer-2.5' : 'grok-4.7');
  const value = { backend: options.backend, model, reasoning: options.reasoning || (isLunaBackend(options.backend) ? 'high' : model === 'composer-2.5' ? 'default' : 'low'), ...(model === 'composer-2.5' ? { fast: false } : {}) };
  validateDesktopSettings({ schemaVersion: 1, processing: value, autoSyncOnOpen: true, browser: 'system' });
  if (existing && JSON.stringify(existing) !== JSON.stringify(value)) throw fail('ONBOARDING_PROCESSING_ALREADY_BOUND', 'Use processing to change the existing main processor, then resume setup. Collector endpoints never need their own model.');
  return value;
}

async function baseConfig(roots, options) {
  const localRoot = path.join(roots.scriptsRoot, '.local');
  const binding = await resolveInstallationDataRoot(roots, { allowMissing: true, dataDirectory: options.dataDirectory || null });
  return { ...roots, ...binding, localRoot, runtimeRoot: localRoot, timezone: 'Asia/Shanghai', dayBoundaryHour: 4, host: '127.0.0.1' };
}

/** The frontend may keep a normal checkout. Upload-only devices never call this. */
export async function checkoutMainRepository(config, remote, repository, options = {}) {
  await assertCollectorPath(config, config.dataRoot);
  const entries = await fs.readdir(config.dataRoot).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  if (entries.length && !entries.includes('.git')) throw fail('ONBOARDING_DATA_NOT_EMPTY', 'Preserve the existing data directory; it is not an empty or recognized Git checkout.');
  await fs.mkdir(config.dataRoot, { recursive: true });
  const git = options.git || await makeGit(config, options);
  if (!entries.includes('.git')) await git(['init', '--initial-branch=main']);
  const status = await git(['status', '--porcelain', '--untracked-files=normal']);
  if (status.stdout.toString('utf8').trim()) throw fail('ONBOARDING_DATA_DIRTY', 'The data checkout has uncommitted work. Ask the Agent to preserve and reconcile it first.');
  const origin = await git(['remote', 'get-url', 'origin'], { allowFailure: true });
  if (origin.code !== 0) await git(['remote', 'add', 'origin', remote]);
  else if ((await describeDiaryRemote(config, origin.stdout.toString('utf8').trim(), options)).identity !== (await describeDiaryRemote(config, remote, options)).identity) throw changed();
  await git(['fetch', '--no-tags', '--depth=1', 'origin', 'refs/heads/main']);
  const head = (await git(['rev-parse', 'FETCH_HEAD^{commit}'])).stdout.toString('utf8').trim();
  if (repository.head && repository.head !== head) throw fail('ONBOARDING_REPOSITORY_CHANGED', 'The diary changed during inspection; retry setup against its current head.');
  const localHead = await git(['rev-parse', '--verify', 'HEAD'], { allowFailure: true });
  if (localHead.code === 0 && (await git(['merge-base', '--is-ancestor', 'HEAD', head], { allowFailure: true })).code !== 0) throw fail('ONBOARDING_DATA_DIVERGED', 'This checkout contains commits absent from the inspected diary branch. Ask the Agent to preserve and reconcile them before joining.');
  await git(['checkout', '-B', 'main', head]);
  return { root: config.dataRoot, revision: head };
}

async function bootstrapProtocol(config, repository, dependencies, now) {
  if (dependencies.bootstrap) return dependencies.bootstrap(config, repository, now);
  const client = dependencies.client || createGitHubClient(config, { allowedPaths: ['published/'] });
  const head = await client.getHead(), body = await client.readFile('published/protocol.json', head.sha);
  const existing = body ? validateProtocol(JSON.parse(body)) : null;
  if (!existing && await fs.stat(path.join(config.dataRoot, 'sources')).catch(() => null)) throw fail('RECORDS_MIGRATION_REQUIRED', 'This diary has historical source data. Run the explicit records migration before using the new setup workflow.');
  const diaryId = existing?.diary_id || repository.diary_id || config.diaryId || crypto.randomUUID();
  if (config.diaryId && diaryId !== config.diaryId) throw changed();
  const protocol = existing || { schema_version: 2, application: 'vibedays', epoch: 1, created_at: now.toISOString(), retention: { record_days: 90, budget_bytes: 1073741824, warning_fraction: 0.75, pressure_fraction: 0.9, emergency_discard_unprocessed: true, history_interval_days: 30 }, maintenance: { active: false } };
  if (!body || !protocol.diary_id) await client.commitFiles({ base: head, files: [{ path: 'published/protocol.json', content: JSON.stringify({ ...protocol, diary_id: diaryId }, null, 2) + '\n' }], message: 'Initialize centralized diary storage' });
  await atomicJson(await assertCollectorPath(config, path.join(config.dataRoot, 'published', 'protocol.json')), { ...protocol, diary_id: diaryId });
  return { diary_id: diaryId, storage_version: 2 };
}

async function pendingBatches(config) {
  const [{ readUploadedRecords }, { readConsumption }, { consumptionCoversBatch }] = await Promise.all([import('../core/records/storage.mjs'), import('../core/records/central-integration.mjs'), import('../core/records/retention-own.mjs')]);
  const inputs = await readUploadedRecords(config);
  let count = 0;
  for (const source of inputs.sources) {
    const consumed = await readConsumption(config, source.source_id, source.metadata.writer_id);
    count += source.batch_files.filter(batch => !consumptionCoversBatch(consumed, batch)).length;
  }
  return count;
}

async function importCentralResult(base, saved, binding, options, dependencies) {
  if (!saved || saved.storageVersion !== 2 || !options.result) throw fail('ONBOARDING_RESULT_REQUIRED', 'Provide a private result file for this configured main installation.');
  const config = await (dependencies.loadConfig || loadConfig)({ roots: { workspaceRoot: base.workspaceRoot, scriptsRoot: base.scriptsRoot }, sourceId: saved.sourceId });
  if (config.processing?.backend !== 'agent-session') throw fail('AGENT_SESSION_RESULT_INVALID', 'The main integration processor must be the selected agent-session backend.');
  const suppliedPath = options.request && path.isAbsolute(options.request) ? options.request : binding?.pending_request?.request_path;
  if (!suppliedPath) throw fail('ONBOARDING_REQUEST_REQUIRED', 'Use the exact private --request path returned by the central workflow.');
  const requestPath = await privatePath(config, suppliedPath), requestStat = await fs.stat(requestPath);
  if (!requestStat.isFile() || requestStat.size > MAX_RESPONSE_BYTES) throw fail('AGENT_SESSION_RESULT_INVALID', 'The request is not a bounded ordinary private JSON file.');
  const request = await readJson(requestPath), selectedModel = modelSettings(config);
  if (!request || request.main_source_id !== saved.sourceId || !validSourceId(request.source_id) || !matchesSessionContract(request, selectedModel) || request.execution_backend !== 'agent-session' || typeof request.input_prompt !== 'string' || request.prompt_hash !== hash(request.input_prompt) || !/^[a-f0-9]{64}$/.test(request.schema_hash || '') || path.basename(requestPath) !== 'request-' + request.prompt_hash + '.json' || options.request && !path.isAbsolute(options.request) && options.request !== request.prompt_hash || options.source && ![saved.sourceId, request.source_id].includes(options.source)) throw fail('AGENT_SESSION_RESULT_INVALID', 'The request must belong to this main installation, endpoint and selected model.');
  let identity;
  if (request.source_id === saved.sourceId) identity = { writer_id: saved.writerId, platform: saved.sourceKind };
  else identity = await readJson(await assertCollectorPath(config, path.join(config.dataRoot, 'records', request.source_id, 'metadata.json')));
  if (!identity || request.source_id !== saved.sourceId && identity.endpoint_id !== request.source_id || request.writer_id !== identity.writer_id || request.source_kind !== identity.platform) throw fail('AGENT_SESSION_RESULT_INVALID', 'The endpoint writer or record platform no longer matches this request.');
  const pointer = await readJson(await privatePath(config, path.join(path.dirname(requestPath), 'pending.json')));
  const resultPath = await privatePath(config, path.join(path.dirname(requestPath), 'result-' + request.prompt_hash + '.json'));
  if (!pointer || pointer.request_path !== requestPath || pointer.result_path !== resultPath || pointer.source_id !== request.source_id || pointer.main_source_id !== saved.sourceId || pointer.writer_id !== request.writer_id || pointer.source_kind !== request.source_kind || pointer.prompt_hash !== request.prompt_hash || pointer.schema_hash !== request.schema_hash || pointer.operation !== request.operation) throw fail('AGENT_SESSION_RESULT_INVALID', 'The pending request pointer does not match the supplied request.');
  const input = await privatePath(config, path.resolve(options.result)), stat = await fs.stat(input);
  if (!stat.isFile() || stat.size > MAX_RESPONSE_BYTES) throw fail('AGENT_SESSION_RESULT_INVALID', 'The result is not a bounded ordinary private JSON file.');
  const result = await readJson(input);
  if (!matchesSessionContract(result, selectedModel) || result.source_id !== request.source_id || result.operation !== request.operation || result.prompt_hash !== request.prompt_hash || result.schema_hash !== request.schema_hash || result.provenance?.kind !== 'agent_session' || result.provenance?.producer !== request.producer || !validTimestamp(result.provenance?.generated_at)) throw fail('AGENT_SESSION_RESULT_INVALID', 'Model, producer, endpoint and request hashes must match the real pending request.');
  validateGrokOutput(result.output, request.schema);
  const lock = await acquireLock(config, await privatePath(config, path.join(path.dirname(requestPath), 'result-import.lock')), { kind: 'central-session-result', sourceId: saved.sourceId });
  try {
    if (hash(await readJson(requestPath)) !== hash(request) || hash(await readJson(path.join(path.dirname(requestPath), 'pending.json'))) !== hash(pointer)) throw fail('AGENT_SESSION_RESULT_INVALID', 'The pending request changed during result validation.');
    const existing = await readJson(resultPath);
    if (existing && hash(existing) !== hash(result)) throw fail('AGENT_SESSION_RESULT_CONFLICT', 'A different result already exists for this exact request. Preserve both versions and ask the Agent to resolve it.');
    if (!existing) await atomicJson(resultPath, result);
    return { stored: true, source_id: request.source_id, main_source_id: saved.sourceId, schema_validated: true, evidence: 'producer_attested', result_path: resultPath, next: 'setup resume --source ' + saved.sourceId };
  } finally { await lock.release(); }
}

/** New production setup: one optional main processor, independent model-free collectors. */
export async function runRecordsOnboardingCommand(args = [], dependencies = {}) {
  const { action, options } = parse(args), roots = dependencies.roots || { scriptsRoot, workspaceRoot };
  const base = await baseConfig(roots, options), file = path.join(base.localRoot, 'config.json');
  const saved = await readJson(file), state = await readJson(stateFile(roots)), previous = selected(state);
  if (action === 'result') return importCentralResult(base, saved, previous, options, dependencies);
  if (options.source && saved?.sourceId !== options.source) throw fail('ONBOARDING_SOURCE_REQUIRED', 'Select this installation\'s configured main source. Register record endpoints with collector configure.');
  const boundKind = saved?.sourceKind || previous?.kind;
  const kind = boundKind || options.kind || null;
  if (boundKind && options.kind && ['create', 'join'].includes(action)) {
    const requested = await getAgent({ sourceKind: options.kind }), bound = await getAgent({ sourceKind: boundKind });
    if ((requested.fallback ? options.kind : requested.id) !== (bound.fallback ? boundKind : bound.id)) throw changed();
  }
  const repositoryOptions = dependencies.repositoryOptions || {};
  const records = await readRecordsSettings(base), recordsRemote = records.repository ? `https://github.com/${records.repository}.git` : null;
  const remote = options.remote || saved?.dataRemote || previous?.remote || (options.repositoryName && options.owner ? `https://github.com/${options.owner}/${options.repositoryName}.git` : recordsRemote);
  const boundRemote = saved?.dataRemote || previous?.remote;
  if (boundRemote && remote && (await describeDiaryRemote(base, boundRemote, repositoryOptions)).identity !== (await describeDiaryRemote(base, remote, repositoryOptions)).identity || previous && saved && (previous.source_id !== saved.sourceId || previous.writer_id !== saved.writerId)) throw changed();
  if (recordsRemote && remote && (await describeDiaryRemote(base, recordsRemote, repositoryOptions)).identity !== (await describeDiaryRemote(base, remote, repositoryOptions)).identity) throw changed();
  const protocol = await mainProtocol(base, saved);
  if (action === 'resume' && (!saved || !previous && !protocol)) throw fail('ONBOARDING_NOT_CONFIGURED', 'Finish setup create/join with a submitted history choice before resuming this main frontend.');
  // Legacy main installations retain their previous enrollment behavior. New
  // organizers must choose collection independently from their processor.
  const boundUpload = previous?.upload_local ?? saved?.uploadLocal ?? (saved || previous ? true : undefined);
  if (boundUpload !== undefined && options.uploadLocal !== undefined && boundUpload !== options.uploadLocal && ['create', 'join'].includes(action)) throw fail('ONBOARDING_UPLOAD_ALREADY_BOUND', 'Preserve the saved setup choice. Add or change record endpoints through collector configuration.');
  const uploadLocal = boundUpload ?? options.uploadLocal;
  if (uploadLocal === false && (options.history || options.recordRoot || options.records) && ['create', 'join'].includes(action)) throw fail('ONBOARDING_UPLOAD_INVALID', 'Local record roots and history require --upload-local yes. An organizer without local upload needs no history choice.');
  const desktop = await readJson(path.join(base.localRoot, 'desktop-settings.json'));
  const desktopProcessing = desktop ? validateDesktopSettings(desktop).processing : null;
  const processingChoiceRevision = await readDesktopProcessingChoice(base);
  const unfinishedDesktop = previous?.desktop_configured === false
    && (!saved || JSON.stringify(saved.processing ?? null) === JSON.stringify(previous.processing ?? null))
    && JSON.stringify(desktopProcessing) === JSON.stringify(previous.desktop_processing_before ?? null)
    && processingChoiceRevision === (previous.desktop_processing_choice_before ?? null);
  const pendingProcessor = unfinishedDesktop || !saved && previous?.desktop_configured === undefined && !processingChoiceRevision;
  const existingProcessing = previous && Object.hasOwn(previous, 'processing') && pendingProcessor ? previous.processing : desktop ? desktopProcessing : saved?.processing || previous?.processing || null;
  // The App may create an empty desktop template while extracting its runtime;
  // that file is not a submitted processor choice.
  const processingSelected = Boolean(saved || previous && Object.hasOwn(previous, 'processing') || existingProcessing || processingChoiceRevision || options.backend);
  const selectedProcessing = ['inspect', 'create', 'join'].includes(action) ? processingChoice(options, existingProcessing) : existingProcessing;
  const historyScope = previous?.history_scope || saved?.historyScope || (options.history ? recordHistoryScope(options.history, { now: dependencies.now || new Date() }) : null);
  if (options.history && historyScope?.mode !== options.history && ['create', 'join'].includes(action)) throw fail('ONBOARDING_HISTORY_ALREADY_BOUND', 'The first-upload choice is already fixed. Preserve it and use collector import-history to widen existing coverage.');
  if (action === 'inspect') {
    const result = { state: previous?.state || (saved?.storageVersion === 2 ? 'configured' : saved ? 'migration_required' : 'not_configured'), role: 'main', storage_version: 2, runtime_ready: Boolean(protocol && saved.writerId && remote), source_id: saved?.sourceId || previous?.source_id || null, data_directory: base.dataDirectory, data_root: base.dataRoot, kind, required_choices: [!kind && 'kind', !remote && 'repository', !processingSelected && 'processing', uploadLocal === undefined && 'upload_local', uploadLocal === true && !historyScope && 'history'].filter(Boolean), processing_optional: true, processing_choices: ['codex-cli', 'openai-api', 'none'], processing: selectedProcessing, processing_deferred: processingSelected && !selectedProcessing, upload_local: uploadLocal ?? null, history: historyScope?.mode || null, history_choices: RECORD_HISTORY_CHOICES, first_integration_verified: previous?.first_integration_verified === true, collector_only: { configured: Boolean(records.repository && records.endpoints.length), command: 'collector configure', requires_model: false, requires_clone: false }, next: 'Choose organizing or upload-only in the Agent dialog. For organizing, select a private repository, central processor (or explicitly defer), and whether to upload the selected local endpoint; ask history only when uploading. Use collector configure to add another selected platform without rebinding the main profile.' };
    if (remote && dependencies.inspectRemote !== false) result.repository = await (dependencies.inspectRepository || inspectDiaryRepository)({ ...base, dataRemote: saved?.dataRemote }, { ...repositoryOptions, remote });
    return result;
  }
  if (action === 'status') return { ...(previous ? publicBinding(previous) : protocol ? { state: 'configured', source_id: saved.sourceId, kind: saved.sourceKind, role: 'main', storage_version: 2, first_integration_verified: false, next: 'Run setup resume after new raw messages arrive; migrated historical diaries are not proof of a v2 integration.' } : publicBinding(null)), model_called: false, collector_only_command: 'collector status' };
  if (saved && saved.storageVersion !== 2) return { state: 'action_required', error: 'RECORDS_MIGRATION_REQUIRED', model_called: false, next: 'Quit the existing app, inspect migrate-records, apply the one-way migration, then repeat setup.' };
  if (!kind) return { state: 'action_required', required_choices: ['kind', ...(!remote ? ['repository'] : [])], model_called: false, next: 'Provide the actual selected record platform with --kind. The operating Agent and processing backend do not determine it.' };
  if (!remote) return { state: 'action_required', required_choices: ['repository'], model_called: false, next: 'Provide the existing private diary --remote, or choose --owner and --repository-name with setup create.' };
  if (!processingSelected) return { state: 'action_required', required_choices: ['processing'], processing_choices: ['codex-cli', 'openai-api', 'none'], model_called: false, next: 'Ask for Codex or API central processing in the Agent dialog. Guide API credentials through processing --api-init and --api-test. Explicit --backend none defers integration.' };
  if (uploadLocal === undefined) return { state: 'action_required', required_choices: ['upload_local'], model_called: false, next: 'Ask whether to upload the selected local endpoint, then pass --upload-local yes or no. This is independent of central processing.' };
  if (uploadLocal && !historyScope) return { state: 'action_required', required_choices: ['history'], history_choices: RECORD_HISTORY_CHOICES, model_called: false, next: 'Ask the user to choose Last 7 days, Last 30 days or All available records in the Agent selection dialog; then repeat setup with --history 7d|30d|all.' };
  const profile = saved || { sourceId: previous?.source_id || 'main-' + crypto.randomUUID().slice(0, 12), writerId: previous?.writer_id || crypto.randomUUID(), runtimeMode: 'root', sourceKind: kind, sourceLabel: options.label || `${os.hostname()} main`, dataDirectory: base.dataDirectory, storageVersion: 2 };
  const config = { ...base, ...profile, sourceId: profile.sourceId, sourceKind: profile.sourceKind, writerId: profile.writerId, dataRemote: remote, configFile: file, port: Number(options.port || profile.port || 4318), storageVersion: 2 };
  let registration = null;
  if (uploadLocal && action !== 'resume') {
    const enrolled = records.endpoints.filter(endpoint => endpoint.sourceId === config.sourceId);
    if (enrolled.length > 1) throw changed();
    const bound = previous?.record_registration || saved?.recordRegistration || enrolled[0] || null;
    const adapter = await getAgent({ ...config, sourceKind: kind });
    const collector = adapter.collectorOptions?.(kind, options, { scriptsRoot: roots.scriptsRoot, userHome: dependencies.userHome, appData: dependencies.appData }, bound || profile) || {};
    if (typeof adapter.collectRecords === 'function' && !adapter.fallback && collector.recordRoot) {
      registration = { platform: adapter.id, recordRoot: collector.recordRoot, sourceId: config.sourceId,
        ...(options.records ? { recordsFile: path.resolve(options.records), recordsRoot: path.dirname(path.resolve(options.records)) } : bound?.recordsFile ? { recordsFile: bound.recordsFile, recordsRoot: bound.recordsRoot } : {}) };
      if (bound && ['recordRoot', 'recordsFile', 'recordsRoot'].some(key => normalizeSourcePath(registration[key] || '') !== normalizeSourcePath(bound[key] || ''))) throw fail('ONBOARDING_RECORD_ROOT_ALREADY_BOUND', 'Preserve the selected local root and export binding. Register another endpoint through collector configure instead of replacing this main enrollment.');
    }
  }
  const lock = await acquireLock(config, path.join(base.localRoot, 'onboarding', 'records.lock'), { kind: 'records-onboarding' });
  let binding = previous || { source_id: config.sourceId, writer_id: config.writerId, kind: profile.sourceKind, label: profile.sourceLabel, role: 'main', storage_version: 2, config_file: file, remote, ...(protocol?.diary_id ? { diary_id: protocol.diary_id } : {}), upload_local: uploadLocal, history_scope: historyScope, first_integration_verified: false, completed_steps: [] };
  let currentState = state || { schema_version: 1, bindings: {} };
  const save = async patch => {
    binding = { ...binding, ...patch };
    // The legacy feature continuation looks up a source once in this shared state.
    const otherBindings = Object.fromEntries(Object.entries(currentState.bindings || {}).filter(([, value]) => value.source_id !== config.sourceId));
    currentState = { ...currentState, schema_version: 1, remote, data_directory: base.dataDirectory, ...(binding.diary_id ? { diary_id: binding.diary_id } : {}), bindings: { ...otherBindings, ['records-main:' + config.sourceId]: binding } };
    await atomicJson(await assertCollectorPath(config, stateFile(roots)), currentState);
  };
  try {
    const now = dependencies.now || new Date();
    if (action !== 'resume') {
      const processing = selectedProcessing;
      await save({ state: 'configuring', processing, processing_deferred: !processing, desktop_configured: false, desktop_processing_before: desktopProcessing, desktop_processing_choice_before: processingChoiceRevision, upload_local: uploadLocal, record_registration: registration, error: null, pending_request: null });
      let repository;
      if (!binding.diary_id) {
        if (action === 'create' && options.repositoryName && !binding.repository_created) {
          repository = await (dependencies.createRepository || createDiaryRepository)(config, { ...repositoryOptions, owner: options.owner, name: options.repositoryName, create: true });
          await save({ repository_created: true });
        }
        repository = await (dependencies.initializeRepository || initializeDiaryRepository)(config, { ...repositoryOptions, remote });
        if (repository.diary_id) config.diaryId = repository.diary_id;
        await (dependencies.checkout || checkoutMainRepository)(config, remote, repository, repositoryOptions);
        const protocol = await bootstrapProtocol(config, repository, dependencies, now);
        config.diaryId = protocol.diary_id;
        await save({ diary_id: protocol.diary_id, completed_steps: ['repository', 'protocol'] });
      } else config.diaryId = binding.diary_id;
      const selectedProfile = { ...profile, dataDirectory: base.dataDirectory, storageVersion: 2, dataRemote: remote, diaryId: config.diaryId, processing, port: config.port, uploadLocal, recordRegistration: registration, historyScope: binding.history_scope };
      const configurationLock = await acquireConfigurationLock(config);
      try { await atomicJson(await assertCollectorPath(config, file), selectedProfile); }
      finally { await configurationLock.release(); }
      config.processing = processing;
      const registrations = registration ? [registration] : [];
      await (dependencies.configureCollector || configureRecordsSettings)(config, { repository: (await describeDiaryRemote(config, remote, repositoryOptions)).identity.replace(/^github\.com\//, ''), ...(!await readJson(path.join(base.localRoot, 'records-settings.json')) ? { enabled: registrations.length > 0 } : {}) }, { registrations, historyScope: binding.history_scope, now });
      await save({ collector_configured: registrations.length > 0 });
      await (dependencies.initializeDesktop || initializeDesktopSettingsForSetup)(config, processing);
      await save({ desktop_configured: true });
      await (dependencies.initializePreferences || initializePreferences)(config, selectedProfile, {}, { initialDefaults: { diaryRetention: 'latest' } });
      await (dependencies.beginFeatures || beginOptionalFeatureSetup)(config);
      const discovery = await (dependencies.registerSkill || registerSkillDiscovery)({ ...roots, userDirectory: dependencies.userSkillDirectory }, { scope: options.skillScope || 'user' });
      const synced = await (dependencies.sync || (await import('../core/records/main-sync.mjs')).runMainSync)(config, {});
      if (synced.state !== 'synced' || synced.pending || synced.code) throw fail(synced.code || 'SYNC_NOT_COMPLETED', 'Main configuration is saved; retry setup after the initial published-data transfer succeeds.');
      await save({ state: 'configured', processing, error: null, evidence: { configuration_verified: true, model_verified: false, discovery, repository_head: synced.revision }, next: processing ? 'Start/reuse the native tray; selected collectors scan their saved history scope. Run setup resume to verify integration of available real input.' : 'Central processing was explicitly deferred. Configure it through processing before automatic diary integration; selected collectors can upload independently.' });
      return { ...publicBinding(binding), model_called: false, collector_configured: registrations.length > 0 };
    }
    if (!saved || !previous && !protocol) throw fail('ONBOARDING_NOT_CONFIGURED', 'Finish setup create/join before resuming this main frontend.');
    const active = await (dependencies.loadConfig || loadConfig)({ roots, sourceId: config.sourceId });
    await save({ state: 'running', error: null, pending_request: null });
    // Production desktop work belongs to the native owner, including first-run
    // verification. Injected workflow functions keep synthetic tests isolated.
    const desktopWork = dependencies.runDesktopWork || (['win32', 'darwin'].includes(dependencies.platform || process.platform) && !dependencies.collectorOnce && !dependencies.sync && !dependencies.refresh
      ? (await import('./desktop-control.mjs')).runDesktopWork : null);
    const upload = desktopWork ? await desktopWork(active, 'upload') : await (dependencies.collectorOnce || (await import('../core/records/collector.mjs')).collectorOnce)(active);
    const sync = desktopWork ? (value, options) => desktopWork(value, 'sync', options) : dependencies.sync || (await import('../core/records/main-sync.mjs')).runMainSync;
    const pulled = await sync(active, { pullOnly: true });
    if (pulled.state !== 'synced' || pulled.pending || pulled.code) throw fail(pulled.code || 'SYNC_NOT_COMPLETED', 'Upload/pull is incomplete. Preserve the collector checkpoint and retry.');
    const pending = await (dependencies.pendingBatches || pendingBatches)(active);
    if (!pending) {
      if (upload.pending) throw fail(upload.code || 'RECORDS_UPLOAD_PENDING', 'Local record upload is still pending. Its absence from the pulled archive does not prove an empty collector.');
      await save({ state: binding.first_integration_verified ? 'ready' : 'configured_empty', error: null, next: 'No unconsumed messages have arrived. Keep the uploader running; resume after real new chat activity.' });
      const diary = options.noOpen ? null : await recordOptionalFeatureOpen(active, await (dependencies.open || (await import('./agent.mjs')).openDiary)(active));
      return { ...publicBinding(binding), model_called: false, upload, ...(diary ? { diary } : {}) };
    }
    if (!active.processing || active.desktopProcessing?.configured === false) {
      await save({ state: 'action_required', error: 'PROCESSING_NOT_CONFIGURED', next: 'The collector is independent. Configure one main integration processor with processing, then resume.' });
      return { ...publicBinding(binding), model_called: false, upload };
    }
    const workflow = await import('../core/workflow.mjs');
    const result = desktopWork ? await desktopWork(active, 'refresh') : await (dependencies.refresh || workflow.runRefresh)(active);
    const status = await (dependencies.status || workflow.getStatus)(active);
    const readable = await (dependencies.verify || (async value => (await (await import('../core/timeline.mjs')).readTimelineDays(value)).length > 0))(active);
    if (upload.pending || result.pending || status.data_action?.state !== 'completed' || status.sync?.state !== 'synced' || status.sync.pending || status.integration?.usable !== true || !readable) throw fail('ONBOARDING_FIRST_RUN_INCOMPLETE', 'Real new records must be integrated, uploaded and readable before first-run verification is complete.');
    await save({ state: 'ready', first_integration_verified: true, error: null, evidence: { ...binding.evidence, integration_verified: true, real_input_batches: pending, repository_head: status.sync.revision, published_data_verified: true, browser_rendered: false }, next: 'Open the diary, synchronize new records, or review optional features.' });
    const diary = options.noOpen ? null : await recordOptionalFeatureOpen(active, await (dependencies.open || (await import('./agent.mjs')).openDiary)(active));
    return { ...publicBinding(binding), integration: result.integration, upload, ...(diary ? { diary } : {}), ...await optionalFeatureSetup(active) };
  } catch (error) {
    const awaiting = ['AGENT_SESSION_REQUIRED', 'GROK_EXTERNAL_REQUIRED'].includes(error.code);
    await save({ state: awaiting ? 'awaiting_agent_result' : 'action_required', error: error.code || 'ONBOARDING_FAILED', ...(error.requestPath ? { pending_request: { request_path: error.requestPath, result_path: error.resultPath, prompt_hash: error.promptHash } } : {}), next: awaiting ? 'Complete the exact pending request with its configured processor, import the bound result, then resume.' : 'Resolve the reported condition with the Agent, preserve all saved choices, then repeat the interrupted setup action.' });
    return { ...publicBinding(binding), ...(action !== 'resume' ? { model_called: false } : {}), collector_configured: binding.collector_configured === true };
  } finally { await lock.release(); }
}
