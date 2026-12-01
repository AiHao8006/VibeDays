import path from 'node:path';
import { failure, validUuid, validateCompanionDocument, mergeCompanionDocuments } from './document.mjs';
import { listCompanionDocuments } from './store.mjs';

export async function list(config, root) {
  return (await listCompanionDocuments(config, path.join(root, 'features', 'companion', 'conversations'))).map(id => 'features/companion/conversations/' + id + '.json');
}
export function validate(file, document) {
  const match = /^features\/companion\/conversations\/([^/]+)\.json$/.exec(file);
  if (!match || !validUuid(match[1])) throw failure('COMPANION_INVALID_DOCUMENT');
  validateCompanionDocument(document);
  if (match[1] !== document.thread.id || !document.thread.messages.some(message => message.role === 'user')) throw failure('COMPANION_INVALID_DOCUMENT');
  return document;
}
export function merge(file, first, second) {
  if (first) validate(file, first); if (second) validate(file, second);
  const document = mergeCompanionDocuments(first, second);
  return document ? validate(file, document) : null;
}
