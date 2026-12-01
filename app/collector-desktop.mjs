import { loadConfig, hash } from '../core/common.mjs';
import { readRecordsSettings } from '../core/records/config.mjs';

/** A collector tray has no main writer, model or diary checkout. */
export async function loadDesktopConfig(options = {}) {
  const sourceId = options.sourceId === 'collector' ? null : options.sourceId;
  const preview = await loadConfig({ ...options, sourceId, readOnly: true });
  if (preview.writerId) return loadConfig({ ...options, sourceId });
  const records = await readRecordsSettings(preview);
  if (!records.repository || !records.endpoints.length) return options.readOnly ? preview : loadConfig({ ...options, sourceId });
  return {
    ...preview, records, sourceId: 'collector', sourceKind: 'viewer', storageVersion: 2,
    collectorOnly: true, setupRequired: true, viewer: false, readOnly: Boolean(options.readOnly),
    port: 0, syncIntervalMs: 0, processing: null, featureModules: [],
    profileFingerprint: hash({ collector_only: true, records }),
    desktopProcessing: { configured: false, autonomous: false, canAutoRefresh: false, canManualRefresh: false, reason: 'upload_only' },
  };
}

export function collectorDesktopPlan(config) {
  const records = config.records;
  const service = {
    will_start_or_reuse: true,
    background_sync: { enabled: false, interval_ms: 0, model_calls: false },
    background_refresh: { enabled: false, interval_ms: 3600000, model_calls: false },
    background_upload: { enabled: records.enabled && !records.paused, interval_ms: records.intervalMs, model_calls: false, settings_fingerprint: hash(records), endpoint_ids: records.endpoints.filter(row => row.enabled !== false).map(row => row.endpoint_id) },
  };
  const plan = { version: 1, state: 'planned', read_only: true, role: 'upload-only', source_id: config.sourceId, source_kind: config.sourceKind, profile_fingerprint: config.profileFingerprint, processing: null, destination: null, service, planned_actions: ['open'], browser: { will_request: false }, data_flow: { model_inputs: [], git_upload_paths: service.background_upload.endpoint_ids.map(id => `records/${id}/`) } };
  return { ...plan, plan_id: hash(plan) };
}
