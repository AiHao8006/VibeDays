import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicJson, hash, readJson } from '../common.mjs';
import { signalFor, throwIfCancelled } from '../cancellation.mjs';
import { createGitHubClient } from './github-client.mjs';
import { parseBatch } from './batches.mjs';
import { validateMetadata } from './storage.mjs';
import { downloadSnapshot, recordsFault, validateProtocol, checkedPath } from './archive.mjs';
import { assertMainMaintenanceDestination, recoverMaintenanceFence } from './maintenance-recovery.mjs';

const text = value => JSON.stringify(value, null, 2) + '\n';
const retryable = error => ['RECORDS_REMOTE_CONFLICT', 'GITHUB_CONFLICT'].includes(error.code);
const proofFields = ['batch_id', 'batch_sequence', 'first_sequence', 'last_sequence', 'hash', 'previous_hash', 'body_sha256', 'date'];
const proofFor = batch => Object.fromEntries([...proofFields.map(key => [key, batch.manifest[key]]), ['path', batch.path]]);
function consumed(batch, consumption) {
  if (consumption?.writer_id !== batch.manifest.writer_id) return false;
  const end = consumption.resolved_through_sequence ?? consumption.consumed_through_sequence;
  if (batch.manifest.last_sequence <= end && typeof consumption.publication_version === 'string' && Number.isFinite(Date.parse(consumption.published_at)) && !(consumption.discarded_ranges || []).some(range => range.first_sequence <= batch.manifest.last_sequence && range.last_sequence >= batch.manifest.first_sequence)) return true;
  return consumption.batches?.some(proof => proof.batch_id === batch.manifest.batch_id && proof.hash === batch.manifest.hash && proof.first_sequence === batch.manifest.first_sequence && proof.last_sequence === batch.manifest.last_sequence && proof.body_sha256 === batch.manifest.body_sha256 && typeof proof.publication_version === 'string' && Number.isFinite(Date.parse(proof.published_at)));
}
function mergeRanges(ranges) {
  const result = [];
  for (const range of ranges.slice().sort((a, b) => a.first_sequence - b.first_sequence)) {
    const previous = result.at(-1);
    if (previous && range.first_sequence <= previous.last_sequence + 1) previous.last_sequence = Math.max(previous.last_sequence, range.last_sequence);
    else result.push({ first_sequence: range.first_sequence, last_sequence: range.last_sequence });
  }
  return result;
}
export function validateRetentionPolicy(policy) {
  if (!Number.isSafeInteger(policy.record_days) || policy.record_days < 1 || policy.record_days > 365 || !Number.isSafeInteger(policy.budget_bytes) || policy.budget_bytes < 1 || !Number.isFinite(policy.warning_fraction) || !Number.isFinite(policy.pressure_fraction) || !(policy.warning_fraction > 0 && policy.warning_fraction < policy.pressure_fraction && policy.pressure_fraction < 1) || !Number.isSafeInteger(policy.history_interval_days) || policy.history_interval_days < 1 || typeof policy.emergency_discard_unprocessed !== 'boolean') throw recordsFault('RECORDS_RETENTION_POLICY_INVALID', 'Retention settings are invalid. No original records were deleted. Ask the Agent to correct the policy.');
  return policy;
}
/** Consecutive tombstones collapse to a hash bridge. Remaining runs are bounded
 * by retained live batches rather than by the number of past upload cycles. */
