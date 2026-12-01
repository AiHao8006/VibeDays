import fs from 'node:fs/promises';
import path from 'node:path';

export const LEGACY_DATA_DIRECTORY = 'AIdiaryData';
export const DEFAULT_DATA_DIRECTORY = 'VibeDaysData';
const directories = [LEGACY_DATA_DIRECTORY, DEFAULT_DATA_DIRECTORY];
const fail = (code, message) => Object.assign(new Error(message), { code, category: 'configuration' });
const sourceId = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,79}$/.test(value);
const read = async file => {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
};

export function validateDataDirectory(value) {
  if (!directories.includes(value)) throw fail('DATA_DIRECTORY_INVALID', 'Data directory must be AIdiaryData or VibeDaysData.');
  return value;
}

async function ordinaryDirectory(directory) {
  const info = await fs.lstat(directory).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (info && (info.isSymbolicLink() || !info.isDirectory())) throw fail('DATA_ROOT_INVALID', 'The data path must be an ordinary directory.');
  return Boolean(info);
}

/** Read installation bindings only. This helper never creates or migrates state. */
export async function resolveInstallationDataRoot({ workspaceRoot, scriptsRoot }, { dataDirectory = null, allowMissing = false } = {}) {
  if (dataDirectory !== null) validateDataDirectory(dataDirectory);
  const local = path.join(scriptsRoot, '.local'), names = await fs.readdir(path.join(local, 'profiles')).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  const profiles = (await Promise.all([path.join(local, 'config.json'), ...names.filter(name => name.endsWith('.json')).map(name => path.join(local, 'profiles', name))].map(read))).filter(value => value && sourceId(value.sourceId));
  const state = await read(path.join(local, 'onboarding', 'state.json'));
  const bindings = Object.values(state?.bindings || {}).filter(value => value && sourceId(value.source_id));
  const selected = profiles.map(profile => validateDataDirectory(Object.hasOwn(profile, 'dataDirectory') ? profile.dataDirectory : LEGACY_DATA_DIRECTORY));
  if (state && Object.hasOwn(state, 'data_directory')) selected.push(validateDataDirectory(state.data_directory));
  else if (state?.diary_id || state?.remote) selected.push(LEGACY_DATA_DIRECTORY);
  for (const binding of bindings) selected.push(validateDataDirectory(Object.hasOwn(binding, 'data_directory') ? binding.data_directory : state && Object.hasOwn(state, 'data_directory') ? state.data_directory : LEGACY_DATA_DIRECTORY));
  const unique = [...new Set(selected)];
  if (unique.length > 1 || dataDirectory !== null && unique.length && unique[0] !== dataDirectory) throw fail('DATA_ROOT_BINDING_CONFLICT', 'The saved installation is bound to another data directory; changing it requires a separate migration.');
  const bound = unique.length > 0;
  let name = unique[0] || dataDirectory;
  if (!name) {
    const present = [];
    for (const candidate of directories) if (await ordinaryDirectory(path.join(workspaceRoot, candidate))) present.push(candidate);
    if (present.length > 1) throw fail('DATA_ROOT_AMBIGUOUS', 'Both data directories exist. Select one with setup --data-directory before creating an installation.');
    name = present[0] || DEFAULT_DATA_DIRECTORY;
  }
  const dataRoot = path.join(workspaceRoot, name), exists = await ordinaryDirectory(dataRoot);
  // A source profile or completed repository binding is evidence that data
  // already existed. Never replace its missing checkout with an empty one.
  if (!exists && (!allowMissing || profiles.length > 0 || state?.diary_id)) throw fail('DATA_ROOT_MISSING', 'The bound data directory is missing. Restore its existing checkout; no alternate directory was selected or created.');
  return { dataDirectory: name, dataRoot, bound, exists };
}

/** Published history remains configuration-free, including when paths clash. */
export async function resolvePublishedDataRoot(workspaceRoot, dataRoot = null) {
  if (dataRoot != null) return path.resolve(dataRoot);
  const present = [];
  for (const name of directories) {
    const directory = path.join(workspaceRoot, name);
    const info = await fs.stat(directory).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (info?.isDirectory()) present.push(directory);
  }
  if (present.length > 1) throw fail('HISTORY_DATA_AMBIGUOUS', 'Both data directories exist. Use --data-root <directory>.');
  if (!present.length) throw fail('HISTORY_DATA_NOT_FOUND', 'Data directory does not exist. Use --data-root <directory>.');
  return present[0];
}
