import { readPreferences, withUserDataLock, writePreferencePatch } from '../core/preferences.mjs';
import { DEFAULT_VISUAL_SCHEME, discoverVisualSchemes, requireInstalledVisualScheme, visualSchemeError } from '../shared/visual-schemes.mjs';

export const canEditVisualScheme = config => !config.viewer && !config.localOnly && !config.readOnly && !config.setupRequired;

function selection(schemes, saved, writable) {
  return { schemes, selected: schemes.some(scheme => scheme.id === saved) ? saved : DEFAULT_VISUAL_SCHEME, writable };
}

export async function readVisualSchemes(config, schemes, { preferences = readPreferences, writable = canEditVisualScheme(config) } = {}) {
  return selection(schemes, (await preferences(config)).visualScheme, writable);
}

export async function saveVisualScheme(config, schemes, body) {
  if (!canEditVisualScheme(config)) throw visualSchemeError('VIEW_ONLY', 'This diary is read-only.');
  if (!body || Object.keys(body).join(',') !== 'id') throw visualSchemeError('VISUAL_SCHEME_INVALID', 'Choose one visual scheme ID.');
  requireInstalledVisualScheme(schemes, body.id);
  return withUserDataLock(config, async () => {
    await writePreferencePatch(config, { visualScheme: body.id });
    return selection(schemes, body.id, true);
  });
}

export async function visualSchemeCommand(config, id) {
  const schemes = await discoverVisualSchemes(config.scriptsRoot);
  return id === undefined ? readVisualSchemes(config, schemes) : saveVisualScheme(config, schemes, { id });
}