export function compactDeletionProofs(proofs, liveBatches = []) {
  const deduplicated = new Map(proofs.map(proof => [proof.first_sequence + ':' + proof.last_sequence, proof]));
  const sorted = [...deduplicated.values()].sort((a, b) => a.first_sequence - b.first_sequence);
  const result = [];
  for (const proof of sorted) {
    const previous = result.at(-1);
    if (previous && previous.last_sequence + 1 === proof.first_sequence && previous.hash === proof.previous_hash) {
      previous.last_sequence = proof.last_sequence; previous.hash = proof.hash; previous.batch_sequence = proof.batch_sequence;
      previous.contains_discarded ||= proof.reason === 'capacity_unprocessed' || proof.contains_discarded === true;
      if (previous.reason !== proof.reason) previous.reason = 'retention';
      delete previous.path; delete previous.batch_id; delete previous.body_sha256;
    } else result.push({ ...proof, first_batch_sequence: proof.first_batch_sequence ?? proof.batch_sequence, contains_discarded: proof.contains_discarded === true || proof.reason === 'capacity_unprocessed' });
  }
  return result;
}
function endpointBatches(files) {
  const endpoints = new Map();
  for (const [relative, content] of files) {
    const match = /^records\/([^/]+)\/metadata\.json$/.exec(relative);
    if (match) endpoints.set(match[1], { metadata: validateMetadata(JSON.parse(content)), batches: [] });
  }
  for (const [relative, content] of files) {
    const match = /^records\/([^/]+)\/batches\//.exec(relative);
    if (!match) continue;
    const endpoint = endpoints.get(match[1]);
    if (!endpoint) throw recordsFault('RECORDS_METADATA_INVALID', 'A raw batch has no endpoint identity.');
    endpoint.batches.push({ ...parseBatch(content, { endpoint: endpoint.metadata, relative }), path: relative, bytes: Buffer.byteLength(content) });
  }
  return endpoints;
}
function endpointDocuments(files, id, metadata) {
  const read = relative => files.has(relative) ? JSON.parse(files.get(relative)) : null;
  const consumption = read(`published/consumption/${id}.json`);
  const retention = read(`published/retention/${id}.json`) || { schema_version: 1, endpoint_id: id, writer_id: metadata.writer_id, generation: 0, deletions: [], deleted: [], bridges: [], discarded_days: {} };
  for (const document of [consumption, retention].filter(Boolean)) if (document.schema_version !== 1 || document.endpoint_id !== id || document.writer_id !== metadata.writer_id) throw recordsFault('RECORDS_RETENTION_INVALID', 'A retention document does not match the endpoint writer.');
  return { consumption, retention };
}
function resolveTerminal(id, metadata, docs, batches, changes) {
  const ledger = docs.consumption || { schema_version: 1, endpoint_id: id, writer_id: metadata.writer_id, consumed_through_sequence: 0, consumed_head_hash: null, resolved_through_sequence: 0, resolved_head_hash: null, discarded_ranges: [], publication_version: null, published_at: null, batches: [], prepared: [] };
  const terminal = new Map();
  for (const proof of ledger.batches || []) terminal.set(proof.first_sequence, { ...proof, terminal: true });
  for (const proof of docs.retention.deleted || []) terminal.set(proof.first_sequence, { ...proof, terminal: true });
  for (const batch of batches) terminal.set(batch.manifest.first_sequence, { ...batch.manifest, terminal: changes.get(batch.path) === null || consumed(batch, ledger) });
  let resolved = ledger.resolved_through_sequence ?? ledger.consumed_through_sequence;
  let resolvedHash = ledger.resolved_head_hash ?? ledger.consumed_head_hash ?? '0'.repeat(64);
  for (const proof of [...terminal.values()].sort((a, b) => a.first_sequence - b.first_sequence)) {
    if (proof.last_sequence <= resolved) continue;
    if (proof.first_sequence !== resolved + 1 || !proof.terminal) break;
    if (proof.previous_hash !== resolvedHash) throw recordsFault('RECORDS_CHAIN_INVALID', 'A deletion does not extend the verified terminal record chain.');
    resolved = proof.last_sequence; resolvedHash = proof.hash;
  }
  const discarded = mergeRanges([...(ledger.discarded_ranges || []), ...(docs.retention.discarded_ranges || []).filter(range => range.last_sequence <= resolved)]);
  const through = Math.min(resolved, discarded[0] ? discarded[0].first_sequence - 1 : resolved);
  const throughHash = through === 0 ? null : through === resolved ? resolvedHash : through === ledger.consumed_through_sequence ? ledger.consumed_head_hash : [...terminal.values()].find(proof => proof.last_sequence === through)?.hash;
  if (through > 0 && !throughHash) throw recordsFault('RECORDS_CHAIN_INVALID', 'The consumed-prefix hash is missing. Preserve the records and ask the Agent.');
  return { ...ledger, consumed_through_sequence: through, consumed_head_hash: throughHash, resolved_through_sequence: resolved, resolved_head_hash: resolved ? resolvedHash : null, discarded_ranges: discarded, batches: (ledger.batches || []).filter(proof => proof.last_sequence > resolved) };
}
async function compactHistory(config, client, { now, protocol, signal, runGit, budgetBytes }) {
  const destination = assertMainMaintenanceDestination(config, client);
  const branch = destination.branch;
  const ref = 'refs/heads/' + branch;
  const receiptRelative = 'history-maintenance/' + crypto.randomUUID() + '/receipt.json';
  const receiptFile = await checkedPath(config, config.runtimeRoot, receiptRelative), receiptRoot = path.dirname(receiptFile);
  await fs.mkdir(receiptRoot, { recursive: true });
  const writeReceipt = async receipt => atomicJson(await checkedPath(config, config.runtimeRoot, receiptRelative), receipt);
  const receipt = { schema_version: 1, state: 'preparing', started_at: now.toISOString(), epoch: protocol.epoch, process_id: process.pid, repository: destination.repository, branch };
  await writeReceipt(receipt);
  // A normal fast-forward publishes the maintenance fence first. Uploaders
  // already in flight lose their ref update and re-check this state.
  const fenceHead = await client.getHead();
  const current = validateProtocol(JSON.parse(await client.readFile('published/protocol.json', fenceHead.sha)));
  const maintenanceId = crypto.randomUUID();
  receipt.maintenance_id = maintenanceId; await writeReceipt(receipt);
  const fenced = { ...current, maintenance: { active: true, state: 'running', id: maintenanceId, owner: config.sourceId, started_at: now.toISOString(), expires_at: new Date(now.getTime() + 30 * 60000).toISOString() } };
  await client.commitFiles({ base: fenceHead, files: [{ path: 'published/protocol.json', content: text(fenced) }], message: 'Reserve data history maintenance' });
  const { suspendRemoteIntegrationHeartbeat } = await import('./main-sync.mjs');
  suspendRemoteIntegrationHeartbeat(config);
  const { makeGit } = await import('../sync.mjs');
  const git = runGit || await makeGit(config);
  const checkout = await checkedPath(config, receiptRoot, 'repository');
  try {
    throwIfCancelled(config);
    await git(['init', '--bare', checkout]);
    const remote = destination.remote;
    const refs = (await git(['ls-remote', '--heads', '--tags', remote], { cwd: checkout })).stdout.toString('utf8').trim().split('\n').filter(Boolean);
    if (refs.some(line => line.split(/\s+/)[1] !== ref)) throw recordsFault('RECORDS_HISTORY_REFERENCES', 'Other branches or tags retain data history. Ask the Agent to inspect them; automatic maintenance will not delete those references.');
    // Only the latest tree is required. This main-end maintenance does not
    // impose a Git object database or a fetch on collector-only devices.
    await git(['fetch', '--no-tags', '--depth=1', remote, ref], { cwd: checkout });
    const expected = (await git(['rev-parse', 'FETCH_HEAD'], { cwd: checkout })).stdout.toString('utf8').trim();
    const actual = await client.getHead();
    if (actual.sha !== expected) throw recordsFault('RECORDS_REMOTE_CONFLICT', 'The repository changed during history preparation. Nothing was overwritten.');
    const latest = validateProtocol(JSON.parse(await client.readFile('published/protocol.json', actual.sha)));
    if (latest.maintenance?.id !== maintenanceId) throw recordsFault('RECORDS_MAINTENANCE_CONFLICT', 'The history maintenance reservation changed.');
    const completed = { ...latest, epoch: latest.epoch + 1, maintenance: { active: false, state: 'idle', last_compacted_at: now.toISOString() }, history: { latest_only: true, compacted_at: now.toISOString(), budget_bytes: budgetBytes } };
    const updated = await client.commitFiles({ base: actual, files: [{ path: 'published/protocol.json', content: text(completed) }], message: 'Prepare retained data history snapshot' });
    await git(['fetch', '--no-tags', '--depth=1', remote, ref], { cwd: checkout });
    if ((await git(['rev-parse', 'FETCH_HEAD'], { cwd: checkout })).stdout.toString('utf8').trim() !== updated.sha) throw recordsFault('RECORDS_REMOTE_CONFLICT', 'The repository changed before history replacement. Nothing was overwritten.');
    const tree = (await git(['rev-parse', 'FETCH_HEAD^{tree}'], { cwd: checkout })).stdout.toString('utf8').trim();
    const commit = (await git(['commit-tree', tree], { cwd: checkout, input: 'Retain the current diary, human data and raw-record window\n' })).stdout.toString('utf8').trim();
    receipt.state = 'replacing'; receipt.expected_head = updated.sha; receipt.replacement = commit; await writeReceipt(receipt);
    // Unlike REST force:true, this command carries the exact expected old SHA.
    await git(['push', '--force-with-lease=' + ref + ':' + updated.sha, remote, commit + ':' + ref], { cwd: checkout });
    const confirmed = await client.getHead();
    if (confirmed.sha !== commit) throw recordsFault('RECORDS_HISTORY_VERIFY_FAILED', 'Verify the history-maintenance receipt in the Agent before retrying.');
    receipt.state = 'completed'; receipt.finished_at = new Date().toISOString(); await writeReceipt(receipt);
    return { compacted: true, revision: commit, epoch: completed.epoch, receipt: receiptFile };
  } catch (error) {
    receipt.state = 'interrupted'; receipt.code = error.code || 'HISTORY_MAINTENANCE_FAILED'; await writeReceipt(receipt).catch(() => {});
    // Releasing a fence is a normal CAS commit; never force a failed candidate.
    if (!signal?.aborted) {
      const head = await client.getHead().catch(() => null);
      if (head) {
        const stored = await client.readFile('published/protocol.json', head.sha).then(JSON.parse).catch(() => null);
        if (stored?.maintenance?.id === maintenanceId) await client.commitFiles({ base: head, files: [{ path: 'published/protocol.json', content: text({ ...stored, maintenance: { active: false, state: 'idle', last_failure: receipt.code } }) }], message: 'Release interrupted history maintenance' }).catch(() => {});
      }
    }
    throw error;
  }
}

