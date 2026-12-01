import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hash, scriptsRoot } from '../../core/common.mjs';

const config = JSON.parse(await fs.readFile(process.argv[2], 'utf8'));
const original = fs.readFile.bind(fs);
const moduleRoot = process.argv[4] || scriptsRoot, validatorSourceReads = [];
let archiveDayReads = 0;
fs.readFile = async (file, ...args) => {
  const name = file instanceof URL ? fileURLToPath(file) : String(file);
  if (name.replaceAll('\\', '/').includes('/integrated/versions/') && path.basename(path.dirname(name)) === 'days') archiveDayReads++;
  const pending = original(file, ...args);
  if (path.dirname(name) === path.join(moduleRoot, 'core') && ['integration.mjs', 'integration-read-cache.mjs', 'summarizer.mjs', 'common.mjs'].includes(path.basename(name))) validatorSourceReads.push(pending);
  return pending;
};
const { readIntegrationSnapshot, validateIntegrationTree } = await import(pathToFileURL(path.join(moduleRoot, 'core', 'integration.mjs')).href);
const validatorSourcesBeforeFirstRead = validatorSourceReads.length;
await Promise.allSettled(validatorSourceReads);
if (process.argv[3] === 'edit-after-import') await fs.appendFile(path.join(moduleRoot, 'core', 'integration-read-cache.mjs'), '\n// Isolated test: source changed after module evaluation.\n');
try {
  const snapshot = process.argv[3] === 'full' ? await validateIntegrationTree(config.dataRoot) : await readIntegrationSnapshot(config);
  console.log(JSON.stringify({
    ok: true, archiveDayReads, validatorSourcesBeforeFirstRead, version: snapshot.manifest.version,
    snapshotHash: hash({ manifest: snapshot.manifest, projects: snapshot.projects, projectMap: snapshot.projectMap, days: snapshot.days }),
    metadataHash: hash(snapshot.versions.map(({ manifest, projects, projectMap }) => ({ manifest, projects, projectMap })).sort((one, two) => one.manifest.version.localeCompare(two.manifest.version))),
    historicalDaysPresent: snapshot.versions.every(version => Array.isArray(version.days)),
  }));
} catch (error) { console.log(JSON.stringify({ ok: false, code: error.code || error.name, archiveDayReads })); }
