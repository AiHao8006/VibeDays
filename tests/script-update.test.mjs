import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { scriptsRoot } from '../shared/paths.mjs';
import { inside } from '../core/common.mjs';
import { updateScripts } from '../app/script-update.mjs';

async function fixture(t) {
  const fixtures = path.join(scriptsRoot, '.local', 'script-update-tests'); await fs.mkdir(fixtures, { recursive: true });
  const root = await fs.mkdtemp(path.join(fixtures, 'case-'));
  t.after(async () => { assert.ok(inside(fixtures, root)); await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const remote = path.join(root, 'remote.git'), seed = path.join(root, 'seed'), checkout = path.join(root, 'scripts');
  const env = { ...process.env, TMP: root, TEMP: root, TMPDIR: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, 'empty-global.config'), GIT_TERMINAL_PROMPT: '0' };
  for (const key of Object.keys(env)) if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|CONFIG_PARAMETERS|CONFIG_COUNT)$/.test(key) || /^GIT_CONFIG_(KEY|VALUE)_/.test(key) || /^GIT_TRACE/.test(key)) delete env[key];
  await fs.writeFile(env.GIT_CONFIG_GLOBAL, '');
  const git = (cwd, args) => new Promise((resolve, reject) => {
    const child = spawn('git', ['-c', 'safe.directory=' + cwd.replaceAll('\\', '/'), '-c', 'user.name=Script updater tests', '-c', 'user.email=tests@localhost', '-c', 'commit.gpgSign=false', '-c', 'core.autocrlf=false', '-c', 'core.hooksPath=' + path.join(root, 'no-hooks'), ...args], { cwd, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = ''; child.stdout.on('data', bytes => stdout += bytes); child.stderr.on('data', bytes => stderr += bytes);
    child.on('error', reject); child.on('close', code => code === 0 ? resolve(stdout.trim()) : reject(new Error(`Fixture Git ${args[0]} failed: ${stderr}`)));
  });
  await fs.mkdir(remote); await fs.mkdir(seed);
  await git(remote, ['init', '--bare', '--initial-branch=main']); await git(seed, ['init', '--initial-branch=main']);
  await fs.writeFile(path.join(seed, '.gitignore'), '.local/\n'); await fs.writeFile(path.join(seed, 'agent.mjs'), '// initial scripts\n');
  await git(seed, ['add', '.']); await git(seed, ['commit', '-m', 'Initial scripts']); await git(seed, ['remote', 'add', 'origin', remote]); await git(seed, ['push', 'origin', 'main']);
  await git(root, ['clone', remote, checkout]);
  const oldRevision = await git(checkout, ['rev-parse', 'HEAD']);
  const advance = async (text = '// updated scripts\n') => { await fs.writeFile(path.join(seed, 'agent.mjs'), text); await git(seed, ['add', 'agent.mjs']); await git(seed, ['commit', '-m', 'Update scripts']); await git(seed, ['push', 'origin', 'main']); return git(seed, ['rev-parse', 'HEAD']); };
  const config = { workspaceRoot: root, scriptsRoot: checkout, localRoot: path.join(checkout, '.local'), runtimeRoot: path.join(checkout, '.local'), sourceId: 'test-source' };
  return { root, remote, seed, checkout, git, config, advance, oldRevision, head: () => git(checkout, ['rev-parse', 'HEAD']) };
}

test('Git updater checks, fast-forwards and no-ops without model, data or remote writes', async t => {
  const f = await fixture(t), next = await f.advance();
  const check = await updateScripts(f.config, { check: true });
  assert.equal(check.state, 'update_available'); assert.equal(check.changed, false); assert.equal(check.old_revision, f.oldRevision); assert.equal(check.new_revision, next);
  assert.equal(await f.head(), f.oldRevision); assert.equal(await fs.readFile(path.join(f.checkout, 'agent.mjs'), 'utf8'), '// initial scripts\n');
  const applied = await updateScripts(f.config);
  assert.equal(applied.state, 'updated'); assert.equal(applied.changed, true); assert.equal(applied.branch, 'main'); assert.equal(applied.upstream, 'origin/main'); assert.equal(applied.restart_required, false);
  assert.equal(await f.head(), next); assert.equal(await fs.readFile(path.join(f.checkout, 'agent.mjs'), 'utf8'), '// updated scripts\n');
  assert.equal((await updateScripts(f.config)).state, 'up_to_date'); assert.equal(await f.git(f.remote, ['rev-parse', 'main']), next);
  assert.equal(await fs.stat(path.join(f.root, 'AIdiaryData')).catch(() => null), null);
  assert.equal(await f.git(f.checkout, ['status', '--porcelain']), '');
});

test('tracked changes and untracked files are preserved and rejected before fetching', async t => {
  for (const filename of ['agent.mjs', 'untracked.txt']) {
    const f = await fixture(t); await f.advance(); await fs.writeFile(path.join(f.checkout, filename), 'keep this local work\n');
    await assert.rejects(updateScripts(f.config), { code: 'SCRIPT_UPDATE_DIRTY' }); assert.equal(await f.head(), f.oldRevision);
    assert.equal(await fs.readFile(path.join(f.checkout, filename), 'utf8'), 'keep this local work\n');
  }
});

test('local-ahead and divergent branches never reset or merge away local commits', async t => {
  for (const divergent of [false, true]) {
    const f = await fixture(t); await fs.writeFile(path.join(f.checkout, 'local.txt'), 'local commit\n');
    await f.git(f.checkout, ['add', 'local.txt']); await f.git(f.checkout, ['commit', '-m', 'Local work']); const local = await f.head();
    if (divergent) await f.advance();
    await assert.rejects(updateScripts(f.config), { code: 'SCRIPT_UPDATE_NOT_FAST_FORWARD' }); assert.equal(await f.head(), local);
    assert.equal(await fs.readFile(path.join(f.checkout, 'local.txt'), 'utf8'), 'local commit\n');
  }
});

test('missing upstream and detached HEAD require explicit branch configuration', async t => {
  for (const detached of [false, true]) {
    const f = await fixture(t); await f.advance();
    await f.git(f.checkout, detached ? ['checkout', '--detach'] : ['branch', '--unset-upstream']);
    await assert.rejects(updateScripts(f.config), { code: 'SCRIPT_UPDATE_UPSTREAM' }); assert.equal(await f.head(), f.oldRevision);
  }
});

test('the configured tracked branch is honored without assuming main', async t => {
  const f = await fixture(t);
  await f.git(f.seed, ['checkout', '-b', 'stable']); await f.git(f.seed, ['push', '-u', 'origin', 'stable']);
  await f.git(f.checkout, ['fetch', 'origin', 'stable']); await f.git(f.checkout, ['checkout', '-b', 'stable', '--track', 'origin/stable']);
  await fs.writeFile(path.join(f.seed, 'agent.mjs'), '// stable release\n'); await f.git(f.seed, ['add', '.']); await f.git(f.seed, ['commit', '-m', 'Stable release']); await f.git(f.seed, ['push', 'origin', 'stable']);
  const applied = await updateScripts(f.config);
  assert.equal(applied.upstream, 'origin/stable'); assert.equal(applied.state, 'updated'); assert.equal(await fs.readFile(path.join(f.checkout, 'agent.mjs'), 'utf8'), '// stable release\n');
});

test('active actions on another profile are refused and their lock survives', async t => {
  const f = await fixture(t); await f.advance();
  const profile = path.join(f.config.localRoot, 'profiles', 'other-source'); await fs.mkdir(profile, { recursive: true });
  const owner = JSON.stringify({ pid: process.pid, instanceId: 'existing-data-action' }); await fs.writeFile(path.join(profile, 'data-action.lock'), owner);
  await assert.rejects(updateScripts(f.config), { code: 'SCRIPT_UPDATE_BUSY' }); assert.equal(await f.head(), f.oldRevision);
  assert.equal(await fs.readFile(path.join(profile, 'data-action.lock'), 'utf8'), owner);
  assert.equal(await fs.stat(path.join(f.config.localRoot, 'configuration.lock')).catch(() => null), null);
});

test('an idle running service is preserved and a successful update reports restart required', async t => {
  const f = await fixture(t); await f.advance(); await fs.mkdir(f.config.localRoot, { recursive: true });
  const owner = JSON.stringify({ pid: process.pid, instanceId: 'existing-service' }); await fs.writeFile(path.join(f.config.localRoot, 'server.lock'), owner);
  const result = await updateScripts(f.config); assert.equal(result.service_running, true); assert.equal(result.restart_required, true);
  assert.equal(await fs.readFile(path.join(f.config.localRoot, 'server.lock'), 'utf8'), owner);
  assert.equal((await updateScripts(f.config)).restart_required, false);
});

test('non-Git releases and linked paths receive actionable errors without creating Git state', async t => {
  const f = await fixture(t), installed = path.join(f.root, 'release'); await fs.mkdir(installed); await fs.writeFile(path.join(installed, 'release-manifest.json'), '{}');
  await assert.rejects(updateScripts({ ...f.config, scriptsRoot: installed }), error => error.code === 'SCRIPT_UPDATE_UNSUPPORTED' && /release-update\.mjs/.test(error.message));
  assert.equal(await fs.stat(path.join(installed, '.git')).catch(() => null), null);
  const linked = path.join(f.root, 'linked'); await fs.symlink(f.checkout, linked, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(updateScripts({ ...f.config, scriptsRoot: linked }), { code: 'SCRIPT_UPDATE_LINK' });
});

test('unsafe remotes and missing repositories preserve the checkout', async t => {
  const f = await fixture(t);
  await f.git(f.checkout, ['remote', 'set-url', 'origin', 'ext::unexpected-command']);
  await assert.rejects(updateScripts(f.config), { code: 'SCRIPT_UPDATE_REMOTE' }); assert.equal(await f.head(), f.oldRevision);
  await f.git(f.checkout, ['remote', 'set-url', 'origin', path.join(f.root, 'missing-remote.git')]);
  await assert.rejects(updateScripts(f.config), { code: 'SCRIPT_UPDATE_OFFLINE' }); assert.equal(await f.head(), f.oldRevision);
});

test('upstream submodules are rejected before checkout', async t => {
  const f = await fixture(t); const initial = f.oldRevision;
  await f.git(f.seed, ['update-index', '--add', '--cacheinfo', `160000,${initial},nested-module`]); await f.git(f.seed, ['commit', '-m', 'Unexpected submodule']); await f.git(f.seed, ['push', 'origin', 'main']);
  await assert.rejects(updateScripts(f.config), { code: 'SCRIPT_UPDATE_TREE' }); assert.equal(await f.head(), initial);
});

test('inherited Git configuration cannot redirect the updater or override trust', async t => {
  const f = await fixture(t); await f.advance();
  const seen = [], runProcess = async (executable, args, options) => {
    const { runGitProcess } = await import('../core/sync.mjs');
    seen.push(options.env);
    return runGitProcess(executable, args, options);
  };
  const previous = process.env.GIT_CONFIG_COUNT;
  try {
    process.env.GIT_CONFIG_COUNT = '999999';
    assert.equal((await updateScripts(f.config, { runProcess })).state, 'updated');
  } finally { if (previous === undefined) delete process.env.GIT_CONFIG_COUNT; else process.env.GIT_CONFIG_COUNT = previous; }
  assert.ok(seen.length); assert.ok(seen.every(env => !Object.hasOwn(env, 'GIT_CONFIG_COUNT')));
  assert.ok(seen.every(env => inside(f.root, env.TMP) && inside(f.root, env.GIT_CONFIG_GLOBAL)));
});

test('ignored local file collisions are preserved instead of silently overwritten by merge', async t => {
  const f = await fixture(t);
  await fs.mkdir(path.join(f.checkout, '.local'), { recursive: true });
  await fs.writeFile(path.join(f.checkout, '.git', 'info', 'exclude'), 'new-script.mjs\n');
  await fs.writeFile(path.join(f.checkout, 'new-script.mjs'), 'preserve local ignored file\n');
  await fs.writeFile(path.join(f.seed, 'new-script.mjs'), '// incoming script\n');
  await f.git(f.seed, ['add', 'new-script.mjs']); await f.git(f.seed, ['commit', '-m', 'Add script']); await f.git(f.seed, ['push', 'origin', 'main']);
  await assert.rejects(updateScripts(f.config), { code: 'SCRIPT_UPDATE_GIT_FAILED' }); assert.equal(await f.head(), f.oldRevision);
  assert.equal(await fs.readFile(path.join(f.checkout, 'new-script.mjs'), 'utf8'), 'preserve local ignored file\n');
});

test('assume-unchanged index flags cannot hide local modifications from the updater', async t => {
  const f = await fixture(t); await f.advance();
  await f.git(f.checkout, ['update-index', '--assume-unchanged', 'agent.mjs']); await fs.writeFile(path.join(f.checkout, 'agent.mjs'), 'hidden local work\n');
  await assert.rejects(updateScripts(f.config), { code: 'SCRIPT_UPDATE_INDEX_FLAGS' }); assert.equal(await f.head(), f.oldRevision);
  assert.equal(await fs.readFile(path.join(f.checkout, 'agent.mjs'), 'utf8'), 'hidden local work\n');
});

test('a live native tray blocks applying script updates but permits checking availability',async t=>{
  const f=await fixture(t);await f.advance();await fs.mkdir(f.config.runtimeRoot,{recursive:true});await fs.writeFile(path.join(f.config.runtimeRoot,'native-tray-'+process.pid+'.json'),JSON.stringify({pid:process.pid}));
  const check=await updateScripts(f.config,{check:true});assert.equal(check.state,'update_available');await assert.rejects(updateScripts(f.config),{code:'DESKTOP_UPDATE_RUNNING'});assert.equal(await f.head(),f.oldRevision);
});
