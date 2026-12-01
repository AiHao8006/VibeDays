import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot, workspaceRoot, atomicJson, hash, readJson, DAY_BOUNDARY_VERSION } from '../core/common.mjs';
import { runMainSync, acquireRemoteIntegrationLease } from '../core/records/main-sync.mjs';
import { mergeThreeWay } from '../core/records/three-way.mjs';
import { recordsFixture as fixture, memoryRecordsRepository as repository } from './helpers/records-remote.mjs';
import { publishSource } from '../core/source-packet.mjs';
import { createGitHubClient } from '../core/records/github-client.mjs';
import { blobHash, walkData } from '../core/records/archive.mjs';
import { packet } from './helpers/onboarding-repository.mjs';

const encode = value => JSON.stringify(value, null, 2) + '\n';
const protocol = encode({ schema_version: 2, application: 'vibedays', epoch: 1, maintenance: { active: false } });
const preferences = { schema_version: 1, uiLanguage: 'en', field_versions: {} };
const prefsFile = config => path.join(config.dataRoot, 'user-behavior', 'preferences.json');

async function publicationFixture(t) {
  const config = await fixture(t);
  await publishSource(config, packet(config));
  const files = await walkData(config, config.dataRoot), client = repository(Object.fromEntries(files));
  const relative = `published/sources/${config.sourceId}/active.json`;
  return { config, client, relative, file: path.join(config.dataRoot, relative), original: client.get(relative), files };
}

for (const formatting of ['CRLF', 'key order']) test(`a first pull accepts equal published JSON with different ${formatting} without inventing a publication conflict`, async t => {
  const f = await publicationFixture(t), value = JSON.parse(f.original);
  const local = formatting === 'CRLF' ? f.original.replaceAll('\n', '\r\n') : JSON.stringify(Object.fromEntries(Object.entries(value).reverse()));
  await fs.writeFile(f.file, local);
  await assert.rejects(fs.stat(path.join(f.config.runtimeRoot, 'sync', 'records-base.json')), { code: 'ENOENT' });
  const result = await runMainSync(f.config, { client: f.client, pullOnly: true });
  assert.equal(result.state, 'synced'); assert.equal(result.pending, false); assert.equal(f.client.commits.length, 0);
  assert.equal(await fs.readFile(f.file, 'utf8'), f.original, 'the accepted remote bytes remain authoritative');
  assert.deepEqual(await fs.readdir(path.join(f.config.runtimeRoot, 'conflicts')).catch(() => []), []);
});

test('different published versions still preserve both exact variants for agent review', async t => {
  const f = await publicationFixture(t), local = encode({ ...JSON.parse(f.original), version: 'packet-different-version' });
  await fs.writeFile(f.file, local);
  const result = await runMainSync(f.config, { client: f.client, pullOnly: true });
  assert.equal(result.code, 'SYNC_PUBLICATION_CONFLICT'); assert.equal(result.agent_required, true); assert.equal(f.client.commits.length, 0);
  const conflict = await readJson(path.join(f.config.runtimeRoot, 'conflicts', result.conflict_id + '.json'));
  assert.equal(conflict.path, f.relative); assert.equal(conflict.base, null); assert.equal(conflict.local, local); assert.equal(conflict.remote, f.original);
  assert.equal(await fs.readFile(f.file, 'utf8'), local);
});

for (const difference of ['text', 'array order']) test(`published JSON ${difference} differences remain genuine conflicts`, async t => {
  const f = await publicationFixture(t), relative = [...f.files.keys()].find(name => name.endsWith('/days/2026-10-01.json'));
  const local = JSON.parse(f.files.get(relative)), remote = structuredClone(local);
  if (difference === 'text') { local.projects[0].brief = 'First line\r\nSecond line'; remote.projects[0].brief = 'First line\nSecond line'; }
  else { local.projects[0].work = ['First fact', 'Second fact']; remote.projects[0].work = ['Second fact', 'First fact']; }
  const localText = encode(local), remoteText = encode(remote);
  await fs.writeFile(path.join(f.config.dataRoot, relative), localText); f.client.put(relative, remoteText);
  const result = await runMainSync(f.config, { client: f.client, pullOnly: true });
  assert.equal(result.code, 'SYNC_PUBLICATION_CONFLICT'); assert.equal(f.client.commits.length, 0);
  const conflict = await readJson(path.join(f.config.runtimeRoot, 'conflicts', result.conflict_id + '.json'));
  assert.equal(conflict.path, relative); assert.equal(conflict.local, localText); assert.equal(conflict.remote, remoteText);
});

