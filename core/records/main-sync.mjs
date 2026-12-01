import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { atomicJson, readJson, acquireLock, inside } from '../common.mjs';
import { signalFor, throwIfCancelled, isCancelled } from '../cancellation.mjs';
import { createGitHubClient } from './github-client.mjs';
import { withUserDataLock } from '../preferences.mjs';
import { downloadSnapshot, walkData, writeDataFiles, mainPrefixes, dataPrefixes, loadBase, saveBase, recordsFault, validateProtocol, blobHash } from './archive.mjs';
import { mergeThreeWay } from './three-way.mjs';
import { transportDiagnostics } from '../action-diagnostics.mjs';
import { checkScriptVersions, readScriptVersionStatus } from '../script-version.mjs';
import { ensureDeviceIdentity } from './identity.mjs';
import { DIARY_CONTENT_FILES, isDiaryContentFile } from '../data-layout.mjs';
import { mergeBubbleEditsDocuments } from '../bubble-edits.mjs';
import { mergeManualRecordsDocuments } from '../manual-records.mjs';
import { reuseRemoteIntegrationDayBytes } from './integration-day-reuse.mjs';

const activeLeases = new Map();
const leasePath = 'published/leases/integration.json';
const ownMain = relative => mainPrefixes.some(prefix => relative.startsWith(prefix));
const rootKey = config => path.resolve(config.dataRoot);
const syncRoot = config => path.join(config.runtimeRoot, 'sync');
const encoder = value => JSON.stringify(value, null, 2) + '\n';
const retryable = error => ['RECORDS_REMOTE_CONFLICT', 'GITHUB_CONFLICT'].includes(error.code);
const diagnostic = (config, patch) => atomicJson(path.join(syncRoot(config), 'status.json'), { updated_at: new Date().toISOString(), ...patch });
function decode(text) { return text === undefined ? undefined : JSON.parse(text); }
function sameContent(relative, first, second) {
  if (first === second) return true;
  if (!relative.startsWith('published/') || !relative.endsWith('.json') || typeof first !== 'string' || typeof second !== 'string') return false;
  // Git checkout line endings and JSON formatting do not change a publication.
  // Keep every parsed value significant; malformed documents still reach the
  // normal conflict or publication-validation path.
  try { return isDeepStrictEqual(JSON.parse(first), JSON.parse(second)); }
  catch { return false; }
}
async function trimCaches(config, keep) {
  const root = path.resolve(syncRoot(config), 'revisions');
  if (!inside(config.workspaceRoot, root)) throw recordsFault('RECORDS_PATH_INVALID', 'The read cache is outside this workspace.');
  const rootInfo = await fs.lstat(root).catch(() => null);
  if (rootInfo?.isSymbolicLink()) throw recordsFault('SOURCE_SYMLINK', 'The read cache cannot be a link.');
  for (const entry of await fs.readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (keep.has(entry.name)) continue;
    if (!/^[a-f0-9]{40,64}$/.test(entry.name) || !entry.isDirectory() || entry.isSymbolicLink()) throw recordsFault('RECORDS_CACHE_INVALID', 'An unexpected entry prevents safe cache cleanup.');
    const target = path.resolve(root, entry.name);
    if (!inside(root, target) || target === root) throw recordsFault('RECORDS_PATH_INVALID', 'The cache cleanup target is invalid.');
    await fs.rm(target, { recursive: true, force: true }).catch(() => {});
  }
}

async function validateSnapshot(config, root) {
  const [{ validatePublishedTree }, { validateIntegrationTree }, { validateUserDataDocument }] = await Promise.all([import('../source-packet.mjs'), import('../integration.mjs'), import('../user-data-sync.mjs')]);
  await validatePublishedTree(root);
  await validateIntegrationTree(root);
  const files = await walkData(config, root, ['user-behavior/']);
  for (const [relative, text] of files) validateUserDataDocument(relative.slice('user-behavior/'.length), JSON.parse(text));
  for (const name of DIARY_CONTENT_FILES) {
    const files = await walkData(config, root, ['published/' + name]);
    for (const [, text] of files) validateUserDataDocument(name, JSON.parse(text));
  }
}
/** Old and new clients can publish to either location during the layout move.
 * Compare the same logical document against its real baseline, then publish
 * only the canonical path. No diary content is dropped by a path rename. */
