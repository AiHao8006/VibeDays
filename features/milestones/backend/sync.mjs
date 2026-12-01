import fs from 'node:fs/promises';
import path from 'node:path';
import { assertUserDataPath } from '../../../core/preferences.mjs';
import { milestoneFileName, validateMilestoneDocument, mergeMilestoneDocuments } from './document.mjs';
import { failure } from './evidence.mjs';

export async function list(config, root) {
  const directory = await assertUserDataPath(config, path.join(root, 'features', 'milestones'));
  const names = await fs.readdir(directory).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  return names.sort().map(name => {
    if (!/^[0-9a-f]{24}\.json$/.test(name)) throw failure('MILESTONES_INVALID');
    return 'features/milestones/' + name;
  });
}
export function validate(file, document) {
  validateMilestoneDocument(document);
  if (file !== 'features/milestones/' + milestoneFileName(document.project_id)) throw failure('MILESTONES_INVALID');
  return document;
}
export const merge = (_file, first, second) => mergeMilestoneDocuments(first, second);
