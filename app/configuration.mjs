import { readRecordsSettings, validateRecordsSettings } from '../core/records/config.mjs';
import { configureRecordsSettings } from './records-settings.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { acquireLock, atomicJson, hash, inside, readJson } from '../core/common.mjs';
import { assertCollectorPath } from '../core/engine.mjs';
import { getAgent, getDefaultAgents, getFeatures, extensionSettings } from '../core/extensions.mjs';
import { readSettings, updateSettings } from '../core/settings.mjs';
import { PREFERENCE_DEFAULTS, validatePreferenceValue } from '../core/preferences.mjs';
import { readDesktopSettings, updateDesktopSettings, validateDesktopSettings } from './desktop-settings.mjs';
import { BROWSER_CHOICES } from '../shared/browser-choice.js';
import { SKILL_BEHAVIORS } from '../shared/skill-behavior.mjs';
import { DEFAULT_VISUAL_SCHEME, discoverVisualSchemes, requireInstalledVisualScheme } from '../shared/visual-schemes.mjs';
import { inspectApiCredentials, OPENAI_BACKEND } from '../processing/backends/openai-api/credentials.mjs';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const clone = value => value === undefined ? undefined : structuredClone(value);
const canonical = value => Array.isArray(value) ? value.map(canonical) : object(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const same = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
const fail = (code, message, details = {}) => Object.assign(new Error(message), { code, category: 'configuration', ...details });
const desktopKeys = ['processing', 'autoSyncOnOpen', 'browser'];
const recordsKeys = ['enabled', 'intervalMs', 'messageBytes', 'shardBytes', 'uploadBytes', 'outboxBytes', 'repository'];
const safeKey = key => /^[a-zA-Z][a-zA-Z0-9_-]{0,99}$/.test(key) && !['constructor', 'prototype', '__proto__'].includes(key);

function fieldDefinitions(fields) {
  const entries = Array.isArray(fields) ? fields.map(field => [field?.key, field]) : object(fields) ? Object.entries(fields) : null;
  if (!entries || entries.some(([key, field]) => !safeKey(key) || !object(field)) || new Set(entries.map(([key]) => key)).size !== entries.length) throw fail('CONFIGURATION_EXTENSION_INVALID', 'A feature returned invalid private-setting metadata.');
  return Object.fromEntries(entries);
}

export const configurationFile = config => path.join(config.runtimeRoot, 'user-configuration.json');

async function privateFile(config, selected = configurationFile(config)) {
  const absolute = path.resolve(selected), local = path.resolve(config.localRoot || path.join(config.scriptsRoot, '.local'));
  if (!inside(local, absolute) || !absolute.toLowerCase().endsWith('.json')) throw fail('CONFIGURATION_PATH_INVALID', 'The editable configuration must be a JSON file inside this installation\'s .local directory.');
  await assertCollectorPath(config, absolute);
  return absolute;
}

async function readDocument(config, selected) {
  const file = await privateFile(config, selected);
  const stat = await fs.lstat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!stat) return { file, document: null };
  if (!stat.isFile() || stat.size > 1048576) throw fail('CONFIGURATION_DOCUMENT_INVALID', 'The editable configuration must be an ordinary JSON file of at most 1 MiB.');
  let document;
  try { document = await readJson(file); } catch (error) { if (error instanceof SyntaxError) throw fail('CONFIGURATION_DOCUMENT_INVALID', 'The editable configuration is not valid JSON.'); throw error; }
  if (!object(document)) throw fail('CONFIGURATION_DOCUMENT_INVALID', 'The editable configuration must contain a JSON object.');
  if (document.schemaVersion !== 1) throw fail('CONFIGURATION_SCHEMA_UNSUPPORTED', 'This configuration schema is unsupported; the file has been preserved.');
  return { file, document };
}

