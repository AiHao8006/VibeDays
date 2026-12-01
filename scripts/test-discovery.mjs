import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot } from '../shared/paths.mjs';
import { literalReferences } from './check-boundaries.mjs';

async function filesAt(root) {
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  return (await Promise.all(entries.filter(entry => !entry.isSymbolicLink()).map(async entry => {
    const target = path.join(root, entry.name);
    return entry.isDirectory() ? filesAt(target) : entry.isFile() && entry.name.endsWith('.test.mjs') ? [target] : [];
  }))).flat();
}

/** Discover checks without importing descriptors, starting services or building native code. */
export async function discoverTests(root = scriptsRoot) {
  const roots = [path.join(root, 'tests'), path.join(root, 'processing', 'tests')];
  for (const group of ['agents', 'features', 'visual-schemes', 'processing/backends']) {
    const parent = path.join(root, group);
    const entries = await fs.readdir(parent, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
    for (const entry of entries) if (entry.isDirectory() && !entry.isSymbolicLink()) roots.push(path.join(parent, entry.name, 'tests'));
  }
  return (await Promise.all(roots.map(filesAt))).flat().sort();
}

/** Follow test helpers, not backend implementation graphs, to find frontend checks. */
export async function discoverFrontendTests(root = scriptsRoot) {
  const files = await discoverTests(root), cache = new Map();
  const relative = file => path.relative(root, file).replaceAll('\\', '/');
  const frontend = file => /^(?:web\/.*\.js|(?:features|agents|visual-schemes)\/[^/]+\/web\/.*\.js|shared\/i18n\.js)$/.test(relative(file));
  async function referencesFrontend(file, seen = new Set()) {
    if (seen.has(file)) return false;
    if (cache.has(file)) return cache.get(file);
    seen.add(file);
    const source = await fs.readFile(file, 'utf8');
    for (const reference of literalReferences(source).references) {
      if (!reference.specifier.startsWith('.')) continue;
      const target = path.resolve(path.dirname(file), reference.specifier);
      if (frontend(target)) { cache.set(file, true); return true; }
      if (relative(target).split('/').includes('tests') && /\.(?:mjs|js)$/.test(target) && await referencesFrontend(target, new Set(seen))) {
        cache.set(file, true); return true;
      }
    }
    cache.set(file, false);
    return false;
  }
  const selected = await Promise.all(files.map(async file => await referencesFrontend(file) ? file : null));
  return selected.filter(Boolean);
}
