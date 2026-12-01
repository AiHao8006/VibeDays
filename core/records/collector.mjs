import path from 'node:path';
import fs from 'node:fs/promises';
import { atomicJson, readJson, hash, acquireLock } from '../common.mjs';
import { signalFor, runWithCancellation, cancellationError, cancellableDelay } from '../cancellation.mjs';
import { getAgent } from '../extensions.mjs';
import { readRecordsSettings } from './config.mjs';
import { privateRecordsRoot, assertPrivateRecordPath, verifyDeviceIdentity, recordsError } from './identity.mjs';
import { createGitHubClient } from './github-client.mjs';
import { safeMessage, redactRecordText } from './privacy.mjs';
import { emptyHead, createBatches, validateHead, parseBatch } from './batches.mjs';
import { endpointMetadata, validateMetadata, sourceBindingValid } from './storage.mjs';
import { retentionFiles } from './retention-own.mjs';
import { recordSnapshotCoverage, recordSourceScanPartial, validateRecordCoverage } from './coverage.mjs';
import { transportDiagnostics } from '../action-diagnostics.mjs';
import { createEndpointLog, writeEndpointWatcher, watcherProof } from './endpoint-log.mjs';
import { randomUUID } from 'node:crypto';
import { checkScriptVersions, readScriptVersionStatus } from '../script-version.mjs';
import { recordHistoryScope, readHistoryImport, requestHistoryImport, recordHistoryImportProgress, describeRecordHistory } from './history.mjs';

