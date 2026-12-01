import { publishedRoot, publishedPath, publishedRelative, isRecordsLayout } from './data-layout.mjs';
import { readScriptVersionStatus } from './script-version.mjs';
import path from 'node:path';
import crypto from 'node:crypto';
import * as engine from './engine.mjs';
import { prepareSourcePacket, publishSource, publishedSourceInputHash } from './source-packet.mjs';
import { runSync, getSyncStatus } from './sync.mjs';
import { timelineRevision, integrationReadState } from './timeline-revision.mjs';
import { acquireLock, assertProjectPath, atomicJson, readJson, processAlive, hash, lockIsActive } from './common.mjs';
import { collectIntegrationInput, organizeIntegration, publishIntegration, captureIntegration } from './integration.mjs';
import { integrationReadStatus } from './timeline-revision.mjs';
import { getAgent, getDefaultAgents, getFeatures, isFeatureEnabled, notifyDiaryPublication, notifySynchronization } from './extensions.mjs';
import { readPreferences } from './preferences.mjs';
import { assignMissingProjectIcons } from './project-icon-assignment.mjs';
import { createActionDiagnostics, diagnosticFields, diagnosticError } from './action-diagnostics.mjs';
import { throwIfCancelled, cancellableDelay, isCancelled, signalFor } from './cancellation.mjs';

const tasks = new Map();
const key = config => path.resolve(config.dataRoot) + ':' + config.sourceId;
const safeSync = async (config, options, sync) => {
  try {
    const result = await sync(config, options);
    if (['SYNC_WRITER_CONFLICT', 'SOURCE_WRITER_CONFLICT'].includes(result?.code)) throw Object.assign(new Error("The source writer identity conflicts. Initialize a separate source."), { code: result.code });
    return result;
  } catch (error) {
    if (isCancelled(error)) throw error;
    if (['SYNC_WRITER_CONFLICT', 'SOURCE_WRITER_CONFLICT'].includes(error.code)) throw error;
    return null; // Sync persists its own error; a network failure never erases local work.
  }
};

