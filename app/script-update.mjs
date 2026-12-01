import fs from 'node:fs/promises';
import path from 'node:path';
import { acquireLock, inside, processAlive, readJson, validSourceId } from '../core/common.mjs';
import { makeGit, runGitProcess, safeRemote } from '../core/sync.mjs';
import { assertDesktopStopped } from './desktop-update-guard.mjs';

const fault = (code, message) => Object.assign(new Error(message), { code });
const revision = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const slash = value => value.replaceAll('\\', '/');

async function ordinaryPath(root, target) {
  if (!inside(root, target)) throw fault('SCRIPT_UPDATE_PATH', 'Script update paths must stay inside this diary workspace.');
  let current = path.resolve(root);
  for (const part of ['', ...path.relative(current, target).split(path.sep).filter(Boolean)]) {
    if (part) current = path.join(current, part);
    const stat = await fs.lstat(current).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (stat?.isSymbolicLink()) throw fault('SCRIPT_UPDATE_LINK', 'Script update paths cannot pass through links.');
    if (!stat) break;
  }
}

async function ordinaryGitDirectory(root) {
  const directory = path.join(root, '.git');
  const stat = await fs.lstat(directory).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!stat) throw fault('SCRIPT_UPDATE_UNSUPPORTED', 'This installation is not a Git checkout. Obtain a trusted local release candidate and use scripts/release-update.mjs --check, then --apply after stopping its service.');
  if (stat.isSymbolicLink()) throw fault('SCRIPT_UPDATE_LINK', 'The script Git directory cannot be a link.');
  if (!stat.isDirectory()) throw fault('SCRIPT_UPDATE_UNSUPPORTED', 'Linked Git worktrees are not supported by this updater. Update the owning checkout explicitly.');
  // Git alternates/common directories can write or read outside this installation.
  for (const relative of ['commondir', 'objects/info/alternates', 'objects/info/http-alternates']) {
    if (await fs.lstat(path.join(directory, relative)).catch(error => { if (error.code === 'ENOENT') return null; throw error; })) throw fault('SCRIPT_UPDATE_GIT_LAYOUT', 'Shared Git object or common directories require an explicit manual update.');
  }
  const pending = [directory]; let count = 0;
  while (pending.length) {
    for (const entry of await fs.readdir(pending.pop(), { withFileTypes: true })) {
      if (++count > 300000) throw fault('SCRIPT_UPDATE_GIT_LAYOUT', 'The Git directory exceeds the update inspection limit.');
      const location = path.join(entry.parentPath, entry.name);
      if (entry.isSymbolicLink()) throw fault('SCRIPT_UPDATE_LINK', 'The script Git directory cannot contain links.');
      if (entry.isDirectory()) pending.push(location);
    }
  }
}

async function runtimeDirectories(config) {
  const local = path.resolve(config.localRoot || path.join(config.scriptsRoot, '.local'));
  const directories = new Set([local, path.resolve(config.runtimeRoot || local)]);
  const profiles = path.join(local, 'profiles'); await ordinaryPath(config.workspaceRoot, profiles);
  for (const entry of await fs.readdir(profiles, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; })) {
    if (entry.isSymbolicLink()) throw fault('SCRIPT_UPDATE_LINK', 'Profile runtime directories cannot be links.');
    if (entry.isDirectory() && validSourceId(entry.name)) directories.add(path.join(profiles, entry.name));
    if (entry.isFile() && entry.name.endsWith('.json') && validSourceId(entry.name.slice(0, -5))) directories.add(path.join(profiles, entry.name.slice(0, -5)));
  }
  return [...directories].sort();
}

async function guardDataActions(config, locks) {
  const local = path.resolve(config.localRoot || path.join(config.scriptsRoot, '.local'));
  await ordinaryPath(config.workspaceRoot, local);
  locks.push(await acquireLock(config, path.join(local, 'configuration.lock'), { kind: 'script-update' }));
  const runtimes = await runtimeDirectories(config); let serviceRunning = false;
  for (const root of runtimes) {
    await ordinaryPath(config.workspaceRoot, root);
    for (const relative of ['settings.lock', 'data-action.lock', 'collector.lock', 'sync/sync.lock']) {
      const location = path.join(root, relative); await ordinaryPath(config.workspaceRoot, location);
      locks.push(await acquireLock(config, location, { kind: 'script-update' }));
    }
    for (const name of await fs.readdir(root)) {
      if (name !== 'server.lock' && !/^viewer-\d+\.lock$/.test(name)) continue;
      const location = path.join(root, name); await ordinaryPath(config.workspaceRoot, location);
      const owner = await readJson(location).catch(() => null);
      if (!owner || processAlive(owner.pid) !== false) serviceRunning = true;
    }
  }
  return serviceRunning;
}

