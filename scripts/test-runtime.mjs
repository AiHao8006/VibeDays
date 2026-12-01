import fs from 'node:fs/promises';
import path from 'node:path';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { scriptsRoot } from '../shared/paths.mjs';

const invalid = message => Object.assign(new Error(message), { code: 'TEST_RUNTIME_INVALID' });

export function testRunnerOptions(args) {
  const concurrency = args.some(arg => arg === '--test-concurrency' || arg.startsWith('--test-concurrency=')) ? [] : ['--test-concurrency=4'];
  return ['--test', '--test-timeout=120000', ...concurrency, ...args];
}

/** WindowsApps activation delays can consume child-process readiness budgets.
 * Use the shipped runtime for the suite and every process.execPath child. */
export async function resolveTestRuntime({ root = scriptsRoot, platform = process.platform, executable = process.execPath } = {}) {
  if (platform !== 'win32') return executable;
  const directory = path.join(root, 'runtime'), runtime = path.join(directory, 'node.exe');
  const stat = await fs.lstat(runtime).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!stat) return executable;
  if (!stat.isFile() || stat.isSymbolicLink() || (await fs.lstat(directory)).isSymbolicLink()) throw invalid('The bundled Windows test runtime must be an ordinary file.');
  const manifestFile = path.join(directory, 'bundle-manifest.json');
  const manifestStat = await fs.lstat(manifestFile);
  if (!manifestStat.isFile() || manifestStat.isSymbolicLink()) throw invalid('The bundled test runtime manifest must be an ordinary file.');
  const manifest = JSON.parse(await fs.readFile(manifestFile, 'utf8'));
  const expected = Array.isArray(manifest.files) && manifest.files.find(file => file.path === 'runtime/node.exe');
  const version = /^(\d+)\.\d+\.\d+$/.exec(manifest.node_version || '');
  if (manifest.schema_version !== 1 || !version || Number(version[1]) < 24 || !expected || expected.bytes !== stat.size || !/^[a-f0-9]{64}$/.test(expected.sha256 || '')) throw invalid('The bundled Windows test runtime manifest is incomplete.');
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(runtime)) digest.update(chunk);
  if (digest.digest('hex') !== expected.sha256) throw invalid('The bundled Windows test runtime does not match its manifest.');
  return runtime;
}
