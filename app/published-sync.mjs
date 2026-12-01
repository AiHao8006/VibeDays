import { runSync } from '../core/sync.mjs';
import { randomUUID } from 'node:crypto';
import { notifySynchronization } from '../core/extensions.mjs';

/** Wait for an existing transfer before performing this model-free request. */
export async function syncPublished(config, options = {}, { sync = runSync, timeoutMs = 120000, pause = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const started = Date.now();
  let result, retries = 0;
  do {
    result = await sync(config, options);
    if (!options.pullOnly && !result.code && result.state === 'pending' && result.pending === true && result.pending_user_data === true && result.pending_source === false && retries++ < 2) continue;
    if (!result.busy || Date.now() - started >= timeoutMs) break;
    await pause(1000);
  } while (true);
  if (result.code || result.busy || result.pending !== false || result.state !== 'synced') throw Object.assign(new Error(result.error || 'Published diary synchronization is incomplete. Check status and retain its checkpoint.'), { code: result.code || (result.busy ? 'SYNC_BUSY_TIMEOUT' : 'SYNC_INCOMPLETE') });
  if (!options.pullOnly && config.sourceId && config.dataRoot && config.runtimeRoot) {
    try { if (await (await import('../core/workflow.mjs')).reconcileTransferredAction(config, result)) result = { ...result, recovered_action: true }; }
    catch (error) { result = { ...result, action_recovery_error: /^[A-Z0-9_]+$/.test(error.code || '') ? error.code : 'ACTION_RECOVERY_FAILED' }; }
  }
  if (!options.pullOnly) await notifySynchronization(config, { id: options.actionId || result.sync_id || randomUUID(), kind: 'sync', origin: 'foreground', completedAt: result.completed_at || new Date().toISOString() });
  return result;
}
