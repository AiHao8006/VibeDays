import { findCodexExecutable, prepareCodexHome } from '../processing/backends/codex-cli/runtime.mjs';
export { findCodexExecutable, prepareCodexHome } from '../processing/backends/codex-cli/runtime.mjs';
import { hash, inside, assertProjectPath, readJson, atomicJson } from '../shared/local-files.mjs';
export { hash, inside, assertProjectPath, readJson, atomicJson } from '../shared/local-files.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { acquireRuntimeLease, runtimeLeaseHeld } from './runtime-lease.mjs';

import { scriptsRoot, workspaceRoot } from '../shared/paths.mjs';
import { resolveInstallationDataRoot } from '../shared/installation-data.mjs';
export { scriptsRoot, workspaceRoot } from '../shared/paths.mjs';
export const APPLICATION_VERSION = 'vibedays-records-publication-v2';
export const validSourceId = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,79}$/.test(value);
export function normalizeSourcePath(value, platform = process.platform) {
  if (typeof value !== 'string') return '';
  const normalized = value.replace(/^\\\\\?\\/, '').replaceAll('\\', '/').replace(/\/+$/, '');
  return platform === 'win32' || /^[a-z]:\//i.test(normalized) || normalized.startsWith('//') ? normalized.toLowerCase() : normalized;
}