function canonicalDiaryFiles(files) {
  const result = new Map(files);
  for (const name of DIARY_CONTENT_FILES) {
    const legacy = 'user-behavior/' + name, canonical = 'published/' + name;
    const old = result.get(legacy), current = result.get(canonical);
    if (old === undefined) continue;
    if (current === undefined) result.set(canonical, old);
    else if (old !== current) {
      const merge = name === 'bubble-edits.json' ? mergeBubbleEditsDocuments : mergeManualRecordsDocuments;
      result.set(canonical, encoder(merge(decode(old), decode(current))));
    }
    result.delete(legacy);
  }
  return result;
}
function mergedFiles(base, local, remote) {
  base = canonicalDiaryFiles(base); local = canonicalDiaryFiles(local); remote = canonicalDiaryFiles(remote);
  const result = new Map(remote);
  for (const relative of new Set([...base.keys(), ...local.keys(), ...remote.keys()])) {
    if (!ownMain(relative) || relative === leasePath || relative === 'published/protocol.json' || relative.startsWith('published/script-versions/')) continue;
    const before = base.get(relative), ours = local.get(relative), theirs = remote.get(relative);
    if (sameContent(relative, ours, theirs) || sameContent(relative, ours, before)) continue;
    if (sameContent(relative, theirs, before) || before === undefined && theirs === undefined) {
      if (ours === undefined) result.delete(relative); else result.set(relative, ours);
      continue;
    }
    if (before === undefined && ours === undefined) continue;
    if (relative.startsWith('user-behavior/') || relative.startsWith('features/') || relative.startsWith('published/') && isDiaryContentFile(relative.slice('published/'.length))) {
      try {
        const merged = mergeThreeWay(decode(before), decode(ours), decode(theirs));
        if (merged === undefined) result.delete(relative); else result.set(relative, encoder(merged));
      } catch (error) { error.relativePath = relative; throw error; }
    } else {
      const error = recordsFault('SYNC_PUBLICATION_CONFLICT', 'Another device changed the same publication. Both versions are preserved; ask the Agent to resolve it.');
      error.relativePath = relative; throw error;
    }
  }
  return reuseRemoteIntegrationDayBytes(result, remote);
}
async function preserveConflict(config, error, base, local, remote) {
  base = canonicalDiaryFiles(base); local = canonicalDiaryFiles(local); remote = canonicalDiaryFiles(remote);
  const relative = error.relativePath;
  const id = crypto.randomUUID();
  await atomicJson(path.join(config.runtimeRoot, 'conflicts', id + '.json'), { schema_version: 1, code: error.code, path: relative, field: error.conflictPath || [], base: base.get(relative) ?? null, local: local.get(relative) ?? null, remote: remote.get(relative) ?? null, created_at: new Date().toISOString() });
  return id;
}
/** Main endpoint synchronization. Collector publication is deliberately a
 * separate transport and never captures shared human or generated data. */
