import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertProjectPath, atomicJson, hash, inside, processAlive, readJson } from './common.mjs';
import { throwIfCancelled } from './cancellation.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
async function safeRoot(config, target) {
  assertProjectPath(config, target);
  let current = path.resolve(config.workspaceRoot);
  for (const part of path.relative(current, target).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const info = await fs.lstat(current).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (info?.isSymbolicLink()) throw new Error('Task artifacts cannot follow links.');
    if (!info) break;
  }
  return target;
}
export async function beginTaskAttempt(config, kind, input) {
  throwIfCancelled(config);
  const id = randomUUID(), root = await safeRoot(config, path.join(config.runtimeRoot, 'task-attempts', id));
  const manifest = { version: 1, id, kind, input_hash: hash(input), pid: process.pid, state: 'running', started_at: new Date().toISOString() };
  await atomicJson(path.join(root, 'attempt.json'), manifest);
  return { id, root, async complete(output) {
    throwIfCancelled(config);
    await atomicJson(path.join(root, 'attempt.json'), { ...manifest, state: 'completed', output, completed_at: new Date().toISOString() });
  } };
}

/** Only disposable, registered attempt directories are collected. Published data/caches stay intact. */
export async function recoverTaskAttempts(config) {
  const root = await safeRoot(config, path.join(config.runtimeRoot, 'task-attempts'));
  let removed = 0;
  for (const entry of await fs.readdir(root, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; })) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !uuid.test(entry.name)) continue;
    const target = await safeRoot(config, path.join(root, entry.name));
    const manifest = await readJson(path.join(target, 'attempt.json')).catch(() => null);
    // A new producer may have made its directory but not installed the manifest
    // yet. Never collect a concurrently registering attempt.
    if (!manifest && Date.now() - (await fs.stat(target)).mtimeMs < 60000) continue;
    if (manifest?.pid && processAlive(manifest.pid) !== false) continue;
    if (!inside(root, target) || path.dirname(target) !== root) continue;
    // Cleanup is not a startup prerequisite; failure leaves a directory for a later attempt.
    await fs.rm(manifest?.state === 'completed' ? path.join(target, 'work') : target, { recursive: true, force: true }).then(() => removed++).catch(() => {});
  }
  return { removed };
}
