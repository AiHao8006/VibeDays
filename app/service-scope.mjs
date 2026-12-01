import { hash, normalizeSourcePath } from '../core/common.mjs';
import { buildSkillPlan } from './skill-plan.mjs';

const changed = () => Object.assign(new Error('The diary service scope changed or could not be verified. Inspect the saved startup plan before starting the service.'), { code: 'SKILL_SERVICE_SCOPE_CHANGED', category: 'configuration' });

/** Bind the service's saved execution and transfer scope without launching it. */
export async function describeServiceScope(config, dependencies = {}) {
  const localOnly = Boolean(dependencies.localOnly ?? config.localOnly);
  const plan = await buildSkillPlan({ ...config, skillDefaultBehavior: localOnly ? 'menu' : 'refresh-open', ...(localOnly ? { syncIntervalMs: 0 } : {}) }, { noOpen: true }, dependencies);
  const fingerprint = hash({
    version: 1,
    local_only: localOnly,
    source_id: config.sourceId,
    source_kind: config.sourceKind,
    profile_fingerprint: plan.profile_fingerprint,
    data_root: normalizeSourcePath(config.dataRoot),
    port: localOnly ? 0 : config.port,
    interval_ms: plan.service.background_sync.interval_ms,
    background_refresh: plan.service.background_refresh,
    ...(plan.service.background_upload ? { background_upload: plan.service.background_upload } : {}),
    destination_identity: plan.destination?.identity || null,
    ...(plan.processing_readiness ? { processing_readiness: plan.processing_readiness } : {}),
  });
  return { fingerprint, remote: plan.destination?.remote || null, ...(plan.processing_readiness ? { syncReady: plan.processing_readiness.destination_ready, reason: plan.processing_readiness.destination_ready ? null : plan.processing_readiness.reason || 'repository_required' } : {}) };
}

/** The fingerprint is a change guard, not an authorization token. */
export async function verifyServiceScope(config, expected, dependencies = {}) {
  if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)) throw changed();
  let scope;
  try { scope = await describeServiceScope(config, dependencies); }
  catch { throw changed(); }
  if (scope.fingerprint !== expected) throw changed();
  return scope;
}
