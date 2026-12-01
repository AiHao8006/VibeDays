import { isRecordsLayout } from './data-layout.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { atomicJson, readJson, acquireLock, assertProjectPath, inside, processAlive, lockIsActive } from './common.mjs';
import { capturePublishedSource, validatePublishedTree } from './source-packet.mjs';
import { validateIntegrationTree, integrationInputFromTree, validateIntegrationAgainstInput } from './integration.mjs';
import { applyRemoteUserData, captureUserData, isUserDataPath, mergeUserDataCapture, userDataCaptureChanges, validateUserDataTree } from './user-data-sync.mjs';
import { createActionDiagnostics } from './action-diagnostics.mjs';
import { throwIfCancelled, cancellationError, isCancelled, signalFor, cancellableDelay } from './cancellation.mjs';
import { beginTaskAttempt } from './task-attempts.mjs';
import { latestDiaryOnly, compactDiaryTree } from './diary-retention.mjs';
import { AUTOMATED_GIT_IDENTITY } from '../shared/git-identity.mjs';

const defaults = { state: 'idle', pending: false, last_success: null, revision: null, error: null, code: null };
const syncRoot = config => assertProjectPath(config, path.join(config.runtimeRoot, 'sync'));
const checkoutPath = config => config.syncAttemptRoot ? path.join(config.syncAttemptRoot, 'work', 'checkout') : path.join(syncRoot(config), 'checkout');
const statusFile = config => path.join(syncRoot(config), 'status.json');
const sourcePattern = /^[a-z0-9][a-z0-9-]{0,79}$/;
const revisionPattern = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const maximumFileBytes = 16 * 1024 * 1024;
const treeBatchBytes = 8 * 1024 * 1024;
const fetchRetryDelaysMs = [1000, 3000];

function fault(code, message) { return Object.assign(new Error(message), { code }); }
const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";

