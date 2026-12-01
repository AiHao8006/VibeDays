import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runSync, readRemoteSnapshot, getSyncStatus, makeGit, runGitProcess } from '../core/sync.mjs';
import { atomicJson, inside, acquireLock, hash, DAY_BOUNDARY_VERSION } from '../core/common.mjs';
import { publishSource } from '../core/source-packet.mjs';
import { collectIntegrationInput, organizeIntegration, publishIntegration, captureIntegration, validateIntegrationTree } from '../core/integration.mjs';
import { fixtureIntegrationReview } from './helpers/integration-review.mjs';

import { scriptsRoot, workspaceRoot, fixturesRoot, git, fixture, encode, canonical, snapshot, validateTree, options, fixtureIntegrationInput, integrationSnapshot, validateFixtureIntegration, integrationOptions } from './helpers/sync.mjs';

test('three independent sources upload, each downloads all sources, and repeated upload creates no extra commit', async t => {
  const fixtureState = await fixture(t);
  const clients = await Promise.all(['codex-windows', 'codex-linux', 'cursor-workstation'].map(id => fixtureState.config(id)));
  for (const client of clients) {
    const status = await runSync(client, options(client)); assert.equal(status.state, 'synced', JSON.stringify(status)); assert.equal(status.pending, false);
    assert.equal(await git(fixtureState.remote, ['log', '-1', '--format=%an|%ae|%cn|%ce', 'main'], fixtureState.root), 'VibeDays Sync|sync@vibedays.local|VibeDays Sync|sync@vibedays.local');
  }
  assert.equal(await fixtureState.count(), '4');
  const before = await fixtureState.head();
  for (const client of clients) {
    const status = await runSync(client, options(client)); assert.equal(status.state, 'synced', JSON.stringify(status));
    const cache = await readRemoteSnapshot(client);
    assert.deepEqual((await fs.readdir(path.join(cache.root, 'sources'))).sort(), clients.map(client => client.sourceId).sort());
    assert.equal(await fs.readFile(path.join(cache.root, 'README.md'), 'utf8'), 'Test data repository\n');
    assert.equal(await fs.stat(path.join(client.dataRoot, 'sources')).catch(() => null), null, 'fetch does not modify the user data checkout');
  }
  assert.equal(await fixtureState.head(), before); assert.equal(await fixtureState.count(), '4');
});

test('simultaneous source pushes retry against the latest remote without overwriting another source', async t => {
  const f = await fixture(t), [first, second, third] = await Promise.all(['codex-a', 'codex-b', 'cursor-c'].map(id => f.config(id)));
  let firstAttempt = true;
  let concurrentStatuses = [];
  const concurrentPushErrors = [];
  const runProcess = async (...args) => {
    const result = await runGitProcess(...args);
    if (args[1].includes('push') && result.code) concurrentPushErrors.push(result.stderr);
    return result;
  };
  const firstStatus = await runSync(first, options(first, { beforePush: async ({ attempt }) => {
    if (attempt !== 0 || !firstAttempt) return; firstAttempt = false;
    const results = await Promise.all([runSync(second, options(second, {runProcess})), runSync(third, options(third, {runProcess}))]);
    concurrentStatuses = results;
    for (const result of results) assert.equal(result.state, 'synced');
  } }));
  assert.equal(firstStatus.state, 'synced', JSON.stringify({firstStatus,concurrentStatuses,concurrentPushErrors})); assert.equal(await f.count(), '4');
  const root = (await readRemoteSnapshot(first)).root;
  assert.deepEqual((await fs.readdir(path.join(root, 'sources'))).sort(), ['codex-a', 'codex-b', 'cursor-c']);
  for (const client of [first, second, third]) assert.equal(JSON.parse(await fs.readFile(path.join(root, 'sources', client.sourceId, 'source.json'), 'utf8')).writer_id, client.writerId);
});

test('an offline attempt retains the last verified read pointer and a pending upload', async t => {
  const f = await fixture(t), config = await f.config('codex-offline');
  assert.equal((await runSync(config, options(config))).state, 'synced');
  const pointer = await readRemoteSnapshot(config);
  const status = await runSync({ ...config, dataRemote: path.join(f.root, 'missing-remote.git') }, options(config));
  assert.equal(status.state, 'offline'); assert.equal(status.pending, true);
  assert.deepEqual(await readRemoteSnapshot(config), pointer);
  assert.equal((await getSyncStatus(config)).code, 'SYNC_OFFLINE');
});

test('a temporary fetch failure recovers within the same sync and logs only fixed diagnostic evidence', async t => {
  const f = await fixture(t), config = await f.config('codex-fetch-retry');
  const failures = [
    "fatal: unable to access 'https://private.invalid/secret-repo': Failed to connect",
    'fatal: unable to access remote: CONNECT tunnel failed, response 502',
  ];
  const progress = [], diagnostics = [];
  let fetches = 0;
  const result = await runSync(config, options(config, {
    pullOnly: true,
    onProgress: item => progress.push(item),
    onDiagnostic: item => diagnostics.push(item),
    runProcess: (executable, args, processOptions) => {
      if (args.includes('fetch')) {
        const stderr = failures[fetches++];
        if (stderr) return { code: 128, stdout: Buffer.alloc(0), stderr };
      }
      return runGitProcess(executable, args, processOptions);
    },
  }));
  assert.equal(fetches, 3);
  assert.equal(result.state, 'synced'); assert.equal(result.pending, false);
  assert.equal((await readRemoteSnapshot(config)).revision, await f.head());
  assert.ok(progress.every(item => item.phase !== 'sync-failed'));
  assert.deepEqual(diagnostics.filter(item => item.event === 'sync-fetch-retry').map(item => item.retry), [1, 2]);
  const failedProxy = diagnostics.find(item => item.operation === 'fetch' && item.http_status === 502);
  assert.ok(failedProxy?.stderr_summary.includes('proxy connection failed'));
  assert.doesNotMatch(JSON.stringify(diagnostics), /private\.invalid|secret-repo/);
});

