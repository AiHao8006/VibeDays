import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { acquireLock, scriptsRoot, atomicJson, readJson } from '../core/common.mjs';
import { getFeatures } from '../core/extensions.mjs';
import { readSettings, updateSettings } from '../core/settings.mjs';
import { beginOptionalFeatureSetup, optionalFeatureSetup, recordOptionalFeatureOpen, configureOptionalFeatures } from '../app/onboarding-features.mjs';
import { runOnboardingCommand } from '../app/onboarding.mjs';

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'onboarding-features-'));
  t.after(async () => { assert.ok(root.startsWith(parent + path.sep)); await fs.rm(root, { recursive: true, force: true }); });
  const localRoot = path.join(root, 'AIdiaryScripts', '.local');
  const config = { workspaceRoot: root, scriptsRoot: path.join(root, 'AIdiaryScripts'), localRoot, runtimeRoot: localRoot, dataRoot: path.join(root, 'AIdiaryData'), configFile: path.join(localRoot, 'config.json'), sourceId: 'codex-synthetic-features', sourceKind: 'codex', writerId: 'writer-synthetic-features', uiLanguage: 'zh', viewer: false };
  await fs.mkdir(config.dataRoot, { recursive: true });
  await atomicJson(config.configFile, { sourceId: config.sourceId, sourceKind: config.sourceKind, writerId: config.writerId, uiLanguage: 'zh' });
  const calls = [], control = { failure: null, offline: false };
  config.featureModules = getFeatures().map(feature => ({ ...feature, id: feature.id === 'heartbeat' ? 'independent-feature' : feature.id, onboarding: { ...feature.onboarding, async initialize({ config: current }) {
    const fresh = await readSettings(current);
    assert.equal(fresh.settings[feature.enabledSetting], true, 'initialization must follow a verified persisted enable');
    calls.push('initialize:' + feature.id);
    if (control.failure === feature.id) throw Object.assign(new Error('Synthetic initialization failure'), { code: 'SYNTHETIC_FEATURE_FAILED' });
    await atomicJson(path.join(config.dataRoot, 'features', feature.id, 'synthetic.json'), { synthetic: true });
    return { state: 'completed', coverage: 'partial', synthetic: true };
  } } }));
  const dependencies = { sync: async current => {
    calls.push('sync');
    assert.equal((await readSettings(current)).settings.todoEnabled, false, 'declined features must retain their explicit off choice');
    return control.offline ? { state: 'offline', code: 'SYNC_OFFLINE', pending: true } : { state: 'synced', pending: false, revision: 'synthetic-feature-upload' };
  } };
  const open = () => recordOptionalFeatureOpen(config, { ready: true, browser_requested: true, url: 'http://127.0.0.1:4318/' });
  return { root, config, calls, control, dependencies, open };
}

test('feature follow-up waits for the first successful browser request and preserves rendering limits', async t => {
  const f = await fixture(t);
  assert.equal(await optionalFeatureSetup(f.config), null, 'legacy sources do not acquire new onboarding implicitly');
  await beginOptionalFeatureSetup(f.config);
  assert.equal((await optionalFeatureSetup(f.config)).optional_features.prompt_now, false);
  await recordOptionalFeatureOpen(f.config, { ready: true, browser_requested: false, browser_error: 'synthetic browser failure' });
  assert.equal((await optionalFeatureSetup(f.config)).optional_features.state, 'awaiting_first_open');
  const premature = await configureOptionalFeatures(f.config, { milestones: true }, f.dependencies);
  assert.equal(premature.state, 'awaiting_first_open');
  assert.equal((await readSettings(f.config)).settings.milestonesEnabled, false);
  const opened = await f.open();
  assert.equal(opened.optional_features.prompt_now, true);
  assert.equal(opened.optional_features.questions.length, f.config.featureModules.length);
  assert.equal(opened.optional_features.browser_rendered, false);
  assert.equal(opened.optional_features.first_browser_request.rendered, false);
  assert.ok(opened.optional_features.questions.some(row => row.id === 'independent-feature' && row.model_may_run === false));
  assert.ok(opened.optional_features.questions.some(row => row.id === 'companion' && row.enabled === false && row.model_may_run === false), 'the companion is offered as an explicit opt-in and starts disabled');
  assert.deepEqual(f.calls, [], 'offering feature choices must not load their execution or synchronize');
});

