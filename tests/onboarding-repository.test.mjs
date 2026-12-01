import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createDiaryRepository, initializeDiaryRepository, inspectDiaryRepository, readExistingDiaryRemote, readOnlyGit } from '../app/onboarding-repository.mjs';
import { publishSource } from '../core/source-packet.mjs';
import { DAY_BOUNDARY_VERSION, hash, inside } from '../core/common.mjs';
import { withUserDataLock, writePreferencePatch } from '../core/preferences.mjs';

import { scriptsRoot, fixturesRoot, options, git, fixture, filesystemDigest, packet } from './helpers/onboarding-repository.mjs';

test('shared interface preferences remain compatible with read-only inspection and repeated joining', async t => {
  const f = await fixture(t), diaryId = crypto.randomUUID(), config = { ...f.config, dataRoot: f.seed };
  await publishSource(config, packet(f.config));
  await fs.writeFile(path.join(f.seed, '.aidiary.json'), JSON.stringify({ schema_version: 1, application: 'aidiary', diary_id: diaryId }));
  await withUserDataLock(config, () => writePreferencePatch(config, { uiLanguage: 'zh', port: 4411, syncIntervalMs: 300000 }));
  await f.commit(['sources', '.aidiary.json', 'preferences.json', 'preferences']);
  const before = await filesystemDigest(f.root), head = await f.head();
  assert.equal((await inspectDiaryRepository(f.config, { ...options, remote: f.remote })).diary_id, diaryId);
  assert.equal(await filesystemDigest(f.root), before);
  assert.equal((await initializeDiaryRepository(f.config, { ...options, remote: f.remote })).head, head);
  assert.equal(JSON.parse(await f.show('preferences.json')).uiLanguage, 'zh');
});

test('malformed shared interface preferences cannot bless a marked diary or receive uploads', async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.seed, '.aidiary.json'), JSON.stringify({ schema_version: 1, application: 'aidiary', diary_id: crypto.randomUUID() }));
  await fs.writeFile(path.join(f.seed, 'preferences.json'), JSON.stringify({ schema_version: 1, uiLanguage: 'invalid' }));
  await f.commit(['.aidiary.json', 'preferences.json']);
  const before = await filesystemDigest(f.root), head = await f.head();
  await assert.rejects(inspectDiaryRepository(f.config, { ...options, remote: f.remote }), { code: 'ONBOARDING_REPOSITORY_INCOMPATIBLE' });
  await assert.rejects(initializeDiaryRepository(f.config, { ...options, remote: f.remote }), { code: 'ONBOARDING_REPOSITORY_INCOMPATIBLE' });
  assert.equal(await f.head(), head); assert.equal(await filesystemDigest(f.root), before);
});

test('empty bare inspection is genuinely read-only, including a fresh absent runtime/data directory', async t => {
  const f = await fixture(t), before = await filesystemDigest(f.root);
  const result = await inspectDiaryRepository(f.config, { ...options, remote: f.remote });
  assert.deepEqual(result, { remote: f.remote, type: 'empty', diary_id: null, branch: 'main', head: null, private: true, writable: true });
  assert.equal(await filesystemDigest(f.root), before);
  assert.equal(await fs.stat(f.config.runtimeRoot).catch(() => null), null);
  assert.equal(await fs.stat(f.config.dataRoot).catch(() => null), null);
});

test('records repositories inspect and join without upgrading or requiring a legacy source tree', async t => {
  const f = await fixture(t), diaryId = crypto.randomUUID();
  await fs.mkdir(path.join(f.seed, 'published'), { recursive: true });
  await fs.writeFile(path.join(f.seed, 'published', 'protocol.json'), JSON.stringify({ schema_version: 2, application: 'vibedays', epoch: 1, diary_id: diaryId }));
  await f.commit(['published']);
  const before = await filesystemDigest(f.root), head = await f.head();
  const inspected = await inspectDiaryRepository(f.config, { ...options, remote: f.remote });
  assert.equal(inspected.type, 'records'); assert.equal(inspected.storage_version, 2); assert.equal(inspected.diary_id, diaryId);
  assert.equal((await initializeDiaryRepository(f.config, { ...options, remote: f.remote })).head, head);
  assert.equal(await filesystemDigest(f.root), before);
});