export async function runMainSync(config, options = {}) {
  throwIfCancelled(config);
  const status = { state: 'syncing', pending: true, phase: options.pullOnly ? 'pulling' : 'uploading', operation: options.operation || 'sync', script_version: await readScriptVersionStatus(config, options.scriptVersionOptions) };
  let lock;
  try {
    if (config.demoMode) throw recordsFault('DEMO_FROZEN', 'Demo mode never synchronizes personal data.');
    if (config.localOnly) throw recordsFault('SYNC_LOCAL_ONLY', 'Local-only mode cannot access the repository.');
    if (config.viewer || config.readOnly) options = { ...options, pullOnly: true };
    if (activeLeases.has(rootKey(config)) && !options.pullOnly && options.operation !== 'refresh') return { ...status, state: 'pending', busy: true, code: 'INTEGRATION_BUSY' };
    lock = await acquireLock(config, path.join(syncRoot(config), 'sync.lock'), { kind: 'main-records-sync', sourceId: config.sourceId });
    await diagnostic(config, status);
    const client = options.client || createGitHubClient(config, { allowedPaths: mainPrefixes, signal: signalFor(config) });
    const repository = client.getRepository ? await client.getRepository() : null;
    if (repository && repository.private !== true) throw recordsFault('RECORDS_REPOSITORY_PUBLIC', 'Personal diary synchronization requires a private repository.');
    const baseFile = path.join(syncRoot(config), 'records-base.json');
    const baseline = await loadBase(baseFile);
    let pendingHuman = false, currentFiles;
    for (let attempt = 0; attempt < 3; attempt++) {
      throwIfCancelled(config);
      await options.onProgress?.({ phase: 'pulling', attempt: attempt + 1 });
      const head = await client.getHead();
      const cached = await readJson(path.join(syncRoot(config), 'read.json'));
      const remote = await downloadSnapshot(config, client, head, { cacheRoot: cached?.root, signal: signalFor(config) });
      status.script_version = await checkScriptVersions(config, { ...options.scriptVersionOptions, client, head, files: remote, onProgress: options.onProgress });
      const protocol = validateProtocol(decode(remote.get('published/protocol.json')));
      if (protocol.maintenance?.active) {
        if (!config.viewer && !config.readOnly) {
          const recovered = await (await import('./maintenance-recovery.mjs')).recoverMaintenanceFence(config, client, { head, protocol });
          if (recovered.recovered) continue;
        }
        throw recordsFault('RECORDS_MAINTENANCE_BUSY', 'The data repository is being maintained. Retry after maintenance completes.');
      }
      const local = await walkData(config, config.dataRoot);
      let merged;
      try { merged = mergedFiles(baseline.files, local, remote); }
      catch (error) {
        if (error.relativePath) error.conflictId = await preserveConflict(config, error, baseline.files, local, remote);
        throw error;
      }
      const candidateRoot = path.join(syncRoot(config), 'revisions', head.sha);
      await writeDataFiles(config, candidateRoot, remote);
      await validateSnapshot(config, candidateRoot);
      // Networking never holds the editing lock. Re-read and validate under
      // that lock so an edit made during download cannot be overwritten.
      await options.onProgress?.({ phase: 'applying_remote' });
      await withUserDataLock(config, async () => {
        const latest = await walkData(config, config.dataRoot);
        merged = mergedFiles(baseline.files, latest, remote);
        const mergedRoot = path.join(syncRoot(config), 'validation', crypto.randomUUID());
        try { await writeDataFiles(config, mergedRoot, merged); await validateSnapshot(config, mergedRoot); }
        finally { if (mergedRoot.startsWith(path.join(syncRoot(config), 'validation') + path.sep)) await fs.rm(mergedRoot, { recursive: true, force: true }).catch(() => {}); }
        await writeDataFiles(config, config.dataRoot, merged, { previous: latest });
      }, { waitMs: 30000 });
      await atomicJson(path.join(syncRoot(config), 'read.json'), { revision: head.sha, root: candidateRoot, synced_at: new Date().toISOString() });
      await saveBase(baseFile, head.sha, remote);
      baseline.files = remote;
      await trimCaches(config, new Set([head.sha, cached?.revision].filter(Boolean)));
      if (options.pullOnly) {
        const result = { state: 'synced', pending: false, revision: head.sha, pulled: true, epoch: protocol.epoch, last_success: new Date().toISOString(), script_version: status.script_version };
        await diagnostic(config, result); return result;
      }
      // Reports belong to the current device. Peer reports always come from
      // the remote snapshot and cannot be deleted by another main's baseline.
      if (status.script_version.local_version) {
        try {
          const device = await ensureDeviceIdentity(config, { fingerprint: options.fingerprint });
          const reportPath = `published/script-versions/${device.id}.json`;
          const previous = decode(remote.get(reportPath)), current = status.script_version.local_version;
          merged.set(reportPath, previous?.revision === current.revision && previous?.repository === current.repository && previous?.branch === current.branch ? remote.get(reportPath) : encoder({ schema_version: 1, device_id: device.id, ...current }));
        } catch { /* Version reporting is advisory and never blocks diary sync. */ }
      }
      const changes = [...new Set([...merged.keys(), ...remote.keys()])].filter(relative => ownMain(relative) && merged.get(relative) !== remote.get(relative)).map(relative => ({ path: relative, content: merged.get(relative) ?? null }));
      const lease = activeLeases.get(rootKey(config));
      await lease?.assertCurrent();
      if (!changes.length) {
        const result = { state: 'synced', pending: false, revision: head.sha, last_success: new Date().toISOString(), epoch: protocol.epoch, script_version: status.script_version };
        await diagnostic(config, result); return result;
      }
      let published = head;
      try {
        throwIfCancelled(config); await lease?.assertCurrent();
        const publication = { base: head, files: changes, message: 'Synchronize published diaries and human data' };
        published = lease ? await lease.commitFiles(client, publication, remote) : await client.commitFiles(publication);
      } catch (error) {
        if (retryable(error) && attempt < 2) continue;
        // An acknowledgement may have been lost. Verify the exact proposed
        // files against the actual remote, never infer success from an exit.
        const actualHead = await client.getHead().catch(() => null);
        if (!actualHead) throw error;
        const actual = await downloadSnapshot(config, client, actualHead, { cacheRoot: candidateRoot, signal: signalFor(config) });
        if (!changes.every(change => actual.get(change.path) === (change.content ?? undefined))) throw error;
        published = actualHead;
      }
      const actualHead = await client.getHead();
      const actual = await downloadSnapshot(config, client, actualHead, { cacheRoot: candidateRoot, signal: signalFor(config) });
      if (!changes.every(change => actual.get(change.path) === (change.content ?? undefined))) throw recordsFault('SYNC_REMOTE_VERIFY_FAILED', 'The remote publication does not match this synchronization. Local results are preserved.');
      const acceptedRoot = path.join(syncRoot(config), 'revisions', actualHead.sha);
      await writeDataFiles(config, acceptedRoot, actual);
      await validateSnapshot(config, acceptedRoot);
      // Advancing the baseline without applying concurrent remote additions
      // would misread those locally absent files as deletions on the next run.
      // Reconcile against the exact uploaded candidate while retaining edits
      // made locally during the network operation.
      await withUserDataLock(config, async () => {
        const latest = await walkData(config, config.dataRoot);
        try { currentFiles = mergedFiles(merged, latest, actual); }
        catch (error) {
          if (error.relativePath) error.conflictId = await preserveConflict(config, error, merged, latest, actual);
          throw error;
        }
        const mergedRoot = path.join(syncRoot(config), 'validation', crypto.randomUUID());
        try { await writeDataFiles(config, mergedRoot, currentFiles); await validateSnapshot(config, mergedRoot); }
        finally { if (mergedRoot.startsWith(path.join(syncRoot(config), 'validation') + path.sep)) await fs.rm(mergedRoot, { recursive: true, force: true }).catch(() => {}); }
        await writeDataFiles(config, config.dataRoot, currentFiles, { previous: latest });
        pendingHuman = [...new Set([...currentFiles.keys(), ...actual.keys()])].some(relative => ownMain(relative) && currentFiles.get(relative) !== actual.get(relative));
      }, { waitMs: 30000 });
      await atomicJson(path.join(syncRoot(config), 'read.json'), { revision: actualHead.sha, root: acceptedRoot, synced_at: new Date().toISOString() });
      await saveBase(baseFile, actualHead.sha, actual);
      await trimCaches(config, new Set([actualHead.sha, head.sha]));
      const result = { state: pendingHuman ? 'pending' : 'synced', pending: pendingHuman, pending_user_data: pendingHuman, pending_source: false, revision: actualHead.sha, epoch: protocol.epoch, last_success: new Date().toISOString(), script_version: status.script_version };
      await diagnostic(config, result); return result;
    }
    throw recordsFault('RECORDS_REMOTE_CONFLICT', 'The repository kept changing. Retry synchronization; ask the Agent if the conflict persists.');
  } catch (error) {
    if (isCancelled(error)) throw error;
    const result = { state: error.code === 'LOCKED' ? 'pending' : 'failed', pending: true, busy: error.code === 'LOCKED', code: error.code || 'RECORDS_SYNC_FAILED', agent_required: ['SYNC_USER_CONFLICT', 'SYNC_PUBLICATION_CONFLICT', 'RECORDS_WRITER_CONFLICT'].includes(error.code), error: error.message, ...transportDiagnostics(error), ...(status.script_version ? { script_version: status.script_version } : {}), ...(error.conflictId ? { conflict_id: error.conflictId } : {}) };
    await diagnostic(config, result); return result;
  } finally { await lock?.release(); }
}

