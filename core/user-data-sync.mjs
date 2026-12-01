import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, hash, validSourceId } from './common.mjs';
import { assertUserDataPath, mergePreferencesDocuments, validatePreferencesDocument, withUserDataLock } from './preferences.mjs';
import { getFeatures } from './extensions.mjs';
import { FEATURE_DATA_MANIFEST, featureDataOwner, safeFeaturePath, readFeatureDataManifest, validateFeatureDataManifest, mergeFeatureDataManifests, validateOpaqueFeatureTree } from './feature-data.mjs';
import { BUBBLE_EDITS_FILE, validateBubbleEditsDocument, mergeBubbleEditsDocuments } from './bubble-edits.mjs';
import { MANUAL_RECORDS_FILE, validateManualRecordsDocument, mergeManualRecordsDocuments } from './manual-records.mjs';
import { PROJECT_COLORS_FILE, validateProjectColorsDocument, mergeProjectColorsDocuments } from './project-colors.mjs';
import { PROJECT_ICONS_FILE, validateProjectIconsDocument, mergeProjectIconsDocuments } from './project-icons.mjs';
import { PROJECT_MERGES_FILE, validateProjectMergesDocument, mergeProjectMergesDocuments } from './project-merges.mjs';
import { PROJECT_SEPARATIONS_FILE, validateProjectSeparationsDocument, mergeProjectSeparationsDocuments } from './project-separations.mjs';

const extensionData = await Promise.all(getFeatures().filter(feature => feature.userDataSync).map(async feature => ({ ...feature.userDataSync, ...await feature.userDataSync.load(), owner: feature.id })));
function extensionFor(relative) {
  const matches = extensionData.filter(extension => extension.match(relative));
  const reserved = relative === FEATURE_DATA_MANIFEST || relative === BUBBLE_EDITS_FILE || relative === MANUAL_RECORDS_FILE || relative === PROJECT_COLORS_FILE || relative === PROJECT_ICONS_FILE || relative === PROJECT_MERGES_FILE || relative === PROJECT_SEPARATIONS_FILE || relative === 'preferences.json' || relative.startsWith('preferences/') || relative.startsWith('sources/') || relative.startsWith('integrated/') || relative.split('/').some(part => part.startsWith('.')) || ['README.md', 'AGENTS.md'].includes(relative);
  if (matches.length && reserved) throw fail('SYNC_USER_DATA_CONFLICT');
  if (matches.length > 1) throw fail('SYNC_USER_DATA_CONFLICT');
  if (matches.length && (!safeFeaturePath(relative) || featureDataOwner(relative) && featureDataOwner(relative) !== matches[0].owner)) throw fail('SYNC_USER_DATA_CONFLICT');
  return matches[0];
}

const fail = code => Object.assign(new Error("Shared user data synchronization failed: " + code), { code });
const sourcePath = value => /^preferences\/sources\/([a-z0-9][a-z0-9-]{0,79})\.json$/.exec(value);
export const isSharedUserDataPath = (value, manifest = null) => value === FEATURE_DATA_MANIFEST || value === BUBBLE_EDITS_FILE || value === MANUAL_RECORDS_FILE || value === PROJECT_COLORS_FILE || value === PROJECT_ICONS_FILE || value === PROJECT_MERGES_FILE || value === PROJECT_SEPARATIONS_FILE || value === 'preferences.json' || Boolean(sourcePath(value)) || Boolean(extensionFor(value)) || Boolean(featureDataOwner(value, manifest));
export const isKnownUserDataPath = value => value === FEATURE_DATA_MANIFEST || value === BUBBLE_EDITS_FILE || value === MANUAL_RECORDS_FILE || value === PROJECT_COLORS_FILE || value === PROJECT_ICONS_FILE || value === PROJECT_MERGES_FILE || value === PROJECT_SEPARATIONS_FILE || value === 'preferences.json' || Boolean(sourcePath(value)) || Boolean(extensionFor(value));
export const isUserDataPath = (config, value) => {
  const extension = extensionFor(value);
  return value === FEATURE_DATA_MANIFEST || value === BUBBLE_EDITS_FILE || value === MANUAL_RECORDS_FILE || value === PROJECT_COLORS_FILE || value === PROJECT_ICONS_FILE || value === PROJECT_MERGES_FILE || value === PROJECT_SEPARATIONS_FILE || value === 'preferences.json' || value === 'preferences/sources/' + config.sourceId + '.json' || Boolean(extension && (!extension.ownsSource || extension.ownsSource(value, config.sourceId)));
};
const localRoot = config => config.writerDataRoot || config.dataRoot;
const encode = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const equal = (first, second) => JSON.stringify(first) === JSON.stringify(second);

