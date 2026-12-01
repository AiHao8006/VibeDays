import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot, workspaceRoot, hash } from '../../core/common.mjs';
import { blobHash } from '../../core/records/archive.mjs';

const encode = value => JSON.stringify(value, null, 2) + '\n';
export async function recordsFixture(t, label = 'records') {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, label + '-')); t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return { scriptsRoot, workspaceRoot, storageVersion: 2, dataRoot: path.join(root, 'data'), runtimeRoot: path.join(root, 'runtime'), sourceId: 'main', sourceKind: 'codex', sourceLabel: 'Main', writerId: 'writer-main', timezone: 'Asia/Shanghai', dayBoundaryHour: 4, featureModules: [] };
}
/** Synthetic Git data API: snapshots are immutable and ref writes compare the
 * expected SHA. Fault hooks execute at explicit transport boundaries. */
export function memoryRecordsRepository(initial = {}) {
  let counter = 0, current;
  const snapshots = new Map(), blobs = new Map(), commits = [];
  const set = (files, requestedSha = null) => {
    const sha = requestedSha || hash([++counter, [...files]]).slice(0, 40);
    snapshots.set(sha, new Map(files));
    for (const content of files.values()) blobs.set(blobHash(content), content);
    current = { sha, tree: sha }; return current;
  };
  set(new Map([['published/protocol.json', encode({ schema_version: 2, application: 'vibedays', epoch: 1, maintenance: { active: false } })], ['user-behavior/preferences.json', encode({ schema_version: 1, uiLanguage: 'en', field_versions: {} })], ...Object.entries(initial)]));
  const client = {
    commits, repository: 'example/diary', branch: 'main', repositorySizeKiB: 0,
    async getRepository() { return { private: true, size: client.repositorySizeKiB }; },
    async getHead() { return { ...current }; },
    async readTree(tree) { return [...snapshots.get(tree)].map(([relative, content]) => ({ path: relative, type: 'blob', mode: '100644', sha: blobHash(content), size: Buffer.byteLength(content) })); },
    async readBlob(sha) { return blobs.get(sha); },
    async readFile(relative, sha) { return snapshots.get(sha || current.sha).get(relative) ?? null; },
    async commitFiles({ base, files, message, beforeRefUpdate }) {
      if (base.sha !== current.sha) throw Object.assign(new Error('branch changed'), { code: 'RECORDS_REMOTE_CONFLICT' });
      await client.beforeCommit?.({ base, files });
      await beforeRefUpdate?.();
      if (base.sha !== current.sha) throw Object.assign(new Error('branch changed'), { code: 'RECORDS_REMOTE_CONFLICT' });
      const next = new Map(snapshots.get(current.sha));
      for (const file of files) if (file.content === null) next.delete(file.path); else next.set(file.path, file.content);
      commits.push({ files: structuredClone(files), message }); const result = set(next);
      if (client.loseAcknowledgement) { client.loseAcknowledgement = false; throw Object.assign(new Error('acknowledgement lost'), { code: 'NETWORK_FAILED' }); }
      return result;
    },
    put(relative, content) { const next = new Map(snapshots.get(current.sha)); if (content === undefined) next.delete(relative); else next.set(relative, content); return set(next); },
    get(relative) { return snapshots.get(current.sha).get(relative); },
    snapshot() { return new Map(snapshots.get(current.sha)); },
    replaceHistory(sha) { return set(new Map(snapshots.get(current.sha)), sha); },
  };
  return client;
}
