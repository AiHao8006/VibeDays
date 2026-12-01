import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { scriptsRoot, atomicJson } from '../core/common.mjs';
import { checkScriptVersions, readScriptVersionStatus, localScriptVersion } from '../core/script-version.mjs';
import { collectorOnce } from '../core/records/collector.mjs';
import { runMainSync } from '../core/records/main-sync.mjs';
import { machineFingerprint } from '../core/records/identity.mjs';
import { endpointMetadata } from '../core/records/storage.mjs';
import { memoryRecordsRepository } from './helpers/records-remote.mjs';

const repository = 'AiHao8006-AIdiary/AIdiaryScripts';
const oldRevision = '1'.repeat(40), newRevision = '2'.repeat(40), newestRevision = '3'.repeat(40);
const ownId = 'a'.repeat(32), peerId = 'b'.repeat(32);
const version = (revision, recorded_at = '2026-11-26T01:00:00.000Z') => ({ revision, repository, branch: 'main', recorded_at });
const endpoint = (device_id = ownId) => ({ endpoint_id: `d${device_id}-codex-1`, device_id, device_label: 'Synthetic device', platform: 'codex', slot: 1, label: 'Synthetic device_codex_1', writer_id: device_id === ownId ? '01234567-89ab-4cde-8fab-0123456789ab' : '12345678-9abc-4def-8abc-123456789abc', baseline_at: '2026-11-20T00:00:00.000Z', created_at: '2026-11-20T00:00:00.000Z', enabled: true });
const peerPath = `records/${endpoint(peerId).endpoint_id}/metadata.json`;
const peerFiles = (peerVersion = version(newRevision)) => new Map([[peerPath, JSON.stringify({ ...endpointMetadata(endpoint(peerId)), script_version: peerVersion })]]);
const compareLine = async (local, peer) => {
  const order = [oldRevision, newRevision, newestRevision];
  if (local === peer) return 'identical';
  if (!order.includes(local) || !order.includes(peer)) return 'unknown';
  return order.indexOf(local) < order.indexOf(peer) ? 'behind' : 'ahead';
};

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'script-version-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 }));
  const config = { workspaceRoot: root, scriptsRoot: path.join(root, 'scripts'), dataRoot: path.join(root, 'data'), runtimeRoot: path.join(root, 'runtime'), storageVersion: 2, sourceId: 'main', sourceKind: 'codex', sourceLabel: 'Main', writerId: 'writer-main', timezone: 'Asia/Shanghai', dayBoundaryHour: 4, featureModules: [] };
  await fs.mkdir(config.scriptsRoot, { recursive: true });
  return config;
}

test('peer ancestry takes precedence over a newer wall-clock report and warnings survive a fresh status read', async t => {
  const config = await fixture(t);
  const result = await checkScriptVersions(config, { files: peerFiles(version(newRevision, '2026-11-21T01:00:00.000Z')), localVersion: version(oldRevision, '2026-11-26T01:00:00.000Z'), compare: compareLine });
  assert.equal(result.warning, true);
  assert.equal(result.state, 'warning');
  assert.ok(result.required_revisions.includes(newRevision));
  assert.equal(result.update_action, 'update-scripts');
  assert.equal(result.agent_action, 'ask_user_to_update');
  const persisted = await readScriptVersionStatus(config);
  assert.equal(persisted.warning, true);
  assert.ok(persisted.required_revisions.includes(newRevision));
});

test('a warning persists when the peer disappears or the comparison transport is unavailable', async t => {
  const config = await fixture(t);
  await checkScriptVersions(config, { files: peerFiles(), localVersion: version(oldRevision), compare: compareLine });
  for (const files of [new Map(), peerFiles()]) {
    const result = await checkScriptVersions(config, { files, localVersion: version(oldRevision), compare: async () => { throw new Error('Synthetic offline comparison'); } });
    assert.equal(result.warning, true);
    assert.ok(result.required_revisions.includes(newRevision));
  }
  const unavailable = await checkScriptVersions(config, { client: { readTree: async () => { throw new Error('Synthetic network interruption'); } }, head: { sha: 'a'.repeat(40), tree: 'b'.repeat(40) }, localVersion: version(oldRevision), compare: compareLine });
  assert.equal(unavailable.warning, true);
  assert.ok(unavailable.required_revisions.includes(newRevision));
});

