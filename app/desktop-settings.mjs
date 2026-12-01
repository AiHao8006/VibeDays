import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { acquireConfigurationLock, acquireLock, atomicJson, inside, readJson } from '../core/common.mjs';
import { modelExecution, modelSettings } from '../processing/config.mjs';
import { validateBrowser } from '../shared/browser-choice.js';
import { inspectApiCredentials, OPENAI_BACKEND } from '../processing/backends/openai-api/credentials.mjs';

const fail = (code, message = 'Desktop processing configuration is invalid. Invoke the VibeDays skill so an Agent can handle it.') => Object.assign(new Error(message), { code, category: 'configuration' });
const sourceId = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,79}$/.test(value);
const defaults = () => ({ schemaVersion: 1, processing: null, autoSyncOnOpen: true, browser: 'system' });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export const desktopSettingsFile = config => path.join(config.runtimeRoot, 'desktop-settings.json');

async function ordinaryPath(config, target) {
  const root = path.resolve(config.workspaceRoot), absolute = path.resolve(target);
  if (!inside(root, absolute)) throw fail('DESKTOP_SETTINGS_PATH', 'Desktop settings must remain inside this installation.');
  let current = root;
  for (const part of ['', ...path.relative(root, absolute).split(path.sep).filter(Boolean)]) {
    if (part) current = path.join(current, part);
    const info = await fs.lstat(current).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (info?.isSymbolicLink()) throw fail('SOURCE_SYMLINK', 'Desktop configuration paths cannot pass through symbolic links.');
    if (!info) break;
  }
  return absolute;
}

function processingSelection(value) {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail('PROCESSING_CONFIG_INVALID');
  modelSettings({ processing: value });
  return { backend: value.backend, model: value.model, reasoning: value.reasoning, ...(Object.hasOwn(value, 'fast') ? { fast: value.fast } : {}) };
}

export function validateDesktopSettings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !['schemaVersion', 'processing', 'autoSyncOnOpen', 'browser'].includes(key)) || value.schemaVersion !== 1 || !Object.hasOwn(value, 'processing') || typeof value.autoSyncOnOpen !== 'boolean') throw fail('DESKTOP_SETTINGS_INVALID');
  return { schemaVersion: 1, processing: processingSelection(value.processing), autoSyncOnOpen: value.autoSyncOnOpen, browser: validateBrowser(Object.hasOwn(value, 'browser') ? value.browser : 'system') };
}

function readiness(settings, file, { valid = true, errorCode = null } = {}) {
  const configured = valid && settings.processing !== null;
  const autonomous = configured && settings.processing.backend !== 'agent-session';
  return {
    configured, autonomous, canAutoRefresh: autonomous && settings.autoSyncOnOpen,
    canManualRefresh: configured,
    reason: !valid ? 'invalid_configuration' : !configured ? 'not_configured' : !autonomous ? 'agent_required' : !settings.autoSyncOnOpen ? 'automatic_sync_disabled' : 'ready',
    settingsFile: file,
    ...(errorCode ? { errorCode } : {}),
  };
}

async function boundedJson(config, file) {
  await ordinaryPath(config, file);
  const info = await fs.stat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!info) return null;
  if (!info.isFile() || info.size > 4 * 1024 * 1024) throw fail('DESKTOP_SETTINGS_EVIDENCE_INVALID');
  return readJson(file);
}

/** A submitted processor choice may deliberately repeat the template's null.
 * Keep its revision private and separate from browser/template settings writes. */
export async function readDesktopProcessingChoice(config) {
  const choice = await boundedJson(config, path.join(config.runtimeRoot, 'processing-choice.json'));
  if (!choice) return null;
  if (choice.schemaVersion !== 1 || !/^[a-f0-9-]{36}$/.test(choice.revision || '')) throw fail('DESKTOP_SETTINGS_EVIDENCE_INVALID');
  return choice.revision;
}

/** A legacy default is preserved only for this writer's published source. */
async function legacyPublicationSelection(local, context) {
  if (!local.writerId || !sourceId(local.sourceId) || !context.dataRoot) return null;
  const base = path.join(context.dataRoot, 'sources', local.sourceId);
  try {
    const active = await boundedJson(context, path.join(base, 'active.json'));
    if (active?.schema_version !== 1 || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(active.version || '')) return null;
    const root = path.join(base, 'versions', active.version);
    const identity = await boundedJson(context, path.join(root, 'source.json'));
    const publication = await boundedJson(context, path.join(root, 'publication.json'));
    if (identity?.source_id !== local.sourceId || identity.writer_id !== local.writerId || publication?.source_id !== local.sourceId || publication.version !== active.version || !/^[a-f0-9]{64}$/.test(publication.digest || '') || !Array.isArray(publication.dates) || !publication.dates.length) return null;
    const date = publication.dates.at(-1);
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    const day = await boundedJson(context, path.join(root, 'days', date + '.json'));
    if (day?.source_id !== local.sourceId || day.model !== 'gpt-6-luna' || day.reasoning_effort !== 'high') return null;
    const inferred = modelSettings(local), execution = modelExecution(local);
    if (execution.backend !== 'codex-cli' || inferred.model !== day.model || inferred.reasoning !== day.reasoning_effort) return null;
    return { backend: 'codex-cli', model: 'gpt-6-luna', reasoning: 'high' };
  } catch { return null; }
}