async function binding(config) {
  const configFile = config.configFile || path.join(config.localRoot || path.join(config.scriptsRoot, '.local'), 'config.json');
  await assertCollectorPath(config, configFile);
  const saved = await readJson(configFile);
  if (saved && (!object(saved) || saved.sourceId !== config.sourceId || (saved.sourceKind || 'codex') !== (config.sourceKind || 'codex') || config.writerId && saved.writerId !== config.writerId)) throw fail('CONFIGURATION_SOURCE_CHANGED', 'The source binding changed. Read the current source configuration before applying changes.');
  const ready = Boolean(saved?.writerId), source = { id: saved ? config.sourceId : null, kind: saved ? config.sourceKind || 'codex' : null };
  const fields = ['sourceId', 'sourceKind', 'writerId', 'diaryId', 'dataDirectory', 'dataRemote', 'recordRoot', 'recordAdapter', 'codexHome', 'cursorDatabasePath', 'cursorWorkspaceStorageRoot', 'historyScope', 'runtimeProfile', 'runtimeMode'];
  return { source, ready, fingerprint: hash(canonical({ workspaceRoot: config.workspaceRoot, scriptsRoot: config.scriptsRoot, configFile, dataRoot: config.writerDataRoot || config.dataRoot, ...Object.fromEntries(fields.filter(key => saved?.[key] !== undefined).map(key => [key, saved[key]])) })) };
}

function publicCatalog(settings, definitions, adapter, visualSchemes) {
  const core = {
    uiLanguage: { default: 'auto', options: ['auto', 'en', 'zh'], scope: 'shared', help: 'Interface language; independent of diary and conversation language.' },
    diaryRetention: { default: 'all', options: ['all', 'latest'], scope: 'shared', help: 'Published diary retention policy.' },
    skillDefaultBehavior: { default: 'refresh-open', options: SKILL_BEHAVIORS.map(row => row.id), scope: 'shared', help: 'Behavior on the next bare Skill invocation.' },
    visualScheme: { default: DEFAULT_VISUAL_SCHEME, options: visualSchemes.map(scheme => scheme.id), scope: 'shared', help: 'Installed visual scheme for diary pages.' },
    port: { default: adapter.defaultPort || 4318, minimum: 1, maximum: 65535, scope: 'source', restart_required: true },
    syncIntervalMs: { default: 300000, scope: 'source', restart_required: true, help: 'Model-free Git timer: 0 disables it; otherwise 1000–86400000 ms.' },
  };
  return Object.fromEntries(Object.keys(settings).map(key => {
    const definition = definitions[key] || core[key] || {};
    // Descriptors supply declarative metadata; executable validators are never serialized.
    const metadata = Object.fromEntries(Object.entries(definition).filter(([, value]) => typeof value !== 'function' && value !== undefined));
    return [key, { ...metadata, owner: core[key] ? 'core/preferences.mjs' : definition.owner || 'extension descriptor', restart_required: Boolean(definition.restartRequired || definition.restart_required || definition.scope === 'source'), help: definition.help || core[key]?.help || 'Saved preference. Explicit saved choices take precedence over initialization defaults.' }];
  }));
}

function remoteReference(value) {
  if (typeof value !== 'string') return value;
  try { const url = new URL(value); url.username = ''; url.password = ''; url.search = ''; url.hash = ''; return url.href; }
  catch { return value; }
}

const references = config => ({
  read_only: true,
  help: 'References describe existing bindings. Changing this section does not relocate data, change an endpoint, edit credentials or change source identity. Use the owning setup/migration commands.',
  installation: Object.fromEntries(['workspaceRoot', 'scriptsRoot', 'localRoot', 'dataDirectory', 'dataRoot', 'writerDataRoot'].filter(key => config[key] != null).map(key => [key, config[key]])),
  source: Object.fromEntries(['configFile', 'sourceId', 'sourceKind', 'sourceLabel', 'recordAdapter', 'recordRoot', 'historyScope', 'dataRemote', 'diaryId'].filter(key => config[key] != null).map(key => [key, key === 'dataRemote' ? remoteReference(config[key]) : clone(config[key])])),
  paths: Object.fromEntries(['runtimeRoot', 'isolatedCodexHome', 'grokExternalResultsDir', 'codexExe', 'codexHome', 'cursorDatabasePath', 'cursorWorkspaceStorageRoot', 'xaiApiKeyFile'].filter(key => config[key] != null).map(key => [key, config[key]])),
  credentials: { contents_included: false, help: 'Only configured credential locations are referenced; credential contents and original records are never included.' },
  boundaries: { timezone: config.timezone || 'Asia/Shanghai', dayBoundaryHour: config.dayBoundaryHour ?? 4, host: config.host || '127.0.0.1' },
});