export function requestUpdate(config, dependencies = {}) {
  if (signalFor(config)?.aborted) return { accepted: false, reason: 'shutting_down' };
  if (config.demoMode) return { accepted: false, reason: 'demo_frozen', error: 'DEMO_FROZEN' };
  if (config.viewer) return { accepted: false, reason: 'view_only' };
  if (isRecordsLayout(config)) {
    const id = key(config);
    if (tasks.has(id)) { tasks.get(id).pending = true; return { accepted: false, reason: 'running' }; }
    const entry = { pending: false, promise: null };
    entry.promise = (async () => {
      let result;
      do {
        entry.pending = false; throwIfCancelled(config);
        const collect = dependencies.collectorOnce || (await import('./records/collector.mjs')).collectorOnce;
        result = await collect(config, { onProgress: dependencies.onProgress });
      } while (entry.pending);
      return result;
    })().finally(() => tasks.delete(id));
    tasks.set(id, entry); entry.promise.catch(() => {});
    return { accepted: true };
  }
  const declared = config.agentModule || getDefaultAgents().find(adapter => !adapter.fallback && (adapter.id === config.sourceKind || adapter.aliases?.includes(config.sourceKind) || adapter.matches?.(config.sourceKind, config)));
  if (config.incrementalCollector === false || declared?.incrementalCollector === false) return { accepted: false, reason: 'adapter_required' };
  const id = key(config);
  if (tasks.has(id)) { tasks.get(id).pending = true; return { accepted: false, reason: 'running' }; }
  const entry = { pending: false, promise: null };
  const sync = dependencies.runSync || runSync;
  entry.promise = (async () => {
    const adapter = await (dependencies.getAgent || getAgent)(config);
    if (adapter.incrementalCollector === false) throw Object.assign(new Error("This source requires its own collector adapter. Use push or refresh."), { code: 'ADAPTER_REQUIRED' });
    const lock = await (dependencies.acquireCollectorLock || (async () => acquireLock(config, await engine.assertCollectorPath(config, path.join(config.runtimeRoot, 'collector.lock')), { kind: 'collector-workflow', sourceId: config.sourceId })))();
    let result;
    try {
      do {
        throwIfCancelled(config);
        entry.pending = false;
        await safeSync(config, { pullOnly: true }, sync);
        throwIfCancelled(config);
        await (dependencies.assertUpdateWriter || engine.assertUpdateWriter)(config);
        const expectedInputHash = await (dependencies.publishedSourceInputHash || publishedSourceInputHash)(config);
        const collector = await (dependencies.prepareCollectorConfig || engine.prepareCollectorConfig)(config);
        result = await (dependencies.runUpdate || engine.runUpdate)(collector, { ...(dependencies.engineDependencies || {}), ...(dependencies.onProgress ? { onProgress: dependencies.onProgress } : {}) });
        if (result.total > 0 || dependencies.prepareSourcePacket) {
          const packet = await (dependencies.prepareSourcePacket || prepareSourcePacket)(collector);
          const publication = await (dependencies.publishSource || publishSource)(config, packet, { expectedInputHash });
          await (dependencies.recordCollectorPublication || engine.recordCollectorPublication)(config, publication);
          result = { ...result, publication };
        }
        await safeSync(config, {}, sync);
      } while (entry.pending);
      return result;
    } catch (error) {
      // Collection and publication are separate atomic steps. A publication
      // failure keeps the checkpoint reusable and the previous public version.
      if (error.code !== 'LOCKED') {
        const file = config.runtimeRoot && assertProjectPath(config, path.join(config.runtimeRoot, 'status.json'));
        if (file) {
          const saved = await readJson(file, {}).catch(() => ({}));
          if (saved.state !== 'failed') await atomicJson(file, { ...saved, state: 'failed', phase: 'publish', error: "Public publication is incomplete. Published diaries are preserved; retry to reuse local checkpoints.", updated_at: new Date().toISOString() }).catch(() => {});
        }
      }
      throw error;
    } finally { await lock.release(); }
  })().finally(() => tasks.delete(id));
  tasks.set(id, entry);
  entry.promise.catch(() => {});
  return { accepted: true };
}
export async function runUpdate(config, dependencies = {}) {
  if (config.demoMode) throw Object.assign(new Error("Demo data is frozen."), { code: 'DEMO_FROZEN' });
  const accepted = requestUpdate(config, dependencies);
  if (!accepted.accepted && accepted.reason !== 'running') throw new Error(accepted.reason === 'view_only' ? "View-only mode does not call models." : "This source requires its own collector adapter. Use publish-source.");
  return tasks.get(key(config))?.promise;
}
export async function waitForUpdate(config) { return tasks.get(key(config))?.promise; }

