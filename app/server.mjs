import http from 'node:http';
import { readScriptVersionStatus } from '../core/script-version.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { openConfiguredBrowser as browser } from './browser.mjs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { acquireLock, assertProjectPath, atomicJson, readJson, hash, APPLICATION_VERSION, modelSettings } from '../core/common.mjs';
import { readTimeline, readProjectHistory, readTimelineDay, readTimelineDays } from '../core/timeline.mjs';
import { readBubbleEdit, saveBubbleEdit } from '../core/bubble-edits.mjs';
import { readManualRecords, saveManualRecord } from '../core/manual-records.mjs';
import { undoUserAction } from '../core/user-undo.mjs';
import { readProjectColors, readProjectColorsDocument, saveProjectColors } from '../core/project-colors.mjs';
import { readProjectIcons, readProjectIconsDocument, saveProjectIcons } from '../core/project-icons.mjs';
import { readProjectAppearance, saveProjectAppearance } from '../core/project-appearance.mjs';
import { readPreferences } from '../core/preferences.mjs';
import { getAgent, getFeatures, extensionSettings } from './modules.mjs';
import { isFeatureEnabled, notifySynchronization } from '../core/extensions.mjs';
import { createActionDiagnostics } from '../core/action-diagnostics.mjs';
import { localViewConfig, serviceLockFile } from './service-mode.mjs';
import { createFrontendActions } from './frontend-actions.mjs';
import { syncPublished } from './published-sync.mjs';
import { desktopSyncPolicy, modelActionBlock, automaticModelActionBlock } from './sync-policy.mjs';
import { createBackgroundRefresh, createBackgroundCollector } from './background-refresh.mjs';
import { createWorkControl } from './work-control.mjs';
import { isRecordsLayout } from '../core/data-layout.mjs';
import { cancellationError, throwIfCancelled, withCancellation, runWithCancellation } from '../core/cancellation.mjs';
import { discoverVisualSchemes, readVisualSchemeAsset, VISUAL_SCHEME_DIRECTORY, visualSchemeAssets } from '../shared/visual-schemes.mjs';
import { canEditVisualScheme, readVisualSchemes, saveVisualScheme } from './visual-schemes.mjs';
import { saveInterfaceLanguage } from './interface-language.mjs';

const resources = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/favicon-light.svg', ['../desktop/assets/tray-light.svg', 'image/svg+xml']],
  ['/favicon-dark.svg', ['../desktop/assets/tray-dark.svg', 'image/svg+xml']],
  ['/favicon.js', ['favicon.js', 'text/javascript; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/runtime.js', ['runtime.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/loading.js', ['loading.js', 'text/javascript; charset=utf-8']],
  ['/assets/loading-r08.svg', ['assets/loading-r08.svg', 'image/svg+xml']],
  ['/assets/loading-r12.svg', ['assets/loading-r12.svg', 'image/svg+xml']],
  ['/timeline-model.js', ['timeline-model.js', 'text/javascript; charset=utf-8']],
  ['/timeline-store.js', ['timeline-store.js', 'text/javascript; charset=utf-8']],
  ['/timeline-pan.js', ['timeline-pan.js', 'text/javascript; charset=utf-8']],
  ['/scroll-activity.js', ['scroll-activity.js', 'text/javascript; charset=utf-8']],
  ['/frontend-action.js', ['frontend-action.js', 'text/javascript; charset=utf-8']],
  ['/bubble-actions.js', ['bubble-actions.js', 'text/javascript; charset=utf-8']],
  ['/diary-source-labels.js', ['diary-source-labels.js', 'text/javascript; charset=utf-8']],
  ['/project-picker.js', ['project-picker.js', 'text/javascript; charset=utf-8']],
  ['/edit-history.js', ['edit-history.js', 'text/javascript; charset=utf-8']],
  ['/project-colors.js', ['project-colors.js', 'text/javascript; charset=utf-8']],
  ['/project-colors.css', ['project-colors.css', 'text/css; charset=utf-8']],
  ['/i18n.js', ['../shared/i18n.js', 'text/javascript; charset=utf-8']],
  ['/shared/i18n.js', ['../shared/i18n.js', 'text/javascript; charset=utf-8']],
  ['/shared/project-color-model.js', ['../shared/project-color-model.js', 'text/javascript; charset=utf-8']],
  ['/shared/project-icon-model.js', ['../shared/project-icon-model.js', 'text/javascript; charset=utf-8']],
  ['/project-icon.js', ['project-icon.js', 'text/javascript; charset=utf-8']],
  ['/sidebar.js', ['sidebar.js', 'text/javascript; charset=utf-8']],
  ['/shared/projects.js', ['../shared/projects.js', 'text/javascript; charset=utf-8']],
  ['/shared/diary-items.js', ['../shared/diary-items.js', 'text/javascript; charset=utf-8']],
  ['/extensions.js', ['extensions.js', 'text/javascript; charset=utf-8']],
  ['/visual-schemes.js', ['visual-schemes.js', 'text/javascript; charset=utf-8']],
  ['/visual-schemes.css', ['visual-schemes.css', 'text/css; charset=utf-8']],
]);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function requestBrowser(url, config, requested) {
  if (!requested) return {};
  try { await browser(url, config); return { browser_requested: true, browser_error: null }; }
  catch (error) { return { browser_requested: false, browser_error: error.message }; }
}

function samePath(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  return process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);
}

