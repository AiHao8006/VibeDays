import path from 'node:path';
import { readJson, processAlive } from '../core/common.mjs';
import { assertCollectorPath } from '../core/engine.mjs';
import { serviceRuntimeRoot } from './service-mode.mjs';

/** Foreground skill commands execute inside the same tray worker and cancellation scope. */
export async function runDesktopWork(config, action, { endpointIds = null, historyChoice = null, pullOnly = false, maintenanceOptions = null, featureChoices = null, openBrowserOnStart = true, request = fetch, open = null, timeoutMs = 1800000 } = {}) {
  if (!['upload', 'refresh', 'sync', 'message-counts', 'revise-briefs', 'feature-setup'].includes(action)) throw fail('DESKTOP_ACTION_INVALID', 'Unknown tray work action.');
  await (open || (await import('./agent.mjs')).openDiary)(config, { openBrowser: false, openBrowserOnStart });
  await controlDesktop(config, 'status');
  const owner = await readJson(path.join(serviceRuntimeRoot(config), 'desktop-owner.json'));
  if (!owner) throw fail('DESKTOP_OWNER_UNAVAILABLE', 'The tray stopped before this action started.');
  const response = await request(`http://127.0.0.1:${owner.controlPort}/work`, { method: 'POST', headers: { Authorization: `Bearer ${owner.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ action, instanceId: owner.instanceId, sourceId: owner.sourceId, ...(endpointIds ? { endpointIds } : {}), ...(historyChoice ? { historyChoice } : {}), ...(pullOnly ? { pullOnly: true } : {}), ...(maintenanceOptions ? { maintenanceOptions } : {}), ...(action === 'feature-setup' ? { featureChoices } : {}) }), redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  const receipt = await response.json();
  if (!response.ok || receipt.completed !== true) throw fail(receipt.code || 'DESKTOP_WORK_FAILED', receipt.error || 'Inspect the tray status before retrying this action.');
  return receipt.result;
}

export const SERVICE_ACTIONS = ['status', 'open', 'open-config', 'pause', 'resume', 'restart', 'quit'];
const fail = (code, message) => Object.assign(new Error(message), { code });
const samePath = (a, b) => typeof a === 'string' && typeof b === 'string' && (process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));
const replacementTransition = error => error?.code === 'SERVICE_SHUTTING_DOWN' || ['ECONNREFUSED', 'ECONNRESET', 'UND_ERR_SOCKET'].includes(error?.cause?.code);

/** Use the verified installation owner's private capability, never a public Web route. */
export async function controlDesktop(config, action = 'status', { timeoutMs = 30000, request = fetch, alive = processAlive } = {}) {
  if (!SERVICE_ACTIONS.includes(action)) throw fail('DESKTOP_ACTION_INVALID', 'Use service status, open, open-config, pause, resume, restart or quit.');
  const root = serviceRuntimeRoot(config);
  const ownerFile = await assertCollectorPath(config, path.join(root, 'desktop-owner.json'));
  const lockFile = await assertCollectorPath(config, path.join(root, 'desktop.lock'));
  const owner = await readJson(ownerFile), lock = await readJson(lockFile);
  if (!owner || !lock || alive(owner.pid) !== true) {
    if (action === 'status') return { state: 'stopped', running: false };
    throw fail('DESKTOP_OWNER_UNAVAILABLE', 'No verified tray owner is running. Use open to start VibeDays.');
  }
  if (owner.instanceId !== lock.instanceId || owner.pid !== lock.pid || owner.sourceId !== config.sourceId || !samePath(owner.scriptsRoot, config.scriptsRoot) || !samePath(owner.dataRoot, config.dataRoot) || !Number.isInteger(owner.controlPort) || owner.controlPort < 1 || owner.controlPort > 65535 || !/^[a-f0-9]{64}$/.test(owner.token || '')) throw fail('DESKTOP_SCOPE_MISMATCH', 'The tray owner identity does not match this installation/source. No action was sent.');
  const response = await request(`http://127.0.0.1:${owner.controlPort}/control`, {
    method: 'POST', headers: { Authorization: `Bearer ${owner.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, instanceId: owner.instanceId, sourceId: owner.sourceId }), redirect: 'error', signal: AbortSignal.timeout(Math.min(timeoutMs, 15000)),
  });
  const receipt = await response.json();
  if (!response.ok) throw fail(receipt.code || 'DESKTOP_CONTROL_FAILED', receipt.error || 'The tray action failed.');
  if (!['restart', 'quit'].includes(action)) return receipt;
  const deadline = Date.now() + timeoutMs;
  do {
    const current = await readJson(ownerFile), currentLock = await readJson(lockFile);
    const oldStopped = alive(owner.pid) === false && (!owner.nativePid || alive(owner.nativePid) === false);
    if (action === 'quit' && oldStopped) return { action, state: 'stopped', running: false };
    if (action === 'restart' && oldStopped && current?.instanceId !== owner.instanceId && current?.instanceId === currentLock?.instanceId && current?.sourceId === owner.sourceId && samePath(current?.scriptsRoot, owner.scriptsRoot) && samePath(current?.dataRoot, owner.dataRoot)) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;
      try {
        const verified = await controlDesktop(config, 'status', { timeoutMs: remainingMs, request, alive });
        if (verified.running) return { ...verified, action, state: 'restarted', previous_instance_id: owner.instanceId };
      } catch (error) {
        // A replacement publishes its capability before startup opening ends.
        // Retry only that startup/connection transition, never auth or scope.
        if (!replacementTransition(error)) throw error;
      }
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  throw fail('DESKTOP_CONTROL_TIMEOUT', `The ${action} was requested but completion could not be verified. Inspect service status before retrying.`);
}

export function serviceMenu(locale = 'en') {
  const names = locale === 'zh' ? ['查看服务状态', '打开日记', '打开配置文件', '暂停后台任务', '恢复后台任务', '重启服务', '退出服务'] : ['View service status', 'Open diary', 'Open configuration file', 'Pause background work', 'Resume background work', 'Restart service', 'Quit service'];
  const actions = SERVICE_ACTIONS.map((action, index) => ({ number: index + 1, name: names[index], action, command: `service --choice ${action}` }));
  return { submenu: 'service', actions, menu_text: actions.map(row => `${row.number}. ${row.name}`).join('\n') };
}