function sanitizedProcess(execute) {
  return (executable, args, options) => {
    const env = { ...options.env, GIT_OPTIONAL_LOCKS: '0', GIT_ASKPASS: '', SSH_ASKPASS: '' };
    for (const key of Object.keys(env)) if (key === 'GIT_CONFIG_PARAMETERS' || key === 'GIT_CONFIG_COUNT' || /^GIT_CONFIG_(KEY|VALUE)_/.test(key) || key === 'GIT_NAMESPACE') delete env[key];
    return execute(executable, args, { ...options, env });
  };
}

async function assertClean(git) {
  const indexed = (await git(['ls-files', '-v', '-z'])).stdout.toString('utf8').split('\0').filter(Boolean);
  if (indexed.some(entry => entry[0] === 'S' || /[a-z]/.test(entry[0]))) throw fault('SCRIPT_UPDATE_INDEX_FLAGS', 'Sparse or assume-unchanged index entries can hide local work. Restore a complete ordinary checkout before updating scripts.');
  if ((await git(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'])).stdout.length) throw fault('SCRIPT_UPDATE_DIRTY', 'The script checkout has local changes or untracked files. Commit or preserve them explicitly before updating.');
}

async function validateTree(git, config, commit) {
  for (const line of (await git(['ls-tree', '-rz', '--full-tree', commit])).stdout.toString('utf8').split('\0').filter(Boolean)) {
    const match = /^(100644|100755) blob [0-9a-f]+\t(.+)$/s.exec(line);
    const name = match?.[2], parts = name?.split('/');
    if (!parts?.length || /[\\:\x00-\x1f]/.test(name) || parts.some(part => !part || part === '.' || part === '..' || /[. ]$/.test(part) || /^(?:\.git|\.local|con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) throw fault('SCRIPT_UPDATE_TREE', 'The upstream script tree contains links, submodules, private runtime paths, or nonportable filenames.');
    await ordinaryPath(config.workspaceRoot, path.join(config.scriptsRoot, ...parts));
  }
}

/** Fetch this checkout's configured origin/upstream and apply only a clean fast-forward. */
export async function updateScripts(config, { check = false, timeoutMs = 120000, runProcess = runGitProcess } = {}) {
  if (!config?.workspaceRoot || !config?.scriptsRoot) throw fault('SCRIPT_UPDATE_PATH', 'A diary workspace and script checkout are required.');
  config = { ...config, workspaceRoot: path.resolve(config.workspaceRoot), scriptsRoot: path.resolve(config.scriptsRoot) };
  if (config.workspaceRoot === config.scriptsRoot) throw fault('SCRIPT_UPDATE_PATH', 'The script checkout must be inside the diary workspace.');
  await ordinaryPath(config.workspaceRoot, config.scriptsRoot); await ordinaryGitDirectory(config.scriptsRoot);
  if(!check)await assertDesktopStopped(config);
  const locks = [];
  try {
    const serviceRunning = await guardDataActions(config, locks);
    const isolated = { ...config, dataRoot: config.scriptsRoot, runtimeRoot: path.join(config.localRoot || path.join(config.scriptsRoot, '.local'), 'script-update') };
    const baseGit = await makeGit(isolated, { timeoutMs, runProcess: sanitizedProcess(runProcess) });
    const git = (args, options) => baseGit(['-c', 'core.worktree=' + slash(config.scriptsRoot), '-c', 'core.bare=false', '-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', '-c', 'protocol.http.allow=always', '-c', 'protocol.ssh.allow=always', '-c', 'protocol.file.allow=always', '-c', 'remote.origin.uploadpack=git-upload-pack', '-c', 'submodule.recurse=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], options);
    const top = (await git(['rev-parse', '--show-toplevel'])).stdout.toString('utf8').trim();
    const gitDir = (await git(['rev-parse', '--absolute-git-dir'])).stdout.toString('utf8').trim();
    if (path.resolve(top) !== config.scriptsRoot || path.resolve(gitDir) !== path.join(config.scriptsRoot, '.git')) throw fault('SCRIPT_UPDATE_GIT_LAYOUT', 'The selected checkout does not own its working tree and Git directory.');
    await assertClean(git);
    for (const name of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'BISECT_LOG', 'index.lock', 'HEAD.lock']) if (await fs.lstat(path.join(config.scriptsRoot, '.git', name)).catch(error => { if (error.code === 'ENOENT') return null; throw error; })) throw fault('SCRIPT_UPDATE_BUSY', 'Finish the existing Git operation before updating scripts.');
    const branchResult = await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowFailure: true });
    const branch = branchResult.stdout.toString('utf8').trim();
    if (branchResult.code !== 0 || !branch) throw fault('SCRIPT_UPDATE_UPSTREAM', 'Check out the branch that tracks the script origin before updating.');
    const setting = async key => (await git(['config', '--get-all', key], { allowFailure: true })).stdout.toString('utf8').trim().split('\n').filter(Boolean);
    const remotes = await setting(`branch.${branch}.remote`), merges = await setting(`branch.${branch}.merge`), urls = await setting('remote.origin.url');
    if (remotes.length !== 1 || remotes[0] !== 'origin' || merges.length !== 1 || !/^refs\/heads\/[^\s\x00-\x1f]+$/.test(merges[0]) || urls.length !== 1) throw fault('SCRIPT_UPDATE_UPSTREAM', 'The current script branch must track exactly one branch on origin. Configure its upstream explicitly before updating.');
    const effective = (await git(['remote', 'get-url', 'origin'])).stdout.toString('utf8').trim();
    for (const remote of [urls[0], effective]) {
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(remote) && !/^(?:https?|ssh):\/\//i.test(remote) || /^ext:|^file:/i.test(remote)) throw fault('SCRIPT_UPDATE_REMOTE', 'Script updates support HTTPS, SSH, or ordinary remote paths inside this workspace.');
      await safeRemote(isolated, remote);
    }
    const oldRevision = (await git(['rev-parse', '--verify', 'HEAD^{commit}'])).stdout.toString('utf8').trim();
    if (!revision.test(oldRevision)) throw fault('SCRIPT_UPDATE_REVISION', 'The script checkout has no valid current commit.');
    await git(['fetch', '--no-tags', '--no-recurse-submodules', '--no-auto-maintenance', '--no-write-commit-graph', 'origin', merges[0]]);
    const newRevision = (await git(['rev-parse', '--verify', 'FETCH_HEAD^{commit}'])).stdout.toString('utf8').trim();
    if (!revision.test(newRevision)) throw fault('SCRIPT_UPDATE_REVISION', 'The upstream did not return a valid commit.');
    const result = { state: 'up_to_date', mode: check ? 'check' : 'apply', branch, upstream: 'origin/' + merges[0].slice('refs/heads/'.length), old_revision: oldRevision, new_revision: newRevision, changed: false, restart_required: false, service_running: serviceRunning };
    if (oldRevision === newRevision) return check ? result : { ...result, script_version: await (await import('../core/script-version.mjs')).checkScriptVersions(config, { files: new Map(), allowNetwork: false }) };
    if ((await git(['merge-base', '--is-ancestor', oldRevision, newRevision], { allowFailure: true })).code !== 0) throw fault('SCRIPT_UPDATE_NOT_FAST_FORWARD', 'The script branch has local commits or has diverged from origin. Preserve and reconcile them manually; this updater never resets or force-merges.');
    await validateTree(git, config, newRevision);
    if (check) return { ...result, state: 'update_available' };
    await assertDesktopStopped(config);
    await assertClean(git);
    if ((await git(['rev-parse', 'HEAD'])).stdout.toString('utf8').trim() !== oldRevision || (await git(['symbolic-ref', '--short', 'HEAD'])).stdout.toString('utf8').trim() !== branch) throw fault('SCRIPT_UPDATE_RACE', 'The checkout changed while checking the update. Retry after other Git work completes.');
    await git(['merge', '--ff-only', '--no-edit', '--no-overwrite-ignore', newRevision]);
    if ((await git(['rev-parse', 'HEAD'])).stdout.toString('utf8').trim() !== newRevision) throw fault('SCRIPT_UPDATE_RACE', 'The checkout changed during the update. Inspect its current commit before continuing.');
    await assertClean(git);
    return { ...result, state: 'updated', changed: true, restart_required: serviceRunning, script_version: await (await import('../core/script-version.mjs')).checkScriptVersions(config, { files: new Map(), allowNetwork: false }) };
  } catch (error) {
    if (error.code === 'LOCKED') throw fault('SCRIPT_UPDATE_BUSY', 'A diary, collection, synchronization, settings, or script update action is active. Wait for it to finish and retry.');
    if (error.code?.startsWith('SYNC_')) {
      const codes = { SYNC_AUTH_REQUIRED: 'AUTH_REQUIRED', SYNC_OFFLINE: 'OFFLINE', SYNC_TIMEOUT: 'TIMEOUT', SYNC_GIT_MISSING: 'GIT_MISSING', SYNC_REMOTE_INVALID: 'REMOTE', SYNC_REMOTE_CREDENTIALS: 'REMOTE' };
      throw fault('SCRIPT_UPDATE_' + (codes[error.code] || 'GIT_FAILED'), 'The script update did not complete. Check the configured origin, Git authentication/network, and local checkout; no reset or force operation was attempted.');
    }
    throw error;
  } finally {
    for (const lock of locks.reverse()) await lock.release();
  }
}
