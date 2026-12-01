import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { acquireConfigurationLock, acquireLock, processAlive, readJson, APPLICATION_VERSION, validSourceId } from '../core/common.mjs';
import { assertCollectorPath } from '../core/engine.mjs';
import { assertDesktopStopped } from './desktop-update-guard.mjs';

const fail = (code, message) => Object.assign(new Error(message), { code, category: 'configuration' });
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const busy = () => fail('DESKTOP_MIGRATION_BUSY', 'The old service is processing or transferring data. Wait for it to finish, then invoke the VibeDays skill.');
const samePath = (a, b, platform) => typeof a === 'string' && typeof b === 'string' && (platform === 'win32' ? path.win32.resolve(a).toLowerCase() === path.win32.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));

/** Parse Windows argv quoting without executing any command text. */
export function windowsCommandArguments(command) {
  if (typeof command !== 'string' || /[\r\n\0]/.test(command)) throw fail('DESKTOP_MIGRATION_PROCESS', 'The process command line could not be verified.');
  const words = []; let at = 0;
  while (at < command.length) {
    while (/\s/.test(command[at] || '')) at++;
    if (at >= command.length) break;
    let word = '', quoted = false;
    while (at < command.length && (quoted || !/\s/.test(command[at]))) {
      let slashes = 0;
      while (command[at] === '\\') { slashes++; at++; }
      if (command[at] === '"') {
        word += '\\'.repeat(Math.floor(slashes / 2));
        if (slashes % 2) word += '"'; else quoted = !quoted;
        at++;
      } else {
        word += '\\'.repeat(slashes);
        if (at < command.length && (quoted || !/\s/.test(command[at]))) word += command[at++];
      }
    }
    if (quoted) throw fail('DESKTOP_MIGRATION_PROCESS', 'The process command line contains ambiguous quoting.');
    words.push(word);
  }
  return words;
}

function runInspection(command, args, config) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: config.scriptsRoot, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TMP: config.runtimeRoot, TEMP: config.runtimeRoot, TMPDIR: config.runtimeRoot } });
    let output = '', bytes = 0;
    const timer = setTimeout(() => { child.kill(); reject(fail('DESKTOP_MIGRATION_PROCESS_UNAVAILABLE', 'Process inspection timed out. Invoke the VibeDays skill in the permitted host context.')); }, 10000);
    child.stdout.on('data', data => { bytes += data.length; if (bytes > 65536) { child.kill(); return; } output += data; });
    child.stderr.resume();
    child.once('error', () => { clearTimeout(timer); reject(fail('DESKTOP_MIGRATION_PROCESS_UNAVAILABLE', 'Process inspection is unavailable. Invoke the VibeDays skill in the permitted host context.')); });
    child.once('close', code => { clearTimeout(timer); code === 0 && bytes <= 65536 ? resolve(output.trim()) : reject(fail('DESKTOP_MIGRATION_PROCESS_UNAVAILABLE', 'Process identity could not be inspected. No service was stopped.')); });
  });
}

async function inspectProcess(pid, config, platform) {
  if (platform === 'win32') {
    const command = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const output = await runInspection(command, ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' | Select-Object ProcessId,ExecutablePath,CommandLine,CreationDate | ConvertTo-Json -Compress`], config);
    let info; try { info = JSON.parse(output); } catch { throw fail('DESKTOP_MIGRATION_PROCESS_UNAVAILABLE', 'The process identity response could not be verified.'); }
    return { pid: info.ProcessId, executable: info.ExecutablePath, argv: windowsCommandArguments(info.CommandLine), createdAt: String(info.CreationDate || '') };
  }
  if (platform === 'linux') {
    const [command, executable, stat] = await Promise.all([fs.readFile(`/proc/${pid}/cmdline`), fs.readlink(`/proc/${pid}/exe`), fs.readFile(`/proc/${pid}/stat`, 'utf8')]);
    return { pid, executable, argv: command.toString('utf8').split('\0').filter(Boolean), createdAt: stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] };
  }
  // ps does not preserve unambiguous argv boundaries for paths containing spaces.
  // Reject those cases rather than guessing which process an Agent may stop.
  const [command, executable, started] = await Promise.all([runInspection('/bin/ps', ['-ww', '-p', String(pid), '-o', 'command='], config), runInspection('/bin/ps', ['-p', String(pid), '-o', 'comm='], config), runInspection('/bin/ps', ['-p', String(pid), '-o', 'lstart='], config)]);
  if (/\s/.test(executable) || /\s/.test(path.join(config.scriptsRoot, 'cli.mjs'))) throw fail('DESKTOP_MIGRATION_PROCESS_UNAVAILABLE', 'The legacy process arguments need manual Agent verification on this platform.');
  return { pid, executable, argv: command.split(/\s+/), createdAt: started };
}