test('selected features immediately initialize, synchronize and return the updated complete menu', async t => {
  const f = await fixture(t);
  await beginOptionalFeatureSetup(f.config); await f.open();
  const result = await configureOptionalFeatures(f.config, { 'independent-feature': true, milestones: true, todo: false, companion: false }, f.dependencies);
  assert.equal(result.state, 'completed');
  assert.equal(result.verified, true);
  assert.deepEqual(f.calls, ['initialize:heartbeat', 'initialize:milestones', 'sync']);
  assert.equal(result.optional_features.synchronization.revision, 'synthetic-feature-upload');
  assert.equal(result.optional_features.initialized.milestones.coverage, 'partial');
  assert.equal(result.optional_features.page_update.mechanism, 'automatic_preferences_and_feature_poll');
  assert.equal(result.optional_features.page_update.browser_rendered, false);
  assert.equal(result.optional_features.questions.length, 0);
  assert.ok(result.capabilities.some(row => row.action === 'heartbeat-disable'));
  assert.ok(result.capabilities.some(row => row.action === 'milestones-disable'));
  assert.ok(result.capabilities.some(row => row.action === 'todo-enable'));
  assert.ok(result.capabilities.some(row => row.action === 'companion-enable'));
  assert.equal((await readSettings(f.config)).settings.companionEnabled, false);
  assert.deepEqual(result.capabilities.slice(0, 7).map(row => row.number), [1, 2, 3, 4, 5, 6, 7]);
});

test('feature initialization failures retain accepted choices and skip successful work on resume', async t => {
  const f = await fixture(t);
  await beginOptionalFeatureSetup(f.config); await f.open();
  f.control.failure = 'milestones';
  const failed = await configureOptionalFeatures(f.config, { 'independent-feature': true, milestones: true, todo: false, companion: false }, f.dependencies);
  assert.equal(failed.state, 'action_required');
  assert.equal(failed.optional_features.error, 'SYNTHETIC_FEATURE_FAILED');
  assert.equal(failed.optional_features.choices.milestones, true);
  assert.equal(failed.optional_features.initialized['independent-feature'].state, 'completed');
  assert.ok(!f.calls.includes('sync'));
  f.control.failure = null;
  const completed = await configureOptionalFeatures(f.config, null, f.dependencies);
  assert.equal(completed.state, 'completed');
  assert.deepEqual(f.calls, ['initialize:heartbeat', 'initialize:milestones', 'initialize:milestones', 'sync']);
});

test('an offline feature upload stays resumable without repeating model initialization', async t => {
  const f = await fixture(t);
  await beginOptionalFeatureSetup(f.config); await f.open();
  f.control.offline = true;
  const failed = await configureOptionalFeatures(f.config, { 'independent-feature': false, milestones: true, todo: false, companion: false }, f.dependencies);
  assert.equal(failed.state, 'action_required');
  assert.equal(failed.optional_features.error, 'SYNC_OFFLINE');
  assert.equal(failed.verified, false);
  f.control.offline = false;
  const completed = await configureOptionalFeatures(f.config, null, f.dependencies);
  assert.equal(completed.state, 'completed');
  assert.deepEqual(f.calls, ['initialize:milestones', 'sync', 'sync']);
});