/** Normal deletion belongs to the source uploader. Only capacity pressure
 * grants this main-end maintenance task the explicit cross-source exception. */
export async function maintainRecords(config, options = {}) {
  if (config.viewer || config.readOnly || config.localOnly || config.demoMode) throw recordsFault('RECORDS_READ_ONLY', 'This mode cannot maintain or delete repository data.');
  const now = new Date(options.now || Date.now()), signal = options.signal || signalFor(config);
  const client = options.client || createGitHubClient(config, { allowedPaths: ['published/', 'records/'], signal });
  assertMainMaintenanceDestination(config, client);
  const repository = client.getRepository ? await client.getRepository() : null;
  if (repository && repository.private !== true) throw recordsFault('RECORDS_REPOSITORY_PUBLIC', 'Personal records require a private repository.');
  for (let attempt = 0; attempt < 3; attempt++) {
    throwIfCancelled(config);
    const head = await client.getHead();
    const cached = await readJson(path.join(config.runtimeRoot, 'sync', 'read.json'));
    const files = await downloadSnapshot(config, client, head, { cacheRoot: cached?.root, signal });
    const protocol = validateProtocol(JSON.parse(files.get('published/protocol.json')));
    if (protocol.maintenance?.active) {
      const recovered = await recoverMaintenanceFence(config, client, { head, protocol, now });
      if (recovered.recovered) continue;
      return { state: 'pending', changed: false, reason: 'repository_maintenance' };
    }
    const policy = validateRetentionPolicy({ record_days: 90, budget_bytes: 1073741824, warning_fraction: 0.75, pressure_fraction: 0.9, history_interval_days: 30, emergency_discard_unprocessed: true, ...protocol.retention, ...options.policy });
    const endpoints = endpointBatches(files);
    const liveBytes = [...files.values()].reduce((sum, content) => sum + Buffer.byteLength(content), 0);
    const metadata = repository;
    if (metadata?.private === false) throw recordsFault('RECORDS_REPOSITORY_PUBLIC', 'Personal records require a private repository.');
    const reportedBytes = Number.isFinite(metadata?.size) ? metadata.size * 1024 : 0;
    // Stale server size estimates can request a compaction or stop uploads,
    // but must never cause repeated destruction of fresh unprocessed material.
    const pressure = options.force === true || liveBytes >= policy.budget_bytes * policy.pressure_fraction;
    const targetBytes = policy.budget_bytes * policy.warning_fraction;
    let remainingBytes = liveBytes, deletedBatches = 0, discarded = 0;
    const changes = new Map(), documents = new Map(), candidates = [];
    for (const [id, endpoint] of endpoints) {
      const docs = endpointDocuments(files, id, endpoint.metadata); documents.set(id, docs);
      const livePaths = new Set(endpoint.batches.map(batch => batch.path));
      const deleted = [...(docs.retention.deleted || [])];
      for (const proof of docs.retention.deletions || []) if (!livePaths.has(proof.path)) deleted.push(proof);
      docs.retention.deleted = deleted;
      const dates = [...new Set(endpoint.batches.map(batch => batch.manifest.date))].sort().reverse();
      const kept = new Set(dates.slice(0, policy.record_days));
      docs.retention.kept_record_days = [...kept];
      docs.retention.retained_days = policy.record_days;
      docs.retention.deletions = endpoint.batches.filter(batch => !kept.has(batch.manifest.date) && consumed(batch, docs.consumption)).map(batch => ({ ...proofFor(batch), reason: 'retention' })).slice(0, 512);
      for (const batch of endpoint.batches) candidates.push({ id, batch, consumed: consumed(batch, docs.consumption) });
    }
    if (pressure) {
      candidates.sort((a, b) => Number(b.consumed) - Number(a.consumed) || a.batch.manifest.date.localeCompare(b.batch.manifest.date) || a.id.localeCompare(b.id) || a.batch.manifest.batch_sequence - b.batch.manifest.batch_sequence);
      for (const item of candidates) {
        if (remainingBytes <= targetBytes) break;
        const { id, batch } = item, docs = documents.get(id), reason = item.consumed ? 'capacity_consumed' : 'capacity_unprocessed';
        if (!item.consumed && protocol.retention?.emergency_discard_unprocessed === false) continue;
        changes.set(batch.path, null); remainingBytes -= batch.bytes; deletedBatches++;
        docs.retention.deleted.push({ ...proofFor(batch), reason });
        docs.retention.deletions = docs.retention.deletions.filter(proof => proof.path !== batch.path);
        if (!item.consumed) {
          discarded++;
          docs.retention.discarded_ranges = mergeRanges([...(docs.retention.discarded_ranges || []), { first_sequence: batch.manifest.first_sequence, last_sequence: batch.manifest.last_sequence }]);
          const days = docs.retention.discarded_days ||= {};
          const prior = days[batch.manifest.date] || { batches: 0, messages: 0, bytes: 0 };
          days[batch.manifest.date] = { batches: prior.batches + 1, messages: prior.messages + batch.messages.length, bytes: prior.bytes + batch.bytes, reason, last_discarded_at: now.toISOString() };
        }
      }
    }
    for (const [id, docs] of documents) {
      const endpoint = endpoints.get(id), remaining = endpoint.batches.filter(batch => changes.get(batch.path) !== null);
      docs.consumption = resolveTerminal(id, endpoint.metadata, docs, endpoint.batches, changes);
      const allDeleted = [...(docs.retention.bridges || []), ...docs.retention.deleted];
      const resolved = docs.consumption.resolved_through_sequence;
      docs.retention.bridges = compactDeletionProofs(allDeleted.filter(proof => proof.last_sequence <= resolved), remaining);
      docs.retention.deleted = allDeleted.filter(proof => proof.last_sequence > resolved);
      const relative = `published/retention/${id}.json`;
      const comparable = { ...docs.retention }; delete comparable.updated_at; delete comparable.generation;
      const before = files.has(relative) ? JSON.parse(files.get(relative)) : null;
      const beforeComparable = before ? { ...before } : null;
      if (beforeComparable) { delete beforeComparable.updated_at; delete beforeComparable.generation; }
      if (JSON.stringify(comparable) !== JSON.stringify(beforeComparable)) changes.set(relative, text({ ...docs.retention, generation: (before?.generation || 0) + 1, updated_at: now.toISOString() }));
      const consumptionPath = `published/consumption/${id}.json`;
      if (text(docs.consumption) !== files.get(consumptionPath)) changes.set(consumptionPath, text(docs.consumption));
    }
    const observed = Math.max(reportedBytes, remainingBytes);
    const capacity = { state: observed >= policy.budget_bytes ? 'blocked' : observed >= policy.budget_bytes * policy.pressure_fraction ? 'pressure' : observed >= policy.budget_bytes * policy.warning_fraction ? 'warning' : 'normal', budget_bytes: policy.budget_bytes, current_tree_bytes: remainingBytes, reported_history_bytes: reportedBytes, discarded_unprocessed: [...documents.values()].some(docs => Object.keys(docs.retention.discarded_days || {}).length > 0) };
    if (JSON.stringify(capacity) !== JSON.stringify(protocol.capacity)) changes.set('published/protocol.json', text({ ...protocol, capacity }));
    let published = head;
    if (changes.size) {
      try { published = await client.commitFiles({ base: head, files: [...changes].map(([relative, content]) => ({ path: relative, content })), message: discarded ? 'Record capacity losses and reclaim original text' : 'Maintain raw-record retention proofs and capacity' }); }
      catch (error) { if (retryable(error) && attempt < 2) continue; throw error; }
    }
    const last = Date.parse(protocol.maintenance?.last_compacted_at || protocol.history?.compacted_at || protocol.created_at);
    const due = options.compact === true || reportedBytes >= policy.budget_bytes * policy.pressure_fraction || Number.isFinite(last) && now.getTime() - last >= policy.history_interval_days * 86400000;
    let history = { compacted: false };
    if (due && options.compact !== false) history = await compactHistory(config, client, { now, protocol, signal, runGit: options.runGit, budgetBytes: policy.budget_bytes });
    return { state: capacity.state === 'blocked' ? 'pending' : 'completed', changed: changes.size > 0 || history.compacted, pressure, deleted_batches: deletedBatches, discarded_unprocessed: discarded, capacity, revision: published.sha, ...history };
  }
  throw recordsFault('RECORDS_REMOTE_CONFLICT', 'Retention maintenance kept racing with uploads. Retry from the Agent.');
}