test('a failed local state write returns the computed warning and an explicit persistence error', async t => {
  const config = await fixture(t), target = path.join(config.scriptsRoot, '.local', 'script-version', 'status.json');
  const rename = fs.rename;
  let attempted = false, result;
  fs.rename = async (from, to) => {
    if (path.resolve(to) === path.resolve(target)) { attempted = true; throw Object.assign(new Error('Synthetic full device'), { code: 'ENOSPC' }); }
    return rename(from, to);
  };
  try { result = await checkScriptVersions(config, { files: peerFiles(), localVersion: version(oldRevision), compare: compareLine }); }
  finally { fs.rename = rename; }
  assert.equal(attempted, true);
  assert.equal(result.warning, true);
  assert.equal(result.persistence_error, true);
  assert.ok(result.required_revisions.includes(newRevision));
  assert.equal(result.agent_action, 'ask_user_to_update');
});

test('an unverified target is compared again when connectivity returns even if local HEAD is unchanged', async t => {
  const config = await fixture(t);
  let comparisons = 0;
  const first = await checkScriptVersions(config, { files: peerFiles(version(oldRevision)), localVersion: version(newRevision), compare: async () => { comparisons++; return 'unknown'; } });
  assert.equal(first.warning, true);
  const later = await checkScriptVersions(config, { files: peerFiles(version(oldRevision)), localVersion: version(newRevision), compare: async () => { comparisons++; return 'ahead'; } });
  assert.equal(later.warning, false);
  assert.equal(later.state, 'current');
  assert.ok(comparisons >= 2);
});

for (const caughtUp of [newRevision, newestRevision]) test(`warning clears only after local ${caughtUp === newRevision ? 'equals' : 'contains'} the retained peer commit`, async t => {
  const config = await fixture(t);
  await checkScriptVersions(config, { files: peerFiles(), localVersion: version(oldRevision), compare: compareLine });
  const result = await checkScriptVersions(config, { files: new Map(), localVersion: version(caughtUp), compare: compareLine });
  assert.equal(result.warning, false);
  assert.equal(result.state, 'current');
  assert.deepEqual(result.required_revisions, []);
  assert.equal((await readScriptVersionStatus(config)).warning, false);
});

test('an ahead device and a legacy peer without version metadata do not produce an update warning', async t => {
  const config = await fixture(t);
  const files = peerFiles(version(oldRevision));
  files.set(`records/d${'c'.repeat(32)}-codex-1/metadata.json`, JSON.stringify(endpointMetadata(endpoint('c'.repeat(32)))));
  const result = await checkScriptVersions(config, { files, localVersion: version(newestRevision), compare: compareLine });
  assert.equal(result.warning, false);
  assert.equal(result.state, 'current');
});

test('an identical Git commit clears a warning across a repository rename or fork without a remote comparison', async t => {
  const config = await fixture(t);
  const foreignVersion = { ...version(oldRevision), repository: 'synthetic/another-script-repository' };
  let comparisons = 0;
  const result = await checkScriptVersions(config, { files: peerFiles(foreignVersion), localVersion: version(oldRevision), compare: async () => { comparisons++; return 'identical'; } });
  assert.equal(result.warning, false);
  assert.equal(comparisons, 0);
  assert.deepEqual(result.required_versions, []);
  const behind = await checkScriptVersions(config, { files: peerFiles({ ...foreignVersion, revision: newRevision }), localVersion: version(oldRevision), compare: compareLine });
  assert.equal(behind.warning, true);
  const caughtUp = await checkScriptVersions(config, { files: new Map(), localVersion: version(newRevision), compare: compareLine });
  assert.equal(caughtUp.warning, false);
});

test('manifest-managed releases expose their packaged Git revision without a checkout', async t => {
  const config = await fixture(t), released = version(newRevision);
  await atomicJson(path.join(config.scriptsRoot, 'release-manifest.json'), { schema_version: 1, script_version: released, files: [] });
  assert.deepEqual(await localScriptVersion(config), released);
  const result = await checkScriptVersions(config, { files: peerFiles(version(oldRevision)), compare: compareLine });
  assert.equal(result.local_revision, newRevision);
  assert.equal(result.warning, false);
  await atomicJson(path.join(config.scriptsRoot, 'release-manifest.json'), { schema_version: 1, script_version: { ...released, revision: 'invalid' }, files: [] });
  assert.equal(await localScriptVersion(config), null);
});