/** A fenced, expiring shared reservation prevents two configured frontends
 * from paying for the same successful integration concurrently. */
export async function acquireRemoteIntegrationLease(config, options = {}) {
  const client = options.client || createGitHubClient(config, { allowedPaths: [leasePath], signal: options.signal || signalFor(config) });
  const id = crypto.randomUUID(), ttlMs = options.ttlMs ?? 180000;
  let released = false, lost = null, writing = Promise.resolve();
  const now = options.now || Date.now;
  const lose = message => lost ||= recordsFault('INTEGRATION_LEASE_LOST', message);
  async function update(remove = false, initial = false) {
    if (lost && !remove) throw lost;
    for (let attempt = 0; attempt < 3; attempt++) {
      const head = await client.getHead();
      if (initial) {
        const protocol = JSON.parse(await client.readFile('published/protocol.json', head.sha) || 'null');
        validateProtocol(protocol);
        if (protocol.maintenance?.active) throw recordsFault('RECORDS_MAINTENANCE_BUSY', 'Repository history maintenance is running. Retry when it finishes.');
      }
      const text = await client.readFile(leasePath, head.sha);
      const current = text ? JSON.parse(text) : null;
      if (initial && current?.lease_id && current.expires_at > now()) throw recordsFault('INTEGRATION_REMOTE_BUSY', 'Another device is integrating this diary. Retry after it finishes.');
      if (!initial && current?.lease_id !== id) {
        if (remove) return;
        throw lose('Another integration owns the repository reservation. Preserve the candidate and retry.');
      }
      if (!initial && !remove && current.expires_at <= now()) throw lose('The integration reservation expired. Preserve the candidate and acquire a new reservation.');
      const content = remove ? encoder({ schema_version: 1, lease_id: null, expires_at: 0 }) : encoder({ schema_version: 1, lease_id: id, owner: config.sourceId, expires_at: now() + ttlMs });
      try { await client.commitFiles({ base: head, files: [{ path: leasePath, content }], message: remove ? 'Release integration reservation' : 'Reserve centralized diary integration', ...(!initial && !remove ? { beforeRefUpdate: () => lease.assertCurrent() } : {}) }); return; }
      catch (error) { if (!retryable(error) || attempt === 2) throw error; }
    }
  }
  await update(false, true);
  const lease = {
    id,
    suspendHeartbeat() { clearInterval(timer); },
    async commitFiles(publicationClient, publication, expected) {
      // Preparing immutable blobs can take several reservation periods. Keep
      // it outside the final-write gate so renewal continues in the meantime;
      // the serialized phase below rechecks both ownership and selected paths.
      if (typeof publicationClient.prepareFiles === 'function') {
        await lease.assertCurrent();
        await publicationClient.prepareFiles(publication);
      }
      // Downloads and validation may span several heartbeat commits. Serialize
      // only the final branch write with renewal, refresh its expiry, and
      // retain every unrelated remote change. A changed publication path still
      // goes through the ordinary three-way conflict/retry path.
      const task = writing.then(async () => {
        if (lost) throw lost;
        if (released) throw recordsFault('INTEGRATION_LEASE_LOST', 'The integration reservation has been released.');
        await lease.assertCurrent();
        await update();
        const current = await publicationClient.getHead();
        const entries = await publicationClient.readTree(current.tree, { recursive: true });
        if (!Array.isArray(entries)) throw recordsFault('RECORDS_TREE_INVALID', 'The repository tree is incomplete.');
        const byPath = new Map(entries.map(entry => [entry.path, entry]));
        for (const file of publication.files) {
          const before = expected.get(file.path), entry = byPath.get(file.path);
          if (before === undefined ? entry !== undefined : entry?.type !== 'blob' || entry.mode && entry.mode !== '100644' || entry.sha !== blobHash(before)) {
            throw recordsFault('RECORDS_REMOTE_CONFLICT', 'A publication path changed during synchronization. Re-read and merge the current data.');
          }
        }
        await lease.assertCurrent();
        return publicationClient.commitFiles({ ...publication, base: current, beforeRefUpdate: () => lease.assertCurrent() });
      });
      // A publication conflict must not poison subsequent renewal or release.
      writing = task.catch(() => {});
      return task;
    },
    async assertCurrent() {
      if (lost) throw lost;
      const head = await client.getHead(), text = await client.readFile(leasePath, head.sha);
      const current = text ? JSON.parse(text) : null;
      if (released || current?.lease_id !== id || current.expires_at <= now()) throw lose('The integration reservation expired or changed. Retry the saved candidate.');
    },
    async release() {
      if (released) return;
      released = true; clearInterval(timer); activeLeases.delete(rootKey(config));
      await writing.catch(() => {}); await update(true).catch(() => {});
    },
  };
  const timer = setInterval(() => { if (!released) writing = writing.then(() => update()).catch(error => { lost = error; }); }, Math.max(1000, Math.floor(ttlMs / 3)));
  timer.unref?.();
  activeLeases.set(rootKey(config), lease);
  return lease;
}
export function suspendRemoteIntegrationHeartbeat(config) { activeLeases.get(rootKey(config))?.suspendHeartbeat(); }
