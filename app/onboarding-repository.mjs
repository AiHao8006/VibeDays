import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { acquireLock, assertProjectPath, readJson } from '../core/common.mjs';
import { assertNoProjectLinks, makeGit } from '../core/sync.mjs';
import { validatePublishedTree } from '../core/source-packet.mjs';
import { validateIntegrationTree } from '../core/integration.mjs';
import { validateUserDataDocument, validateUserDataTree, isSharedUserDataPath, isKnownUserDataPath } from '../core/user-data-sync.mjs';
import { FEATURE_DATA_MANIFEST, validateFeatureDataManifest } from '../core/feature-data.mjs';
import { validateProtocol, dataPrefixes } from '../core/records/archive.mjs';
import { githubEnvironment, resolveGitHubExecutable } from '../core/records/github-auth.mjs';

const markerName = '.aidiary.json';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const revision = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const sourceId = /^[a-z0-9][a-z0-9-]{0,79}$/;
const fault = (code, message) => Object.assign(new Error(message), { code });
const incompatible = () => fault('ONBOARDING_REPOSITORY_INCOMPATIBLE', 'The destination is not a compatible VibeDays data repository. Use a dedicated private diary repository.');

function safePath(value) {
  return typeof value === 'string' && value.length > 0 && !/[\\:\r\n\0]/.test(value) && value.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git');
}

function marker(value) {
  if (!value || value.schema_version !== 1 || value.application !== 'aidiary' || !uuid.test(value.diary_id || '') || Object.keys(value).some(key => !['schema_version', 'application', 'diary_id'].includes(key))) {
    throw fault('ONBOARDING_MARKER_INVALID', 'The diary repository marker is invalid.');
  }
  return value;
}

async function target(config, remote, options) {
  if (typeof remote !== 'string' || !remote || /[\r\n\0]/.test(remote) || remote.startsWith('-')) throw fault('ONBOARDING_REMOTE_INVALID', 'The diary repository address is invalid.');
  let parsed;
  if (remote.startsWith('git@github.com:')) parsed = { pathname: remote.slice('git@github.com:'.length), hostname: 'github.com' };
  else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(remote)) {
    let url;
    try { url = new URL(remote); } catch { throw fault('ONBOARDING_REMOTE_INVALID', 'The diary repository address is invalid.'); }
    if (url.search || url.hash || url.password || url.protocol === 'https:' && url.username) throw fault('ONBOARDING_REMOTE_CREDENTIALS', 'Repository addresses must not contain credentials or query parameters.');
    if (!['https:', 'ssh:'].includes(url.protocol) || url.hostname !== 'github.com' || url.port || url.protocol === 'ssh:' && url.username !== 'git') throw fault('ONBOARDING_REMOTE_UNSUPPORTED', 'Diary enrollment supports private GitHub data repositories only.');
    parsed = url;
  }
  if (parsed) {
    const parts = parsed.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').split('/');
    if (parsed.hostname !== 'github.com' || parts.length !== 2 || !/^[a-z0-9][a-z0-9-]{0,38}$/i.test(parts[0]) || !/^[a-z0-9_.-]{1,100}$/i.test(parts[1]) || ['.', '..'].includes(parts[1])) throw fault('ONBOARDING_REMOTE_INVALID', 'The GitHub repository address is invalid.');
    return { remote, owner: parts[0], name: parts[1], host: 'github.com', identity: `github.com/${parts[0].toLowerCase()}/${parts[1].toLowerCase()}`, local: false };
  }
  if (!options.allowLocalBare || /^file:|^ext:|@|:\/\//i.test(remote)) throw fault('ONBOARDING_REMOTE_UNSUPPORTED', 'Diary enrollment supports private GitHub data repositories only.');
  const local = assertProjectPath(config, path.resolve(config.dataRoot, remote));
  await assertNoProjectLinks(config, local);
  return { remote: local, identity: local, local: true, host: 'local-test' };
}

/** Parse the selected destination without contacting it or writing local state. */
export async function describeDiaryRemote(config, remote, options = {}) {
  return target(config, remote, options);
}

