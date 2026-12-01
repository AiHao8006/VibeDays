import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { workspaceRoot } from '../shared/paths.mjs';
import { assertDesktopStopped } from './desktop-update-guard.mjs';

const fail = (code, message) => Object.assign(new Error(message), { code });
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const inside = (root, target) => { const relative = path.relative(root, target); return !relative || relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative); };
const forbidden = new Set(['.git', '.local', '.runtime', '.codex', '.agents-private', 'node_modules']);
const executablePath=relative=>relative==='VibeDays.app/Contents/MacOS/VibeDays'||relative==='runtime/node'||relative==='VibeDays.app/Contents/Resources/runtime/node';
const fileLimit=relative=>relative.startsWith('runtime/archives/')?100*1024*1024:['runtime/node.exe','runtime/node','VibeDays.app/Contents/Resources/runtime/node'].includes(relative)?128*1024*1024:16*1024*1024;

async function ordinaryPath(root, target) {
  if (!inside(root, target)) throw fail('RELEASE_UPDATE_PATH', 'Update paths must stay inside the selected workspace.');
  let current = root;
  for (const part of ['', ...path.relative(root, target).split(path.sep).filter(Boolean)]) {
    if (part) current = path.join(current, part);
    const stat = await fs.lstat(current).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (stat?.isSymbolicLink()) throw fail('RELEASE_UPDATE_LINK', 'Update paths cannot pass through directory or file links.');
    if (!stat) break;
  }
}

function manifestFiles(manifest) {
  if (manifest?.schema_version !== 1 || !Array.isArray(manifest.files) || manifest.files.length > 20000) throw fail('RELEASE_UPDATE_MANIFEST', 'A valid installed release manifest and candidate manifest are required.');
  const files = new Map(), portablePaths = new Set(); let total = 0;
  for (const file of manifest.files) {
    const relative = file?.path, segments = typeof relative === 'string' ? relative.split('/') : [];
    if (!segments.length || segments.some(segment => !segment || segment === '.' || segment === '..' || /[. ]$/.test(segment) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment) || forbidden.has(segment.toLowerCase())) || /[\\:\x00-\x1f]/.test(relative) || relative.toLowerCase() === 'release-manifest.json' || portablePaths.has(relative.toLowerCase()) || !/^[a-f0-9]{64}$/.test(file.sha256 || '') || !Number.isSafeInteger(file.bytes) || file.bytes < 0 || file.bytes > fileLimit(relative) || file.mode!=null&&![0o644,0o755].includes(file.mode)) throw fail('RELEASE_UPDATE_MANIFEST', 'Release manifest contains an invalid or duplicate managed path.');
    total += file.bytes; files.set(relative, file); portablePaths.add(relative.toLowerCase());
  }
  if (total > 256 * 1024 * 1024) throw fail('RELEASE_UPDATE_MANIFEST', 'Release size exceeds the update bound.');
  return files;
}

async function readFile(root, relative) {
  const file = path.join(root, ...relative.split('/')); await ordinaryPath(root, file);
  const stat = await fs.lstat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!stat) return null;
  if (!stat.isFile()) throw fail('RELEASE_UPDATE_CONFLICT', `Managed filename is not a regular file: ${relative}`);
  if (stat.size > fileLimit(relative)) throw fail('RELEASE_UPDATE_FILE_TOO_LARGE', `Managed file exceeds the update bound: ${relative}`);
  return fs.readFile(file);
}

