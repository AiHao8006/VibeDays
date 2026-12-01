import path from 'node:path';
import { atomicJson, acquireConfigurationLock, readJson } from '../core/common.mjs';
import { readRecordsSettings, checkedRecordsSettingsFile, validateRecordsSettings } from '../core/records/config.mjs';
import { allocateEndpoint, endpointKey, ensureDeviceIdentity, privateRecordsRoot, platformValid, recordsError } from '../core/records/identity.mjs';
import { getAgent } from '../core/extensions.mjs';
import { repositoryFromConfig } from '../core/records/destination.mjs';
import { recordHistoryScope, historyStart } from '../core/records/history.mjs';
import { normalizeHistoryScope } from '../core/history-scope.mjs';
export { readRecordsSettings } from '../core/records/config.mjs';

async function prepareRegistrations(config, settings, registrations, now, history, historyScope) {
  const selected = [];
  // Check every adapter before missing-choice questions or identity writes.
  for (const registration of registrations) {
    if (!platformValid(registration?.platform)) throw recordsError('RECORDS_ENDPOINT_INVALID', 'Register an explicit canonical agent platform and absolute history root.');
    const adapter = await getAgent({ sourceKind: registration.platform, recordAdapter: registration.recordAdapter });
    if (registration.history_scope != null) throw recordsError('RECORDS_HISTORY_INVALID', 'A raw registration cannot supply generated history timestamps. Select --history 7d, 30d or all.');
    const normalized = { ...registration, platform: adapter.fallback ? registration.platform : adapter.id };
    const existing = settings.endpoints.find(endpoint => endpoint.binding_key === endpointKey(normalized));
    if (adapter.fallback && registration.recordAdapter !== 'imported-records' && !existing) throw recordsError('RECORDS_NATIVE_ADAPTER_UNAVAILABLE', 'No installed native collector supports this platform. Read agents/imported/README.md and explicitly select recordAdapter="imported-records" for a genuine export; an ordinary history directory is not an export.');
    selected.push({ adapter, normalized, existing });
  }
  const prepared = [];
  for (const { adapter, normalized: input, existing } of selected) {
    let normalized = input;
    if (existing && (normalized.history || history) && (normalized.history || history) !== (existing.history_scope?.mode || 'from-now')) throw recordsError('RECORDS_HISTORY_ALREADY_BOUND', 'This endpoint already has a fixed upload scope. Use collector import-history with its endpoint ID to widen it.');
    if (!existing) {
      // A previously saved legacy 31-day profile may migrate internally. This
      // is not a new public choice and must keep its original exact cutoff.
      const legacyScope = historyScope?.mode === 'recent' && !normalized.history && !history;
      const scope = legacyScope ? normalizeHistoryScope(historyScope) : recordHistoryScope(normalized.history || historyScope?.mode || history, { now: historyScope?.selectedAt || now });
      if (historyScope && JSON.stringify(normalizeHistoryScope(historyScope)) !== JSON.stringify(scope)) throw recordsError('RECORDS_HISTORY_INVALID', 'The submitted history scope must retain its original fixed selection time.');
      // A native baseline is derived from the submitted choice, never an editable identity field.
      delete normalized.baseline_at;
      if (adapter.prepareRecordRegistration) normalized = await adapter.prepareRecordRegistration(config, normalized, { now });
      const inherited = scope.mode === 'from-now' && normalized.baseline_at;
      normalized = { ...normalized, history_scope: scope, baseline_at: inherited || historyStart(scope), ...(inherited ? { baseline_origin: 'adapter-continuity' } : legacyScope ? { baseline_origin: 'legacy-profile-history' } : {}) };
      delete normalized.history;
    }
    endpointKey(normalized);
    prepared.push(normalized);
  }
  return prepared;
}

/** Agent-owned configuration; no collection, model, or network operations. */
export async function configureRecordsSettings(config, patch = {}, { registrations = [], history, historyScope, now = new Date(), fingerprint, expected, assertContext } = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw recordsError('RECORDS_SETTINGS_INVALID', 'Collector settings must be an object of supported editable fields.');
  const editable = new Set(['enabled', 'paused', 'intervalMs', 'messageBytes', 'shardBytes', 'uploadBytes', 'outboxBytes', 'retainedDays', 'repository', 'branch']);
  if (Object.keys(patch).some(key => !editable.has(key))) throw recordsError('RECORDS_SETTINGS_READ_ONLY', 'Endpoint identities and history scopes are generated references. Register endpoints with collector configure --register and widen history with import-history; --set edits only supported uploader settings.');
  // Missing first-upload choices leave no configuration lock, directory or writer behind.
  if (registrations.length) await prepareRegistrations(config, await readRecordsSettings({ ...config, records: undefined }), registrations, now, history, historyScope);
  const lock = await acquireConfigurationLock(config);
  try {
    await assertContext?.();
    const current = await readRecordsSettings({ ...config, records: undefined }), file = await checkedRecordsSettingsFile(config);
    for (const [key, value] of Object.entries(expected || {})) if (JSON.stringify(current[key]) !== JSON.stringify(value) && JSON.stringify(current[key]) !== JSON.stringify(patch[key])) throw recordsError('RECORDS_SETTINGS_CONFLICT', 'Collector settings changed after this editing document was read. Refresh it without discarding pending choices.');
    const original = await readJson(file, {});
    let settings = validateRecordsSettings({ ...current, ...patch });
    if (settings.repository || config.dataRemote) repositoryFromConfig({ ...config, records: settings });
    if (registrations.length) {
      const prepared = await prepareRegistrations(config, settings, registrations, now, history, historyScope);
      const device = await ensureDeviceIdentity(config, { now, fingerprint, allowLegacyBinding: true });
      const endpoints = [...settings.endpoints];
      device.last_slots ||= {};
      for (const endpoint of endpoints) device.last_slots[endpoint.platform] = Math.max(device.last_slots[endpoint.platform] || 0, endpoint.slot);
      for (const normalized of prepared) {
        const endpoint = allocateEndpoint(device, endpoints, normalized, { now });
        const existingIndex = endpoints.findIndex(existing => existing.endpoint_id === endpoint.endpoint_id);
        if (existingIndex < 0) endpoints.push(endpoint); else endpoints[existingIndex] = endpoint;
        device.last_slots[endpoint.platform] = Math.max(device.last_slots[endpoint.platform] || 0, endpoint.slot);
      }
      settings = validateRecordsSettings({ ...settings, endpoints });
      await atomicJson(path.join(privateRecordsRoot(config), 'device.json'), device);
    }
    await atomicJson(file, { ...original, schema_version: 1, records: settings });
    return { state: 'configured', file, settings, model_called: false, restart_required: true };
  } finally { await lock.release(); }
}
