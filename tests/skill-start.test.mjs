import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { startSkill, skillBehaviorOptions } from '../app/skill-start.mjs';
import { agentMenu, resolveMenuChoice } from '../app/agent.mjs';
import { readSettings, updateSettings } from '../core/settings.mjs';
import { mergePreferencesDocuments, readPreferencesDocument, validatePreferencesDocument } from '../core/preferences.mjs';
import { SKILL_BEHAVIORS, effectiveSkillBehavior } from '../shared/skill-behavior.mjs';
import { fixture } from './helpers/settings.mjs';
import { copyRuntimeInstall } from './helpers/install.mjs';
import { inspectOnboarding } from '../app/onboarding.mjs';
import { git as fixtureGit } from './helpers/onboarding-repository.mjs';
import { loadConfig, modelExecution, modelSettings } from '../core/common.mjs';

const complete = () => ({ data_action: { state: 'completed', action: 'refresh' }, sync: { state: 'synced', pending: false }, integration: { usable: true } });
function harness(behavior) {
  const calls = [];
  const config = { sourceId: 'test-source', writerId: 'test-writer', uiLanguage: 'zh', featureModules: [], ...(behavior ? { skillDefaultBehavior: behavior } : {}) };
  return { calls, config, dependencies: {
    inspect: async () => ({ state: 'ready', source_id: config.sourceId }),
    load: async options => { calls.push(['load', options.viewer === true]); return { ...config, viewer: Boolean(options.viewer) }; },
    refresh: async value => { assert.equal(value.viewer, false); calls.push(['refresh']); },
    status: async () => { calls.push(['status']); return complete(); },
    sync: async value => { assert.equal(value.viewer, false); calls.push(['sync']); return { state: 'synced', pending: false }; },
    serviceScope: async () => ({ fingerprint: 'a'.repeat(64), remote: null }),
    open: async (value, options) => { assert.equal(value.viewer, false); calls.push(['open', options.openBrowser]); return { ready: true, browser_requested: options.openBrowser, ...(options.frontendAction ? { frontend_action: { state: 'pending', action: options.frontendAction } } : {}) }; },
  } };
}

test('bare skill hands synchronization to the browser and returns the complete menu without foreground data work', async () => {
  const h = harness(), result = await startSkill({}, h.dependencies);
  assert.equal(result.behavior, 'refresh-open');
  assert.equal(result.state, 'handed_off');
  assert.deepEqual(result.completed_actions, ['open']);
  assert.deepEqual(result.pending_actions, ['refresh']);
  assert.deepEqual(result.handoff, { action: 'refresh', owner: 'frontend', state: 'handed_off', wait_for_completion: false });
  assert.deepEqual(h.calls.filter(([name]) => name !== 'load'), [['open', true]]);
  assert.deepEqual(result.capabilities.slice(0, 7).map(row => row.action), ['open', 'read', 'push', 'refresh', 'status', 'settings', 'sync']);
  assert.ok(result.capabilities.some(row => row.action === 'skill-behavior'));
  assert.ok(result.capabilities.some(row => row.action === 'update-scripts'));
});

test('legacy open preferences use ordinary synchronization and failures never open a read-only fallback', async () => {
  const h = harness('open'), result = await startSkill({}, h.dependencies);
  assert.equal(result.behavior, 'refresh-open'); assert.equal(result.state, 'handed_off');
  assert.deepEqual(result.pending_actions, ['refresh']);
  assert.equal(result.handoff.owner, 'frontend'); assert.equal(result.handoff.wait_for_completion, false);
  const failed = harness('open'), modes = [];
  failed.dependencies.open = async (config, options) => { modes.push([config.viewer, options.localOnly]); throw new Error('Ordinary service is unavailable'); };
  const failure = await startSkill({}, failed.dependencies);
  assert.equal(failure.state, 'partial'); assert.deepEqual(failure.failed_actions, ['open']);
  assert.deepEqual(modes, [[false, undefined]]);
  assert.ok(failed.calls.every(([name]) => name === 'load'));
});