async function probe(config, port, instanceId) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(900), redirect: 'error' });
    if (!response.ok) return null;
    const health = await response.json();
    if (health.application !== 'aidiary' || !samePath(health.dataRoot, config.dataRoot)) return null;
    if (health.sourceId !== config.sourceId) {
      if (isRecordsLayout(config) && !config.viewer && !config.demoMode && !health.viewOnly && !health.localOnly && (!instanceId || health.instanceId === instanceId)) throw Object.assign(new Error('Another profile already owns this installation. Restart through the Agent to change its integration processor.'), { code: 'SERVICE_RESTART_REQUIRED' });
      return null;
    }
    if (health.applicationVersion !== APPLICATION_VERSION) return null;
    if (Boolean(health.viewOnly) !== Boolean(config.viewer)) return null;
    if (Boolean(health.localOnly) !== Boolean(config.localOnly)) return null;
    if ((health.mode === 'demo') !== Boolean(config.demoMode) || config.demoMode && health.dataset_id !== config.demoDatasetId) return null;
    if (instanceId && health.instanceId !== instanceId) return null;
    if (config.serviceScope && health.startupScope !== config.serviceScope) throw Object.assign(new Error('SERVICE_RESTART_REQUIRED: Verify the existing service identity and idle state before restarting for the inspected startup scope.'), { code: 'SERVICE_RESTART_REQUIRED' });
    return health;
  } catch (error) { if (error.code === 'SERVICE_RESTART_REQUIRED') throw error; return null; }
}

function commonHeaders(response) {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
  response.setHeader('Cache-Control', 'no-store');
}

function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

async function requestJson(request, limit = 256 * 1024) {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers['content-type'] || '')) throw Object.assign(new Error('JSON required'), { code: 'INVALID_CONTENT_TYPE' });
  if (Number(request.headers['content-length'] || 0) > limit) throw Object.assign(new Error('Body too large'), { code: 'BODY_TOO_LARGE' });
  const chunks = []; let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > limit) throw Object.assign(new Error('Body too large'), { code: 'BODY_TOO_LARGE' });
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('Invalid JSON'), { code: 'INVALID_JSON' }); }
}

async function reuse(config, health, port, { openBrowser }) {
  const url = `http://127.0.0.1:${port}`;
  return { server: null, url, reused: true, instanceId: health.instanceId, close: async () => {}, ...await requestBrowser(url, config, openBrowser) };
}

