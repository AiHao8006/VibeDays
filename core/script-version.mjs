import path from 'node:path';
import fs from 'node:fs/promises';
import { atomicJson, readJson, acquireLock } from './common.mjs';
import { runGitHubCommand } from './records/github-auth.mjs';

const revisionPattern = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const versionPath = name => /^records\/d[a-f0-9]{32}-[a-z][a-z0-9-]{0,31}-[1-9][0-9]{0,8}\/metadata\.json$/.test(name) || /^published\/script-versions\/[a-f0-9]{32}\.json$/.test(name);
const stateRoot = config => path.join(config.scriptsRoot, '.local', 'script-version');
// Failed writes must not make a still-running uploader forget its observed
// requirements on the next round. Successful persistence retires this copy.
const unpersistedRequirements = new Map();
const stateKey = config => path.resolve(stateRoot(config));
export const validScriptVersion = value => Boolean(value && typeof value.revision === 'string' && revisionPattern.test(value.revision) && typeof value.repository === 'string' && repositoryPattern.test(value.repository) && typeof value.branch === 'string' && value.branch.length > 0 && value.branch.length < 200 && !/[\x00-\x20]/.test(value.branch));
const sameRepository = (a, b) => a?.repository?.toLowerCase() === b?.repository?.toLowerCase();
const key = value => value.repository.toLowerCase() + ':' + value.revision;
const notice = 'This device may be behind another device’s scripts. Upload continues. Ask the user whether to update the local scripts with update-scripts; preserve local changes and stop the desktop service or Linux watcher before applying an update.';
const unknown = () => ({ schema_version: 1, state: 'unknown', warning: false, local_revision: null, required_revisions: [], required_versions: [], update_action: 'update-scripts', agent_action: null });

