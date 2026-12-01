import fs from 'node:fs/promises';
import path from 'node:path';

export const DEFAULT_VISUAL_SCHEME = 'classic';
export const VISUAL_SCHEME_DIRECTORY = 'visual-schemes';
export const VISUAL_SCHEME_ASSETS = Object.freeze({
  stylesheet: { file: 'style.css', type: 'text/css; charset=utf-8' },
  preview: { file: 'preview.webp', type: 'image/webp' },
});

export const validVisualSchemeId = value => typeof value === 'string' && value.length <= 64 && value === value.trim() && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value);
export const visualSchemeError = (code, message) => Object.assign(new Error(message), { code, category: 'configuration' });

const ordinaryStat = file => fs.lstat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
const regularAsset = stat => stat?.isFile() && stat.size > 0 && stat.size <= 16 * 1024 * 1024;
const validName = value => typeof value === 'string' && value.length >= 1 && value.length <= 60 && value === value.trim() && !/[\p{Cc}\p{Cf}]/u.test(value);
const assets = Object.entries(VISUAL_SCHEME_ASSETS);
const assetUrl = (id, file) => `/${VISUAL_SCHEME_DIRECTORY}/${id}/${file}`;

async function readScheme(root, id) {
  const directory = path.join(root, id), manifestFile = path.join(directory, 'manifest.json');
  if (!(await ordinaryStat(directory))?.isDirectory()) return null;
  const manifestStat = await ordinaryStat(manifestFile);
  if (!manifestStat?.isFile() || manifestStat.size > 4096) return null;
  const manifest = await fs.readFile(manifestFile, 'utf8').then(JSON.parse).catch(error => { if (error instanceof SyntaxError || error.code === 'ENOENT') return null; throw error; });
  if (!manifest || Object.keys(manifest).join(',') !== 'name' || !manifest.name || Object.keys(manifest.name).sort().join(',') !== 'en,zh' || !validName(manifest.name.en) || !validName(manifest.name.zh)) return null;
  const files = await Promise.all(assets.map(([, asset]) => ordinaryStat(path.join(directory, asset.file))));
  if (!files.every(regularAsset)) return null;
  return { id, name: manifest.name, ...Object.fromEntries(assets.map(([key, asset]) => [key, assetUrl(id, asset.file)])) };
}

/** Installed scheme metadata is data-only. Malformed optional modules are omitted from the live catalogue. */
export async function discoverVisualSchemes(scriptsRoot, { strict = false } = {}) {
  const root = path.join(scriptsRoot, VISUAL_SCHEME_DIRECTORY);
  const stat = await ordinaryStat(root);
  const invalid = id => visualSchemeError('VISUAL_SCHEME_MODULE_INVALID', `Invalid visual scheme module: ${id}`);
  if (!stat?.isDirectory()) {
    if (strict) throw invalid(VISUAL_SCHEME_DIRECTORY);
    return [];
  }
  const entries = await fs.readdir(root, { withFileTypes: true }), schemes = [];
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const scheme = entry.isDirectory() && validVisualSchemeId(entry.name) ? await readScheme(root, entry.name).catch(error => { if (strict) throw error; return null; }) : null;
    if (scheme) schemes.push(scheme);
    else if (strict) throw invalid(entry.name);
  }
  if (strict && !schemes.some(scheme => scheme.id === DEFAULT_VISUAL_SCHEME)) throw invalid(DEFAULT_VISUAL_SCHEME);
  return schemes.sort((a, b) => Number(b.id === DEFAULT_VISUAL_SCHEME) - Number(a.id === DEFAULT_VISUAL_SCHEME) || a.id.localeCompare(b.id, 'en'));
}

export function requireInstalledVisualScheme(schemes, id) {
  if (!validVisualSchemeId(id) || !schemes.some(scheme => scheme.id === id)) throw visualSchemeError('VISUAL_SCHEME_INVALID', 'Choose an installed visual scheme ID.');
}

export function visualSchemeAssets(scriptsRoot, schemes) {
  const root = path.join(scriptsRoot, VISUAL_SCHEME_DIRECTORY);
  const entry = (id, asset) => [assetUrl(id, asset.file), { root, directory: path.join(root, id), ...asset }];
  // The initial page depends on this stylesheet even if its thumbnail is missing.
  return new Map([entry(DEFAULT_VISUAL_SCHEME, VISUAL_SCHEME_ASSETS.stylesheet), ...schemes.flatMap(scheme => assets.map(([, asset]) => entry(scheme.id, asset)))]);
}

export async function readVisualSchemeAsset({ root, directory, file }) {
  const target = path.join(directory, file);
  if (!(await ordinaryStat(root))?.isDirectory() || !(await ordinaryStat(directory))?.isDirectory() || !regularAsset(await ordinaryStat(target))) throw visualSchemeError('ENOENT', 'Visual scheme asset unavailable.');
  return fs.readFile(target);
}