test('partial replies leave unchosen features off and preserve their pending questions', async t => {
  const f = await fixture(t);
  await beginOptionalFeatureSetup(f.config); await f.open();
  const result = await configureOptionalFeatures(f.config, { 'independent-feature': true }, f.dependencies);
  assert.equal(result.state, 'awaiting_choices');
  assert.deepEqual(result.optional_features.questions.map(row => row.id).sort(), ['companion', 'milestones', 'todo']);
  assert.equal((await readSettings(f.config)).settings.milestonesEnabled, false);
  assert.equal((await readSettings(f.config)).settings.companionEnabled, false);
  assert.equal(Object.hasOwn(result.optional_features.choices, 'companion'), false, 'an unanswered companion choice remains pending');
  assert.deepEqual(f.calls, ['initialize:heartbeat', 'sync']);
});

test('invalid choices are rejected before preferences or initialization change', async t => {
  const f = await fixture(t);
  await beginOptionalFeatureSetup(f.config); await f.open();
  const before = await readSettings(f.config);
  for (const choices of [[], { missing: true }, { milestones: 'yes' }]) await assert.rejects(configureOptionalFeatures(f.config, choices, f.dependencies), { code: 'ONBOARDING_FEATURE_CHOICES_INVALID' });
  assert.deepEqual(await readSettings(f.config), before);
  assert.deepEqual(f.calls, []);
  assert.equal(await readJson(path.join(f.config.runtimeRoot, 'collector.lock')), null);
});

test('public feature setup selects the requested source and rejects ambiguous or foreign choices', async t => {
  const f = await fixture(t);
  await beginOptionalFeatureSetup(f.config); await f.open();
  await atomicJson(path.join(f.config.scriptsRoot, '.local', 'onboarding', 'state.json'), { schema_version: 1, bindings: { one: { source_id: f.config.sourceId, kind: 'codex' }, two: { source_id: 'cursor-other', kind: 'cursor' } } });
  const deps = { ...f.dependencies, roots: { workspaceRoot: f.root, scriptsRoot: f.config.scriptsRoot }, loadConfig: async ({ sourceId }) => { assert.equal(sourceId, f.config.sourceId); return f.config; } };
  await assert.rejects(runOnboardingCommand(['features'], deps), { code: 'ONBOARDING_SOURCE_REQUIRED' });
  await assert.rejects(runOnboardingCommand(['features', '--source', 'missing'], deps), { code: 'ONBOARDING_SOURCE_REQUIRED' });
  await assert.rejects(runOnboardingCommand(['features', '--source', f.config.sourceId, '--set', 'invalid JSON'], deps), { code: 'ONBOARDING_FEATURE_CHOICES_INVALID' });
  const result = await runOnboardingCommand(['features', '--source', f.config.sourceId, '--set', '{"independent-feature":true,"milestones":false,"todo":false,"companion":false}'], deps);
  assert.equal(result.state, 'completed');
  assert.deepEqual(f.calls, ['initialize:heartbeat', 'sync']);
  await runOnboardingCommand(['features', '--source', f.config.sourceId], deps);
  assert.deepEqual(f.calls, ['initialize:heartbeat', 'sync'], 'reading completed onboarding does not repeat initialization');
});

test('missing feature completion evidence never establishes initialized or synchronized', async t => {
  const f = await fixture(t);
  await beginOptionalFeatureSetup(f.config); await f.open();
  f.config.featureModules.find(feature => feature.id === 'milestones').onboarding.initialize = async () => undefined;
  const result = await configureOptionalFeatures(f.config, { 'independent-feature': false, milestones: true, todo: false, companion: false }, f.dependencies);
  assert.equal(result.state, 'action_required');
  assert.equal(result.optional_features.error, 'ONBOARDING_FEATURE_INITIALIZATION_INCOMPLETE');
  assert.equal(result.optional_features.initialized.milestones, undefined);
  assert.equal(result.optional_features.prompt_now, false);
  assert.deepEqual(f.calls, []);
});

