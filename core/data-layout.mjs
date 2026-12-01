import fs from 'node:fs';
import path from 'node:path';

export const RECORDS_LAYOUT_VERSION = 2;
export const DIARY_CONTENT_FILES = Object.freeze(['bubble-edits.json', 'manual-records.json']);
export const isDiaryContentFile = relative => DIARY_CONTENT_FILES.includes(relative);
/** Production configurations select v2 explicitly. Unbound synthetic fixtures can
 * continue exercising the legacy validators used by the one-way migration. */
export function isRecordsLayout(config) {
  return config.storageVersion === RECORDS_LAYOUT_VERSION || Boolean(config.dataRoot && fs.existsSync(path.join(config.dataRoot, 'published', 'protocol.json')));
}
export function publishedRoot(config) { return isRecordsLayout(config) && path.basename(config.dataRoot) !== 'published' ? path.join(config.dataRoot, 'published') : config.dataRoot; }
export function publishedPath(config, ...parts) { return path.join(publishedRoot(config), ...parts); }
export function userDataRoot(config) { return isRecordsLayout(config) && path.basename(config.dataRoot) !== 'user-behavior' ? path.join(config.dataRoot, 'user-behavior') : config.dataRoot; }
/** Human diary content shares published/ with generated diary content. Other
 * decisions and preferences remain in user-behavior/. */
export function userDataPath(config, ...parts) { return path.join(isRecordsLayout(config) && isDiaryContentFile(parts.join('/')) ? publishedRoot(config) : userDataRoot(config), ...parts); }
export function publishedRelative(config, ...parts) { return [isRecordsLayout(config) ? 'published' : '', ...parts].filter(Boolean).join('/'); }
export function userDataRelative(config, ...parts) { return [isRecordsLayout(config) ? isDiaryContentFile(parts.join('/')) ? 'published' : 'user-behavior' : '', ...parts].filter(Boolean).join('/'); }
