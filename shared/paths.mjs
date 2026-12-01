import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Installation identity is independent of any implementation module's depth.
export const scriptsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const workspaceRoot = path.dirname(scriptsRoot);
