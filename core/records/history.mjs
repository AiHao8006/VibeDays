import path from 'node:path';
import { atomicJson, readJson, acquireLock } from '../common.mjs';
import { normalizeHistoryScope } from '../history-scope.mjs';
import { privateRecordsRoot, assertPrivateRecordPath, verifyDeviceIdentity, recordsError } from './identity.mjs';
import { readRecordsSettings } from './config.mjs';

export const RECORD_HISTORY_START = '1970-01-01T00:00:00.000Z';
export const RECORD_HISTORY_CHOICES = Object.freeze([
  { value: '7d', label: 'Last 7 days' },
  { value: '30d', label: 'Last 30 days' },
  { value: 'all', label: 'All available records' },
]);
export function recordHistoryScope(choice, { now = new Date(), allowFromNow = true } = {}) {
  if (!RECORD_HISTORY_CHOICES.some(item => item.value === choice) && !(allowFromNow && choice === 'from-now')) {
    const error = recordsError(choice == null ? 'RECORDS_HISTORY_CHOICE_REQUIRED' : 'RECORDS_HISTORY_INVALID', 'Choose the first upload range in the Agent selection dialog: 7d, 30d or all.');
    error.required_choices = ['history']; error.history_choices = RECORD_HISTORY_CHOICES;
    throw error;
  }
  return normalizeHistoryScope(choice, { now });
}
export const historyStart = scope => scope.startAt || RECORD_HISTORY_START;
const importFile = (config, endpoint) => path.join(privateRecordsRoot(config), 'endpoints', endpoint.endpoint_id, 'history-import.json');

/** A small, private widening receipt. Original enrollment and all upload acknowledgements remain intact. */
export async function readHistoryImport(config, endpoint) {
  const file = await assertPrivateRecordPath(config, importFile(config, endpoint)), saved = await readJson(file);
  if (!saved) return null;
  if (saved.schema_version !== 1 || saved.endpoint_id !== endpoint.endpoint_id || saved.writer_id !== endpoint.writer_id || !saved.requests || Array.isArray(saved.requests) || Object.keys(saved.requests).some(choice => !RECORD_HISTORY_CHOICES.some(item => item.value === choice)) || !Object.hasOwn(saved.requests, saved.last_choice)) throw recordsError('RECORDS_HISTORY_IMPORT_INVALID', 'The retained history import scope is invalid. Preserve it and ask an Agent to inspect it.');
  let earliest = Date.parse(endpoint.baseline_at);
  for (const [choice, value] of Object.entries(saved.requests)) {
    const scope = normalizeHistoryScope(value);
    if (scope.mode !== choice) throw recordsError('RECORDS_HISTORY_IMPORT_INVALID', 'The retained history import choice does not match its fixed scope.');
    earliest = Math.min(earliest, Date.parse(historyStart(scope)));
  }
  if (saved.revision != null && (!Number.isSafeInteger(saved.revision) || saved.revision < 1)) throw recordsError('RECORDS_HISTORY_IMPORT_INVALID', 'The retained history revision is invalid.');
  if (saved.progress && (!['requested', 'pending', 'partial', 'deferred', 'completed'].includes(saved.progress.state) || saved.progress.checked_at != null && !Number.isFinite(Date.parse(saved.progress.checked_at)))) throw recordsError('RECORDS_HISTORY_IMPORT_INVALID', 'The retained history progress is invalid.');
  if (saved.progress?.source && (!['complete', 'partial'].includes(saved.progress.source.status) || saved.progress.source.reason != null && !['backlog_pending', 'deferred_coverage_window', 'undated_final_state', 'adapter_scope_limited'].includes(saved.progress.source.reason))) throw recordsError('RECORDS_HISTORY_IMPORT_INVALID', 'The retained history source diagnostic is invalid.');
  if (!Number.isFinite(earliest) || saved.effective_start_at !== new Date(earliest).toISOString()) throw recordsError('RECORDS_HISTORY_IMPORT_INVALID', 'The retained history import must preserve its widest confirmed scope.');
  return saved;
}

