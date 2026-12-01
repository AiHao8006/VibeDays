import { userDataPath, isRecordsLayout } from './data-layout.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { acquireLock, assertProjectPath, atomicJson, readJson, validSourceId } from './common.mjs';
import { extensionSettings, getAgent, getFeatures } from './extensions.mjs';
import { throwIfCancelled, cancellableDelay } from './cancellation.mjs';
import { DEFAULT_SKILL_BEHAVIOR, SKILL_BEHAVIORS } from '../shared/skill-behavior.mjs';
import { DEFAULT_VISUAL_SCHEME, validVisualSchemeId } from '../shared/visual-schemes.mjs';

const fail = (code, message) => Object.assign(new Error(message), { code, category: 'configuration' });
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const safePreferenceKey = key => /^[a-zA-Z][a-zA-Z0-9_-]{0,99}$/.test(key) && !['constructor', 'prototype', '__proto__'].includes(key);
const definitions = () => ({ uiLanguage: { scope: 'shared', default: 'auto' }, diaryRetention: { scope: 'shared', default: 'all', validate: value => ['all', 'latest'].includes(value) }, skillDefaultBehavior: { scope: 'shared', default: DEFAULT_SKILL_BEHAVIOR }, visualScheme: { scope: 'shared', default: DEFAULT_VISUAL_SCHEME, validate: validVisualSchemeId }, port: { scope: 'source', default: 4318, restartRequired: true }, syncIntervalMs: { scope: 'source', default: 300000, restartRequired: true }, ...extensionSettings() });
export const PREFERENCE_DEFAULTS = Object.freeze(Object.fromEntries(Object.entries(definitions()).filter(([, row]) => row.scope === 'shared').map(([key, row]) => [key, row.default])));
export const SOURCE_PREFERENCE_DEFAULTS = Object.freeze({ port: 4318, syncIntervalMs: 300000 });
const sharedKeys = Object.keys(definitions()).filter(key => definitions()[key].scope === 'shared');
const sourceKeys = Object.keys(definitions()).filter(key => definitions()[key].scope === 'source');

/** Shared state never follows links, including links within the workspace. */
export async function assertUserDataPath(config, target) {
  const absolute = assertProjectPath(config, target);
  let current = path.resolve(config.workspaceRoot);
  for (const part of ['', ...path.relative(current, absolute).split(path.sep).filter(Boolean)]) {
    if (part) current = path.join(current, part);
    const stat = await fs.lstat(current).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (stat?.isSymbolicLink()) throw fail('SOURCE_SYMLINK', "User data paths cannot pass through symbolic links.");
    if (!stat) break;
  }
  return absolute;
}

export const preferencesFile = config => userDataPath({ ...config, dataRoot: config.writerDataRoot || config.dataRoot }, 'preferences.json');
export function sourcePreferencesFile(config) {
  if (!validSourceId(config.sourceId)) throw fail('SETTINGS_SOURCE_INVALID', "Invalid source ID.");
  return userDataPath({ ...config, dataRoot: config.writerDataRoot || config.dataRoot }, 'preferences', 'sources', config.sourceId + '.json');
}

export function validChangeStamp(value) {
  return object(value) && typeof value.updated_at === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value.updated_at) && Number.isFinite(Date.parse(value.updated_at)) && typeof value.change_id === 'string' && /^[a-zA-Z0-9-]{1,100}$/.test(value.change_id) && validSourceId(value.updated_by);
}
export function compareChangeStamps(a, b) {
  return String(a?.updated_at || '').localeCompare(String(b?.updated_at || '')) || String(a?.change_id || '').localeCompare(String(b?.change_id || '')) || String(a?.updated_by || '').localeCompare(String(b?.updated_by || ''));
}
export function newChangeStamp(config, stamps = []) {
  const latest = Math.max(0, ...stamps.map(stamp => Date.parse(stamp?.updated_at) || 0));
  return { updated_at: new Date(Math.max(Date.now(), latest + 1)).toISOString(), change_id: crypto.randomUUID(), updated_by: validSourceId(config.sourceId) ? config.sourceId : 'viewer' };
}

export function validatePreferenceValue(key, value) {
  if (key === 'skillDefaultBehavior' && !SKILL_BEHAVIORS.some(row => row.id === value)) throw fail('SETTINGS_INVALID', 'skillDefaultBehavior must be a supported skill behavior ID.');
  if (key === 'uiLanguage' && !['auto', 'en', 'zh'].includes(value)) throw fail('SETTINGS_INVALID', "uiLanguage must be auto, en, or zh.");
  const definition = definitions()[key];
  if (definition?.type && typeof value !== definition.type) throw fail('SETTINGS_INVALID', `${key} has an invalid value.`);
  if (definition?.validate && !definition.validate(value)) throw fail('SETTINGS_INVALID', `${key} has an invalid value.`);
  if (key === 'port' && (!Number.isInteger(value) || value < 1 || value > 65535)) throw fail('SETTINGS_INVALID', "port must be an integer from 1 to 65535.");
  if (key === 'syncIntervalMs' && (!Number.isInteger(value) || value !== 0 && (value < 1000 || value > 86400000))) throw fail('SETTINGS_INVALID', "syncIntervalMs must be 0 or an integer from 1000 to 86400000.");
}