async function currentConfiguration(config) {
  const bound = await binding(config);
  const [desktop, adapter, visualSchemes] = await Promise.all([readDesktopSettings(config), getAgent(config), discoverVisualSchemes(config.scriptsRoot)]);
  const owners = Object.fromEntries([...getDefaultAgents().flatMap(module => Object.keys(module.settings || {}).map(key => [key, 'agents/' + module.id + '/index.mjs'])), ...getFeatures(config).flatMap(module => Object.keys(module.settings || {}).map(key => [key, 'features/' + module.id + '/index.mjs']))]);
  const definitions = Object.fromEntries(Object.entries(extensionSettings(config)).map(([key, value]) => [key, { ...value, owner: owners[key] || 'extension descriptor' }]));
  const preferences = bound.ready ? await readSettings(config) : { settings: { port: adapter.defaultPort || 4318, syncIntervalMs: 300000, ...PREFERENCE_DEFAULTS, ...Object.fromEntries(Object.entries({ ...adapter.settings, ...definitions }).filter(([, definition]) => definition.scope === 'source' || definition.scope === 'shared').map(([key, definition]) => [key, clone(definition.default)])) } };
  const features = {}, featureCatalog = {}, hooks = new Map(), errors = [];
  for (const feature of getFeatures(config)) {
    const hook = feature.privateConfiguration;
    if (!hook) continue;
    try {
      if (typeof hook.describe !== 'function' || typeof hook.validate !== 'function' || typeof hook.apply !== 'function') throw fail('CONFIGURATION_EXTENSION_INVALID', 'An installed feature has an invalid private-configuration contract.');
      const description = await hook.describe(config);
      if (!object(description) || !object(description.settings)) throw fail('CONFIGURATION_EXTENSION_INVALID', 'A feature returned an invalid private-configuration description.');
      description.fields = fieldDefinitions(description.fields);
      if (Object.keys(description.settings).some(key => !safeKey(key))) throw fail('CONFIGURATION_EXTENSION_INVALID', 'A feature returned an invalid private setting name.');
      if (Object.keys(description.fields).some(key => !Object.hasOwn(description.settings, key))) throw fail('CONFIGURATION_EXTENSION_INVALID', 'A feature omitted the current value of a declared private setting.');
      features[feature.id] = clone(description.settings);
      featureCatalog[feature.id] = { owner: 'features/' + feature.id + '/', documentation: String(hook.documentation || feature.documentation || ''), fields: clone(description.fields), ...(description.file ? { file: description.file } : {}), restart_required: Boolean(description.restart_required) };
      hooks.set(feature.id, { hook, description });
    } catch (error) { errors.push({ id: feature.id, code: /^[A-Z0-9_]+$/.test(error.code || '') ? error.code : 'CONFIGURATION_EXTENSION_UNAVAILABLE' }); }
  }
  const records = await readRecordsSettings(config);
  const settings = { records: Object.fromEntries(recordsKeys.filter(key => records[key] !== undefined).map(key => [key, clone(records[key])])), desktop: Object.fromEntries(desktopKeys.map(key => [key, clone(desktop.settings[key])])), preferences: clone(preferences.settings), features };
  const document = {
    schemaVersion: 1,
    instructions: {
      edit: 'Edit settings and keep personal notes in notes. Reference, catalog, source and _baseline are generated metadata. Saving this file does not apply it.',
      directory: config.scriptsRoot,
      check: 'node agent.mjs configuration --source ' + (bound.source.id || 'default') + ' --check',
      apply: 'node agent.mjs configuration --source ' + (bound.source.id || 'default') + ' --apply',
      refresh: 'node agent.mjs configuration --source ' + (bound.source.id || 'default') + ' --export',
      runtime: process.execPath,
    },
    source: bound.source, settings, reference: { ...references(config), record_endpoints: records.endpoints },
    requires_setup: !bound.ready, modules: { errors },
    catalog: {
      records: { owner: 'app/records-settings.mjs', file: 'records-settings.json', restart_required: true, help: 'Model-free upload settings. Endpoints are registered programmatically with collector configure; endpoint identities are generated references.' },
      desktop: {
        processing: { owner: 'app/desktop-settings.mjs', scope: 'source-private', default: null, nullable: true, restart_required: true, help: 'Explicit backend/model/reasoning selection. null disables model work. codex-cli and openai-api use Luna/high; other choices include Grok 4.7/low or Composer 2.5/default with fast=false. Set up API credentials separately with processing --api-init.' },
        autoSyncOnOpen: { owner: 'app/desktop-settings.mjs', scope: 'source-private', default: true, type: 'boolean', restart_required: true },
        browser: { owner: 'app/desktop-settings.mjs', scope: 'source-private', default: 'system', options: BROWSER_CHOICES.filter(row => row.platforms.includes(process.platform)).map(row => row.value), restart_required: false },
      },
      preferences: publicCatalog(settings.preferences, definitions, adapter, visualSchemes), features: featureCatalog,
      help: 'Edit settings, then run configuration --check and configuration --apply. Unknown fields are retained without execution. References, catalog and baseline are maintenance metadata. Export preserves pending edits.',
      desktop_valid: desktop.valid,
    },
    _baseline: { bindingFingerprint: bound.fingerprint, settings: clone(settings) },
  };
  return { document, hooks, desktop, visualSchemes };
}