test('records protocol cannot hide a conflicting diary identity or an unrelated source root', async t => {
  const f = await fixture(t), diaryId = crypto.randomUUID();
  await fs.mkdir(path.join(f.seed, 'published'), { recursive: true });
  await fs.writeFile(path.join(f.seed, 'published', 'protocol.json'), JSON.stringify({ schema_version: 2, application: 'vibedays', epoch: 1, diary_id: diaryId }));
  await fs.writeFile(path.join(f.seed, '.aidiary.json'), JSON.stringify({ schema_version: 1, application: 'aidiary', diary_id: crypto.randomUUID() }));
  await f.commit(['published', '.aidiary.json']);
  await assert.rejects(inspectDiaryRepository(f.config, { ...options, remote: f.remote }), { code: 'ONBOARDING_REPOSITORY_INCOMPATIBLE' });
  await fs.writeFile(path.join(f.seed, '.aidiary.json'), JSON.stringify({ schema_version: 1, application: 'aidiary', diary_id: diaryId }));
  await fs.writeFile(path.join(f.seed, 'ordinary-code.js'), 'throw new Error("Synthetic unrelated code");\n');
  await f.commit(['.aidiary.json', 'ordinary-code.js']);
  await assert.rejects(inspectDiaryRepository(f.config, { ...options, remote: f.remote }), { code: 'ONBOARDING_REPOSITORY_INCOMPATIBLE' });
});

test('empty initialization seeds main with only marker and preserves its identity on repeat', async t => {
  const f = await fixture(t);
  const first = await initializeDiaryRepository(f.config, { ...options, remote: f.remote });
  assert.equal(first.type, 'aidiary'); assert.equal(first.branch, 'main'); assert.match(first.diary_id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(JSON.parse(await f.show('.aidiary.json')), { schema_version: 1, application: 'aidiary', diary_id: first.diary_id });
  assert.equal(await git(f.remote, ['ls-tree', '-r', '--name-only', 'main'], f.root), '.aidiary.json');
  assert.equal(await git(f.remote, ['log', '-1', '--format=%an|%ae|%cn|%ce', 'main'], f.root), 'VibeDays Sync|sync@vibedays.local|VibeDays Sync|sync@vibedays.local');
  const second = await initializeDiaryRepository({ ...f.config, dataRemote: f.remote, diaryId: first.diary_id }, options);
  assert.equal(second.diary_id, first.diary_id); assert.equal(second.head, first.head);
  assert.equal(await fs.stat(f.config.dataRoot).catch(() => null), null, 'isolated initialization never creates or changes the data checkout');
});

test('legacy sources validate before marker upgrade, retain every existing source blob, and then inspect without mutation', async t => {
  const f = await fixture(t);
  await publishSource({ ...f.config, dataRoot: f.seed }, packet(f.config)); await f.commit(['sources']);
  const initialHead = await f.head(), sourceTree = await git(f.remote, ['ls-tree', '-r', 'main', 'sources'], f.root);
  const legacy = await inspectDiaryRepository(f.config, { ...options, remote: f.remote });
  assert.equal(legacy.type, 'legacy'); assert.equal(legacy.diary_id, null);
  const upgraded = await initializeDiaryRepository(f.config, { ...options, remote: f.remote });
  assert.equal(upgraded.type, 'aidiary'); assert.notEqual(upgraded.head, initialHead);
  assert.equal(await git(f.remote, ['ls-tree', '-r', 'main', 'sources'], f.root), sourceTree);
  assert.equal(await git(f.remote, ['diff-tree', '--no-commit-id', '--name-only', '-r', 'main'], f.root), '.aidiary.json');
  const before = await filesystemDigest(f.root);
  assert.equal((await inspectDiaryRepository(f.config, { ...options, remote: f.remote })).diary_id, upgraded.diary_id);
  assert.equal(await filesystemDigest(f.root), before);
});

test('ordinary nonempty code repositories are rejected without any write or upload', async t => {
  const f = await fixture(t); await fs.writeFile(path.join(f.seed, 'index.js'), 'console.log("ordinary project");\n'); await f.commit(['index.js']);
  const before = await filesystemDigest(f.root), head = await f.head();
  await assert.rejects(inspectDiaryRepository(f.config, { ...options, remote: f.remote }), { code: 'ONBOARDING_REPOSITORY_INCOMPATIBLE' });
  await assert.rejects(initializeDiaryRepository(f.config, { ...options, remote: f.remote }), { code: 'ONBOARDING_REPOSITORY_INCOMPATIBLE' });
  assert.equal(await f.head(), head); assert.equal(await filesystemDigest(f.root), before);
});

test('a marker does not bless code, and malformed markers are rejected', async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.seed, '.aidiary.json'), JSON.stringify({ schema_version: 1, application: 'aidiary', diary_id: crypto.randomUUID() }));
  await fs.writeFile(path.join(f.seed, 'app.py'), 'print("not diary data")\n'); await f.commit(['.aidiary.json', 'app.py']);
  await assert.rejects(inspectDiaryRepository(f.config, { ...options, remote: f.remote }), { code: 'ONBOARDING_REPOSITORY_INCOMPATIBLE' });
  await git(f.seed, ['rm', 'app.py'], f.root); await fs.writeFile(path.join(f.seed, '.aidiary.json'), '{"schema_version":1,"application":"other","diary_id":"invalid"}'); await f.commit(['.aidiary.json']);
  await assert.rejects(inspectDiaryRepository(f.config, { ...options, remote: f.remote }), { code: 'ONBOARDING_MARKER_INVALID' });
});