test('duplicate source ID with a different writer is blocked and does not replace the read pointer', async t => {
  const f = await fixture(t), original = await f.config('codex-collision'), impostor = await f.config('codex-collision', 'impostor');
  assert.equal((await runSync(original, options(original))).state, 'synced');
  impostor.writerId = 'a-different-writer';
  const before = await f.head(), result = await runSync(impostor, options(impostor));
  assert.equal(result.code, 'SYNC_WRITER_CONFLICT'); assert.equal(result.state, 'failed'); assert.equal(await f.head(), before);
  assert.equal(await readRemoteSnapshot(impostor), null);
});

test('cross-source and traversal capture paths never reach Git staging or the remote', async t => {
  const f = await fixture(t), config = await f.config('codex-path'); const before = await f.head();
  for (const invalid of ['sources/codex-another/source.json', 'sources/codex-path/../../outside.json', 'sources/codex-path\\secret.json']) {
    const capture = snapshot(config); capture.files.push({ path: invalid, bytes: encode({}) });
    const result = await runSync(config, options(config, { capturePublishedSource: async () => capture }));
    assert.equal(result.code, 'SYNC_SOURCE_SCOPE'); assert.equal(await f.head(), before);
  }
});

test('malformed remote data cannot replace a previously verified cached version', async t => {
  const f = await fixture(t), config = await f.config('codex-validation');
  assert.equal((await runSync(config, options(config))).state, 'synced');
  const before = await readRemoteSnapshot(config);
  await git(f.seed, ['pull', '--ff-only', 'origin', 'main'], f.root);
  await fs.writeFile(path.join(f.seed, 'sources', config.sourceId, 'days', '2026-10-01.json'), '{broken');
  await git(f.seed, ['add', '--', 'sources'], f.root); await git(f.seed, ['commit', '-m', 'Corrupt test-only summary'], f.root); await git(f.seed, ['push', 'origin', 'main'], f.root);
  const status = await runSync(config, options(config, { pullOnly: true }));
  assert.equal(status.state, 'failed'); assert.deepEqual(await readRemoteSnapshot(config), before);
});

test('pull-only mode does not capture, scan, or invoke any producer', async t => {
  const f = await fixture(t), config = await f.config('codex-viewer');
  const never = () => assert.fail('Pure synchronization must not run publication or model code');
  const result = await runSync(config, options(config, { pullOnly: true, prepareSourceDisplay: never, capturePublishedSource: never }));
  assert.equal(result.state, 'synced'); assert.equal(await f.count(), '1'); assert.ok(await readRemoteSnapshot(config));
});

test('three rejected push races leave the upload pending and preserve every competing source', async t => {
  const f = await fixture(t), owner = await f.config('codex-retry'), competitor = await f.config('cursor-racer');
  const result = await runSync(owner, options(owner, { beforePush: async ({ attempt }) => {
    const text = 'Competing update ' + attempt;
    assert.equal((await runSync(competitor, options(competitor, { capturePublishedSource: async () => snapshot(competitor, text) }))).state, 'synced');
  } }));
  assert.equal(result.code, 'SYNC_RETRY_EXHAUSTED'); assert.equal(result.pending, true);
  assert.equal(await f.count(), '4');
  assert.equal(await git(f.remote, ['show', 'main:sources/cursor-racer/days/2026-10-01.json'], f.root).then(value => JSON.parse(value).summary), 'Competing update 2');
  assert.equal((await runSync(owner, options(owner))).state, 'synced');
});

test('a forged read pointer cannot open a directory outside the immutable revision cache', async t => {
  const f = await fixture(t), config = await f.config('codex-pointer');
  await atomicJson(path.join(config.runtimeRoot, 'sync', 'read.json'), { revision: 'a'.repeat(40), root: f.root });
  assert.equal(await readRemoteSnapshot(config), null);
});