/** Pure inspection: no editable document, preference, source or directory is created. */
export async function readConfiguration(config) {
  const file = await privateFile(config), exists = Boolean(await fs.lstat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; }));
  return { file, state: 'current', exists, instruction: exists ? 'Edit the private document, then run configuration --check and configuration --apply.' : 'Run configuration --export to create the private editing document. Reading has not created it.', document: (await currentConfiguration(config)).document };
}

function assertDocumentBinding(document, current) {
  if (!same(document.source, current.source) || !object(document._baseline) || document._baseline.bindingFingerprint !== current._baseline.bindingFingerprint) throw fail('CONFIGURATION_SOURCE_CHANGED', 'This document belongs to a different or changed source binding. Its contents have been preserved.');
  if (!object(document.settings) || !object(document._baseline.settings)) throw fail('CONFIGURATION_DOCUMENT_INVALID', 'Settings and their exported baseline must be JSON objects.');
  for (const group of ['desktop', 'preferences', 'features']) if (!object(document.settings[group]) || !object(document._baseline.settings[group])) throw fail('CONFIGURATION_DOCUMENT_INVALID', 'Each settings group and baseline group must be a JSON object.');
}

function mergeMissing(existing, fresh) {
  if (!object(existing) || !object(fresh)) return clone(existing);
  let result = { ...clone(existing) };
  for (const [key, value] of Object.entries(fresh)) result = { ...result, [key]: !Object.hasOwn(existing, key) ? clone(value) : object(existing[key]) && object(value) ? mergeMissing(existing[key], value) : clone(existing[key]) };
  return result;
}

// Setting values are opaque leaves: exporting must not inject old processor keys
// or a module's nested defaults into a pending replacement object.
function fillSettings(existing, fresh) {
  const result = { ...clone(existing), records: { ...clone(fresh.records), ...clone(existing.records) }, desktop: { ...clone(fresh.desktop), ...clone(existing.desktop) }, preferences: { ...clone(fresh.preferences), ...clone(existing.preferences) }, features: { ...clone(existing.features) } };
  for (const [id, values] of Object.entries(fresh.features)) result.features[id] = !Object.hasOwn(existing.features, id) ? clone(values) : object(existing.features[id]) ? { ...clone(values), ...clone(existing.features[id]) } : clone(existing.features[id]);
  return result;
}