for (const changedBy of ['remote', 'local']) test(`a baseline distinguishes ${changedBy} publication changes from formatting alone`, async t => {
  const f = await publicationFixture(t);
  assert.equal((await runMainSync(f.config, { client: f.client, pullOnly: true })).state, 'synced');
  const changed = encode({ ...JSON.parse(f.original), published_at: '2026-11-22T06:00:00.000Z' });
  if (changedBy === 'remote') { await fs.writeFile(f.file, f.original.replaceAll('\n', '\r\n')); f.client.put(f.relative, changed); }
  else { await fs.writeFile(f.file, changed); f.client.put(f.relative, JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(f.original)).reverse()))); }
  const result = await runMainSync(f.config, { client: f.client, pullOnly: true });
  assert.equal(result.state, 'synced'); assert.equal(f.client.commits.length, 0); assert.equal(await fs.readFile(f.file, 'utf8'), changed);
  if (changedBy === 'local') {
    assert.equal((await runMainSync(f.config, { client: f.client })).state, 'synced');
    assert.equal(f.client.commits.length, 1); assert.equal(f.client.get(f.relative), changed);
  }
});

for (const relative of ['unattributed/unknown.json', 'published/unknown.jsonl']) test(`formatting tolerance does not extend to ${relative}`, async t => {
  const config = await fixture(t), remote = '{"value":1}\n', local = '{ "value": 1 }\r\n', client = repository({ [relative]: remote });
  const file = path.join(config.dataRoot, relative); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, local);
  const result = await runMainSync(config, { client, pullOnly: true });
  assert.equal(result.code, 'SYNC_PUBLICATION_CONFLICT'); assert.equal(client.commits.length, 0);
});

test('main sync merges independent preference fields against the real baseline and never uploads raw paths', async t => {
  const config = await fixture(t), rawPath = 'records/unowned/batches/original.txt', client = repository({ [rawPath]: 'unowned remote text' });
  assert.equal((await runMainSync(config, { client, pullOnly: true })).state, 'synced');
  await atomicJson(prefsFile(config), { ...preferences, uiLanguage: 'zh' });
  client.put('user-behavior/preferences.json', encode({ ...preferences, visualScheme: 'canvas' }));
  const result = await runMainSync(config, { client });
  assert.equal(result.state, 'synced'); assert.equal(result.pending, false);
  const saved = JSON.parse(client.get('user-behavior/preferences.json'));
  assert.equal(saved.uiLanguage, 'zh'); assert.equal(saved.visualScheme, 'canvas'); assert.equal(client.get(rawPath), 'unowned remote text');
  assert.ok(client.commits.every(commit => commit.files.every(file => !file.path.startsWith('records/'))));
});

test('same-field human conflicts preserve both variants in an agent review artifact without uploading', async t => {
  const config = await fixture(t), client = repository(); await runMainSync(config, { client, pullOnly: true });
  await atomicJson(prefsFile(config), { ...preferences, uiLanguage: 'zh' });
  client.put('user-behavior/preferences.json', encode({ ...preferences, uiLanguage: 'auto' }));
  const result = await runMainSync(config, { client });
  assert.equal(result.code, 'SYNC_USER_CONFLICT'); assert.equal(result.agent_required, true); assert.equal(client.commits.length, 0);
  assert.equal((await readJson(prefsFile(config))).uiLanguage, 'zh'); assert.equal(JSON.parse(client.get('user-behavior/preferences.json')).uiLanguage, 'auto');
  const artifact = await readJson(path.join(config.runtimeRoot, 'conflicts', result.conflict_id + '.json'));
  assert.equal(JSON.parse(artifact.local).uiLanguage, 'zh'); assert.equal(JSON.parse(artifact.remote).uiLanguage, 'auto');
});

test('a human edit after the initial local snapshot survives candidate validation and is included in the merge', async t => {
  const config = await fixture(t), client = repository(); await runMainSync(config, { client, pullOnly: true });
  client.put('user-behavior/preferences.json', encode({ ...preferences, visualScheme: 'canvas' }));
  const rename = fs.rename; let edited = false;
  fs.rename = async (from, to) => {
    const result = await rename(from, to);
    if (!edited && String(to).includes(path.join('sync', 'revisions')) && String(to).endsWith(path.join('user-behavior', 'preferences.json'))) {
      edited = true; await atomicJson(prefsFile(config), { ...preferences, uiLanguage: 'zh' });
    }
    return result;
  };
  let result;
  try { result = await runMainSync(config, { client }); } finally { fs.rename = rename; }
  assert.equal(edited, true); assert.equal(result.state, 'synced');
  const saved = JSON.parse(client.get('user-behavior/preferences.json')); assert.equal(saved.uiLanguage, 'zh'); assert.equal(saved.visualScheme, 'canvas');
});

