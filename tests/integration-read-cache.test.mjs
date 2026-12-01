import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { atomicJson, DAY_BOUNDARY_VERSION, hash, readJson, scriptsRoot, workspaceRoot } from '../core/common.mjs';
import { publishSource } from '../core/source-packet.mjs';
import { collectIntegrationInput, organizeIntegration, publishIntegration, readIntegrationSnapshot, validateIntegrationTree } from '../core/integration.mjs';
import { getStatus, invalidatePublicationStatus } from '../core/workflow.mjs';
import { fixtureIntegrationReview } from './helpers/integration-review.mjs';

const execute = promisify(execFile);
const boundary = { timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION };
async function fixture(t, { remote = false } = {}) {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'integration-read-cache-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = { workspaceRoot, scriptsRoot, runtimeRoot: path.join(root, 'runtime'), dataRoot: path.join(root, 'data'), sourceId: 'synthetic-source', writerId: 'synthetic-writer', sourceKind: 'codex', viewer: true, timezone: 'Asia/Shanghai', dayBoundaryHour: 4, maxPromptBytes: 131072 };
  const row = { project_id: 'native-project', project_name: 'Synthetic project', brief: 'Verified synthetic work', work: ['Synthetic implementation'], results: ['Synthetic check passed'], blockers: [], next_steps: ['Synthetic follow-up'], source_refs: ['synthetic-session'] };
  const days = ['2026-10-01', '2026-10-02'].map(date => ({ schema_version: 1, source_id: config.sourceId, date, ...boundary, input_hash: hash(date), generated_at: '2026-10-12T08:00:00Z', model: 'gpt-6-luna', reasoning_effort: 'high', provisional: false, coverage: { status: 'complete' }, projects: [row] }));
  const packet = { protocol_version: 1, source: { source_id: config.sourceId, kind: 'codex', label: 'Synthetic source', writer_id: config.writerId, ...boundary }, projects: [{ id: row.project_id, name: row.project_name, paths: [] }], days, display: { protocol_version: 1, source_id: config.sourceId, ...boundary, projects: [{ project_id: row.project_id, kind: 'codex_project' }], anchors: {} } };
  await publishSource({ ...config, viewer: false }, packet);
  for (const name of ['Archived synthetic name', 'Current synthetic name']) {
    if (name === 'Current synthetic name') {
      // Accepted names are host-owned. Create a genuinely newer publication
      // from changed source facts rather than asking the model to rename it.
      const next = structuredClone(packet);
      next.days[0].projects[0].brief = 'New verified synthetic work';
      next.days[0].input_hash = hash('updated source input');
      await publishSource({ ...config, viewer: false }, next);
    }
    const input = await collectIntegrationInput(config);
    const result = await organizeIntegration(config, input, { invoke: async (_, prompt) => ({ result: fixtureIntegrationReview(prompt, [{ members: [input.projects[0].member_key], name, evidence: ['Synthetic same-member continuity: ' + name] }]) }) });
    await publishIntegration(config, result);
  }
  if (remote) {
    const remoteRoot = path.join(config.runtimeRoot, 'sync', 'revisions', 'a'.repeat(40));
    await fs.cp(config.dataRoot, remoteRoot, { recursive: true });
    await atomicJson(path.join(config.runtimeRoot, 'sync', 'read.json'), { revision: 'a'.repeat(40), root: remoteRoot });
  }
  const configFile = path.join(root, 'config.json');
  await atomicJson(configFile, config);
  return { root, config, configFile };
}
async function child(f, mode = 'snapshot', moduleRoot = scriptsRoot) {
  const { stdout } = await execute(process.execPath, [path.join(scriptsRoot, 'tests', 'helpers', 'integration-read-child.mjs'), f.configFile, mode, moduleRoot], { cwd: scriptsRoot, windowsHide: true, env: { ...process.env, TEMP: f.root, TMP: f.root, TMPDIR: f.root }, maxBuffer: 1024 * 1024 });
  return JSON.parse(stdout);
}
async function receipts(config) {
  const directory = path.join(config.runtimeRoot, 'integration', 'read-verification');
  return (await fs.readdir(directory)).filter(name => name.endsWith('.json')).map(name => path.join(directory, name));
}