export async function startServer(config, { openBrowser = true, update = true, updateOnStart = update, api = null, sync = null, collector = null, recordsSettings = null, demoSessions = null, refreshClock, collectorClock } = {}) {
  if (Boolean(config.demoMode) !== Boolean(demoSessions)) throw new Error('Demo services require isolated sessions.');
  if (config.localOnly) config = localViewConfig(config);
  if (config.host && config.host !== '127.0.0.1') throw new Error('The diary service can listen only on 127.0.0.1.');
  if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535) throw new Error('The diary port is invalid.');
  assertProjectPath(config, config.runtimeRoot);
  await fs.mkdir(config.runtimeRoot, { recursive: true });
  const lockFile = serviceLockFile(config);
  const known = await readJson(lockFile).catch(() => null);
  const existing = await probe(config, known?.port || config.port, known?.instanceId);
  if (existing) return reuse(config, existing, known?.port || config.port, { openBrowser, update: updateOnStart });

  let lock;
  try { lock = await acquireLock(config, lockFile, { kind: 'server', port: config.port, dataRoot: config.dataRoot, sourceId: config.sourceId }); }
  catch (error) {
    if (error.code !== 'LOCKED') throw error;
    for (let attempt = 0; attempt < 24; attempt++) {
      await pause(100);
      const owner = await readJson(lockFile).catch(() => null);
      const health = await probe(config, owner?.port || config.port, owner?.instanceId);
      if (health) return reuse(config, health, owner?.port || config.port, { openBrowser, update: updateOnStart });
    }
    throw new Error('The diary service is already starting or running. No additional writer process was started.');
  }

  let server;
  let actualPort = config.port;
  let closed = false;
  let services;
  let syncTimer;
  let refreshSchedule;
  let collectorSchedule, uploadStatus = null;
  let syncTask = null;
  let publishedSync = null;
  const cancellation = new AbortController();
  const workControl = createWorkControl(cancellation.signal);
  config = withCancellation(config, cancellation.signal);
  let draining = false, activeWrites = 0, shutdownPromise = null, closePromise = null;
  const backgroundTasks = new Set();
  const runOwnedAction = async (action, { endpointIds = null, historyChoice = null, pullOnly = false, maintenanceOptions = {}, featureChoices = null } = {}) => {
    if (draining || closed) throw Object.assign(new Error('The tray is shutting down.'), { code: 'SERVICE_SHUTTING_DOWN' });
    if (workPaused()) throw Object.assign(new Error('Resume background work from the tray first.'), { code: 'SERVICE_PAUSED' });
    if (config.collectorOnly && action !== 'upload') throw Object.assign(new Error('This installation only uploads records.'), { code: 'INTEGRATION_NOT_CONFIGURED' });
    const settings = recordsSettings || await (await import('./records-settings.mjs')).readRecordsSettings(config);
    if (endpointIds && (!Array.isArray(endpointIds) || !endpointIds.length || endpointIds.some(id => !settings.endpoints.some(row => row.endpoint_id === id)))) throw Object.assign(new Error('The endpoint is not owned by this installation.'), { code: 'RECORDS_ENDPOINT_INVALID' });
    if (historyChoice != null && (action !== 'upload' || !['7d', '30d', 'all'].includes(historyChoice) || !Array.isArray(endpointIds) || endpointIds.length !== 1)) throw Object.assign(new Error('History import requires one endpoint and a submitted range.'), { code: 'RECORDS_HISTORY_INVALID' });
    const workSignal = workControl.signal;
    const active = { ...config, ...(endpointIds ? { records: { ...settings, endpoints: settings.endpoints.filter(row => endpointIds.includes(row.endpoint_id)) } } : {}) };
    const task = runWithCancellation(workSignal, async () => {
      if (action === 'upload') return (collector || (await import('../core/records/collector.mjs')).collectorOnce)(active, { signal: workSignal, ...(historyChoice ? { historyChoice } : {}) });
      if (action === 'refresh') {
        const blocked = modelActionBlock(config);
        if (blocked) throw Object.assign(new Error('Configure the central processor first.'), { code: blocked.error || 'PROCESSING_CONFIGURATION_REQUIRED' });
        await services.runRefresh(active); return services.getStatus(active);
      }
      if (action === 'sync') return syncPublished(active, { pullOnly }, { sync: sync || services.runSync || (await import('../core/sync.mjs')).runSync });
      if (action === 'message-counts') return (await import('../core/user-count-backfill.mjs')).updateUserMessageCounts(active, maintenanceOptions);
      if (action === 'revise-briefs') return (await import('../core/brief-revision.mjs')).reviseBriefs(active, maintenanceOptions);
      if (action === 'feature-setup') return (await import('./onboarding-features.mjs')).configureOptionalFeatures(active, featureChoices);
      throw Object.assign(new Error('Unknown tray work action.'), { code: 'DESKTOP_ACTION_INVALID' });
    });
    backgroundTasks.add(task);
    try { return await task; } finally { backgroundTasks.delete(task); }
  };
  const shutdownState = () => ({ state: closed ? 'stopped' : draining ? 'draining' : workControl.snapshot().paused ? 'paused' : 'running', active_writes: activeWrites, background_tasks: backgroundTasks.size, published_sync: Boolean(syncTask) });
  const workPaused = () => workControl.snapshot().paused;
  const setPaused = value => {
    const state = workControl.setPaused(value);
    refreshSchedule?.setPaused(value);
    collectorSchedule?.setPaused(value);
    return { ...state, shutdown: shutdownState() };
  };
  const frontendActions = createFrontendActions();
  const close = () => {
    if (closePromise) return closePromise;
    draining = true;
    closePromise = (async () => {
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
      clearInterval(syncTimer);
      refreshSchedule?.stop();
      collectorSchedule?.stop();
      workControl.stop();
      if (server?.listening) await new Promise(resolve => { server.close(resolve); server.closeIdleConnections?.(); });
      try { await demoSessions?.close(); }
      finally { await lock.release(); closed = true; }
    })();
    return closePromise;
  };
  const requestShutdown = () => {
    if (shutdownPromise) return shutdownPromise;
    draining = true;
    clearInterval(syncTimer);
    refreshSchedule?.stop();
    collectorSchedule?.stop();
    cancellation.abort(cancellationError());
    shutdownPromise = (async () => {
      const deadline = Date.now() + 1400;
      while (!closed && Date.now() < deadline) {
        if (activeWrites) { await pause(25); continue; }
        const pending = [syncTask, refreshSchedule?.wait(), collectorSchedule?.wait(), ...backgroundTasks];
        if (services?.waitForAction) pending.push(services.waitForAction(config));
        if (services?.waitForUpdate) pending.push(services.waitForUpdate(config));
        let timeout;
        try { await Promise.race([Promise.allSettled(pending.filter(Boolean)), new Promise(resolve => { timeout = setTimeout(resolve, Math.max(0, deadline - Date.now())); })]); }
        finally { clearTimeout(timeout); }
        if (!activeWrites && !syncTask && !backgroundTasks.size) break;
      }
      server?.closeAllConnections?.();
      await close();
      return shutdownState();
    })().catch(error => { shutdownPromise = null; throw error; });
    return shutdownPromise;
  };
  const runBackgroundSync = (runSync, options) => {
    if (draining || closed || workPaused() || syncTask || backgroundTasks.size) return;
    const task = Promise.resolve().then(() => runWithCancellation(workControl.signal, async () => {
      const status = await services.getStatus?.(config);
      if (draining || closed || workPaused() || syncTask || ['running', 'scanning'].includes(status?.state) || status?.data_action?.state === 'running') return;
      throwIfCancelled(config);
      const result = await runSync(config, options);
      if (!options?.pullOnly && result?.state === 'synced' && result.pending === false && !result.busy && !result.code) {
        await notifySynchronization(config, { id: result.sync_id || randomUUID(), kind: 'sync', origin: 'background', completedAt: result.completed_at || new Date().toISOString() });
      }
      return result;
    })).catch(() => {}).finally(() => backgroundTasks.delete(task));
    backgroundTasks.add(task);
  };
  const onSignal = () => { requestShutdown().catch(() => {}); };
  try {
    services = api || await import('../core/workflow.mjs');
    await demoSessions?.start();
    const adapter = await getAgent(config), features = getFeatures(config);
    const schemes = await discoverVisualSchemes(config.scriptsRoot);
    const schemeAssets = visualSchemeAssets(config.scriptsRoot, schemes);
    extensionSettings(config);
    const routes = new Map(), assets = new Map();
    const reserved = new Set(['/api/health', '/api/status', '/api/preferences', '/api/extensions', '/api/diagnostics', '/api/push', '/api/refresh', '/api/update', '/api/sync', '/api/frontend-actions', '/api/frontend-actions/consume', '/api/timeline', '/api/days', '/api/bubble-edit', '/api/manual-records', '/api/undo', '/api/project-colors', '/api/project-icons', '/api/project-appearance', '/api/visual-schemes', '/api/interface-language', '/api/demo/session', '/api/demo/session/close']);
    for (const feature of features) {
      for (const route of feature.http || []) {
        const key = `${route.method} ${route.path}`;
        if (reserved.has(route.path) || routes.has(key)) throw Object.assign(new Error('Conflicting extension route.'), { code: 'MODULE_ROUTE_CONFLICT' });
        routes.set(key, { ...route, feature });
      }
      const featureAssets = typeof feature.assets === 'function' ? await feature.assets(config) : feature.assets || [];
      for (const asset of featureAssets) {
        if (resources.has(asset.path) || assets.has(asset.path) || asset.path.startsWith(`/${VISUAL_SCHEME_DIRECTORY}/`)) throw Object.assign(new Error('Conflicting extension asset.'), { code: 'MODULE_ASSET_CONFLICT' });
        assertProjectPath(config, fileURLToPath(asset.file));
        assets.set(asset.path, asset);
      }
    }
    const serviceConfig = config;
    server = http.createServer((request, response) => runWithCancellation(cancellation.signal, async () => {
      let config = serviceConfig;
      let releaseDemoSession;
      const writes = !['GET', 'HEAD'].includes(request.method);
      let admittedWrite = false;
      let pathname, url, extensionRoute;
      try {
      commonHeaders(response);
      const allowedHosts = new Set([`127.0.0.1:${actualPort}`, `localhost:${actualPort}`]);
      if (!allowedHosts.has(request.headers.host?.toLowerCase())) return json(response, 403, { error: 'INVALID_HOST' });
      if (writes && draining) return json(response, 503, { error: 'SERVICE_SHUTTING_DOWN', accepted: false, reason: 'shutting_down' });
      if (writes && config.setupRequired) return json(response, 409, { error: 'AGENT_SETUP_REQUIRED', accepted: false, agent_required: true });
      if (writes) { activeWrites++; admittedWrite = true; }
      try { url = new URL(request.url, `http://127.0.0.1:${actualPort}`); pathname = url.pathname; }
      catch { return json(response, 400, { error: 'INVALID_URL' }); }
      if (demoSessions && pathname === '/api/demo/session' && request.method === 'POST') {
        const origins = new Set([...allowedHosts].map(host => `http://${host}`));
        if (!origins.has(request.headers.origin) || request.headers['sec-fetch-site'] === 'cross-site') return json(response, 403, { error: 'INVALID_ORIGIN' });
        if (Number(request.headers['content-length'] || 0) > 1024) return json(response, 413, { error: 'BODY_TOO_LARGE' });
        try {
          const fields = await requestJson(request, 1024);
          if (!fields || typeof fields !== 'object' || Array.isArray(fields) || Object.keys(fields).join(',') !== 'locale' || !['en', 'zh'].includes(fields.locale)) return json(response, 400, { error: 'DEMO_LOCALE_INVALID' });
          return json(response, 201, await demoSessions.create(fields));
        }
        catch (error) { return json(response, error.code === 'DEMO_SESSION_LIMIT' ? 429 : error.code === 'BODY_TOO_LARGE' ? 413 : ['INVALID_JSON', 'INVALID_CONTENT_TYPE'].includes(error.code) ? 400 : 503, { error: error.code || 'DEMO_UNAVAILABLE' }); }
      }
      if (demoSessions && pathname === '/api/demo/session/close' && request.method === 'POST') {
        const origins = new Set([...allowedHosts].map(host => `http://${host}`));
        if (!origins.has(request.headers.origin) || request.headers['sec-fetch-site'] === 'cross-site') return json(response, 403, { error: 'INVALID_ORIGIN' });
        try {
          const fields = await requestJson(request, 1024);
          if (!fields || typeof fields !== 'object' || Array.isArray(fields) || Object.keys(fields).length) return json(response, 400, { error: 'DEMO_SESSION_CLOSE_INVALID' });
          const closed = await demoSessions.retire(request.headers['x-aidiary-demo-session']);
          return json(response, closed ? 200 : 410, closed ? { closed: true } : { error: 'DEMO_SESSION_EXPIRED' });
        }
        catch (error) { return json(response, error.code === 'BODY_TOO_LARGE' ? 413 : ['INVALID_JSON', 'INVALID_CONTENT_TYPE'].includes(error.code) ? 400 : 503, { error: error.code || 'DEMO_UNAVAILABLE' }); }
      }
      if (demoSessions && ['/api/update', '/api/push', '/api/refresh', '/api/sync', '/api/frontend-actions', '/api/frontend-actions/consume'].includes(pathname)) return json(response, 403, { error: 'DEMO_FROZEN', reason: 'demo_frozen', accepted: false });
      if (demoSessions && pathname.startsWith('/api/') && pathname !== '/api/health') {
        const session = demoSessions.acquire(request.headers['x-aidiary-demo-session']);
        if (!session) return json(response, 410, { error: 'DEMO_SESSION_EXPIRED' });
        config = session.config;
        releaseDemoSession = session.release;
      }
      const preferences = () => (services.readPreferences || readPreferences)(config);
      if (request.method === 'POST' && ['/api/undo', '/api/project-colors', '/api/project-icons', '/api/project-appearance', '/api/visual-schemes', '/api/interface-language'].includes(pathname)) {
        const origins = new Set([...allowedHosts].map(host => `http://${host}`));
        if (!origins.has(request.headers.origin) || request.headers['sec-fetch-site'] === 'cross-site') return json(response, 403, { error: 'INVALID_ORIGIN' });
        if (config.viewer || config.localOnly || config.readOnly) return json(response, 403, { error: 'VIEW_ONLY', reason: 'view_only' });
        try {
          if (pathname === '/api/interface-language') return json(response, 200, await saveInterfaceLanguage(config, await requestJson(request, 1024)));
          if (pathname === '/api/visual-schemes') return json(response, 200, await saveVisualScheme(config, schemes, await requestJson(request, 1024)));
          return json(response, 200, await ({ '/api/undo': undoUserAction, '/api/project-colors': saveProjectColors, '/api/project-icons': saveProjectIcons, '/api/project-appearance': saveProjectAppearance }[pathname])(config, await requestJson(request)));
        }
        catch (error) {
          const status = error.code === 'BODY_TOO_LARGE' ? 413 : ['INVALID_JSON', 'INVALID_CONTENT_TYPE', 'UNDO_INVALID', 'PROJECT_COLORS_INVALID', 'PROJECT_ICONS_INVALID', 'PROJECT_APPEARANCE_INVALID', 'VISUAL_SCHEME_INVALID', 'INTERFACE_LANGUAGE_INVALID'].includes(error.code) ? 400 : error.code === 'UNDO_EXPIRED' ? 410 : error.code === 'VIEW_ONLY' ? 403 : error.code === 'PROJECT_NOT_FOUND' ? 404 : ['UNDO_CONFLICT', 'PROJECT_COLORS_CONFLICT', 'PROJECT_ICONS_CONFLICT', 'PROJECT_APPEARANCE_CONFLICT', 'USER_DATA_BUSY'].includes(error.code) ? 409 : 500;
          return json(response, status, { error: error.code || 'USER_EDIT_UNAVAILABLE' });
        }
      }
      if (request.method === 'POST' && pathname === '/api/manual-records') {
        const origins = new Set([...allowedHosts].map(host => `http://${host}`));
        if (!origins.has(request.headers.origin) || request.headers['sec-fetch-site'] === 'cross-site') return json(response, 403, { error: 'INVALID_ORIGIN' });
        if (config.viewer || config.localOnly || config.readOnly) return json(response, 403, { error: 'VIEW_ONLY', reason: 'view_only' });
        try { return json(response, 200, await saveManualRecord(config, await requestJson(request))); }
        catch (error) {
          const status = error.code === 'BODY_TOO_LARGE' ? 413 : ['INVALID_JSON', 'INVALID_CONTENT_TYPE', 'MANUAL_RECORDS_INVALID', 'PROJECT_REQUIRES_DIARY'].includes(error.code) ? 400 : ['PROJECT_NOT_FOUND', 'DIARY_NOT_FOUND'].includes(error.code) ? 404 : ['MANUAL_RECORDS_CONFLICT', 'PROJECT_EXISTS', 'DIARY_EXISTS', 'USER_DATA_BUSY'].includes(error.code) ? 409 : 500;
          return json(response, status, { error: error.code || 'MANUAL_RECORDS_UNAVAILABLE' });
        }
      }
      if (request.method === 'POST' && pathname === '/api/bubble-edit') {
        const origins = new Set([...allowedHosts].map(host => `http://${host}`));
        if (!origins.has(request.headers.origin) || request.headers['sec-fetch-site'] === 'cross-site') return json(response, 403, { error: 'INVALID_ORIGIN' });
        if (config.viewer || config.localOnly || config.readOnly) return json(response, 403, { error: 'VIEW_ONLY', reason: 'view_only' });
        try { return json(response, 200, await saveBubbleEdit(config, await requestJson(request))); }
        catch (error) {
          const status = error.code === 'BODY_TOO_LARGE' ? 413 : ['INVALID_JSON', 'INVALID_CONTENT_TYPE', 'BUBBLE_EDIT_INVALID'].includes(error.code) ? 400 : error.code === 'BUBBLE_NOT_FOUND' ? 404 : ['BUBBLE_EDIT_CONFLICT', 'USER_DATA_BUSY'].includes(error.code) ? 409 : 500;
          return json(response, status, { error: error.code || 'BUBBLE_EDIT_UNAVAILABLE' });
        }
      }
      if (request.method === 'POST' && ['/api/frontend-actions', '/api/frontend-actions/consume'].includes(pathname)) {
        const origins = new Set([...allowedHosts].map(host => `http://${host}`));
        if (!origins.has(request.headers.origin) || request.headers['sec-fetch-site'] === 'cross-site') return json(response, 403, { error: 'INVALID_ORIGIN' });
        if (config.viewer || config.localOnly) return json(response, 403, { error: 'VIEW_ONLY', reason: 'view_only' });
        if (workPaused()) return json(response, 409, { error: 'SERVICE_PAUSED', accepted: false, reason: 'paused' });
        try {
          const fields = await requestJson(request, 1024);
          if (pathname === '/api/frontend-actions') {
            if (fields?.action === 'refresh') { const blocked = automaticModelActionBlock(config); if (blocked) return json(response, 409, blocked); }
            return json(response, 201, frontendActions.issue(fields?.action));
          }
          const intent = typeof fields?.token === 'string' && /^[0-9a-f]{64}$/.test(fields.token) ? frontendActions.consume(fields.token) : null;
          if (intent?.action === 'refresh') { const blocked = automaticModelActionBlock(config); if (blocked) return json(response, 409, blocked); }
          return intent ? json(response, 200, intent) : json(response, 410, { error: 'FRONTEND_INTENT_EXPIRED' });
        } catch (error) { return json(response, 400, { error: error.code || 'INVALID_FRONTEND_ACTION' }); }
      }
      if (request.method === 'POST' && pathname === '/api/diagnostics') {
        const origins = new Set([...allowedHosts].map(host => `http://${host}`));
        if (!origins.has(request.headers.origin) || request.headers['sec-fetch-site'] === 'cross-site') return json(response, 403, { error: 'INVALID_ORIGIN' });
        if (config.viewer) return json(response, 403, { accepted: false, reason: 'view_only' });
        try {
          const fields = await requestJson(request, 2048);
          if (!['refresh-request-failed', 'status-read-failed', 'view-read-failed', 'view-refresh-completed', 'extension-decoration-failed', 'extension-cleanup-failed', 'extension-lifecycle-failed'].includes(fields?.event)) return json(response, 400, { error: 'INVALID_DIAGNOSTIC_EVENT' });
          const actionId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(fields.action_id || '') ? fields.action_id : randomUUID();
          const diagnostics = createActionDiagnostics(config, { actionId, action: 'refresh' });
          await diagnostics.record('browser-' + fields.event, fields);
          return json(response, diagnostics.writeError ? 503 : 202, { accepted: !diagnostics.writeError, action_id: actionId, diagnostic_log: diagnostics.relativePath });
        } catch { return json(response, 400, { error: 'INVALID_DIAGNOSTIC' }); }
      }
      extensionRoute = routes.get(`${request.method === 'HEAD' ? 'GET' : request.method} ${pathname}`);
      if (extensionRoute) {
        const extensionWorkSignal = workControl.signal;
        if (extensionRoute.backgroundWork && workPaused()) return json(response, 409, { error: 'SERVICE_PAUSED', accepted: false, reason: 'paused' });
        if (extensionRoute.write) {
          const origins = new Set([...allowedHosts].map(host => `http://${host}`));
          if (!origins.has(request.headers.origin) || request.headers['sec-fetch-site'] === 'cross-site') return json(response, 403, { error: 'INVALID_ORIGIN' });
          if (config.viewer) return json(response, 403, { accepted: false, reason: 'view_only' });
        }
        try {
          if (!extensionRoute.allowWhenDisabled && !isFeatureEnabled(extensionRoute.feature, await preferences())) {
            if (extensionRoute.write) return json(response, 403, { error: extensionRoute.disabledError || 'EXTENSION_DISABLED' });
            return json(response, 200, extensionRoute.disabledResponse?.({ config, url }) || { enabled: false, viewOnly: Boolean(config.viewer) });
          }
          const body = extensionRoute.write ? await requestJson(request) : undefined;
          if (extensionRoute.backgroundWork && (workPaused() || extensionWorkSignal.aborted)) return json(response, 409, { error: 'SERVICE_PAUSED', accepted: false, reason: 'paused' });
          const requestCancellation = new AbortController();
          const abortRequest = () => { if (!response.writableEnded) requestCancellation.abort(); };
          request.once('aborted', abortRequest); response.once('close', abortRequest);
          try {
            const signal = AbortSignal.any([cancellation.signal, requestCancellation.signal, ...(extensionRoute.backgroundWork ? [extensionWorkSignal] : [])]);
            return json(response, 200, await runWithCancellation(signal, () => extensionRoute.handler({ config, url, body, signal })));
          } finally { request.removeListener('aborted', abortRequest); response.removeListener('close', abortRequest); }
        }
        catch (error) {
          if (error.code === 'INVALID_JSON' && extensionRoute.bodyError) error.code = extensionRoute.bodyError;
          if (error.code === 'INVALID_CONTENT_TYPE' && extensionRoute.bodyError) error.code = extensionRoute.bodyError + '_CONTENT_TYPE';
          return json(response, ['INVALID_JSON', 'INVALID_CONTENT_TYPE'].includes(error.code) ? 400 : extensionRoute.status?.(error) || 500, extensionRoute.errorBody?.(error) || { error: error.code || 'EXTENSION_UNAVAILABLE' });
        }
      }
      if (request.method === 'POST' && ['/api/update', '/api/push', '/api/refresh', '/api/sync'].includes(pathname)) {
        const origins = new Set([...allowedHosts].map(host => `http://${host}`));
        if (!origins.has(request.headers.origin) || request.headers['sec-fetch-site'] === 'cross-site') return json(response, 403, { error: 'INVALID_ORIGIN' });
        if (Number(request.headers['content-length'] || 0) > 1024) return json(response, 413, { error: 'BODY_TOO_LARGE' });
        if (config.viewer) return json(response, 403, { accepted: false, reason: 'view_only' });
        if (workPaused()) return json(response, 409, { error: 'SERVICE_PAUSED', accepted: false, reason: 'paused' });
        const action = pathname === '/api/sync' ? 'sync' : pathname === '/api/push' ? 'push' : 'refresh';
        if (action === 'refresh' || action === 'push' && !isRecordsLayout(config)) { const blocked = modelActionBlock(config); if (blocked) return json(response, 409, { accepted: false, ...blocked }); }
        const requestActionId = randomUUID();
        const requestWorkSignal = workControl.signal;
        const requestDiagnostics = createActionDiagnostics(config, { actionId: requestActionId, action });
        try {
          const current = await services.getStatus?.(config);
          if (draining || closed) return json(response, 503, { error: 'SERVICE_SHUTTING_DOWN', accepted: false, reason: 'shutting_down' });
          if (workPaused() || requestWorkSignal.aborted) return json(response, 409, { error: 'SERVICE_PAUSED', accepted: false, reason: 'paused' });
          throwIfCancelled(config);
          if (syncTask || ['running', 'scanning'].includes(current?.state) || current?.data_action?.state === 'running') {
            await requestDiagnostics.record('request-rejected', { code: 'DATA_ACTION_BUSY', phase: current?.data_action?.phase });
            return json(response, 409, { accepted: false, reason: 'running', action });
          }
          if (action === 'sync') {
            const runSync = sync || services.runSync || (!api ? (await import('../core/sync.mjs')).runSync : null);
            if (!runSync) return json(response, 503, { error: 'ACTION_UNAVAILABLE' });
            if (syncTask) return json(response, 409, { accepted: false, reason: 'running', action });
            const startedAt = new Date().toISOString();
            const operation = { action_id: requestActionId, action: 'sync', state: 'running', phase: 'starting', started_at: startedAt, updated_at: startedAt, diagnostic_log: requestDiagnostics.relativePath };
            publishedSync = operation;
            const progress = patch => Object.assign(operation, patch, { updated_at: new Date().toISOString() });
            // The service owns the transfer after this immediate HTTP acceptance.
            const workSignal = requestWorkSignal;
            syncTask = Promise.resolve().then(() => runWithCancellation(workSignal, () => syncPublished(config, { actionId: requestActionId }, { sync: async (activeConfig, options) => {
              const result = await runSync(activeConfig, { ...options, onProgress: fields => progress({ phase: fields.phase || 'sync-preparing' }) });
              if (result?.busy) progress({ phase: 'waiting_sync' });
              return result;
            } }))).then(async result => { progress({ state: 'completed', phase: 'done', finished_at: new Date().toISOString(), revision: result.revision }); await requestDiagnostics.record('action-completed', operation); }).catch(async error => { progress({ state: 'failed', phase: 'failed', error: error.code || 'SYNC_FAILED', finished_at: new Date().toISOString() }); await requestDiagnostics.record('request-failed', { error }); }).finally(() => { syncTask = null; });
            return json(response, 202, { accepted: true, action: 'sync', action_id: requestActionId, diagnostic_log: requestDiagnostics.relativePath });
          }
          const method = action === 'push' ? services.requestPush : services.requestRefresh || services.requestUpdate;
          if (!method) {
            await requestDiagnostics.record('request-failed', { code: 'ACTION_UNAVAILABLE' });
            return json(response, 503, { error: 'ACTION_UNAVAILABLE', diagnostic_log: requestDiagnostics.relativePath });
          }
          throwIfCancelled(config);
          const result = await runWithCancellation(requestWorkSignal, () => method(config));
          const diagnostics = result.action_id ? createActionDiagnostics(config, { actionId: result.action_id, action }) : requestDiagnostics;
          await diagnostics.record('http-request', { operation: action, status: result.accepted ? 'accepted' : 'rejected' });
          return json(response, result.accepted ? 202 : 409, result);
        }
        catch (error) {
          await requestDiagnostics.record('request-failed', { error });
          return json(response, 503, { error: 'UPDATE_UNAVAILABLE', diagnostic_log: requestDiagnostics.relativePath });
        }
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' });
      try {
        if (pathname === '/api/health') { const policy = desktopSyncPolicy(config), model = config.demoMode || policy && !policy.configured ? {} : modelSettings(config); return json(response, 200, { application: 'aidiary', applicationVersion: APPLICATION_VERSION, instanceId: lock.instanceId, dataRoot: config.dataRoot, sourceId: config.sourceId, sourceKind: config.sourceKind || adapter.id, model: policy && !policy.configured ? null : config.model || model.model || null, reasoningEffort: policy && !policy.configured ? null : config.reasoning || model.reasoning || null, ...adapter.health?.(config), autoUpdateOnOpen: false, viewOnly: Boolean(config.viewer), localOnly: Boolean(config.localOnly), actions: !draining && !workPaused() && !config.setupRequired && !config.viewer && !config.demoMode, frontendActions: !draining && !workPaused() && !config.setupRequired && !config.viewer && !config.localOnly && !config.demoMode, background_refresh: refreshSchedule?.snapshot(), background_upload: collectorSchedule?.snapshot(), upload: uploadStatus, paused: workPaused(), shutdown: shutdownState(), ...(policy ? { processing: policy } : {}), startupScope: config.serviceScope || null, ...(config.demoMode ? { mode: 'demo', dataset_id: config.demoDatasetId } : {}) }); }
        if (pathname === '/api/extensions') return json(response, 200, { extensions: features.filter(feature => feature.browser).map(feature => ({ ...feature.browser, ...(feature.enabledSetting ? { enabledSetting: feature.enabledSetting } : {}) })) });
        if (pathname === '/api/status') {
          if (config.collectorOnly) return json(response, 200, { state: 'idle', role: 'upload-only', script_version: await (services.readScriptVersionStatus || readScriptVersionStatus)(config), auto_refresh_on_open: false, background_upload: collectorSchedule?.snapshot(), upload: uploadStatus, paused: workPaused(), shutdown: shutdownState() });
          const [status, colorRevision, iconRevision] = await Promise.all([services.getStatus(config, { waitForPublication: Boolean(config.demoMode) }), readProjectColorsDocument(config).then(hash).catch(() => null), readProjectIconsDocument(config).then(hash).catch(() => null)]);
          const policy = desktopSyncPolicy(config);
          return json(response, 200, { ...status, project_colors_revision: colorRevision, project_icons_revision: iconRevision, auto_refresh_on_open: !draining && !workPaused() && !config.setupRequired && !config.viewer && !config.localOnly && !config.demoMode && (!policy || policy.auto_refresh), background_refresh: refreshSchedule?.snapshot(), background_upload: collectorSchedule?.snapshot(), upload: uploadStatus, paused: workPaused(), shutdown: shutdownState(), ...(policy ? { processing: policy } : {}), ...(publishedSync ? { published_sync: { ...publishedSync } } : {}) });
        }
        if (pathname === '/api/preferences') {
          return json(response, 200, await preferences());
        }
        if (pathname === '/api/visual-schemes') return json(response, 200, await readVisualSchemes(config, schemes, { preferences: services.readPreferences || readPreferences, writable: !draining && canEditVisualScheme(config) }));
        if (pathname === '/api/timeline') return json(response, 200, await (services.readTimeline || readTimeline)(config, { from: url.searchParams.get('from') ?? undefined, to: url.searchParams.get('to') ?? undefined }));
        if (pathname === '/api/bubble-edit') return json(response, 200, await readBubbleEdit(config, url.searchParams.get('project'), url.searchParams.get('date')));
        if (pathname === '/api/manual-records') return json(response, 200, await readManualRecords(config));
        if (pathname === '/api/project-colors') return json(response, 200, await readProjectColors(config));
        if (pathname === '/api/project-icons') return json(response, 200, await readProjectIcons(config));
        if (pathname === '/api/project-appearance') return json(response, 200, await readProjectAppearance(config));
        const projectHistory = /^\/api\/projects\/([^/]+)\/history$/.exec(pathname);
        if (projectHistory) {
          let id;
          try { id = decodeURIComponent(projectHistory[1]); }
          catch { return json(response, 400, { error: 'INVALID_PROJECT_ID' }); }
          const result = await (services.readProjectHistory || readProjectHistory)(config, id);
          return result ? json(response, 200, result) : json(response, 404, { error: 'PROJECT_NOT_FOUND' });
        }
        if (pathname === '/api/days') return json(response, 200, await (services.readTimelineDays || readTimelineDays)(config));
        const day = /^\/api\/days\/(\d{4}-\d{2}-\d{2})$/.exec(pathname);
        if (day) {
          const result = await readTimelineDay(config, day[1], services.readDay);
          return result ? json(response, 200, result) : json(response, 404, { error: 'DAY_NOT_FOUND' });
        }
        if (pathname === '/favicon.ico') { response.writeHead(204); return response.end(); }
        const schemeAsset = schemeAssets.get(pathname);
        if (schemeAsset) {
          const content = await readVisualSchemeAsset(schemeAsset);
          response.writeHead(200, { 'Content-Type': schemeAsset.type });
          return response.end(request.method === 'HEAD' ? undefined : content);
        }
        const extensionAsset = assets.get(pathname);
        if (extensionAsset) {
          const content = await fs.readFile(extensionAsset.file);
          response.writeHead(200, { 'Content-Type': extensionAsset.type || 'application/octet-stream' });
          return response.end(request.method === 'HEAD' ? undefined : content);
        }
        const resource = resources.get(pathname);
        if (!resource) return json(response, 404, { error: 'NOT_FOUND' });
        let content = await fs.readFile(path.join(config.scriptsRoot, 'web', resource[0]));
        if (config.demoMode && resource[0] === 'index.html') content = Buffer.from(content.toString('utf8').replace('<head>', '<head>\n<meta name="aidiary-mode" content="demo">'));
        response.writeHead(200, { 'Content-Type': resource[1] });
        response.end(request.method === 'HEAD' ? undefined : content);
      } catch (error) {
        if (error.code === 'BUBBLE_EDIT_INVALID') return json(response, 400, { error: error.code });
        if (error.code === 'BUBBLE_NOT_FOUND') return json(response, 404, { error: error.code });
        if (error.code === 'INVALID_TIMELINE_RANGE') return json(response, 400, { error: error.code });
        if (error.code === 'ENOENT') return json(response, 404, { error: 'NOT_FOUND' });
        return json(response, 500, { error: 'READ_UNAVAILABLE' });
      }
      } finally {
        releaseDemoSession?.();
        if (admittedWrite) {
          if (response.statusCode < 400 && pathname !== '/api/diagnostics' && extensionRoute?.invalidatesPublication !== false) {
            services.invalidatePublicationStatus?.(config);
          }
          activeWrites--;
        }
      }
    }));
    server.requestTimeout = 15_000;
    server.headersTimeout = 10_000;
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
    });
    actualPort = server.address().port;
    const saved = await readJson(lockFile);
    if (saved?.instanceId === lock.instanceId) await atomicJson(lockFile, { ...saved, port: actualPort });
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    const url = `http://127.0.0.1:${actualPort}`;
    refreshSchedule = createBackgroundRefresh(config, () => runWithCancellation(workControl.signal, async () => {
      if (draining || closed || workPaused() || syncTask || backgroundTasks.size) return { accepted: false, reason: 'running' };
      const status = await services.getStatus(config);
      if (draining || closed || workPaused() || syncTask || backgroundTasks.size || ['running', 'scanning'].includes(status?.state) || status?.data_action?.state === 'running') return { accepted: false, reason: 'running' };
      throwIfCancelled(config);
      // Remote records decide incremental work inside the ordinary workflow.
      // Local activity is neither required nor sufficient for cross-device updates.
      return services.requestRefresh(config);
    }), refreshClock);
    if (!config.viewer && !config.readOnly && !config.localOnly && !config.demoMode && (!config.setupRequired || config.collectorOnly) && (collector || !api)) {
      try {
        const settings = recordsSettings || await (await import('./records-settings.mjs')).readRecordsSettings(config);
        const collect = collector || (await import('../core/records/collector.mjs')).collectorOnce;
        collectorSchedule = createBackgroundCollector(config, settings, async () => {
          if (draining || closed || workPaused()) return { accepted: false, reason: 'paused' };
          const workSignal = workControl.signal;
          const task = runWithCancellation(workSignal, () => collect(config, { signal: workSignal }));
          backgroundTasks.add(task);
          try {
            const result = await task;
            uploadStatus = { state: result.state, pending: Boolean(result.pending), model_called: false, endpoint_count: result.endpoints?.length || 0, updated_at: new Date().toISOString() };
            return result.state === 'busy' ? { accepted: false, reason: 'running' } : { accepted: true };
          } catch (error) {
            uploadStatus = { state: workSignal.aborted ? 'pending' : 'failed', pending: true, model_called: false, code: /^[A-Z][A-Z0-9_]{0,79}$/.test(error?.code || '') ? error.code : 'BACKGROUND_UPLOAD_FAILED' };
            throw error;
          } finally { backgroundTasks.delete(task); }
        }, collectorClock);
      } catch (error) {
        // Invalid uploader configuration must not hide already-published diaries.
        uploadStatus = { state: 'failed', pending: true, model_called: false, code: /^[A-Z][A-Z0-9_]{0,79}$/.test(error?.code || '') ? error.code : 'RECORDS_SETTINGS_INVALID', agent_required: true };
      }
    }
    // A plain page opening reads the last complete diary. A one-use launch intent
    // can ask the frontend to use its explicit sync control after reading status.
    // A rejected startup destination stays rejected even if its saved URL remains present.
    if (!api && !config.setupRequired && !config.demoMode && !config.localOnly && config.syncIntervalMs !== 0 && config.desktopGitReady !== false && (!config.desktopProcessing || config.desktopGitReady === true || Boolean(config.dataRemote))) {
      const runSync = sync || (await import('../core/sync.mjs')).runSync;
      syncTimer = setInterval(() => runBackgroundSync(runSync, { pullOnly: Boolean(config.viewer) }), config.syncIntervalMs || 300000);
      syncTimer.unref();
      if (config.viewer) setImmediate(() => runBackgroundSync(runSync, { pullOnly: true }));
    }
    return { server, url, reused: false, instanceId: lock.instanceId, close, requestShutdown, shutdownState, setPaused, runOwnedAction, workState: workControl.snapshot, ...await requestBrowser(url, config, openBrowser) };
  } catch (error) {
    await close();
    if (error.code === 'EADDRINUSE') throw new Error(`Port ${config.port} is already in use by another program.`);
    throw error;
  }
}