test('an edit made during upload remains pending and the next model-free transfer completes it', async t => {
  const config = await fixture(t), client = repository(); await runMainSync(config, { client, pullOnly: true });
  await atomicJson(prefsFile(config), { ...preferences, uiLanguage: 'zh' });
  client.beforeCommit = async () => { client.beforeCommit = null; await atomicJson(prefsFile(config), { ...preferences, uiLanguage: 'zh', visualScheme: 'canvas' }); };
  const pending = await runMainSync(config, { client });
  assert.equal(pending.pending_user_data, true); assert.equal(pending.state, 'pending');
  assert.equal((await readJson(prefsFile(config))).visualScheme, 'canvas');
  const completed = await runMainSync(config, { client }); assert.equal(completed.state, 'synced'); assert.equal(JSON.parse(client.get('user-behavior/preferences.json')).visualScheme, 'canvas');
});

test('a lost acknowledgement is verified against actual remote bytes and does not create duplicate publication commits', async t => {
  const config = await fixture(t), client = repository(); await runMainSync(config, { client, pullOnly: true });
  await atomicJson(prefsFile(config), { ...preferences, uiLanguage: 'zh' }); client.loseAcknowledgement = true;
  const result = await runMainSync(config, { client }); assert.equal(result.state, 'synced'); assert.equal(client.commits.length, 1);
});

test('source version bodies and their active pointer become remote-visible in one atomic publication', async t => {
  const config = await fixture(t), client = repository(); await runMainSync(config, { client, pullOnly: true });
  const row = { project_id: 'alpha', project_name: 'Alpha', brief: 'Implemented the publisher.', work: ['Published the complete candidate.'], results: [], blockers: [], next_steps: [], source_refs: ['session'] };
  const day = { schema_version: 1, source_id: config.sourceId, date: '2026-11-01', timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION, input_hash: hash('day'), generated_at: '2026-11-01T12:00:00.000Z', model: 'gpt-6-luna', reasoning_effort: 'high', provisional: false, coverage: { status: 'complete' }, projects: [row] };
  await publishSource(config, { protocol_version: 1, source: { source_id: config.sourceId, writer_id: config.writerId, kind: 'codex', label: 'Main', timezone: 'Asia/Shanghai', day_boundary_hour: 4 }, projects: [{ id: 'alpha', name: 'Alpha', paths: [] }], days: [day], display: { protocol_version: 1, source_id: config.sourceId, timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION, projects: [{ project_id: 'alpha', kind: 'unknown' }], anchors: {} } });
  const result = await runMainSync(config, { client }); assert.equal(result.state, 'synced'); assert.equal(client.commits.length, 1);
  const paths = client.commits[0].files.map(file => file.path); assert.ok(paths.includes('published/sources/main/active.json')); assert.ok(paths.some(file => file.endsWith('/days/2026-11-01.json')));
});

test('a shared lease blocks another frontend and an expired owner cannot publish or release the replacement reservation', async t => {
  const first = await fixture(t, 'lease-first'), second = await fixture(t, 'lease-second'), client = repository(); let now = 1000;
  const lease = await acquireRemoteIntegrationLease(first, { client, now: () => now, ttlMs: 10000 });
  t.after(() => lease.release());
  await assert.rejects(acquireRemoteIntegrationLease(second, { client, now: () => now, ttlMs: 10000 }), { code: 'INTEGRATION_REMOTE_BUSY' });
  now = 12000;
  await assert.rejects(lease.assertCurrent(), { code: 'INTEGRATION_LEASE_LOST' });
  const replacement = await acquireRemoteIntegrationLease(second, { client, now: () => now, ttlMs: 10000 }); t.after(() => replacement.release());
  await lease.release(); assert.equal(JSON.parse(client.get('published/leases/integration.json')).lease_id, replacement.id); await replacement.assertCurrent();
});

test('a delayed heartbeat cannot revive an expired reservation even if the wall clock later moves back', async t => {
  const config = await fixture(t, 'lease-expired-heartbeat'), client = repository(); let now = 1000;
  const lease = await acquireRemoteIntegrationLease(config, { client, now: () => now, ttlMs: 3000 }); t.after(() => lease.release());
  now = 5000;
  await new Promise(resolve => setTimeout(resolve, 1150));
  assert.equal(client.commits.length, 1, 'the delayed heartbeat cannot renew an expired owner');
  assert.equal(JSON.parse(client.get('published/leases/integration.json')).expires_at, 4000);
  await assert.rejects(lease.assertCurrent(), { code: 'INTEGRATION_LEASE_LOST' });
  now = 1100;
  await assert.rejects(lease.assertCurrent(), { code: 'INTEGRATION_LEASE_LOST' });
});

