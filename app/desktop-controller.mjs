import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { acquireLock, atomicJson, readJson, loadConfig, inside, APPLICATION_VERSION } from '../core/common.mjs';
import { assertCollectorPath } from '../core/engine.mjs';
import { resolveLocale } from '../shared/i18n.js';
import { systemLanguageOptions } from '../shared/system-language.mjs';
import { startServer } from './server.mjs';
import { openDiaryService, openDefaultBrowser } from './agent.mjs';
import { describeServiceScope } from './service-scope.mjs';
import { ensureDesktopSettings } from './desktop-settings.mjs';
import { recoverTaskAttempts } from '../core/task-attempts.mjs';
import { resolveBrowserLaunch } from './browser.mjs';
import { serviceRuntimeRoot } from './service-mode.mjs';
import { isRecordsLayout } from '../core/data-layout.mjs';
import { assertNativeDesktopBundle } from './native-bundle-guard.mjs';
import { loadDesktopConfig } from './collector-desktop.mjs';
import { scriptVersionWarning } from './script-version-notice.mjs';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const fault = (code, message) => Object.assign(new Error(message), { code });
const samePath = (a, b) => typeof a === 'string' && typeof b === 'string' && (process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));
const safeMessage = error => error instanceof SyntaxError || /(?:gh[pousr]_|github_pat_|sk-[a-z0-9]|bearer\s|https?:\/\/[^\s/]+@)/i.test(error?.message || '') ? 'Invoke the VibeDays Skill to inspect the private runtime error.' : String(error?.message || error).slice(0, 600);

export function validateDesktopRequest(request, config) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) throw fault('DESKTOP_REQUEST_INVALID', 'Invalid desktop request.');
  const allowed = new Set(['version', 'node', 'controller', 'sourceId', 'runtimeRoot', 'openBrowser', 'openBrowserOnStart', 'frontendAction', 'expectedScope', 'responseFile']);
  if (Object.keys(request).some(key => !allowed.has(key)) || Object.hasOwn(request, 'version') && request.version !== 1 || ['openBrowser', 'openBrowserOnStart'].some(key => Object.hasOwn(request, key) && typeof request[key] !== 'boolean') || Object.hasOwn(request, 'frontendAction') && !['refresh', 'sync', 'none'].includes(request.frontendAction)) throw fault('DESKTOP_REQUEST_INVALID', 'Invalid desktop action.');
  for (const key of ['node', 'controller', 'runtimeRoot', 'responseFile']) if (Object.hasOwn(request, key) && (typeof request[key] !== 'string' || !path.isAbsolute(request[key]))) throw fault('DESKTOP_REQUEST_INVALID', 'Desktop paths must be absolute.');
  if (Object.hasOwn(request, 'sourceId') && request.sourceId !== config.sourceId || Object.hasOwn(request, 'runtimeRoot') && !samePath(request.runtimeRoot, config.runtimeRoot)) throw fault('DESKTOP_SCOPE_MISMATCH', 'The request belongs to another installation/source.');
  if (Object.hasOwn(request, 'expectedScope') && (typeof request.expectedScope !== 'string' || !/^[a-f0-9]{64}$/.test(request.expectedScope))) throw fault('DESKTOP_REQUEST_INVALID', 'Invalid startup scope.');
  if (request.responseFile && (!inside(path.join(config.runtimeRoot, 'desktop-requests'), request.responseFile) || !/^[a-f0-9-]+\.response\.json$/i.test(path.basename(request.responseFile)))) throw fault('DESKTOP_REQUEST_INVALID', 'Desktop receipts must stay in the private request directory.');
  return request;
}

