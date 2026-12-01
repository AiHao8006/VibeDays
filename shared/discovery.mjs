import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const fail = (code, message) => Object.assign(new Error(message), { code });

/** Discover trusted, installed modules only; never traverse runtime or fixtures. */
export async function discoverModules(root, kind = 'module') {
  const directories = await fs.readdir(root, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const result = [], identities = new Set(), aliases = new Set();
  for (const directory of directories.sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    if (directory.isSymbolicLink()) throw fail('MODULE_LINK', `${kind} modules cannot be directory links.`);
    if (!directory.isDirectory() || !/^[a-z][a-z0-9-]*$/.test(directory.name)) continue;
    const entry = path.join(root, directory.name, 'index.mjs');
    const stat = await fs.lstat(entry).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (!stat) continue;
    if (!stat.isFile() || stat.isSymbolicLink()) throw fail('MODULE_LINK', `Invalid ${kind} entrypoint.`);
    const descriptor = (await import(pathToFileURL(entry).href)).default;
    if (!descriptor || descriptor.contractVersion !== 1) throw fail('MODULE_CONTRACT_VERSION', `Unsupported ${kind} contract: ${directory.name}`);
    if (!/^[a-z][a-z0-9-]*$/.test(descriptor.id || '')) throw fail('MODULE_ID_INVALID', `Invalid ${kind} identity.`);
    if (identities.has(descriptor.id) || aliases.has(descriptor.id)) throw fail('MODULE_ID_CONFLICT', `Duplicate ${kind} identity: ${descriptor.id}`);
    identities.add(descriptor.id);
    if (descriptor.aliases != null && !Array.isArray(descriptor.aliases)) throw fail('MODULE_ALIAS_INVALID', `Invalid ${kind} aliases.`);
    for (const alias of descriptor.aliases || []) {
      if (typeof alias !== 'string' || !alias || aliases.has(alias) || identities.has(alias)) throw fail('MODULE_ID_CONFLICT', `Duplicate ${kind} alias: ${alias}`);
      aliases.add(alias);
    }
    result.push(descriptor);
  }
  return Object.freeze(result);
}