/** Update untouched values, retaining pending edits and their original conflict baseline. */
function refreshDocument(existing, fresh) {
  if (!existing) return clone(fresh);
  assertDocumentBinding(existing, fresh);
  const result = mergeMissing(existing, fresh);
  result.settings = fillSettings(existing.settings, fresh.settings);
  result.reference = mergeMissing(fresh.reference, existing.reference || {});
  result.catalog = mergeMissing(fresh.catalog, existing.catalog || {});
  result.requires_setup = fresh.requires_setup;
  result.modules = { ...result.modules, errors: clone(fresh.modules.errors) };
  result._baseline = { ...clone(existing._baseline), bindingFingerprint: fresh._baseline.bindingFingerprint, settings: fillSettings(existing._baseline.settings, fresh.settings) };
  for (const group of ['desktop', 'preferences', 'records']) for (const [key, value] of Object.entries(fresh.settings[group])) {
    if (!Object.hasOwn(existing.settings[group] || {}, key) || same(existing.settings[group]?.[key], existing._baseline.settings[group]?.[key])) {
      result.settings[group][key] = clone(value); result._baseline.settings[group][key] = clone(value);
    }
  }
  for (const [id, fields] of Object.entries(fresh.settings.features)) {
    if (!object(result.settings.features[id])) continue;
    for (const [key, value] of Object.entries(fields)) if (!Object.hasOwn(existing.settings.features[id] || {}, key) || same(existing.settings.features[id]?.[key], existing._baseline.settings.features[id]?.[key])) {
      result.settings.features[id][key] = clone(value); result._baseline.settings.features[id][key] = clone(value);
    }
  }
  return result;
}

async function documentLock(config, file, operation) {
  const target = await privateFile(config, file + '.lock.json');
  await assertCollectorPath(config, target + '.recovery');
  const lock = await acquireLock(config, target, { kind: 'user-configuration', sourceId: config.sourceId });
  try { return await operation(); } finally { await lock.release(); }
}

/** Explicitly prepare/refresh the private editing document without applying it. */
export async function exportConfiguration(config) {
  const file = await privateFile(config);
  return documentLock(config, file, async () => {
    await readDocument(config, file);
    const current = await currentConfiguration(config);
    // Describing a module may be asynchronous. Retain edits saved while it ran.
    const { document: latest } = await readDocument(config, file);
    const document = refreshDocument(latest, current.document), changed = !same(latest, document);
    if (changed) await atomicJson(file, document);
    return { file, state: 'exported', changed, document };
  });
}

function consider(changes, section, key, desired, baseline, current, extra = {}) {
  if (same(desired, baseline)) return;
  if (!same(current, baseline) && !same(current, desired)) throw fail('CONFIGURATION_CONFLICT', 'A setting changed after this document was exported. Resolve the pending edit before applying it.', { conflicts: [{ section, key, ...extra }] });
  if (!same(desired, current)) changes.push({ section, key, desired: clone(desired), expected: clone(current), ...extra });
}