test('malformed legacy published data never receives a marker', async t => {
  const f = await fixture(t);
  await fs.mkdir(path.join(f.seed, 'sources', 'codex-test', 'days'), { recursive: true });
  await fs.writeFile(path.join(f.seed, 'sources', 'codex-test', 'source.json'), JSON.stringify({ schema_version: 1, source_id: 'codex-test', kind: 'codex', timezone: 'Asia/Shanghai' }));
  await fs.writeFile(path.join(f.seed, 'sources', 'codex-test', 'days', '2026-10-01.json'), '{broken'); await f.commit(['sources']);
  const head = await f.head();
  await assert.rejects(initializeDiaryRepository(f.config, { ...options, remote: f.remote }), { code: 'ONBOARDING_REPOSITORY_INCOMPATIBLE' });
  assert.equal(await f.head(), head);
});

test('existing marked repositories still validate their published data before onboarding accepts them', async t => {
  const f = await fixture(t);
  await publishSource({ ...f.config, dataRoot: f.seed }, packet(f.config));
  await fs.writeFile(path.join(f.seed, '.aidiary.json'), JSON.stringify({ schema_version: 1, application: 'aidiary', diary_id: crypto.randomUUID() }));
  const active = JSON.parse(await fs.readFile(path.join(f.seed, 'sources', f.config.sourceId, 'active.json'), 'utf8'));
  await fs.writeFile(path.join(f.seed, 'sources', f.config.sourceId, 'versions', active.version, 'days', '2026-10-01.json'), '{broken');
  await f.commit(['sources', '.aidiary.json']);
  const head = await f.head();
  await assert.rejects(initializeDiaryRepository(f.config, { ...options, remote: f.remote }), { code: 'ONBOARDING_REPOSITORY_INCOMPATIBLE' });
  assert.equal(await f.head(), head);
});