// Use the existing installation-local Git trust overlay, without fetching or
// changing the script checkout, global Git configuration, or credentials.
async function scriptGit(config) {
  if (!config.scriptsRoot || !await fs.lstat(path.join(config.scriptsRoot, '.git')).catch(() => null)) return null;
  const { makeGit } = await import('./sync.mjs');
  return makeGit({ ...config, dataRoot: config.scriptsRoot, runtimeRoot: path.join(config.scriptsRoot, '.local', 'script-version-git') }, { timeoutMs: 5000 });
}
export async function localScriptVersion(config) {
  try {
    const git = await scriptGit(config);
    if (!git) {
      const installed = await readJson(path.join(config.scriptsRoot, 'release-manifest.json'));
      return validScriptVersion(installed?.script_version) ? installed.script_version : null;
    }
    const read = async args => (await git(args, { allowFailure: true, maximumBytes: 16384 })).stdout.toString('utf8').trim();
    const revision = await read(['rev-parse', '--verify', 'HEAD^{commit}']);
    const origin = await read(['config', '--get', 'remote.origin.url']);
    const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(origin);
    const value = { revision, repository: match?.[1], branch: await read(['symbolic-ref', '--quiet', '--short', 'HEAD']) || 'detached' };
    return validScriptVersion(value) ? value : null;
  } catch { return null; }
}
async function compareVersions(config, local, peer, { compare, allowNetwork = true } = {}) {
  if (local.revision === peer.revision) return 'identical';
  if (compare && sameRepository(local, peer)) return compare(local.revision, peer.revision);
  try {
    const git = await scriptGit(config);
    if (git) {
      if ((await git(['merge-base', '--is-ancestor', peer.revision, local.revision], { allowFailure: true })).code === 0) return 'ahead';
      if ((await git(['merge-base', '--is-ancestor', local.revision, peer.revision], { allowFailure: true })).code === 0) return 'behind';
      // Missing or shallow history cannot prove divergence. The compare API
      // below obtains ancestry evidence for exactly the observed peer commit.
    }
    if (!sameRepository(local, peer)) return 'repository_mismatch';
    if (allowNetwork) {
      const result = await runGitHubCommand(config, ['api', '--hostname', 'github.com', '--method', 'GET', `repos/${local.repository}/compare/${local.revision}...${peer.revision}?per_page=1`, '--jq', '{status:.status}'], null, { repository: local.repository, timeoutMs: 10000, maximumBytes: 262144 });
      return { ahead: 'behind', behind: 'ahead', identical: 'identical', diverged: 'diverged' }[result?.status] || 'unknown';
    }
  } catch { /* Advisory checks never turn an upload into a failure. */ }
  return 'unknown';
}
async function peerVersions(client, head, files) {
  let incomplete = false;
  if (!files) {
    if (!client?.readTree) throw new Error('peer-discovery-unavailable');
    const tree = await client.readTree(head.tree, { recursive: true });
    const entries = tree.filter(entry => entry.type === 'blob' && versionPath(entry.path));
    if (entries.length > 512) throw new Error('peer-limit');
    files = new Map();
    for (const entry of entries) {
      if (entry.size > 65536) { incomplete = true; continue; }
      try { files.set(entry.path, await client.readFile(entry.path, head.sha)); }
      catch { incomplete = true; }
    }
  }
  const versions = [];
  for (const [name, text] of files) {
    if (!versionPath(name)) continue;
    let document;
    try { if (typeof text !== 'string' || Buffer.byteLength(text) > 65536) throw new Error('size'); document = JSON.parse(text); if (!document || typeof document !== 'object' || Array.isArray(document)) throw new Error('shape'); }
    catch { incomplete = true; continue; }
    const value = name.startsWith('records/') ? document.script_version : document.script_version || document;
    if (value == null) continue; // Older installations have no report yet.
    if (!validScriptVersion(value)) { incomplete = true; continue; }
    versions.push(value);
    if (versions.length > 512) throw new Error('peer-limit');
  }
  return { versions, incomplete };
}
async function stateFile(config) {
  // Check both records-private and profile-private paths for links; the
  // common lock/path contract keeps the latter inside the installation.
  const target = path.join(stateRoot(config), 'status.json');
  const { assertNoProjectLinks } = await import('./sync.mjs');
  await assertNoProjectLinks(config, target);
  return target;
}
function safeSaved(saved) {
  if (!saved || saved.schema_version !== 1 || !Array.isArray(saved.required_versions) || saved.required_versions.length > 512 || saved.required_versions.some(value => !validScriptVersion(value))) return null;
  return saved;
}
function retainedState(saved, pending) {
  if (!pending) return saved;
  const versions = new Map([...(saved?.required_versions || []), ...pending.required_versions].map(value => [key(value), value]));
  return { ...saved, ...pending, local_revision: null, warning: Boolean(saved?.warning || pending.warning), required_versions: [...versions.values()].slice(0, 512), requirements_overflow: Boolean(saved?.requirements_overflow || pending.requirements_overflow || versions.size > 512) };
}
async function assess(config, saved, local, peers, options, discoveryFailed = false) {
  const required = new Map((saved?.required_versions || []).map(value => [key(value), value]));
  for (const value of peers) required.set(key(value), value);
  const unresolved = [], reasons = new Set(), contained = new Set();
  const retained = new Map((saved?.required_versions || []).map(value => [key(value), value]));
  const started = Date.now();
  let comparisons = 0;
  for (const peer of required.values()) {
    let relation = 'unknown';
    try {
      if (local?.revision === peer.revision) relation = 'identical';
      else if (local && local.revision === saved?.local_revision && ['behind', 'diverged'].includes(retained.get(key(peer))?.observed_relation)) relation = retained.get(key(peer)).observed_relation;
      else if (local && (options.compare || comparisons < 32 && Date.now() - started < 15000)) relation = await compareVersions(config, local, peer, { ...options, allowNetwork: options.allowNetwork !== false && comparisons++ < 1 });
    } catch { /* Retain the target. */ }
    if (!['ahead', 'identical', 'equal'].includes(relation)) { unresolved.push({ ...peer, observed_relation: relation }); reasons.add(relation); }
    else contained.add(peer.revision);
  }
  // A failed/offline check does not erase a warning or its required commits.
  const overflow = Boolean(saved?.requirements_overflow) || unresolved.length > 512;
  const warning = overflow || unresolved.length > 0 || Boolean(saved?.warning && !local);
  return { schema_version: 1, state: warning ? 'warning' : discoveryFailed || !local ? 'unknown' : 'current', warning,
    code: overflow ? 'SCRIPT_VERSION_REQUIREMENTS_OVERFLOW' : warning ? reasons.has('behind') ? 'SCRIPT_VERSION_BEHIND' : reasons.has('diverged') ? 'SCRIPT_VERSION_DIVERGED' : 'SCRIPT_VERSION_UNVERIFIED' : discoveryFailed || !local ? 'SCRIPT_VERSION_CHECK_UNAVAILABLE' : null,
    message: warning ? notice : null, local_revision: local?.revision || null, local_version: local,
    required_revisions: unresolved.slice(0, 512).map(value => value.revision), required_versions: unresolved.slice(0, 512),
    contained_revisions: [...contained].slice(0, 512),
    requirements_overflow: overflow,
    checked_at: new Date(options.now || Date.now()).toISOString(), check_available: !discoveryFailed && Boolean(local),
    update_action: 'update-scripts', agent_action: warning ? 'ask_user_to_update' : null };
}
/** Read-only status recomputes local ancestry, so a verified update can clear
 * the advisory even before the next network upload. It never calls GitHub. */