test('all saved choices execute only their specified actions and honor --no-open', async () => {
  const expected = { 'refresh-open': ['open'], refresh: ['refresh', 'status'], open: ['open'], 'sync-open': ['open'], menu: [] };
  for (const row of SKILL_BEHAVIORS) {
    const h = harness(row.id), result = await startSkill({ noOpen: true }, h.dependencies);
    assert.equal(result.behavior, effectiveSkillBehavior(row.id));
    assert.deepEqual(h.calls.filter(([name]) => name !== 'load').map(([name]) => name), expected[row.id]);
    if (expected[row.id].includes('open')) assert.equal(result.diary.browser_requested, false);
    if (['refresh-open', 'sync-open', 'open'].includes(row.id)) { assert.equal(result.state, 'pending'); assert.equal(result.handoff.state, 'deferred'); assert.equal(result.diary.frontend_action, undefined); }
  }
});

test('startup preview loads read-only and never dispatches data or browser actions', async () => {
  for (const behavior of SKILL_BEHAVIORS.map(row => row.id)) {
    const h = harness(behavior), plan = { state: 'planned', read_only: true, source_id: h.config.sourceId, behavior, plan_id: 'a'.repeat(64) };
    h.dependencies.load = async options => { h.calls.push(['load', options.viewer, options.readOnly]); return { ...h.config, viewer: options.viewer }; };
    h.dependencies.plan = async (config, options) => { assert.equal(config.viewer, true); assert.equal(options.noOpen, false); return plan; };
    assert.deepEqual(await startSkill({ plan: true }, h.dependencies), plan);
    assert.deepEqual(h.calls, [['load', true, true]]);
  }
});

test('a changed startup fingerprint stops before data work, including a change during writable reload', async () => {
  for (const changeOnReload of [false, true]) {
    const h = harness();
    h.dependencies.plan = async config => ({ plan_id: changeOnReload && config.viewer ? 'a'.repeat(64) : 'b'.repeat(64) });
    await assert.rejects(startSkill({ planId: 'a'.repeat(64) }, h.dependencies), { code: 'SKILL_PLAN_CHANGED' });
    assert.ok(h.calls.every(([name]) => name === 'load'));
  }
});

test('a matching startup fingerprint verifies the plan before frontend handoff', async () => {
  const h = harness();
  h.dependencies.plan = async () => ({ plan_id: 'a'.repeat(64) });
  const result = await startSkill({ planId: 'a'.repeat(64) }, h.dependencies);
  assert.equal(result.plan_verified, true); assert.equal(result.plan_id, 'a'.repeat(64));
  assert.deepEqual(h.calls.filter(([name]) => name !== 'load'), [['open', true]]);
});

test('a startup plan change found by an action remains fail-fast before other data work', async () => {
  const h = harness();
  h.dependencies.open = async () => { throw Object.assign(new Error('fixture plan changed'), { code: 'SKILL_PLAN_CHANGED' }); };
  await assert.rejects(startSkill({}, h.dependencies), { code: 'SKILL_PLAN_CHANGED' });
  assert.equal(h.calls.some(([name]) => name === 'refresh'), false);
});

test('the frontend handoff retains verified configuration when opening changes saved preferences', async () => {
  const h = harness(); let changed = false;
  h.dependencies.load = async options => ({ ...h.config, viewer: Boolean(options.viewer), dataRemote: changed ? 'changed-target' : 'verified-target' });
  h.dependencies.plan = async config => ({ plan_id: (config.dataRemote === 'verified-target' ? 'a' : 'b').repeat(64) });
  h.dependencies.refresh = async config => { assert.equal(config.dataRemote, 'verified-target'); };
  h.dependencies.open = async (config, options) => { assert.equal(config.dataRemote, 'verified-target'); assert.equal(options.frontendAction, 'refresh'); changed = true; return { ready: true, browser_requested: true, frontend_action: { state: 'pending', action: 'refresh' } }; };
  const result = await startSkill({ planId: 'a'.repeat(64) }, h.dependencies);
  assert.equal(result.state, 'handed_off'); assert.deepEqual(result.completed_actions, ['open']);
});