/** Apply a trusted local candidate to a prior manifest-managed installation. No network. */
export async function updateLocalRelease({ candidate, target, apply = false } = {}, roots = { workspaceRoot }) {
  if (typeof candidate !== 'string' || typeof target !== 'string' || !candidate || !target) throw fail('RELEASE_UPDATE_ARGUMENT', 'Provide --candidate and --target inside the workspace.');
  const root = path.resolve(roots.workspaceRoot), source = path.resolve(root, candidate), destination = path.resolve(root, target);
  if (source === root || destination === root || inside(source, destination) || inside(destination, source)) throw fail('RELEASE_UPDATE_PATH', 'Candidate and installation must be separate workspace directories.');
  await ordinaryPath(root, source); await ordinaryPath(root, destination);
  if(apply)await assertDesktopStopped({scriptsRoot:destination});
  const candidateBytes = await readFile(source, 'release-manifest.json'), installedBytes = await readFile(destination, 'release-manifest.json');
  if (!candidateBytes || !installedBytes) throw fail('RELEASE_UPDATE_MANIFEST', 'Both directories need release-manifest.json. For a legacy checkout, first obtain a clean manifest-managed installation; do not fabricate ownership.');
  let next, previous;
  try { next = manifestFiles(JSON.parse(candidateBytes)); previous = manifestFiles(JSON.parse(installedBytes)); } catch (error) { if (error.code) throw error; throw fail('RELEASE_UPDATE_MANIFEST', 'Release manifest is not valid JSON.'); }
  const snapshots = new Map(), snapshotModes=new Map(), replacement = new Map(), replacementModes=new Map(), removed = [];
  for (const [relative, entry] of previous) {
    const bytes = await readFile(destination, relative); snapshots.set(relative, bytes);
    if(bytes)snapshotModes.set(relative,(await fs.stat(path.join(destination,...relative.split('/')))).mode&0o777);
    if (!bytes || bytes.length !== entry.bytes || hash(bytes) !== entry.sha256) throw fail('RELEASE_UPDATE_MODIFIED', `Locally changed or missing managed file is preserved: ${relative}`);
    if (!next.has(relative)) removed.push(relative);
  }
  for (const [relative, entry] of next) {
    const bytes = await readFile(source, relative);
    if (!bytes || bytes.length !== entry.bytes || hash(bytes) !== entry.sha256) throw fail('RELEASE_UPDATE_CANDIDATE_CHANGED', `Candidate hash does not match: ${relative}`);
    if (!previous.has(relative)) {
      const existing = await readFile(destination, relative);
      if (existing) throw fail('RELEASE_UPDATE_COLLISION', `Unmanaged filename is preserved: ${relative}`);
      snapshots.set(relative, null);
    }
    const mode=entry.mode??(executablePath(relative)?0o755:(await fs.stat(path.join(source,...relative.split('/')))).mode&0o111?0o755:0o644);
    replacementModes.set(relative,mode);
    if (!snapshots.get(relative)?.equals(bytes)||process.platform!=='win32'&&snapshotModes.get(relative)!==mode) replacement.set(relative, bytes);
  }
  const result = { mode: apply ? 'apply' : 'check', target: destination, candidate: source, writes: [...replacement.keys()], removes: removed, preserves_unmanaged: true };
  if (!apply) return result;
  await assertDesktopStopped({scriptsRoot:destination});
  // Recheck the complete owned set immediately before mutation. Unmanaged files
  // are never enumerated, overwritten, or recursively removed.
  for (const [relative, bytes] of snapshots) {
    const current = await readFile(destination, relative);
    if (bytes ? !current?.equals(bytes) : current !== null) throw fail('RELEASE_UPDATE_RACE', `Installation changed during update: ${relative}`);
  }
  if (!(await readFile(destination, 'release-manifest.json'))?.equals(installedBytes)) throw fail('RELEASE_UPDATE_RACE', 'Installed release manifest changed during update.');
  const backup = path.join(destination, '.local', 'release-updates', `${Date.now()}-${crypto.randomUUID()}`);
  await ordinaryPath(destination, backup); await fs.mkdir(backup, { recursive: true });
  const changed = [...replacement.keys(), ...removed], completed = [];
  const atomicWrite = async (relative, bytes, mode=0o644) => {
    const file = path.join(destination, ...relative.split('/')); await ordinaryPath(destination, file); await fs.mkdir(path.dirname(file), { recursive: true });
    const temporary = file + '.update-' + crypto.randomUUID();
    try { await fs.writeFile(temporary, bytes, { flag: 'wx',mode }); if(process.platform!=='win32')await fs.chmod(temporary,mode); await fs.rename(temporary, file); }
    finally { await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
  };
  for (const relative of changed) {
    const bytes = snapshots.get(relative); if (!bytes) continue;
    const file = path.join(backup, 'files', ...relative.split('/')); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, bytes, { flag: 'wx',mode:snapshotModes.get(relative)??0o644 });
  }
  await fs.writeFile(path.join(backup, 'release-manifest.json'), installedBytes, { flag: 'wx' });
  try {
    for (const [relative, bytes] of replacement) { await atomicWrite(relative, bytes,replacementModes.get(relative)); completed.push(relative); }
    for (const relative of removed) { await ordinaryPath(destination, path.join(destination, ...relative.split('/'))); await fs.unlink(path.join(destination, ...relative.split('/'))); completed.push(relative); }
    await atomicWrite('release-manifest.json', candidateBytes);
    await fs.writeFile(path.join(backup, 'update.json'), JSON.stringify({ ...result, completed_at: new Date().toISOString() }, null, 2) + '\n');
  } catch (error) {
    for (const relative of completed.reverse()) {
      const bytes = snapshots.get(relative);
      if (bytes) await atomicWrite(relative, bytes,snapshotModes.get(relative)); else await fs.unlink(path.join(destination, ...relative.split('/'))).catch(failure => { if (failure.code !== 'ENOENT') throw failure; });
    }
    await atomicWrite('release-manifest.json', installedBytes); throw error;
  }
  return { ...result, backup };
}

export async function runReleaseUpdate(args = process.argv.slice(2)) {
  const options = {};
  for (let at = 0; at < args.length; at++) {
    const argument = args[at];
    if (argument === '--apply' || argument === '--check') { if ('apply' in options) throw fail('RELEASE_UPDATE_ARGUMENT', 'Choose either --check or --apply.'); options.apply = argument === '--apply'; continue; }
    const key = argument === '--candidate' ? 'candidate' : argument === '--target' ? 'target' : null;
    if (!key || options[key] || !args[at + 1] || args[at + 1].startsWith('--')) throw fail('RELEASE_UPDATE_ARGUMENT', 'Use --candidate <local-candidate> --target <local-installation> [--check|--apply].');
    options[key] = args[++at];
  }
  return updateLocalRelease(options);
}