test('real protocol publication uploads only complete versions and repeated synchronization is idempotent', async t => {
  const f = await fixture(t), config = await f.config('cursor-protocol');
  config.sourceKind = 'cursor'; config.sourceLabel = '本机 Cursor';
  const row = { project_id: 'project-one', project_name: '同一项目', brief: '完成协议开发', work: ['实现来源发布'], results: ['验证完整数据'], blockers: [], next_steps: [], source_refs: ['session-one'] };
  const day = { schema_version: 1, source_id: config.sourceId, date: '2026-10-01', timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION, input_hash: hash('date'), generated_at: '2026-10-10T10:00:00Z', model: 'producer-selected-model', reasoning_effort: 'medium', summary_version: 'daily-facts-5', schema_hash: hash('schema'), provisional: false, coverage: { status: 'complete', errors: [] }, projects: [row] };
  const packet = { protocol_version: 1, source: { source_id: config.sourceId, kind: config.sourceKind, label: config.sourceLabel, writer_id: config.writerId, timezone: 'Asia/Shanghai', day_boundary_hour: 4 }, projects: [{ id: 'project-one', name: '同一项目', paths: [] }], days: [day], display: { protocol_version: 1, source_id: config.sourceId, timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION, projects: [{ project_id: 'project-one', kind: 'external', logical_project_id: null, repository: null }], anchors: { [day.date]: { 'project-one': { summary_hash: hash(row), input_hash: day.input_hash, fraction: 0.2, source: 'producer', approximate: true, count: 1, kind: 'external', membership_status: 'projectless' } } } } };
  await publishSource(config, packet);
  const unfinished = path.join(config.dataRoot, 'sources', config.sourceId, 'versions', 'unfinished');
  await atomicJson(path.join(unfinished, 'source.json'), { schema_version: 1, source_id: config.sourceId });
  assert.equal((await runSync(config)).state, 'synced');
  const cache = await readRemoteSnapshot(config), before = await f.head();
  assert.equal(await fs.stat(path.join(cache.root, 'sources', config.sourceId, 'versions', 'unfinished')).catch(() => null), null);
  assert.equal((await runSync(config)).state, 'synced'); assert.equal(await f.head(), before);
  const beforeBusy = await readRemoteSnapshot(config);
  const writer = await acquireLock(config, path.join(config.dataRoot, '.runtime', config.sourceId, 'writer.lock'));
  try {
    const status = await runSync(config); assert.equal(status.state, 'pending'); assert.equal(status.code, 'SOURCE_BUSY');
    assert.deepEqual(await readRemoteSnapshot(config), beforeBusy); assert.equal(await f.head(), before);
  } finally { await writer.release(); }
  assert.equal((await runSync(config)).state, 'synced');
  const changed = structuredClone(packet);
  changed.days[0].projects[0].brief = '网络上传时新发布的摘要';
  changed.display.anchors[day.date]['project-one'].summary_hash = hash(changed.days[0].projects[0]);
  // Start with a different local version, then publish another version after capture but before push.
  await publishSource(config, changed);
  const newest = structuredClone(changed); newest.days[0].projects[0].brief = '仍待上传的最新摘要';
  newest.display.anchors[day.date]['project-one'].summary_hash = hash(newest.days[0].projects[0]);
  const duringUpload = await runSync(config, { beforePush: async () => { await publishSource(config, newest); } });
  assert.equal(duringUpload.state, 'pending'); assert.equal(duringUpload.pending, true);
  assert.equal((await runSync(config, { pullOnly: true })).pending, true, 'pull-only retains an existing pending local upload');
  assert.equal((await runSync(config)).pending, false);
  const input = await collectIntegrationInput(config);
  let fixtureModelCalls = 0;
  const merged = await organizeIntegration(config, input, { invoke: async (_, prompt) => {
    fixtureModelCalls++;
    return { result: fixtureIntegrationReview(prompt, [{ members: input.projects.map(project => project.member_key), name: '同一项目', evidence: ['fixture source registry'] }]) };
  } });
  await publishIntegration(config, merged);
  const integrated = await captureIntegration(config);
  const refreshed = await runSync(config, { operation: 'refresh', integrationCapture: integrated });
  assert.equal(refreshed.state, 'synced');
  assert.equal(fixtureModelCalls, 1, 'synchronization never invokes the injected model');
  const publishedIntegration = await validateIntegrationTree((await readRemoteSnapshot(config)).root);
  assert.equal(publishedIntegration.manifest.model, 'grok-4.7'); assert.equal(publishedIntegration.manifest.reasoning_effort, 'low');
  assert.match(publishedIntegration.manifest.version, /^grok-[0-9a-f]{24}$/);
  assert.equal(publishedIntegration.manifest.input_hash, input.inputHash, 'real protocol hashes match between local collection and extracted Git tree');
  assert.equal(publishedIntegration.days[0].projects[0].sourceEntries[0].source_id, config.sourceId);
  const peer = await f.config('codex-identical-refresh');
  assert.equal((await runSync(peer, { pullOnly: true })).state, 'synced');
  const identical = structuredClone(merged);
  identical.createdBy = peer.sourceId;
  identical.generatedAt = '2026-10-12T15:00:00Z';
  for (const day of identical.days) day.generated_at = identical.generatedAt;
  await publishIntegration(peer, identical);
  const peerCapture = await captureIntegration(peer), existingHead = await f.head();
  assert.ok(peerCapture.files.some((file, index) => !file.bytes.equals(integrated.files[index].bytes)), 'equal semantic output can carry different producer timestamps');
  const coalesced = await runSync(peer, { operation: 'refresh', integrationCapture: peerCapture });
  assert.equal(coalesced.state, 'synced'); assert.equal(await f.head(), existingHead, 'equal concurrent integration reuses validated remote bytes with no extra commit');
  const retained = await validateIntegrationTree((await readRemoteSnapshot(peer)).root);
  assert.equal(retained.manifest.created_by, config.sourceId, 'the existing immutable manifest is retained');
  // A well-formed integration with a recalculated content hash still cannot
  // rewrite the public source facts it claims to cover.
  const badDays = structuredClone(retained.days);
  badDays[0].projects[0].sourceEntries[0].brief = '伪造的来源事实，必须拒绝';
  const badDigest = hash(canonical({ inputHash: retained.manifest.input_hash, sourceDigests: retained.manifest.source_digests, projects: retained.projects, projectMap: retained.projectMap, days: badDays.map(({ generated_at, ...day }) => day), ...(retained.manifest.model === 'grok-4.7' ? { model: retained.manifest.model, reasoning_effort: retained.manifest.reasoning_effort } : {}) }));
  const badVersion = retained.manifest.version.split('-')[0] + '-' + badDigest.slice(0, 24), badManifest = { ...retained.manifest, version: badVersion, digest: badDigest, parent_versions: [retained.manifest.version] };
  await git(f.seed, ['pull', '--ff-only', 'origin', 'main'], f.root);
  const maliciousVersion = path.join(f.seed, 'integrated', 'versions', badVersion);
  await atomicJson(path.join(maliciousVersion, 'manifest.json'), badManifest);
  await atomicJson(path.join(maliciousVersion, 'projects.json'), retained.projects);
  await atomicJson(path.join(maliciousVersion, 'project-map.json'), retained.projectMap);
  for (const day of badDays) await atomicJson(path.join(maliciousVersion, 'days', day.date + '.json'), day);
  await atomicJson(path.join(f.seed, 'integrated', 'active.json'), { schema_version: 1, version: badVersion, input_hash: badManifest.input_hash, generated_at: badManifest.generated_at });
  assert.equal((await validateIntegrationTree(f.seed)).manifest.version, badVersion, 'the malicious tree passes structural and content-address validation');
  await git(f.seed, ['add', 'integrated'], f.root); await git(f.seed, ['commit', '-m', 'Test-only forged integration provenance'], f.root); await git(f.seed, ['push', 'origin', 'main'], f.root);
  const lastGood = await readRemoteSnapshot(peer), rejected = await runSync(peer, { pullOnly: true });
  assert.equal(rejected.code, 'INTEGRATION_SOURCE_CHANGED'); assert.deepEqual(await readRemoteSnapshot(peer), lastGood, 'forged source facts never replace the last verified read cache');
});