test('malformed JSON values and coerced fields cannot hide the valid newer peer that follows them', async t => {
  const malformed = ['null', '[]', '0', 'true', '"primitive"', JSON.stringify({ script_version: { ...version(newRevision), repository: [repository] } })];
  for (const text of malformed) {
    const config = await fixture(t);
    const files = new Map([[`records/d${'c'.repeat(32)}-codex-1/metadata.json`, text], ...peerFiles()]);
    const result = await checkScriptVersions(config, { files, localVersion: version(oldRevision), compare: compareLine });
    assert.equal(result.warning, true, text);
    assert.equal(result.code, 'SCRIPT_VERSION_BEHIND', text);
    assert.ok(result.required_revisions.includes(newRevision), text);
    assert.equal(result.check_available, false, text);
  }
});

test('accumulated requirement overflow remains sticky rather than clearing targets that were dropped from the bound', async t => {
  const config = await fixture(t), files = new Map();
  for (let i = 0; i < 512; i++) files.set(`published/script-versions/${i.toString(16).padStart(32, '0')}.json`, JSON.stringify({ schema_version: 1, ...version((i + 100).toString(16).padStart(40, '0')) }));
  const first = await checkScriptVersions(config, { files, localVersion: version(oldRevision), compare: async () => 'diverged' });
  assert.equal(first.warning, true);
  assert.equal(first.required_versions.length, 512);
  const overflow = await checkScriptVersions(config, { files: peerFiles(version('f'.repeat(40))), localVersion: version(oldRevision), compare: async () => 'diverged' });
  assert.equal(overflow.warning, true);
  assert.equal(overflow.requirements_overflow, true);
  assert.ok(overflow.required_versions.length <= 512);
  const later = await checkScriptVersions(config, { files: new Map(), localVersion: version(newestRevision), compare: async () => 'ahead' });
  assert.equal(later.warning, true);
  assert.equal(later.requirements_overflow, true);
  assert.equal((await readScriptVersionStatus(config, { localVersion: version(newestRevision), compare: async () => 'ahead' })).warning, true);
});

test('divergent peer commits remain advisory until a local revision contains every retained requirement', async t => {
  const config = await fixture(t);
  const divergent = 'f'.repeat(40);
  const files = peerFiles(version(divergent));
  let result = await checkScriptVersions(config, { files, localVersion: version(oldRevision), compare: async () => 'diverged' });
  assert.equal(result.warning, true);
  assert.ok(result.required_revisions.includes(divergent));
  result = await checkScriptVersions(config, { files: new Map(), localVersion: version(newestRevision), compare: async () => 'unknown' });
  assert.equal(result.warning, true);
  result = await checkScriptVersions(config, { files: new Map(), localVersion: version('e'.repeat(40)), compare: async () => 'ahead' });
  assert.equal(result.warning, false);
});

test('catching up to one of two independent peer branches cannot clear the other requirement', async t => {
  const config = await fixture(t), left = 'd'.repeat(40), right = 'e'.repeat(40);
  const files = peerFiles(version(left));
  files.set(`published/script-versions/${'c'.repeat(32)}.json`, JSON.stringify({ schema_version: 1, device_id: 'c'.repeat(32), script_version: version(right) }));
  const first = await checkScriptVersions(config, { files, localVersion: version(oldRevision), compare: async () => 'diverged' });
  assert.equal(first.warning, true);
  assert.deepEqual([...first.required_revisions].sort(), [left, right].sort());
  const partiallyUpdated = await checkScriptVersions(config, { files: new Map(), localVersion: version(left), compare: async (local, peer) => local === peer ? 'identical' : 'diverged' });
  assert.equal(partiallyUpdated.warning, true);
  assert.ok(partiallyUpdated.required_revisions.includes(right));
  const merged = await checkScriptVersions(config, { files: new Map(), localVersion: version(newestRevision), compare: async () => 'ahead' });
  assert.equal(merged.warning, false);
});

