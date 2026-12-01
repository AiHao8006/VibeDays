import path from 'node:path';
import { scriptsRoot } from '../shared/paths.mjs';
import { discoverModules } from '../shared/discovery.mjs';

const [agents, features] = await Promise.all([
  discoverModules(path.join(scriptsRoot, 'agents'), 'agent'),
  discoverModules(path.join(scriptsRoot, 'features'), 'feature'),
]);
const caches = new Map();
export const getDefaultAgents = () => agents;
export const getFeatures = (config = {}) => config.featureModules || features;
/** Missing shared switches never enable an installed optional capability. */
export const isFeatureEnabled = (feature, settings = {}) => !feature.enabledSetting || settings[feature.enabledSetting] === true;
export function featureCapabilities(settings = {}, config = {}) {
  return getFeatures(config).map(feature => ({
    id: feature.id, enabled: isFeatureEnabled(feature, settings),
    ...(feature.enabledSetting ? { setting: feature.enabledSetting } : {}),
    ...(feature.documentation ? { documentation: String(feature.documentation) } : {}),
  }));
}

/** Optional observers cannot undo a publication or completed transfer. */
async function notifyFeatures(config, event, hook, { preferencesReader } = {}) {
  if (config.viewer || config.demoMode || !event?.id || !['refresh', 'push', 'sync'].includes(event.kind)) return [];
  const observers = getFeatures(config).filter(feature => typeof feature[hook] === 'function');
  if (!observers.length) return [];
  let preferences = {};
  try { if (observers.some(feature => feature.enabledSetting)) preferences = await (preferencesReader || (await import('./preferences.mjs')).readPreferences)(config); }
  catch { return []; }
  const results = [];
  for (const feature of observers) {
    if (!isFeatureEnabled(feature, preferences)) continue;
    try { await feature[hook]({ config, event }); results.push({ id: feature.id, state: 'notified' }); }
    catch (error) { results.push({ id: feature.id, state: 'failed', error: /^[A-Z0-9_]+$/.test(error.code || '') ? error.code : 'EXTENSION_NOTIFICATION_FAILED' }); }
  }
  return results;
}
/** A readable diary is available locally, before decoration and upload finish. */
export const notifyDiaryPublication = (config, event, options) => notifyFeatures(config, event, 'afterDiaryPublication', options);
/** A logical public transfer completed; optional observers must not undo it. */
export const notifySynchronization = (config, event, options) => notifyFeatures(config, event, 'afterSynchronization', options);
export async function getAgents(root) {
  if (!root) return agents;
  const absolute = path.resolve(root);
  if (!caches.has(absolute)) caches.set(absolute, discoverModules(absolute, 'agent'));
  return caches.get(absolute);
}
export async function getAgent(config = {}) {
  if (config.agentModule) return config.agentModule;
  const modules = await getAgents(config.agentModulesRoot);
  const kind = config.sourceKind || 'codex';
  if (config.recordAdapter === 'imported-records') {
    const imported = modules.find(module => module.recordAdapter === config.recordAdapter || module.aliases?.includes(config.recordAdapter));
    if (imported) return imported;
  }
  const selected = modules.find(module => !module.fallback && (module.id === kind || module.aliases?.includes(kind) || module.matches?.(kind, config)));
  if (selected) return selected;
  const fallback = modules.find(module => module.fallback);
  if (fallback && /^[a-z][a-z0-9-]{0,79}$/.test(kind)) return fallback;
  throw Object.assign(new Error(`No installed record adapter supports ${kind}.`), { code: 'AGENT_UNSUPPORTED' });
}

/** Settings schemas are metadata: disabled features retain readable shared data. */
export function extensionSettings(config = {}) {
  const definitions = {};
  for (const module of [...getDefaultAgents(), ...getFeatures(config)]) {
    for (const [key, definition] of Object.entries(module.settings || {})) {
      if (definitions[key] || ['uiLanguage', 'visualScheme', 'port', 'syncIntervalMs'].includes(key)) throw Object.assign(new Error(`Duplicate setting: ${key}`), { code: 'MODULE_SETTING_CONFLICT' });
      definitions[key] = definition;
    }
  }
  return definitions;
}
