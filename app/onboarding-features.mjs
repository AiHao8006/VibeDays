import path from 'node:path';
import { acquireLock, atomicJson, readJson } from '../core/common.mjs';
import { assertCollectorPath } from '../core/engine.mjs';
import { getFeatures } from '../core/extensions.mjs';
import { readSettings, updateSettings } from '../core/settings.mjs';
import { readPreferences } from '../core/preferences.mjs';
import { agentMenu } from './agent.mjs';
import { syncPublished } from './published-sync.mjs';

const fail = (code, message) => Object.assign(new Error(message), { code, category: 'onboarding' });
const stateFile = config => path.join(config.scriptsRoot, '.local', 'onboarding', 'features', config.sourceId + '.json');
const features = config => getFeatures(config).filter(feature => feature.enabledSetting);
const initial = () => ({ schema_version: 1, state: 'awaiting_first_open', choices: {}, initialized: {} });

async function locked(config, operation) {
  const file = await assertCollectorPath(config, stateFile(config));
  const lock = await acquireLock(config, file + '.lock', { kind: 'onboarding-features', sourceId: config.sourceId });
  try { return await operation(file); }
  finally { await lock.release(); }
}

/** Enroll only sources completing setup, without adding prompts to legacy daily use. */
export async function beginOptionalFeatureSetup(config) {
  return locked(config, async file => {
    const saved = await readJson(file);
    if (saved) return saved;
    const value = initial();
    await atomicJson(file, value);
    return value;
  });
}

export async function optionalFeatureSetup(config, { preferences = null, state = null } = {}) {
  state ||= await readJson(await assertCollectorPath(config, stateFile(config)));
  if (!state) return null;
  preferences ||= await readPreferences(config);
  const menu = agentMenu(preferences.uiLanguage, undefined, preferences, config);
  const pending = features(config).filter(feature => !Object.hasOwn(state.choices, feature.id));
  const questions = pending.map(feature => {
    const row = feature.menu?.({ locale: menu.ui_language, settings: preferences })?.[0];
    return { id: feature.id, name: feature.onboarding?.name?.[menu.ui_language] || feature.onboarding?.name?.en || row?.name || feature.id, description: row?.description || '', enabled: preferences[feature.enabledSetting] === true, documentation: feature.documentation ? String(feature.documentation) : null, initialization: feature.onboarding?.description?.[menu.ui_language] || feature.onboarding?.description?.en || null, model_may_run: feature.onboarding?.modelMayRun === true, choices: [true, false] };
  });
  return { ...menu, optional_features: { ...state, questions, prompt_now: state.state === 'awaiting_choices' && pending.length > 0, browser_rendered: false, next: state.state === 'awaiting_first_open' ? 'Open the diary in the system default browser before offering optional features.' : ['action_required', 'initializing'].includes(state.state) ? 'Run setup features again to resume the saved choices and initialization checkpoint when the current operation is idle; do not ask the user to repeat accepted choices.' : pending.length ? 'Ask whether to enable each listed optional feature. Save the supplied choices with setup features --set; selected features are initialized and synchronized immediately.' : 'Show the updated full menu.' } };
}

/** A successful OS launch starts the conversation follow-up; it is not rendering evidence. */
export async function recordOptionalFeatureOpen(config, diary) {
  if (!diary?.ready || diary.browser_requested !== true) return diary;
  const saved = await readJson(await assertCollectorPath(config, stateFile(config)));
  if (!saved) return diary;
  // Opening an already enrolled diary must not wait for a model/backfill lock.
  if (saved.state !== 'awaiting_first_open') return { ...diary, ...await optionalFeatureSetup(config, { state: saved }) };
  const state = await locked(config, async file => {
    const value = await readJson(file);
    if (value.state === 'awaiting_first_open') {
      value.state = features(config).length ? 'awaiting_choices' : 'completed';
      value.first_browser_request = { requested_at: new Date().toISOString(), evidence: 'os_default_browser_launch_request', rendered: false };
      await atomicJson(file, value);
    }
    return value;
  });
  return { ...diary, ...await optionalFeatureSetup(config, { state }) };
}

