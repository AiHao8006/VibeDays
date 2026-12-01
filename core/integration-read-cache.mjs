import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, hash, inside } from './common.mjs';

const HASH = /^[a-f0-9]{64}$/;
const KEYS = ['schema_version', 'archive_root', 'validator_hash', 'tree_fingerprint', 'metadata_digest'];

// A receipt contains no diary payload. Original archive metadata and the active
// version are always read from their published files before a snapshot is used.
async function receiptFile(config, archiveRoot) {
  if (typeof config.runtimeRoot !== 'string' || typeof config.workspaceRoot !== 'string' || typeof config.dataRoot !== 'string') return null;
  const file = path.resolve(config.runtimeRoot, 'integration', 'read-verification', hash(path.resolve(archiveRoot)) + '.json');
  if (!inside(config.workspaceRoot, file) || !inside(config.runtimeRoot, file) || inside(config.dataRoot, file)) return null;
  let current = path.resolve(config.workspaceRoot);
  for (const part of ['', ...path.relative(current, file).split(path.sep).filter(Boolean)]) {
    if (part) current = path.join(current, part);
    const info = await fs.lstat(current).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (!info) break;
    if (info.isSymbolicLink() || !inside(config.workspaceRoot, await fs.realpath(current))) return null;
  }
  return file;
}
const bodyFor = (archiveRoot, validatorHash, treeFingerprint, metadataDigest) => ({
  schema_version: 1, archive_root: path.resolve(archiveRoot), validator_hash: validatorHash,
  tree_fingerprint: treeFingerprint, metadata_digest: metadataDigest,
});

/** Broken, old, or unavailable local receipts are cache misses, never evidence. */
export async function readIntegrationVerification(config, archiveRoot, validatorHash, treeFingerprint) {
  try {
    const file = await receiptFile(config, archiveRoot);
    if (!file) return null;
    const info = await fs.stat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (!info?.isFile() || info.size > 4096) return null;
    const value = JSON.parse(await fs.readFile(file, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== KEYS.length + 1 || [...KEYS, 'checksum'].some(key => !Object.hasOwn(value, key))) return null;
    if (value.schema_version !== 1 || value.archive_root !== path.resolve(archiveRoot) || value.validator_hash !== validatorHash || value.tree_fingerprint !== treeFingerprint || !HASH.test(value.metadata_digest || '') || !HASH.test(value.checksum || '')) return null;
    const body = bodyFor(archiveRoot, validatorHash, treeFingerprint, value.metadata_digest);
    return hash(body) === value.checksum ? value.metadata_digest : null;
  } catch { return null; }
}

/** Reading remains available when the optional project-local cache cannot write. */
export async function writeIntegrationVerification(config, archiveRoot, validatorHash, treeFingerprint, metadataDigest) {
  if (config.readOnly) return false;
  try {
    let file = await receiptFile(config, archiveRoot);
    if (!file || ![validatorHash, treeFingerprint, metadataDigest].every(value => HASH.test(value || ''))) return false;
    await fs.mkdir(path.dirname(file), { recursive: true });
    file = await receiptFile(config, archiveRoot);
    if (!file) return false;
    const body = bodyFor(archiveRoot, validatorHash, treeFingerprint, metadataDigest);
    await atomicJson(file, { ...body, checksum: hash(body) });
    return true;
  } catch { return false; }
}
