import path from 'node:path';
import { readFileSync } from 'node:fs';
import { repositoryFromRemote } from './config.mjs';
import { recordsError } from './identity.mjs';

export function gitOrigin(config) {
  if (!config.dataRoot) return null;
  try {
    let directory = path.join(config.dataRoot, '.git');
    try { const pointer = /^gitdir:\s*(.+)\s*$/m.exec(readFileSync(directory, 'utf8')); if (pointer) directory = path.resolve(config.dataRoot, pointer[1]); } catch { /* Ordinary directory. */ }
    try { directory = path.resolve(directory, readFileSync(path.join(directory, 'commondir'), 'utf8').trim()); } catch { /* Ordinary checkout. */ }
    const body = /\[remote "origin"\]([^]*?)(?=\n\[|$)/.exec(readFileSync(path.join(directory, 'config'), 'utf8'))?.[1];
    return body?.match(/^\s*url\s*=\s*(.+)$/m)?.[1].trim() || null;
  } catch { return null; }
}
const same = (first, second) => first.toLowerCase() === second.toLowerCase();
export function boundRepository(config) {
  const declared = config.dataRemote ? repositoryFromRemote(config.dataRemote) : null;
  const origin = gitOrigin(config), existing = origin ? repositoryFromRemote(origin) : null;
  if (declared && existing && !same(declared, existing)) throw recordsError('RECORDS_REPOSITORY_BINDING_CONFLICT', 'The saved main repository and its checkout origin disagree. Resolve the installation binding through setup before transferring data.');
  return declared || existing;
}
/** A collector-only installation may select its first repository. A bound main
 * installation never changes destination through uploader settings or options. */
export function repositoryFromConfig(config, options = {}) {
  const bound = boundRepository(config), selected = [options.repository, config.records?.repository].filter(value => value != null);
  for (const repository of selected) if (typeof repository !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) throw recordsError('RECORDS_REPOSITORY_INVALID', 'Use a GitHub owner/repository name.');
  const expected = bound || selected[0];
  if (!expected) throw recordsError('RECORDS_REPOSITORY_INVALID', 'Configure the private GitHub repository before transferring data.');
  if (selected.some(repository => !same(repository, expected))) throw recordsError('RECORDS_REPOSITORY_BINDING_CONFLICT', 'Uploader settings cannot redirect the bound diary repository. Change the complete destination through setup instead.');
  return expected;
}