test('a peer check downloads version metadata without reading another device conversation bodies', async t => {
  const config = await fixture(t), client = memoryRecordsRepository({ ...Object.fromEntries(peerFiles()), [`records/${endpoint(peerId).endpoint_id}/batches/private.jsonl`]: 'Synthetic unowned conversation body' });
  const readFile = client.readFile.bind(client), readBlob = client.readBlob.bind(client), reads = [];
  client.readFile = async (...args) => { reads.push(args[0]); assert.ok(!args[0].includes('/batches/')); return readFile(...args); };
  client.readBlob = async (...args) => { const content = await readBlob(...args); assert.notEqual(content, 'Synthetic unowned conversation body'); reads.push(args[0]); return content; };
  const result = await checkScriptVersions(config, { client, head: await client.getHead(), localVersion: version(oldRevision), compare: compareLine });
  assert.equal(result.warning, true);
  assert.ok(reads.length > 0);
});

test('malformed peer documents and missing local Git evidence cannot erase a retained update requirement', async t => {
  const config = await fixture(t);
  await checkScriptVersions(config, { files: peerFiles(), localVersion: version(oldRevision), compare: compareLine });
  for (const invalid of ['{', JSON.stringify({ script_version: { revision: '../not-a-commit', repository } })]) {
    const result = await checkScriptVersions(config, { files: new Map([[peerPath, invalid]]), localVersion: null, compare: compareLine });
    assert.equal(result.warning, true);
    assert.ok(result.required_revisions.includes(newRevision));
  }
  const noGitConfig = await fixture(t);
  const noGit = await checkScriptVersions(noGitConfig, { files: peerFiles() });
  assert.equal(noGit.warning, true);
  assert.equal(noGit.code, 'SCRIPT_VERSION_UNVERIFIED');
  assert.ok(noGit.required_revisions.includes(newRevision));
  const noEvidence = await checkScriptVersions(await fixture(t), { files: new Map() });
  assert.equal(noEvidence.state, 'unknown');
});

test('collector uploads while behind and publishes its exact revision even on an otherwise idle round', async t => {
  const config = await fixture(t), own = { ...endpoint(), recordRoot: path.join(config.workspaceRoot, 'source') };
  config.records = { enabled: true, repository: 'example/diary', endpoints: [own] };
  await atomicJson(path.join(config.scriptsRoot, '.local', 'records', 'device.json'), { schema_version: 1, id: ownId, label: 'Synthetic device', machine_fingerprint: await machineFingerprint(), last_slots: {} });
  const client = memoryRecordsRepository(Object.fromEntries(peerFiles()));
  const scriptVersionOptions = { localVersion: version(oldRevision), compare: compareLine };
  const collect = async () => ({ messages: [{ id: 'prompt-1', sessionId: 'session-1', role: 'user', timestamp: '2026-11-25T10:00:00.000Z', text: 'Synthetic genuine user prompt.' }] });
  const first = await collectorOnce(config, { client, collect, scriptVersionOptions });
  assert.equal(first.state, 'completed');
  assert.equal(first.pending, false);
  assert.equal(first.model_called, false);
  assert.equal(first.endpoints[0].uploaded, 1);
  assert.equal(first.script_version.warning, true);
  const metadataPath = `records/${own.endpoint_id}/metadata.json`;
  assert.equal(JSON.parse(client.get(metadataPath)).script_version.revision, oldRevision);
  assert.ok(client.commits.every(commit => commit.files.every(file => file.path.startsWith(`records/${own.endpoint_id}/`))));
  const offline = await collectorOnce(config, { client, collect, scriptVersionOptions: { localVersion: version(oldRevision), compare: async () => { throw new Error('Synthetic comparison service unavailable'); } } });
  assert.equal(offline.state, 'completed');
  assert.equal(offline.pending, false);
  assert.equal(offline.script_version.warning, true);
  const before = client.commits.length;
  const caughtUp = await collectorOnce(config, { client, collect, scriptVersionOptions: { localVersion: version(newRevision), compare: compareLine } });
  assert.equal(caughtUp.state, 'completed');
  assert.equal(caughtUp.endpoints[0].uploaded, 0);
  assert.equal(caughtUp.script_version.warning, false);
  assert.equal(JSON.parse(client.get(metadataPath)).script_version.revision, newRevision);
  assert.equal(client.commits.length, before + 1);
  assert.deepEqual(client.commits.at(-1).files.map(file => file.path), [metadataPath]);
});