test('an interrupted initializing checkpoint resumes saved choices and does not repeat completed feature work', async t => {
  const f = await fixture(t);
  await beginOptionalFeatureSetup(f.config); await f.open();
  f.control.offline = true;
  await configureOptionalFeatures(f.config, { 'independent-feature': true, milestones: true, todo: false, companion: false }, f.dependencies);
  const file = path.join(f.config.scriptsRoot, '.local', 'onboarding', 'features', f.config.sourceId + '.json');
  const checkpoint = await readJson(file);
  checkpoint.state = 'initializing'; delete checkpoint.error; delete checkpoint.initialized.milestones;
  await atomicJson(file, checkpoint);
  const pending = await optionalFeatureSetup(f.config);
  assert.match(pending.optional_features.next, /resume the saved choices/);
  assert.equal(pending.optional_features.prompt_now, false);
  f.calls.length = 0; f.control.offline = false;
  const completed = await configureOptionalFeatures(f.config, null, f.dependencies);
  assert.equal(completed.state, 'completed');
  assert.deepEqual(f.calls, ['initialize:milestones', 'sync']);
});

test('opening the diary during feature initialization preserves the successful browser result', async t => {
  const f = await fixture(t);
  await beginOptionalFeatureSetup(f.config); await f.open();
  const file = path.join(f.config.scriptsRoot, '.local', 'onboarding', 'features', f.config.sourceId + '.json');
  const checkpoint = await readJson(file); checkpoint.state = 'initializing';
  await atomicJson(file, checkpoint);
  const lock = await acquireLock(f.config, file + '.lock', { kind: 'synthetic-feature-initialization' });
  try {
    const opened = await f.open();
    assert.equal(opened.ready, true);
    assert.equal(opened.browser_requested, true);
    assert.equal(opened.optional_features.state, 'initializing');
  } finally { await lock.release(); }
});

test('a preference changed during upload is reported with the actual fresh menu', async t => {
  const f = await fixture(t);
  await beginOptionalFeatureSetup(f.config); await f.open();
  const result = await configureOptionalFeatures(f.config, { 'independent-feature': false, milestones: true, todo: false, companion: false }, { sync: async current => {
    await updateSettings(current, { milestonesEnabled: false });
    return { state: 'synced', pending: false, revision: 'synthetic-concurrent-preference' };
  } });
  assert.equal(result.state, 'action_required');
  assert.equal(result.optional_features.error, 'ONBOARDING_FEATURE_SETTINGS_CHANGED');
  assert.equal(result.verified, false);
  assert.ok(result.capabilities.some(row => row.action === 'milestones-enable'));
  assert.equal(result.optional_features.page_update, undefined);
});

test('desktop feature choices and interrupted initialization are handed to the tray, while question reads stay local', async t => {
  const f = await fixture(t), dispatched = [];
  await beginOptionalFeatureSetup(f.config); await f.open();
  await atomicJson(path.join(f.config.scriptsRoot, '.local', 'onboarding', 'state.json'), { schema_version: 1, bindings: { one: { source_id: f.config.sourceId, kind: 'codex' } } });
  const deps = { ...f.dependencies, roots: { workspaceRoot: f.root, scriptsRoot: f.config.scriptsRoot }, loadConfig: async () => f.config, desktopWork: async (config, action, options) => { dispatched.push({ source: config.sourceId, action, options }); return { state: 'owned' }; } };
  const questions = await runOnboardingCommand(['features', '--source', f.config.sourceId], deps);
  assert.equal(questions.state, 'awaiting_choices'); assert.deepEqual(dispatched, []);
  assert.equal((await runOnboardingCommand(['features', '--source', f.config.sourceId, '--set', '{"milestones":true}'], deps)).state, 'owned');
  assert.deepEqual(dispatched[0], { source: f.config.sourceId, action: 'feature-setup', options: { featureChoices: { milestones: true } } });
  const file = path.join(f.config.scriptsRoot, '.local', 'onboarding', 'features', f.config.sourceId + '.json');
  const saved = await readJson(file); saved.state = 'action_required'; await atomicJson(file, saved);
  await runOnboardingCommand(['features', '--source', f.config.sourceId], deps);
  assert.deepEqual(dispatched[1].options, { featureChoices: null });
  assert.deepEqual(f.calls, [], 'the configuring Agent must not initialize a feature or synchronize itself');
});