function readEnvironment(config) {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_NO_EXTENSION_UPDATE_NOTIFIER: '1', TMP: config.workspaceRoot, TEMP: config.workspaceRoot, TMPDIR: config.workspaceRoot };
  for (const key of Object.keys(env)) if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|SHALLOW_FILE|QUARANTINE_PATH)$/.test(key) || /^GIT_TRACE/.test(key) || key === 'GIT_CONFIG_PARAMETERS' || key === 'GIT_CONFIG_COUNT' || /^GIT_CONFIG_(KEY|VALUE)_/.test(key)) delete env[key];
  return env;
}

function execute(executable, args, { cwd, env, timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const output = [], errors = []; let length = 0, errorLength = 0, oversized = false;
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on('data', chunk => { length += chunk.length; if (length > 64 * 1024 * 1024) { oversized = true; child.kill(); } else output.push(chunk); });
    child.stderr.on('data', chunk => { errorLength += chunk.length; if (errorLength < 32768) errors.push(chunk); });
    child.on('error', error => { clearTimeout(timer); reject(fault(error.code === 'ENOENT' ? 'ONBOARDING_TOOL_MISSING' : 'ONBOARDING_PROCESS_FAILED', 'The repository inspection tool could not start.')); });
    child.on('close', code => { clearTimeout(timer); if (oversized) reject(fault('ONBOARDING_REPOSITORY_TOO_LARGE', 'The repository inspection output exceeds the read limit.')); else resolve({ code, stdout: Buffer.concat(output), stderr: Buffer.concat(errors).toString('utf8') }); });
  });
}

/** Read-only Git: no configuration overlay, directory creation, fetch or credential writes. */
export async function readOnlyGit(config, args, { cwd = config.dataRoot, allowFailure = false, runProcess = execute, timeoutMs } = {}) {
  assertProjectPath(config, cwd);
  const command = [...args];
  if (command[0]?.startsWith('--git-dir=')) {
    const gitDirectory = command.shift().slice('--git-dir='.length);
    assertProjectPath(config, gitDirectory);
    await assertNoProjectLinks(config, gitDirectory);
  }
  const safe = command[0] === 'remote' && command.length === 3 && command[1] === 'get-url' && command[2] === 'origin'
    || command[0] === 'rev-parse' && command.length === 2 && ['--is-bare-repository', '--is-inside-work-tree', '--show-toplevel', 'HEAD', 'main'].includes(command[1])
    || command[0] === 'for-each-ref' && command.length === 3 && command[1] === '--format=%(refname) %(objectname)' && command[2] === 'refs/heads/'
    || command[0] === 'ls-tree' && command.length === 4 && command[1] === '-rz' && command[2] === '--full-tree' && revision.test(command[3])
    || command[0] === 'show' && command.length === 2 && revision.test(command[1].split(':')[0]) && safePath(command[1].slice(command[1].indexOf(':') + 1));
  if (!safe) throw fault('ONBOARDING_READ_ONLY_COMMAND', 'This Git command is not permitted during read-only repository inspection.');
  const result = await runProcess(config.gitExecutable || 'git', ['-c', `safe.directory=${path.resolve(cwd).replaceAll('\\', '/')}`, '-c', 'core.fsmonitor=false', ...args], { cwd, env: readEnvironment(config), timeoutMs });
  if (result.code !== 0 && !allowFailure) throw fault('ONBOARDING_GIT_FAILED', 'The diary repository could not be inspected in read-only mode.');
  return result;
}

/** Explicit selection supports older Git ownership checks without writing a trust file. */
export async function readExistingDiaryRemote(config, options = {}) {
  const gitDirectory = path.join(config.dataRoot, '.git');
  await assertNoProjectLinks(config, gitDirectory);
  const info = await fs.stat(gitDirectory).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!info) return null;
  const result = await readOnlyGit(config, ['--git-dir=' + gitDirectory, 'remote', 'get-url', 'origin'], { ...options, allowFailure: true });
  if (result.code === 0) return result.stdout.toString('utf8').trim();
  if (result.code === 2) return null; // Git remote get-url: the named remote does not exist.
  throw fault('ONBOARDING_GIT_FAILED', 'Cannot read the existing diary repository origin; preserve the current configuration and resolve the Git error.');
}

