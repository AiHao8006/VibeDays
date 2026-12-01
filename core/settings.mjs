import path from 'node:path';
import { resolveLocale } from '../shared/i18n.js';
import { systemLanguageOptions } from '../shared/system-language.mjs';
import { acquireLock, acquireConfigurationLock, atomicJson, readJson, validSourceId } from './common.mjs';
import { assertCollectorPath } from './collector-path.mjs';
import { preferencesFile, sourcePreferencesFile, readPreferences, readPreferencesDocument, readSourcePreferences, readSourcePreferencesDocument, withUserDataLock, writePreferencePatch, validatePreferenceValue, stripLocalPreferences } from './preferences.mjs';
import { getAgent, getFeatures, extensionSettings } from './extensions.mjs';
import { discoverVisualSchemes, requireInstalledVisualScheme } from '../shared/visual-schemes.mjs';

const fail = (code, message) => Object.assign(new Error(message), { code, category: 'configuration' });
const restartNotices = {
  zh: '端口、后台同步间隔和来源采集设置在该来源服务下次启动后生效；请等待当前任务结束，再重启服务。界面语言、视觉方案和动态功能设置在页面下次轮询时生效。设置保存在数据仓库中。',
  en: 'Port, background sync interval and source collection settings apply when this source service next starts. Wait for the current task to finish before restarting. Interface language, visual scheme and dynamic feature preferences apply on the next page poll. Preferences are stored in the data repository.',
};

async function validatePatch(config, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw fail('SETTINGS_INVALID', "Settings must be a JSON object.");
  const adapter = await getAgent(config);
  const allowed = new Set(['port', 'syncIntervalMs', 'uiLanguage', 'diaryRetention', 'skillDefaultBehavior', 'visualScheme', ...Object.keys(adapter.settings || {}), ...getFeatures(config).flatMap(feature => Object.keys(feature.settings || {}))]);
  for (const [key, value] of Object.entries(patch)) {
    if (!allowed.has(key)) throw fail('SETTINGS_UNKNOWN_KEY', "Settings contain unsupported fields.");
    validatePreferenceValue(key, value);
  }
}

async function persistedSettings(config) {
  if (!validSourceId(config.sourceId) || !config.configFile || !config.localRoot) throw fail('SETTINGS_SOURCE_INVALID', "Settings require an initialized source configuration.");
  const file = await assertCollectorPath(config, config.configFile);
  const allowedFiles = [path.resolve(config.localRoot, 'config.json'), path.resolve(config.localRoot, 'profiles', config.sourceId + '.json')];
  if (!allowedFiles.includes(file)) throw fail('SETTINGS_SOURCE_INVALID', "Settings can only read or update the current local source configuration.");
  let saved;
  try { saved = await readJson(file); }
  catch (error) {
    if (error instanceof SyntaxError) throw fail('SETTINGS_SOURCE_INVALID', "The local source configuration is not valid JSON.");
    throw error;
  }
  if (!saved || typeof saved !== 'object' || Array.isArray(saved) || saved.sourceId !== config.sourceId) throw fail('SETTINGS_SOURCE_INVALID', "The source configuration is missing or its identity does not match.");
  if ((saved.sourceKind || 'codex') !== (config.sourceKind || 'codex')) throw fail('SETTINGS_SOURCE_INVALID', "The source kind differs from the loaded configuration.");
  if (config.writerId && saved.writerId !== config.writerId) throw fail('SETTINGS_SOURCE_INVALID', 'The source writer changed; inspect the current binding before editing preferences.');
  const settings = { ...await readSourcePreferences(config, saved), ...await readPreferences({ ...config, uiLanguage: saved.uiLanguage ?? 'auto' }) };
  await validatePatch(config, settings);
  return { file, saved, settings };
}

function publicSettings(config, persisted, changedKeys = []) {
  const preference = persisted.settings.uiLanguage;
  const locale = resolveLocale(preference, [Intl.DateTimeFormat().resolvedOptions().locale], systemLanguageOptions());
  return {
    source_id: config.sourceId,
    config: preferencesFile(config),
    source_config: sourcePreferencesFile(config),
    settings: persisted.settings,
    restart_required: changedKeys.some(key => ['port', 'syncIntervalMs'].includes(key) || extensionSettings(config)[key]?.restartRequired || extensionSettings(config)[key]?.scope === 'source'),
    restart_notice: restartNotices[locale],
    changed_keys: changedKeys,
  };
}

/** Return only supported preferences, never arbitrary private configuration. */
export async function readSettings(config) {
  return publicSettings(config, await persistedSettings(config));
}

