import path from 'node:path';
import { assertProjectPath, hash, readJson } from '../../core/common.mjs';
import { assertCollectorPath } from '../../core/collector-path.mjs';

const fail = (code, message) => Object.assign(new Error(message), { code });
const cursor = config => config.sourceKind === 'cursor' || config.sourceKind?.startsWith('cursor-');
const inbox = config => path.join(config.runtimeRoot, 'cursor-inbox');
export const recordFile = config => path.join(inbox(config), 'records.json');

export function assertCursor(config) {
  if (!cursor(config) || !config.sourceId || !config.writerId || config.viewer) throw fail('CURSOR_PROFILE_REQUIRED', 'Initialize and select the local Cursor source first.');
  if (config.timezone !== 'Asia/Shanghai' || (config.dayBoundaryHour ?? 4) !== 4) throw fail('SOURCE_BOUNDARY_MISMATCH', 'Cursor diary days must start at 04:00 Beijing time.');
}
export async function privatePath(config, value) {
  return assertCollectorPath(config, assertProjectPath(config, path.resolve(value)));
}
export function snapshotDigest(value) { return hash({ version: 1, source_id: value.source_id, projects: value.projects, messages: value.messages, exports: value.exports }); }
export async function readCursorSnapshot(config) {
  assertCursor(config);
  await privatePath(config, recordFile(config));
  const saved = await readJson(recordFile(config));
  if (!saved) throw fail('CURSOR_EXPORT_REQUIRED', 'No genuine Cursor records are available. Export to the project-private inbox and run cursor-import first.');
  if (saved.schema_version !== 1 || saved.source_id !== config.sourceId || saved.writer_id !== config.writerId || !Array.isArray(saved.messages) || !Array.isArray(saved.projects) || !Array.isArray(saved.exports) || saved.digest !== snapshotDigest(saved)) throw fail('CURSOR_CHECKPOINT_INVALID', 'The private Cursor record checkpoint is invalid. Retain the original export and inspect the source identity.');
  return saved;
}
