import { annotateManualMaintenance } from '../core/manual-records.mjs';
import { annotateBubbleMaintenance } from '../core/bubble-edits.mjs';
import { getFeatures } from '../core/extensions.mjs';

/** Explicit metadata-only maintenance; it never starts collection, models or sync. */
export async function annotateUserMaintenance(config) {
  if (config.viewer || config.localOnly || config.readOnly) throw Object.assign(new Error('VIEW_ONLY'), { code: 'VIEW_ONLY' });
  const results = [
    { kind: 'manual-records', ...await annotateManualMaintenance(config) },
    { kind: 'diary-edits', ...await annotateBubbleMaintenance(config) },
  ];
  for (const feature of getFeatures(config)) if (typeof feature.userMaintenance?.annotate === 'function') {
    results.push({ kind: 'feature', feature: feature.id, ...await feature.userMaintenance.annotate({ config }) });
  }
  const annotated = results.reduce((sum, item) => sum + (item.records || item.annotated || 0), 0);
  return { action: 'annotate-user-maintenance', source_id: config.sourceId, changed: results.some(item => item.changed || item.records || item.annotated), annotated, model_called: false, results };
}