test('an interrupted empty seed resumes with the same identity and does not force-push', async t => {
  const f = await fixture(t);
  const runProcess = async (executable, args, parameters) => {
    if (args.includes('push')) return { code: 1, stdout: Buffer.from(''), stderr: 'network unavailable' };
    return new Promise((resolve, reject) => {
      const child = spawn(executable, args, { cwd: parameters.cwd, env: parameters.env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
      const output = [], errors = [];
      child.stdout.on('data', chunk => output.push(chunk)); child.stderr.on('data', chunk => errors.push(chunk));
      child.on('error', reject); child.on('close', code => resolve({ code, stdout: Buffer.concat(output), stderr: Buffer.concat(errors).toString('utf8') }));
      child.stdin.end(parameters.input);
    });
  };
  await assert.rejects(initializeDiaryRepository(f.config, { ...options, remote: f.remote, runProcess }), { code: 'SYNC_GIT_FAILED' });
  assert.equal((await inspectDiaryRepository(f.config, { ...options, remote: f.remote })).type, 'empty');
  const directories = await fs.readdir(path.join(f.config.runtimeRoot, 'onboarding', 'repositories'));
  const candidate = JSON.parse(await fs.readFile(path.join(f.config.runtimeRoot, 'onboarding', 'repositories', directories[0], 'checkout', '.aidiary.json'), 'utf8'));
  const resumed = await initializeDiaryRepository(f.config, { ...options, remote: f.remote });
  assert.equal(resumed.diary_id, candidate.diary_id);
  assert.equal(await git(f.remote, ['rev-list', '--count', 'main'], f.root), '1');
});

test('private and write-access denials happen before checkout/runtime creation', async t => {
  const f = await fixture(t), before = await filesystemDigest(f.root);
  for (const [metadata, code] of [[{ private: false, writable: true }, 'ONBOARDING_REPOSITORY_PUBLIC'], [{ private: true, writable: false }, 'ONBOARDING_REPOSITORY_READ_ONLY']]) {
    await assert.rejects(initializeDiaryRepository(f.config, { ...options, remote: f.remote, inspectHost: async () => metadata }), { code });
  }
  assert.equal(await filesystemDigest(f.root), before);
});

test('binding guards refuse another remote and diary identity, leaving current data untouched', async t => {
  const f = await fixture(t);
  const initialized = await initializeDiaryRepository(f.config, { ...options, remote: f.remote });
  const alternate = path.join(f.root, 'other.git'); await fs.mkdir(alternate); await git(alternate, ['init', '--bare', '--initial-branch=main'], f.root);
  const before = await filesystemDigest(f.root);
  await assert.rejects(initializeDiaryRepository({ ...f.config, dataRemote: f.remote }, { ...options, remote: alternate }), { code: 'ONBOARDING_BINDING_CONFLICT' });
  await assert.rejects(initializeDiaryRepository({ ...f.config, diaryId: crypto.randomUUID() }, { ...options, remote: f.remote }), { code: 'ONBOARDING_BINDING_CONFLICT' });
  assert.equal(await filesystemDigest(f.root), before);
  assert.equal(await f.head(), initialized.head);
});

test('existing data checkout origin protects an installation even without saved config remote', async t => {
  const f = await fixture(t);
  await fs.mkdir(f.config.dataRoot); await git(f.config.dataRoot, ['init', '--initial-branch=main'], f.root);
  await git(f.config.dataRoot, ['remote', 'add', 'origin', f.remote], f.root);
  const other = path.join(f.root, 'other.git'); await fs.mkdir(other); await git(other, ['init', '--bare', '--initial-branch=main'], f.root);
  const before = await filesystemDigest(f.root);
  await assert.rejects(inspectDiaryRepository(f.config, { ...options, remote: other }), { code: 'ONBOARDING_BINDING_CONFLICT' });
  assert.equal(await filesystemDigest(f.root), before);
  const origin = await readOnlyGit(f.config, ['remote', 'get-url', 'origin']);
  assert.equal(origin.stdout.toString('utf8').trim(), f.remote);
  await assert.rejects(readOnlyGit(f.config, ['remote', 'set-url', 'origin', other]), { code: 'ONBOARDING_READ_ONLY_COMMAND' });
  await assert.rejects(readOnlyGit(f.config, ['show', '--output=' + path.join(f.root, 'unwanted')]), { code: 'ONBOARDING_READ_ONLY_COMMAND' });
});

test('existing origins are read without mutations from ordinary checkouts and linked Git files', async t => {
  const f = await fixture(t);
  await git(f.seed, ['commit', '--allow-empty', '-m', 'Synthetic origin lookup fixture'], f.root);
  await git(f.seed, ['worktree', 'add', '--detach', f.config.dataRoot, 'HEAD'], f.root);
  assert.equal((await fs.stat(path.join(f.config.dataRoot, '.git'))).isFile(), true);
  const before = await filesystemDigest(f.root);
  assert.equal(await readExistingDiaryRemote({ ...f.config, dataRoot: f.seed }), f.remote);
  assert.equal(await readExistingDiaryRemote(f.config), f.remote);
  assert.equal(await filesystemDigest(f.root), before);
});

test('origin discovery survives a legacy Git ownership rejection without creating trust configuration', async t => {
  const f = await fixture(t), config = { ...f.config, dataRoot: f.seed }, before = await filesystemDigest(f.root);
  const runProcess = async (_executable, args, parameters) => {
    assert.equal(parameters.env.GIT_OPTIONAL_LOCKS, '0');
    return args.includes('--git-dir=' + path.join(f.seed, '.git'))
      ? { code: 0, stdout: Buffer.from(f.remote + '\n'), stderr: '' }
      : { code: 128, stdout: Buffer.from(''), stderr: 'fatal: unsafe repository; command-scoped safe.directory ignored' };
  };
  assert.equal((await readOnlyGit(config, ['remote', 'get-url', 'origin'], { allowFailure: true, runProcess })).code, 128);
  assert.equal(await readExistingDiaryRemote(config, { runProcess }), f.remote);
  assert.equal(await filesystemDigest(f.root), before);
});

test('absent checkouts and missing origins remain unconfigured without creating files', async t => {
  const f = await fixture(t), absent = await filesystemDigest(f.root);
  assert.equal(await readExistingDiaryRemote(f.config, { runProcess: async () => assert.fail('an absent checkout must not launch Git') }), null);
  assert.equal(await filesystemDigest(f.root), absent);
  await fs.mkdir(f.config.dataRoot); await git(f.config.dataRoot, ['init', '--initial-branch=main'], f.root);
  const before = await filesystemDigest(f.root);
  assert.equal(await readExistingDiaryRemote(f.config), null);
  assert.equal(await filesystemDigest(f.root), before);
});

test('a broken existing checkout reports a sanitized Git error instead of forgetting its repository binding', async t => {
  const f = await fixture(t), config = { ...f.config, dataRoot: f.seed };
  await fs.appendFile(path.join(f.seed, '.git', 'config'), '\n[synthetic-secret-do-not-expose\n');
  const before = await filesystemDigest(f.root);
  const sanitized = error => error.code === 'ONBOARDING_GIT_FAILED' && !error.message.includes('synthetic-secret-do-not-expose');
  await assert.rejects(readExistingDiaryRemote(config), sanitized);
  await assert.rejects(inspectDiaryRepository(config, { ...options, remote: f.remote }), sanitized);
  assert.equal(await filesystemDigest(f.root), before);
});

test('local test remotes need explicit opt-in, and credential-bearing or unsafe addresses never launch tools', async t => {
  const f = await fixture(t);
  await assert.rejects(inspectDiaryRepository(f.config, { remote: f.remote }), { code: 'ONBOARDING_REMOTE_UNSUPPORTED' });
  const addresses = ['https://secret@github.com/owner/diary.git', 'https://github.com/owner/diary.git?secret=hidden', 'file:///tmp/repo', 'ext::unsafe', '-option', 'https://example.com/owner/diary.git', 'https://github.com/owner/../repo.git'];
  for (const remote of addresses) await assert.rejects(inspectDiaryRepository(f.config, { remote, runGh: async () => assert.fail('unsafe remote launched gh') }));
});

test('GitHub inspection uses only read-only commands and does not write fresh-installation state', async t => {
  const f = await fixture(t), before = await filesystemDigest(f.root), calls = [], diaryId = crypto.randomUUID(), sha = 'a'.repeat(40), blobSha = 'b'.repeat(40);
  const runGh = async (executable, args) => {
    calls.push(args); assert.equal(executable, 'gh');
    let value;
    if (args[0] === 'repo') value = { isPrivate: true, viewerPermission: 'WRITE', defaultBranchRef: { name: 'main' } };
    else if (args[1].endsWith('/branches/main')) value = { commit: { sha, commit: { tree: { sha } } } };
    else if (args[1].includes('/git/trees/')) value = { truncated: false, tree: [{ path: '.aidiary.json', type: 'blob', mode: '100644', sha: blobSha }] };
    else value = { encoding: 'base64', size: 120, content: Buffer.from(JSON.stringify({ schema_version: 1, application: 'aidiary', diary_id: diaryId })).toString('base64') };
    return { code: 0, stdout: Buffer.from(JSON.stringify(value)), stderr: '' };
  };
  const result = await inspectDiaryRepository(f.config, { remote: 'https://github.com/user/diary.git', ghExecutable: 'gh', runGh });
  assert.equal(result.diary_id, diaryId); assert.equal(result.head, sha); assert.equal(calls.length, 4);
  assert.ok(calls.every(args => args[0] === 'repo' && args[1] === 'view' || args[0] === 'api'));
  assert.equal(await filesystemDigest(f.root), before);
});

test('explicit creation makes only a private GitHub repository and sanitizes authentication failures', async t => {
  const f = await fixture(t), calls = [];
  await assert.rejects(createDiaryRepository(f.config, { owner: 'user', name: 'diary' }), { code: 'ONBOARDING_CREATE_NOT_REQUESTED' });
  const result = await createDiaryRepository(f.config, { owner: 'user', name: 'diary', create: true, runGh: async (executable, args) => {
    calls.push(args); return { code: 0, stdout: Buffer.from(args[1] === 'create' ? '' : JSON.stringify({ isPrivate: true, viewerPermission: 'ADMIN', defaultBranchRef: null })), stderr: '' };
  } });
  assert.equal(result.type, 'empty'); assert.ok(calls[0].includes('--private')); assert.ok(!calls[0].includes('--clone'));
  await assert.rejects(inspectDiaryRepository(f.config, { remote: 'https://github.com/user/diary.git', runGh: async () => ({ code: 1, stdout: Buffer.from(''), stderr: 'token secret_value_here: authentication failed' }) }), error => error.code === 'ONBOARDING_GITHUB_AUTH_REQUIRED' && !error.message.includes('secret_value_here'));
});

test('missing GitHub CLI reports project-local installation and user login without installing or writing state', async t => {
  const f = await fixture(t), before = await filesystemDigest(f.root);
  await assert.rejects(inspectDiaryRepository(f.config, {
    remote: 'https://github.com/user/diary.git',
    runGh: async () => { throw Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }); },
  }), error => error.code === 'ONBOARDING_GITHUB_CLI_REQUIRED' && error.message.includes('install gh inside this project') && error.message.includes('user to complete GitHub sign-in'));
  assert.equal(await filesystemDigest(f.root), before, 'dependency detection does not install gh or create configuration');
});
