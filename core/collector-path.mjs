import fs from 'node:fs/promises';
import path from 'node:path';
import { assertProjectPath } from './common.mjs';

export async function assertCollectorPath(config, target) {
  const absolute = assertProjectPath(config, target), root = path.resolve(config.workspaceRoot);
  let current = root;
  for (const part of ['', ...path.relative(root, absolute).split(path.sep).filter(Boolean)]) {
    if (part) current = path.join(current, part);
    const info = await fs.lstat(current).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (info?.isSymbolicLink()) throw Object.assign(new Error("The collector runtime directory cannot pass through symbolic links."), { code: 'SOURCE_SYMLINK' });
    if (!info) break;
  }
  return absolute;
}