/** Reserve existing source operation locks before atomically changing preferences. */
export async function updateSettings(config, patch, { persistDefaults = false, expected = null, assertContext = null } = {}) {
  await validatePatch(config, patch);
  if (Object.hasOwn(patch, 'visualScheme')) requireInstalledVisualScheme(await discoverVisualSchemes(config.scriptsRoot), patch.visualScheme);
  const initial = await persistedSettings(config);
  if (!Object.keys(patch).length) return publicSettings(config, initial);
  const locks = [];
  try {
    locks.push(await acquireConfigurationLock(config));
    const files = [
      path.join(config.runtimeRoot, 'settings.lock'),
      path.join(config.runtimeRoot, 'data-action.lock'),
      path.join(config.runtimeRoot, 'collector.lock'),
      path.join(config.writerDataRoot || config.dataRoot, '.runtime', config.sourceId, 'writer.lock'),
    ];
    for (const file of files) {
      await assertCollectorPath(config, file);
      await assertCollectorPath(config, file + '.recovery');
      locks.push(await acquireLock(config, file, { kind: 'settings', sourceId: config.sourceId }));
    }
    return await withUserDataLock(config, async () => {
      const current = await persistedSettings(config);
      if (assertContext) await assertContext();
      if (expected !== null) {
        if (!expected || typeof expected !== 'object' || Array.isArray(expected)) throw fail('SETTINGS_CONFLICT', 'Read the current configuration before applying this change.');
        for (const key of Object.keys(patch)) if (Object.hasOwn(expected, key) && JSON.stringify(current.settings[key]) !== JSON.stringify(expected[key]) && JSON.stringify(current.settings[key]) !== JSON.stringify(patch[key])) throw fail('SETTINGS_CONFLICT', 'A preference changed after this configuration was inspected. Refresh the configuration and resolve the difference.');
      }
      const persisted = persistDefaults ? { ...await readSourcePreferencesDocument(config), ...await readPreferencesDocument(config) } : null;
      const changedKeys = Object.keys(patch).filter(key => current.settings[key] !== patch[key] || persistDefaults && persisted[key] !== patch[key]);
      if (changedKeys.length) {
        await writePreferencePatch(config, current.settings, { initial: true });
        await writePreferencePatch(config, patch);
        current.settings = { ...current.settings, ...patch };
      }
      return publicSettings(config, current, changedKeys);
    });
  } catch (error) {
    if (['LOCKED', 'USER_DATA_BUSY'].includes(error.code)) throw fail('SETTINGS_BUSY', "This source is collecting, organizing, publishing, or changing settings. Wait for it to finish before editing settings.");
    throw error;
  } finally {
    for (const lock of locks.reverse()) await lock.release();
  }
}

/** Explicit maintenance migrates legacy public preferences without changing identity. */
export async function migrateSettings(config) {
  const locks = [];
  try {
    locks.push(await acquireConfigurationLock(config));
    for (const file of [path.join(config.runtimeRoot, 'settings.lock'), path.join(config.runtimeRoot, 'data-action.lock'), path.join(config.runtimeRoot, 'collector.lock'), path.join(config.writerDataRoot || config.dataRoot, '.runtime', config.sourceId, 'writer.lock')]) {
      await assertCollectorPath(config, file); await assertCollectorPath(config, file + '.recovery');
      locks.push(await acquireLock(config, file, { kind: 'settings-migration', sourceId: config.sourceId }));
    }
    return await withUserDataLock(config, async () => {
      const current = await persistedSettings(config);
      const shared = await readPreferencesDocument(config);
      for (const [key, definition] of Object.entries(extensionSettings(config))) {
        if (definition.scope === 'shared' && shared?.[key] === undefined && Object.hasOwn(current.saved, key)) {
          validatePreferenceValue(key, current.saved[key]);
          current.settings[key] = current.saved[key];
        }
      }
      await writePreferencePatch(config, current.settings, { initial: true });
      const retained = { ...current.saved };
      for (const key of Object.keys(retained)) if (!(key in stripLocalPreferences(retained))) delete retained[key];
      if (JSON.stringify(retained) !== JSON.stringify(current.saved)) await atomicJson(await assertCollectorPath(config, current.file), retained);
      return { ...publicSettings(config, current), migrated: true };
    });
  } catch (error) {
    if (['LOCKED', 'USER_DATA_BUSY'].includes(error.code)) throw fail('SETTINGS_BUSY', "This source is updating. Wait for it to finish before migrating settings.");
    throw error;
  } finally { for (const lock of locks.reverse()) await lock.release(); }
}