test('credential wrapper reads an existing helper without forwarding store or erase', async t => {
  const f = await fixture(t), config = await f.config('codex-credential');
  assert.equal((await runSync(config, options(config, { pullOnly: true }))).state, 'synced');
  const trace = path.join(f.root, 'credential-operations.json'), existingHelper = path.join(f.root, 'existing-helper.mjs'), gitConfig = path.join(f.root, 'credential-gitconfig');
  await fs.writeFile(existingHelper, `import fs from 'node:fs/promises';import {writeSync} from 'node:fs';const trace=${JSON.stringify(trace)};let input='';for await(const part of process.stdin) input+=part;let saved=JSON.parse(await fs.readFile(trace,'utf8').catch(()=> '[]'));saved.push(process.argv[2]);await fs.writeFile(trace,JSON.stringify(saved));if(process.argv[2]==='get')writeSync(1,'username=fixture-user\\npassword=fixture-password\\n');`);
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  await git(f.root, ['config', '--file', gitConfig, 'credential.helper', '!' + quote(process.execPath.replaceAll('\\', '/')) + ' ' + quote(existingHelper.replaceAll('\\', '/'))], f.root);
  const originalBytes = await fs.readFile(gitConfig), previousGlobal = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = gitConfig;
  try { assert.equal((await runSync(config, options(config, { pullOnly: true }))).state, 'synced'); }
  finally { if (previousGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = previousGlobal; }
  const overlay = path.join(config.runtimeRoot, 'sync', 'git-global.config');
  assert.match(await fs.readFile(overlay, 'utf8'), /\[include\]/);
  const trusted = (await git(f.root, ['config', '--file', overlay, '--get-all', 'safe.directory'], f.root)).split('\n').map(value => value.replaceAll('\\', '/'));
  assert.equal(trusted[0], path.resolve(config.dataRoot).replaceAll('\\', '/'));
  assert.equal(trusted.length, 2);
  assert.match(trusted[1], /\/task-attempts\/[a-f0-9-]+\/work\/checkout$/);
  assert.deepEqual(await fs.readFile(gitConfig), originalBytes, 'the original global configuration is unchanged');
  const helper = path.join(config.runtimeRoot, 'sync', 'credential-read.mjs');
  const call = operation => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [helper, operation], { cwd: f.root, env: { ...process.env, GIT_CONFIG_GLOBAL: overlay, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', AIDIARY_CREDENTIAL_CWD: config.dataRoot, TMP: f.root, TEMP: f.root, TMPDIR: f.root }, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '', errors = ''; child.stdout.on('data', value => output += value); child.stderr.on('data', value => errors += value);
    child.on('error', reject); child.on('close', code => code === 0 ? resolve(output) : reject(new Error('Helper fixture failed: ' + errors)));
    child.stdin.end('protocol=https\nhost=fixture.invalid\n\n');
  });
  assert.match(await call('get'), /username=fixture-user/);
  assert.equal(await call('store'), ''); assert.equal(await call('erase'), '');
  assert.deepEqual(JSON.parse(await fs.readFile(trace, 'utf8')), ['get']);
});

test('Git symlink entries are rejected before extraction and retain the verified pointer', async t => {
  const f = await fixture(t), config = await f.config('codex-symlink');
  assert.equal((await runSync(config, options(config))).state, 'synced'); const before = await readRemoteSnapshot(config);
  await git(f.seed, ['pull', '--ff-only', 'origin', 'main'], f.root);
  const linkContent = path.join(f.seed, 'link-content'); await fs.writeFile(linkContent, '../../outside-directory\n');
  const object = await git(f.seed, ['hash-object', '-w', 'link-content'], f.root);
  await git(f.seed, ['update-index', '--add', '--cacheinfo', '120000,' + object + ',sources/unsafe-link'], f.root);
  await git(f.seed, ['commit', '-m', 'Test-only unsafe tree'], f.root); await git(f.seed, ['push', 'origin', 'main'], f.root);
  const result = await runSync(config, options(config, { pullOnly: true }));
  assert.equal(result.code, 'SYNC_TREE_UNSAFE'); assert.deepEqual(await readRemoteSnapshot(config), before);
});

test('read pointer rejects a revision directory symlink even when its lexical path is inside the runtime', async t => {
  const f = await fixture(t), config = await f.config('codex-link-pointer');
  const revision = 'b'.repeat(40), target = path.join(config.runtimeRoot, 'sync', 'revisions', revision);
  await fs.mkdir(path.dirname(target), { recursive: true });
  try { await fs.symlink(f.seed, target, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) { t.skip('Creating directory symlinks is unavailable in this environment'); return; } throw error; }
  await atomicJson(path.join(config.runtimeRoot, 'sync', 'read.json'), { revision, root: target });
  assert.equal(await readRemoteSnapshot(config), null);
});

test('ambient Git index and trace paths and user filters cannot create writes outside the sync runtime', async t => {
  const f = await fixture(t), config = await f.config('codex-environment');
  const marker = path.join(f.root, 'filter-ran'), filter = path.join(f.root, 'filter.mjs'), globalConfig = path.join(f.root, 'global-gitconfig');
  await fs.writeFile(filter, `import fs from 'node:fs/promises';await fs.writeFile(${JSON.stringify(marker)},'unexpected filter');for await(const chunk of process.stdin)process.stdout.write(chunk);`);
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  for (const type of ['clean', 'smudge']) await git(f.root, ['config', '--file', globalConfig, 'filter.fixture.' + type, quote(process.execPath.replaceAll('\\', '/')) + ' ' + quote(filter.replaceAll('\\', '/'))], f.root);
  await fs.writeFile(path.join(f.seed, '.gitattributes'), 'sources/**/*.json filter=fixture\n');
  await git(f.seed, ['add', '.gitattributes'], f.root); await git(f.seed, ['commit', '-m', 'Test-only attribute filters'], f.root); await git(f.seed, ['push', 'origin', 'main'], f.root);
  const keys = ['GIT_CONFIG_GLOBAL', 'GIT_INDEX_FILE', 'GIT_TRACE'], saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.GIT_CONFIG_GLOBAL = globalConfig; process.env.GIT_INDEX_FILE = path.join(f.root, 'unexpected-index'); process.env.GIT_TRACE = path.join(f.root, 'unexpected-trace');
  try {
    assert.equal((await runSync(config, options(config))).state, 'synced');
    for (const file of [marker, process.env.GIT_INDEX_FILE, process.env.GIT_TRACE]) assert.equal(await fs.stat(file).catch(() => null), null);
  } finally { for (const key of keys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; } }
});

test('a linked runtime is rejected before creating any sync files at its target', async t => {
  const f = await fixture(t), config = await f.config('codex-runtime-link');
  const runtime = path.join(f.root, 'linked-runtime');
  try { await fs.symlink(f.seed, runtime, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) { t.skip('Creating directory symlinks is unavailable in this environment'); return; } throw error; }
  await assert.rejects(runSync({ ...config, runtimeRoot: runtime }, options(config)), { code: 'SYNC_WORKSPACE_INVALID' });
  assert.equal(await fs.stat(path.join(f.seed, 'sync')).catch(() => null), null);
});

test('ordinary source pushes ignore local integration bytes and refuse an integration upload capability', async t => {
  const f = await fixture(t), config = await f.config('codex-normal');
  await atomicJson(path.join(config.dataRoot, 'integrated', 'active.json'), { malicious: 'local changes are outside ordinary sync scope' });
  assert.equal((await runSync(config, integrationOptions(config))).state, 'synced');
  const root = (await readRemoteSnapshot(config)).root;
  assert.equal(await fs.stat(path.join(root, 'integrated')).catch(() => null), null);
  const before = await f.head(), input = await fixtureIntegrationInput(root), capture = integrationSnapshot(input);
  for (const patch of [{}, { operation: 'push' }, { operation: 'refresh', pullOnly: true }]) {
    const status = await runSync(config, integrationOptions(config, { ...patch, integrationCapture: capture }));
    assert.equal(status.code, 'SYNC_INTEGRATION_FORBIDDEN'); assert.equal(await f.head(), before);
  }
  assert.equal((await runSync(config, integrationOptions(config, { force: true }))).code, 'SYNC_FORCE_FORBIDDEN');
  assert.equal(await f.head(), before);
});

test('refresh stages only its own source and integrated data, preserving all three source owners', async t => {
  const f = await fixture(t), clients = await Promise.all(['codex-windows', 'codex-linux', 'cursor-local'].map(id => f.config(id)));
  for (const client of clients) assert.equal((await runSync(client, integrationOptions(client))).state, 'synced');
  const config = clients[0], latest = (await readRemoteSnapshot(clients[2])).root, own = snapshot(config, 'updated during refresh');
  const capture = integrationSnapshot(await fixtureIntegrationInput(latest, own));
  const status = await runSync(config, integrationOptions(config, { operation: 'refresh', capturePublishedSource: async () => own, integrationCapture: capture }));
  assert.equal(status.state, 'synced');
  const changed = (await git(f.remote, ['diff-tree', '--no-commit-id', '--name-only', '-r', 'main'], f.root)).split('\n');
  assert.ok(changed.some(file => file.startsWith('sources/' + config.sourceId + '/')));
  assert.ok(changed.some(file => file.startsWith('integrated/')));
  assert.ok(changed.every(file => file.startsWith('sources/' + config.sourceId + '/') || file.startsWith('integrated/')));
  const cache = (await readRemoteSnapshot(config)).root;
  assert.deepEqual((await fs.readdir(path.join(cache, 'sources'))).sort(), clients.map(client => client.sourceId).sort());
  assert.equal(JSON.parse(await fs.readFile(path.join(cache, 'integrated', 'active.json'), 'utf8')).version, capture.version);
  assert.equal((await runSync(config, integrationOptions(config, { capturePublishedSource: async () => snapshot(config, 'new facts after completed refresh') }))).state, 'synced');
  const after = (await readRemoteSnapshot(config)).root;
  assert.equal(JSON.parse(await fs.readFile(path.join(after, 'integrated', 'active.json'), 'utf8')).version, capture.version, 'ordinary push retains the existing integrated pointer even when it becomes stale');
  assert.notEqual((await fixtureIntegrationInput(after)).inputHash, capture.inputHash);
  assert.ok((await git(f.remote, ['diff-tree', '--no-commit-id', '--name-only', '-r', 'main'], f.root)).split('\n').every(file => file.startsWith('sources/' + config.sourceId + '/')));
});

test('concurrent refreshes with unchanged source input retry and retain both immutable integration histories', async t => {
  const f = await fixture(t), [first, second] = await Promise.all(['codex-first', 'cursor-second'].map(id => f.config(id)));
  assert.equal((await runSync(first, integrationOptions(first))).state, 'synced');
  assert.equal((await runSync(second, integrationOptions(second))).state, 'synced');
  const input = await fixtureIntegrationInput((await readRemoteSnapshot(second)).root);
  const firstCapture = integrationSnapshot(input, 'first result'), secondCapture = integrationSnapshot(input, 'second result');
  const result = await runSync(first, integrationOptions(first, { operation: 'refresh', integrationCapture: firstCapture, beforePush: async ({ attempt }) => {
    if (attempt === 0) assert.equal((await runSync(second, integrationOptions(second, { operation: 'refresh', integrationCapture: secondCapture }))).state, 'synced');
  } }));
  assert.equal(result.state, 'synced');
  const root = (await readRemoteSnapshot(first)).root;
  assert.deepEqual((await fs.readdir(path.join(root, 'integrated', 'versions'))).sort(), [firstCapture.version, secondCapture.version].sort());
  assert.equal(JSON.parse(await fs.readFile(path.join(root, 'integrated', 'active.json'), 'utf8')).version, firstCapture.version);
  const before = await f.head();
  assert.equal((await runSync(first, integrationOptions(first, { operation: 'refresh', integrationCapture: firstCapture }))).state, 'synced');
  assert.equal(await f.head(), before, 'repeated refresh capture does not add a commit');
});

test('a competing source update invalidates a refresh capture before its non-fast-forward retry can push stale integration', async t => {
  const f = await fixture(t), [first, second] = await Promise.all(['codex-stale', 'cursor-new'].map(id => f.config(id)));
  assert.equal((await runSync(first, integrationOptions(first))).state, 'synced');
  assert.equal((await runSync(second, integrationOptions(second))).state, 'synced');
  const old = integrationSnapshot(await fixtureIntegrationInput((await readRemoteSnapshot(second)).root));
  const result = await runSync(first, integrationOptions(first, { operation: 'refresh', integrationCapture: old, beforePush: async ({ attempt }) => {
    if (attempt === 0) assert.equal((await runSync(second, integrationOptions(second, { capturePublishedSource: async () => snapshot(second, 'new source facts') }))).state, 'synced');
  } }));
  assert.equal(result.code, 'SYNC_INTEGRATION_STALE'); assert.equal(result.state, 'pending');
  assert.equal(await f.count(), '4', 'only the competing source update reached the remote');
  const root = (await readRemoteSnapshot(first)).root;
  assert.equal(await fs.stat(path.join(root, 'integrated')).catch(() => null), null);
  assert.equal(JSON.parse(await fs.readFile(path.join(root, 'sources', second.sourceId, 'days', '2026-10-01.json'), 'utf8')).summary, 'new source facts');
});

test('corrupt integrated data never replaces the last verified read pointer', async t => {
  const f = await fixture(t), config = await f.config('codex-corrupt-integrated');
  assert.equal((await runSync(config, integrationOptions(config))).state, 'synced');
  const capture = integrationSnapshot(await fixtureIntegrationInput((await readRemoteSnapshot(config)).root));
  assert.equal((await runSync(config, integrationOptions(config, { operation: 'refresh', integrationCapture: capture }))).state, 'synced');
  const before = await readRemoteSnapshot(config);
  await git(f.seed, ['pull', '--ff-only', 'origin', 'main'], f.root);
  await fs.writeFile(path.join(f.seed, 'integrated', 'versions', capture.version, 'merged.json'), '{corrupt');
  await git(f.seed, ['add', 'integrated'], f.root); await git(f.seed, ['commit', '-m', 'Corrupt test-only integration'], f.root); await git(f.seed, ['push', 'origin', 'main'], f.root);
  const result = await runSync(config, integrationOptions(config, { pullOnly: true }));
  assert.equal(result.state, 'failed'); assert.deepEqual(await readRemoteSnapshot(config), before);
});

test('refresh refuses cross-source paths, immutable history replacement and forged input metadata', async t => {
  const f = await fixture(t), config = await f.config('codex-integrated-boundaries');
  assert.equal((await runSync(config, integrationOptions(config))).state, 'synced');
  const input = await fixtureIntegrationInput((await readRemoteSnapshot(config)).root), capture = integrationSnapshot(input);
  for (const path of ['sources/cursor-foreign/source.json', 'integrated/../../README.md', 'integrated\\active.json']) {
    const bad = { ...capture, files: [...capture.files, { path, bytes: encode({}) }] };
    const result = await runSync(config, integrationOptions(config, { operation: 'refresh', integrationCapture: bad }));
    assert.equal(result.code, 'SYNC_INTEGRATION_SCOPE');
  }
  assert.equal((await runSync(config, integrationOptions(config, { operation: 'refresh', integrationCapture: capture }))).state, 'synced');
  const before = await f.head();
  const changed = { ...capture, files: capture.files.map(file => file.path.endsWith('/merged.json') ? { ...file, bytes: encode({ text: 'replace immutable history' }) } : file) };
  assert.equal((await runSync(config, integrationOptions(config, { operation: 'refresh', integrationCapture: changed }))).code, 'SYNC_INTEGRATION_HISTORY_CONFLICT');
  const forged = integrationSnapshot(input, 'forged input');
  const manifestFile = forged.files.find(file => file.path.endsWith('/manifest.json'));
  const manifest = JSON.parse(manifestFile.bytes); manifest.source_digests = {}; manifestFile.bytes = encode(manifest);
  assert.equal((await runSync(config, integrationOptions(config, { operation: 'refresh', integrationCapture: forged }))).code, 'SYNC_INTEGRATION_INVALID');
  assert.equal(await f.head(), before);
});

test('transfer progress reflects validated reads, upload attempts and final verification with private metadata logs', async t => {
  const f = await fixture(t), config = await f.config('codex-progress'), progress = [], diagnostics = [];
  const result = await runSync(config, options(config, { onProgress: value => progress.push(value), onDiagnostic: value => diagnostics.push(value) }));
  assert.equal(result.state, 'synced'); assert.equal(result.pending, false);
  const phases = [...new Set(progress.map(item => item.phase))];
  assert.deepEqual(phases, ['sync-preparing', 'sync-capturing', 'sync-fetching', 'sync-validating', 'sync-applying', 'sync-staging', 'sync-uploading', 'sync-verifying', 'sync-completed']);
  assert.equal(progress.find(item => item.phase === 'sync-fetching').attempt, 1);
  assert.ok(progress.find(item => item.phase === 'sync-uploading').changed_files > 0);
  assert.equal(progress.at(-1).revision, (await readRemoteSnapshot(config)).revision);
  assert.ok(progress.every(item => item.sync_id === result.sync_id));
  assert.ok(result.completed_at); assert.ok(result.elapsed_ms >= 0);
  const pushed = diagnostics.filter(item => item.operation === 'push');
  assert.deepEqual(pushed.map(item => item.status), ['started', 'completed']);
  assert.equal(pushed[1].exit_code, 0); assert.ok(pushed[1].elapsed_ms >= 0);
  assert.ok(diagnostics.every(item => !Object.hasOwn(item, 'stdout') && !Object.hasOwn(item, 'stderr') && !Object.hasOwn(item, 'args') && !Object.hasOwn(item, 'input')));
  const second = await runSync(config, options(config, { capturePublishedSource: async () => snapshot(config, 'private diary text must never be logged') }));
  assert.match(second.diagnostics.log_path, /^logs\/actions\/[a-f0-9-]+\.jsonl$/);
  assert.equal(second.diagnostic_log, second.diagnostics.log_path);
  const log = await fs.readFile(path.join(config.runtimeRoot, second.diagnostics.log_path), 'utf8');
  assert.ok(log.includes('git-command')); assert.ok(log.includes('sync-completed'));
  assert.ok(log.includes(second.sync_id));
  assert.ok(!log.includes('private diary text must never be logged'));
});

test('failed Git diagnostics keep safe classification and clear current-upload evidence while preserving historical success', async t => {
  const f = await fixture(t), config = await f.config('codex-diagnostics');
  const previous = await runSync(config, options(config)); assert.equal(previous.state, 'synced');
  const lastRead = await readRemoteSnapshot(config), progress = [];
  const result = await runSync(config, options(config, {
    onProgress: value => progress.push(value),
    runProcess: (executable, args, processOptions) => args.includes('fetch') ? Promise.resolve({ code: 128, stdout: Buffer.from('raw private diary output'), stderr: 'fatal: Authentication failed for https://secret-user:secret-token@example.invalid/repo?token=secret-token\nraw private diary error\nHTTP 403' }) : runGitProcess(executable, args, processOptions),
  }));
  assert.equal(result.code, 'SYNC_AUTH_REQUIRED'); assert.equal(result.state, 'offline');
  assert.equal(result.failed_phase, 'sync-fetching'); assert.equal(progress.at(-1).phase, 'sync-failed');
  assert.equal(result.last_success, previous.last_success); assert.equal(result.uploaded_revision, null);
  assert.equal(result.changed_files, null, 'a failed fetch never reports the previous upload file count');
  assert.notEqual(result.completed_at, previous.completed_at); assert.deepEqual(await readRemoteSnapshot(config), lastRead);
  const log = await fs.readFile(path.join(config.runtimeRoot, result.diagnostics.log_path), 'utf8');
  for (const secret of ['secret-user', 'secret-token', 'example.invalid', 'raw private diary']) assert.ok(!log.includes(secret), secret);
  const events = log.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(events.filter(item => item.event === 'git-command' && item.operation === 'fetch' && item.status === 'failed').length, 1);
  assert.ok(events.every(item => item.event !== 'sync-fetch-retry'));
  const failed = events.find(item => item.event === 'git-command' && item.operation === 'fetch' && item.status === 'failed');
  assert.equal(failed.code, 'SYNC_AUTH_REQUIRED'); assert.equal(failed.exit_code, 128);
  assert.equal(failed.http_status, 403);
  assert.ok(failed.stderr_summary.includes('authentication unavailable')); assert.ok(failed.stderr_summary.includes('http forbidden'));
});

test('host resolution thread failures retain fixed diagnostic evidence without leaking Git output', async t => {
  const f = await fixture(t), config = await f.config('codex-dns-thread-diagnostics');
  const previous = await runSync(config, options(config)); assert.equal(previous.state, 'synced');
  const lastRead = await readRemoteSnapshot(config);
  const stderr = "fatal: unable to access 'https://private-user:private-token@private.invalid/diary.git': getaddrinfo() thread failed to start\nraw private diary error";
  const result = await runSync(config, options(config, {
    runProcess: (executable, args, processOptions) => args.includes('fetch') ? Promise.resolve({ code: 128, stdout: Buffer.from('raw private diary output'), stderr }) : runGitProcess(executable, args, processOptions),
  }));
  assert.equal(result.code, 'SYNC_OFFLINE'); assert.equal(result.state, 'offline');
  assert.equal(result.failed_phase, 'sync-fetching'); assert.equal(result.last_success, previous.last_success);
  assert.equal(result.uploaded_revision, null); assert.deepEqual(await readRemoteSnapshot(config), lastRead);
  const log = await fs.readFile(path.join(config.runtimeRoot, result.diagnostics.log_path), 'utf8');
  for (const privateValue of ['private-user', 'private-token', 'private.invalid', 'diary.git', 'getaddrinfo()', 'raw private diary']) assert.ok(!log.includes(privateValue), privateValue);
  const failed = log.trim().split('\n').map(line => JSON.parse(line)).find(item => item.event === 'git-command' && item.operation === 'fetch' && item.status === 'failed');
  assert.equal(failed.code, 'SYNC_OFFLINE'); assert.equal(failed.exit_code, 128);
  assert.deepEqual(failed.stderr_summary, ['host resolution thread failed to start', 'remote access failed']);
  assert.ok(!Object.hasOwn(failed, 'stderr')); assert.ok(!Object.hasOwn(failed, 'stdout'));
});

test('Git timeout rejects explicitly and a killed configuration probe never proceeds as success', async t => {
  await assert.rejects(runGitProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: scriptsRoot, env: { ...process.env, TMP: fixturesRoot, TEMP: fixturesRoot, TMPDIR: fixturesRoot }, timeoutMs: 50 }), error => error.code === 'SYNC_TIMEOUT' && error.timeout_ms === 50);
  const f = await fixture(t), config = await f.config('codex-killed-probe'), diagnostics = [];
  let calls = 0;
  await assert.rejects(makeGit(config, { onDiagnostic: item => diagnostics.push(item), runProcess: async () => { calls++; return { code: null, signal: 'SIGTERM', stdout: Buffer.alloc(0), stderr: '' }; } }), { code: 'SYNC_PROCESS_INTERRUPTED' });
  assert.equal(calls, 1);
  assert.equal(diagnostics.at(-1).status, 'failed'); assert.equal(diagnostics.at(-1).code, 'SYNC_PROCESS_INTERRUPTED');
  const status = await runSync(config, options(config, { runProcess: async () => { throw Object.assign(new Error('timeout text containing a secret-token'), { code: 'SYNC_TIMEOUT' }); } }));
  assert.equal(status.code, 'SYNC_TIMEOUT'); assert.equal(status.phase, 'sync-failed'); assert.equal(status.pending, true);
});

