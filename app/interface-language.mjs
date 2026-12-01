import { readPreferences, withUserDataLock, writePreferencePatch } from '../core/preferences.mjs';

export async function saveInterfaceLanguage(config, body) {
  if (config.viewer || config.localOnly || config.readOnly || config.setupRequired) throw Object.assign(new Error('This diary is read-only.'), { code: 'VIEW_ONLY' });
  if (!body || Object.keys(body).join(',') !== 'uiLanguage' || !['auto', 'en', 'zh'].includes(body.uiLanguage)) throw Object.assign(new Error('Choose auto, en or zh.'), { code: 'INTERFACE_LANGUAGE_INVALID' });
  return withUserDataLock(config, async () => {
    await writePreferencePatch(config, { uiLanguage: body.uiLanguage });
    return { uiLanguage: (await readPreferences(config)).uiLanguage };
  });
}