/** Pure discovery: never creates a source, settings file, credentials or data. */
export async function resolveDesktopSettings(local = {}, context = {}) {
  const file = desktopSettingsFile(context);
  let exists = false, origin = 'unconfigured', settings = defaults();
  try {
    await ordinaryPath(context, file);
    const info = await fs.stat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (info) {
      exists = true;
      if (!info.isFile() || info.size > 16384) throw fail('DESKTOP_SETTINGS_INVALID');
      settings = validateDesktopSettings(await readJson(file));
      origin = 'file';
    } else if (local.processing != null) {
      settings.processing = processingSelection(local.processing);
      origin = 'profile';
    } else if (local.writerId && (local.processingBackend != null || local.model != null && local.reasoning != null)) {
      const selected = modelSettings(local), execution = modelExecution(local);
      settings.processing = processingSelection({ backend: execution.backend, model: selected.model, reasoning: selected.reasoning });
      origin = 'legacy_explicit';
    } else {
      settings.processing = await legacyPublicationSelection(local, context);
      if (settings.processing) origin = 'legacy_publication';
    }
    if (settings.processing?.backend === OPENAI_BACKEND) {
      const api = await inspectApiCredentials(context, settings.processing);
      if (!api.verified) {
        const status = readiness(settings, file, { valid: false, errorCode: api.error_code });
        return { settings, desktopProcessing: { ...status, reason: 'api_configuration_required' }, exists, valid: true, origin };
      }
      return { settings, desktopProcessing: readiness(settings, file), exists, valid: true, origin, apiEndpointFingerprint: api.endpointFingerprint, apiCredentialRevision: api.credentialRevision };
    }
    return { settings, desktopProcessing: readiness(settings, file), exists, valid: true, origin };
  } catch (error) {
    return { settings: defaults(), desktopProcessing: readiness(defaults(), file, { valid: false, errorCode: error.code || 'DESKTOP_SETTINGS_INVALID' }), exists, valid: false, origin: 'invalid' };
  }
}

async function localProfile(config) {
  if (!config.configFile) return { sourceId: config.sourceId, sourceKind: config.sourceKind, writerId: config.writerId, ...(config.processing ? { processing: config.processing } : {}) };
  await ordinaryPath(config, config.configFile);
  const saved = await readJson(config.configFile);
  if (saved && (saved.sourceId !== config.sourceId || config.writerId && saved.writerId !== config.writerId || saved.sourceKind && config.sourceKind && saved.sourceKind !== config.sourceKind)) throw fail('DESKTOP_SETTINGS_SOURCE_CHANGED', 'The source binding changed. Read the current configuration before changing processing.');
  return saved || {};
}

function publicResult(config, resolved, changedKeys = []) {
  return {
    source_id: config.writerId ? config.sourceId : null,
    config: desktopSettingsFile(config), settings: resolved.settings, readiness: resolved.desktopProcessing,
    exists: resolved.exists, valid: resolved.valid, origin: resolved.origin,
    changed_keys: changedKeys, restart_required: changedKeys.some(key => key !== 'browser'),
    restart_notice: 'Browser changes apply on the next opening request. Other changes apply on the next application start. Invoke the VibeDays skill for configuration, login or runtime problems; no service was restarted.',
  };
}

export async function readDesktopSettings(config) {
  return publicResult(config, await resolveDesktopSettings(await localProfile(config), config));
}

/** Browser selection is live while model processing keeps the initial snapshot. */
export async function readDesktopBrowser(config) {
  const file = desktopSettingsFile(config);
  if (config.workspaceRoot) await ordinaryPath(config, file);
  const info = await fs.lstat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!info) return validateBrowser(config.desktopSettings?.browser ?? 'system');
  if (!info.isFile() || info.size > 16384) throw fail('BROWSER_INVALID', 'Cannot read the browser preference in desktop-settings.json.');
  let saved;
  try { saved = await readJson(file); } catch { throw fail('BROWSER_INVALID', 'Cannot read the browser preference in desktop-settings.json.'); }
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw fail('BROWSER_INVALID', 'Cannot read the browser preference in desktop-settings.json.');
  return validateBrowser(Object.hasOwn(saved, 'browser') ? saved.browser : 'system');
}