/** User choices authorize immediate feature-only backfill, upload and live page polling. */
export async function configureOptionalFeatures(config, choices, dependencies = {}) {
  if (choices != null && (!choices || typeof choices !== 'object' || Array.isArray(choices))) throw fail('ONBOARDING_FEATURE_CHOICES_INVALID', 'Supply optional feature IDs with boolean values.');
  const installed = features(config), byId = new Map(installed.map(feature => [feature.id, feature]));
  for (const [id, value] of Object.entries(choices || {})) if (!byId.has(id) || typeof value !== 'boolean') throw fail('ONBOARDING_FEATURE_CHOICES_INVALID', 'Use installed optional feature IDs and explicit true/false values.');
  return locked(config, async file => {
    const state = await readJson(file);
    if (!state) throw fail('ONBOARDING_FEATURE_SETUP_UNAVAILABLE', 'Finish source setup before optional feature onboarding.');
    if (state.state === 'awaiting_first_open') return { state: state.state, source_id: config.sourceId, ...await optionalFeatureSetup(config, { state }) };
    if (choices == null && !['action_required', 'initializing'].includes(state.state)) return { state: state.state, source_id: config.sourceId, ...await optionalFeatureSetup(config, { state }) };
    for (const [id, enabled] of Object.entries(choices || {})) {
      if (state.choices[id] !== enabled) { delete state.initialized[id]; delete state.synchronization; }
      state.choices[id] = enabled;
    }
    state.state = 'initializing'; state.error = null; delete state.pending_request; delete state.page_update;
    await atomicJson(file, state);
    try {
      const patch = Object.fromEntries(installed.filter(feature => Object.hasOwn(state.choices, feature.id)).map(feature => [feature.enabledSetting, state.choices[feature.id]]));
      await (dependencies.updateSettings || updateSettings)(config, patch);
      const preferences = (await (dependencies.readSettings || readSettings)(config)).settings;
      if (Object.entries(patch).some(([key, value]) => preferences[key] !== value)) throw fail('ONBOARDING_FEATURE_SETTINGS_NOT_VERIFIED', 'The saved optional feature choices could not be verified.');
      const activeConfig = { ...config, ...preferences, viewer: false };
      for (const feature of installed) {
        if (state.choices[feature.id] !== true || state.initialized[feature.id]) continue;
        // Both the execution import and any model prompts remain behind the persisted gate.
        const result = feature.onboarding?.initialize ? await feature.onboarding.initialize({ config: activeConfig, onProgress: dependencies.onProgress }) : { state: 'ready', data: 'no_initialization_required' };
        if (!result || !['completed', 'empty', 'ready'].includes(result.state)) throw fail('ONBOARDING_FEATURE_INITIALIZATION_INCOMPLETE', 'The selected feature has not finished initialization.');
        state.initialized[feature.id] = result;
        await atomicJson(file, state);
      }
      state.synchronization = await syncPublished(activeConfig, {}, dependencies.sync ? { sync: dependencies.sync } : {});
      const synchronizedPreferences = (await (dependencies.readSettings || readSettings)(activeConfig)).settings;
      if (Object.entries(patch).some(([key, value]) => synchronizedPreferences[key] !== value)) throw fail('ONBOARDING_FEATURE_SETTINGS_CHANGED', 'Shared feature preferences changed during synchronization; review the current settings before retrying.');
      state.state = installed.some(feature => !Object.hasOwn(state.choices, feature.id)) ? 'awaiting_choices' : 'completed';
      state.page_update = { state: 'available', mechanism: 'automatic_preferences_and_feature_poll', browser_rendered: false };
      await atomicJson(file, state);
      return { state: state.state, source_id: config.sourceId, verified: true, ...await optionalFeatureSetup(config, { preferences: synchronizedPreferences, state }) };
    } catch (error) {
      state.state = 'action_required'; state.error = error.code || 'ONBOARDING_FEATURE_INITIALIZATION_FAILED';
      if (error.requestPath) state.pending_request = { request_path: error.requestPath, result_path: error.resultPath, prompt_hash: error.promptHash };
      await atomicJson(file, state);
      return { state: state.state, source_id: config.sourceId, verified: false, ...await optionalFeatureSetup(config, { state }) };
    }
  });
}