test('renewal which expires while its Git objects are prepared cannot update the reservation ref', async t => {
  const config = await fixture(t, 'lease-renewal-expiry'), client = repository(); let now = 1000;
  const lease = await acquireRemoteIntegrationLease(config, { client, now: () => now, ttlMs: 3000 }); t.after(() => lease.release());
  const base = await client.getHead(), expected = client.snapshot();
  client.beforeCommit = async ({ files }) => { if (files.some(file => file.path === 'published/leases/integration.json')) now = 5000; };
  await assert.rejects(lease.commitFiles(client, { base, files: [{ path: 'user-behavior/preferences.json', content: encode({ ...preferences, uiLanguage: 'zh' }) }] }, expected), { code: 'INTEGRATION_LEASE_LOST' });
  assert.equal(client.commits.length, 1);
  assert.equal(JSON.parse(client.get('user-behavior/preferences.json')).uiLanguage, 'en');
});

test('publication tolerates its own renewal advancing the branch during a slow snapshot and preserves unrelated uploads', async t => {
  const config = await fixture(t, 'lease-publication'), client = repository();
  const lease = await acquireRemoteIntegrationLease(config, { client }); t.after(() => lease.release());
  await runMainSync(config, { client, pullOnly: true });
  await atomicJson(prefsFile(config), { ...preferences, uiLanguage: 'zh' });
  let changed = false, pulls = 0;
  const result = await runMainSync(config, { client, operation: 'refresh', onProgress: async progress => {
    if (progress.phase === 'pulling') pulls++;
    if (progress.phase === 'applying_remote' && !changed) {
      changed = true;
      const reservation = JSON.parse(client.get('published/leases/integration.json'));
      client.put('published/leases/integration.json', encode({ ...reservation, expires_at: reservation.expires_at + 1000 }));
      client.put('unattributed/concurrent.json', encode({ preserved: true }));
    }
  } });
  assert.equal(result.state, 'synced'); assert.equal(result.pending, false);
  assert.equal(pulls, 1, 'a heartbeat alone must not force a full snapshot retry');
  assert.equal(JSON.parse(client.get('user-behavior/preferences.json')).uiLanguage, 'zh');
  assert.deepEqual(JSON.parse(client.get('unattributed/concurrent.json')), { preserved: true });
  assert.deepEqual(await readJson(path.join(config.dataRoot, 'unattributed/concurrent.json')), { preserved: true });
  assert.equal(client.commits.filter(commit => commit.message === 'Synchronize published diaries and human data').length, 1);
  await lease.assertCurrent();
  const repeated = await runMainSync(config, { client, operation: 'refresh' });
  assert.equal(repeated.state, 'synced');
  assert.deepEqual(JSON.parse(client.get('unattributed/concurrent.json')), { preserved: true }, 'the next run must not mistake a remote addition for a local deletion');
});

test('serialized publication still preserves a real same-field remote edit for agent resolution', async t => {
  const config = await fixture(t, 'lease-real-conflict'), client = repository();
  const lease = await acquireRemoteIntegrationLease(config, { client }); t.after(() => lease.release());
  await runMainSync(config, { client, pullOnly: true });
  await atomicJson(prefsFile(config), { ...preferences, uiLanguage: 'zh' });
  let changed = false;
  const result = await runMainSync(config, { client, operation: 'refresh', onProgress: async progress => {
    if (progress.phase === 'applying_remote' && !changed) {
      changed = true;
      client.put('user-behavior/preferences.json', encode({ ...preferences, uiLanguage: 'ja' }));
    }
  } });
  assert.equal(result.state, 'failed'); assert.equal(result.code, 'SYNC_USER_CONFLICT'); assert.equal(result.agent_required, true);
  assert.equal((await readJson(prefsFile(config))).uiLanguage, 'zh');
  assert.equal(JSON.parse(client.get('user-behavior/preferences.json')).uiLanguage, 'ja');
  assert.equal(client.commits.filter(commit => commit.message === 'Synchronize published diaries and human data').length, 0);
  assert.ok(result.conflict_id);
});