test('a corrupt Git configuration stops before any transfer and observability callbacks cannot abort an upload', async t => {
  const f = await fixture(t), config = await f.config('codex-config-diagnostics');
  let calls = 0;
  const failed = await runSync(config, options(config, { runProcess: async () => { calls++; return { code: 128, stdout: Buffer.alloc(0), stderr: 'fatal: bad config line in fixture' }; } }));
  assert.equal(calls, 1); assert.equal(failed.code, 'SYNC_GIT_FAILED'); assert.equal(failed.uploaded_revision, null);
  const result = await runSync(config, options(config, { onProgress: async () => { throw new Error('UI callback unavailable'); }, onDiagnostic: async () => { throw new Error('Log sink unavailable'); } }));
  assert.equal(result.state, 'synced'); assert.equal(result.pending, false); assert.equal(result.revision, await f.head());
});

test('background sync exposes private logging failure without retaining a previous upload count or aborting its verified read', async t => {
  const f = await fixture(t), config = await f.config('codex-background-log-failure');
  await atomicJson(path.join(config.runtimeRoot, 'sync', 'status.json'), { state: 'failed', pending: false, uploaded_revision: 'a'.repeat(40), changed_files: 37, captured_files: 42, failed_phase: 'sync-uploading', diagnostic_error: { code: 'EACCES' } });
  t.mock.method(fs, 'appendFile', async () => { throw Object.assign(new Error('private logging unavailable'), { code: 'EIO' }); });
  const result = await runSync(config, options(config, { pullOnly: true }));
  assert.equal(result.state, 'synced'); assert.equal(result.pending, false);
  assert.equal(result.revision, await f.head()); assert.equal((await readRemoteSnapshot(config)).revision, result.revision);
  assert.equal(result.uploaded_revision, null); assert.equal(result.changed_files, null); assert.equal(result.captured_files, 0); assert.equal(result.failed_phase, null);
  assert.equal(result.diagnostic_error.code, 'EIO'); assert.equal(result.diagnostic_error.category, 'action');
  assert.equal((await getSyncStatus(config)).diagnostic_error.code, 'EIO');
  assert.equal(await fs.stat(path.join(config.runtimeRoot, result.diagnostic_log)).catch(() => null), null);
});

test('interrupted push acknowledgement is reconciled on restart without duplicate upload or stale Git locks', async t => {
  const f = await fixture(t), config = await f.config('codex-interrupted-push'), controller = new AbortController();
  let uploaded = false;
  const runProcess = async (...args) => {
    const result = await runGitProcess(...args);
    if (args[1].includes('push') && result.code === 0) { uploaded = true; controller.abort(); }
    return result;
  };
  await assert.rejects(runSync({ ...config, signal: controller.signal }, options(config, { runProcess })), { code: 'TASK_INTERRUPTED' });
  assert.equal(uploaded, true);
  const before = await f.head(), count = await f.count();
  assert.equal((await getSyncStatus(config)).pending, true);
  const oldCheckout = path.join(config.runtimeRoot, 'sync', 'checkout', '.git'); await fs.mkdir(oldCheckout, {recursive:true});
  await fs.writeFile(path.join(oldCheckout, 'index.lock'), 'Synthetic abandoned old checkout');
  const resumed = await runSync(config, options(config));
  assert.equal(resumed.state, 'synced', JSON.stringify(resumed)); assert.equal(resumed.pending, false);
  assert.equal(await f.head(), before); assert.equal(await f.count(), count);
});
