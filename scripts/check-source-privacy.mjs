import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { scriptsRoot } from '../shared/paths.mjs';

const privateDirectories = new Set(['.local', '.codex', '.aws', '.release-prep', 'aidiarydata', 'vibedaysdata']);
const privateFiles = new Set([
  'auth.json', 'auth-source.json', 'config.json', 'credentials.json', 'credentials.yaml', 'credentials.yml', 'tokens.json',
  '开源准备清单.md', '旧安装切换步骤.md', '隐私审计.md',
]);
const environmentTemplates = new Set(['.env.example', '.env.sample', '.env.template']);

/** Inspect paths only; never open private files or consult a user's installation. */
export function checkSourcePaths(paths) {
  const violations = [];
  for (const file of paths) {
    const parts = file.replaceAll('\\', '/').toLowerCase().split('/');
    const name = parts.at(-1);
    const directory = parts.find(part => privateDirectories.has(part));
    if (directory) violations.push({ path: file, reason: 'private directory' });
    else if (privateFiles.has(name)) violations.push({ path: file, reason: 'private configuration or maintainer file' });
    else if ((name === '.env' || name.startsWith('.env.')) && !environmentTemplates.has(name)) violations.push({ path: file, reason: 'private environment configuration' });
  }
  return { checked: paths.length, violations };
}

export function trackedSourcePaths({ root = scriptsRoot, revision = null, execute = execFileSync } = {}) {
  if (revision !== null && !/^[a-f0-9]{40}$/.test(revision)) throw new Error('Select a full immutable candidate SHA.');
  const args = ['-C', path.resolve(root), ...(revision ? ['ls-tree', '-r', '--name-only', '-z', revision] : ['ls-files', '-z'])];
  return execute('git', args, { encoding: 'utf8' }).split('\0').filter(Boolean);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2);
    if (args.length && (args.length !== 2 || args[0] !== '--revision')) throw new Error('Use optional --revision <full-candidate-SHA>.');
    const result = checkSourcePaths(trackedSourcePaths({ revision: args[1] || null }));
    for (const item of result.violations) process.stderr.write(`Source privacy: ${JSON.stringify(item.path)} (${item.reason}).\n`);
    process.stdout.write(`Source privacy: ${result.violations.length ? 'FAIL' : 'PASS'}; ${result.checked} tracked paths checked.\n`);
    if (result.violations.length) process.exitCode = 1;
  } catch (error) {
    process.stderr.write(`Source privacy check could not complete: ${error.message}\n`);
    process.exitCode = 1;
  }
}