/** Open the generated private document; edits are validated by configuration --apply. */
export async function openDesktopConfiguration(config, { platform = process.platform, spawnProcess = spawn } = {}) {
  const exported = await (await import('./configuration.mjs')).exportConfiguration(config);
  const settingsFile = await assertCollectorPath(config, exported.file);
  const executable = platform === 'win32' ? 'notepad.exe' : platform === 'darwin' ? 'open' : 'xdg-open';
  const args = platform === 'darwin' ? ['-t', settingsFile] : [settingsFile];
  await new Promise((resolve, reject) => {
    const child = spawnProcess(executable, args, { cwd: config.scriptsRoot, detached: true, windowsHide: false, stdio: 'ignore' });
    child.once('error', () => reject(fault('DESKTOP_EDITOR_FAILED', 'Invoke the VibeDays Skill to open or repair the configuration.')));
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

async function forward(owner, request) {
  if (!Number.isInteger(owner?.controlPort) || owner.controlPort < 1 || owner.controlPort > 65535 || !/^[a-f0-9]{64}$/.test(owner.token || '')) throw fault('DESKTOP_OWNER_UNAVAILABLE', 'The tray application is still starting.');
  // Only the launcher consumes this hint. Older running owners can keep using
  // their existing opening protocol until their next ordinary restart.
  const { openBrowserOnStart, ...openingRequest } = request;
  const response = await fetch(`http://127.0.0.1:${owner.controlPort}/open`, { method: 'POST', headers: { Authorization: `Bearer ${owner.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(openingRequest), signal: AbortSignal.timeout(15000), redirect: 'error' });
  const receipt = await response.json();
  if (!response.ok) throw fault(receipt.code || 'DESKTOP_OWNER_UNAVAILABLE', receipt.error || 'Invoke the VibeDays Skill to inspect the tray application.');
  return receipt;
}

/** Failures before service startup still return a validated private receipt. */
export async function runDesktopController(options = {}) {
  let config = options.config || null;
  const load = options.load || loadDesktopConfig;
  try {
    return await startDesktopController({ ...options, load: async args => { config = await load(args); return config; } });
  } catch (error) {
    if (config && options.request?.responseFile) {
      try {
        validateDesktopRequest(options.request, config);
        await assertCollectorPath(config, options.request.responseFile);
        await atomicJson(options.request.responseFile, { ready: false, code: error.code || 'DESKTOP_START_FAILED', error: safeMessage(error) });
      } catch { /* A foreign or inaccessible receipt path is never a fallback. */ }
    }
    throw error;
  }
}

/** The native tray owns the pipes; this shared worker owns the HTTP service. */
async function startDesktopController({ request = {}, config = null, emit = () => {}, input = null, load = loadConfig, ensureSettings = ensureDesktopSettings, describeScope = describeServiceScope, serverOptions = {}, browser = openDefaultBrowser, editor = openDesktopConfiguration, nativeReply = null, pollMs = 2000, languageOptions = systemLanguageOptions(), systemLanguages = [Intl.DateTimeFormat().resolvedOptions().locale] } = {}) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) throw fault('DESKTOP_REQUEST_INVALID', 'Invalid desktop request.');
  if (!config) {
    const preview = await load({ sourceId: request.sourceId || null, readOnly: true });
    validateDesktopRequest(request, preview);
    if (request.expectedScope && (await describeScope(preview)).fingerprint !== request.expectedScope) throw fault('SKILL_SERVICE_SCOPE_CHANGED', 'Startup configuration changed. Invoke the VibeDays Skill to inspect a fresh plan.');
    emit({ type: 'runtime', sourceId: preview.sourceId, runtimeRoot: preview.runtimeRoot, settingsFile: path.join(preview.runtimeRoot, 'user-configuration.json') });
    await ensureSettings(preview);
    config = preview.writerId || preview.collectorOnly ? await load({ sourceId: preview.sourceId }) : { ...await load({ sourceId: request.sourceId || null, readOnly: true }), viewer: false, readOnly: true, setupRequired: true, syncIntervalMs: 0 };
  }
  validateDesktopRequest(request, config);
  const locale = resolveLocale(config.uiLanguage, systemLanguages, languageOptions);
  const local = (zh, en) => locale === 'zh' ? zh : en;
  emit({ type: 'locale', locale });
  emit({ type: 'runtime', sourceId: config.sourceId, runtimeRoot: config.runtimeRoot, settingsFile: path.join(config.runtimeRoot, 'user-configuration.json') });
  const scope = await describeScope(config);
  if (!/^[a-f0-9]{64}$/.test(scope?.fingerprint || '') || request.expectedScope && scope.fingerprint !== request.expectedScope) throw fault('SKILL_SERVICE_SCOPE_CHANGED', 'Startup configuration changed. Invoke the VibeDays Skill to inspect a fresh plan.');
  config = { ...config, serviceScope: scope.fingerprint, expectedServiceScope: scope.fingerprint, ...(scope.remote ? { dataRemote: scope.remote } : {}), ...(Object.hasOwn(scope, 'syncReady') ? { desktopGitReady: scope.syncReady } : {}) };
  if (scope.syncReady === false && config.desktopProcessing) config.desktopProcessing = { ...config.desktopProcessing, canAutoRefresh: false, canManualRefresh: false, reason: scope.reason || 'repository_required' };
  const desktopRoot = serviceRuntimeRoot(config);
  const lockFile = await assertCollectorPath(config, path.join(desktopRoot, 'desktop.lock'));
  const ownerFile = await assertCollectorPath(config, path.join(desktopRoot, 'desktop-owner.json'));
  if (request.responseFile) await assertCollectorPath(config, request.responseFile);
  await fs.mkdir(config.runtimeRoot, { recursive: true });
  let lock;
  try { lock = await acquireLock(config, lockFile, { kind: 'desktop', sourceId: config.sourceId }); }
  catch (error) {
    if (error.code !== 'LOCKED') throw error;
    const deadline = Date.now() + 20000;
    do {
      const owner = await readJson(ownerFile).catch(() => null), saved = await readJson(lockFile).catch(() => null);
      if (owner?.instanceId === saved?.instanceId && samePath(owner.scriptsRoot, config.scriptsRoot) && owner.applicationVersion === APPLICATION_VERSION && isRecordsLayout(config) && (owner.sourceId !== config.sourceId || !samePath(owner.dataRoot, config.dataRoot))) {
        // This launcher is transient: preserve the verified installation owner.
        emit({ type: 'reused' });
        throw fault('SERVICE_RESTART_REQUIRED', 'Another profile already owns this installation. Invoke the Agent to change its integration processor after a safe restart.');
      }
      if (owner?.instanceId === saved?.instanceId && owner?.sourceId === config.sourceId && samePath(owner.dataRoot, config.dataRoot) && samePath(owner.scriptsRoot, config.scriptsRoot) && owner.applicationVersion === APPLICATION_VERSION) {
        const receipt = await forward(owner, request);
        const reused = { ...receipt, reused: true };
        if (request.responseFile) await atomicJson(request.responseFile, reused);
        emit({ type: 'reused', url: receipt.url }); emit({ type: 'exit', code: 0 });
        return { reused: true, ready: reused, closed: Promise.resolve(), requestShutdown: async () => {} };
      }
      await pause(100);
    } while (Date.now() < deadline);
    throw fault('DESKTOP_OWNER_UNAVAILABLE', 'Invoke the VibeDays Skill to inspect the existing tray instance. No process was stopped.');
  }
  let service, control, reader, timer, finished, shutdownPromise, closing = false, starting = true, disconnected = false;
  let opening = Promise.resolve();
  const closed = new Promise(resolve => { finished = resolve; });
  const token = crypto.randomBytes(32).toString('hex');
  const status = (state, message, details = {}) => emit({ type: 'status', state, message, ...details, ...(service?.url ? { url: service.url.replace(/\/?$/, '/') } : {}) });
  const hint = error => status('error', local('请调用 VibeDays Skill，由 Agent 处理。', 'Invoke the VibeDays Skill; an Agent needs to handle this.') + (error?.code ? ` (${error.code})` : ''));
  const open = selected => {
    const task = opening.then(async () => {
      validateDesktopRequest(selected, config);
      if (closing) throw fault('SERVICE_SHUTTING_DOWN', 'VibeDays is waiting for accepted work to finish.');
      if (selected.expectedScope && selected.expectedScope !== config.serviceScope) throw fault('SERVICE_RESTART_REQUIRED', 'Invoke the VibeDays Skill to apply the changed configuration after a safe restart.');
      if (config.collectorOnly) return { ready: true, role: 'upload-only', collector_only: true, url: service.url.replace(/\/?$/, '/'), source_id: config.sourceId, browser_requested: false, browser_error: null, node_version: process.version };
      let action = selected.frontendAction;
      if (action === 'refresh' && config.desktopProcessing?.canAutoRefresh === false) action = null;
      const receipt = await openDiaryService(config, { openBrowser: selected.openBrowser !== false, browser, ...(action ? { frontendAction: action } : {}), expectedScope: config.serviceScope });
      return { ...receipt, node_version: process.version };
    });
    opening = task.catch(() => {});
    return task;
  };
  const cleanup = async () => {
    clearInterval(timer); reader?.close();
    process.removeListener('SIGINT', onSignal); process.removeListener('SIGTERM', onSignal);
    if (control?.listening) await new Promise(resolve => { control.close(resolve); control.closeIdleConnections?.(); });
    const owner = await readJson(ownerFile).catch(() => null);
    if (owner?.instanceId === lock.instanceId) await fs.rm(ownerFile, { force: true });
    await lock.release();
  };
  const requestShutdown = () => {
    if (shutdownPromise) return shutdownPromise;
    closing = true;
    status('draining', local('正在退出…', 'Quitting…'));
    // Cancel the service before waiting for any browser/open request.
    shutdownPromise = (async () => { await service.requestShutdown(); await cleanup(); status('stopped', local('服务已停止', 'Service stopped')); emit({ type: 'exit', code: 0 }); finished(); })();
    return shutdownPromise;
  };
  const setPaused = value => {
    if (closing || starting || !service?.setPaused) return;
    service.setPaused(value);
    status(value ? 'paused' : 'running', value ? local('已暂停后台任务；仍可本地编辑', 'Background work paused; local editing remains available') : local('正在运行', 'Running'));
  };
  const onSignal = () => { disconnected = true; if (!starting) requestShutdown().catch(() => {}); };
  process.on('SIGINT', onSignal); process.on('SIGTERM', onSignal);
  if (input) {
    reader = readline.createInterface({ input });
    reader.on('line', line => {
      try {
        const value = JSON.parse(line);
        if (value.command === 'native-result' && nativeReply) nativeReply(value);
        else if (value.command === 'shutdown') onSignal();
        else if (value.command === 'pause') setPaused(true);
        else if (value.command === 'resume') setPaused(false);
        else if (value.command === 'open-config') editor(config).catch(hint);
        else if (value.command === 'open' && !starting) open({ openBrowser: true }).catch(hint);
      } catch (error) { hint(error); }
    });
    reader.on('close', () => { if (!closing) onSignal(); });
  }
  try {
    status('starting', local('正在启动…', 'Starting…'));
    service = await startServer(config, { ...serverOptions, openBrowser: false });
    recoverTaskAttempts(config).catch(() => {});
    if (!service.server) throw fault('DESKTOP_RESTART_REQUIRED', 'An older service is running. Invoke the VibeDays Skill for a verified idle migration.');
    const health = await fetch(service.url + '/api/health', { signal: AbortSignal.timeout(5000) }).then(response => response.json());
    const page = await fetch(service.url + '/', { signal: AbortSignal.timeout(5000) });
    if (!page.ok || health.instanceId !== service.instanceId) throw fault('DESKTOP_SERVICE_NOT_READY', 'Service readiness could not be verified.');
    await page.arrayBuffer();
    if (disconnected) throw fault('DESKTOP_WINDOW_CLOSED', 'The tray application closed during startup.');
    control = http.createServer(async (req, res) => {
      const send = (code, value) => { if (!res.destroyed) { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(JSON.stringify(value)); } };
      if (req.method !== 'POST' || !['/open', '/control', '/work'].includes(req.url) || req.headers.host !== `127.0.0.1:${control.address()?.port}` || req.headers.authorization !== `Bearer ${token}` || req.headers.origin || req.headers['sec-fetch-site'] === 'cross-site') { send(403, { code: 'DESKTOP_CONTROL_DENIED' }); return; }
      if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] || '') || Number(req.headers['content-length'] || 0) > 8192) { send(400, { code: 'DESKTOP_REQUEST_INVALID' }); return; }
      req.setTimeout(10000, () => req.destroy());
      try {
        let raw = ''; for await (const chunk of req) { raw += chunk; if (Buffer.byteLength(raw) > 8192) throw fault('DESKTOP_REQUEST_INVALID', 'Request too large.'); }
        const fields = JSON.parse(raw);
        if (req.url === '/open') { send(200, { ...await open(fields), reused: true }); return; }
        if (req.url === '/work') {
          if (!fields || Object.keys(fields).some(key => !['action', 'endpointIds', 'historyChoice', 'pullOnly', 'maintenanceOptions', 'featureChoices', 'instanceId', 'sourceId'].includes(key)) || fields.instanceId !== lock.instanceId || fields.sourceId !== config.sourceId || !['upload', 'refresh', 'sync', 'message-counts', 'revise-briefs', 'feature-setup'].includes(fields.action) || fields.pullOnly != null && typeof fields.pullOnly !== 'boolean') throw fault('DESKTOP_REQUEST_INVALID', 'Invalid tray work request.');
          if (fields.historyChoice != null && (fields.action !== 'upload' || !['7d', '30d', 'all'].includes(fields.historyChoice) || !Array.isArray(fields.endpointIds) || fields.endpointIds.length !== 1)) throw fault('DESKTOP_REQUEST_INVALID', 'History import requires one owned endpoint and an explicit 7d, 30d or all choice.');
          if (fields.maintenanceOptions != null && (!fields.maintenanceOptions || typeof fields.maintenanceOptions !== 'object' || Array.isArray(fields.maintenanceOptions) || Object.entries(fields.maintenanceOptions).some(([key, value]) => !['integrate', 'sync', 'timeAnchors', 'from', 'to'].includes(key) || (['from', 'to'].includes(key) ? value != null && (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) : typeof value !== 'boolean')))) throw fault('DESKTOP_REQUEST_INVALID', 'Invalid maintenance options.');
          if (fields.featureChoices != null && (typeof fields.featureChoices !== 'object' || Array.isArray(fields.featureChoices) || Object.entries(fields.featureChoices).some(([key, value]) => !/^[a-z][a-z0-9-]{0,63}$/.test(key) || typeof value !== 'boolean'))) throw fault('DESKTOP_REQUEST_INVALID', 'Invalid feature choices.');
          if (closing || starting) throw fault('SERVICE_SHUTTING_DOWN', 'The service is starting or stopping.');
          req.setTimeout(0);
          send(200, { completed: true, result: await service.runOwnedAction(fields.action, { endpointIds: fields.endpointIds || null, historyChoice: fields.historyChoice || null, pullOnly: fields.pullOnly === true, maintenanceOptions: fields.maintenanceOptions || {}, featureChoices: fields.featureChoices ?? null }) }); return;
        }
        if (!fields || Object.keys(fields).some(key => !['action', 'instanceId', 'sourceId'].includes(key)) || fields.instanceId !== lock.instanceId || fields.sourceId !== config.sourceId || !['status', 'open', 'open-config', 'pause', 'resume', 'restart', 'quit'].includes(fields.action)) throw fault('DESKTOP_REQUEST_INVALID', 'Invalid service control request.');
        if (closing || starting) throw fault('SERVICE_SHUTTING_DOWN', 'The service is starting or stopping.');
        const action = fields.action;
        if (action === 'open') { send(200, { ...await open({ openBrowser: true }), action }); return; }
        if (action === 'open-config') await editor(config);
        if (action === 'pause' || action === 'resume') setPaused(action === 'pause');
        const health = await fetch(service.url + '/api/health', { signal: AbortSignal.timeout(2000) }).then(response => response.json());
        // Flush a successful acceptance receipt before native bounded shutdown.
        if (action === 'restart' || action === 'quit') res.once('finish', () => emit({ type: 'service-control', action }));
        send(200, { action, state: ['restart', 'quit'].includes(action) ? 'accepted' : health.paused ? 'paused' : 'running', running: true, paused: health.paused, instance_id: lock.instanceId, native_pid: Number(process.env.VIBEDAYS_NATIVE_PID) || null, worker_pid: process.pid, url: service.url });
      }
      catch (error) { send(error.code === 'SERVICE_SHUTTING_DOWN' ? 503 : 409, { code: error.code || 'DESKTOP_OPEN_FAILED', error: safeMessage(error) }); }
    });
    control.headersTimeout = 5000; control.requestTimeout = 10000; control.keepAliveTimeout = 1000;
    await new Promise((resolve, reject) => { control.once('error', reject); control.listen(0, '127.0.0.1', resolve); });
    await atomicJson(ownerFile, { pid: process.pid, nativePid: Number(process.env.VIBEDAYS_NATIVE_PID) || null, instanceId: lock.instanceId, sourceId: config.sourceId, scriptsRoot: config.scriptsRoot, dataRoot: config.dataRoot, applicationVersion: APPLICATION_VERSION, controlPort: control.address().port, token });
    // A foreground command may be the first owner of this session. Show its
    // ready diary once, without also dispatching the page's automatic sync.
    // Reused owners forward the original request above and stay in the background.
    const ready = await open(request.openBrowserOnStart && request.openBrowser === false
      ? { ...request, openBrowser: true, frontendAction: 'none' } : request);
    if (request.responseFile) await atomicJson(request.responseFile, ready);
    starting = false;
    if (disconnected) { await requestShutdown(); return { reused: false, ready, closed, requestShutdown }; }
    const needsAgent = !config.collectorOnly && (config.setupRequired || config.desktopProcessing?.canAutoRefresh === false && config.desktopProcessing?.reason !== 'automatic_sync_disabled');
    status(needsAgent || ready.browser_error ? 'attention' : 'running', needsAgent || ready.browser_error ? local('请调用 VibeDays Skill，由 Agent 处理。', 'Invoke the VibeDays Skill; an Agent needs to handle this.') : local('正在运行', 'Running'));
    if (pollMs > 0) {
      let polling = false, last = '';
      timer = setInterval(async () => {
        if (polling || closing) return; polling = true;
        try {
          const value = await fetch(service.url + '/api/status', { signal: AbortSignal.timeout(5000) }).then(response => response.json());
          const interrupted = value.data_action?.error === 'TASK_INTERRUPTED' || value.error === 'TASK_INTERRUPTED';
          const failed = !interrupted && (value.data_action?.state === 'failed' || value.state === 'failed') || ['conflict', 'capacity_exceeded', 'failed'].includes(value.upload?.state);
          const versionWarning = Boolean(scriptVersionWarning(value));
          const state = value.paused ? 'paused' : value.data_action?.state === 'running' ? 'syncing' : failed ? 'error' : needsAgent || versionWarning ? 'attention' : 'running';
          const signature = state + ':' + versionWarning;
          if (signature !== last) {
            last = signature;
            const message = state === 'paused' ? local('已暂停后台任务；仍可本地编辑', 'Background work paused; local editing remains available') : state === 'syncing' ? local('正在同步', 'Synchronizing') : ['error', 'attention'].includes(state) && !versionWarning ? local('请调用 VibeDays Skill，由 Agent 处理。', 'Invoke the VibeDays Skill; an Agent needs to handle this.') : local('正在运行', 'Running');
            const warning = local('版本警告：请调用 VibeDays Skill 更新本机仓库；上传继续。', 'Version warning: invoke the VibeDays Skill to update this checkout; uploads continue.');
            status(state, versionWarning ? warning + (state === 'attention' ? '' : ' ' + message) : message, { script_version_warning: versionWarning });
          }
        } catch { hint({ code: 'DESKTOP_STATUS_UNAVAILABLE' }); }
        finally { polling = false; }
      }, pollMs); timer.unref();
    }
    return { reused: false, ready, closed, requestShutdown, setPaused };
  } catch (error) {
    closing = true;
    if (service?.server) await service.requestShutdown();
    await cleanup();
    if (request.responseFile) await atomicJson(request.responseFile, { ready: false, code: error.code || 'DESKTOP_START_FAILED', error: safeMessage(error) });
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  let controller, outputAvailable = true;
  const emit = value => { if (outputAvailable) process.stdout.write(JSON.stringify(value) + '\n'); };
  const nativeRequests = new Map();
  const launch = (action, target, details = {}) => new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const timer = setTimeout(() => { nativeRequests.delete(id); reject(fault('DESKTOP_NATIVE_DISPATCH', 'Native application dispatch did not respond.')); }, 5000);
    nativeRequests.set(id, value => { clearTimeout(timer); value.ok ? resolve() : reject(fault('DESKTOP_NATIVE_DISPATCH', 'Native application dispatch failed.')); });
    emit({ type: 'launch', id, action, target, ...details });
  });
  process.stdout.on('error', () => { outputAvailable = false; if (controller) controller.requestShutdown().catch(() => {}); else process.stdin.destroy(); });
  try {
    if (Number(process.versions.node.split('.')[0]) < 24) throw fault('DESKTOP_NODE_VERSION', 'VibeDays requires its bundled Node 24+ runtime.');
    // Both direct App opening and CLI handoff arrive here. Reject a stale Mac
    // owner before reading requests/configuration or starting any service work.
    await assertNativeDesktopBundle({ scriptsRoot: path.resolve(import.meta.dirname, '..') });
    const args = process.argv.slice(2);
    if (args.length && (args.length !== 2 || args[0] !== '--request' || !path.isAbsolute(args[1]))) throw fault('DESKTOP_REQUEST_INVALID', 'Expected --request <absolute JSON path>.');
    // A native restart preserves the selected source, but reloads current
    // settings and scope without replaying a consumed action or receipt.
    let restartBrowserPending = process.env.VIBEDAYS_DESKTOP_RESTART === '1';
    const request = restartBrowserPending
      ? { ...(process.env.VIBEDAYS_DESKTOP_SOURCE ? { sourceId: process.env.VIBEDAYS_DESKTOP_SOURCE } : {}), openBrowser: true }
      : args.length ? await readJson(args[1]) : {};
    const nativeLaunch = process.env.VIBEDAYS_DESKTOP_UI === 'windows-tray' ? {
      browser: async (url, config) => {
        if (restartBrowserPending) {
          restartBrowserPending = false;
          return launch('browser', url, { browser: 'system' });
        }
        const selected = await resolveBrowserLaunch(url, config);
        return launch('browser', url, { browser: selected.browser, ...(selected.browser !== 'system' ? { executable: selected.command } : {}) });
      },
      editor: async config => launch('editor', (await (await import('./configuration.mjs')).exportConfiguration(config)).file),
      nativeReply: value => { const reply = nativeRequests.get(value.id); nativeRequests.delete(value.id); reply?.(value); },
    } : {};
    controller = await runDesktopController({ request, emit, input: process.stdin, ...nativeLaunch });
    await controller.closed;
    if (outputAvailable) await new Promise(resolve => process.stdout.write('', resolve));
    process.exit(0);
  } catch (error) { emit({ type: 'status', state: 'error', code: error.code || 'DESKTOP_FAILED', message: error.code === 'DESKTOP_NATIVE_BUILD_REQUIRED' ? error.message : 'Invoke the VibeDays skill for help.' }); emit({ type: 'exit', code: 1 }); process.exitCode = 1; }
}
