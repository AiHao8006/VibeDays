import path from 'node:path';
import { atomicJson, acquireLock, assertProjectPath } from '../common.mjs';
import { throwIfCancelled, signalFor, isCancelled } from '../cancellation.mjs';
import { runSync } from '../sync.mjs';
import { collectIntegrationInput, organizeIntegration, publishIntegration, readIntegrationSnapshot, rebindIntegrationProvisional, integrationNeedsProjectNaming, integrationNeedsHumanSummary } from '../integration.mjs';
import { notifyDiaryPublication, notifySynchronization, getFeatures, isFeatureEnabled } from '../extensions.mjs';
import { readPreferences } from '../preferences.mjs';
import { assignMissingProjectIcons } from '../project-icon-assignment.mjs';
import { createActionDiagnostics, diagnosticFields, diagnosticError, transportDiagnostics } from '../action-diagnostics.mjs';
import { prepareCentralSources, finalizeCentralConsumption, integrationChanges } from './central-integration.mjs';
import { createEndpointLog } from './endpoint-log.mjs';

const conflict = error => /(?:CONFLICT|DIVERGED|LEASE_LOST|SOURCE_FACTS_CHANGED)/.test(error?.code || '');
const failure = (code, message) => Object.assign(new Error(message), { code });

/** The only production model workflow. Collection is an independent model-free
 * stage; all endpoint facts are subsequently processed by the main application. */