const actions = new Map();
const actionFile = config => path.join(config.runtimeRoot, 'action-status.json');
async function runDataAction(config, action, dependencies = {}, entry) {
  if (isRecordsLayout(config)) return (await import('./records/central-workflow.mjs')).runRecordsDataAction(config, action, dependencies, entry, { invalidatePublicationStatus });
  let lock, collectorLock;
  let previous = null, adapter;
  const rawInputHash = async () => {
    if (adapter?.inputFingerprint) return adapter.inputFingerprint(config);
    const snapshot = await readJson(path.join(config.runtimeRoot, 'snapshot.json'));
    return snapshot?.days ? hash(snapshot.days.map(day => [day.date, day.inputHash])) : null;
  };
  let progress = entry.progress;
  const diagnostics = createActionDiagnostics(config, { actionId: progress.action_id, action });
  let saveQueue = Promise.resolve();
  const save = patch => {
    const now = new Date().toISOString(), transition = patch.stage && patch.stage !== progress.stage;
    if (transition) {
      const history = [...progress.phase_history, { phase: progress.stage, started_at: progress.phase_started_at, finished_at: now, elapsed_ms: Math.max(0, Date.parse(now) - Date.parse(progress.phase_started_at)) }];
      progress = { ...progress, phase_started_at: now, phase_history: history.slice(-40), phase_progress: null, completed: 0, total: 0, chunk: 0, chunks: 0, date: null, event: null };
    }
    progress = { ...progress, ...patch, updated_at: now, elapsed_ms: Math.max(0, Date.parse(now) - Date.parse(progress.started_at)), phase_elapsed_ms: Math.max(0, Date.parse(now) - Date.parse(progress.phase_started_at)) };
    entry.progress = progress;
    const snapshot = structuredClone(progress);
    saveQueue = saveQueue.catch(() => {}).then(async () => {
      await atomicJson(actionFile(config), snapshot);
      await diagnostics.record(patch.state === 'failed' ? 'action-failed' : patch.state === 'completed' ? 'action-completed' : transition ? 'phase-started' : 'progress', snapshot);
      if (diagnostics.writeError) {
        progress = { ...progress, diagnostic_error: diagnostics.writeError }; entry.progress = progress;
        await atomicJson(actionFile(config), { ...snapshot, diagnostic_error: diagnostics.writeError });
      }
    });
    return saveQueue;
  };
  const stage = (phase, patch = {}) => { throwIfCancelled(config); return save({ stage: phase, phase, event: null, detail_event: null, sync_wait: null, git_operation: null, detail_phase_started_at: null, sync_elapsed_ms: null, code: null, attempt: null, attempt_total: null, receipt_id: null, missing_members: null, duplicate_members: null, unknown_members: null, last_validation_failure: null, ...patch }); };
  const onProgress = change => {
    const safe = diagnosticFields(change);
    if (change?.sync_id) { safe.sync_elapsed_ms = change.elapsed_ms; safe.detail_phase_started_at = safe.phase_started_at || null; }
    for (const key of ['phase_started_at', 'started_at', 'finished_at', 'updated_at', 'last_success', 'elapsed_ms', 'phase_elapsed_ms']) delete safe[key];
    if (change?.event === 'validation-failed') safe.last_validation_failure = {
      code: safe.code, attempt: safe.attempt, attempt_total: safe.attempt_total,
      missing: safe.missing_members ?? 0, duplicates: safe.duplicate_members ?? 0, unknown: safe.unknown_members ?? 0,
      ...(safe.receipt_id ? { receipt_id: safe.receipt_id } : {}),
    };
    if (change?.event === 'validation-failed') diagnostics.record('validation-failed', { ...change, stage: progress.stage });
    if (change?.event === 'validation-completed') {
      safe.code = null; safe.last_validation_failure = null;
      safe.missing_members = null; safe.duplicate_members = null; safe.unknown_members = null;
      safe.receipt_id = safe.receipt_id || null;
    }
    const scanning = change?.phase === 'scan' && change?.scan;
    const counters = scanning ? change.scan : change;
    const unit = change?.unit || (scanning ? 'sessions' : progress.stage === 'collecting' || ['organizing_local', 'merging_projects'].includes(progress.stage) ? 'days' : getFeatures(config).find(feature => feature.afterIntegrationStage === progress.stage)?.progressUnit || 'items');
    const measured = Number.isInteger(counters?.completed) && counters.completed >= 0 && Number.isInteger(counters?.total) && counters.total >= 0;
    return save({ ...safe, event: safe.event || null, state: 'running', ...(measured ? { phase_progress: { completed: counters.completed, total: counters.total, unit } } : {}), ...(change?.phase === 'done' ? { phase: 'collection-completed' } : {}) }).catch(error => diagnostics.record('status-write-failed', { error }));
  };
  const assignOptionalProjectIcons = async () => {
    throwIfCancelled(config);
    let projectIcons;
    try {
      const result = await (dependencies.assignMissingProjectIcons || assignMissingProjectIcons)(config, { invoke: dependencies.invoke, onProgress });
      throwIfCancelled(config);
      projectIcons = { ...result, state: result?.reason ? 'pending' : 'completed' };
    } catch (error) {
      // Icon decoration must not prevent already published diaries from being
      // uploaded. Application exit still stops work before the transfer starts.
      if (isCancelled(error)) throw error;
      throwIfCancelled(config);
      const { code, category } = diagnosticError(error);
      projectIcons = { state: 'pending', code, category };
      await diagnostics.record('project-icons-pending', { operation: 'project-icons', ...projectIcons, error });
    }
    if (!projectIcons.code) await diagnostics.record('project-icons-' + projectIcons.state, { operation: 'project-icons', state: projectIcons.state, completed: projectIcons.assigned });
    await save({ project_icons: projectIcons });
    return projectIcons;
  };
  const sync = dependencies.runSync || runSync;
  const syncWithWait = async options => {
    const timeout = dependencies.syncBusyTimeoutMs ?? 600000, started = Date.now();
    let status, attempt = 0, userDataRetries = 0;
    do {
      throwIfCancelled(config);
      status = await sync(config, { ...options, actionId: progress.action_id, onProgress, onDiagnostic: async fields => {
        await diagnostics.record(fields.event || 'sync-diagnostic', fields);
        if (fields.event === 'git-command') await save({ git_operation: fields.status === 'started' ? fields.operation : null }).catch(error => diagnostics.record('status-write-failed', { error }));
      } });
      await diagnostics.record('sync-result', { ...status, attempt: ++attempt, elapsed_ms: Date.now() - started });
      if (!status?.busy) {
        // A Web edit made during transfer needs another transfer, not another
        // scan/model/integration pass. Only retry an explicitly diagnosed race.
        if (!options.pullOnly && !status?.code && status?.state === 'pending' && status.pending === true && status.pending_user_data === true && status.pending_source === false) {
          if (userDataRetries++ < 2) {
            await diagnostics.record('sync-user-data-retry', { ...status, retry: userDataRetries });
            continue;
          }
          return { ...status, code: 'SYNC_INPUT_CHANGING', error: "User data kept changing during synchronization. The latest edits are preserved; upload them on the next retry." };
        }
        return status;
      }
      await save({ phase: 'waiting_sync', sync_wait: { elapsed_ms: Date.now() - started, timeout_ms: timeout, attempt } });
      if (Date.now() - started >= timeout) throw Object.assign(new Error("Timed out waiting for synchronization. The current synchronization is still running; retry later."), { code: 'SYNC_BUSY_TIMEOUT', category: 'transient' });
      await cancellableDelay(config, dependencies.syncBusyPollMs ?? 1000);
    } while (true);
  };
  const checkedSync = async options => {
    const status = await syncWithWait(options);
    if (status?.busy || status?.code || status?.state !== 'synced' || !options.pullOnly && status.pending !== false) throw Object.assign(new Error(status?.error || "Data synchronization is incomplete. Organized content is preserved."), { code: status?.code || 'SYNC_NOT_COMPLETED' });
    return status;
  };
  try {
    adapter = await (dependencies.getAgent || getAgent)(config);
    await diagnostics.record('action-started', progress);
    lock = await (dependencies.acquireActionLock || (async () => acquireLock(config, await engine.assertCollectorPath(config, path.join(config.runtimeRoot, 'data-action.lock')), { kind: 'data-action', action, sourceId: config.sourceId })))();
    previous = dependencies.resumeLocalPublication ? await readJson(actionFile(config)).catch(() => null) : null;
    await save({ writer: { pid: lock.pid, instanceId: lock.instanceId } });
    if (action === 'refresh') { await stage('pulling'); await checkedSync({ pullOnly: true }); }
    await stage('waiting_collector');
    collectorLock = await (dependencies.acquireCollectorLock || (async () => acquireLock(config, await engine.assertCollectorPath(config, path.join(config.runtimeRoot, 'collector.lock')), { kind: 'data-action-collector', action, sourceId: config.sourceId })))();
    await stage('collecting');
    await adapter.beforePrepare?.(config, { dependencies, collectorLock, onProgress, save });
    const currentPointer = previous?.local_publication_version ? await readJson(publishedPath(config, 'sources', config.sourceId, 'active.json')) : null;
    const reuseLocal = action === 'refresh' && ['AGENT_SESSION_REQUIRED', 'GROK_EXTERNAL_REQUIRED'].includes(previous?.error) && previous.local_publication_version === currentPointer?.version && previous.local_input_hash && previous.local_input_hash === await rawInputHash();
    let publication = reuseLocal ? { version: previous.local_publication_version, resumed: true } : null;
    for (let attempt = 0; !reuseLocal && attempt < 3; attempt++) {
      const { packet: organized, expectedInputHash } = await adapter.prepareLocalPacket(config, { dependencies, attempt, onProgress, stage, collectorLock, runLocalUpdate: runUpdate });
      await stage('publishing_local');
      try { publication = await (dependencies.publishSource || publishSource)(config, organized, { expectedInputHash }); break; }
      catch (error) { await diagnostics.record('local-publication-retry', { error, attempt }); if (error.code !== 'SOURCE_INPUT_CHANGED' || attempt === 2) throw error; }
    }
    await save({ local_publication_version: publication?.version || null, local_input_hash: await rawInputHash(), resumed_local_publication: Boolean(reuseLocal) });
    // Curation changes public facts after the native checkpoint. Do not mark
    // the old private facts as that publication: next collection must reseed.
    await collectorLock.release(); collectorLock = null;
    await notifyDiaryPublication(config, { id: progress.action_id, kind: action, origin: 'foreground', publishedAt: new Date().toISOString() });
    const enabledPreferences = await (dependencies.readPreferences || readPreferences)(config);
    for (const feature of getFeatures(config)) {
      if (!feature.afterSourcePublication || !isFeatureEnabled(feature, enabledPreferences)) continue;
      const result = await feature.afterSourcePublication({ config, publication, dependencies, onProgress });
      if (feature.resultKey) await save({ [feature.resultKey]: result });
    }
    if (action === 'push') {
      const projectIcons = await assignOptionalProjectIcons();
      await stage('uploading');
      const status = await checkedSync({ operation: 'push' });
      await stage('done', { state: 'completed', completed: 1, total: 1, phase_progress: { completed: 1, total: 1, unit: 'actions' }, last_success: new Date().toISOString(), finished_at: new Date().toISOString(), sync_revision: status?.revision });
      await notifySynchronization(config, { id: progress.action_id, kind: action, origin: 'foreground', completedAt: progress.finished_at });
      return { publication, sync: status, project_icons: projectIcons };
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) { await stage('pulling', { retry: attempt }); await checkedSync({ pullOnly: true }); }
      await stage('merging_projects', { retry: attempt });
      const input = await (dependencies.collectIntegrationInput || collectIntegrationInput)(config);
      await diagnostics.record('integration-input', { input_hash: input.inputHash, projects: input.projects?.length, days: input.days?.length, sources: Object.keys(input.sourceDigests || {}).length });
      let integrated, integrationCapture;
      const featureResults = {};
      try {
        const organizedAll = await (dependencies.organizeIntegration || organizeIntegration)(config, input, { invoke: dependencies.invoke, onProgress });
        await stage('publishing_integrated');
        integrated = await (dependencies.publishIntegration || publishIntegration)(config, organizedAll);
        await notifyDiaryPublication(config, { id: progress.action_id, kind: action, origin: 'foreground', publishedAt: new Date().toISOString() });
        integrationCapture = await (dependencies.captureIntegration || captureIntegration)(config);
        await save({ integrated_version: integrated?.version || integrated?.active?.version || null, integrated_input_hash: integrationCapture?.inputHash || null });
        await assignOptionalProjectIcons();
        for (const feature of getFeatures(config)) {
          if (!feature.afterIntegration || !isFeatureEnabled(feature, await (dependencies.readPreferences || readPreferences)(config))) continue;
          if (feature.afterIntegrationStage) await stage(feature.afterIntegrationStage);
          const result = await feature.afterIntegration({ config, input, integrated: organizedAll, dependencies, onProgress, stage });
          if (feature.resultKey) { featureResults[feature.resultKey] = result; await save({ [feature.resultKey]: result }); }
        }
      } catch (error) {
        await diagnostics.record('integration-rejected', { error, attempt });
        if (error.code === 'INTEGRATION_INPUT_CHANGED' && attempt < 2) continue;
        throw error;
      }
      await stage('uploading');
      const status = await syncWithWait({ operation: 'refresh', integrationCapture });
      if (status?.code === 'SYNC_INTEGRATION_STALE' && attempt < 2) { await diagnostics.record('integration-upload-retry', { ...status, attempt }); continue; }
      if (status?.code || status?.busy || status?.state !== 'synced' || status.pending !== false) throw Object.assign(new Error(status?.error || "Integration data is not synchronized yet. It is preserved for the next refresh."), { code: status?.code || 'SYNC_NOT_COMPLETED' });
      await stage('verifying');
      const visible = await (dependencies.integrationReadStatus || integrationReadStatus)(config);
      await diagnostics.record('local-view-verification', visible);
      const expectedVersion = integrated?.version || integrated?.active?.version;
      const expectedHash = integrationCapture?.inputHash;
      const matches = visible?.usable === true && typeof expectedVersion === 'string' && Boolean(expectedVersion) && typeof expectedHash === 'string' && Boolean(expectedHash) && visible.version === expectedVersion && visible.input_hash === expectedHash && (!visible.current_input_hash || visible.current_input_hash === expectedHash);
      if (!matches) {
        const changed = visible?.state === 'stale' || visible?.usable === true;
        if (changed && attempt < 2) { await diagnostics.record('local-view-retry', { ...visible, attempt }); continue; }
        throw Object.assign(new Error("The displayed integration does not match this synchronization. Summaries and checkpoints are preserved."), { code: changed ? 'INTEGRATION_INPUT_CHANGED' : 'INTEGRATION_NOT_USABLE' });
      }
      await stage('done', { state: 'completed', completed: 1, total: 1, phase_progress: { completed: 1, total: 1, unit: 'actions' }, finished_at: new Date().toISOString(), last_success: new Date().toISOString(), sync_revision: status?.revision, integrated_version: visible.version, integrated_input_hash: visible.input_hash });
      await notifySynchronization(config, { id: progress.action_id, kind: action, origin: 'foreground', completedAt: progress.finished_at });
      return { publication, integration: integrated, integration_status: visible, ...featureResults, sync: status, project_icons: progress.project_icons };
    }
  } catch (error) {
    const instructions = adapter?.errorGuidance?.(error) || (error.code === 'AGENT_SESSION_REQUIRED' ? "Return to the configured coding agent, complete the real model request, import its result, then resume the original operation." : error.code === 'AGENT_EXPORT_REQUIRED' ? "This record source needs a new real export. Import it through its source entrypoint, then resume." : "Organization or synchronization is incomplete. Existing diaries and checkpoints are preserved; retry the operation.");
    await diagnostics.record('action-error', { phase: progress.phase, stage: progress.stage, error, elapsed_ms: Date.now() - Date.parse(progress.started_at) });
    if (lock) {
      try { await save({ state: 'failed', phase: progress.phase, error: error.code || 'DATA_ACTION_FAILED', error_category: diagnosticError(error).category, error_message: instructions, finished_at: new Date().toISOString(), ...(error.requestPath ? { request_path: error.requestPath, result_path: error.resultPath, prompt_hash: error.promptHash } : {}) }); }
      catch (failure) { await diagnostics.record('status-write-failed', { error: failure, status_write_failed: true }); }
    }
    throw error;
  } finally {
    await saveQueue.catch(() => {});
    await diagnostics.record('action-finishing', { state: progress.state, stage: progress.stage, elapsed_ms: Date.now() - Date.parse(progress.started_at) });
    await diagnostics.flush();
    if (lock && diagnostics.writeError) await atomicJson(actionFile(config), { ...progress, diagnostic_error: diagnostics.writeError }).catch(() => {});
    await collectorLock?.release(); await lock?.release();
    await diagnostics.record('action-released', { state: progress.state, stage: progress.stage, elapsed_ms: Date.now() - Date.parse(progress.started_at) });
    await diagnostics.flush();
  }
}
export function requestDataAction(config, action, dependencies = {}) {
  if (signalFor(config)?.aborted) return { accepted: false, reason: 'shutting_down' };
  if (config.demoMode) return { accepted: false, reason: 'demo_frozen', error: 'DEMO_FROZEN' };
  if (!['push', 'refresh'].includes(action)) throw new Error("Unknown data operation.");
  if (config.viewer) return { accepted: false, reason: 'view_only' };
  if (config.desktopProcessing && config.desktopProcessing.canManualRefresh !== true && (!isRecordsLayout(config) || action === 'refresh')) return { accepted: false, reason: 'processing_required', action, agent_required: true };
  const id = key(config);
  if (actions.has(id) || tasks.has(id)) return { accepted: false, reason: 'running' };
  const actionId = crypto.randomUUID(), startedAt = new Date().toISOString();
  const entry = { action, promise: null, progress: { action_id: actionId, diagnostic_log: `logs/actions/${actionId}.jsonl`, state: 'running', action, stage: 'starting', phase: 'starting', completed: 0, total: 0, phase_progress: null, phase_history: [], error: null, started_at: startedAt, phase_started_at: startedAt, updated_at: startedAt, elapsed_ms: 0, phase_elapsed_ms: 0 } };
  actions.set(id, entry);
  entry.promise = runDataAction(config, action, dependencies, entry).finally(() => actions.delete(id));
  entry.promise.catch(() => {});
  return { accepted: true, action, action_id: actionId };
}
export const requestPush = (config, dependencies) => requestDataAction(config, 'push', dependencies);

