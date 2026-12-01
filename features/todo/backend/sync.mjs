import fs from 'node:fs/promises';
import path from 'node:path';
import { assertUserDataPath } from '../../../core/preferences.mjs';
import { validateTodoDocument, mergeTodoDocuments } from './store.mjs';
import { isRecordsLayout } from '../../../core/data-layout.mjs';

const fail = code => Object.assign(new Error(code), { code });
export async function list(config, root) {
  const prefix = isRecordsLayout(config) ? 'features/todo/' : 'todos/';
  const directory = await assertUserDataPath(config, path.join(root, ...prefix.split('/').filter(Boolean)));
  const names = await fs.readdir(directory).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  return names.map(name => {
    if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(name)) throw fail('SYNC_USER_DATA_INVALID');
    return prefix + name;
  });
}
export function validate(file, document) {
  validateTodoDocument(document);
  const match = /^(?:todos|features\/todo)\/(\d{4}-\d{2}-\d{2})\.json$/.exec(file);
  if (!match || document.date !== match[1]) throw fail('TODOS_INVALID');
  return document;
}
export const merge = (_file, first, second) => mergeTodoDocuments(first, second);
