import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, readJson } from './common.mjs';
import { assertUserDataPath, withUserDataLock } from './preferences.mjs';
import { getFeatures } from './extensions.mjs';

export const FEATURE_DATA_MANIFEST = 'features/manifest.json';
const id = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,79}$/.test(value);
const reserved = new Set(['features', 'preferences', 'sources', 'integrated', 'README.md', 'AGENTS.md']);
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const fail = code => Object.assign(new Error(code), { code });
export const safeFeaturePath = value => typeof value === 'string' && value.length <= 4096 && !/[\\:\u0000-\u001f\u007f<>"|?*]/.test(value) && !value.startsWith('/') && value.split('/').every(part => part && part !== '.' && part !== '..' && !part.startsWith('.') && !/[. ]$/.test(part) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));

export function validateFeatureDataManifest(document) {
  if (!plain(document) || document.schema_version !== 1 || Object.keys(document).sort().join(',') !== 'legacy_roots,schema_version' || !plain(document.legacy_roots) || Object.keys(document.legacy_roots).length > 200) throw fail('FEATURE_DATA_MANIFEST_INVALID');
  for (const [root, owner] of Object.entries(document.legacy_roots)) if (!/^[a-z][a-z0-9-]{0,79}\/$/.test(root) || reserved.has(root.slice(0, -1)) || !id(owner)) throw fail('FEATURE_DATA_MANIFEST_INVALID');
  return document;
}
export function mergeFeatureDataManifests(first, second) {
  const result = { schema_version: 1, legacy_roots: {} };
  for (const document of [first, second]) if (document) {
    validateFeatureDataManifest(document);
    for (const [root, owner] of Object.entries(document.legacy_roots)) {
      if (result.legacy_roots[root] && result.legacy_roots[root] !== owner) throw fail('FEATURE_DATA_OWNER_CONFLICT');
      result.legacy_roots[root] = owner;
    }
  }
  result.legacy_roots = Object.fromEntries(Object.entries(result.legacy_roots).sort(([a], [b]) => a.localeCompare(b)));
  return result;
}
export function featureDataOwner(relative, manifest = null) {
  if (!safeFeaturePath(relative)) return null;
  const match = /^features\/([a-z][a-z0-9-]{0,79})\/.+/.exec(relative);
  if (match) return match[1];
  return Object.entries(manifest?.legacy_roots || {}).find(([root]) => relative.startsWith(root))?.[1] || null;
}
export async function readFeatureDataManifest(config, root = config.writerDataRoot || config.dataRoot) {
  const file = await assertUserDataPath(config, path.join(root, FEATURE_DATA_MANIFEST));
  const document = await readJson(file);
  return document ? validateFeatureDataManifest(document) : null;
}
export async function migrateFeatureData(config) {
  return withUserDataLock(config, async () => {
    const current = await readFeatureDataManifest(config), registered = { schema_version: 1, legacy_roots: {} };
    for (const feature of getFeatures(config)) for (const root of feature.legacyDataRoots || []) {
      if (registered.legacy_roots[root] && registered.legacy_roots[root] !== feature.id) throw fail('FEATURE_DATA_OWNER_CONFLICT');
      registered.legacy_roots[root] = feature.id;
    }
    const merged = mergeFeatureDataManifests(current, registered);
    const changed = JSON.stringify(current) !== JSON.stringify(merged);
    if (changed) await atomicJson(await assertUserDataPath(config, path.join(config.writerDataRoot || config.dataRoot, FEATURE_DATA_MANIFEST)), merged);
    return { migrated: true, changed, manifest: merged };
  });
}

/** Unknown modules are preserved as bytes, never interpreted as executable code. */
export async function validateOpaqueFeatureTree(config, root, manifest, known) {
  const roots = new Set(Object.keys(manifest?.legacy_roots || {}));
  const base = await assertUserDataPath(config, path.join(root, 'features'));
  for (const name of await fs.readdir(base).catch(error => { if (error.code === 'ENOENT') return []; throw error; })) {
    if (name === 'manifest.json') continue;
    if (!id(name)) throw fail('SYNC_USER_DATA_SCOPE');
    const target = await assertUserDataPath(config, path.join(base, name));
    if (!(await fs.lstat(target)).isDirectory()) throw fail('SYNC_USER_DATA_INVALID');
    roots.add('features/' + name + '/');
  }
  let count = 0;
  async function visit(relative, depth = 0) {
    if (depth > 64 || ++count > 200000) throw fail('SYNC_USER_DATA_INVALID');
    const target = await assertUserDataPath(config, path.join(root, ...relative.split('/').filter(Boolean)));
    const stat = await fs.lstat(target).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (!stat) return;
    if (stat.isSymbolicLink()) throw fail('SOURCE_SYMLINK');
    if (stat.isDirectory()) {
      for (const name of await fs.readdir(target)) {
        const next = relative.replace(/\/$/, '') + '/' + name;
        if (!safeFeaturePath(next)) throw fail('SYNC_USER_DATA_SCOPE');
        await visit(next, depth + 1);
      }
    } else if (depth === 0 || !stat.isFile() || stat.size > 16 * 1024 * 1024 || !featureDataOwner(relative, manifest)) throw fail('SYNC_USER_DATA_INVALID');
    else if (known(relative)) return;
  }
  for (const relative of roots) await visit(relative);
}