/** Validation is shared by readers and the synchronization boundary. */
export function validatePreferencesDocument(document, { sourceId = null } = {}) {
  const source = sourceId != null || document?.source_id != null;
  const keys = source ? sourceKeys : sharedKeys;
  const metadata = new Set(['schema_version', 'field_versions', ...(source ? ['source_id'] : [])]);
  if (!object(document) || document.schema_version !== 1 || Object.keys(document).some(key => !metadata.has(key) && !safePreferenceKey(key)) || !source && Object.hasOwn(document, 'source_id') || Buffer.byteLength(JSON.stringify(document)) > 1048576) throw fail('PREFERENCES_INVALID', "Invalid shared preference format.");
  if (source && (!validSourceId(document.source_id) || sourceId && document.source_id !== sourceId)) throw fail('PREFERENCES_INVALID', "Invalid source preference identity.");
  if (document.field_versions != null && (!object(document.field_versions) || Object.keys(document.field_versions).some(key => !safePreferenceKey(key) || metadata.has(key)))) throw fail('PREFERENCES_INVALID', "Invalid shared preference version format.");
  for (const key of new Set([...Object.keys(document).filter(key => !metadata.has(key)), ...Object.keys(document.field_versions || {})])) {
    if (keys.includes(key) && document[key] !== undefined) validatePreferenceValue(key, document[key]);
    if (document.field_versions?.[key] != null && (document[key] === undefined || !validChangeStamp(document.field_versions[key]))) throw fail('PREFERENCES_INVALID', "Invalid shared preference version.");
  }
  return document;
}

export function mergePreferencesDocuments(a, b, options = {}) {
  if (!a && !b) return null;
  for (const doc of [a, b]) if (doc) validatePreferencesDocument(doc, options);
  const sourceId = options.sourceId || a?.source_id || b?.source_id;
  if (a?.source_id !== b?.source_id && a && b) throw fail('PREFERENCES_INVALID', "Preferences from different sources cannot be merged.");
  const result = { schema_version: 1, ...(sourceId ? { source_id: sourceId } : {}), field_versions: {} };
  const keys = [...new Set([a, b].filter(Boolean).flatMap(doc => Object.keys(doc).filter(key => !['schema_version', 'source_id', 'field_versions'].includes(key))))].sort();
  for (const key of keys) {
    const candidates = [a, b].filter(doc => doc?.[key] !== undefined);
    if (!candidates.length) continue;
    const winner = candidates.sort((one, two) => compareChangeStamps(one.field_versions?.[key], two.field_versions?.[key]) || JSON.stringify(one[key]).localeCompare(JSON.stringify(two[key]))).at(-1);
    result[key] = winner[key];
    if (winner.field_versions?.[key]) result.field_versions[key] = { ...winner.field_versions[key] };
  }
  return result;
}

export async function readPreferencesDocument(config) {
  const file = await assertUserDataPath(config, preferencesFile(config));
  const document = await readJson(file);
  return document ? validatePreferencesDocument(document) : null;
}
export async function readSourcePreferencesDocument(config) {
  const file = await assertUserDataPath(config, sourcePreferencesFile(config));
  const document = await readJson(file);
  return document ? validatePreferencesDocument(document, { sourceId: config.sourceId }) : null;
}
export async function readPreferences(config) {
  const document = await readPreferencesDocument(config);
  const uiLanguage = document?.uiLanguage ?? config.uiLanguage ?? 'auto';
  validatePreferenceValue('uiLanguage', uiLanguage);
  const settings = { uiLanguage };
  for (const key of sharedKeys.filter(key => key !== 'uiLanguage')) {
    settings[key] = document?.[key] ?? (key === 'diaryRetention' && isRecordsLayout(config) ? 'latest' : definitions()[key].default);
    validatePreferenceValue(key, settings[key]);
  }
  return settings;
}
export async function readSourcePreferences(config, fallback = config) {
  const document = await readSourcePreferencesDocument(config);
  const settings = { port: document?.port ?? fallback.port ?? 4318, syncIntervalMs: document?.syncIntervalMs ?? fallback.syncIntervalMs ?? 300000 };
  const adapter = await getAgent(config);
  const contributed = Object.assign({}, adapter.settings || {}, ...getFeatures(config).map(feature => feature.settings || {}));
  for (const [key, definition] of Object.entries(contributed)) if (definition.scope === 'source') settings[key] = document?.[key] ?? fallback[key] ?? definition.default;
  for (const [key, value] of Object.entries(settings)) validatePreferenceValue(key, value);
  return settings;
}