async function gh(config, args, options = {}) {
  let result;
  try {
    const executable = resolveGitHubExecutable(config, { executable: options.ghExecutable });
    const env = options.runGh ? readEnvironment(config) : await githubEnvironment(config, { executable, env: readEnvironment(config), readOnly: true });
    result = await (options.runGh || execute)(executable, args, { cwd: config.workspaceRoot, env, timeoutMs: options.timeoutMs });
  } catch (error) {
    if (['ENOENT', 'ONBOARDING_TOOL_MISSING', 'GITHUB_CLI_REQUIRED'].includes(error.code)) throw fault('ONBOARDING_GITHUB_CLI_REQUIRED', 'A usable GitHub CLI (gh) is required. The agent may install gh inside this project, then reuse existing Git credentials or ask the user to complete GitHub sign-in if none are available.');
    if (error.code === 'GITHUB_AUTH_REQUIRED') throw fault('ONBOARDING_GITHUB_AUTH_REQUIRED', 'No usable existing GitHub authentication was found. Complete normal GitHub sign-in with access to the private diary repository.');
    throw error;
  }
  if (result.code !== 0) {
    const code = /not logged|auth login|authentication|401|403|permission|credential|token/i.test(result.stderr || '') ? 'ONBOARDING_GITHUB_AUTH_REQUIRED' : 'ONBOARDING_GITHUB_FAILED';
    throw fault(code, code === 'ONBOARDING_GITHUB_AUTH_REQUIRED' ? 'Ask the user to complete GitHub sign-in with access to the destination repository.' : 'The GitHub repository could not be inspected. Check the network and repository address.');
  }
  return result.stdout.toString('utf8');
}

function json(text) {
  try { return JSON.parse(text); } catch { throw fault('ONBOARDING_REPOSITORY_INVALID', 'The repository returned invalid data.'); }
}

async function hostMetadata(config, selected, options) {
  let metadata;
  if (options.inspectHost) metadata = await options.inspectHost({ remote: selected.remote, owner: selected.owner, name: selected.name, host: selected.host });
  else if (selected.local) metadata = { private: true, writable: true };
  else {
    const response = json(await gh(config, ['repo', 'view', `${selected.owner}/${selected.name}`, '--json', 'isPrivate,viewerPermission,defaultBranchRef'], options));
    metadata = { private: response.isPrivate, writable: ['ADMIN', 'MAINTAIN', 'WRITE'].includes(response.viewerPermission), defaultBranch: response.defaultBranchRef?.name || null };
  }
  if (metadata?.private !== true) throw fault('ONBOARDING_REPOSITORY_PUBLIC', 'The diary data repository must be private.');
  if (metadata?.writable !== true) throw fault('ONBOARDING_REPOSITORY_READ_ONLY', 'The current GitHub account does not have write access to this diary repository.');
  return metadata;
}

function parseTree(text) {
  return text.split('\0').filter(Boolean).map(line => {
    const match = /^(\d+) blob ([0-9a-f]+)\t(.+)$/s.exec(line);
    if (!match || !['100644', '100755'].includes(match[1]) || !revision.test(match[2]) || !safePath(match[3])) throw incompatible();
    return { path: match[3], sha: match[2] };
  });
}