test('first, interrupted, empty, and ambiguous setup do not load config, open or synchronize', async () => {
  for (const setup of [
    { state: 'not_configured', existing_sources: [] },
    { state: 'configured_empty', source_id: 'pending' },
    { state: 'action_required', source_id: 'pending', existing_sources: [{ source_id: 'pending' }] },
    { state: 'awaiting_agent_result', source_id: 'pending' },
    { state: 'running', source_id: 'pending' },
    { state: 'not_configured', existing_sources: [{ source_id: 'one' }, { source_id: 'two' }] },
  ]) {
    const h = harness(); h.dependencies.inspect = async input => { assert.deepEqual(input, { kind: 'cursor' }); return setup; };
    assert.equal((await startSkill({ kind: 'cursor' }, h.dependencies)).state, 'onboarding_required');
    assert.deepEqual(h.calls, []);
  }
});

test('legacy configured source runs ordinary workflow but partial identity still needs setup', async () => {
  const h = harness('menu');
  h.dependencies.inspect = async () => ({ state: 'not_configured', existing_sources: [{ source_id: h.config.sourceId }] });
  assert.equal((await startSkill({}, h.dependencies)).state, 'completed');
  delete h.config.writerId;
  assert.equal((await startSkill({}, h.dependencies)).state, 'onboarding_required');
  assert.ok(h.calls.every(([name]) => name === 'load'));
});

test('a source identity without its first repository binding keeps the real setup guide', async t => {
  const f = await fixture(t), h = harness();
  const recordRoot = path.join(f.root, 'synthetic-history');
  await fs.writeFile(f.config.configFile, JSON.stringify({ sourceId: f.config.sourceId, sourceKind: 'codex', writerId: 'created-identity', recordRoot }));
  const onboarding = { roots: { workspaceRoot: f.root, scriptsRoot: f.config.scriptsRoot }, userHome: path.join(f.root, 'synthetic-user'), findCodexExecutable: async () => null };
  const result = await startSkill({ kind: 'codex' }, { ...h.dependencies, inspect: inspectOnboarding, onboarding });
  assert.equal(result.state, 'onboarding_required'); assert.equal(result.setup.state, 'not_configured');
  assert.equal(result.setup.existing_sources[0].source_id, f.config.sourceId); assert.deepEqual(result.setup.required_choices, ['repository']);
  assert.deepEqual(h.calls, []);
  assert.equal(await fs.stat(path.join(f.config.localRoot, 'onboarding')).catch(() => null), null);
});

