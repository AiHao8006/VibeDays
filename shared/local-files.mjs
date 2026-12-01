import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

// Model-free filesystem primitives. Keep compatibility exports bound to these
// same function objects so callers share the existing write and hash behavior.
export const hash = value => crypto.createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest('hex');
export function inside(root, target) {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}
export function assertProjectPath(config, target) {
  if (!inside(config.workspaceRoot, target)) throw new Error("The write path is outside this project.");
  return path.resolve(target);
}
export async function readJson(file, fallback = null) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}
export async function atomicJson(file, value, { rename = fs.rename, platform = process.platform, wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)) } = {}) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = file + '.' + process.pid + '.' + crypto.randomUUID() + '.tmp';
  try {
    await fs.writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    const delays = [30, 60, 120, 240];
    for (let attempt = 0; ; attempt++) {
      try { await rename(temporary, file); break; }
      catch (error) {
        // Windows readers can temporarily deny replacement of their open file.
        // Retry only this operation; permanent permission failures still escape.
        if (platform !== 'win32' || !['EACCES', 'EPERM', 'EBUSY'].includes(error.code) || attempt >= delays.length) throw error;
        await wait(delays[attempt]);
      }
    }
  } finally { await fs.rm(temporary, { force: true }).catch(() => {}); }
}
