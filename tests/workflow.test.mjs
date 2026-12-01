import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runUpdate, requestUpdate } from '../core/workflow.mjs';
import { normalizeSourcePath, findCodexExecutable, scriptsRoot, workspaceRoot, readJson, hash, inside } from '../core/common.mjs';
import { readDay, effectiveSourceRoot } from '../core/engine.mjs';
import { capturePublishedSource, validatePublishedTree } from '../core/source-packet.mjs';
import { runSync, getSyncStatus, readRemoteSnapshot } from '../core/sync.mjs';

const mockCollector = { acquireCollectorLock: async () => ({ release: async () => {} }), prepareCollectorConfig: async config => config, recordCollectorPublication: async () => {} };

test('Windows identities remain stable; Linux paths preserve case', async () => {
  assert.equal(normalizeSourcePath('C:\\Work\\Example\\', 'linux'), 'c:/work/example');
  assert.equal(normalizeSourcePath('/srv/Example', 'linux'), '/srv/Example');
  assert.notEqual(normalizeSourcePath('/srv/Example', 'linux'), normalizeSourcePath('/srv/example', 'linux'));
  assert.equal(await findCodexExecutable('/not-a-real-home', 'linux', { pathEnv: '' }), 'codex');
});
test('update pulls before summarizing, publishes display, then uploads without discarding work offline', async () => {
  const calls = [], config = { dataRoot: import.meta.dirname, sourceId: 'codex-workflow' };
  const result = await runUpdate(config, {
    ...mockCollector,
    runSync: async (_config, options) => { calls.push(options.pullOnly ? 'pull' : 'push'); throw new Error('offline'); },
    assertUpdateWriter: async () => {},
    publishedSourceInputHash: async () => null,
    runUpdate: async () => { calls.push('summary'); return { state: 'completed' }; },
    prepareSourcePacket: async () => { calls.push('packet'); return {}; },
    publishSource: async () => { calls.push('publish'); return {}; },
  });
  assert.deepEqual(calls, ['pull', 'summary', 'packet', 'publish', 'push']);
  assert.equal(result.state, 'completed');
});
test('view-only and external adapters cannot trigger Codex models', () => {
  assert.deepEqual(requestUpdate({ viewer: true }), { accepted: false, reason: 'view_only' });
  assert.deepEqual(requestUpdate({ sourceKind: 'cursor' }), { accepted: false, reason: 'adapter_required' });
});