function validate(file, document) {
  const source = sourcePath(file), extension = extensionFor(file);
  if (file === FEATURE_DATA_MANIFEST) return validateFeatureDataManifest(document);
  if (file === BUBBLE_EDITS_FILE) return validateBubbleEditsDocument(document);
  if (file === MANUAL_RECORDS_FILE) return validateManualRecordsDocument(document);
  if (file === PROJECT_COLORS_FILE) return validateProjectColorsDocument(document);
  if (file === PROJECT_ICONS_FILE) return validateProjectIconsDocument(document);
  if (file === PROJECT_MERGES_FILE) return validateProjectMergesDocument(document);
  if (file === PROJECT_SEPARATIONS_FILE) return validateProjectSeparationsDocument(document);
  if (file === 'preferences.json') {
    if (document?.source_id !== undefined) throw fail('SYNC_USER_DATA_INVALID');
    return validatePreferencesDocument(document);
  }
  if (source) return validatePreferencesDocument(document, { sourceId: source[1] });
  if (extension) return extension.validate(file, document);
  throw fail('SYNC_USER_DATA_SCOPE');
}
export { validate as validateUserDataDocument };
function merge(file, first, second) {
  if (file === FEATURE_DATA_MANIFEST) return mergeFeatureDataManifests(first, second);
  if (file === BUBBLE_EDITS_FILE) return mergeBubbleEditsDocuments(first, second);
  if (file === MANUAL_RECORDS_FILE) return mergeManualRecordsDocuments(first, second);
  if (file === PROJECT_COLORS_FILE) return mergeProjectColorsDocuments(first, second);
  if (file === PROJECT_ICONS_FILE) return mergeProjectIconsDocuments(first, second);
  if (file === PROJECT_MERGES_FILE) return mergeProjectMergesDocuments(first, second);
  if (file === PROJECT_SEPARATIONS_FILE) return mergeProjectSeparationsDocuments(first, second);
  const source = sourcePath(file);
  const extension = extensionFor(file);
  return extension ? extension.merge(file, first, second) : mergePreferencesDocuments(first, second, { sourceId: source?.[1] || null });
}