async function prepare(config, selected) {
  const loaded = await readDocument(config, selected);
  if (!loaded.document) throw fail('CONFIGURATION_DOCUMENT_MISSING', 'Export the private configuration before checking or applying it.');
  const current = await currentConfiguration(config), document = loaded.document;
  assertDocumentBinding(document, current.document);
  const changes = [];
  for (const key of desktopKeys) {
    if (!Object.hasOwn(document.settings.desktop, key)) throw fail('CONFIGURATION_DOCUMENT_INVALID', 'A supported desktop setting is missing; export to fill new defaults.');
    consider(changes, 'desktop', key, document.settings.desktop[key], document._baseline.settings.desktop[key], current.document.settings.desktop[key]);
  }
  if (document.settings.records !== undefined) {
    if (!object(document.settings.records)) throw fail('CONFIGURATION_DOCUMENT_INVALID', 'Records settings must be a JSON object.');
    const storedRecords = await readRecordsSettings(config);
    validateRecordsSettings({ ...storedRecords, ...document.settings.records });
    for (const key of recordsKeys) if (Object.hasOwn(document.settings.records, key)) consider(changes, 'records', key, document.settings.records[key], document._baseline.settings.records?.[key], current.document.settings.records[key]);
  }
  // Validate the complete desired known selection before any settings writer is called.
  validateDesktopSettings({ schemaVersion: 1, ...Object.fromEntries(desktopKeys.map(key => [key, document.settings.desktop[key]])) });
  const apiChange = changes.find(change => change.section === 'desktop' && change.key === 'processing' && change.desired?.backend === OPENAI_BACKEND);
  if (apiChange) {
    const api = await inspectApiCredentials({ ...config, openaiApiCredentialRevision: undefined }, apiChange.desired);
    if (!api.verified) throw fail(api.error_code, 'Set up the private credentials with processing --api-init and verify the selected model with processing --api-test.');
  }
  for (const key of Object.keys(current.document.settings.preferences)) {
    if (!Object.hasOwn(document.settings.preferences, key)) continue;
    validatePreferenceValue(key, document.settings.preferences[key]);
    consider(changes, 'preferences', key, document.settings.preferences[key], document._baseline.settings.preferences[key], current.document.settings.preferences[key]);
  }
  if (current.document.requires_setup && changes.some(change => change.section === 'preferences')) throw fail('CONFIGURATION_SETUP_REQUIRED', 'Finish source setup before applying shared or source preferences. The document has been preserved.');
  const visualScheme = changes.find(change => change.section === 'preferences' && change.key === 'visualScheme');
  if (visualScheme) requireInstalledVisualScheme(current.visualSchemes, visualScheme.desired);
  for (const error of current.document.modules.errors) if (Object.hasOwn(document.settings.features, error.id) && !same(document.settings.features[error.id], document._baseline.settings.features[error.id])) throw fail('CONFIGURATION_EXTENSION_UNAVAILABLE', 'A changed feature could not describe its private settings. Its document values have been preserved.', { feature: error.id });
  for (const [id, { hook, description }] of current.hooks) {
    const desired = document.settings.features[id];
    if (desired === undefined) continue;
    if (!object(desired)) throw fail('CONFIGURATION_DOCUMENT_INVALID', 'An installed feature\'s settings must be a JSON object.');
    const known = Object.fromEntries(Object.keys(description.fields).map(key => [key, Object.hasOwn(desired, key) ? clone(desired[key]) : clone(description.settings[key])]));
    const normalized = await hook.validate(known);
    if (!object(normalized)) throw fail('CONFIGURATION_EXTENSION_INVALID', 'A feature validator did not return normalized settings.');
    for (const key of Object.keys(description.fields)) {
      if (!Object.hasOwn(desired, key)) continue;
      if (!Object.hasOwn(normalized, key)) throw fail('CONFIGURATION_EXTENSION_INVALID', 'A feature validator omitted a known setting.');
      consider(changes, 'features', key, normalized[key], document._baseline.settings.features[id]?.[key], description.settings[key], { feature: id });
    }
  }
  return { ...loaded, current, changes };
}

const changePath = change => change.feature ? 'features.' + change.feature + '.' + change.key : change.section + '.' + change.key;
const requiresRestart = (plan, change) => Boolean(change.section === 'records' ? true : change.section === 'desktop' ? change.key !== 'browser' : change.section === 'features' ? plan.current.hooks.get(change.feature)?.description.restart_required : plan.current.document.catalog.preferences[change.key]?.restart_required);

function publicCheck(plan) {
  return { file: plan.file, state: 'valid', valid: true, changes: plan.changes.map(({ desired, expected, ...change }) => change), restart_required: plan.changes.some(change => requiresRestart(plan, change)) };
}