const json = value => JSON.stringify(value, null, 2) + '\n';
const sameHead = (a, b) => a?.sequence === b?.sequence && a?.hash === b?.hash && a?.writer_id === b?.writer_id;
const abort = signal => { if (signal?.aborted) throw cancellationError(); };
const stateFile = (config, endpoint) => path.join(privateRecordsRoot(config), 'endpoints', endpoint.endpoint_id, 'checkpoint.json');
async function sourceConfig(config, endpoint) {
  const localRoot = path.join(config.scriptsRoot, '.local');
  const root = await readJson(path.join(localRoot, 'config.json'), {});
  let profile = {};
  if (endpoint.sourceId && endpoint.sourceId !== root.sourceId) {
    if (!/^[a-z][a-z0-9-]{0,79}$/.test(endpoint.sourceId)) throw recordsError('RECORDS_SOURCE_INVALID', 'The endpoint source binding is invalid.');
    profile = await readJson(path.join(localRoot, 'profiles', endpoint.sourceId + '.json'), {});
    if (profile.sourceId !== endpoint.sourceId) throw recordsError('RECORDS_SOURCE_INVALID', 'The configured source profile is missing.');
  }
  const original = { ...root, ...profile }, originalRuntime = original.runtimeMode === 'root' ? localRoot : original.runtimeProfile || Object.keys(profile).length ? path.join(localRoot, 'profiles', original.sourceId) : localRoot;
  const runtimeRoot = path.join(privateRecordsRoot(config), 'endpoints', endpoint.endpoint_id, 'collector');
  const sourceBound = endpoint.sourceId && endpoint.sourceId === original.sourceId;
  const selected = { ...config, ...original, scriptsRoot: config.scriptsRoot, workspaceRoot: config.workspaceRoot, dataRoot: config.dataRoot, runtimeRoot, sourceId: endpoint.sourceId || endpoint.endpoint_id, writerId: sourceBound ? original.writerId || endpoint.writer_id : endpoint.writer_id, sourceKind: endpoint.platform, recordRoot: endpoint.recordRoot, recordEndpointId: endpoint.endpoint_id, recordsFile: endpoint.recordsFile, recordsOnly: true, recordAdapter: endpoint.recordAdapter || (sourceBound ? original.recordAdapter : undefined), historyScope: { mode: 'all' } };
  const adapter = await getAgent(selected);
  const originalAdapter = sourceBound ? await getAgent({ ...config, ...original, sourceKind: original.sourceKind || 'codex' }) : null;
  const binding = { source_id: original.sourceId, writer_id: original.writerId };
  return { ...selected, ...await adapter.recordsConfig?.(selected, { endpoint, originalRuntime }), recordSourceBinding: sourceBound && original.sourceId !== endpoint.endpoint_id && originalAdapter?.id === endpoint.platform && sourceBindingValid(binding) ? binding : null };
}
async function otherCheckpointBytes(config, target) {
  let bytes = 0;
  const endpointsRoot = path.join(privateRecordsRoot(config), 'endpoints');
  for (const entry of await fs.readdir(endpointsRoot, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; })) {
    if (entry.isSymbolicLink()) throw recordsError('RECORDS_SYMLINK', 'Record queue paths cannot follow links.');
    if (!entry.isDirectory()) continue;
    const other = path.join(endpointsRoot, entry.name, 'checkpoint.json');
    if (path.resolve(other) === target) continue;
    await assertPrivateRecordPath(config, other);
    bytes += (await fs.stat(other).catch(error => { if (error.code === 'ENOENT') return null; throw error; }))?.size || 0;
  }
  return bytes;
}
async function saveState(config, endpoint, state, settings) {
  const target = await assertPrivateRecordPath(config, stateFile(config, endpoint));
  const bytes = Buffer.byteLength(json(state)) + await otherCheckpointBytes(config, target);
  if (bytes > settings.outboxBytes) throw recordsError('RECORDS_OUTBOX_FULL', 'The bounded device-wide record queue is full. Resolve its upload or retention in the agent.');
  await atomicJson(target, state);
}
function checkState(state, endpoint) {
  if (!state || state.schema_version !== 1 || state.endpoint_id !== endpoint.endpoint_id || state.writer_id !== endpoint.writer_id || !state.seen || typeof state.seen !== 'object' || !Array.isArray(state.pending)) throw recordsError('RECORDS_CHECKPOINT_INVALID', 'The endpoint checkpoint is invalid.');
  validateHead(state.confirmed_head, endpoint);
  if (state.baseline_at !== endpoint.baseline_at) throw recordsError('RECORDS_BASELINE_CONFLICT', 'The original enrollment baseline changed. Preserve the checkpoint and use collector import-history to widen the scan.');
  if (state.coverage) validateRecordCoverage(state.coverage);
  let previous = state.confirmed_head;
  for (const batch of state.pending) {
    const parsed = parseBatch(batch.content, { endpoint, relative: batch.path });
    validateHead(batch.head, endpoint);
    if (parsed.manifest.hash !== batch.head.hash || parsed.manifest.last_sequence !== batch.head.sequence || parsed.manifest.previous_hash !== previous.hash || parsed.manifest.first_sequence !== previous.sequence + 1) throw recordsError('RECORDS_CHECKPOINT_INVALID', 'The pending batch chain is invalid.');
    previous = batch.head;
  }
  return state;
}
async function readRemoteJson(client, relative, head) {
  const content = await client.readFile(relative, head.sha);
  try { return content == null ? null : JSON.parse(content); } catch { throw recordsError('RECORDS_REMOTE_JSON_INVALID', 'Remote record metadata is invalid.'); }
}
async function endpointOnce(config, endpoint, settings, dependencies) {
  const { client, signal, now, collect, onProgress = () => {} } = dependencies;
  abort(signal);
  let base = await client.getHead();
  const scriptVersion = await checkScriptVersions(config, { ...dependencies.scriptVersionOptions, client, head: base, now, onProgress });
  dependencies.onScriptVersion?.(scriptVersion);
  const protocol = await readRemoteJson(client, 'published/protocol.json', base);
  if (!protocol || protocol.schema_version !== 2) throw recordsError('RECORDS_PROTOCOL_REQUIRED', 'The data repository must be migrated to the raw-record architecture.');
  const maintenance = protocol.maintenance;
  if (maintenance === true || maintenance?.active === true || maintenance?.state && !['idle', 'normal', 'ready', 'complete', 'completed'].includes(maintenance.state)) return { endpoint_id: endpoint.endpoint_id, state: 'paused', pending: true, reason: 'repository_maintenance' };
  if (protocol.capacity?.state === 'blocked') return { endpoint_id: endpoint.endpoint_id, state: 'capacity_exceeded', pending: true };
  const configuredBudget = protocol.retention?.budget_bytes ?? 1073741824;
  if (!Number.isSafeInteger(configuredBudget) || configuredBudget < 1) throw recordsError('RECORDS_RETENTION_POLICY_INVALID', 'The repository capacity policy is invalid.');
  const capacityBudget = Math.min(configuredBudget, 1073741824);
  let estimatedRepositoryBytes = dependencies.repositoryBytes || 0;
  if (estimatedRepositoryBytes >= capacityBudget) return { endpoint_id: endpoint.endpoint_id, state: 'capacity_exceeded', pending: true };
  const commitOwned = async request => {
    const addedBytes = request.files.reduce((bytes, file) => bytes + (file.content == null ? 0 : Buffer.byteLength(file.content)), 0);
    if (estimatedRepositoryBytes + addedBytes > capacityBudget) throw recordsError('RECORDS_STORAGE_LIMIT', 'The next record commit would exceed the known repository capacity budget.');
    const result = await client.commitFiles(request); estimatedRepositoryBytes += addedBytes; return result;
  };
  const label = redactRecordText(endpoint.label || endpoint.endpoint_id).text.replace(/[\r\n]/g, ' ').slice(0, 200);
  const prefix = `records/${endpoint.endpoint_id}/`, remoteMetadata = await readRemoteJson(client, prefix + 'metadata.json', base);
  if (remoteMetadata) { validateMetadata(remoteMetadata); if (remoteMetadata.writer_id !== endpoint.writer_id || remoteMetadata.endpoint_id !== endpoint.endpoint_id) throw recordsError('RECORDS_WRITER_CONFLICT', 'The endpoint belongs to another writer.'); }
  const remoteHead = validateHead(await readRemoteJson(client, prefix + 'head.json', base) || emptyHead(endpoint), endpoint);
  let state = await readJson(await assertPrivateRecordPath(config, stateFile(config, endpoint)));
  if (!state) {
    if (remoteHead.sequence) throw recordsError('RECORDS_CHECKPOINT_RECOVERY_REQUIRED', 'This endpoint already has uploaded records. Recover its private checkpoint before collecting again.');
    state = { schema_version: 1, endpoint_id: endpoint.endpoint_id, writer_id: endpoint.writer_id, baseline_at: endpoint.baseline_at, confirmed_head: emptyHead(endpoint), seen: {}, pending: [], epoch: protocol.epoch || null };
  } else checkState(state, endpoint);
  // A lost response after an accepted ref update must not create a second batch.
  const accepted = state.pending.findIndex(batch => sameHead(batch.head, remoteHead));
  if (accepted >= 0) { state.confirmed_head = remoteHead; state.pending.splice(0, accepted + 1); await saveState(config, endpoint, state, settings); }
  if (!sameHead(state.confirmed_head, remoteHead)) throw recordsError('RECORDS_REMOTE_CONFLICT', 'The remote endpoint changed independently. Resolve its chain in the agent.');
  const importedHistory = await readHistoryImport(config, endpoint);
  const effectiveStart = importedHistory?.effective_start_at || state.baseline_at;
  const inclusiveHistory = Boolean(importedHistory || ['7d', '30d', 'all', 'recent'].includes(endpoint.history_scope?.mode));
  if (state.epoch !== (protocol.epoch || null)) { state.epoch = protocol.epoch || null; await saveState(config, endpoint, state, settings); }
  // Resolving local profile metadata performs no native chat collection. A
  // missing profile still permits flushing a previously durable queue first.
  let source, sourceError; try { source = await sourceConfig(config, endpoint); } catch (error) { sourceError = error; }
  const ownMetadata = endpointMetadata(endpoint), binding = source?.recordSourceBinding;
  if (binding && remoteMetadata?.source_binding && (binding.source_id !== remoteMetadata.source_binding.source_id || binding.writer_id !== remoteMetadata.source_binding.writer_id)) throw recordsError('RECORDS_SOURCE_BINDING_CONFLICT', 'The enrolled source identity changed. Resolve its binding in the agent.');
  let uploaded = 0, metadata = { ...(remoteMetadata || ownMetadata), ...(ownMetadata.device_os ? { device_os: ownMetadata.device_os } : {}), ...(binding ? { source_binding: binding } : {}), ...(state.coverage ? { coverage: state.coverage } : {}) };
  if (scriptVersion.local_version) {
    const previous = metadata.script_version, current = scriptVersion.local_version;
    metadata.script_version = previous?.revision === current.revision && previous?.repository === current.repository && previous?.branch === current.branch ? previous : current;
  }
  let metadataDirty = !remoteMetadata || JSON.stringify(metadata) !== JSON.stringify(remoteMetadata);
  const flush = async () => {
    while (state.pending.length) {
      abort(signal);
      const selected = [], budget = settings.uploadBytes - (metadataDirty ? Buffer.byteLength(json(metadata)) : 0) - 4096; let bytes = 0;
      for (const batch of state.pending) { const size = Buffer.byteLength(batch.content); if (selected.length && bytes + size > budget) break; if (!selected.length && size > budget) throw recordsError('RECORDS_UPLOAD_LIMIT', 'The upload limit cannot fit its metadata and next raw shard.'); selected.push(batch); bytes += size; }
      const head = selected.at(-1).head;
      const files = [...(metadataDirty ? [{ path: prefix + 'metadata.json', content: json(metadata) }] : []), ...selected.map(batch => ({ path: batch.path, content: batch.content })), { path: prefix + 'head.json', content: json(head) }];
      base = await commitOwned({ base, files, message: `Upload ${label} text records` });
      metadataDirty = false;
      const accepted = selected.reduce((sum, batch) => sum + batch.manifest.last_sequence - batch.manifest.first_sequence + 1, 0);
      state.confirmed_head = head; state.pending.splice(0, selected.length); uploaded += accepted;
      dependencies.onAcceptedUpload?.(accepted);
      await saveState(config, endpoint, state, settings);
    }
  };
  await flush();
  abort(signal); await onProgress({ phase: 'uploading_records', endpoint_id: endpoint.endpoint_id });
  if (sourceError) throw sourceError;
  const transform = raw => safeMessage(raw, endpoint, settings);
  const inputBudget = Math.min(settings.uploadBytes, settings.outboxBytes);
  // Native adapters expose an exclusive millisecond cutoff. Historical choices
  // include their first instant, unlike the legacy strictly-after enrollment mode.
  const adapterBaseline = inclusiveHistory ? new Date(Date.parse(effectiveStart) - 1).toISOString() : effectiveStart;
  const context = { endpoint, baselineAt: adapterBaseline, transform, maximumBytes: inputBudget, messageBytes: settings.messageBytes, knownRecords: state.seen, signal, onProgress };
  const snapshot = collect ? await collect(source, context) : await (await getAgent(source)).collectRecords?.(source, context);
  if (!snapshot || !Array.isArray(snapshot.messages)) throw recordsError('RECORDS_COLLECTOR_UNSUPPORTED', 'This adapter does not implement model-free text collection.');
  const messages = [], updates = [], nextSeen = { ...state.seen }; let hasMore = snapshot.has_more === true, inputBytes = 0;
  for (const raw of snapshot.messages) {
    abort(signal);
    if (inclusiveHistory ? Date.parse(raw.timestamp) < Date.parse(effectiveStart) : Date.parse(raw.timestamp) <= Date.parse(effectiveStart)) continue;
    // A source's "already sanitized" flag is not a privacy boundary. Reapply
    // the shared transform even to adapter-prepared records before publication.
    let message = transform(raw);
    if (!message) continue;
    const previous = nextSeen[message.native_key];
    const contentRevision = message.revision;
    if ((previous?.content_revision || previous?.revision) === contentRevision) continue;
    const messageBytes = Buffer.byteLength(JSON.stringify(message)) + 1;
    if (messages.length && inputBytes + messageBytes > inputBudget) { hasMore = true; break; }
    if (previous) { const { revision, ...material } = message; message = { ...material, supersedes_revision: previous.revision }; message.revision = hash(message); }
    nextSeen[message.native_key] = { revision: message.revision, content_revision: contentRevision, native_text_hash: hash([message.role, message.timestamp, message.text, message.truncation || null]), date: message.date };
    updates.push([message.native_key, nextSeen[message.native_key]]); inputBytes += messageBytes;
    messages.push(message);
  }
  // Compare unchanged native material separately from a published revision's lineage.
  if (messages.length) {
    const target = await assertPrivateRecordPath(config, stateFile(config, endpoint));
    const available = settings.outboxBytes - await otherCheckpointBytes(config, target);
    const candidate = count => {
      const seen = { ...state.seen }; for (const [key, value] of updates.slice(0, count)) seen[key] = value;
      const created = createBatches(messages.slice(0, count), endpoint, state.confirmed_head, { shardBytes: settings.shardBytes, now });
      return { ...state, coverage: recordSnapshotCoverage({ ...snapshot, has_more: hasMore || count < messages.length }, effectiveStart, { inclusive: inclusiveHistory }), seen, pending: created.batches };
    };
    let selected = messages.length, next = candidate(selected);
    if (Buffer.byteLength(json(next)) > available) {
      let low = 0, high = messages.length;
      while (low < high) { const middle = Math.ceil((low + high) / 2); if (Buffer.byteLength(json(candidate(middle))) <= available) low = middle; else high = middle - 1; }
      selected = low;
      if (!selected) throw recordsError('RECORDS_OUTBOX_FULL', 'The bounded device queue cannot fit one new record and its identity metadata.');
      next = candidate(selected); hasMore = true;
    }
    if (JSON.stringify(next.coverage) !== JSON.stringify(metadata.coverage)) { metadata = { ...metadata, coverage: next.coverage }; metadataDirty = true; }
    await saveState(config, endpoint, next, settings); state = next; await flush();
  } else {
    const coverage = recordSnapshotCoverage({ ...snapshot, has_more: hasMore }, effectiveStart, { inclusive: inclusiveHistory });
    if (JSON.stringify(coverage) !== JSON.stringify(metadata.coverage)) { metadata = { ...metadata, coverage }; metadataDirty = true; }
    state.coverage = coverage;
  }
  if (metadataDirty) {
    base = await commitOwned({ base, files: [{ path: prefix + 'metadata.json', content: json(metadata) }, ...(!remoteMetadata ? [{ path: prefix + 'head.json', content: json(state.confirmed_head) }] : [])], message: `Update ${label} record coverage` });
    metadataDirty = false;
    await saveState(config, endpoint, state, settings);
  }
  abort(signal);
  const deletions = await retentionFiles(client, endpoint, base, settings);
  if (deletions.length) {
    const retention = await readRemoteJson(client, `published/retention/${endpoint.endpoint_id}.json`, base);
    const cleanHead = { ...state.confirmed_head, cleanup_generation: retention.generation || 0 };
    await commitOwned({ base, files: [...deletions, { path: prefix + 'head.json', content: json(cleanHead) }], message: `Prune consumed ${label} raw records` });
    state.confirmed_head = cleanHead; await saveState(config, endpoint, state, settings);
  }
  const deferred = Boolean(Object.keys(state.coverage.days).length || state.coverage.undated_deferred_records || state.coverage.overflow_days);
  const sourcePartial = recordSourceScanPartial(snapshot);
  const outcome = sourcePartial ? 'partial' : hasMore ? 'pending' : deferred ? 'deferred' : 'completed';
  const currentHistory = importedHistory ? await recordHistoryImportProgress(config, endpoint, { expectedRevision: importedHistory.revision || 0, state: outcome, has_more: hasMore, uploaded, sequence: state.confirmed_head.sequence, deferred, source: state.coverage.source }) : await readHistoryImport(config, endpoint);
  const scopeChanged = Boolean(currentHistory && (currentHistory.revision || 0) !== (importedHistory?.revision || 0));
  return { endpoint_id: endpoint.endpoint_id, state: scopeChanged ? 'pending' : outcome, uploaded, sequence: state.confirmed_head.sequence, pruned: deletions.length, pending: scopeChanged || sourcePartial || hasMore || deferred, has_more: hasMore, coverage: snapshot.coverage, source: state.coverage.source, history: describeRecordHistory(endpoint, currentHistory) };
}
/** One bounded, model-free scan of explicitly enrolled local endpoints. */
export async function collectorOnce(config, dependencies = {}) {
  const signal = dependencies.signal || signalFor(config), settings = await readRecordsSettings(config);
  if (dependencies.historyChoice != null) recordHistoryScope(dependencies.historyChoice, { now: dependencies.now || new Date(), allowFromNow: false });
  // Local intent is accepted before upload ownership can be busy or paused.
  // This does not start work or alter the original upload chain.
  if (dependencies.historyChoice != null && !config.demoMode && !config.viewer && !config.viewOnly && !config.readOnly) {
    const selected = settings.endpoints.filter(endpoint => endpoint.enabled !== false);
    if (selected.length !== 1) throw recordsError('RECORDS_HISTORY_SOURCE_REQUIRED', 'Select exactly one enabled local endpoint for historical import.');
    await requestHistoryImport(config, selected[0], dependencies.historyChoice, { now: dependencies.now || new Date(), fingerprint: dependencies.fingerprint });
  }
  if (!settings.enabled || settings.paused || config.demoMode || config.viewer || config.viewOnly || config.readOnly) return { state: 'disabled', model_called: false, pending: false, endpoints: [] };
  const logs = new Map(settings.endpoints.filter(endpoint => endpoint.enabled !== false).map(endpoint => [endpoint.endpoint_id, createEndpointLog(config, endpoint.endpoint_id, 'upload')]));
  for (const log of logs.values()) await log.record('round-started', { state: 'running' });
  try {
    let checkedVersion;
    const result = await collectorRound(config, settings, { ...dependencies, signal, onScriptVersion: value => { if (!checkedVersion?.persistence_error) checkedVersion = value; } });
    for (const [endpoint, log] of logs) {
      const outcome = result.endpoints.find(value => value.endpoint_id === endpoint) || result;
      await log.record('round-finished', { ...outcome, code: outcome.error, model_called: false });
      if (outcome !== result) { outcome.logs = { upload: log.file }; if (log.writeError) outcome.log_error = log.writeError; }
      if (log.writeError) (result.log_errors ||= []).push({ endpoint_id: endpoint, ...log.writeError });
    }
    result.script_version = checkedVersion?.persistence_error ? checkedVersion : await readScriptVersionStatus(config, dependencies.scriptVersionOptions);
    return result;
  } catch (error) {
    for (const log of logs.values()) await log.record('round-failed', { state: signal?.aborted ? 'interrupted' : 'failed', error });
    throw error;
  }
}
async function collectorRound(config, settings, dependencies) {
  const signal = dependencies.signal;
  abort(signal);
  if (settings.endpoints.length) {
    try { await verifyDeviceIdentity(config, settings.endpoints, { fingerprint: dependencies.fingerprint }); }
    catch (error) { return { state: 'conflict', model_called: false, pending: true, endpoints: settings.endpoints.map(endpoint => ({ endpoint_id: endpoint.endpoint_id, state: 'conflict', pending: true, error: error.code || 'RECORDS_DEVICE_INVALID', guidance: error.message })) }; }
  }
  let lease;
  try { lease = await acquireLock(config, path.join(privateRecordsRoot(config), 'collector.lock'), { kind: 'records-collector' }); }
  catch (error) { if (error.code === 'LOCKED') return { state: 'busy', model_called: false, pending: true, endpoints: await Promise.all(settings.endpoints.filter(endpoint => endpoint.enabled !== false).map(async endpoint => ({ endpoint_id: endpoint.endpoint_id, state: 'busy', pending: true, history: describeRecordHistory(endpoint, await readHistoryImport(config, endpoint)) }))) }; throw error; }
  try {
    const endpoints = [];
    for (const endpoint of settings.endpoints.filter(value => value.enabled !== false)) {
      abort(signal);
      const client = dependencies.client || createGitHubClient(config, { ...settings, allowedPaths: [`records/${endpoint.endpoint_id}/`], signal });
      try {
        const repository = client.getRepository ? await client.getRepository() : null;
        if (repository && repository.private !== true) throw recordsError('RECORDS_PRIVATE_REPOSITORY_REQUIRED', 'Conversation text can be uploaded only to the configured private repository.');
        if (repository?.permissions?.push === false) throw recordsError('RECORDS_REPOSITORY_READ_ONLY', 'The signed-in GitHub account has no write access to the private diary repository. Grant access through GitHub and retry with the same endpoint and baseline.');
        if (repository?.size >= 1048576) { endpoints.push({ endpoint_id: endpoint.endpoint_id, state: 'capacity_exceeded', pending: true }); continue; }
        let result, acceptedUploads = 0;
        for (let attempt = 1; ; attempt++) {
          try {
            result = await runWithCancellation(signal, () => endpointOnce(config, endpoint, settings, { ...dependencies, client, signal, repositoryBytes: Number.isFinite(repository?.size) ? repository.size * 1024 : 0, now: dependencies.now || new Date(), onAcceptedUpload: count => { acceptedUploads += count; } }));
            break;
          } catch (error) {
            // Rebuild against the new branch head and the durable queue. Never
            // repeat a failed mutation blindly or bypass own-head validation.
            if (error.code !== 'RECORDS_REMOTE_CONFLICT' || attempt >= 3) throw error;
            abort(signal);
          }
        }
        if (Number.isInteger(result.uploaded)) result.uploaded = acceptedUploads;
        endpoints.push(result);
      } catch (error) {
        if (signal?.aborted || error.code === 'TASK_INTERRUPTED' || error.name === 'AbortError') throw cancellationError();
        endpoints.push({ endpoint_id: endpoint.endpoint_id, state: /CONFLICT|EPOCH/.test(error.code || '') ? 'conflict' : /FULL|LIMIT/.test(error.code || '') ? 'capacity_exceeded' : 'pending', pending: true, error: error.code || 'RECORDS_UPLOAD_FAILED', ...transportDiagnostics(error), guidance: 'Ask an agent to inspect the retained local checkpoint and resolve the reported condition.' });
      }
    }
    const pending = endpoints.some(endpoint => endpoint.pending), conflict = endpoints.some(endpoint => endpoint.state === 'conflict');
    return { state: conflict ? 'conflict' : pending ? 'pending' : 'completed', model_called: false, pending, endpoints };
  } finally { await lease.release(); }
}
/** Linux CLI owner. The caller supplies its process-wide abort signal. */
export async function collectorWatch(config, dependencies = {}) {
  const signal = dependencies.signal || signalFor(config);
  if (!signal) throw recordsError('RECORDS_SIGNAL_REQUIRED', 'The collector watcher requires a shutdown signal.');
  const startedAt = new Date().toISOString(), runId = randomUUID(), owners = new Map();
  let watchLease;
  const remember = async () => {
    const settings = await readRecordsSettings(config);
    if (!watchLease && settings.endpoints.some(value => value.enabled !== false)) {
      const file = await assertPrivateRecordPath(config, path.join(privateRecordsRoot(config), 'watcher.lock'));
      try { watchLease = await acquireLock(config, file, { kind: 'records-watcher' }); }
      catch (error) { if (error.code === 'LOCKED') throw recordsError('RECORDS_WATCHER_ALREADY_RUNNING', 'This installation already has a watcher. Verify its saved process identity instead of starting another.'); throw error; }
    }
    for (const endpoint of settings.endpoints.filter(value => value.enabled !== false)) if (!owners.has(endpoint.endpoint_id)) {
      const log = createEndpointLog(config, endpoint.endpoint_id, 'upload', { runId }); owners.set(endpoint.endpoint_id, log);
      await writeEndpointWatcher(config, endpoint.endpoint_id, watcherProof(config, runId, startedAt, 'running'));
      await log.record('watch-started', { state: 'running', started_at: startedAt });
    }
    return settings;
  };
  let failed = null;
  try {
    await remember();
    while (!signal.aborted) {
      const result = await collectorOnce(config, { ...dependencies, signal });
      await dependencies.onResult?.({ ...result, watcher: watcherProof(config, runId, startedAt, 'running') });
      if (signal.aborted) break;
      const settings = await remember();
      await cancellableDelay({ signal }, settings.intervalMs);
    }
  } catch (error) {
    if (!signal.aborted) { failed = error; throw error; }
  } finally {
    try {
      for (const [endpoint, log] of owners) {
        await log.record(failed ? 'watch-failed' : 'watch-stopped', { state: failed ? 'failed' : 'stopped', ...(failed ? { error: failed } : {}), finished_at: new Date().toISOString() });
        await writeEndpointWatcher(config, endpoint, watcherProof(config, runId, startedAt, failed ? 'failed' : 'stopped'));
      }
    } finally { await watchLease?.release(); }
  }
  return { state: 'stopped', model_called: false };
}