export function localDate(now = new Date(), timezone = 'Asia/Shanghai') {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}
export const DAY_BOUNDARY_VERSION = 'asia-shanghai-0400-v1';
export function dayBoundaryHour(config = {}) {
  const hour = config.dayBoundaryHour ?? 4;
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new Error("Invalid diary day boundary hour.");
  return hour;
}
/** A diary date names the local interval [D 04:00, D+1 04:00). */
export function diaryDate(now = new Date(), timezone = 'Asia/Shanghai', boundaryHour = 4) {
  if (!Number.isFinite(now.getTime())) throw new Error("Invalid diary timestamp.");
  const date = localDate(now, timezone);
  const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', hourCycle: 'h23' }).format(now));
  if (hour >= boundaryHour) return date;
  return new Date(Date.parse(date + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
}
export function dayBoundaryMetadata(config = {}) {
  const hour = dayBoundaryHour(config);
  return { day_boundary_hour: hour, day_boundary_version: hour === 4 && (config.timezone || 'Asia/Shanghai') === 'Asia/Shanghai' ? DAY_BOUNDARY_VERSION : `local-${String(hour).padStart(2, '0')}00-v1` };
}
import { modelSettings, modelExecution } from '../processing/config.mjs';
export { modelSettings, modelExecution } from '../processing/config.mjs';
/** Serialize every local configuration writer, including initialization. */
export async function acquireConfigurationLock(config = { workspaceRoot, scriptsRoot }) {
  const file = assertProjectPath(config, path.join(config.localRoot || path.join(config.scriptsRoot || scriptsRoot, '.local'), 'configuration.lock'));
  for (const target of [file, file + '.recovery']) {
    let current = path.resolve(config.workspaceRoot);
    for (const part of ['', ...path.relative(current, target).split(path.sep).filter(Boolean)]) {
      if (part) current = path.join(current, part);
      const info = await fs.lstat(current).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
      if (info?.isSymbolicLink()) throw Object.assign(new Error("Local configuration writes cannot pass through symbolic links."), { code: 'SOURCE_SYMLINK' });
      if (!info) break;
    }
  }
  return acquireLock(config, file, { kind: 'configuration' });
}

export async function loadConfig({ sourceId = null, viewer = false, readOnly = false, port = null, roots = null } = {}) {
  // Inspection must not initialize a source or create runtime/data directories.
  viewer = Boolean(viewer || readOnly);
  const configScriptsRoot = path.resolve(roots?.scriptsRoot || scriptsRoot);
  const configWorkspaceRoot = path.resolve(roots?.workspaceRoot || path.dirname(configScriptsRoot));
  if (!inside(configWorkspaceRoot, configScriptsRoot) || configWorkspaceRoot === configScriptsRoot) throw new Error("The scripts directory must be inside the selected diary workspace.");
  const localRoot = path.join(configScriptsRoot, '.local');
  // Resolve before even a runtime/identity mkdir: an old missing checkout is
  // a recovery condition, never permission to start a new empty diary.
  const installation = await resolveInstallationDataRoot({ scriptsRoot: configScriptsRoot, workspaceRoot: configWorkspaceRoot }, { allowMissing: true });
  let configFile = path.join(localRoot, 'config.json');
  let local = await readJson(configFile);
  if (!local && sourceId) {
    if (!validSourceId(sourceId)) throw new Error("Invalid source ID.");
    configFile = path.join(localRoot, 'profiles', sourceId + '.json');
    local = await readJson(configFile);
    if (!local || local.sourceId !== sourceId) throw new Error("This source is not initialized. Run init-source first.");
  }
  if (!local) {
    if (!viewer) throw Object.assign(new Error('Configure the installation with setup and an explicit record --kind, or use collector configure for upload-only operation.'), { code: 'SOURCE_NOT_CONFIGURED' });
    local = { sourceId: 'viewer', sourceKind: 'viewer', dataDirectory: installation.dataDirectory };
  }
  if (sourceId && sourceId !== local.sourceId) {
    if (!validSourceId(sourceId)) throw new Error("Invalid source ID.");
    configFile = path.join(localRoot, 'profiles', sourceId + '.json');
    local = await readJson(configFile);
    if (!local || local.sourceId !== sourceId) throw new Error("This source is not initialized. Run init-source first.");
  }
  if (!validSourceId(local.sourceId)) throw new Error("Invalid local source ID.");
  if ((local.dataDirectory ?? 'AIdiaryData') !== installation.dataDirectory) throw Object.assign(new Error('The installation data-directory binding changed; retry without changing its existing checkout.'), { code: 'DATA_ROOT_BINDING_CONFLICT' });
  if (!viewer && !local.writerId) {
    const lock = await acquireConfigurationLock({ workspaceRoot: configWorkspaceRoot, scriptsRoot: configScriptsRoot, localRoot });
    try {
      const saved = await readJson(configFile);
      if (saved && saved.sourceId !== local.sourceId) throw new Error("The local source configuration changed. Retry the original operation.");
      if (saved && (saved.dataDirectory ?? 'AIdiaryData') !== installation.dataDirectory) throw Object.assign(new Error('The installation data-directory binding changed.'), { code: 'DATA_ROOT_BINDING_CONFLICT' });
      local = saved || local;
      if (!local.writerId) {
        local = { ...local, writerId: crypto.randomUUID(), sourceKind: local.sourceKind || 'codex', sourceLabel: local.sourceLabel || 'Local Codex' };
        await atomicJson(configFile, local);
      }
    } finally { await lock.release(); }
  }
  if (local.runtimeProfile && local.runtimeProfile !== local.sourceId) throw new Error("Invalid source runtime directory configuration.");
  if (local.runtimeMode && !['root', 'profile'].includes(local.runtimeMode)) throw new Error("Invalid source runtime mode configuration.");
  const runtimeRoot = local.runtimeMode === 'root' ? localRoot : local.runtimeProfile || configFile !== path.join(localRoot, 'config.json') ? path.join(localRoot, 'profiles', local.sourceId) : localRoot;
  if (!readOnly) await fs.mkdir(runtimeRoot, { recursive: true });
  const originalHome = path.join(process.env.USERPROFILE || os.homedir(), '.codex');
  const { resolveDesktopSettings } = await import('../app/desktop-settings.mjs');
  const desktop = await resolveDesktopSettings(local, { workspaceRoot: configWorkspaceRoot, scriptsRoot: configScriptsRoot, runtimeRoot, dataRoot: installation.dataRoot, sourceId: local.sourceId });
  // A user-editable desktop file is authoritative. Clearing it never restores
  // an implicit model; the readiness flag guards model entry points separately.
  const selectedLocal = desktop.exists || !desktop.valid ? { ...local, processing: desktop.settings.processing, processingBackend: undefined, model: undefined, reasoning: undefined } : { ...local, ...(desktop.settings.processing ? { processing: desktop.settings.processing } : {}) };
  const { getAgent } = await import('./extensions.mjs');
  const adapter = await getAgent({ ...local, agentModulesRoot: roots?.agentModulesRoot });
  const selected = modelSettings({ ...selectedLocal, sourceKind: local.sourceKind || 'codex' });
  const collectorFields = await adapter.configFields?.(local, { viewer, userHome: process.env.USERPROFILE || os.homedir(), appData: process.env.APPDATA, originalHome }) || {};
  const config = {
    workspaceRoot: configWorkspaceRoot, scriptsRoot: configScriptsRoot, runtimeRoot,
    dataRoot: installation.dataRoot, dataDirectory: installation.dataDirectory,
    codexHome: viewer || selected.provider !== 'codex' ? null : local.codexHome || originalHome,
    isolatedCodexHome: path.join(runtimeRoot, 'codex-home'),
    codexExe: viewer || selected.provider !== 'codex' ? null : local.codexExe || process.env.AIDIARY_CODEX_EXE || await findCodexExecutable(originalHome),
    sourceId: local.sourceId, storageVersion: local.storageVersion, timezone: 'Asia/Shanghai', dayBoundaryHour: 4, host: '127.0.0.1',
    sourceKind: local.sourceKind || adapter.id, sourceLabel: local.sourceLabel || adapter.defaultLabel || adapter.id, writerId: local.writerId,
    incrementalCollector: Boolean(adapter.incrementalCollector), agentModulesRoot: roots?.agentModulesRoot,
    viewer: Boolean(viewer), port: port ?? local.port ?? adapter.defaultPort ?? 4318, maxPromptBytes: 131072,
    dataRemote: local.dataRemote || null, syncIntervalMs: local.syncIntervalMs ?? 300000, uiLanguage: local.uiLanguage ?? 'auto',
    projectLinks: local.projectLinks || {}, configFile, localRoot,
    processing: desktop.settings.processing, desktopSettings: desktop.settings, desktopProcessing: desktop.desktopProcessing, historyScope: local.historyScope || null,
    diaryId: local.diaryId || null, recordAdapter: local.recordAdapter || null,
    ...selected, processingBackend: selectedLocal.processingBackend || null,
    ...collectorFields,
    // Bind effective private source paths/options without exposing profile contents.
    profileFingerprint: hash({ local, desktop_settings: desktop.settings, desktop_settings_valid: desktop.valid, api_destination: desktop.apiEndpointFingerprint }),
    ...(desktop.apiCredentialRevision ? { openaiApiCredentialRevision: desktop.apiCredentialRevision } : {}),
    grokBackend: desktop.settings.processing ? desktop.settings.processing.backend === 'xai-api' ? 'api' : 'external' : local.grokBackend || 'external',
    grokExternalResultsDir: local.grokExternalResultsDir || local.grokExternalRoot || path.join(runtimeRoot, desktop.settings.processing?.backend === 'agent-session' ? 'agent-session' : 'grok-external'),
    xaiApiKeyFile: local.xaiApiKeyFile || path.join(runtimeRoot, 'xai-key.txt'),
  };
  if (!['external', 'api'].includes(config.grokBackend)) throw Object.assign(new Error("Invalid Grok backend configuration."), { code: 'GROK_BACKEND_INVALID', category: 'configuration' });
  for (const key of ['dataRoot', 'runtimeRoot', 'isolatedCodexHome', 'grokExternalResultsDir', 'xaiApiKeyFile']) assertProjectPath(config, config[key]);
  if (!readOnly) await fs.mkdir(config.dataRoot, { recursive: true });
  const { readPreferences, readSourcePreferences } = await import('./preferences.mjs');
  const preferences = { ...await readSourcePreferences(config, local), ...await readPreferences(config) };
  Object.assign(config, preferences, { port: port ?? preferences.port });
  return config;
}

export function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return null;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'ESRCH' ? false : null; }
}
export async function acquireLock(config, file, extra = {}) {
  assertProjectPath(config, file);
  return acquireRuntimeLease(config, file, extra);
}
export async function lockIsActive(config, file, owner) {
  assertProjectPath(config, file);
  if (!owner) return false;
  return owner.lockBackend === 'sqlite-v1' ? runtimeLeaseHeld(file) : processAlive(owner.pid) !== false;
}
