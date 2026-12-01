import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicJson, inside, readJson } from '../common.mjs';

export const dataPrefixes = ['records/', 'published/', 'user-behavior/', 'unattributed/', 'features/'];
export const mainPrefixes = ['published/', 'user-behavior/', 'unattributed/', 'features/'];
export const recordsFault = (code, message) => Object.assign(new Error(message), { code });
export const blobHash = content => crypto.createHash('sha1').update('blob ' + Buffer.byteLength(content) + '\0').update(content).digest('hex');
export const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
export function safeDataPath(relative) {
  return typeof relative === 'string' && relative.length < 1024 && !/[\\:\x00-\x1f]/.test(relative) && relative.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git' && !/[. ]$/.test(part) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
}
export async function checkedPath(config, root, relative) {
  if (!safeDataPath(relative) || !inside(config.workspaceRoot, root)) throw recordsFault('RECORDS_PATH_INVALID', 'The data path is outside the permitted workspace.');
  let target = path.resolve(config.workspaceRoot);
  for (const part of ['', ...path.relative(target, path.resolve(root)).split(path.sep).filter(Boolean), ...relative.split('/')]) {
    if (part) target = path.join(target, part);
    const info = await fs.lstat(target).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (info?.isSymbolicLink()) throw recordsFault('SOURCE_SYMLINK', 'Data paths cannot pass through links.');
  }
  return target;
}
export function validateProtocol(protocol) {
  if (!protocol || protocol.schema_version !== 2 || protocol.application !== 'vibedays' || !Number.isSafeInteger(protocol.epoch) || protocol.epoch < 1) throw recordsFault('RECORDS_MIGRATION_REQUIRED', 'This diary requires the records architecture migration. Ask the Agent to migrate it before synchronizing.');
  return protocol;
}
export async function walkData(config, root, prefixes = dataPrefixes) {
  const result = new Map();
  async function visit(relative) {
    const absolute = await checkedPath(config, root, relative);
    const info = await fs.lstat(absolute).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (!info) return;
    if (info.isDirectory()) {
      for (const entry of await fs.readdir(absolute)) await visit(relative + '/' + entry);
    } else {
      if (!info.isFile() || info.size > 16 * 1024 * 1024 || result.size >= 200000) throw recordsFault('RECORDS_ARCHIVE_LIMIT', 'The diary archive exceeds a safe file or object limit.');
      result.set(relative, await fs.readFile(absolute, 'utf8'));
    }
  }
  for (const prefix of prefixes) await visit(prefix.replace(/\/$/, ''));
  return result;
}
export async function writeDataFiles(config, root, files, { previous = new Map(), prefixes = dataPrefixes } = {}) {
  const priority = relative => relative.startsWith('published/consumption/') ? 2 : /\/active\.json$/.test(relative) ? 1 : 0;
  for (const relative of [...files.keys()].sort((a, b) => priority(a) - priority(b) || a.localeCompare(b))) {
    if (!prefixes.some(prefix => relative.startsWith(prefix))) continue;
    const target = await checkedPath(config, root, relative);
    const next = files.get(relative);
    if (previous.get(relative) === next) continue;
    await fs.mkdir(path.dirname(target), { recursive: true });
    const temporary = target + '.incoming-' + crypto.randomUUID();
    try { await fs.writeFile(temporary, next, { encoding: 'utf8', mode: 0o600 }); await fs.rename(temporary, target); }
    finally { await fs.rm(temporary, { force: true }).catch(() => {}); }
  }
  // Old version payloads survive until every new active pointer is installed.
  const emptyCandidates = new Set();
  for (const relative of previous.keys()) if (!files.has(relative) && prefixes.some(prefix => relative.startsWith(prefix))) {
    await fs.rm(await checkedPath(config, root, relative), { force: true });
    const scope = prefixes.filter(prefix => relative.startsWith(prefix)).sort((a,b) => b.length-a.length)[0].replace(/\/$/, '');
    for (let directory = path.posix.dirname(relative); directory !== scope && directory.startsWith(scope + '/'); directory = path.posix.dirname(directory)) emptyCandidates.add(directory);
  }
  // Git does not represent directories. Retired version directories must also
  // disappear, but unknown files and the configured scope roots remain intact.
  for (const relative of [...emptyCandidates].sort((a,b) => b.split('/').length-a.split('/').length || a.localeCompare(b))) {
    const directory = await checkedPath(config, root, relative);
    try { await fs.rmdir(directory); }
    catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; }
  }
}
export async function downloadSnapshot(config, client, head, { cacheRoot, signal } = {}) {
  const tree = await client.readTree(head.tree, { recursive: true });
  if (!Array.isArray(tree) || tree.length > 200000) throw recordsFault('RECORDS_TREE_INVALID', 'The repository tree is incomplete or too large.');
  const selected = tree.filter(item => item.type !== 'tree' && dataPrefixes.some(prefix => item.path.startsWith(prefix)));
  for (const entry of selected) if (!safeDataPath(entry.path) || entry.type !== 'blob' || entry.mode && entry.mode !== '100644' || entry.size > 16 * 1024 * 1024) throw recordsFault('RECORDS_TREE_INVALID', 'The repository contains an unsafe data entry.');
  const files = new Map();
  let cursor = 0, failed = false, failure;
  await Promise.all(Array.from({ length: Math.min(4, selected.length) }, async () => {
    try { while (!failed && cursor < selected.length) {
      if (signal?.aborted) throw recordsFault('ACTION_CANCELLED', 'Synchronization was cancelled.');
      const entry = selected[cursor++];
      let content;
      for (const root of [cacheRoot, config.dataRoot].filter(Boolean)) {
        if (failed) return;
        const file = await checkedPath(config, root, entry.path);
        const candidate = await fs.readFile(file, 'utf8').catch(error => { if (error.code === 'ENOENT') return undefined; throw error; });
        if (candidate !== undefined && blobHash(candidate) === entry.sha) { content = candidate; break; }
      }
      if (failed) return;
      content ??= client.readBlob ? await client.readBlob(entry.sha) : await client.readFile(entry.path, head.sha);
      if (typeof content !== 'string' || blobHash(content) !== entry.sha) throw recordsFault('RECORDS_BLOB_INVALID', 'Downloaded data does not match its repository object.');
      files.set(entry.path, content);
    } } catch (error) { if (!failed) { failed = true; failure = error; } }
  }));
  if (failed) throw failure;
  if (signal?.aborted) throw recordsFault('ACTION_CANCELLED', 'Synchronization was cancelled.');
  validateProtocol(JSON.parse(files.get('published/protocol.json') || 'null'));
  return files;
}
export async function loadBase(file) {
  const saved = await readJson(file, null);
  if (!saved) return { files: new Map(), revision: null };
  if (saved.schema_version !== 1 || !Array.isArray(saved.files)) throw recordsFault('RECORDS_BASE_INVALID', 'The synchronization baseline is invalid. Ask the Agent to recover it.');
  return { ...saved, files: new Map(saved.files) };
}
export async function saveBase(file, revision, files) { await atomicJson(file, { schema_version: 1, revision, files: [...files].filter(([relative]) => mainPrefixes.some(prefix => relative.startsWith(prefix))) }); }