test('concurrent readers share the complete archive preflight without caching away later corruption checks', async t => {
  const f=await fixture(t);
  await readIntegrationSnapshot(f.config);
  const original=fs.lstat;
  let scans=0;
  fs.lstat=async(file,...args)=>{if(String(file).startsWith(path.join(f.config.dataRoot,'integrated')))scans++;return original.call(fs,file,...args);};
  try {
    await readIntegrationSnapshot(f.config);const single=scans;scans=0;
    const snapshots=await Promise.all(Array.from({length:8},()=>readIntegrationSnapshot(f.config)));
    assert.ok(single>0);
    assert.ok(scans<=single*1.1,`overlapping readers repeated archive preflight: ${scans} vs ${single}`);
    assert.equal(new Set(snapshots.map(value=>value.manifest.version)).size,1);
    const archive=await validateIntegrationTree(f.config.dataRoot);
    const old=archive.versions.find(value=>value.manifest.version!==archive.manifest.version);
    await atomicJson(path.join(old.root,'days',old.days[0].date+'.json'),{});
    await assert.rejects(readIntegrationSnapshot(f.config),{code:'INVALID_INTEGRATION_DATE'});
  } finally {fs.lstat=original;}
});

test('live status returns progress while archive validation is blocked, then exposes the validated revision', async t => {
  const f=await fixture(t),gate=Promise.withResolvers(),original=fs.lstat;
  let held=false,timer;
  fs.lstat=async(file,...args)=>{if(String(file).startsWith(path.join(f.config.dataRoot,'integrated'))){held=true;await gate.promise;}return original.call(fs,file,...args);};
  try {
    const status=await Promise.race([getStatus(f.config,{waitForPublication:false}),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('status waited for archive validation')),1500);})]);
    assert.equal(status.integration.state,'checking');assert.equal(status.integration.usable,null);
    assert.equal(status.publication_read.state,'running');
    assert.equal(status.timeline_revision,null);
    gate.resolve();
    const ready=await getStatus(f.config);
    assert.equal(held,true);assert.equal(ready.integration.usable,true);
    assert.ok(ready.timeline_revision);assert.equal(ready.publication_read.state,'completed');
  } finally {clearTimeout(timer);gate.resolve();fs.lstat=original;}
});

test('writes and completed actions invalidate live metadata before its polling interval expires',async t=>{
  const f=await fixture(t);
  await getStatus(f.config);
  assert.equal((await getStatus(f.config,{waitForPublication:false})).publication_read.state,'completed');
  invalidatePublicationStatus(f.config);
  const edited=await getStatus(f.config,{waitForPublication:false});
  assert.equal(edited.publication_read.state,'running');assert.equal(edited.publication_read.changed,true);
  await getStatus(f.config);
  await atomicJson(path.join(f.config.runtimeRoot,'action-status.json'),{action:'refresh',action_id:'synthetic-finished',state:'completed'});
  const completed=await getStatus(f.config,{waitForPublication:false});
  assert.equal(completed.data_action.state,'completed');assert.equal(completed.publication_read.changed,true);
  assert.equal(completed.publication_read.state,'running');
  await getStatus(f.config);
  assert.equal((await getStatus(f.config,{waitForPublication:false})).publication_read.changed,false);
});

test('independent reader processes reuse fingerprint verification without archived day payloads and preserve the full validator', async t => {
  const f = await fixture(t, { remote: true });
  const cold = await child(f), cached = await child(f), full = await child(f, 'full');
  assert.equal(cold.ok, true); assert.equal(cached.ok, true); assert.equal(full.ok, true);
  assert.equal(cold.archiveDayReads, 8, 'first reads validate both complete two-version trees');
  assert.equal(cached.archiveDayReads, 4, 'a later process reads only two active days per tree');
  assert.equal(full.archiveDayReads, 4, 'full synchronization validation retains all archived days');
  assert.equal(cached.snapshotHash, cold.snapshotHash); assert.equal(cached.metadataHash, cold.metadataHash);
  assert.equal(full.snapshotHash, cold.snapshotHash); assert.equal(full.metadataHash, cold.metadataHash);
  assert.equal(cached.historicalDaysPresent, false); assert.equal(full.historicalDaysPresent, true);
  const files = await receipts(f.config); assert.equal(files.length, 2);
  for (const file of files) {
    const bytes = await fs.readFile(file, 'utf8');
    assert.equal(bytes.includes('Synthetic'), false, 'receipts cannot supply diary or project payloads');
    assert.equal(Object.hasOwn(await readJson(file), 'projects'), false);
  }
});

test('warm and independent readers detect corrupt unselected archive days even when the old mtime is restored', async t => {
  const f = await fixture(t); await child(f); await readIntegrationSnapshot(f.config);
  const full = await validateIntegrationTree(f.config.dataRoot), old = full.versions.find(version => version.manifest.version !== full.manifest.version);
  const file = path.join(old.root, 'days', old.days[0].date + '.json'), info = await fs.stat(file), day = await readJson(file);
  day.projects[0].brief = 'Tampered unselected archive facts';
  await atomicJson(file, day); await fs.utimes(file, info.atime, info.mtime);
  await assert.rejects(readIntegrationSnapshot(f.config), { code: 'INTEGRATION_DIGEST_MISMATCH' });
  const independent = await child(f); assert.equal(independent.ok, false); assert.equal(independent.code, 'INTEGRATION_DIGEST_MISMATCH');
});

