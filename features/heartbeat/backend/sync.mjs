import fs from 'node:fs/promises';
import path from 'node:path';
import { validSourceId } from '../../../core/common.mjs';
import { assertUserDataPath } from '../../../core/preferences.mjs';
import { heartbeatRelative, mergeHeartbeatDocuments, validateHeartbeatDocument } from './schema.mjs';

const fail = () => Object.assign(new Error('HEARTBEAT_INVALID'), { code: 'HEARTBEAT_INVALID' });
export async function list(config, root, { ownSourceOnly = false } = {}) {
  const directory = await assertUserDataPath(config, path.join(root, 'features', 'heartbeat', 'sources'));
  const sources = await fs.readdir(directory).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  const files = [];
  for (const source of sources.sort()) {
    if (!validSourceId(source)) throw fail();
    const sourceRoot = await assertUserDataPath(config, path.join(directory, source));
    for (const name of (await fs.readdir(sourceRoot)).sort()) {
      if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(name)) throw fail();
      if (!ownSourceOnly || source === config.sourceId) files.push(heartbeatRelative(source, name.slice(0, -5)));
    }
  }
  return files;
}
export function validate(file, document) {
  validateHeartbeatDocument(document);
  if (file !== heartbeatRelative(document.source_id, document.date)) throw fail();
  return document;
}
export const merge = (_file, first, second) => mergeHeartbeatDocuments(first, second);