export async function readScriptVersionStatus(config, options = {}) {
  if (config.demoMode || !config.scriptsRoot || !config.workspaceRoot) return unknown();
  try {
    const file = await stateFile(config), raw = await readJson(file), valid = safeSaved(raw), saved = retainedState(valid, unpersistedRequirements.get(stateKey(config)));
    if (!raw && !saved) return unknown();
    if ((!raw || valid) && saved && !saved.warning && saved.required_versions.length === 0) return saved;
    const local = Object.hasOwn(options, 'localVersion') ? options.localVersion : await localScriptVersion(config);
    if (raw && !valid || !saved) return { ...unknown(), warning: true, state: 'warning', code: 'SCRIPT_VERSION_STATE_INVALID', message: notice, agent_action: 'ask_user_to_update' };
    // Status reads do not mutate a concurrently running upload's evidence.
    return await assess(config, saved, local, [], { ...options, allowNetwork: false }, !saved.check_available);
  } catch { return { ...unknown(), warning: true, state: 'warning', code: 'SCRIPT_VERSION_STATE_UNAVAILABLE', message: notice, agent_action: 'ask_user_to_update' }; }
}
/** Persist observed peer targets before publication. Checks and warnings are
 * advisory; errors in metadata/network/local Git never block the caller. */
export async function checkScriptVersions(config, options = {}) {
  if (config.demoMode || config.viewer || config.viewOnly || config.readOnly) return readScriptVersionStatus(config, options);
  let lock, assessed;
  try {
    const file = await stateFile(config);
    lock = await acquireLock(config, path.join(stateRoot(config), 'status.lock'), { kind: 'script-version' });
    const raw = await readJson(file), valid = safeSaved(raw), saved = retainedState(valid, unpersistedRequirements.get(stateKey(config)));
    const localValue = Object.hasOwn(options, 'localVersion') ? options.localVersion : await localScriptVersion(config);
    const local = validScriptVersion(localValue) ? { ...localValue, recorded_at: new Date(options.now || Date.now()).toISOString() } : null;
    let peers = [], failed = Boolean(raw && !valid);
    try { const discovered = await peerVersions(options.client, options.head, options.files); peers = discovered.versions; failed ||= discovered.incomplete; } catch { failed = true; }
    const result = await assess(config, saved, local, peers, options, failed);
    assessed = result;
    if (raw && !valid) { result.warning = true; result.state = 'warning'; result.code = 'SCRIPT_VERSION_STATE_INVALID'; result.message = notice; result.agent_action = 'ask_user_to_update'; return result; }
    await atomicJson(file, result);
    unpersistedRequirements.delete(stateKey(config));
    if (result.warning) { try { await options.onProgress?.({ phase: 'script_version_warning', warning: true, code: result.code, message: result.message }); } catch { /* UI observers cannot block upload. */ } }
    return result;
  } catch {
    if (assessed) { unpersistedRequirements.set(stateKey(config), assessed); return { ...assessed, warning: true, state: 'warning', code: 'SCRIPT_VERSION_STATE_UNAVAILABLE', message: notice, agent_action: 'ask_user_to_update', persistence_error: true }; }
    return readScriptVersionStatus(config, options);
  }
  finally { await lock?.release().catch(() => {}); }
}