test('a heartbeat due during the final publication waits rather than racing its ref update', async t => {
  const config = await fixture(t, 'lease-write-gate'), client = repository();
  const lease = await acquireRemoteIntegrationLease(config, { client, ttlMs: 6000 }); t.after(() => lease.release());
  const base = await client.getHead(), expected = client.snapshot();
  const files = [{ path: 'user-behavior/preferences.json', content: encode({ ...preferences, uiLanguage: 'zh' }) }];
  client.beforeCommit = async ({ files: pending }) => {
    if (!pending.some(file => file.path === files[0].path)) return;
    const before = client.commits.length;
    await new Promise(resolve => setTimeout(resolve, 2250));
    assert.equal(client.commits.length, before, 'renewal may queue but cannot write ahead of publication');
  };
  await lease.commitFiles(client, { base, files, message: 'Test a slow final ref update' }, expected);
  assert.equal(JSON.parse(client.get(files[0].path)).uiLanguage, 'zh');
  assert.equal(client.commits.filter(commit => commit.message === 'Test a slow final ref update').length, 1);
});

test('three-way records with business content never use a newer timestamp to swallow a same-field conflict', () => {
  const stamp = { updated_at: '2026-11-01T12:00:00.000Z', updated_by: 'writer', change_id: 'first' };
  const before = { ...stamp, text: 'before' }, ours = { ...before, text: 'ours', change_id: 'second' }, theirs = { ...before, text: 'theirs', updated_at: '2026-11-01T12:01:00.000Z', change_id: 'third' };
  assert.throws(() => mergeThreeWay(before, ours, theirs), { code: 'SYNC_USER_CONFLICT' });
});

test('large reused and novel publication bodies each remain one complete ref update', async () => {
  const body = 'a'.repeat(9 * 1024 * 1024), sha = blobHash(body), calls = [];
  const run = async (args, input) => {
    const route = args[args.indexOf('--method') + 2], method = args[args.indexOf('--method') + 1]; calls.push({ route, method, input });
    if (route.includes('git/trees/') && method === 'GET') return { tree: [{ path: 'published/old-body.json', type: 'blob', mode: '100644', sha, size: Buffer.byteLength(body) }], truncated: false };
    if (route.includes('git/ref/heads/')) return { object: { sha: 'a'.repeat(40) } };
    if (route.endsWith('/git/blobs')) return { sha };
    if (route.endsWith('/git/trees')) return { sha: 'tree-next' };
    if (route.endsWith('/git/commits')) return { sha: 'b'.repeat(40) };
    return {};
  };
  const client = createGitHubClient({ scriptsRoot, records: { repository: 'synthetic/private' } }, { run, allowedPaths: ['published/'] });
  await client.readTree('old-tree');
  await client.commitFiles({ base: { sha: 'a'.repeat(40), tree: 'old-tree' }, files: [{ path: 'published/new-body.json', content: body }, { path: 'published/new-active.json', content: '{}' }] });
  assert.equal(calls.filter(call => call.method === 'PATCH').length, 1);
  const tree = calls.find(call => call.route.endsWith('/git/trees') && call.method === 'POST').input.tree;
  assert.equal(tree[0].sha, sha); assert.equal(tree[0].content, undefined); assert.equal(calls.at(-1).input.force, false);
  const before = calls.length, fresh = createGitHubClient({ scriptsRoot, records: { repository: 'synthetic/private' } }, { run, allowedPaths: ['published/'] });
  await fresh.commitFiles({ base: { sha: 'a'.repeat(40), tree: 'old-tree' }, files: [{ path: 'published/new-novel-body.json', content: body }] });
  const novelCalls=calls.slice(before);
  assert.equal(novelCalls.filter(call=>call.route.endsWith('/git/blobs')).length,1);
  assert.equal(novelCalls.filter(call=>call.method==='PATCH').length,1,'preparation does not expose half a publication');
});

test('a reservation which expires while Git objects are prepared cannot update the published branch', async () => {
  const methods = [], base = { sha: 'a'.repeat(40), tree: 'old-tree' };
  const client = createGitHubClient({ scriptsRoot, records: { repository: 'synthetic/private' } }, { allowedPaths: ['published/'], run: async args => {
    const method = args[args.indexOf('--method') + 1]; methods.push(method);
    return method === 'GET' ? { object: { sha: base.sha } } : { sha: 'b'.repeat(40) };
  } });
  let checked = false;
  await assert.rejects(client.commitFiles({ base, files: [{ path: 'published/test.json', content: '{}' }], beforeRefUpdate: async () => {
    checked = true; assert.equal(methods.filter(method => method === 'POST').length, 2);
    throw Object.assign(new Error('reservation expired'), { code: 'INTEGRATION_LEASE_LOST' });
  } }), { code: 'INTEGRATION_LEASE_LOST' });
  assert.equal(checked, true); assert.equal(methods.includes('PATCH'), false);
});
