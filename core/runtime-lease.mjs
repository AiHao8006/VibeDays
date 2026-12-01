import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

/** Read-only ownership probe: stale JSON/PID reuse is not an active OS lease. */
export async function runtimeLeaseHeld(file) {
  let database;
  try {
    database = new DatabaseSync(file + '.lease.sqlite', { readOnly: true });
    database.exec('SELECT name FROM sqlite_schema');
    return false;
  } catch (error) { return /locked|busy/i.test(error.message); }
  finally { database?.close(); }
}

// SQLite's OS byte-range lock is the authority. JSON is diagnostic metadata only.
// A killed owner automatically releases it, including during metadata replacement.
export async function acquireRuntimeLease(config, file, extra = {}) {
  const root = path.resolve(config.workspaceRoot), target = path.resolve(file);
  const relative = path.relative(root, target);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Lease must stay inside the workspace.');
  for (const candidate of [target, ...['', '-journal', '-wal', '-shm'].map(suffix => target + '.lease.sqlite' + suffix)]) {
    let current = root;
    for (const part of path.relative(root, candidate).split(path.sep)) {
      current = path.join(current, part);
      const info = await fs.lstat(current).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
      if (info?.isSymbolicLink()) throw new Error('Lease paths cannot follow links.');
      if (!info) break;
    }
  }
  await fs.mkdir(path.dirname(target), { recursive: true });
  const readOwner = () => fs.readFile(target, 'utf8').then(JSON.parse).catch(() => null);
  const busy = async () => Object.assign(new Error('Another process owns this resource.'), { code: 'LOCKED', owner: await readOwner() });
  let database;
  try {
    database = new DatabaseSync(target + '.lease.sqlite');
    database.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');
  } catch (error) {
    try { database?.close(); } catch {}
    if (/locked|busy/i.test(error.message)) throw await busy();
    throw error;
  }
  let released = false;
  const unlock = () => { if (!released) { released = true; database.close(); } };
  try {
    const old = await readOwner();
    // Do not take resources away from a still-running pre-lease installation.
    if (old && old.lockBackend !== 'sqlite-v1' && Number.isSafeInteger(old.pid)) {
      let alive = true;
      try { process.kill(old.pid, 0); } catch (error) { alive = error.code !== 'ESRCH'; }
      if (alive) throw await busy();
    }
    const owner = { ...extra, pid: process.pid, instanceId: randomUUID(), startedAt: new Date().toISOString(), lockBackend: 'sqlite-v1' };
    const temporary = target + '.' + owner.instanceId + '.tmp';
    try { await fs.writeFile(temporary, JSON.stringify(owner), { mode: 0o600 }); await fs.rename(temporary, target); }
    finally { await fs.rm(temporary, { force: true }).catch(() => {}); }
    return { ...owner, async release() {
      if (released) return;
      try { if ((await readOwner())?.instanceId === owner.instanceId) await fs.rm(target, { force: true }); }
      finally { unlock(); }
    } };
  } catch (error) { unlock(); throw error; }
}