function verifyProcess(info, config, owner, platform) {
  const argv = info?.argv;
  const script = path.join(config.scriptsRoot, 'cli.mjs');
  if (info?.pid !== owner.pid || !Array.isArray(argv) || !info.createdAt || !samePath(argv[0], info.executable, platform) || !/^node(?:\.exe)?$/i.test(platform === 'win32' ? path.win32.basename(info.executable || '') : path.basename(info.executable || '')) || !samePath(argv[1], script, platform) || argv[2] !== 'start') throw fail('DESKTOP_MIGRATION_PROCESS', 'The running process does not match this installation’s legacy service.');
  const options = new Map();
  for (let i = 3; i < argv.length; i++) {
    const key = argv[i];
    if (!['--no-open', '--source', '--port', '--expected-scope'].includes(key) || options.has(key)) throw fail('DESKTOP_MIGRATION_PROCESS', 'The legacy service arguments could not be verified.');
    options.set(key, key === '--no-open' ? true : argv[++i]);
  }
  if (options.get('--source') !== config.sourceId || options.get('--port') !== String(owner.port) || options.get('--no-open') !== true || options.has('--expected-scope') && !/^[a-f0-9]{64}$/.test(options.get('--expected-scope') || '')) throw fail('DESKTOP_MIGRATION_PROCESS', 'The running process has a different source or Web port.');
  return { pid: info.pid, executable: info.executable, createdAt: info.createdAt };
}