// Intent and progress share a short cross-process lock, never a network lease.
async function withHistoryLock(config, endpoint, operation) {
  const file = await assertPrivateRecordPath(config, importFile(config, endpoint) + '.lock');
  const deadline = Date.now() + 10000;
  let lease;
  while (!lease) {
    try { lease = await acquireLock(config, file, { kind: 'records-history' }); }
    catch (error) {
      if (error.code !== 'LOCKED' || Date.now() >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
  try { return await operation(); } finally { await lease.release(); }
}
/** Save a submitted local choice before attempting supervised upload. No upload is acknowledged. */
export async function requestHistoryImport(config, endpoint, choice, { now = new Date(), fingerprint } = {}) {
  const requested = recordHistoryScope(choice, { now, allowFromNow: false });
  const settings = await readRecordsSettings({ ...config, records: undefined });
  const owned = settings.endpoints.find(item => item.endpoint_id === endpoint.endpoint_id);
  if (!owned || owned.writer_id !== endpoint.writer_id || owned.baseline_at !== endpoint.baseline_at || owned.device_id !== endpoint.device_id) throw recordsError('RECORDS_HISTORY_SOURCE_REQUIRED', 'Select an endpoint and writer registered in this installation.');
  await verifyDeviceIdentity(config, [owned], { fingerprint });
  return withHistoryLock(config, owned, async () => {
  const before = await readHistoryImport(config, endpoint);
  if (before?.requests[choice]) return before;
  const requests = { ...(before?.requests || {}), [choice]: requested };
  const effective = Math.min(Date.parse(before?.effective_start_at || endpoint.baseline_at), Date.parse(historyStart(requested)));
  const saved = { schema_version: 1, revision: (before?.revision || 0) + 1, endpoint_id: endpoint.endpoint_id, writer_id: endpoint.writer_id, requests, last_choice: choice, effective_start_at: new Date(effective).toISOString(), progress: effective < Date.parse(before?.effective_start_at || endpoint.baseline_at) || !before ? { state: 'requested' } : before.progress || { state: 'requested' } };
  await atomicJson(await assertPrivateRecordPath(config, importFile(config, endpoint)), saved);
  return saved;
  });
}
export async function recordHistoryImportProgress(config, endpoint, { expectedRevision, state, has_more, uploaded, sequence, deferred, source } = {}) {
  return withHistoryLock(config, endpoint, async () => {
  const saved = await readHistoryImport(config, endpoint);
  // An older scan cannot complete or replace a newly widened submitted scope.
  if (!saved || (saved.revision || 0) !== expectedRevision) return saved;
  saved.progress = { state, checked_at: new Date().toISOString(), has_more: Boolean(has_more), uploaded, sequence, deferred: Boolean(deferred), ...(source ? { source: { status: source.status, ...(source.reason ? { reason: source.reason } : {}) } } : {}) };
  await atomicJson(await assertPrivateRecordPath(config, importFile(config, endpoint)), saved);
  return saved;
  });
}
export function describeRecordHistory(endpoint, imported = null) {
  return { mode: imported?.last_choice || endpoint.history_scope?.mode || 'from-now', selected_at: imported?.requests[imported.last_choice]?.selectedAt || endpoint.history_scope?.selectedAt || endpoint.created_at || endpoint.baseline_at,
    registered_at: endpoint.created_at || null, original_baseline_at: endpoint.baseline_at, effective_start_at: imported?.effective_start_at || endpoint.baseline_at,
    ...(imported ? { imported_scopes: Object.keys(imported.requests), import_state: imported.progress?.state || 'requested', ...(imported.progress?.checked_at ? { last_scan_at: imported.progress.checked_at } : {}), ...(imported.progress?.source ? { source: imported.progress.source } : {}) } : {}) };
}
