import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readPreferences, withUserDataLock, writePreferencePatch } from '../../../core/preferences.mjs';

export const DEFAULT_CHARACTER = 'gpt';
export const validCharacterId = value => typeof value === 'string' && value.length <= 64 && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value);
const fail = code => Object.assign(new Error(code), { code, category: 'configuration' });
const stat = file => fs.lstat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
const regular = info => info?.isFile() && info.size > 0 && info.size <= 16 * 1024 * 1024;
const validName = value => typeof value === 'string' && value.length > 0 && value.length <= 60 && value === value.trim() && !/[\p{Cc}\p{Cf}]/u.test(value);
const charactersRoot = scriptsRoot => path.join(scriptsRoot, 'features', 'companion', 'characters');
const spritePath = id => '/extensions/companion/characters/' + id + '/character.png';

function readFraming(value, cellSize) {
  if (!value || Array.isArray(value) || Object.keys(value).join(',') !== 'frames' || !Array.isArray(value.frames) || value.frames.length !== 4) return null;
  const valid = value.frames.every(frame => {
    if (!frame || Array.isArray(frame) || Object.keys(frame).sort().join(',') !== 'bounds,centerX' || !Array.isArray(frame.bounds) || frame.bounds.length !== 4 || !frame.bounds.every(Number.isInteger) || !Number.isFinite(frame.centerX)) return false;
    const [left, top, right, bottom] = frame.bounds;
    return left >= 0 && left < right && right <= cellSize && top >= 0 && top < bottom && bottom <= cellSize && frame.centerX >= left && frame.centerX <= right;
  });
  return valid ? { cellSize, frames: value.frames.map(({ bounds, centerX }) => ({ bounds: [...bounds], centerX })) } : null;
}

async function readCharacter(root, id) {
  const directory = path.join(root, id), manifestFile = path.join(directory, 'manifest.json');
  if (!(await stat(directory))?.isDirectory()) return null;
  const manifestInfo = await stat(manifestFile);
  if (!manifestInfo?.isFile() || manifestInfo.size > 4096) return null;
  const manifest = await fs.readFile(manifestFile, 'utf8').then(JSON.parse).catch(error => { if (error instanceof SyntaxError || error.code === 'ENOENT') return null; throw error; });
  if (!manifest || Array.isArray(manifest) || !['name', 'framing,name'].includes(Object.keys(manifest).sort().join(',')) || !manifest.name || Object.keys(manifest.name).sort().join(',') !== 'en,zh' || !validName(manifest.name.en) || !validName(manifest.name.zh)) return null;
  const sprite = path.join(directory, 'character.png');
  if (!regular(await stat(sprite))) return null;
  // Each transparent PNG is a square 2x2 expression sheet. Reject damaged or
  // incorrectly framed assets before they can enter the chooser catalogue.
  const handle = await fs.open(sprite, 'r');
  const header = Buffer.alloc(33);
  try { await handle.read(header, 0, header.length, 0); } finally { await handle.close(); }
  const width = header.readUInt32BE(16), height = header.readUInt32BE(20);
  if (!header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) || header.toString('ascii', 12, 16) !== 'IHDR' || width !== height || width < 128 || width > 4096 || width % 2) return null;
  const hasFraming = Object.hasOwn(manifest, 'framing'), framing = hasFraming ? readFraming(manifest.framing, width / 2) : null;
  if (hasFraming && !framing) return null;
  return { id, name: manifest.name, sprite: spritePath(id), ...(framing ? { framing } : {}) };
}

/** Data-only installed modules: adding one directory adds one chooser option. */
export async function discoverCharacters(scriptsRoot, { strict = false } = {}) {
  const root = charactersRoot(scriptsRoot);
  const invalid = id => fail('COMPANION_CHARACTER_MODULE_INVALID');
  if (!(await stat(root))?.isDirectory()) {
    if (strict) throw invalid();
    return [];
  }
  const characters = [];
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const character = entry.isDirectory() && validCharacterId(entry.name) ? await readCharacter(root, entry.name).catch(error => { if (strict) throw error; return null; }) : null;
    if (character) characters.push(character);
    else if (strict) throw invalid(entry.name);
  }
  if (strict && !characters.some(character => character.id === DEFAULT_CHARACTER)) throw invalid(DEFAULT_CHARACTER);
  return characters.sort((a, b) => Number(b.id === DEFAULT_CHARACTER) - Number(a.id === DEFAULT_CHARACTER) || a.id.localeCompare(b.id, 'en'));
}

export async function characterAssets(scriptsRoot) {
  return (await discoverCharacters(scriptsRoot)).map(character => ({ path: character.sprite, file: pathToFileURL(path.join(charactersRoot(scriptsRoot), character.id, 'character.png')), type: 'image/png' }));
}

export const canEditCharacter = config => !config.viewer && !config.localOnly && !config.readOnly && !config.setupRequired;
const selection = (characters, saved, writable) => ({ characters, selected: characters.some(character => character.id === saved) ? saved : DEFAULT_CHARACTER, writable });

export async function readCharacters(config) {
  const characters = await discoverCharacters(config.scriptsRoot);
  return selection(characters, (await readPreferences(config)).companionCharacter, canEditCharacter(config));
}

export async function saveCharacter(config, body) {
  if (!canEditCharacter(config)) throw fail('VIEW_ONLY');
  if (!body || Array.isArray(body) || Object.keys(body).join(',') !== 'id' || !validCharacterId(body.id)) throw fail('COMPANION_CHARACTER_INVALID');
  const characters = await discoverCharacters(config.scriptsRoot);
  if (!characters.some(character => character.id === body.id)) throw fail('COMPANION_CHARACTER_INVALID');
  return withUserDataLock(config, async () => {
    await writePreferencePatch(config, { companionCharacter: body.id });
    return selection(characters, body.id, true);
  });
}