test('source identity conflicts stop before any model work', async () => {
  let invoked = false;
  await assert.rejects(runUpdate({ dataRoot: import.meta.dirname, sourceId: 'codex-conflict' }, {
    ...mockCollector,
    runSync: async () => ({ state: 'failed', code: 'SYNC_WRITER_CONFLICT' }),
    runUpdate: async () => { invoked = true; },
  }), { code: 'SYNC_WRITER_CONFLICT' });
  assert.equal(invoked, false);
});

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'workflow-publish-'));
  t.after(async () => { assert.ok(inside(parent, root)); await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  await fs.mkdir(path.join(root, 'data'));
  await fs.mkdir(path.join(root, 'runtime'));
  return { scriptsRoot, workspaceRoot, runtimeRoot: path.join(root, 'runtime'), dataRoot: path.join(root, 'data'), sourceId: 'codex-workflow-test', writerId: 'writer-workflow-test', sourceKind: 'codex', sourceLabel: 'Linux Codex', timezone: 'Asia/Shanghai', dayBoundaryHour: 4, model: 'gpt-6-luna', reasoning: 'high', codexHome: null };
}
function material(date, revision = 1) {
  return { date, inputHash: hash({ date, revision }), coverage: { status: 'complete', errors: [] }, messages: [{ sessionId: 's1', projectId: 'project-one', projectName: '测试项目', text: '已实现并验证', timestamp: date + 'T08:00:00Z' }] };
}
function snapshot(days) { return { days, projects: [{ id: 'project-one', name: '测试项目', paths: [] }], stats: { days: days.length }, errors: [], day_boundary_hour: 4 }; }
function summary(brief) { return { projects: [{ project_id: 'project-one', project_name: '测试项目', brief, work: ['实现'], results: ['验证'], blockers: [], next_steps: [], source_refs: ['s1'] }] }; }

test('native workflow retires a corrected empty day through the public publisher after replacement succeeds', async t => {
  const config = await fixture(t), calls = [];
  let moved = false, failed = false;
  const dependencies = { runSync: async () => ({ state: 'success' }), engineDependencies: {
    collectSnapshot: async () => moved ? { ...snapshot([material('2026-10-11'), material('2026-10-12')]), retired_dates: ['2026-10-09'] } : snapshot([material('2026-10-09'), material('2026-10-10')]),
    summarizeDay: async (_, day) => { calls.push(day.date); if (failed && day.date === '2026-10-12') throw new Error('Synthetic later replacement failure'); return summary('Date ' + day.date); },
  } };
  const first = await runUpdate(config, dependencies), before = await effectiveSourceRoot(config);
  const original = await fs.readFile(path.join(before, 'days', '2026-10-09.json')), unrelated = await fs.readFile(path.join(before, 'days', '2026-10-10.json'));
  moved = true; failed = true;
  await assert.rejects(runUpdate(config, dependencies), /Synthetic later/);
  assert.equal(await effectiveSourceRoot(config), before); assert.deepEqual(await fs.readFile(path.join(before, 'days', '2026-10-09.json')), original);
  failed = false;
  const resumed = await runUpdate(config, dependencies), current = await effectiveSourceRoot(config);
  assert.notEqual(resumed.publication.version, first.publication.version);
  assert.equal(await readDay(config, '2026-10-09'), null); assert.deepEqual(await fs.readFile(path.join(current, 'days', '2026-10-10.json')), unrelated);
  assert.ok(await readDay(config, '2026-10-11')); assert.ok(await readDay(config, '2026-10-12'));
  assert.deepEqual(calls, ['2026-10-09', '2026-10-10', '2026-10-11', '2026-10-12', '2026-10-12']);
  assert.equal((await readJson(path.join(current, 'display.json'))).anchors['2026-10-09'], undefined);
  const marker = await readJson(path.join(current, 'publication.json'));
  assert.deepEqual(marker.retired_dates, ['2026-10-09']); assert.equal(marker.retirement_hash, hash(marker.retired_dates));
  const count = calls.length, repeat = await runUpdate(config, dependencies);
  assert.equal(calls.length, count); assert.equal(repeat.publication.changed, false); assert.equal(await effectiveSourceRoot(config), current);
  await validatePublishedTree(config.dataRoot);
});

test('native collection publishes through the public packet and failed queues keep old bytes plus private checkpoints', async t => {
  const config = await fixture(t), calls = [];
  let revision = 1, fail = false;
  const dependencies = { runSync: async () => ({ state: 'success' }), engineDependencies: {
    collectSnapshot: async () => snapshot([material('2026-10-09', revision), material('2026-10-10', revision)]),
    summarizeDay: async (_, day) => { calls.push([day.date, revision]); if (fail && day.date === '2026-10-10') throw new Error('model offline'); return summary('有效版本 ' + revision); },
  } };
  const first = await runUpdate(config, dependencies), oldRoot = await effectiveSourceRoot(config);
  assert.match(first.publication.version, /^packet-/);
  const oldBytes = await fs.readFile(path.join(oldRoot, 'days', '2026-10-09.json'));
  assert.equal((await readDay(config, '2026-10-09')).projects[0].brief, '有效版本 1');
  revision = 2; fail = true;
  await assert.rejects(runUpdate(config, dependencies), /model offline/);
  assert.equal(await effectiveSourceRoot(config), oldRoot);
  assert.deepEqual(await fs.readFile(path.join(oldRoot, 'days', '2026-10-09.json')), oldBytes);
  fail = false;
  const second = await runUpdate(config, dependencies);
  assert.deepEqual(calls, [['2026-10-09', 1], ['2026-10-10', 1], ['2026-10-09', 2], ['2026-10-10', 2], ['2026-10-10', 2]]);
  assert.notEqual(second.publication.version, first.publication.version);
  assert.deepEqual(await fs.readFile(path.join(oldRoot, 'days', '2026-10-09.json')), oldBytes);
  assert.equal((await readDay(config, '2026-10-09')).projects[0].brief, '有效版本 2');
  const published = await capturePublishedSource(config);
  assert.ok(published.files.some(file => file.path.includes('/' + first.publication.version + '/days/')));
  assert.ok(published.files.some(file => file.path.includes('/' + second.publication.version + '/days/')));
  await validatePublishedTree(config.dataRoot);
  const third = await runUpdate(config, dependencies);
  assert.equal(third.publication.changed, false);
  assert.equal(third.publication.version, second.publication.version);
  assert.equal(calls.length, 5);
});

test('failed public pointer replacement can retry without another model call and leaves unexposed candidates out of capture', async t => {
  const config = await fixture(t), base = path.join(config.dataRoot, 'sources', config.sourceId);
  let revision = 1, calls = 0;
  const dependencies = { runSync: async () => ({ state: 'success' }), engineDependencies: {
    collectSnapshot: async () => snapshot([material('2026-10-10', revision)]),
    summarizeDay: async () => { calls++; return summary('完整版本 ' + revision); },
  } };
  await runUpdate(config, dependencies);
  const first = await readJson(path.join(base, 'active.json'));
  const rename = fs.rename; let blocked = true;
  t.mock.method(fs, 'rename', async (...args) => {
    if (blocked && args[1] === path.join(base, 'active.json')) throw Object.assign(new Error('pointer unavailable'), { code: 'EIO' });
    return rename(...args);
  });
  revision = 2;
  await assert.rejects(runUpdate(config, dependencies), { code: 'EIO' });
  assert.deepEqual(await readJson(path.join(base, 'active.json')), first);
  assert.equal((await readJson(path.join(config.runtimeRoot, 'status.json'))).phase, 'publish');
  const captured = await capturePublishedSource(config);
  assert.equal(new Set(captured.files.filter(file => /\/versions\//.test(file.path)).map(file => file.path.split('/')[3])).size, 1);
  blocked = false;
  await runUpdate(config, dependencies);
  assert.equal(calls, 2);
  assert.equal((await readDay(config, '2026-10-10')).projects[0].brief, '完整版本 2');
});

test('a linked collector runtime is rejected before creating state or invoking a model', async t => {
  const config = await fixture(t), target = path.join(config.dataRoot, 'linked-target');
  await fs.mkdir(config.runtimeRoot, { recursive: true });
  await fs.mkdir(target, { recursive: true });
  await fs.symlink(target, path.join(config.runtimeRoot, 'collector-data'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(runUpdate(config, { runSync: async () => ({}), engineDependencies: { collectSnapshot: async () => { throw new Error('source scan forbidden'); } } }), { code: 'SOURCE_SYMLINK' });
  assert.deepEqual(await fs.readdir(target), []);
});

test('native workflow uploads to a project-local Git remote, remains idempotent, and offline recovery syncs without scanning or models', async t => {
  const config = await fixture(t), root = path.dirname(config.runtimeRoot), remote = path.join(root, 'remote.git'), seed = path.join(root, 'seed');
  const execute = promisify(execFile);
  const git = async (cwd, args) => (await execute('git', ['-c', 'user.name=Collector tests', '-c', 'user.email=collector@localhost', '-c', 'commit.gpgSign=false', ...args], { cwd, env: { ...process.env, TMPDIR: root, TEMP: root, TMP: root } })).stdout.trim();
  await fs.mkdir(remote); await fs.mkdir(seed);
  await git(remote, ['init', '--bare', '--initial-branch=main']);
  await git(seed, ['init', '--initial-branch=main']);
  await fs.writeFile(path.join(seed, 'README.md'), 'Project-local collector test remote\n');
  await git(seed, ['add', 'README.md']); await git(seed, ['commit', '-m', 'Seed collector test remote']);
  await git(seed, ['remote', 'add', 'origin', remote]); await git(seed, ['push', 'origin', 'main']);
  config.dataRemote = remote;
  let revision = 1, scans = 0, models = 0;
  const dependencies = { engineDependencies: {
    collectSnapshot: async () => { scans++; return snapshot([material('2026-10-10', revision)]); },
    summarizeDay: async () => { models++; return summary('完整远端版本 ' + revision); },
  } };
  await runUpdate(config, dependencies);
  assert.equal((await getSyncStatus(config)).pending, false);
  const initialHead = await git(remote, ['rev-parse', 'main']);
  await runUpdate(config, dependencies);
  assert.equal(await git(remote, ['rev-parse', 'main']), initialHead);
  assert.equal(models, 1);
  const initialRead = await readRemoteSnapshot(config);
  revision = 2;
  await runUpdate({ ...config, dataRemote: path.join(root, 'offline.git') }, dependencies);
  assert.equal((await getSyncStatus(config)).state, 'offline');
  assert.equal((await getSyncStatus(config)).pending, true);
  assert.deepEqual(await readRemoteSnapshot(config), initialRead);
  const beforeRecovery = { scans, models };
  assert.equal((await runSync(config)).state, 'synced');
  assert.deepEqual({ scans, models }, beforeRecovery);
  assert.equal((await getSyncStatus(config)).pending, false);
  assert.equal(await git(remote, ['rev-list', '--count', 'main']), '3');
  const viewer = { ...config, runtimeRoot: path.join(root, 'independent-viewer'), dataRoot: path.join(root, 'viewer-data'), sourceId: 'viewer', writerId: null, viewer: true, codexHome: null, codexExe: null };
  await fs.mkdir(viewer.dataRoot); await fs.mkdir(viewer.runtimeRoot);
  assert.equal((await runSync(viewer, { pullOnly: true })).state, 'synced');
  const downloaded = await readRemoteSnapshot(viewer);
  const sourceBase = path.join(downloaded.root, 'sources', config.sourceId), active = await readJson(path.join(sourceBase, 'active.json'));
  const day = await readJson(path.join(sourceBase, 'versions', active.version, 'days', '2026-10-10.json'));
  assert.equal(day.projects[0].brief, '完整远端版本 2');
  assert.deepEqual({ scans, models }, beforeRecovery);
});