/** A verified model-free upload can finish the upload stage of an earlier
 * failed action. Never recover failed models, changed publications or a view
 * created by some later action merely because a transfer succeeded.
 */
export async function reconcileTransferredAction(config, sync) {
  if (!config.sourceId || !config.runtimeRoot || !config.dataRoot || config.viewer || config.readOnly || sync?.state !== 'synced' || sync.pending !== false) return false;
  let lock;
  try {
    lock = await acquireLock(config, await engine.assertCollectorPath(config, path.join(config.runtimeRoot, 'data-action.lock')), { kind: 'transfer-reconciliation', sourceId: config.sourceId });
    const action = await readJson(actionFile(config));
    if (action?.state !== 'failed' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(action.action_id || '') || action.stage !== 'uploading' || !['push', 'refresh'].includes(action.action) || !['SYNC_TOO_LARGE', 'SYNC_NOT_COMPLETED', 'SYNC_INPUT_CHANGING', 'SYNC_OFFLINE', 'SYNC_TIMEOUT', 'SYNC_GIT_FAILED', 'SYNC_AUTH_REQUIRED', 'SYNC_RETRY_EXHAUSTED', 'SYNC_INTERRUPTED'].includes(action.error)) return false;
    const { readRemoteSnapshot } = await import('./sync.mjs');
    const pointer = await readRemoteSnapshot(config);
    if (!pointer || pointer.revision !== sync.revision) return false;
    const active = await readJson(publishedPath(config, 'sources', config.sourceId, 'active.json'));
    const uploaded = await readJson(path.join(pointer.root, 'sources', config.sourceId, 'active.json'));
    if (!action.local_publication_version || active?.version !== action.local_publication_version || uploaded?.version !== active.version) return false;
    let integrated = null;
    if (action.action === 'refresh') {
      const { readIntegrationSnapshot } = await import('./integration.mjs');
      integrated = await readIntegrationSnapshot(config);
      const generated = Date.parse(integrated?.manifest.generated_at);
      const started = Date.parse(action.started_at), finished = Date.parse(action.finished_at || action.updated_at);
      if (!integrated || integrated.stale) return false;
      if (action.integrated_version || action.integrated_input_hash) {
        if (action.integrated_version !== integrated.manifest.version || action.integrated_input_hash !== integrated.currentInputHash) return false;
      } else if (integrated.manifest.created_by !== config.sourceId || !Number.isFinite(generated) || !Number.isFinite(started) || !Number.isFinite(finished) || finished < started || generated < started || generated > finished) return false;
      const remote = await readJson(publishedPath({dataRoot:pointer.root}, 'integrated', 'active.json'));
      if (remote?.version !== integrated.manifest.version || remote.input_hash !== integrated.currentInputHash) return false;
    }
    const now = new Date().toISOString();
    const recovered = { ...action, state: 'completed', stage: 'done', phase: 'done', error: null, code: null, pending: false, completed: 1, total: 1, phase_progress: { completed: 1, total: 1, unit: 'actions' }, updated_at: now, finished_at: now, recovered_by_sync: sync.revision, sync_revision: sync.revision, ...(integrated ? { integrated_version: integrated.manifest.version, integrated_input_hash: integrated.currentInputHash } : {}) };
    await atomicJson(actionFile(config), recovered);
    const diagnostics = createActionDiagnostics(config, { actionId: action.action_id, action: action.action });
    await diagnostics.record('action-recovered-after-transfer', { state: 'completed', stage: 'done', revision: sync.revision });
    await diagnostics.flush();
    return true;
  } catch (error) { if (error.code === 'LOCKED') return false; throw error; }
  finally { await lock?.release(); }
}
export const requestRefresh = (config, dependencies) => requestDataAction(config, 'refresh', dependencies);
export async function runAction(config, action, dependencies = {}) {
  if (config.demoMode) throw Object.assign(new Error("Demo data is frozen."), { code: 'DEMO_FROZEN' });
  const accepted = requestDataAction(config, action, dependencies);
  if (!accepted.accepted) throw Object.assign(new Error(accepted.reason === 'view_only' ? "View-only mode cannot organize or push diaries." : accepted.reason === 'processing_required' ? "Invoke the VibeDays skill so your agent can configure or continue the default AI processor." : "This source is organizing records. Wait for the current operation to finish."), { code: accepted.reason, ...(accepted.agent_required ? { agent_required: true } : {}) });
  return actions.get(key(config)).promise;
}
export const runPush = (config, dependencies) => runAction(config, 'push', dependencies);
export const runRefresh = (config, dependencies) => runAction(config, 'refresh', dependencies);
export async function waitForAction(config) { return actions.get(key(config))?.promise; }
const publicationReads = new Map();
const publicationKey=config=>JSON.stringify([config.dataRoot,config.runtimeRoot,config.sourceId,config.publishedOnly,config.effectiveRoot,config.viewer]);
export function invalidatePublicationStatus(config) {
  const entry=publicationReads.get(publicationKey(config));
  if(entry)entry.generation++;
}
function publicationStatus(config, fresh, trigger) {
  const id=publicationKey(config);
  let entry=publicationReads.get(id);
  if(!entry){entry={value:null,pending:null,generation:0,valueGeneration:-1,valueTrigger:null};publicationReads.set(id,entry);if(publicationReads.size>32)publicationReads.delete(publicationReads.keys().next().value);}
  // Live progress polls need not traverse an unchanged archive on every tick.
  // Explicit/CLI status still requests a fresh validated publication read.
  if(!entry.pending&&(fresh||!entry.value||entry.generation!==entry.valueGeneration||entry.valueTrigger!==trigger||Date.now()>=entry.nextCheckAt)){
    const generation=entry.generation;
    entry.started_at=new Date().toISOString();
    entry.pending=(async()=>{
      const integrationState=await integrationReadState(config);
      const revision=await timelineRevision(config,{integrationState}).catch(()=>({data_revision:null,source_epoch:null}));
      entry.value={integrationState,revision};
      entry.valueGeneration=generation;entry.valueTrigger=trigger;
      entry.completed_at=new Date().toISOString();
      entry.nextCheckAt=Date.now()+10000;
      return entry.value;
    })().finally(()=>{entry.pending=null;});
    entry.pending.catch(()=>{});
  }
  return entry;
}
export async function getStatus(config, { waitForPublication = true } = {}) {
  const recordsMode = isRecordsLayout(config);
  const base = recordsMode ? { state: 'idle', mode: config.viewer ? 'view_only' : 'records-v2', completed: 0, total: 0 } : config.viewer ? { state: 'idle', mode: 'view_only', completed: 0, total: 0 } : await engine.getStatus(config, { includeRevision: false });
  // Progress, publication revision and integration status share one validated
  // read. Reopening the complete archive for each status field delays startup.
  let action = actions.get(key(config))?.progress || await readJson(actionFile(config)).catch(() => null);
  if (action?.state === 'running' && !actions.has(key(config))) {
    const owner = await readJson(path.join(config.runtimeRoot, 'data-action.lock')).catch(() => null);
    const matching = !action.writer || (action.writer.pid === owner?.pid && action.writer.instanceId === owner?.instanceId);
    if (!matching || !await lockIsActive(config, path.join(config.runtimeRoot, 'data-action.lock'), owner)) action = { ...action, state: 'failed', error: 'DATA_ACTION_INTERRUPTED', error_message: "The previous organization was interrupted. Diaries and checkpoints are preserved; retry the operation." };
  }
  if (action?.state === 'running') action = { ...action, elapsed_ms: Math.max(0, Date.now() - Date.parse(action.started_at)), phase_elapsed_ms: Math.max(0, Date.now() - Date.parse(action.phase_started_at)) };
  const active = action && ['running', 'failed'].includes(action.state) ? { state: action.state, phase: action.phase, action: action.action, completed: action.completed, total: action.total, error: action.error_message || action.error } : {};
  const adapterStatus = config.viewer || recordsMode ? {} : await (await getAgent(config)).getStatus?.(config) || {};
  const sync=await getSyncStatus(config),trigger=JSON.stringify([action?.action_id,action?.state,action?.local_publication_version,sync.revision,sync.state]);
  const publication=publicationStatus(config,waitForPublication,trigger);
  const {integrationState,revision}= (waitForPublication?await publication.pending:publication.value)||{integrationState:{status:{state:'checking',usable:null}},revision:{data_revision:null,source_epoch:null}};
  const changed=Boolean(publication.pending&&(!publication.value||publication.valueGeneration!==publication.generation||publication.valueTrigger!==trigger));
  return { ...base, ...active, data_action: action, timeline_revision: revision.data_revision, source_epoch: revision.source_epoch, sync, script_version: await readScriptVersionStatus(config), integration: integrationState.status, publication_read: {state:publication.pending?'running':'completed',changed,started_at:publication.started_at,completed_at:publication.completed_at||null}, view_only: Boolean(config.viewer), ...adapterStatus };
}
export { readDay, readDays } from './engine.mjs';