test('extra and missing archive paths invalidate receipts, and archive links are rejected', async t => {
  const f = await fixture(t); await child(f); await readIntegrationSnapshot(f.config);
  const full = await validateIntegrationTree(f.config.dataRoot), old = full.versions.find(version => version.manifest.version !== full.manifest.version);
  const extra = path.join(old.root, 'unexpected.json');
  await atomicJson(extra, {}); await assert.rejects(readIntegrationSnapshot(f.config), { code: 'INCOMPLETE_INTEGRATION_VERSION' }); await fs.rm(extra);
  const file = path.join(old.root, 'days', old.days[0].date + '.json'), bytes = await fs.readFile(file);
  await fs.rm(file); await assert.rejects(readIntegrationSnapshot(f.config), { code: 'INCOMPLETE_INTEGRATION_VERSION' }); await fs.writeFile(file, bytes);
  const outside = path.join(f.root, 'unrelated'); await fs.mkdir(outside);
  const link = path.join(f.config.dataRoot, 'integrated', 'versions', 'luna-' + 'f'.repeat(24));
  try { await fs.symlink(outside, link, 'junction'); } catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) { t.diagnostic('Directory-link creation is unavailable on this host.'); return; } throw error; }
  await assert.rejects(readIntegrationSnapshot(f.config), { code: 'INTEGRATION_SYMLINK' });
});

test('malformed, mismatched validator, root and metadata receipts rebuild from the archive in another process', async t => {
  const f = await fixture(t); const original = await child(f), [file] = await receipts(f.config);
  for (const corrupt of [null, { validator_hash: '0'.repeat(64) }, { archive_root: f.root }, { metadata_digest: 'f'.repeat(64) }, { schema_version: 999 }, { projects: [{ name: 'Forged cached project' }] }]) {
    if (corrupt === null) await fs.writeFile(file, '{broken JSON');
    else {
      const receipt = { ...await readJson(file), ...corrupt }; delete receipt.checksum;
      await atomicJson(file, { ...receipt, checksum: hash(receipt) });
    }
    const rebuilt = await child(f); assert.equal(rebuilt.ok, true); assert.equal(rebuilt.archiveDayReads, 4); assert.equal(rebuilt.snapshotHash, original.snapshotHash); assert.equal(rebuilt.metadataHash, original.metadataHash);
    assert.equal((await readJson(file)).schema_version, 1);
  }
});

test('unavailable receipts do not block reading and cache writes never enter the data repository', async t => {
  const f = await fixture(t), directory = path.join(f.config.runtimeRoot, 'integration', 'read-verification');
  await fs.rm(directory, { recursive: true, force: true }); await fs.writeFile(directory, 'Cache directory unavailable');
  const result = await child(f); assert.equal(result.ok, true); assert.equal(result.archiveDayReads, 4);
  const inData = { ...f.config, runtimeRoot: path.join(f.config.dataRoot, '.runtime') };
  await readIntegrationSnapshot(inData);
  assert.equal(await fs.stat(path.join(inData.runtimeRoot, 'integration', 'read-verification')).catch(() => null), null);
});

test('a loaded validator cannot tag its first receipt with source files replaced before the first request', async t => {
  const f = await fixture(t), moduleRoot = path.join(f.root, 'isolated-scripts');
  for (const directory of ['app', 'core', 'shared', 'processing', 'agents', 'features', 'schemas']) {
    await fs.cp(path.join(scriptsRoot, directory), path.join(moduleRoot, directory), { recursive: true, filter: source => !['tests', 'history', 'fixtures', '.local'].includes(path.basename(source)) });
  }
  const loaded = await child(f, 'edit-after-import', moduleRoot);
  assert.equal(loaded.ok, true); assert.equal(loaded.validatorSourcesBeforeFirstRead, 4, 'source identity is captured at module evaluation, not at the first snapshot request');
  const restarted = await child(f, 'snapshot', moduleRoot);
  assert.equal(restarted.ok, true); assert.equal(restarted.archiveDayReads, 4, 'the replacement source identity must rebuild the prior process receipt');
  assert.equal(restarted.snapshotHash, loaded.snapshotHash);
  const cached = await child(f, 'snapshot', moduleRoot);
  assert.equal(cached.archiveDayReads, 2, 'the replacement validator can reuse its own completed verification');
});