test('collector state-write failure preserves its newly observed warning over stale current disk status', async t => {
  const config = await fixture(t), own = { ...endpoint(), recordRoot: path.join(config.workspaceRoot, 'source') };
  config.records = { enabled: true, repository: 'example/diary', endpoints: [own] };
  await atomicJson(path.join(config.scriptsRoot, '.local', 'records', 'device.json'), { schema_version: 1, id: ownId, label: 'Synthetic device', machine_fingerprint: await machineFingerprint(), last_slots: {} });
  const scriptVersionOptions = { localVersion: version(oldRevision), compare: compareLine };
  assert.equal((await checkScriptVersions(config, { files: new Map(), ...scriptVersionOptions })).warning, false);
  const client = memoryRecordsRepository(Object.fromEntries(peerFiles()));
  const target = path.join(config.scriptsRoot, '.local', 'script-version', 'status.json'), rename = fs.rename;
  let result;
  fs.rename = async (from, to) => {
    if (path.resolve(to) === path.resolve(target)) throw Object.assign(new Error('Synthetic full device'), { code: 'ENOSPC' });
    return rename(from, to);
  };
  try { result = await collectorOnce(config, { client, collect: async () => ({ messages: [] }), scriptVersionOptions }); }
  finally { fs.rename = rename; }
  assert.equal(result.state, 'completed');
  assert.equal(result.pending, false);
  assert.equal(result.script_version.warning, true);
  assert.equal(result.script_version.persistence_error, true);
  assert.ok(result.script_version.required_revisions.includes(newRevision));
  const stillVisible = await readScriptVersionStatus(config, scriptVersionOptions);
  assert.equal(stillVisible.warning, true);
  assert.ok(stillVisible.required_revisions.includes(newRevision));
  client.put(peerPath, undefined);
  const retried = await collectorOnce(config, { client, collect: async () => ({ messages: [] }), scriptVersionOptions });
  assert.equal(retried.state, 'completed');
  assert.equal(retried.script_version.warning, true);
  assert.ok(retried.script_version.required_revisions.includes(newRevision));
  assert.ok(JSON.parse(await fs.readFile(target, 'utf8')).required_revisions.includes(newRevision));
  const updated = await collectorOnce(config, { client, collect: async () => ({ messages: [] }), scriptVersionOptions: { localVersion: version(newRevision), compare: compareLine } });
  assert.equal(updated.script_version.warning, false);
  assert.ok(updated.script_version.contained_revisions.includes(newRevision));
});

test('a main device without record endpoints publishes its version and warns without changing sync success', async t => {
  const config = await fixture(t);
  const client = memoryRecordsRepository(Object.fromEntries(peerFiles()));
  const result = await runMainSync(config, { client, scriptVersionOptions: { localVersion: version(oldRevision), compare: compareLine } });
  assert.equal(result.state, 'synced');
  assert.equal(result.pending, false);
  assert.equal(result.script_version.warning, true);
  const reports = [...client.snapshot()].filter(([name]) => /^published\/script-versions\/[a-f0-9]{32}\.json$/.test(name));
  assert.equal(reports.length, 1);
  const report = JSON.parse(reports[0][1]);
  assert.equal((report.script_version || report).revision, oldRevision);
  assert.ok(client.commits.every(commit => commit.files.every(file => !file.path.startsWith('records/'))));
});

test('main failures before the first remote snapshot still return the persisted local warning', async t => {
  for (const failureAt of ['getRepository', 'getHead']) {
    const config = await fixture(t);
    const scriptVersionOptions = { localVersion: version(oldRevision), compare: compareLine };
    await checkScriptVersions(config, { files: peerFiles(), ...scriptVersionOptions });
    const client = memoryRecordsRepository();
    client[failureAt] = async () => { throw Object.assign(new Error('Synthetic offline GitHub'), { code: 'GITHUB_API_FAILED' }); };
    const result = await runMainSync(config, { client, scriptVersionOptions });
    assert.equal(result.state, 'failed', failureAt);
    assert.equal(result.script_version.warning, true, failureAt);
    assert.ok(result.script_version.required_revisions.includes(newRevision), failureAt);
  }
});

