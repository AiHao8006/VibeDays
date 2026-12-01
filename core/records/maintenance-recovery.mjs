import fs from 'node:fs/promises';
import path from 'node:path';
import { processAlive, readJson, atomicJson } from '../common.mjs';
import { recordsFault, validateProtocol, checkedPath } from './archive.mjs';
import { repositoryFromRemote } from './config.mjs';

export function assertMainMaintenanceDestination(config, client) {
  if ((client.branch || config.records?.branch || 'main') !== 'main' || config.records?.branch && config.records.branch !== 'main') throw recordsFault('RECORDS_MAIN_BRANCH_REQUIRED', 'Data maintenance is restricted to the main branch.');
  const repository = client.repository || config.records?.repository;
  if (typeof repository !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) throw recordsFault('RECORDS_REPOSITORY_INVALID', 'Data maintenance requires a verified GitHub repository.');
  for (const bound of [config.dataRemote ? repositoryFromRemote(config.dataRemote) : null, config.records?.repository].filter(Boolean)) if (bound.toLowerCase() !== repository.toLowerCase()) throw recordsFault('RECORDS_REPOSITORY_BINDING_CONFLICT', 'The uploader and main data repository bindings differ. Ask the Agent to inspect them before maintenance.');
  return { repository, branch: 'main', remote: `https://github.com/${repository}.git` };
}

/** Only the main role may recover a fence. A normal compare-and-set commit
 * invalidates any older force-with-lease candidate without overwriting data. */
export async function recoverMaintenanceFence(config, client, { head, protocol, now = new Date(), processProbe = processAlive } = {}) {
  assertMainMaintenanceDestination(config, client);
  if (!protocol?.maintenance?.active) return { recovered: false, reason: 'not_active' };
  const expiry = Date.parse(protocol.maintenance.expires_at);
  let permitted = Number.isFinite(expiry) && expiry <= new Date(now).getTime(), receiptFile = null;
  const root = await checkedPath(config, config.runtimeRoot, 'history-maintenance');
  for (const entry of await fs.readdir(root, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; })) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !/^[a-f0-9-]{36}$/.test(entry.name)) continue;
    const file = path.join(root, entry.name, 'receipt.json'), info = await fs.lstat(file).catch(() => null);
    if (!info?.isFile() || info.isSymbolicLink()) continue;
    await checkedPath(config, root, entry.name + '/receipt.json');
    const receipt = await readJson(file);
    if (receipt?.maintenance_id !== protocol.maintenance.id || receipt.repository?.toLowerCase() !== client.repository?.toLowerCase() || receipt.branch !== 'main') continue;
    if (receipt.state === 'interrupted' || Number.isSafeInteger(receipt.process_id) && receipt.process_id > 0 && processProbe(receipt.process_id) === false) { permitted = true; receiptFile = file; break; }
  }
  if (!permitted) return { recovered: false, reason: 'active_owner' };
  const actual = await client.getHead();
  if (head && actual.sha !== head.sha) throw recordsFault('RECORDS_REMOTE_CONFLICT', 'The repository changed while recovering maintenance. Recheck its current version.');
  const current = validateProtocol(JSON.parse(await client.readFile('published/protocol.json', actual.sha)));
  if (!current.maintenance?.active || current.maintenance.id !== protocol.maintenance.id) return { recovered: false, reason: 'already_changed' };
  const updated = { ...current, maintenance: { active: false, state: 'idle', recovered_at: new Date(now).toISOString(), recovered_from: current.maintenance.id, ...(current.maintenance.last_compacted_at ? { last_compacted_at: current.maintenance.last_compacted_at } : {}) } };
  const result = await client.commitFiles({ base: actual, files: [{ path: 'published/protocol.json', content: JSON.stringify(updated, null, 2) + '\n' }], message: 'Recover interrupted data-history maintenance' });
  if (receiptFile) {
    await checkedPath(config, root, path.relative(root, receiptFile).replaceAll('\\', '/'));
    await atomicJson(receiptFile, { ...await readJson(receiptFile), state: 'recovered', recovered_at: new Date(now).toISOString(), recovered_revision: result.sha });
  }
  return { recovered: true, revision: result.sha };
}