/** Optional admission wait is for automatic commits; Web edits fail immediately by default. */
export async function withUserDataLock(config, callback, { waitMs = 0, pollMs = 100 } = {}) {
  if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > 30000 || !Number.isInteger(pollMs) || pollMs < 1 || pollMs > 1000) throw fail('USER_DATA_LOCK_OPTIONS_INVALID', "Invalid user data lock wait options.");
  throwIfCancelled(config);
  const file = path.join(config.writerDataRoot || config.dataRoot, '.runtime', 'shared', 'user-data.lock');
  for (const target of [file, file + '.recovery']) await assertUserDataPath(config, target);
  const started = Date.now();
  let lock;
  while (!lock) {
    throwIfCancelled(config);
    try { lock = await acquireLock(config, file, { kind: 'user-data', sourceId: config.sourceId }); }
    catch (error) {
      if (error.code !== 'LOCKED') throw error;
      const remaining = waitMs - (Date.now() - started);
      if (remaining <= 0) {
        const busy = fail('USER_DATA_BUSY', 'Shared user data is updating. Retry shortly.');
        if (waitMs > 0) busy.category = 'transient';
        throw busy;
      }
      await cancellableDelay(config, Math.min(pollMs, remaining));
    }
  }
  // Once admitted, a callback is never replayed, even if it throws USER_DATA_BUSY.
  try { throwIfCancelled(config); return await callback(); }
  finally { await lock.release(); }
}

/** Caller holds the shared data lock. Only whitelisted preferences enter Git. */
export async function writePreferencePatch(config, patch, { initial = false } = {}) {
  if (!object(patch) || Object.keys(patch).some(key => ![...sharedKeys, ...sourceKeys].includes(key))) throw fail('SETTINGS_UNKNOWN_KEY', "Shared preferences contain unsupported fields.");
  const keys = Object.keys(patch);
  const shared = keys.some(key => sharedKeys.includes(key)) ? await readPreferencesDocument(config) || { schema_version: 1, field_versions: {} } : null;
  const source = keys.some(key => sourceKeys.includes(key)) ? await readSourcePreferencesDocument(config) || { schema_version: 1, source_id: config.sourceId, field_versions: {} } : null;
  const changed = new Set();
  for (const [key, value] of Object.entries(patch)) {
    const doc = sharedKeys.includes(key) ? shared : source;
    validatePreferenceValue(key, value);
    if (initial && doc[key] !== undefined || doc[key] === value && doc.field_versions?.[key]) continue;
    doc[key] = value;
    doc.field_versions ||= {};
    doc.field_versions[key] = newChangeStamp(config, Object.values(doc.field_versions));
    changed.add(doc);
  }
  if (changed.has(shared)) {
    validatePreferencesDocument(shared);
    await atomicJson(await assertUserDataPath(config, preferencesFile(config)), shared);
  }
  if (changed.has(source)) {
    validatePreferencesDocument(source, { sourceId: config.sourceId });
    await atomicJson(await assertUserDataPath(config, sourcePreferencesFile(config)), source);
  }
}

export function stripLocalPreferences(local) {
  const retained = { ...local };
  for (const key of [...sharedKeys, ...sourceKeys]) delete retained[key];
  return retained;
}

/** Initializers already hold the configuration lock; do not reacquire it here. */
export async function initializePreferences(config, local, patch = {}, { initialDefaults = {} } = {}) {
  if (!object(initialDefaults) || Object.keys(initialDefaults).some(key => !sharedKeys.includes(key))) throw fail('SETTINGS_UNKNOWN_KEY', 'Initial shared preference defaults contain an unsupported field.');
  for (const [key, value] of Object.entries(initialDefaults)) validatePreferenceValue(key, value);
  const sourceConfig = { ...config, sourceId: local.sourceId, sourceKind: local.sourceKind || 'codex' };
  return withUserDataLock(sourceConfig, async () => {
    const shared = await readPreferencesDocument(sourceConfig);
    const settings = { ...await readSourcePreferences(sourceConfig, local), ...await readPreferences({ ...sourceConfig, uiLanguage: local.uiLanguage ?? 'auto' }) };
    for (const [key, definition] of Object.entries(extensionSettings(sourceConfig))) {
      if (definition.scope === 'shared' && definition.initialDefault !== undefined && shared?.[key] === undefined) settings[key] = definition.initialDefault;
    }
    for (const [key, value] of Object.entries(initialDefaults)) if (shared?.[key] === undefined) settings[key] = value;
    await writePreferencePatch(sourceConfig, settings, { initial: true });
    if (Object.keys(patch).length) await writePreferencePatch(sourceConfig, patch);
    return { local: stripLocalPreferences(local), settings: { ...settings, ...patch } };
  });
}