export async function runRecordsDataAction(config, action, dependencies, entry, { invalidatePublicationStatus = () => {} } = {}) {
  const diagnostics = createActionDiagnostics(config, { actionId: entry.progress.action_id, action });
  let localLock, sharedLock, lease, queue = Promise.resolve(), integrated, integrationInput, organizedAll, upload, localPending = false;
  const processedEndpoints = new Set();
  const save = patch => {
    const now = new Date().toISOString();
    entry.progress = { ...entry.progress, ...patch, updated_at: now, elapsed_ms: Math.max(0, Date.parse(now) - Date.parse(entry.progress.started_at)) };
    const value = structuredClone(entry.progress);
    queue = queue.catch(() => {}).then(async () => { await atomicJson(path.join(config.runtimeRoot, 'action-status.json'), value); await diagnostics.record('progress', value); });
    return queue;
  };
  const stage = (phase, patch = {}) => save({ stage: phase, phase, phase_started_at: new Date().toISOString(), ...patch });
  const onProgress = change => save({ ...diagnosticFields(change), state: 'running' });
  const sync = dependencies.runSync || runSync;
  const checkedSync = async options => {
    for (let attempt = 0; ; attempt++) {
      throwIfCancelled(config);
      const state = await sync(config, { ...options, actionId: entry.progress.action_id, onProgress });
      if (!options.pullOnly && !state?.code && !state?.busy && state?.state === 'pending' && state.pending_user_data === true && state.pending_source === false && attempt < 2) continue;
      if (state?.code || state?.busy || state?.state !== 'synced' || !options.pullOnly && state.pending === true) throw Object.assign(failure(state?.code || 'SYNC_NOT_COMPLETED', state?.error || 'Synchronization is incomplete; completed diaries and pending work are preserved.'), transportDiagnostics(state));
      return state;
    }
  };
  const ensureLease = async () => { throwIfCancelled(config); await lease?.assertCurrent?.(); };
  let changes = { changedDiaryDates: [], changedDiaryIds: [] };
  const integrate = async publication => {
    if (publication?.endpoint) processedEndpoints.add(publication.endpoint);
    await ensureLease();
    await stage('merging_projects', { date: publication?.date || null });
    const input = await (dependencies.collectIntegrationInput || collectIntegrationInput)(config);
    integrationInput = input;
    if (!input.projects.length || !input.days.length) return null;
    const previous = await (dependencies.readIntegrationSnapshot || readIntegrationSnapshot)(config);
    const needsNaming = await integrationNeedsProjectNaming(config, input, previous);
    const needsHumanSummary = await integrationNeedsHumanSummary(config, input, previous);
    if (previous && !previous.stale && previous.manifest.input_hash === input.inputHash && !needsNaming && !needsHumanSummary) {
      integrated = { changed: false, version: previous.manifest.version, inputHash: input.inputHash, reused: true };
      return integrated;
    }
    const metadata = publication?.metadataOnly && !needsNaming && !needsHumanSummary ? await rebindIntegrationProvisional(config, input, { snapshot: previous }) : null;
    const candidate = metadata || await (dependencies.organizeIntegration || organizeIntegration)(config, input, { invoke: dependencies.invoke, onProgress });
    organizedAll = candidate;
    await ensureLease();
    await stage('publishing_integrated', { date: publication?.date || null });
    integrated = await (dependencies.publishIntegration || publishIntegration)(config, candidate);
    invalidatePublicationStatus(config);
    const delta = integrationChanges(previous, candidate);
    changes = { changedDiaryDates: [...new Set([...changes.changedDiaryDates, ...delta.changedDiaryDates])], changedDiaryIds: [...new Set([...changes.changedDiaryIds, ...delta.changedDiaryIds])] };
    await save({ integrated_version: integrated.version, integrated_input_hash: candidate.inputHash, ...changes });
    if (delta.changedDiaryIds.length) await notifyDiaryPublication(config, { id: entry.progress.action_id, kind: action, origin: 'foreground', publishedAt: new Date().toISOString(), ...delta });
    return integrated;
  };
  try {
    localLock = await (dependencies.acquireActionLock || (() => acquireLock(config, assertProjectPath(config, path.join(config.runtimeRoot, 'data-action.lock')), { kind: 'data-action', action, sourceId: config.sourceId })))();
    await save({ writer: { pid: localLock.pid, instanceId: localLock.instanceId } });
    await stage('collecting');
    try {
      const collect = dependencies.collectorOnce || (await import('./collector.mjs')).collectorOnce;
      upload = await collect(config, { onProgress });
      localPending = upload?.pending === true || ['pending', 'failed', 'busy', 'capacity_exceeded'].includes(upload?.state) || (upload?.endpoints || []).some(source => source.pending || ['failed', 'capacity_exceeded'].includes(source.state));
      if (upload?.agent_required || upload?.state === 'conflict' || conflict(upload)) throw failure(upload.code || 'RECORDS_SOURCE_CONFLICT', 'A source conflict requires the agent. Pending raw records are preserved.');
    } catch (error) {
      if (isCancelled(error) || conflict(error)) throw error;
      localPending = true; upload = { state: 'pending', pending: true, code: error.code || 'RECORDS_UPLOAD_FAILED' };
      await diagnostics.record('local-upload-pending', { error });
    }
    await save({ source_upload: upload, pending_source: localPending });
    if (action === 'push') {
      const status = upload?.sync || { state: localPending ? 'pending' : 'synced', pending: localPending };
      await stage('done', { state: localPending ? 'pending' : 'completed', finished_at: new Date().toISOString(), completed: 1, total: 1 });
      return { upload, sync: status, pending: localPending };
    }
    await stage('pulling'); await checkedSync({ pullOnly: true });
    sharedLock = await (dependencies.acquireCentralLock || (() => acquireLock(config, assertProjectPath(config, path.join(config.dataRoot, '.runtime', 'central-integration.lock')), { kind: 'central-integration' })))();
    const acquireLease = dependencies.acquireIntegrationLease || (await import('./main-sync.mjs')).acquireRemoteIntegrationLease;
    lease = await acquireLease(config, { signal: signalFor(config) });
    // A different frontend may finish after our first pull but before this
    // reservation succeeds. Refresh its consumption proof before paying for
    // the same records; the lease fences the following model/publication work.
    await checkedSync({ pullOnly: true });
    await ensureLease();
    await stage('organizing_local');
    const afterSourcePublication = async context => {
      const preferences = await (dependencies.readPreferences || readPreferences)(config);
      for (const feature of getFeatures(config)) {
        if (!feature.afterSourcePublication || !isFeatureEnabled(feature, preferences)) continue;
        await ensureLease();
        if (feature.afterSourcePublicationStage) await stage(feature.afterSourcePublicationStage);
        const result = await feature.afterSourcePublication({ config: context.config, publication: context.publication, dependencies: { ...dependencies, materials: context.materials, incrementalRecords: context.incrementalRecords }, onProgress });
        if (feature.resultKey) await save({ [feature.resultKey]: result });
      }
    };
    const prepared = await (dependencies.prepareCentralSources || prepareCentralSources)(config, { invoke: dependencies.invoke, onProgress, readRecords: dependencies.readRecords, summarize: dependencies.summarize, reduce: dependencies.reduce, onSourcePublication: integrate, afterSourcePublication, beforePublish: ensureLease });
    for (const proof of prepared?.prepared || []) if (proof.endpoint_id) processedEndpoints.add(proof.endpoint_id);
    await integrate();
    if (integrated) { await ensureLease(); await (dependencies.finalizeCentralConsumption || finalizeCentralConsumption)(config); }
    let projectIcons = { state: 'completed', assigned: 0 };
    if (changes.changedDiaryIds.length) {
      try { projectIcons = await (dependencies.assignMissingProjectIcons || assignMissingProjectIcons)(config, { invoke: dependencies.invoke, onProgress }); }
      catch (error) { if (isCancelled(error)) throw error; projectIcons = { state: 'pending', code: diagnosticError(error).code }; }
      const preferences = await (dependencies.readPreferences || readPreferences)(config);
      for (const feature of getFeatures(config)) {
        if (!feature.afterIntegration || !isFeatureEnabled(feature, preferences)) continue;
        await ensureLease(); if (feature.afterIntegrationStage) await stage(feature.afterIntegrationStage);
        const result = await feature.afterIntegration({ config, input: integrationInput, integrated: organizedAll, dependencies, onProgress, stage });
        if (feature.resultKey) await save({ [feature.resultKey]: result });
      }
    }
    await stage('uploading'); const status = await checkedSync({ operation: 'refresh' });
    await ensureLease();
    const maintain = dependencies.maintainRecords || (await import('./maintenance.mjs')).maintainRecords;
    const maintenance = await maintain(config, { signal: signalFor(config) });
    if (maintenance.changed || maintenance.deleted_batches || maintenance.discarded_unprocessed || maintenance.compacted) await checkedSync({ pullOnly: true });
    const pendingMaintenance = maintenance.state === 'pending', pending = localPending || pendingMaintenance;
    await stage('done', { state: pending ? 'pending' : 'completed', finished_at: new Date().toISOString(), last_success: pending ? null : new Date().toISOString(), completed: 1, total: 1, pending_source: localPending, pending_maintenance: pendingMaintenance, sync_revision: status.revision, project_icons: projectIcons });
    const syncState = pending ? { ...status, state: 'pending', pending: true, pending_source: localPending, pending_maintenance: pendingMaintenance } : status;
    if (!pending) await notifySynchronization(config, { id: entry.progress.action_id, kind: action, origin: 'foreground', completedAt: entry.progress.finished_at });
    for (const endpoint of processedEndpoints) await createEndpointLog(config, endpoint, 'integration').record('diary-synchronization-finished', { state: pending ? 'pending' : 'completed', pending });
    return { upload, prepared, integration: integrated, sync: syncState, pending, project_icons: projectIcons, maintenance };
  } catch (error) {
    for (const endpoint of processedEndpoints) await createEndpointLog(config, endpoint, 'integration').record('diary-synchronization-failed', { state: isCancelled(error) ? 'interrupted' : 'failed', error });
    const agentRequired = conflict(error);
    await diagnostics.record('action-error', { error, agent_required: agentRequired });
    if (localLock) await save({ state: 'failed', error: error.code || 'DATA_ACTION_FAILED', error_message: agentRequired ? 'Synchronization found a conflict. Ask your agent to resolve it; local records and completed diaries are preserved.' : error.message, ...transportDiagnostics(error), agent_required: agentRequired, finished_at: new Date().toISOString() });
    if (agentRequired) error.agent_required = true;
    throw error;
  } finally {
    await queue.catch(() => {});
    await lease?.release?.().catch(error => diagnostics.record('lease-release-failed', { error }));
    await sharedLock?.release(); await localLock?.release(); await diagnostics.flush();
  }
}
