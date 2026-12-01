import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { recordsError } from './identity.mjs';
import { signalFor, cancellationError } from '../cancellation.mjs';
import { transportDiagnostics } from '../action-diagnostics.mjs';

const environments = new WeakMap();
const loginRequired = () => recordsError('GITHUB_AUTH_REQUIRED', 'Complete normal GitHub CLI sign-in on this device with access to the diary repository. Never paste a credential into chat.');
const cancelled = signal => { if (signal?.aborted) throw cancellationError(); };

export function resolveGitHubExecutable(config, options = {}) {
  const local = path.join(config.scriptsRoot, '.local', 'tools', 'github-cli', 'bin', process.platform === 'win32' ? 'gh.exe' : 'gh');
  return options.executable || options.ghExecutable || config.ghExecutable || (existsSync(local) ? local : 'gh');
}

function execute(executable, args, { cwd, env, signal, input, maximumBytes = 24 * 1024 * 1024, timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    cancelled(signal);
    const child = execFile(executable, args, { cwd, env, signal, timeout: timeoutMs, windowsHide: true, maxBuffer: maximumBytes, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (signal?.aborted) { reject(cancellationError()); return; }
      if (error?.code === 'ENOENT') { reject(recordsError('GITHUB_CLI_REQUIRED', 'Install GitHub CLI inside this project or on PATH, then complete normal GitHub sign-in.')); return; }
      // Raw process errors can embed private API bodies. They stay inside this
      // module, and only fixed classifications may leave the failure path.
      resolve({ code: error ? Number.isInteger(error.code) ? error.code : 1 : 0, stdout: stdout || '', stderr: stderr || '', failure_kind: error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'response_limit' : error?.killed ? 'timeout' : undefined });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function childEnvironment(value) {
  const env = { ...value, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_NO_EXTENSION_UPDATE_NOTIFIER: '1' };
  delete env.GH_DEBUG;
  return env;
}

function repositoryFor(config, options) {
  const remote = /^(?:https:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(config.dataRemote || '');
  const repository = options.repository || config.records?.repository || remote?.[1] || null;
  if (repository != null && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) throw recordsError('RECORDS_REPOSITORY_INVALID', 'Invalid GitHub credential destination.');
  return repository;
}

async function gitCredential(config, repository, options) {
  const { makeGit, runGitProcess } = await import('../sync.mjs');
  // scriptsRoot exists on upload-only Linux devices; dataRoot need not contain
  // a checkout. makeGit's helper delegates only credential `get`, never store
  // or erase, and its nonsecret trust overlay remains inside project runtime.
  const credentialConfig = { ...config, dataRoot: config.scriptsRoot, runtimeRoot: config.runtimeRoot || path.join(config.scriptsRoot, '.local'), signal: options.signal };
  let result;
  try {
    const input = 'protocol=https\nhost=github.com\n' + (repository ? 'path=' + repository + '.git\n' : '') + '\n';
    if (options.readOnly) {
      const env = { ...(options.env || process.env), GIT_ASKPASS: '', SSH_ASKPASS: '', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never', GIT_OPTIONAL_LOCKS: '0' };
      for (const key of Object.keys(env)) if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|SHALLOW_FILE|QUARANTINE_PATH)$/.test(key) || /^GIT_TRACE/.test(key) || key === 'GIT_CONFIG_PARAMETERS' || key === 'GIT_CONFIG_COUNT' || /^GIT_CONFIG_(KEY|VALUE)_/.test(key) || /^GCM_TRACE/.test(key)) delete env[key];
      result = await (options.runGitProcess || runGitProcess)(config.gitExecutable || 'git', ['-c', 'safe.directory=' + path.resolve(config.scriptsRoot).replaceAll('\\', '/'), '-c', 'credential.interactive=never', 'credential', 'fill'], { cwd: config.scriptsRoot, env, input, signal: options.signal, timeoutMs: options.credentialTimeoutMs ?? 20000, maximumBytes: 65536 });
    } else {
      const git = await (options.makeGit || makeGit)(credentialConfig, { timeoutMs: options.credentialTimeoutMs ?? 20000, runProcess: (executable, args, processOptions) => runGitProcess(executable, args, { ...processOptions, env: { ...processOptions.env, GIT_ASKPASS: '', SSH_ASKPASS: '', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never', GIT_OPTIONAL_LOCKS: '0' } }) });
      result = await git(['credential', 'fill'], { cwd: config.scriptsRoot, input, allowFailure: true, maximumBytes: 65536 });
    }
  } catch (error) {
    cancelled(options.signal);
    throw loginRequired();
  }
  const bytes = result?.stdout;
  try {
    cancelled(options.signal);
    if (result?.code !== 0) throw loginRequired();
    const values = Object.fromEntries(String(Buffer.isBuffer(bytes) ? bytes.toString('utf8') : bytes || '').split(/\r?\n/).filter(line => line.includes('=')).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
    if (values.host && values.host.toLowerCase() !== 'github.com' || values.protocol && values.protocol !== 'https') throw loginRequired();
    const token = values.password || (values.authtype?.toLowerCase() === 'bearer' ? values.credential : null);
    if (typeof token !== 'string' || !token || /[\r\n\0]/.test(token)) throw loginRequired();
    return token;
  } finally {
    // The one unavoidable credential response buffer is never logged/cached.
    if (Buffer.isBuffer(bytes)) bytes.fill(0);
  }
}

async function resolveEnvironment(config, options) {
  const signal = options.signal || signalFor(config), env = childEnvironment(options.env || process.env), executable = resolveGitHubExecutable(config, options);
  cancelled(signal);
  if (env.GH_TOKEN || env.GITHUB_TOKEN) return env;
  let status;
  try { status = await (options.runProcess || execute)(executable, ['auth', 'status', '--hostname', 'github.com'], { cwd: config.scriptsRoot, env, signal, timeoutMs: options.authTimeoutMs ?? 20000, maximumBytes: 65536 }); }
  catch (error) {
    cancelled(signal);
    if (['ENOENT', 'GITHUB_CLI_REQUIRED'].includes(error.code)) throw recordsError('GITHUB_CLI_REQUIRED', 'Install GitHub CLI inside this project or on PATH, then complete normal GitHub sign-in.');
    throw loginRequired();
  }
  if (status?.code === 0) return env;
  const token = await gitCredential(config, repositoryFor(config, options), { ...options, signal });
  return { ...env, GH_TOKEN: token };
}

/** Resolve only existing credentials. No auth login/setup-git, approve/reject,
 * clone, credential file or global configuration mutation occurs here. */
export async function githubEnvironment(config, options = {}) {
  const signal = options.signal || signalFor(config); cancelled(signal);
  if (options.runProcess || options.makeGit || options.runGitProcess || options.env || options.refresh) return resolveEnvironment(config, { ...options, signal });
  const key = resolveGitHubExecutable(config, options) + ':' + (repositoryFor(config, options) || 'github.com') + ':' + Boolean(options.readOnly);
  let cache = environments.get(config);
  if (!cache) { cache = new Map(); environments.set(config, cache); }
  const saved = cache.get(key);
  if (saved && saved.expires > Date.now()) return saved.promise;
  const promise = resolveEnvironment(config, { ...options, signal });
  cache.set(key, { promise, expires: Date.now() + 60000 });
  try { return await promise; } catch (error) { cache.delete(key); throw error; }
}

function failureKind(stderr, code, supplied) {
  if (['response_limit', 'timeout'].includes(supplied)) return supplied;
  if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'response_limit';
  if (['ETIMEDOUT', 'ESOCKETTIMEDOUT'].includes(code) || /timed?\s*out|timeout|deadline exceeded/i.test(stderr)) return 'timeout';
  if (['ENOTFOUND', 'EAI_AGAIN'].includes(code) || /no such host|temporary failure in name resolution|could not resolve host/i.test(stderr)) return 'dns';
  if (/certificate|x509|tls|ssl/i.test(stderr)) return 'tls';
  if (['ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'EPIPE', 'ENETUNREACH', 'EHOSTUNREACH'].includes(code) || /\bconnection\b|\bsocket\b|\bEOF\b|reset by peer|network is unreachable|connectex/i.test(stderr)) return 'connection';
  return 'unknown';
}
function failureMetadata(result = {}, code) {
  const stderr = String(result.stderr || ''), status = /HTTP(?:\/[\d.]+)?\s+(\d{3})/i.exec(stderr)?.[1];
  return transportDiagnostics({ http_status: status ? Number(status) : null, failure_kind: result.failure_kind === 'response_limit' ? 'response_limit' : status ? 'http' : failureKind(stderr, code, result.failure_kind), exit_code: Number.isInteger(result.code) ? result.code : undefined, stdout_bytes: Buffer.byteLength(result.stdout || ''), stderr_bytes: Buffer.byteLength(result.stderr || '') });
}
function commandFailure(result) {
  const stderr = String(result?.stderr || ''), fields = failureMetadata(result), status = fields.http_status;
  const error = [401, 403].includes(status) || status == null && /gh auth login|not logged|authentication/i.test(stderr) ? loginRequired()
    : status === 404 ? recordsError('GITHUB_NOT_FOUND', 'The requested GitHub path is unavailable.')
    : [409, 422].includes(status) ? recordsError('RECORDS_REMOTE_CONFLICT', 'The remote repository changed. Retry against its current head or ask the agent to resolve the conflict.')
    : recordsError('GITHUB_API_FAILED', 'The GitHub operation failed. Resolve authentication, network or repository conditions in the agent.');
  return Object.assign(error, fields);
}

export async function runGitHubCommand(config, args, input, options = {}) {
  const signal = options.signal || signalFor(config), executable = resolveGitHubExecutable(config, options);
  const env = await githubEnvironment(config, { ...options, signal, executable });
  let result;
  try { result = await (options.runProcess || execute)(executable, args, { cwd: options.cwd || config.scriptsRoot, env, signal, input: input == null ? undefined : JSON.stringify(input), timeoutMs: options.timeoutMs, maximumBytes: options.maximumBytes }); }
  catch (error) {
    cancelled(signal);
    if (['ENOENT', 'GITHUB_CLI_REQUIRED'].includes(error.code)) throw recordsError('GITHUB_CLI_REQUIRED', 'Install GitHub CLI inside this project or on PATH, then complete normal GitHub sign-in.');
    throw Object.assign(recordsError('GITHUB_API_FAILED', 'The GitHub operation could not complete. Check network and GitHub CLI authentication.'), failureMetadata({ code: Number.isInteger(error.code) ? error.code : undefined, stderr: '', stdout: '', failure_kind: error.killed ? 'timeout' : undefined }, error.code));
  }
  cancelled(signal);
  if (result?.code !== 0) { const error = commandFailure(result); if (error.code === 'GITHUB_AUTH_REQUIRED') environments.delete(config); throw error; }
  const output = Buffer.isBuffer(result.stdout) ? result.stdout.toString('utf8') : String(result.stdout || '');
  if (options.parseJson === false) return output;
  try { return output.trim() ? JSON.parse(output) : null; }
  catch { throw Object.assign(recordsError('GITHUB_RESPONSE_INVALID', 'GitHub returned an invalid JSON response.'), transportDiagnostics({ http_status: null, failure_kind: 'invalid_json', exit_code: 0, stdout_bytes: Buffer.byteLength(output), stderr_bytes: Buffer.byteLength(result.stderr || '') })); }
}