test('stale local main caches cannot overwrite, delete, or resurrect another device version report', async t => {
  const config = await fixture(t), reportPath = `published/script-versions/${peerId}.json`;
  const initial = JSON.stringify({ schema_version: 1, device_id: peerId, ...version(newRevision) });
  const client = memoryRecordsRepository({ [reportPath]: initial });
  const options = { client, scriptVersionOptions: { localVersion: version(oldRevision), compare: compareLine } };
  assert.equal((await runMainSync(config, options)).state, 'synced');
  const reportFile = path.join(config.dataRoot, reportPath);
  await fs.rm(reportFile);
  const advanced = JSON.stringify({ schema_version: 1, device_id: peerId, ...version(newestRevision) });
  client.put(reportPath, advanced);
  const retained = await runMainSync(config, options);
  assert.equal(retained.state, 'synced');
  assert.equal(client.get(reportPath), advanced);
  assert.equal(await fs.readFile(reportFile, 'utf8'), advanced);
  await fs.writeFile(reportFile, initial);
  assert.equal((await runMainSync(config, options)).state, 'synced');
  assert.equal(client.get(reportPath), advanced);
  client.put(reportPath, undefined);
  assert.equal((await runMainSync(config, options)).state, 'synced');
  assert.equal(client.get(reportPath), undefined);
  assert.equal(await fs.stat(reportFile).catch(() => null), null);
  assert.ok(client.commits.every(commit => commit.files.every(file => file.path !== reportPath)));
});

test('actual local Git ancestry detects a behind checkout and status clears after checkout reaches the peer commit', async t => {
  const config = await fixture(t), emptyGlobal = path.join(config.workspaceRoot, 'git-test.config');
  await fs.writeFile(emptyGlobal, '');
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: emptyGlobal, GIT_TERMINAL_PROMPT: '0' };
  for (const name of Object.keys(env)) if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|CONFIG_PARAMETERS|CONFIG_COUNT)$/.test(name) || /^GIT_CONFIG_(KEY|VALUE)_/.test(name) || /^GIT_TRACE/.test(name)) delete env[name];
  const git = args => new Promise((resolve, reject) => {
    const child = spawn(process.env.AIDIARY_GIT_EXECUTABLE || 'git', ['-c', `safe.directory=${config.scriptsRoot.replaceAll('\\', '/')}`, '-c', 'user.name=Synthetic version tests', '-c', 'user.email=version-tests@localhost', '-c', 'commit.gpgSign=false', '-c', `core.hooksPath=${path.join(config.workspaceRoot, 'no-hooks')}`, ...args], { cwd: config.scriptsRoot, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => stdout += chunk);
    child.stderr.on('data', chunk => stderr += chunk);
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(stdout.trim()) : reject(new Error(`Synthetic Git ${args[0]} failed: ${stderr}`)));
  });
  await git(['init', '--initial-branch=main']);
  await git(['remote', 'add', 'origin', `https://github.com/${repository}.git`]);
  await fs.writeFile(path.join(config.scriptsRoot, '.gitignore'), '.local/\n');
  await fs.writeFile(path.join(config.scriptsRoot, 'agent.mjs'), '// Synthetic initial script\n');
  await git(['add', '.']);
  await git(['commit', '-m', 'Synthetic initial scripts']);
  const initial = await git(['rev-parse', 'HEAD']);
  await fs.writeFile(path.join(config.scriptsRoot, 'agent.mjs'), '// Synthetic updated script\n');
  await git(['add', 'agent.mjs']);
  await git(['commit', '-m', 'Synthetic updated scripts']);
  const next = await git(['rev-parse', 'HEAD']);
  await git(['checkout', '--detach', initial]);
  const local = await localScriptVersion(config);
  assert.equal(local.revision, initial);
  assert.equal(local.repository, repository);
  assert.equal(local.branch, 'detached');
  const behind = await checkScriptVersions(config, { files: peerFiles(version(next)), allowNetwork: false });
  assert.equal(behind.warning, true);
  assert.equal(behind.code, 'SCRIPT_VERSION_BEHIND');
  assert.deepEqual(behind.required_revisions, [next]);
  await git(['checkout', 'main']);
  const updated = await readScriptVersionStatus(config);
  assert.equal(updated.warning, false);
  assert.equal(updated.local_revision, next);
  const ahead = await checkScriptVersions(config, { files: peerFiles(version(initial)), allowNetwork: false });
  assert.equal(ahead.warning, false);
  assert.equal(ahead.state, 'current');
});