async function fetchJson(url, request = fetch) {
  const response = await request(url, { redirect: 'error', signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw fail('DESKTOP_MIGRATION_HEALTH', 'The old service did not return its expected identity/status.');
  return response.json();
}

function verifyIdle(status) {
  if (!status || !['idle', 'completed', 'failed'].includes(status.state) || status.data_action?.state === 'running' || status.published_sync?.state === 'running' || status.sync?.state === 'syncing') throw busy();
  if (status.sync?.pending === true) throw fail('DESKTOP_MIGRATION_PENDING_SYNC', 'Published data still awaits synchronization. Ask the Agent to resume that upload before migrating the service.');
}

/** Read-only proof of one exact old service; never starts, stops or repairs it. */
export async function inspectLegacyService(config, { platform = process.platform, alive = processAlive, inspect = (pid, current) => inspectProcess(pid, current, platform), request = fetch, desktopStopped = assertDesktopStopped } = {}) {
  if (config.viewer || config.localOnly || !validSourceId(config.sourceId) || !config.writerId) throw fail('DESKTOP_MIGRATION_SCOPE', 'Migration requires the established ordinary local source.');
  await desktopStopped(config, { alive });
  const lockFile = await assertCollectorPath(config, path.join(config.runtimeRoot, 'server.lock'));
  const owner = await readJson(lockFile);
  if (!owner || !Number.isInteger(owner.pid) || owner.pid < 1 || !Number.isInteger(owner.port) || owner.port < 1 || owner.port > 65535 || !owner.instanceId || owner.sourceId !== config.sourceId || !samePath(owner.dataRoot, config.dataRoot, platform) || alive(owner.pid) !== true) throw fail('DESKTOP_MIGRATION_OWNER', 'The established running service could not be identified. No process was stopped.');
  const url = `http://127.0.0.1:${owner.port}`;
  const health = await fetchJson(url + '/api/health', request);
  if (health.application !== 'aidiary' || health.sourceId !== config.sourceId || health.instanceId !== owner.instanceId || !samePath(health.dataRoot, config.dataRoot, platform) || health.viewOnly || health.localOnly || health.mode === 'demo') throw fail('DESKTOP_MIGRATION_HEALTH', 'The Web service identity does not match its saved owner.');
  if (health.applicationVersion === APPLICATION_VERSION && health.shutdown) throw fail('DESKTOP_MIGRATION_NOT_LEGACY', 'This service already supports the current lifecycle. Ask the Agent to use its normal shutdown path.');
  const status = await fetchJson(url + '/api/status', request); verifyIdle(status);
  const process = verifyProcess(await inspect(owner.pid, config), config, owner, platform);
  return { state: 'ready_to_migrate', source_id: config.sourceId, pid: owner.pid, instance_id: owner.instanceId, port: owner.port, url, application_version: health.applicationVersion || null, process, shutdown_mode: platform === 'win32' ? 'verified_idle_termination' : 'verified_idle_signal', graceful: false };
}

/** Agent-only explicit idle migration. It never opens a browser or launches new work. */
export async function migrateLegacyService(config, { apply = false, platform = process.platform, alive = processAlive, inspect, request = fetch, stop = pid => process.kill(pid, 'SIGTERM'), acquireConfiguration = acquireConfigurationLock, acquire = acquireLock, wait = pause, timeoutMs = 10000, ...options } = {}) {
  if (typeof apply !== 'boolean' || !Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) throw fail('DESKTOP_MIGRATION_OPTIONS', 'Migration requires an explicit boolean apply flag and bounded verification timeout.');
  const dependencies = { ...options, platform, alive, ...(inspect ? { inspect } : {}), request };
  const before = await inspectLegacyService(config, dependencies);
  if (!apply) return before;
  const locks = [];
  try {
    locks.push(await acquireConfiguration(config));
    const files = [path.join(config.runtimeRoot, 'data-action.lock'), path.join(config.runtimeRoot, 'collector.lock'), path.join(config.writerDataRoot || config.dataRoot, '.runtime', config.sourceId, 'writer.lock'), path.join(config.runtimeRoot, 'sync', 'sync.lock')];
    for (const file of files) {
      await assertCollectorPath(config, file); await assertCollectorPath(config, file + '.recovery');
      locks.push(await acquire(config, file, { kind: 'verified-idle-desktop-migration', sourceId: config.sourceId }));
    }
    const current = await inspectLegacyService(config, dependencies);
    if (current.pid !== before.pid || current.instance_id !== before.instance_id || current.port !== before.port || current.process.createdAt !== before.process.createdAt || !samePath(current.process.executable, before.process.executable, platform)) throw fail('DESKTOP_MIGRATION_OWNER_CHANGED', 'The service or process changed during verification. No process was stopped.');
    await stop(before.pid);
    const deadline = Date.now() + timeoutMs;
    while (alive(before.pid) !== false && Date.now() < deadline) await wait(100);
    if (alive(before.pid) !== false) throw fail('DESKTOP_MIGRATION_STOP_UNVERIFIED', 'The identified process exit could not be verified. No other process was stopped.');
    let listening = false;
    try { await request(before.url + '/api/health', { redirect: 'error', signal: AbortSignal.timeout(1000) }); listening = true; }
    catch (error) {
      const refused = value => value?.code === 'ECONNREFUSED' || value?.cause && refused(value.cause) || Array.isArray(value?.errors) && value.errors.length > 0 && value.errors.every(refused);
      if (!refused(error)) throw fail('DESKTOP_MIGRATION_PORT_UNVERIFIED', 'The listener could not be checked after exit. Ask the Agent to inspect the port before opening VibeDays.');
    }
    if (listening) throw fail('DESKTOP_MIGRATION_PORT_OCCUPIED', 'A service still answers on the Web port. Ask the Agent to inspect its identity before opening VibeDays.');
    return { ...before, state: 'migrated', stopped: true, service_started: false, browser_requested: false };
  } catch (error) {
    if (error.code === 'LOCKED') throw busy();
    throw error;
  } finally { for (const lock of locks.reverse()) await lock.release(); }
}