async function withSettingsLocks(config, operation, { configurationLock = null } = {}) {
  const locks = [];
  try {
    if (configurationLock) {
      const held = await readJson(path.join(config.localRoot || path.join(config.scriptsRoot, '.local'), 'configuration.lock'));
      if (held?.pid !== process.pid || held.instanceId !== configurationLock.instanceId) throw fail('DESKTOP_SETTINGS_LOCK_REQUIRED');
    } else locks.push(await acquireConfigurationLock(config));
    const files = ['desktop-settings.lock', 'data-action.lock', 'collector.lock'].map(name => path.join(config.runtimeRoot, name));
    if (config.writerId && sourceId(config.sourceId) && config.dataRoot) files.push(path.join(config.writerDataRoot || config.dataRoot, '.runtime', config.sourceId, 'writer.lock'));
    for (const file of files) {
      await ordinaryPath(config, file); await ordinaryPath(config, file + '.recovery');
      locks.push(await acquireLock(config, file, { kind: 'desktop-settings', sourceId: config.sourceId }));
    }
    return await operation();
  } catch (error) {
    if (error.code === 'LOCKED') throw fail('DESKTOP_SETTINGS_BUSY', 'This source is processing or changing configuration. Wait for it to finish, then ask the Agent to change the desktop settings.');
    throw error;
  } finally { for (const lock of locks.reverse()) await lock.release(); }
}

/** Create a small editable file during explicit launch, preserving proved choices. */
export async function ensureDesktopSettings(config) {
  const local = await localProfile(config), before = await resolveDesktopSettings(local, config);
  if (before.exists || !before.valid) return publicResult(config, before);
  return withSettingsLocks(config, async () => {
    const current = await resolveDesktopSettings(await localProfile(config), config);
    if (!current.exists && current.valid) await atomicJson(await ordinaryPath(config, desktopSettingsFile(config)), current.settings);
    return publicResult(config, await resolveDesktopSettings(await localProfile(config), config));
  });
}

/** The Skill and manual file edits use exactly the same supported combinations. */
export async function updateDesktopSettings(config, patch, lockOptions = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) || Object.keys(patch).some(key => !['processing', 'autoSyncOnOpen', 'browser'].includes(key))) throw fail('DESKTOP_SETTINGS_PATCH_INVALID');
  if (Object.hasOwn(patch, 'browser')) validateBrowser(patch.browser);
  if (Object.hasOwn(patch, 'processing')) processingSelection(patch.processing);
  if (Object.hasOwn(patch, 'autoSyncOnOpen') && typeof patch.autoSyncOnOpen !== 'boolean') throw fail('DESKTOP_SETTINGS_PATCH_INVALID');
  if (!Object.keys(patch).length) return readDesktopSettings(config);
  return withSettingsLocks(config, async () => {
    const before = await resolveDesktopSettings(await localProfile(config), config);
    if (lockOptions.assertContext) await lockOptions.assertContext();
    const selected = validateDesktopSettings({ ...before.settings, ...patch });
    if (patch.processing?.backend === OPENAI_BACKEND) {
      const api = await inspectApiCredentials({ ...config, openaiApiCredentialRevision: undefined }, selected.processing);
      if (!api.verified) throw fail(api.error_code, api.configured ? 'Run processing --api-test for this Luna selection before enabling the API.' : 'Set up the private credentials first with processing --api-init.');
    }
    if (lockOptions.expected != null) {
      const expected = lockOptions.expected;
      if (!expected || typeof expected !== 'object' || Array.isArray(expected)) throw fail('DESKTOP_SETTINGS_CONFLICT', 'Read the current configuration before applying this change.');
      for (const key of Object.keys(patch)) if (Object.hasOwn(expected, key) && !same(before.settings[key], expected[key]) && !same(before.settings[key], selected[key])) throw fail('DESKTOP_SETTINGS_CONFLICT', 'Desktop settings changed after this configuration was inspected. Refresh the configuration and resolve the difference.');
    }
    const changedKeys = Object.keys(patch).filter(key => !before.valid || !same(before.settings[key], selected[key]));
    if (Object.hasOwn(patch, 'processing')) await readDesktopProcessingChoice(config);
    // An explicit clear must be persisted even if the inferred empty value is the same.
    if (changedKeys.length || !before.exists) await atomicJson(await ordinaryPath(config, desktopSettingsFile(config)), selected);
    if (Object.hasOwn(patch, 'processing')) await atomicJson(await ordinaryPath(config, path.join(config.runtimeRoot, 'processing-choice.json')), { schemaVersion: 1, revision: crypto.randomUUID() });
    return publicResult(config, await resolveDesktopSettings(await localProfile(config), config), changedKeys);
  }, lockOptions);
}

/** A new setup's explicit model choice supersedes its empty launch template. */
export async function initializeDesktopSettingsForSetup(config, processing, configurationLock) {
  return updateDesktopSettings(config, { processing: processingSelection(processing) }, { configurationLock });
}