/** A public writer can commit more than one file before throwing. Audit actual
 * values rather than treating its missing return value as evidence of no writes. */
async function auditIncomplete(config, plan, steps, changedKeys) {
  let current, readError;
  try {
    current = await currentConfiguration(config);
    assertDocumentBinding(plan.document, current.document);
  } catch (error) { current = null; readError = error; }
  const confirmed = new Set(changedKeys), pending = [], unknown = [], groups = new Map();
  let restartRequired = steps.some(step => step.restart_required);
  for (const change of plan.changes) {
    const key = changePath(change), groupKey = change.feature ? 'features.' + change.feature : change.section;
    if (!groups.has(groupKey)) groups.set(groupKey, { section: change.section, ...(change.feature ? { feature: change.feature } : {}), changed_keys: [], pending_keys: [], unknown_keys: [], restart_required: false });
    const group = groups.get(groupKey);
    const unavailable = !current || change.feature && !current.hooks.has(change.feature);
    if (unavailable) {
      if (confirmed.has(key)) group.changed_keys.push(key);
      else { unknown.push(key); group.unknown_keys.push(key); }
      continue;
    }
    const actual = change.feature ? current.document.settings.features[change.feature]?.[change.key] : current.document.settings[change.section][change.key];
    if (same(actual, change.desired)) {
      confirmed.add(key); group.changed_keys.push(key);
      group.restart_required ||= requiresRestart(plan, change);
      restartRequired ||= group.restart_required;
    } else { pending.push(key); group.pending_keys.push(key); }
  }
  const auditedSteps = [...steps];
  for (const group of groups.values()) {
    if (steps.some(step => step.section === group.section && step.feature === group.feature)) continue;
    const state = group.unknown_keys.length ? 'unknown' : group.changed_keys.length ? group.pending_keys.length ? 'partial' : 'verified' : 'pending';
    auditedSteps.push({ ...group, state, verification: group.unknown_keys.length ? 'unavailable' : 'current_values' });
  }
  return {
    steps: auditedSteps, changed_keys: [...confirmed], pending_keys: pending, unknown_keys: unknown, restart_required: restartRequired,
    verification: { state: readError ? 'unavailable' : unknown.length ? 'partial' : 'verified', ...(readError ? { error: { code: /^[A-Z0-9_]+$/.test(readError.code || '') ? readError.code : 'CONFIGURATION_VERIFY_UNAVAILABLE' } } : {}) },
  };
}

/** Check syntax, ownership, every known value and three-way conflicts without writes. */
export async function checkConfiguration(config, { file } = {}) {
  return publicCheck(await prepare(config, file));
}