test('legacy checkout origin preserves identity without treating a missing processor as automatic model consent', async t => {
  const f = await fixture(t), h = harness();
  const remote = 'https://github.com/synthetic-skill-test/existing-diary.git';
  const recordRoot = path.join(f.root, 'synthetic-history');
  const original = JSON.stringify({ sourceId: f.config.sourceId, sourceKind: 'codex', writerId: 'original-writer', recordRoot });
  await fs.writeFile(f.config.configFile, original);
  const globalConfig = path.join(f.root, 'git-global.config');
  await fs.writeFile(globalConfig, '');
  await fixtureGit(f.config.dataRoot, ['init', '--initial-branch=main'], f.root);
  await fixtureGit(f.config.dataRoot, ['remote', 'add', 'origin', remote], f.root);
  const onboarding = { roots: { workspaceRoot: f.root, scriptsRoot: f.config.scriptsRoot }, userHome: path.join(f.root, 'synthetic-user'), findCodexExecutable: async () => null };
  const previous = Object.fromEntries(['GIT_TEST_ASSUME_DIFFERENT_OWNER', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'].map(key => [key, process.env[key]]));
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  Object.assign(process.env, { GIT_TEST_ASSUME_DIFFERENT_OWNER: '1', GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1' });
  const inspected = await inspectOnboarding({ kind: 'codex' }, onboarding);
  assert.deepEqual(inspected.required_choices, []);
  const result = await startSkill({ kind: 'codex' }, { ...h.dependencies, inspect: inspectOnboarding, onboarding,
    load: input => loadConfig(input),
    refresh: async config => {
      assert.equal(config.sourceId, f.config.sourceId); assert.equal(config.writerId, 'original-writer');
      assert.equal(modelExecution(config).backend, 'codex-cli');
      assert.equal(modelSettings(config).model, 'gpt-6-luna'); assert.equal(modelSettings(config).reasoning, 'high');
      assert.equal(config.historyScope, null); h.calls.push(['refresh']);
    },
  });
  assert.equal(result.state, 'completed'); assert.equal(result.source_id, f.config.sourceId);
  assert.deepEqual(result.completed_actions, ['open']);
  assert.deepEqual(result.pending_actions, []); assert.equal(result.automatic_refresh.state, 'disabled');
  assert.deepEqual(h.calls, [['open', true]]);
  assert.equal(await fs.readFile(f.config.configFile, 'utf8'), original);
  assert.equal(await fs.readFile(globalConfig, 'utf8'), '');
  assert.equal(await fs.stat(path.join(f.config.localRoot, 'onboarding')).catch(() => null), null);
});

test('explicit source cannot execute a different ready binding sharing the same record root', async t => {
  const f = await fixture(t), h = harness(), requested = 'codex-requested';
  const recordRoot = path.join(f.root, 'synthetic-history'), dataRemote = 'https://github.com/synthetic-skill-test/diary-data.git';
  await fs.writeFile(f.config.configFile, JSON.stringify({ sourceId: f.config.sourceId, sourceKind: 'codex', writerId: 'bound-writer', recordRoot, dataRemote }));
  await fs.writeFile(path.join(f.config.localRoot, 'profiles', requested + '.json'), JSON.stringify({ sourceId: requested, sourceKind: 'codex', writerId: 'requested-writer', recordRoot, dataRemote }));
  const onboarding = { roots: { workspaceRoot: f.root, scriptsRoot: f.config.scriptsRoot }, userHome: path.join(f.root, 'synthetic-user'), findCodexExecutable: async () => null };
  const initial = await inspectOnboarding({ kind: 'codex', source: requested }, onboarding);
  const stateFile = path.join(f.config.localRoot, 'onboarding', 'state.json'); await fs.mkdir(path.dirname(stateFile), { recursive: true });
  const state = JSON.stringify({ schema_version: 1, bindings: { [initial.binding_key]: { state: 'ready', source_id: f.config.sourceId, remote: dataRemote } } });
  await fs.writeFile(stateFile, state);
  const actual = await inspectOnboarding({ kind: 'codex', source: requested }, onboarding);
  assert.equal(actual.state, 'ready'); assert.equal(actual.source_id, f.config.sourceId); assert.equal(actual.existing_sources.length, 2);
  const result = await startSkill({ kind: 'codex', source: requested }, { ...h.dependencies, inspect: inspectOnboarding, onboarding });
  assert.equal(result.state, 'onboarding_required'); assert.equal(result.code, 'ONBOARDING_SOURCE_MISMATCH');
  assert.equal(result.source_id, requested); assert.equal(result.bound_source_id, f.config.sourceId); assert.deepEqual(h.calls, []);
  assert.equal(await fs.readFile(stateFile, 'utf8'), state);
});

test('the explicit foreground refresh choice still verifies completion and never retries model work', async () => {
  const failed = harness('refresh');
  failed.dependencies.refresh = async () => { failed.calls.push(['refresh']); throw new Error('fixture failure'); };
  const failedResult = await startSkill({}, failed.dependencies);
  assert.equal(failedResult.state, 'partial'); assert.deepEqual(failedResult.completed_actions, []);
  assert.deepEqual(failedResult.failed_actions, ['refresh']); assert.match(failedResult.errors[0].message, /fixture failure/);
  assert.deepEqual(failed.calls.filter(([name]) => name !== 'load'), [['refresh']]);
  for (const bad of [
    { ...complete(), sync: { state: 'offline', pending: false } },
    { ...complete(), sync: { state: 'synced', pending: true } },
    { ...complete(), integration: { usable: false } },
    { ...complete(), data_action: { state: 'running', action: 'refresh' } },
    { ...complete(), data_action: { state: 'completed', action: 'push' } },
  ]) {
    const h = harness('refresh'); h.dependencies.status = async () => bad;
    const result = await startSkill({}, h.dependencies);
    assert.equal(result.state, 'partial'); assert.deepEqual(result.completed_actions, []);
    assert.deepEqual(result.failed_actions, ['refresh']); assert.deepEqual(result.synchronization, bad);
    assert.equal(h.calls.filter(([name]) => name === 'refresh').length, 1);
    assert.equal(h.calls.some(([name]) => name === 'open'), false);
    assert.ok(result.capabilities.some(row => row.action === 'refresh'));
  }
});

test('browser and service failures preserve pending frontend work without switching to foreground synchronization', async () => {
  for (const behavior of ['refresh-open', 'sync-open']) {
    for (const launchFailure of ['service', 'browser']) {
      const h = harness(behavior);
      h.dependencies.open = async () => {
        h.calls.push(['open']);
        if (launchFailure === 'service') throw Object.assign(new Error('fixture service denied'), { code: 'EACCES' });
        return { ready: true, browser_requested: false, browser_error: 'fixture browser denied', url: 'http://127.0.0.1:3030/' };
      };
      const result = await startSkill({}, h.dependencies);
      assert.equal(result.state, 'partial'); assert.deepEqual(result.failed_actions, ['open']);
      assert.deepEqual(result.completed_actions, []);
      assert.deepEqual(result.pending_actions, [behavior === 'refresh-open' ? 'refresh' : 'sync']);
      assert.equal(h.calls.some(([name]) => ['refresh', 'sync', 'status'].includes(name)), false);
      assert.ok(result.capabilities.some(row => row.action === 'open'));
      if (launchFailure === 'browser') { assert.equal(result.diary.ready, true); assert.match(result.diary.url, /^http:/); assert.equal(result.errors[0].code, 'SKILL_BROWSER_OPEN_FAILED'); }
    }
  }
});

test('a blocked browser does not dispatch synchronization and still returns the menu', async () => {
  const h = harness('sync-open');
  h.dependencies.open = async () => { throw new Error('fixture browser blocked'); };
  h.dependencies.sync = async () => { throw Object.assign(new Error('fixture network denied'), { code: 'SYNC_OFFLINE', category: 'network' }); };
  const result = await startSkill({}, h.dependencies);
  assert.equal(result.state, 'partial'); assert.deepEqual(result.completed_actions, []);
  assert.deepEqual(result.failed_actions, ['open']);
  assert.deepEqual(result.errors.map(row => row.message), ['fixture browser blocked']);
  assert.deepEqual(result.pending_actions, ['sync']);
  assert.equal(result.capabilities[0].action, 'open');
});

test('opening a page without a registered frontend action is reported as partial handoff', async () => {
  for (const frontend_action of [undefined, { state: 'failed', action: 'refresh' }]) {
    const h = harness();
    h.dependencies.open = async () => ({ ready: true, browser_requested: true, frontend_action });
    const result = await startSkill({}, h.dependencies);
    assert.equal(result.state, 'partial'); assert.equal(result.errors[0].code, 'SKILL_HANDOFF_INCOMPLETE');
    assert.deepEqual(result.completed_actions, ['open']); assert.deepEqual(result.failed_actions, ['handoff']);
    assert.deepEqual(result.pending_actions, ['refresh']);
    assert.equal(result.synchronization, undefined);
    assert.equal(h.calls.some(([name]) => ['refresh', 'sync', 'status'].includes(name)), false);
  }
});

test('the open stage hands off to an actionable frontend and obsolete foreground data stages are rejected', async () => {
  for (const behavior of ['refresh-open', 'sync-open']) {
    const h = harness(behavior), planId = 'a'.repeat(64);
    h.dependencies.plan = async () => ({ plan_id: planId });
    h.dependencies.serviceScope = async () => ({ fingerprint: 'b'.repeat(64) });
    h.dependencies.open = async (_config, options) => { assert.equal(options.localOnly, undefined); assert.equal(options.expectedScope, 'b'.repeat(64)); assert.equal(options.frontendAction, behavior === 'refresh-open' ? 'refresh' : 'sync'); h.calls.push(['open']); return { ready: true, browser_requested: true, frontend_action: { state: 'pending', action: options.frontendAction } }; };
    const opened = await startSkill({ planId, stage: 'open' }, h.dependencies);
    assert.equal(opened.state, 'handed_off'); assert.equal(opened.stage, 'open'); assert.equal(opened.plan_verified, true);
    assert.deepEqual(opened.completed_actions, ['open']); assert.deepEqual(opened.pending_actions, [behavior === 'refresh-open' ? 'refresh' : 'sync']);
    assert.deepEqual(h.calls.filter(([name]) => name !== 'load'), [['open']]);
    h.calls.length = 0;
    await assert.rejects(startSkill({ planId, stage: 'data' }, h.dependencies), { code: 'SKILL_FRONTEND_REQUIRED' });
    assert.ok(h.calls.every(([name]) => name === 'load'));
  }
});

test('separate stages need an unchanged reviewed plan and retain saved behavior and --no-open', async () => {
  const invalid = harness();
  await assert.rejects(startSkill({ stage: 'unknown' }, invalid.dependencies), { code: 'SKILL_STAGE_INVALID' });
  await assert.rejects(startSkill({ stage: 'open' }, invalid.dependencies), { code: 'SKILL_STAGE_PLAN_REQUIRED' });
  assert.deepEqual(invalid.calls, []);
  const planId = 'a'.repeat(64);
  for (const behavior of SKILL_BEHAVIORS.map(row => row.id)) {
    const h = harness(behavior); h.dependencies.plan = async () => ({ plan_id: planId });
    const result = await startSkill({ planId, stage: 'open', noOpen: true }, h.dependencies);
    assert.equal(result.behavior, effectiveSkillBehavior(behavior));
    assert.equal(h.calls.some(([name]) => ['refresh', 'sync', 'status'].includes(name)), false);
    if (['refresh-open', 'sync-open', 'open'].includes(behavior)) assert.equal(result.diary.browser_requested, false);
    h.calls.length = 0;
    h.dependencies.plan = async () => ({ plan_id: 'b'.repeat(64) });
    await assert.rejects(startSkill({ planId, stage: 'data', noOpen: true }, h.dependencies), { code: 'SKILL_PLAN_CHANGED' });
    assert.ok(h.calls.every(([name]) => name === 'load'));
  }
});

test('menu reload failure preserves independent action outcomes and uses the previous menu configuration', async () => {
  const h = harness(); let loads = 0;
  h.dependencies.load = async options => { if (++loads === 3) throw new Error('fixture menu load failed'); return { ...h.config, viewer: Boolean(options.viewer) }; };
  const result = await startSkill({}, h.dependencies);
  assert.equal(result.state, 'partial'); assert.deepEqual(result.completed_actions, ['open']);
  assert.deepEqual(result.failed_actions, ['menu']); assert.equal(result.capabilities[0].action, 'open');
});

test('behavior submenu is read-only until choice, persists across sources, preserves unknown data and validates sync', async t => {
  const f = await fixture(t);
  const before = await fs.readFile(f.config.configFile, 'utf8');
  const menu = await skillBehaviorOptions(f.config);
  assert.equal(menu.current, 'refresh-open'); assert.equal(menu.options.length, 4); assert.equal(menu.saved, false);
  assert.equal(await readPreferencesDocument(f.config), null);
  assert.equal(await fs.readFile(f.config.configFile, 'utf8'), before);
  for (const choice of ['0', '5', '6', '', null, false, {}, [], 'bad', 'open; git reset', '1.']) await assert.rejects(skillBehaviorOptions(f.config, choice), { code: 'SKILL_BEHAVIOR_INVALID' });
  for (const [index, row] of SKILL_BEHAVIORS.filter(row => !row.legacy).entries()) {
    const result = await skillBehaviorOptions(f.config, String(index + 1));
    assert.equal(result.saved, true); assert.equal(result.current, row.id);
    assert.equal((await readPreferencesDocument(f.config)).skillDefaultBehavior, row.id);
    assert.equal((await readSettings(f.config)).restart_required, false);
  }
  await updateSettings(f.config, { skillDefaultBehavior: 'open' });
  const legacySaved = JSON.stringify(await readPreferencesDocument(f.config));
  const legacyOptions = await skillBehaviorOptions(f.config);
  assert.equal(legacyOptions.current, 'refresh-open'); assert.equal(legacyOptions.options.some(row => row.id === 'open'), false);
  assert.equal(JSON.stringify(await readPreferencesDocument(f.config)), legacySaved, 'reading legacy choices does not rewrite preferences');
  await skillBehaviorOptions(f.config, 'open');
  const document = await readPreferencesDocument(f.config);
  assert.equal(document.skillDefaultBehavior, 'refresh-open'); assert.ok(document.field_versions.skillDefaultBehavior);
  const secondFile = path.join(f.config.localRoot, 'profiles', 'cursor-second.json');
  await fs.writeFile(secondFile, JSON.stringify({ sourceId: 'cursor-second', sourceKind: 'cursor', writerId: 'second' }));
  assert.equal((await readSettings({ ...f.config, configFile: secondFile, sourceId: 'cursor-second', sourceKind: 'cursor' })).settings.skillDefaultBehavior, 'refresh-open');
  const unknown = { schema_version: 1, futureFeature: { keep: true }, field_versions: {} };
  assert.deepEqual(mergePreferencesDocuments(document, unknown).futureFeature, { keep: true });
  for (const value of [null, false, {}, [], 1, 'invalid']) {
    await assert.rejects(updateSettings(f.config, { skillDefaultBehavior: value }), { code: 'SETTINGS_INVALID' });
    assert.throws(() => validatePreferencesDocument({ schema_version: 1, skillDefaultBehavior: value }), { code: 'SETTINGS_INVALID' });
  }
  assert.equal(await fs.readFile(f.config.configFile, 'utf8'), before);
});

test('new main actions route by current menu number and both languages without displacing extensions', () => {
  for (const locale of ['zh', 'en']) {
    const menu = agentMenu(locale, [], {}, {});
    for (const action of ['skill-behavior', 'update-scripts']) {
      const row = menu.capabilities.find(row => row.action === action);
      assert.ok(row.number > 7); assert.equal(resolveMenuChoice(String(row.number)), action); assert.equal(resolveMenuChoice(row.name), action);
    }
    assert.equal(menu.capabilities.find(row => row.number === 8).action.startsWith('todo-'), true);
  }
});

test('isolated public entrypoint routes no-argument invocation, saves submenu choice, and leaves first setup intact', async t => {
  const f = await fixture(t);
  await copyRuntimeInstall(f.config.scriptsRoot);
  const dataRemote = 'https://github.com/synthetic-skill-test/diary-data.git';
  const profile = JSON.parse(await fs.readFile(f.config.configFile, 'utf8'));
  f.config.storageVersion = 2;
  await fs.mkdir(path.join(f.config.dataRoot, 'published'), { recursive: true });
  await fs.writeFile(path.join(f.config.dataRoot, 'published', 'protocol.json'), JSON.stringify({ schema_version: 2, application: 'vibedays', epoch: 1 }));
  await fs.writeFile(f.config.configFile, JSON.stringify({ ...profile, storageVersion: 2, dataRemote }));
  await fs.writeFile(path.join(f.config.localRoot, 'config.json'), JSON.stringify({ sourceId: f.config.sourceId, sourceKind: 'codex', writerId: profile.writerId, storageVersion: 2, dataRemote }));
  await updateSettings(f.config, { skillDefaultBehavior: 'menu' });
  const { runAgentCommand } = await import(pathToFileURL(path.join(f.config.scriptsRoot, 'agent.mjs')));
  assert.equal((await runAgentCommand([])).behavior, 'menu');
  const planned = await runAgentCommand(['start', '--kind', 'codex', '--plan']);
  assert.equal(planned.state, 'planned'); assert.equal(planned.read_only, true); assert.equal(planned.behavior, 'menu');
  assert.match(planned.plan_id, /^[a-f0-9]{64}$/);
  assert.equal((await runAgentCommand(['start', '--kind', 'codex', '--plan-id', planned.plan_id])).plan_verified, true);
  for (const stage of ['open', 'data']) {
    const staged = await runAgentCommand(['start', '--kind', 'codex', '--plan-id', planned.plan_id, '--stage', stage]);
    assert.equal(staged.stage, stage); assert.equal(staged.plan_verified, true); assert.deepEqual(staged.completed_actions, []);
  }
  await updateSettings(f.config, { skillDefaultBehavior: 'open' });
  await assert.rejects(runAgentCommand(['start', '--kind', 'codex', '--plan-id', planned.plan_id]), { code: 'SKILL_PLAN_CHANGED' });
  await updateSettings(f.config, { skillDefaultBehavior: 'menu' });
  await assert.rejects(runAgentCommand(['start', '--plan', '--plan-id', planned.plan_id]), /cannot be combined/);
  await assert.rejects(runAgentCommand(['start', '--plan-id', 'bad']), /fingerprint/);
  await assert.rejects(runAgentCommand(['status', '--plan']), /does not support parameter/);
  const otherId = 'codex-another', otherFile = path.join(f.config.localRoot, 'profiles', otherId + '.json');
  const otherHistory = path.join(f.root, 'other-history'); await fs.mkdir(otherHistory);
  await fs.writeFile(otherFile, JSON.stringify({ sourceId: otherId, sourceKind: 'codex', writerId: 'another-writer', recordRoot: otherHistory, dataRemote }));
  await assert.rejects(runAgentCommand(['start', '--kind', 'codex', '--source', otherId]), { code: 'ONBOARDING_SOURCE_REQUIRED' });
  const options = await runAgentCommand(['skill-behavior']);
  assert.equal(options.current, 'menu');
  assert.equal((await runAgentCommand(['skill-behavior', '--choice', '3'])).current, 'sync-open');
  let selected = false;
  const updated = await runAgentCommand(['update-scripts', '--check'], { scriptsUpdate: async (_config, options) => { selected = options.check; return { state: 'up_to_date' }; } });
  assert.equal(selected, true); assert.equal(updated.state, 'up_to_date');
  await assert.rejects(runAgentCommand(['start', '--choice', '1']), /does not support parameter/);
  await assert.rejects(runAgentCommand(['open', '--choice', '1']), /does not support parameter/);
  const emptyRoot = path.join(f.root, 'empty'), emptyScripts = path.join(emptyRoot, 'AIdiaryScripts');
  await copyRuntimeInstall(emptyScripts);
  const run = args => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(emptyScripts, 'agent.mjs'), ...args], { cwd: emptyRoot, windowsHide: true, env: { ...process.env, TEMP: f.config.runtimeRoot, TMP: f.config.runtimeRoot, TMPDIR: f.config.runtimeRoot } });
    let output = '', errors = ''; child.stdout.on('data', value => output += value); child.stderr.on('data', value => errors += value);
    child.on('error', reject); child.on('close', code => code === 0 ? resolve(JSON.parse(output)) : reject(new Error(errors)));
  });
  assert.equal((await run(['start', '--kind', 'codex', '--no-open'])).state, 'onboarding_required');
  assert.equal((await run(['start', '--kind', 'codex', '--plan'])).state, 'onboarding_required');
  assert.equal(await fs.stat(path.join(emptyScripts, '.local')).catch(() => null), null);
});