/** Git uses a shell for this variable. Accept direct OpenSSH arguments only. */
export function gitSshCommand(environment = process.env) {
  const unsafe = () => fault('SYNC_SSH_UNSAFE', 'The custom SSH command exceeds the read-only project authentication scope. Use direct OpenSSH authentication arguments.');
  let words = [];
  if (environment.GIT_SSH_COMMAND) {
    const command = environment.GIT_SSH_COMMAND;
    if (typeof command !== 'string' || /[\r\n\0$`;|&<>]/.test(command)) throw unsafe();
    let word = '', quote = null, escaped = false, started = false;
    for (const character of command) {
      if (escaped) { word += character; escaped = false; started = true; }
      else if (character === '\\' && quote !== "'") { escaped = true; started = true; }
      else if (quote) { if (character === quote) quote = null; else word += character; }
      else if (character === "'" || character === '"') { quote = character; started = true; }
      else if (/\s/.test(character)) { if (started) { words.push(word); word = ''; started = false; } }
      else { word += character; started = true; }
    }
    if (quote || escaped) throw unsafe();
    if (started) words.push(word);
  } else words = [environment.GIT_SSH || 'ssh'];
  const executable = words.shift();
  if (typeof executable !== 'string' || !/(?:^|[\\/])ssh(?:\.exe)?$/i.test(executable) || /[\r\n\0$`;|&<>]/.test(executable)) throw unsafe();
  for (let index = 0; index < words.length; index++) {
    const value = words[index];
    if (/^-(?:[46TqvCaxn]|vv|vvv)$/.test(value)) continue;
    const option = value.match(/^-(i|p|F|l|b|c|m|o)(.*)$/);
    if (!option) throw unsafe();
    const argument = option[2] || words[++index];
    if (!argument || option[1] === 'o' && /^(?:ProxyCommand|KnownHostsCommand|LocalCommand)\s*(?:=|\s)/i.test(argument)) throw unsafe();
  }
  // OpenSSH takes the first value for an option, before user config/custom args.
  const hardened = ['BatchMode=yes', 'StrictHostKeyChecking=yes', 'UpdateHostKeys=no', 'ControlMaster=no', 'ControlPath=none', 'PermitLocalCommand=no'];
  return [executable, ...hardened.flatMap(value => ['-o', value]), ...words].map(shellQuote).join(' ');
}
function safeRelative(value) {
  return typeof value === 'string' && value.length > 0 && !value.includes('\\') && !value.includes(':') && !/[\r\n\0]/.test(value) && value.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git');
}
export async function assertNoProjectLinks(config, target) {
  assertProjectPath(config, target);
  let current = path.resolve(config.workspaceRoot);
  for (const part of path.relative(current, path.resolve(target)).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const info = await fs.lstat(current).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (!info) break;
    if (info.isSymbolicLink()) throw fault('SYNC_WORKSPACE_INVALID', "The synchronization directory cannot link to another location.");
  }
}
export async function safeRemote(config, remote) {
  if (typeof remote !== 'string' || !remote || /[\r\n\0]/.test(remote) || remote.startsWith('-')) throw fault('SYNC_REMOTE_INVALID', "Invalid data repository remote.");
  if (/^file:/i.test(remote) || /^ext:/i.test(remote)) throw fault('SYNC_REMOTE_INVALID', "A local remote must use an ordinary path inside this project.");
  if (/^https?:\/\//i.test(remote)) {
    const parsed = new URL(remote);
    if (parsed.username || parsed.password || parsed.search || parsed.hash) throw fault('SYNC_REMOTE_CREDENTIALS', "Remote URLs cannot contain credentials or query parameters. Use local Git authentication.");
  } else if (!/^([a-z][a-z0-9+.-]*:\/\/|[^\s@]+@[^\s:]+:)/i.test(remote)) {
    const local = path.resolve(config.dataRoot, remote);
    assertProjectPath(config, local);
    await assertNoProjectLinks(config, local);
    return local;
  }
  return remote;
}

export function runGitProcess(executable, args, { cwd, env, input, signal: cancellation, maximumBytes = 256 * 1024 * 1024, timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    if (cancellation?.aborted) { reject(cancellationError()); return; }
    const child = spawn(executable, args, { cwd, env, shell: false, windowsHide: true, signal: cancellation, stdio: ['pipe', 'pipe', 'pipe'] });
    const output = [], errors = []; let bytes = 0, errorBytes = 0, exceeded = false, timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
    child.stdout.on('data', chunk => { bytes += chunk.length; if (bytes > maximumBytes) { exceeded = true; child.kill(); } else output.push(chunk); });
    child.stderr.on('data', chunk => { errorBytes += chunk.length; if (errorBytes <= 32768) errors.push(chunk); });
    child.on('error', error => { clearTimeout(timer); reject(cancellation?.aborted ? cancellationError() : fault(error.code === 'ENOENT' ? 'SYNC_GIT_MISSING' : 'SYNC_PROCESS_FAILED', 'Cannot start the Git synchronization process.')); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (cancellation?.aborted) reject(cancellationError());
      else if (timedOut) reject(Object.assign(fault('SYNC_TIMEOUT', 'The Git synchronization process timed out. Check the network and Git authentication, then retry.'), { timeout_ms: timeoutMs }));
      else if (exceeded) reject(fault('SYNC_TOO_LARGE', 'Synchronization data exceeds the safe read limit.'));
      else if (code === null) reject(Object.assign(fault('SYNC_PROCESS_INTERRUPTED', "The Git synchronization process was interrupted. Retry the operation."), { signal }));
      else resolve({ code, signal, stdout: Buffer.concat(output), stderr: Buffer.concat(errors).toString('utf8'), stderr_bytes: errorBytes });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

// Git output can contain credentials, remote URLs and arbitrary published text.
// Retain only fixed, recognized error evidence rather than redacting raw output.
function gitHttpStatus(stderr = '') {
  const match = stderr.match(/(?:\bHTTP(?:\/[\d.]+)?\s+|requested URL returned error:\s+|CONNECT tunnel failed, response\s+)([1-5]\d\d)\b/i);
  return match ? Number(match[1]) : undefined;
}

function gitFailureEvidence(stderr = '') {
  const httpStatus = gitHttpStatus(stderr);
  const evidence = [
    [/authentication|could not read username|invalid username|terminal prompts disabled/i, 'authentication unavailable'],
    [/permission denied/i, 'permission denied'],
    [/could not resolve/i, 'host resolution failed'],
    [/getaddrinfo\(\) thread failed to start/i, 'host resolution thread failed to start'],
    [/failed to connect|connection refused/i, 'connection failed'],
    [/connection reset|recv failure|send failure|empty reply from server|remote end hung up/i, 'connection dropped'],
    [/timed out|timeout/i, 'connection timed out'],
    [/proxy connect|connect tunnel|could not resolve proxy/i, 'proxy connection failed'],
    [/\b(?:ssl|tls|schannel)\b/i, 'tls error'],
    [/could not read from remote/i, 'remote read failed'],
    [/does not appear to be a git repository|repository not found/i, 'repository unavailable'],
    [/\[rejected\]|non-fast-forward|fetch first|cannot lock ref.*expected/i, 'non-fast-forward rejection'],
    [/host key verification failed/i, 'ssh host key verification failed'],
    [/unable to access/i, 'remote access failed'],
  ].filter(([pattern]) => pattern.test(stderr)).map(([, summary]) => summary);
  if (httpStatus === 401) evidence.unshift('http unauthorized');
  if (httpStatus === 403) evidence.unshift('http forbidden');
  return evidence;
}

function gitFailureCode(stderr = '') {
  if (/\[rejected\]|non-fast-forward|fetch first|cannot lock ref.*expected/i.test(stderr)) return 'SYNC_PUSH_REJECTED';
  const httpStatus = gitHttpStatus(stderr);
  if ([401, 403, 407].includes(httpStatus) || /authentication|could not read username|permission denied|terminal prompts disabled|invalid username/i.test(stderr)) return 'SYNC_AUTH_REQUIRED';
  if (httpStatus === 429 || httpStatus >= 500 || /could not resolve|unable to access|failed to connect|connection|recv failure|send failure|empty reply from server|remote end hung up|timed out|does not appear to be a git repository|could not read from remote|repository not found/i.test(stderr)) return 'SYNC_OFFLINE';
  return 'SYNC_GIT_FAILED';
}

async function notifySafely(callback, event) {
  // Observability failures must not fail an already validated data transfer.
  try { await callback?.(event); } catch {}
}

function gitOperation(args) {
  let index = 0;
  while (args[index] === '-c') index += 2;
  const operation = args[index];
  const allowed = ['init', 'fetch', 'rev-parse', 'ls-tree', 'cat-file', 'hash-object', 'update-index', 'diff', 'commit', 'push', 'read-tree', 'checkout', 'reset', 'clean', 'config'];
  if (operation === 'remote') return ['get-url', 'set-url', 'add'].includes(args[index + 1]) ? 'remote-' + args[index + 1] : 'remote';
  return allowed.includes(operation) ? operation : 'git';
}

/** The helper delegates only credential reads; Git approve/reject cannot write the user's store. */
async function gitEnvironment(config) {
  const root = syncRoot(config), temporary = path.join(root, 'tmp');
  await assertNoProjectLinks(config, temporary);
  await fs.mkdir(temporary, { recursive: true });
  const helper = path.join(root, 'credential-read.mjs');
  await assertNoProjectLinks(config, helper);
  await assertNoProjectLinks(config, path.join(root, 'disabled-hooks'));
  const globalOverlay = path.join(root, 'git-global.config');
  await assertNoProjectLinks(config, globalOverlay);
  // Older Windows Git accepts safe.directory only from protected global/system config.
  // Include the existing global configuration for authentication without modifying it.
  if (path.resolve(process.env.GIT_CONFIG_GLOBAL || '.') !== path.resolve(globalOverlay) || !await fs.stat(globalOverlay).catch(() => null)) {
    const home = process.env.HOME || process.env.USERPROFILE || os.homedir();
    const originalGlobals = Object.hasOwn(process.env, 'GIT_CONFIG_GLOBAL') ? [process.env.GIT_CONFIG_GLOBAL].filter(Boolean) : [path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'git', 'config'), path.join(home, '.gitconfig')];
    const includePaths = [];
    for (const file of originalGlobals) if (path.resolve(file) !== path.resolve(globalOverlay) && (await fs.stat(file).catch(() => null))?.isFile()) includePaths.push(path.resolve(file));
    const encodePath = value => JSON.stringify(path.resolve(value).replaceAll('\\', '/'));
    const checkout = checkoutPath(config);
    const overlay = includePaths.map(file => '[include]\n\tpath = ' + encodePath(file) + '\n').join('') + '[safe]\n\tdirectory = ' + encodePath(config.dataRoot) + '\n\tdirectory = ' + encodePath(checkout) + '\n';
    if (await fs.readFile(globalOverlay, 'utf8').catch(() => null) !== overlay) await fs.writeFile(globalOverlay, overlay, { mode: 0o600 });
  }
  const code = `import {spawn} from 'node:child_process';import {writeSync} from 'node:fs';\nlet input='';for await(const chunk of process.stdin) input+=chunk;\nif(process.argv[2]==='get'){const env={...process.env};for(const key of Object.keys(env))if(key==='GIT_CONFIG_PARAMETERS'||key==='GIT_CONFIG_COUNT'||/^GIT_CONFIG_(KEY|VALUE)_/.test(key))delete env[key];const child=spawn(process.env.AIDIARY_GIT_EXECUTABLE||'git',['-c','safe.directory='+process.env.AIDIARY_CREDENTIAL_CWD.split(String.fromCharCode(92)).join('/'),'-c','credential.interactive=never','credential','fill'],{cwd:process.env.AIDIARY_CREDENTIAL_CWD,env,windowsHide:true,shell:false,stdio:['pipe','pipe','ignore']});child.stdout.on('data',chunk=>{try{writeSync(1,chunk);}catch{child.kill();}});child.on('error',()=>{});child.stdin.on('error',()=>{});child.stdin.end(input);}\n`;
  // Runtime helpers are never inside the Git checkout or the published tree.
  if (await fs.readFile(helper, 'utf8').catch(() => null) !== code) await fs.writeFile(helper, code, { mode: 0o600 });
  const env = { ...process.env, TMP: temporary, TEMP: temporary, TMPDIR: temporary, GIT_CONFIG_GLOBAL: globalOverlay, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never', AIDIARY_CREDENTIAL_CWD: config.dataRoot,
    GIT_AUTHOR_NAME: AUTOMATED_GIT_IDENTITY.name, GIT_AUTHOR_EMAIL: AUTOMATED_GIT_IDENTITY.email,
    GIT_COMMITTER_NAME: AUTOMATED_GIT_IDENTITY.name, GIT_COMMITTER_EMAIL: AUTOMATED_GIT_IDENTITY.email };
  env.GIT_SSH_COMMAND = gitSshCommand(process.env);
  env.GIT_SSH_VARIANT = 'ssh';
  delete env.GIT_SSH;
  for (const key of Object.keys(env)) if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|SHALLOW_FILE|QUARANTINE_PATH)$/.test(key) || /^GIT_TRACE/.test(key)) delete env[key];
  if (config.gitExecutable) env.AIDIARY_GIT_EXECUTABLE = config.gitExecutable;
  // Git's helper syntax runs through its own shell, so quote both controlled paths.
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  return { env, helperCommand: '!' + quote(process.execPath.replaceAll('\\', '/')) + ' ' + quote(helper.replaceAll('\\', '/')) };
}

export async function makeGit(config, options = {}) {
  const environment = await gitEnvironment(config);
  const execute = options.runProcess || runGitProcess;
  const diagnosedExecute = async (operation, args, processOptions, allowedCodes = [0]) => {
    throwIfCancelled(config);
    const started = Date.now(), timeoutMs = options.timeoutMs ?? 120000;
    await notifySafely(options.onDiagnostic, { event: 'git-command', operation, status: 'started', timeout_ms: timeoutMs, input_bytes: processOptions.input == null ? 0 : Buffer.byteLength(processOptions.input) });
    let result;
    try {
      result = await execute(config.gitExecutable || 'git', args, { ...processOptions, signal: signalFor(config) });
      throwIfCancelled(config);
      if (result.timedOut) throw fault('SYNC_TIMEOUT', "The Git synchronization process timed out. Retry the operation.");
      if (result.code === null || !Number.isInteger(result.code)) throw Object.assign(fault('SYNC_PROCESS_INTERRUPTED', "The Git synchronization process was interrupted. Retry the operation."), { signal: result.signal });
    } catch (error) {
      await notifySafely(options.onDiagnostic, { event: 'git-command', operation, status: 'failed', elapsed_ms: Date.now() - started, timeout_ms: timeoutMs, code: error.code || 'SYNC_PROCESS_FAILED', signal: error.signal, exit_code: null });
      throw error;
    }
    const expected = allowedCodes.includes(result.code);
    await notifySafely(options.onDiagnostic, { event: 'git-command', operation, status: expected ? 'completed' : 'failed', elapsed_ms: Date.now() - started, exit_code: result.code, signal: result.signal, stdout_bytes: result.stdout.length, stderr_bytes: result.stderr_bytes ?? Buffer.byteLength(result.stderr || ''), ...(expected ? {} : { code: gitFailureCode(result.stderr), http_status: gitHttpStatus(result.stderr), stderr_summary: gitFailureEvidence(result.stderr) }) });
    return result;
  };
  const configured = await diagnosedExecute('config-filters', ['-c', 'safe.directory=' + path.resolve(config.dataRoot).replaceAll('\\', '/'), 'config', '--name-only', '--get-regexp', '^filter\..*\.(clean|smudge|process|required)$'], { cwd: config.dataRoot, env: environment.env, timeoutMs: options.timeoutMs }, [0, 1]);
  if (![0, 1].includes(configured.code)) throw fault(gitFailureCode(configured.stderr), "Cannot read the Git synchronization configuration.");
  const disabledFilters = configured.stdout.toString('utf8').split('\n').filter(Boolean).flatMap(key => ['-c', key + '=' + (key.endsWith('.required') ? 'false' : '')]);
  return async (args, { cwd = config.dataRoot, input, allowFailure = false, maximumBytes } = {}) => {
    assertProjectPath(config, cwd);
    const command = ['-c', 'safe.directory=' + path.resolve(cwd).replaceAll('\\', '/'), '-c', 'credential.interactive=never', '-c', 'credential.helper=', '-c', 'credential.helper=' + environment.helperCommand, '-c', 'core.hooksPath=' + path.join(syncRoot(config), 'disabled-hooks'), '-c', 'core.fsmonitor=false', '-c', 'core.longpaths=true', '-c', 'commit.gpgSign=false', '-c', 'core.autocrlf=false', ...disabledFilters, ...args];
    const result = await diagnosedExecute(gitOperation(args), command, { cwd, env: environment.env, input, maximumBytes, timeoutMs: options.timeoutMs });
    if (result.code !== 0 && !allowFailure) {
      throw fault(gitFailureCode(result.stderr), "Git data synchronization failed. Published diaries and the previous read cache are preserved.");
    }
    return result;
  };
}

async function resolveRemote(config, git) {
  if (config.dataRemote) return safeRemote(config, config.dataRemote);
  const result = await git(['remote', 'get-url', 'origin'], { allowFailure: true });
  if (result.code !== 0) throw fault('SYNC_REMOTE_MISSING', "No diary data repository remote is configured.");
  return safeRemote(config, result.stdout.toString('utf8').trim());
}

async function prepareCheckout(config, git, remote) {
  const checkout = checkoutPath(config);
  assertProjectPath(config, checkout);
  if (!inside(config.runtimeRoot, checkout) || checkout === config.dataRoot) throw fault('SYNC_WORKSPACE_INVALID', "Invalid synchronization workspace.");
  await assertNoProjectLinks(config, path.join(checkout, '.git'));
  await fs.mkdir(checkout, { recursive: true });
  if (!await fs.stat(path.join(checkout, '.git')).catch(() => null)) await git(['init', '--initial-branch=main'], { cwd: checkout });
  const existing = await git(['remote', 'get-url', 'origin'], { cwd: checkout, allowFailure: true });
  await git(['remote', existing.code === 0 ? 'set-url' : 'add', 'origin', remote], { cwd: checkout });
  return checkout;
}

async function fetchRevision(config, git, checkout, onDiagnostic) {
  // Fetch does not operate on the user's data checkout. A missing main branch is a real setup error.
  for (let retry = 0; ; retry++) {
    const result = await git(['fetch', '--no-tags', 'origin', 'refs/heads/main'], { cwd: checkout, allowFailure: true });
    if (result.code === 0) break;
    const code = gitFailureCode(result.stderr);
    const status = gitHttpStatus(result.stderr);
    const clientError = status >= 400 && status < 500;
    const setupError = /repository not found|does not appear to be a git repository|couldn't find remote ref|host key verification failed|certificate/i.test(result.stderr);
    if (code !== 'SYNC_OFFLINE' || clientError || setupError || retry === fetchRetryDelaysMs.length) throw fault(code, "Git data synchronization failed. Published diaries and the previous read cache are preserved.");
    await notifySafely(onDiagnostic, { event: 'sync-fetch-retry', operation: 'fetch', code, retry: retry + 1 });
    await cancellableDelay(config, fetchRetryDelaysMs[retry]);
  }
  const revision = (await git(['rev-parse', '--verify', 'FETCH_HEAD^{commit}'], { cwd: checkout })).stdout.toString('utf8').trim();
  if (!revisionPattern.test(revision)) throw fault('SYNC_REVISION_INVALID', "Invalid remote revision ID.");
  return revision;
}

async function listedTree(git, checkout, revision) {
  const result = await git(['ls-tree', '-rlz', '--full-tree', revision], { cwd: checkout });
  const files = result.stdout.toString('utf8').split('\0').filter(Boolean).map(line => {
    const match = /^(\d+) blob ([0-9a-f]+)\s+(\d+)\t(.+)$/s.exec(line);
    if (!match || !['100644', '100755'].includes(match[1]) || !safeRelative(match[4])) throw fault('SYNC_TREE_UNSAFE', "The remote data tree contains links or out-of-scope paths.");
    const size = Number(match[3]);
    if (!Number.isSafeInteger(size) || size > maximumFileBytes) throw fault('SYNC_TREE_INVALID', "A remote data file exceeds the safe per-file read limit.");
    return { object: match[2], size, path: match[4] };
  });
  if (files.length > 200000) throw fault('SYNC_TOO_LARGE', "The number of synchronized files exceeds the safe read limit.");
  return files;
}

export async function extractTree(config, git, checkout, revision, validateTree) {
  const destination = assertProjectPath(config, path.join(syncRoot(config), 'revisions', revision));
  await assertNoProjectLinks(config, destination);
  if (await fs.stat(destination).catch(() => null)) { await validateTree(destination); return destination; }
  const candidate = assertProjectPath(config, path.join(syncRoot(config), 'revisions', '.candidate-' + crypto.randomUUID()));
  await fs.mkdir(candidate, { recursive: true });
  try {
    const entries = await listedTree(git, checkout, revision);
    // Archive size grows independently of a single file. Bound each read, and
    // request identical immutable blobs only once even across many snapshots.
    const objects = new Map();
    for (const entry of entries) {
      if (!objects.has(entry.object)) objects.set(entry.object, { ...entry, paths: [] });
      const object = objects.get(entry.object);
      if (object.size !== entry.size) throw fault('SYNC_TREE_INVALID', "The remote object size does not match.");
      object.paths.push(entry.path);
    }
    const pending = [...objects.values()];
    for (let index = 0; index < pending.length;) {
      throwIfCancelled(config);
      const batch = []; let maximumBytes = 0;
      do {
        const entry = pending[index], wireBytes = entry.size + entry.object.length + 32;
        if (batch.length && maximumBytes + wireBytes > treeBatchBytes) break;
        batch.push(entry); maximumBytes += wireBytes; index++;
      } while (index < pending.length);
      const bytes = (await git(['cat-file', '--batch'], { cwd: checkout, input: batch.map(entry => entry.object).join('\n') + '\n', maximumBytes })).stdout;
      let offset = 0;
      for (const entry of batch) {
        const end = bytes.indexOf(10, offset), header = bytes.subarray(offset, end).toString('utf8');
        const match = /^([0-9a-f]+) blob (\d+)$/.exec(header);
        if (end < 0 || !match || match[1] !== entry.object || Number(match[2]) !== entry.size) throw fault('SYNC_TREE_INVALID', "A remote data file could not be read completely.");
        const size = Number(match[2]), start = end + 1;
        if (start + size >= bytes.length || bytes[start + size] !== 10) throw fault('SYNC_TREE_INVALID', "A remote data file could not be read completely.");
        const content = bytes.subarray(start, start + size);
        const algorithm = entry.object.length === 64 ? 'sha256' : 'sha1';
        if (crypto.createHash(algorithm).update(`blob ${size}\0`).update(content).digest('hex') !== entry.object) throw fault('SYNC_TREE_INVALID', "Remote object content verification failed.");
        for (const relative of entry.paths) {
          throwIfCancelled(config);
          const file = path.join(candidate, ...relative.split('/'));
          if (!inside(candidate, file)) throw fault('SYNC_TREE_UNSAFE', "The remote data file path is out of scope.");
          await fs.mkdir(path.dirname(file), { recursive: true });
          await fs.writeFile(file, content, { mode: 0o600 });
        }
        offset = start + size + 1;
      }
      if (offset !== bytes.length) throw fault('SYNC_TREE_INVALID', "The remote data file length does not match.");
    }
    await validateTree(candidate);
    await fs.rename(candidate, destination);
    return destination;
  } finally {
    // The candidate is a checked, generated directory under this project's runtime.
    if (!inside(syncRoot(config), candidate)) throw fault('SYNC_WORKSPACE_INVALID', "The synchronization candidate directory is out of scope.");
    await fs.rm(candidate, { recursive: true, force: true });
  }
}

async function checkWriter(config, treeRoot, capture) {
  const metadata = await readJson(path.join(treeRoot, 'sources', config.sourceId, 'source.json'));
  if (metadata?.writer_id && metadata.writer_id !== capture.writerId) throw fault('SYNC_WRITER_CONFLICT', "Another device owns this source ID. Initialize a separate source for this device.");
}

function validateCapture(config, capture) {
  if (!sourcePattern.test(config.sourceId) || capture.sourceId && capture.sourceId !== config.sourceId || !capture.writerId || !Array.isArray(capture.files) || !capture.files.length) throw fault('SYNC_CAPTURE_INVALID', "Invalid published source snapshot.");
  const prefix = 'sources/' + config.sourceId + '/', seen = new Set();
  for (const file of capture.files) {
    if (!safeRelative(file.path) || !file.path.startsWith(prefix) || !Buffer.isBuffer(file.bytes) || seen.has(file.path)) throw fault('SYNC_SOURCE_SCOPE', "The synchronization snapshot contains another source or duplicate paths. Upload was blocked.");
    seen.add(file.path);
  }
}

function validateIntegrationCapture(capture) {
  if (!capture || !/^[0-9a-f]{64}$/.test(capture.inputHash || '') || !capture.sourceDigests || typeof capture.sourceDigests !== 'object' || !Array.isArray(capture.files) || !capture.files.length) throw fault('SYNC_INTEGRATION_INVALID', "Invalid cross-source integration snapshot.");
  const seen = new Set();
  for (const file of capture.files) {
    if (!safeRelative(file.path) || !file.path.startsWith('integrated/') || !Buffer.isBuffer(file.bytes) || seen.has(file.path)) throw fault('SYNC_INTEGRATION_SCOPE', "The integration snapshot contains out-of-scope or duplicate paths. Upload was blocked.");
    seen.add(file.path);
  }
}

function sameSourceDigests(first, second) {
  const stable = value => {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
    return value;
  };
  return JSON.stringify(stable(first)) === JSON.stringify(stable(second));
}

async function validateIntegrationCaptureBytes(config, capture, validate) {
  const candidate = assertProjectPath(config, path.join(syncRoot(config), 'integration-captures', crypto.randomUUID()));
  await assertNoProjectLinks(config, candidate);
  await fs.mkdir(candidate, { recursive: true });
  try {
    for (const file of capture.files) {
      const destination = path.join(candidate, ...file.path.split('/'));
      if (!inside(candidate, destination)) throw fault('SYNC_INTEGRATION_SCOPE', "The integration candidate directory is out of scope.");
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.writeFile(destination, file.bytes, { mode: 0o600 });
    }
    const selected = await validate(candidate);
    if (!selected?.manifest || selected.manifest.input_hash !== capture.inputHash || !sameSourceDigests(selected.manifest.source_digests, capture.sourceDigests)) throw fault('SYNC_INTEGRATION_INVALID', "The integration snapshot does not match its declared source summaries. Upload was blocked.");
  } finally {
    if (!inside(syncRoot(config), candidate)) throw fault('SYNC_WORKSPACE_INVALID', "The integration candidate directory is out of scope.");
    await fs.rm(candidate, { recursive: true, force: true });
  }
}

async function overlaySource(config, git, checkout, revision, treeRoot, capture) {
  // A mixed reset writes only the isolated index, avoiding configured smudge filters.
  if (path.resolve(checkout) !== path.resolve(checkoutPath(config)) || path.resolve(checkout) === path.resolve(config.dataRoot)) throw fault('SYNC_WORKSPACE_INVALID', "The synchronization workspace is out of scope.");
  await assertNoProjectLinks(config, path.join(checkout, '.git'));
  await git(['reset', '--mixed', revision], { cwd: checkout });
  for (const entry of await fs.readdir(checkout)) {
    if (entry === '.git') continue;
    const target = path.join(checkout, entry);
    if (!inside(checkout, target)) throw fault('SYNC_WORKSPACE_INVALID', "The synchronization workspace is out of scope.");
    await fs.rm(target, { recursive: true, force: true });
  }
  for (const entry of await fs.readdir(treeRoot)) await fs.cp(path.join(treeRoot, entry), path.join(checkout, entry), { recursive: true });
  const removed = [];
  if (capture && await latestDiaryOnly(config)) {
    const relative = 'sources/' + config.sourceId, target = path.join(checkout, relative);
    await assertNoProjectLinks(config, target);
    if (!inside(checkout, target)) throw fault('SYNC_SOURCE_SCOPE', "The source directory is out of scope.");
    // Replacement must not leave remote ancestors orphaned behind a compact
    // source's severed publication chain.
    await fs.rm(target, { recursive: true, force: true }); removed.push(relative);
  }
  for (const file of capture?.files || []) {
    const destination = path.join(checkout, ...file.path.split('/'));
    if (!inside(checkout, destination)) throw fault('SYNC_SOURCE_SCOPE', "The synchronization write path is out of scope.");
    await assertNoProjectLinks(config, destination);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.writeFile(destination, file.bytes, { mode: 0o600 });
  }
  return removed;
}

async function overlayIntegration(config, checkout, capture) {
  const existingVersions = new Set(await fs.readdir(path.join(checkout, 'integrated', 'versions')).catch(error => { if (error.code === 'ENOENT') return []; throw error; }));
  const reusableVersions = new Map();
  for (const file of capture.files) {
    const match = /^integrated\/versions\/([^/]+)\/manifest\.json$/.exec(file.path);
    if (!match || !existingVersions.has(match[1])) continue;
    const incoming = JSON.parse(file.bytes), remote = await readJson(path.join(checkout, ...file.path.split('/')));
    // Both trees were fully validated. A content-addressed version may differ
    // only in generation time, author and receipts after concurrent equal work.
    if (/^[0-9a-f]{64}$/.test(incoming.digest || '') && remote?.version === incoming.version && remote.digest === incoming.digest && remote.input_hash === incoming.input_hash && sameSourceDigests(remote.source_digests, incoming.source_digests)) reusableVersions.set(match[1], remote);
  }
  for (const file of capture.files) {
    const destination = path.join(checkout, ...file.path.split('/'));
    if (!inside(checkout, destination)) throw fault('SYNC_INTEGRATION_SCOPE', "The integration synchronization write path is out of scope.");
    await assertNoProjectLinks(config, destination);
    // A refresh can move the shared active pointer, but never replace or delete immutable history.
    if (file.path.startsWith('integrated/versions/')) {
      if (reusableVersions.has(file.path.split('/')[2])) {
        const remote = reusableVersions.get(file.path.split('/')[2]);
        if (file.path.endsWith('/manifest.json')) {
          const incoming = JSON.parse(file.bytes);
          if (incoming.reference_projects) {
            const references = new Map([...(remote.reference_projects || []), ...incoming.reference_projects].map(project => [JSON.stringify([project.id, project.members]), project]));
            await fs.writeFile(destination, Buffer.from(JSON.stringify({ ...remote, reference_projects: [...references.values()] }, null, 2) + '\n'));
          }
        }
        continue;
      }
      const existing = await fs.readFile(destination).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
      if (existingVersions.has(file.path.split('/')[2]) && (!existing || !existing.equals(file.bytes))) throw fault('SYNC_INTEGRATION_HISTORY_CONFLICT', "Integration history content conflicts. Overwriting was blocked.");
    }
    let bytes = file.bytes;
    if (file.path === 'integrated/active.json') {
      const active = JSON.parse(bytes), reused = reusableVersions.get(active.version);
      if (reused) {
        active.generated_at = reused.generated_at;
        const previous = await fs.readFile(destination).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
        bytes = previous && sameSourceDigests(JSON.parse(previous), active) ? previous : Buffer.from(JSON.stringify(active, null, 2) + '\n');
      }
    }
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.writeFile(destination, bytes, { mode: 0o600 });
  }
}

async function stageCapturedFiles(config, git, checkout, files, refresh, retention = { files: [], removed: [] }) {
  const approved = new Set(retention.files.map(file => file.path));
  const paths = (await git(['ls-files', '-z'], { cwd: checkout })).stdout.toString('utf8').split('\0').filter(Boolean);
  const deleted = [];
  for (const file of paths.filter(file => retention.removed.some(prefix => file === prefix || file.startsWith(prefix + '/')))) {
    if (!await fs.stat(path.join(checkout, file)).catch(error => { if (error.code === 'ENOENT') return null; throw error; })) deleted.push(file);
  }
  for (const file of deleted) approved.add(file);
  const captured = new Map([...files, ...retention.files].map(file => [file.path, file]));
  for (const file of deleted) captured.delete(file);
  for (const file of [...captured.keys()].filter(file => retention.removed.some(prefix => file === prefix || file.startsWith(prefix + '/')))) {
    if (!await fs.stat(path.join(checkout, file)).catch(error => { if (error.code === 'ENOENT') return null; throw error; })) captured.delete(file);
  }
  files = [...captured.values()];
  if (deleted.length) await git(['update-index', '--force-remove', '-z', '--stdin'], { cwd: checkout, input: deleted.join('\0') + '\0' });
  if (files.length) {
    // No clean/smudge filter can run against published bytes, even with global Git filters.
    const objects = (await git(['hash-object', '-w', '--no-filters', '--stdin-paths'], { cwd: checkout, input: files.map(file => file.path).join('\n') + '\n' })).stdout.toString('utf8').trim().split('\n');
    if (objects.length !== files.length || objects.some(object => !revisionPattern.test(object.trim()))) throw fault('SYNC_INDEX_INVALID', "Source data staging is incomplete.");
    await git(['update-index', '-z', '--index-info'], { cwd: checkout, input: files.map((file, index) => '100644 ' + objects[index].trim() + '\t' + file.path + '\0').join('') });
  }
  const staged = (await git(['diff', '--cached', '--name-only', '-z'], { cwd: checkout })).stdout.toString('utf8').split('\0').filter(Boolean);
  if (staged.some(file => !safeRelative(file) || !(approved.has(file) || file.startsWith('sources/' + config.sourceId + '/') || refresh && file.startsWith('integrated/') || isUserDataPath(config, file)))) throw fault('SYNC_SOURCE_SCOPE', "The staging area contains another source. Upload was blocked.");
  return staged.length;
}

async function publishReadPointer(config, revision, root) {
  throwIfCancelled(config);
  const pointer = { revision, root, synced_at: new Date().toISOString() };
  await atomicJson(path.join(syncRoot(config), 'read.json'), pointer);
  return pointer;
}

async function discardOldReadCaches(config, keep) {
  const base = path.join(syncRoot(config), 'revisions');
  await assertNoProjectLinks(config, base);
  for (const entry of await fs.readdir(base, { withFileTypes: true })) {
    if (!(revisionPattern.test(entry.name) || /^\.candidate-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(entry.name)) || entry.name === keep) continue;
    const target = path.join(base, entry.name);
    if (!entry.isDirectory() || entry.isSymbolicLink() || !inside(base, target)) throw fault('SYNC_WORKSPACE_INVALID', "Invalid history cache path.");
    await assertNoProjectLinks(config, target);
    await fs.rm(target, { recursive: true, force: true });
  }
}

export async function readRemoteSnapshot(config) {
  const pointer = await readJson(path.join(syncRoot(config), 'read.json')).catch(() => null);
  if (!pointer || !revisionPattern.test(pointer.revision || '') || typeof pointer.root !== 'string') return null;
  const expected = path.join(syncRoot(config), 'revisions', pointer.revision);
  if (path.resolve(pointer.root) !== path.resolve(expected) || !inside(syncRoot(config), pointer.root)) return null;
  try {
    const info = await fs.lstat(pointer.root);
    if (!info.isDirectory() || info.isSymbolicLink()) return null;
    const [realWorkspace, realSync, realRoot] = await Promise.all([fs.realpath(config.workspaceRoot), fs.realpath(syncRoot(config)), fs.realpath(pointer.root)]);
    if (!inside(realWorkspace, realSync) || !inside(realSync, realRoot)) return null;
    return pointer;
  } catch { return null; }
}

async function captureIsCurrent(config, capture) {
  const directories = new Map();
  for (const file of capture.files) {
    const location = path.join(config.dataRoot, ...file.path.split('/'));
    const bytes = await fs.readFile(location).catch(() => null);
    if (!bytes || !bytes.equals(file.bytes)) return false;
    const directory = path.dirname(location);
    if (!directories.has(directory)) directories.set(directory, new Set());
    directories.get(directory).add(path.basename(location));
  }
  // The engine can append a day inside its existing active version without changing active.json.
  for (const [directory, names] of directories) {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) if (entry.isFile() && entry.name.endsWith('.json') && !names.has(entry.name)) return false;
  }
  return true;
}

export async function getSyncStatus(config) {
  const status = await readJson(statusFile(config)).catch(() => null);
  const result = { ...defaults, ...status };
  if (result.state === 'syncing') {
    const owner = await readJson(path.join(syncRoot(config), 'sync.lock')).catch(() => null);
    if (!await lockIsActive(config, path.join(syncRoot(config), 'sync.lock'), owner)) return { ...result, state: 'pending', phase: 'sync-interrupted', failed_phase: result.phase, pending: true, code: 'SYNC_INTERRUPTED', error: "The previous synchronization was interrupted. Summaries are preserved and will be retried on the next synchronization." };
  }
  return result;
}

/** Independent of scanning and model calls. It captures immutable source bytes before networking. */
export async function runSync(config, options = {}) {
  if (isRecordsLayout(config)) return (await import('./records/main-sync.mjs')).runMainSync(config, options);
  throwIfCancelled(config);
  if (config.demoMode) throw Object.assign(new Error('Demo data is frozen.'), { code: 'DEMO_FROZEN' });
  const root = syncRoot(config); await assertNoProjectLinks(config, root); await fs.mkdir(root, { recursive: true });
  const diagnosticId = crypto.randomUUID();
  const diagnostics = options.onDiagnostic ? null : createActionDiagnostics(config, { actionId: diagnosticId, action: options.operation === 'refresh' ? 'refresh-sync' : options.pullOnly ? 'pull' : 'sync' });
  const diagnosticOwner = diagnostics ? diagnosticId : /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(options.actionId || '') ? options.actionId : null;
  const diagnosticLog = diagnosticOwner ? `logs/actions/${diagnosticOwner}.jsonl` : null;
  const diagnosticSink = options.onDiagnostic;
  const onDiagnostic = event => diagnosticSink ? diagnosticSink({ ...event, sync_id: diagnosticId }) : diagnostics.record(event.event || 'sync', { ...event, sync_id: diagnosticId });
  options = { ...options, onDiagnostic };
  const started = Date.now();
  let lock, task;
  let status = { ...(await getSyncStatus(config)), state: 'syncing', error: null, code: null, uploaded_revision: null, completed_at: null, failed_phase: null, changed_files: null, captured_files: null, pending_source: false, pending_user_data: false, pending_user_data_files: 0, pending_path_hashes: [], diagnostic_error: null, started_at: new Date(started).toISOString(), elapsed_ms: 0, phase: null, attempt: 0, attempt_total: 3, sync_id: diagnosticId, diagnostic_log: diagnosticLog, diagnostics: diagnosticOwner ? { action_id: diagnosticOwner, log_path: diagnosticLog } : null };
  const surfaceDiagnosticFailure = async () => {
    if (!diagnostics?.writeError) return;
    status.diagnostic_error = diagnostics.writeError;
    // The main status was already written. Do not turn log-health reporting
    // into a transfer failure if this additional status update is unavailable.
    await atomicJson(statusFile(config), status).catch(() => {});
  };
  const publishStatus = async patch => {
    const now = new Date().toISOString();
    if (patch.phase && patch.phase !== status.phase) patch = { ...patch, phase_started_at: now };
    status = { ...status, ...patch, updated_at: now, elapsed_ms: Date.now() - started };
    await atomicJson(statusFile(config), status);
    if (status.state === 'synced' && task) await task.complete({ revision: status.revision });
    const progress = { sync_id: diagnosticId, phase: status.phase, state: status.state, attempt: status.attempt, attempt_total: status.attempt_total, pending: status.pending, revision: status.revision, elapsed_ms: status.elapsed_ms, phase_started_at: status.phase_started_at, updated_at: now, ...(status.code ? { code: status.code } : {}), ...(patch.captured_files != null ? { captured_files: patch.captured_files } : {}), ...(patch.changed_files != null ? { changed_files: patch.changed_files } : {}) };
    await notifySafely(options.onProgress, progress);
    if (diagnostics) await diagnostics.record('sync-progress', progress);
    await surfaceDiagnosticFailure();
  };
  const pendingChanges = async (capture, merged) => {
    const pendingSource = Boolean(capture && !await (options.captureIsCurrent || captureIsCurrent)(config, capture));
    const user = await userDataCaptureChanges(config, merged);
    const fields = { pending_source: pendingSource, pending_user_data: !user.current, pending_user_data_files: user.changed_files, pending_path_hashes: user.path_hashes };
    if (pendingSource || !user.current) await notifySafely(onDiagnostic, { event: 'sync-input-changed', ...fields });
    return { ...fields, pending: pendingSource || !user.current };
  };
  try {
    lock = await acquireLock(config, path.join(root, 'sync.lock'), { kind: 'data-sync', sourceId: config.sourceId });
    task = await beginTaskAttempt(config, 'sync', { source: config.sourceId, operation: options.operation || 'sync' });
    config = { ...config, syncAttemptRoot: task.root };
    await publishStatus({ phase: 'sync-preparing' });
    if (options.force || options.forcePush) throw fault('SYNC_FORCE_FORBIDDEN', "Force push is forbidden for data synchronization.");
    let integrationCapture = options.integrationCapture || null;
    if (integrationCapture && (options.operation !== 'refresh' || options.pullOnly)) throw fault('SYNC_INTEGRATION_FORBIDDEN', "Only the refresh workflow can upload cross-source integration data.");
    if (integrationCapture) {
      validateIntegrationCapture(integrationCapture);
      integrationCapture = { ...integrationCapture, sourceDigests: structuredClone(integrationCapture.sourceDigests), files: integrationCapture.files.map(file => ({ path: file.path, bytes: Buffer.from(file.bytes) })) };
    }
    const validateTree = async tree => {
      await (options.validatePublishedTree || validatePublishedTree)(tree);
      await validateUserDataTree(config, tree);
      const integration = await (options.validateIntegrationTree || validateIntegrationTree)(tree);
      if (integration) {
        const input = await (options.integrationInputFromTree || integrationInputFromTree)(tree);
        if (integration.manifest.input_hash === input.inputHash) await (options.validateIntegrationAgainstInput || validateIntegrationAgainstInput)(integration, input);
      }
    };
    if (integrationCapture) await validateIntegrationCaptureBytes(config, integrationCapture, options.validateIntegrationTree || validateIntegrationTree);
    const git = await makeGit(config, options), remote = await resolveRemote(config, git);
    await publishStatus({ phase: 'sync-capturing' });
    const userCapture = await captureUserData(config);
    let capture = null;
    if (!options.pullOnly) {
      try {
        capture = await (options.capturePublishedSource || capturePublishedSource)(config);
        validateCapture(config, capture);
      } catch (error) { if (error.code !== 'SOURCE_NOT_PUBLISHED') throw error; }
    }
    await publishStatus({ pending: options.pullOnly ? status.pending : Boolean(capture || userCapture.files.length || integrationCapture), source_digest: capture?.digest ?? status.source_digest ?? null, captured_files: (capture?.files.length || 0) + userCapture.files.length + (integrationCapture?.files.length || 0) });
    const checkout = await prepareCheckout(config, git, remote);
    for (let attempt = 0; attempt < 3; attempt++) {
      await publishStatus({ phase: 'sync-fetching', attempt: attempt + 1 });
      const revision = await fetchRevision(config, git, checkout, onDiagnostic);
      await publishStatus({ phase: 'sync-validating' });
      const treeRoot = await extractTree(config, git, checkout, revision, validateTree);
      if (capture) await checkWriter(config, treeRoot, capture);
      await publishStatus({ phase: 'sync-applying' });
      const mergedUserCapture = await mergeUserDataCapture(config, userCapture, treeRoot);
      await applyRemoteUserData(config, treeRoot);
      // Only complete, validated remote versions become visible to readers.
      await publishReadPointer(config, revision, treeRoot);
      await publishStatus({ revision });
      if (options.pullOnly || !capture && !integrationCapture && !mergedUserCapture.files.length) { await publishStatus({ phase: 'sync-completed', state: 'synced', pending: Boolean(status.pending || mergedUserCapture.pending), last_success: new Date().toISOString(), completed_at: new Date().toISOString() }); return status; }
      await publishStatus({ phase: 'sync-staging' });
      const replacedSources = await overlaySource(config, git, checkout, revision, treeRoot, capture);
      for (const file of mergedUserCapture.files) {
        const destination = path.join(checkout, ...file.path.split('/'));
        if (!isUserDataPath(config, file.path) || !inside(checkout, destination)) throw fault('SYNC_USER_DATA_SCOPE', "The shared user data write path is out of scope.");
        await assertNoProjectLinks(config, destination);
        await fs.mkdir(path.dirname(destination), { recursive: true });
        await fs.writeFile(destination, file.bytes, { mode: 0o600 });
      }
      if (integrationCapture) {
        const currentInput = await (options.integrationInputFromTree || integrationInputFromTree)(checkout);
        if (currentInput.inputHash !== integrationCapture.inputHash || !sameSourceDigests(currentInput.sourceDigests, integrationCapture.sourceDigests)) throw fault('SYNC_INTEGRATION_STALE', "Source summaries changed during integration. Pull and organize them again before uploading.");
        await overlayIntegration(config, checkout, integrationCapture);
        const merged = await (options.validateIntegrationTree || validateIntegrationTree)(checkout);
        if (!merged?.manifest || merged.manifest.input_hash !== integrationCapture.inputHash || !sameSourceDigests(merged.manifest.source_digests, integrationCapture.sourceDigests)) throw fault('SYNC_INTEGRATION_INVALID', "The integration snapshot does not match its declared source summaries. Upload was blocked.");
      }
      // The shared policy removes obsolete copies only after validation; every
      // source's current active publication and all its project/date facts stay.
      const retention = await latestDiaryOnly({ ...config, dataRoot: checkout, writerDataRoot: checkout }) ? await compactDiaryTree(config, checkout) : { files: [], removed: [] };
      retention.removed.push(...replacedSources);
      const changed = await stageCapturedFiles(config, git, checkout, [...(capture?.files || []), ...(integrationCapture?.files || []), ...mergedUserCapture.files], Boolean(integrationCapture), retention);
      if (!changed) {
        const remaining = await pendingChanges(capture, mergedUserCapture);
        await publishStatus({ phase: 'sync-completed', state: remaining.pending ? 'pending' : 'synced', ...remaining, changed_files: 0, last_success: new Date().toISOString(), completed_at: new Date().toISOString() }); return status;
      }
      await validateTree(checkout);
      await git(['commit', '-m', integrationCapture ? 'Refresh source and integrated diary ' + config.sourceId : 'Sync source ' + config.sourceId], { cwd: checkout });
      await options.beforePush?.({ attempt, checkout, revision });
      await publishStatus({ phase: 'sync-uploading', changed_files: changed });
      const pushed = await git(['push', 'origin', 'HEAD:refs/heads/main'], { cwd: checkout, allowFailure: true });
      if (pushed.code !== 0) {
        // Git's reference transaction can report this CAS race without the
        // usual non-fast-forward wording. Other remote rejections still fail.
        if (/\[rejected\]|non-fast-forward|fetch first|cannot lock ref.*expected|\[remote rejected\][^\r\n]*\(incorrect old value provided\)/i.test(pushed.stderr || '')) {
          if (attempt === 2) throw fault('SYNC_RETRY_EXHAUSTED', "Concurrent uploads prevented synchronization. Pending summaries are preserved for the next retry.");
          await publishStatus({ phase: 'sync-retrying' });
          continue;
        }
        throw fault(gitFailureCode(pushed.stderr), "Upload temporarily failed. Summaries are preserved for the next synchronization retry.");
      }
      await publishStatus({ phase: 'sync-verifying' });
      const uploadedRevision = (await git(['rev-parse', 'HEAD'], { cwd: checkout })).stdout.toString('utf8').trim();
      const uploadedRoot = await extractTree(config, git, checkout, uploadedRevision, validateTree);
      await applyRemoteUserData(config, uploadedRoot);
      await publishReadPointer(config, uploadedRevision, uploadedRoot);
      const remaining = await pendingChanges(capture, mergedUserCapture);
      await publishStatus({ phase: 'sync-completed', state: remaining.pending ? 'pending' : 'synced', ...remaining, revision: uploadedRevision, uploaded_revision: uploadedRevision, last_success: new Date().toISOString(), completed_at: new Date().toISOString() });
      return status;
    }
  } catch (error) {
    if (isCancelled(error)) {
      await publishStatus({ state: 'pending', pending: true, phase: 'sync-interrupted', code: 'SYNC_INTERRUPTED' });
      throw error;
    }
    if (error.code === 'LOCKED' && !lock) return { ...(await getSyncStatus(config)), busy: true };
    if (error.code === 'LOCKED') { await publishStatus({ phase: 'sync-waiting', state: 'pending', pending: true, code: 'SOURCE_BUSY', error: null }); return status; }
    const code = error.code || 'SYNC_FAILED';
    const offline = ['SYNC_OFFLINE', 'SYNC_AUTH_REQUIRED', 'SYNC_GIT_FAILED', 'SYNC_TIMEOUT'].includes(code);
    await notifySafely(onDiagnostic, { event: 'sync-failure', phase: status.phase, elapsed_ms: Date.now() - started, code, error });
    const known = {
      SYNC_REMOTE_MISSING: "No diary data repository remote is configured.", SYNC_REMOTE_INVALID: "Invalid data repository remote.", SYNC_REMOTE_CREDENTIALS: "Remote URLs cannot contain credentials.", SYNC_WRITER_CONFLICT: "This source ID conflicts with another device. Initialize a separate source.",
      SYNC_SOURCE_SCOPE: "An upload path is outside this source. Synchronization was blocked.", SYNC_RETRY_EXHAUSTED: "Concurrent uploads prevented synchronization. Summaries are preserved for the next retry.",
      SYNC_INTEGRATION_FORBIDDEN: "Only the refresh workflow can upload cross-source integration data.", SYNC_INTEGRATION_SCOPE: "An upload path is outside the integration directory. Synchronization was blocked.",
      SYNC_INTEGRATION_INVALID: "Invalid cross-source integration snapshot. Synchronization was blocked.", SYNC_INTEGRATION_STALE: "Source summaries changed during integration. Pull and organize them again before uploading.",
      SYNC_INTEGRATION_HISTORY_CONFLICT: "Integration history content conflicts. Overwriting was blocked.",
      SYNC_FORCE_FORBIDDEN: "Force push is forbidden for data synchronization.",
      SYNC_TIMEOUT: "Git synchronization timed out. Check the network and Git authentication, then retry.", SYNC_PROCESS_INTERRUPTED: "The Git synchronization process was interrupted. Retry the operation.",
    };
    await publishStatus({ phase: 'sync-failed', failed_phase: status.phase, state: code === 'SYNC_INTEGRATION_STALE' ? 'pending' : offline ? 'offline' : 'failed', pending: !options.pullOnly || status.pending, code, completed_at: new Date().toISOString(), error: known[code] || "Data synchronization is incomplete. Published diaries and the previous read cache are preserved." });
    return status;
  } finally {
    try {
      if (lock && status.state === 'synced' && status.pending === false && await latestDiaryOnly(config)) {
        const pointer = await readRemoteSnapshot(config);
        if (pointer) await discardOldReadCaches(config, pointer.revision);
        const work = task && path.join(task.root, 'work');
        const attempts = path.join(config.runtimeRoot, 'task-attempts');
        if (work && inside(attempts, task.root) && path.dirname(task.root) === attempts) {
          await assertNoProjectLinks(config, work); await fs.rm(work, { recursive: true, force: true });
        }
      }
    } catch (error) { await notifySafely(onDiagnostic, { event: 'cache-cleanup-deferred', error }); }
    await lock?.release(); await diagnostics?.flush(); await surfaceDiagnosticFailure();
  }
}