/** Existing writers retain their own locks. Partial completion is explicit and retryable. */
export async function applyConfiguration(config, { file: selected } = {}) {
  const file = await privateFile(config, selected);
  return documentLock(config, file, async () => {
    const plan = await prepare(config, file), checked = publicCheck(plan), steps = [], changedKeys = [];
    // Each store invokes this trusted callback while holding its configuration
    // lock, closing the gap between the host's preflight and the first write.
    const assertContext = async () => {
      const current = await binding(config);
      assertDocumentBinding(plan.document, { source: current.source, _baseline: { bindingFingerprint: current.fingerprint } });
    };
    try {
      const groups = [
        ...['desktop', 'preferences', 'records'].map(section => ({ section })),
        ...[...new Set(plan.changes.filter(change => change.section === 'features').map(change => change.feature))].map(feature => ({ section: 'features', feature })),
      ];
      for (const group of groups) {
        const requested = plan.changes.filter(change => change.section === group.section && (!group.feature || change.feature === group.feature));
        if (!requested.length) continue;
        // Re-read after earlier steps: public edits or another source may have changed shared values.
        const live = await currentConfiguration(config);
        assertDocumentBinding(plan.document, live.document);
        const patch = {};
        for (const change of requested) {
          const value = group.feature ? live.document.settings.features[group.feature]?.[change.key] : live.document.settings[group.section][change.key];
          consider([], change.section, change.key, change.desired, change.expected, value, group.feature ? { feature: group.feature } : {});
          if (!same(value, change.desired)) patch[change.key] = clone(change.desired);
        }
        if (!Object.keys(patch).length) continue;
        let result;
        if (group.section === 'desktop') result = await updateDesktopSettings(config, patch, { expected: Object.fromEntries(requested.map(change => [change.key, change.expected])), assertContext });
        else if (group.section === 'records') { await assertContext(); result = await configureRecordsSettings(config, patch, { expected: Object.fromEntries(requested.map(change => [change.key, change.expected])), assertContext }); }
        else if (group.section === 'preferences') result = await updateSettings(config, patch, { expected: Object.fromEntries(requested.map(change => [change.key, change.expected])), assertContext });
        else {
          const feature = live.hooks.get(group.feature);
          const known = Object.fromEntries(Object.keys(feature.description.fields).map(key => [key, clone(feature.description.settings[key])]));
          const values = await feature.hook.validate({ ...known, ...patch });
          result = await feature.hook.apply(config, values, { expected: known, assertContext });
        }
        const after = await currentConfiguration(config);
        for (const [key, desired] of Object.entries(patch)) {
          const actual = group.feature ? after.document.settings.features[group.feature]?.[key] : after.document.settings[group.section][key];
          if (!same(actual, desired)) throw fail('CONFIGURATION_APPLY_NOT_VERIFIED', 'A settings writer did not persist the requested value.');
        }
        const keys = Object.keys(patch).map(key => group.feature ? 'features.' + group.feature + '.' + key : group.section + '.' + key);
        changedKeys.push(...keys);
        steps.push({ ...group, state: 'applied', changed_keys: keys, restart_required: Boolean(result?.restart_required) });
      }
      const current = await currentConfiguration(config), latest = await readDocument(config, file);
      if (!latest.document) throw fail('CONFIGURATION_DOCUMENT_CHANGED', 'The editing document was removed during application; completed settings remain applied.');
      assertDocumentBinding(latest.document, current.document);
      // All known desired edits succeeded. Advance their baseline; retain unknown fields and notes.
      // An editor does not participate in the document lock. Preserve edits saved
      // during application as the next pending changes, based on the applied state.
      const completed = clone(latest.document);
      completed._baseline.settings = fillSettings(completed._baseline.settings, current.document.settings);
      for (const group of ['desktop', 'preferences', 'records']) for (const [key, value] of Object.entries(current.document.settings[group])) {
        if (same(completed.settings[group][key], plan.document.settings[group][key])) completed.settings[group][key] = clone(value);
        completed._baseline.settings[group][key] = clone(value);
      }
      for (const [id, fields] of Object.entries(current.document.settings.features)) {
        if (!object(completed.settings.features[id])) {
          if (Object.hasOwn(completed.settings.features, id)) continue;
          completed.settings.features[id] = {};
        }
        if (!object(completed._baseline.settings.features[id])) completed._baseline.settings.features[id] = {};
        for (const key of Object.keys(current.hooks.get(id).description.fields)) {
          const value = fields[key];
          if (same(completed.settings.features[id][key], plan.document.settings.features[id]?.[key])) completed.settings.features[id][key] = clone(value);
          completed._baseline.settings.features[id][key] = clone(value);
        }
      }
      const document = refreshDocument(completed, current.document);
      if (!same(latest.document, document)) await atomicJson(file, document);
      return { file, state: 'applied', applied: true, steps, changed_keys: changedKeys, restart_required: checked.restart_required || steps.some(step => step.restart_required), document };
    } catch (error) {
      // Do not replace the editing document after a failed step. A retry recognizes already-applied values.
      const audited = await auditIncomplete(config, plan, steps, changedKeys);
      return { file, state: 'incomplete', applied: false, ...audited, error: { code: /^[A-Z0-9_]+$/.test(error.code || '') ? error.code : 'CONFIGURATION_APPLY_FAILED', category: error.category || 'configuration' } };
    }
  });
}