async function localTree(config, selected, options) {
  const cwd = path.dirname(selected.remote);
  const git = args => readOnlyGit(config, ['--git-dir=' + selected.remote, ...args], { cwd, timeoutMs: options.timeoutMs });
  if ((await git(['rev-parse', '--is-bare-repository'])).stdout.toString('utf8').trim() !== 'true') throw fault('ONBOARDING_LOCAL_TEST_INVALID', 'A local test remote must be a bare repository inside the project.');
  const refs = (await git(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/'])).stdout.toString('utf8').trim().split('\n').filter(Boolean);
  const main = refs.find(value => value.startsWith('refs/heads/main '));
  if (!main) {
    if (refs.length) throw fault('ONBOARDING_BRANCH_UNSUPPORTED', 'An existing diary repository must have a main branch. Other branches are preserved.');
    return { head: null, files: [], readBlob: async () => null };
  }
  const head = main.slice('refs/heads/main '.length).trim();
  if (!revision.test(head)) throw incompatible();
  return { head, files: parseTree((await git(['ls-tree', '-rz', '--full-tree', head])).stdout.toString('utf8')), readBlob: async file => (await git(['show', `${head}:${file}`])).stdout.toString('utf8') };
}

async function githubTree(config, selected, metadata, options) {
  if (!metadata.defaultBranch) return { head: null, files: [], readBlob: async () => null };
  if (metadata.defaultBranch !== 'main') throw fault('ONBOARDING_BRANCH_UNSUPPORTED', 'An existing diary repository must have a main branch. Other branches are preserved.');
  const base = `repos/${selected.owner}/${selected.name}`;
  const branch = json(await gh(config, ['api', `${base}/branches/main`], options));
  const head = branch.commit?.sha;
  const treeSha = branch.commit?.commit?.tree?.sha;
  if (!revision.test(head || '') || !revision.test(treeSha || '')) throw incompatible();
  const tree = json(await gh(config, ['api', `${base}/git/trees/${treeSha}?recursive=1`], options));
  if (tree.truncated || !Array.isArray(tree.tree)) throw fault('ONBOARDING_REPOSITORY_TOO_LARGE', 'The repository file tree could not be inspected completely.');
  const files = tree.tree.filter(entry => entry.type !== 'tree').map(entry => {
    if (entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode) || !revision.test(entry.sha || '') || !safePath(entry.path)) throw incompatible();
    return { path: entry.path, sha: entry.sha };
  });
  return { head, files, readBlob: async file => {
    const sha = files.find(entry => entry.path === file)?.sha;
    if (!sha) return null;
    const blob = json(await gh(config, ['api', `${base}/git/blobs/${sha}`], options));
    if (blob.encoding !== 'base64' || typeof blob.content !== 'string' || blob.size > 16 * 1024 * 1024) throw incompatible();
    return Buffer.from(blob.content, 'base64').toString('utf8');
  } };
}

async function classify(tree) {
  if (tree.files.length > 200000) throw fault('ONBOARDING_REPOSITORY_TOO_LARGE', 'The repository file count exceeds the read limit.');
  if (!tree.files.length) return { type: 'empty', diary_id: null };
  if (tree.files.some(entry => entry.path === 'published/protocol.json')) {
    let protocol;
    try { protocol = validateProtocol(json(await tree.readBlob('published/protocol.json'))); } catch { throw incompatible(); }
    if (tree.files.some(entry => ![markerName, '.gitignore', 'README.md', 'AGENTS.md'].includes(entry.path) && !dataPrefixes.some(prefix => entry.path.startsWith(prefix)))) throw incompatible();
    const identity = tree.files.some(entry => entry.path === markerName) ? marker(json(await tree.readBlob(markerName))).diary_id : protocol.diary_id || null;
    if (identity !== null && !uuid.test(identity) || protocol.diary_id != null && protocol.diary_id !== identity) throw incompatible();
    return { type: 'records', storage_version: 2, diary_id: identity };
  }
  const manifestText = tree.files.some(entry => entry.path === FEATURE_DATA_MANIFEST) ? await tree.readBlob(FEATURE_DATA_MANIFEST) : null;
  let featureManifest = null;
  try { if (manifestText != null) featureManifest = validateFeatureDataManifest(JSON.parse(manifestText)); } catch { throw incompatible(); }
  const shared = value => isSharedUserDataPath(value, featureManifest);
  if (tree.files.some(entry => ![markerName, '.gitignore', 'README.md', 'AGENTS.md'].includes(entry.path) && !entry.path.startsWith('sources/') && !entry.path.startsWith('integrated/') && !shared(entry.path))) throw incompatible();
  // Absent extensions remain opaque: classify their safe namespace without
  // decoding a binary blob or requiring an installed feature schema.
  for (const file of tree.files.filter(entry => isKnownUserDataPath(entry.path))) {
    const contents = await tree.readBlob(file.path);
    if (typeof contents !== 'string' || Buffer.byteLength(contents, 'utf8') > 16 * 1024 * 1024) throw incompatible();
    try { validateUserDataDocument(file.path, JSON.parse(contents)); }
    catch { throw incompatible(); }
  }
  const marked = tree.files.some(entry => entry.path === markerName);
  const ids = [...new Set(tree.files.filter(entry => /^sources\/[^/]+\/source\.json$/.test(entry.path)).map(entry => entry.path.split('/')[1]))];
  if (!marked && !ids.length) throw incompatible();
  if (tree.files.some(entry => entry.path.startsWith('sources/') && (!sourceId.test(entry.path.split('/')[1]) || !ids.includes(entry.path.split('/')[1])))) throw incompatible();
  for (const id of ids) {
    const identity = json(await tree.readBlob(`sources/${id}/source.json`));
    if (identity?.schema_version !== 1 || identity.source_id !== id || typeof identity.kind !== 'string' || identity.timezone !== 'Asia/Shanghai') throw incompatible();
  }
  return { type: marked ? 'aidiary' : 'legacy', diary_id: marked ? marker(json(await tree.readBlob(markerName))).diary_id : null };
}

async function assertBinding(config, selected, diaryId, options) {
  assertProjectPath(config, config.dataRoot);
  await assertNoProjectLinks(config, path.join(config.dataRoot, markerName));
  if (config.dataRemote) {
    const existing = await target(config, config.dataRemote, options);
    if (existing.identity !== selected.identity) throw fault('ONBOARDING_BINDING_CONFLICT', 'This installation is bound to another diary repository. Use a separate installation directory.');
  }
  const expected = config.diaryId || config.diary_id || null;
  if (expected && (!uuid.test(expected) || diaryId && expected !== diaryId)) throw fault('ONBOARDING_BINDING_CONFLICT', 'This installation diary identity does not match the destination repository.');
  const localMarker = await readJson(path.join(config.dataRoot, markerName));
  if (localMarker && expected && marker(localMarker).diary_id !== expected) throw fault('ONBOARDING_BINDING_CONFLICT', 'The local data does not match the saved diary identity.');
  if (localMarker && diaryId && marker(localMarker).diary_id !== diaryId) throw fault('ONBOARDING_BINDING_CONFLICT', 'The local data belongs to another diary repository. Rebinding was blocked.');
  const origin = await readExistingDiaryRemote(config, { timeoutMs: options.timeoutMs });
  if (origin) {
    const existing = await target(config, origin, options);
    if (existing.identity !== selected.identity) throw fault('ONBOARDING_BINDING_CONFLICT', 'The local data checkout is bound to another repository. Rebinding was blocked.');
  }
  return expected || (localMarker ? marker(localMarker).diary_id : null);
}

/** Inspect only: no local files, Git refs, configuration or remote repository are changed. */
export async function inspectDiaryRepository(config, options = {}) {
  const selected = await target(config, options.remote || config.dataRemote, options);
  await assertBinding(config, selected, null, options);
  const metadata = await hostMetadata(config, selected, options);
  const tree = selected.local ? await localTree(config, selected, options) : await githubTree(config, selected, metadata, options);
  const classified = await classify(tree);
  await assertBinding(config, selected, classified.diary_id, options);
  return { remote: selected.remote, ...classified, branch: 'main', head: tree.head, private: true, writable: true };
}

/** Create is explicit and does not clone, initialize, or change the current binding. */
export async function createDiaryRepository(config, options = {}) {
  if (options.create !== true) throw fault('ONBOARDING_CREATE_NOT_REQUESTED', 'Create a private diary repository only after the user explicitly chooses to create one.');
  if (!options.remote && (typeof options.owner !== 'string' || typeof options.name !== 'string' || !options.owner || !options.name)) throw fault('ONBOARDING_REMOTE_INVALID', 'Creating a repository requires an explicit GitHub owner and repository name.');
  const remote = options.remote || `https://github.com/${options.owner}/${options.name}.git`;
  const selected = await target(config, remote, options);
  if (selected.local) throw fault('ONBOARDING_REMOTE_UNSUPPORTED', 'New diary repositories must be private GitHub repositories.');
  await assertBinding(config, selected, null, options);
  await gh(config, ['repo', 'create', `${selected.owner}/${selected.name}`, '--private', '--description', 'Private VibeDays published journals'], options);
  return inspectDiaryRepository(config, { ...options, remote: selected.remote });
}

/** Seed only the marker in an isolated checkout. Published sources and dataRoot are untouched. */
export async function initializeDiaryRepository(config, options = {}) {
  const inspected = await inspectDiaryRepository(config, options);
  if (inspected.type === 'records') return inspected;
  const selected = await target(config, inspected.remote, options);
  const root = assertProjectPath(config, path.join(config.runtimeRoot, 'onboarding', 'repositories', crypto.createHash('sha256').update(selected.identity).digest('hex').slice(0, 24)));
  await assertNoProjectLinks(config, root);
  await fs.mkdir(root, { recursive: true });
  const lock = await acquireLock(config, path.join(root, 'initialize.lock'), { kind: 'onboarding-repository' });
  try {
    const checkout = path.join(root, 'checkout');
    await assertNoProjectLinks(config, checkout);
    await fs.mkdir(checkout, { recursive: true });
    await assertNoProjectLinks(config, path.join(checkout, '.git'));
    const isolated = { ...config, dataRoot: checkout, runtimeRoot: root };
    const git = await makeGit(isolated, options);
    if (!await fs.stat(path.join(checkout, '.git')).catch(() => null)) await git(['init', '--initial-branch=main']);
    const currentRemote = await git(['remote', 'get-url', 'origin'], { allowFailure: true });
    if (currentRemote.code === 0 && (await target(config, currentRemote.stdout.toString('utf8').trim(), options)).identity !== selected.identity) throw fault('ONBOARDING_BINDING_CONFLICT', 'The isolated initialization directory already belongs to another repository.');
    if (currentRemote.code !== 0) await git(['remote', 'add', 'origin', selected.remote]);
    const current = await inspectDiaryRepository(config, { ...options, remote: selected.remote });
    if (current.head) {
      await git(['fetch', '--no-tags', 'origin', 'refs/heads/main']);
      const fetched = (await git(['rev-parse', 'FETCH_HEAD^{commit}'])).stdout.toString('utf8').trim();
      if (fetched !== current.head) throw fault('ONBOARDING_REPOSITORY_CHANGED', 'The repository changed during inspection. Retry configuration.');
      await git(['checkout', '--force', '-B', 'main', fetched]);
      try { await validatePublishedTree(checkout); await validateIntegrationTree(checkout); await validateUserDataTree(isolated, checkout); } catch { throw incompatible(); }
    } else {
      const refs = (await git(['ls-remote', '--heads', 'origin'])).stdout.toString('utf8').trim();
      if (refs) throw fault('ONBOARDING_REPOSITORY_CHANGED', 'The repository changed during inspection. Retry configuration.');
    }
    if (current.type === 'aidiary') return current;
    const expected = await assertBinding(config, selected, null, options);
    const candidateMarker = await readJson(path.join(checkout, markerName));
    const diaryId = expected || (candidateMarker ? marker(candidateMarker).diary_id : crypto.randomUUID());
    const value = { schema_version: 1, application: 'aidiary', diary_id: diaryId };
    const markerFile = path.join(checkout, markerName);
    await assertNoProjectLinks(config, markerFile);
    await fs.writeFile(markerFile, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
    const object = (await git(['hash-object', '-w', '--no-filters', markerFile])).stdout.toString('utf8').trim();
    if (!revision.test(object)) throw fault('ONBOARDING_GIT_FAILED', 'The diary repository marker could not be staged.');
    await git(['update-index', '--add', '--cacheinfo', '100644', object, markerName]);
    const staged = (await git(['diff', '--cached', '--name-only', '-z'])).stdout.toString('utf8').split('\0').filter(Boolean);
    if (staged.some(file => file !== markerName)) throw fault('ONBOARDING_REPOSITORY_SCOPE', 'The initialization index includes files other than the diary marker. Upload was blocked.');
    if (staged.length) await git(['commit', '-m', 'Initialize AIdiary diary identity']);
    await git(['push', 'origin', 'HEAD:refs/heads/main']);
    return inspectDiaryRepository(config, { ...options, remote: selected.remote });
  } finally { await lock.release(); }
}