async function readFile(config, root, relative) {
  const file = await assertUserDataPath(config, path.join(root, ...relative.split('/')));
  const stat = await fs.stat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!stat) return null;
  if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw fail('SYNC_USER_DATA_INVALID');
  let document;
  try { document = JSON.parse(await fs.readFile(file, 'utf8')); }
  catch { throw fail('SYNC_USER_DATA_INVALID'); }
  return validate(relative, document);
}
async function names(config, root, relative) {
  const directory = await assertUserDataPath(config, path.join(root, ...relative.split('/')));
  return fs.readdir(directory).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
}
async function documents(config, root, ownSourceOnly = false) {
  const manifest = await readFeatureDataManifest(config, root);
  await validateOpaqueFeatureTree(config, root, manifest, isKnownUserDataPath);
  const files = ['preferences.json', BUBBLE_EDITS_FILE, MANUAL_RECORDS_FILE, PROJECT_COLORS_FILE, PROJECT_ICONS_FILE, PROJECT_MERGES_FILE, PROJECT_SEPARATIONS_FILE, FEATURE_DATA_MANIFEST];
  for (const name of await names(config, root, 'preferences/sources')) {
    const id = name.replace(/\.json$/, '');
    if (!name.endsWith('.json') || !validSourceId(id)) throw fail('SYNC_USER_DATA_INVALID');
    if (!ownSourceOnly || id === config.sourceId) files.push('preferences/sources/' + name);
  }
  for (const extension of extensionData) {
    for (const relative of await extension.list(config, root, { ownSourceOnly })) {
      if (!safeFeaturePath(relative) || extensionFor(relative) !== extension || featureDataOwner(relative, manifest) && featureDataOwner(relative, manifest) !== extension.owner) throw fail('SYNC_USER_DATA_SCOPE');
      await assertUserDataPath(config, path.join(root, ...relative.split('/')));
      if (ownSourceOnly && extension.ownsSource && !extension.ownsSource(relative, config.sourceId)) continue;
      files.push(relative);
    }
  }
  const result = new Map();
  for (const file of files.sort()) {
    const document = await readFile(config, root, file);
    if (document) result.set(file, document);
  }
  return result;
}
const capture = docs => {
  const files = [...docs].sort(([first], [second]) => first.localeCompare(second)).map(([file, document]) => ({ path: file, bytes: encode(document) }));
  return { files, digest: hash(files.map(file => [file.path, file.bytes.toString('utf8')])) };
};
function decode(config, value) {
  if (!value || !Array.isArray(value.files)) throw fail('SYNC_USER_DATA_INVALID');
  const result = new Map();
  for (const file of value.files) {
    if (!file || !safeFeaturePath(file.path) || !isUserDataPath(config, file.path) || result.has(file.path) || !Buffer.isBuffer(file.bytes) || file.bytes.length > 16 * 1024 * 1024) throw fail('SYNC_USER_DATA_SCOPE');
    let document;
    try { document = JSON.parse(file.bytes.toString('utf8')); } catch { throw fail('SYNC_USER_DATA_INVALID'); }
    result.set(file.path, validate(file.path, document));
  }
  return result;
}
async function withSyncUserDataLock(config, callback) {
  for (let attempt = 0; ; attempt++) {
    try { return await withUserDataLock(config, callback); }
    catch (error) {
      if (error.code !== 'USER_DATA_BUSY' || attempt >= 24) throw error;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
}

/** Entire remote shared state is validated, even other sources' preferences. */
export async function validateUserDataTree(config, root) { await documents(config, root); }

export async function captureUserData(config) {
  return withSyncUserDataLock(config, async () => capture(await documents(config, localRoot(config), true)));
}

/** The source publication capture remains immutable. Shared entries instead
 * merge by field/item change stamps against each freshly fetched revision. */
export async function mergeUserDataCapture(config, local, treeRoot) {
  const first = decode(config, local), second = await documents(config, treeRoot, true), merged = new Map();
  for (const file of new Set([...first.keys(), ...second.keys()])) merged.set(file, validate(file, merge(file, first.get(file), second.get(file))));
  return { ...capture(merged), pending: [...merged].some(([file, doc]) => !equal(doc, second.get(file))) };
}

/** Merge into the current local documents under the Web/settings lock, so a
 * keystroke made while Git was networking survives the downloaded snapshot. */
export async function applyRemoteUserData(config, treeRoot) {
  const remote = await documents(config, treeRoot);
  return withSyncUserDataLock(config, async () => {
    const current = await documents(config, localRoot(config));
    for (const [file, incoming] of remote) {
      const existing = current.get(file), merged = validate(file, merge(file, existing, incoming));
      if (!equal(existing, merged)) await atomicJson(await assertUserDataPath(config, path.join(localRoot(config), ...file.split('/'))), merged);
    }
  });
}

export async function userDataCaptureIsCurrent(config, published) {
  return (await userDataCaptureChanges(config, published)).current;
}

/** Keep diagnosis useful without putting filenames or document content in logs. */
export async function userDataCaptureChanges(config, published) {
  const current = await captureUserData(config);
  const first = new Map(current.files.map(file => [file.path, file.bytes]));
  const second = new Map(published.files.map(file => [file.path, file.bytes]));
  const changed = [...new Set([...first.keys(), ...second.keys()])].filter(file => !first.get(file)?.equals(second.get(file) || Buffer.alloc(0)) || !second.has(file));
  return { current: current.digest === published.digest, changed_files: changed.length, path_hashes: changed.sort().map(file => hash(file)).slice(0, 32) };
}
