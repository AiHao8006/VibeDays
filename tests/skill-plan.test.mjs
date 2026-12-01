import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadConfig, hash, inside } from '../core/common.mjs';
import { buildSkillPlan } from '../app/skill-plan.mjs';
import { normalizeHistoryScope } from '../core/history-scope.mjs';
import { git } from './helpers/onboarding-repository.mjs';

const scriptsRoot = path.resolve(import.meta.dirname, '..');
const fixturesRoot = path.join(scriptsRoot, '.local', 'tests');
const remote = 'https://github.com/synthetic-skill-test/diary-data.git';
const base = () => ({ workspaceRoot: scriptsRoot, scriptsRoot, dataRoot: path.join(scriptsRoot, 'AIdiaryData'), sourceId: 'codex-plan', sourceKind: 'codex', sourceLabel: 'Synthetic source', writerId: 'writer-plan', viewer: true, dataRemote: remote, featureModules: [] });
const noOrigin = { readRemote: async () => null };

test('startup previews describe the latest-Luna policy without pinning a discovered version', async () => {
  const config = { ...base(), processing: { backend: 'codex-cli', model: 'luna-latest', reasoning: 'high' } };
  const before = await buildSkillPlan(config, {}, noOrigin);
  const after = await buildSkillPlan({ ...config, resolvedLunaModel: 'gpt-6.1-luna', model: 'gpt-6.1-luna' }, {}, noOrigin);
  assert.deepEqual(before.processing, { backend: 'codex-cli', model: 'luna-latest', reasoning: 'high' });
  assert.equal(before.plan_id, after.plan_id);
});

async function fixture(t) {
  const root = path.join(fixturesRoot, 'skill-plan-' + crypto.randomUUID());
  await fs.mkdir(root, { recursive: true });
  t.after(async () => { assert.ok(inside(fixturesRoot, root)); await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  return { root, roots: { workspaceRoot: root, scriptsRoot: path.join(root, 'AIdiaryScripts') } };
}

async function filesystemDigest(root) {
  const values = [];
  async function visit(directory) {
    for (const row of (await fs.readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const filename = path.join(directory, row.name), relative = path.relative(root, filename);
      if (row.isDirectory()) { values.push(['directory', relative]); await visit(filename); }
      else values.push(['file', relative, hash(await fs.readFile(filename))]);
    }
  }
  await visit(root); return hash(values);
}

test('read-only configuration does not create directories or initialize identities in an empty installation', async t => {
  const f = await fixture(t), before = await filesystemDigest(f.root);
  const config = await loadConfig({ roots: f.roots, readOnly: true });
  assert.equal(config.viewer, true); assert.equal(config.sourceId, 'viewer'); assert.equal(config.writerId, undefined);
  assert.equal(config.codexHome, null); assert.equal(config.codexExe, null);
  assert.equal(await filesystemDigest(f.root), before);
});

test('a missing bound checkout fails before writes, while read-only inspection preserves a missing writer after recovery', async t => {
  const f = await fixture(t), localRoot = path.join(f.roots.scriptsRoot, '.local');
  await fs.mkdir(localRoot, { recursive: true });
  const filename = path.join(localRoot, 'config.json');
  await fs.writeFile(filename, JSON.stringify({ sourceId: 'codex-readonly', sourceKind: 'codex', runtimeMode: 'profile', runtimeProfile: 'codex-readonly' }));
  const before = await filesystemDigest(f.root);
  await assert.rejects(loadConfig({ roots: f.roots, viewer: false, readOnly: true }), { code: 'DATA_ROOT_MISSING' });
  assert.equal(await filesystemDigest(f.root), before);
  await assert.rejects(loadConfig({ roots: f.roots }), { code: 'DATA_ROOT_MISSING' });
  assert.equal(await filesystemDigest(f.root), before);
  await fs.mkdir(path.join(f.root, 'AIdiaryData'));
  const recovered = await filesystemDigest(f.root);
  const config = await loadConfig({ roots: f.roots, viewer: false, readOnly: true });
  assert.equal(config.viewer, true); assert.equal(config.writerId, undefined);
  assert.equal(config.sourceId, 'codex-readonly');
  assert.equal(await filesystemDigest(f.root), recovered);
  const writable = await loadConfig({ roots: f.roots });
  assert.equal(writable.viewer, false); assert.ok(writable.writerId);
  assert.equal(writable.sourceId, config.sourceId); assert.equal(writable.dataRoot, config.dataRoot);
  assert.ok(await fs.stat(writable.runtimeRoot)); assert.ok(await fs.stat(writable.dataRoot));
  assert.equal((await loadConfig({ roots: f.roots })).writerId, writable.writerId);
  assert.equal(await fs.stat(path.join(f.root, 'VibeDaysData')).catch(() => null), null);
});

test('effective private Codex and Cursor history paths invalidate a plan even when the binding stays unchanged', async t => {
  for (const kind of ['codex', 'cursor']) {
    const f = await fixture(t), localRoot = path.join(f.roots.scriptsRoot, '.local');
    await fs.mkdir(localRoot, { recursive: true });
    await fs.mkdir(path.join(f.root, 'AIdiaryData'));
    const filename = path.join(localRoot, 'config.json');
    const profile = { sourceId: `${kind}-paths`, sourceKind: kind, writerId: 'same-writer', recordRoot: path.join(f.root, 'same-binding'), dataRemote: remote,
      ...(kind === 'codex' ? { codexHome: path.join(f.root, 'first-codex-home') } : { processingBackend: 'codex-luna', cursorDatabasePath: path.join(f.root, 'first.vscdb'), cursorWorkspaceStorageRoot: path.join(f.root, 'workspaces') }) };
    const collector = { kind, recordRoot: profile.recordRoot, recordAdapter: kind };
    await fs.writeFile(filename, JSON.stringify(profile));
    const before = await buildSkillPlan(await loadConfig({ roots: f.roots, readOnly: true }), { collector }, noOrigin);
    if (kind === 'codex') profile.codexHome = path.join(f.root, 'second-codex-home');
    else profile.cursorDatabasePath = path.join(f.root, 'second.vscdb');
    await fs.writeFile(filename, JSON.stringify(profile));
    const after = await buildSkillPlan(await loadConfig({ roots: f.roots, readOnly: true }), { collector }, noOrigin);
    assert.deepEqual(after.collection.binding_endpoint, before.collection.binding_endpoint);
    assert.notEqual(after.profile_fingerprint, before.profile_fingerprint);
    assert.notEqual(after.plan_id, before.plan_id);
    assert.equal((await fs.stat(path.join(f.root, 'AIdiaryData'))).isDirectory(), true);
    assert.equal(await fs.stat(path.join(f.root, 'VibeDaysData')).catch(() => null), null);
  }
});

test('plans describe the five saved behaviors without execution or private config disclosure', async () => {
  const expected = {
    'refresh-open': { actions: ['open', 'refresh'], collect: true, transfer: true, browser: true },
    refresh: { actions: ['refresh'], collect: true, transfer: true, browser: false },
    open: { actions: ['open', 'refresh'], collect: true, transfer: true, browser: true },
    'sync-open': { actions: ['open', 'sync'], collect: false, transfer: true, browser: true },
    menu: { actions: [], collect: false, transfer: false, browser: false },
  };
  for (const [behavior, value] of Object.entries(expected)) {
    let reads = 0;
    const config = { ...base(), skillDefaultBehavior: behavior, arbitrarySecret: 'never-expose-this', xaiApiKey: 'never-expose-this' };
    const result = await buildSkillPlan(config, {}, { readRemote: async () => { reads++; return null; } });
    assert.equal(result.state, 'planned'); assert.equal(result.read_only, true); assert.equal(result.version, 1);
    assert.deepEqual(result.planned_actions, value.actions); assert.equal(result.collection.enabled, value.collect);
    assert.deepEqual(result.collection.history_scope, { mode: 'all' });
    assert.equal(Boolean(result.processing), value.collect); assert.equal(Boolean(result.destination), value.transfer);
    assert.equal(result.browser.will_request, value.browser); assert.equal(result.browser.requested, false);
    assert.equal(reads, Number(value.transfer)); assert.equal(JSON.stringify(result).includes('never-expose-this'), false);
    assert.equal(result.data_flow.model_inputs.length > 0, value.collect);
    assert.equal(result.data_flow.git_upload_paths.length > 0, value.transfer);
    assert.equal(result.data_flow.git_upload_paths.includes('integrated/'), value.collect);
    assert.equal(result.data_flow.git_upload_paths.includes('bubble-edits.json'), value.transfer);
    assert.equal(result.data_flow.git_upload_paths.includes('manual-records.json'), value.transfer);
    if (value.transfer) assert.equal(result.destination.privacy, 'not_checked');
    assert.equal((await buildSkillPlan(config, { noOpen: true }, noOrigin)).browser.will_request, false);
  }
});

test('enabled features are descriptor metadata only and missing enable switches remain off', async () => {
  let invoked = false;
  const feature = { id: 'synthetic-enabled', enabledSetting: 'syntheticEnabled', afterIntegration: () => { invoked = true; throw new Error('must not process'); }, userDataSync: { load: () => { invoked = true; throw new Error('must not import'); } } };
  const plan = await buildSkillPlan({ ...base(), syntheticEnabled: true, featureModules: [feature, { ...feature, id: 'synthetic-disabled', enabledSetting: 'missingEnabled' }] }, {}, noOrigin);
  assert.deepEqual(plan.enabled_features, [{ id: feature.id, processing_hook: true, user_data_sync: true }]);
  assert.equal(invoked, false);
});

test('destination accepts equivalent HTTPS and SSH identities and rejects mismatched bindings', async () => {
  const result = await buildSkillPlan(base(), {}, { readRemote: async () => 'ssh://git@github.com/SYNTHETIC-SKILL-TEST/DIARY-DATA.git' });
  assert.equal(result.destination.identity, 'github.com/synthetic-skill-test/diary-data');
  assert.equal(result.destination.configured_matches_origin, true);
  const scp = await buildSkillPlan({ ...base(), dataRemote: 'git@github.com:synthetic-skill-test/diary-data.git' }, {}, { readRemote: async () => remote });
  assert.equal(scp.destination.configured_matches_origin, true);
  await assert.rejects(buildSkillPlan(base(), {}, { readRemote: async () => 'https://github.com/synthetic-skill-test/another-diary.git' }), { code: 'SKILL_PLAN_REMOTE_MISMATCH' });
  await assert.rejects(buildSkillPlan({ ...base(), dataRemote: null }, {}, noOrigin), { code: 'SKILL_PLAN_REMOTE_REQUIRED' });
});

test('malformed or credential-bearing destinations are rejected without echoing secrets', async () => {
  const bad = [
    'https://private-secret@github.com/synthetic-skill-test/diary-data.git',
    'https://github.com/synthetic-skill-test/diary-data.git?token=private-secret',
    'ssh://git:private-secret@github.com/synthetic-skill-test/diary-data.git',
    'https://github.com/synthetic-skill-test/private-secret\nother',
    'https://github.com/synthetic-skill-test/private-secret#fragment',
  ];
  for (const address of bad) {
    for (const inOrigin of [false, true]) {
      await assert.rejects(buildSkillPlan({ ...base(), ...(inOrigin ? {} : { dataRemote: address }) }, {}, { readRemote: async () => inOrigin ? address : null }), error => {
        assert.equal(error.code, 'SKILL_PLAN_REMOTE_INVALID'); assert.equal(error.message.includes('private-secret'), false); return true;
      });
    }
  }
});

test('real local origin inspection is read-only and does not write trust overlays or create runtime state', async t => {
  const f = await fixture(t), config = { ...base(), ...f.roots, dataRoot: path.join(f.root, 'AIdiaryData') };
  await fs.mkdir(config.dataRoot); await fs.writeFile(path.join(f.root, 'git-global.config'), '');
  await git(config.dataRoot, ['init', '--initial-branch=main'], f.root);
  await git(config.dataRoot, ['remote', 'add', 'origin', remote], f.root);
  const before = await filesystemDigest(f.root), result = await buildSkillPlan(config);
  assert.equal(result.destination.configured_matches_origin, true);
  assert.equal(await filesystemDigest(f.root), before);
});

test('plan fingerprints are stable and change with every saved execution-scope field', async () => {
  const config = base(), original = await buildSkillPlan(config, {}, noOrigin);
  assert.equal((await buildSkillPlan({ ...config, unrelatedSecret: crypto.randomUUID() }, {}, noOrigin)).plan_id, original.plan_id);
  assert.match(original.plan_id, /^[a-f0-9]{64}$/);
  const changes = [
    [{ sourceId: 'codex-another' }, {}], [{ sourceKind: 'codex-local' }, {}],
    [{ skillDefaultBehavior: 'refresh' }, {}],
    [{ processing: { backend: 'xai-api', model: 'grok-4.7', reasoning: 'low' } }, {}],
    [{ historyScope: normalizeHistoryScope('from-now', { now: new Date('2026-10-01T00:00:00Z') }) }, {}],
    [{ dataRemote: 'https://github.com/synthetic-skill-test/another.git' }, {}],
    [{ featureModules: [{ id: 'enabled', enabledSetting: 'enabled' }], enabled: true }, {}],
    [{}, { noOpen: true }],
  ];
  for (const [patch, options] of changes) assert.notEqual((await buildSkillPlan({ ...config, ...patch }, options, noOrigin)).plan_id, original.plan_id);
  const opens = { ...config, skillDefaultBehavior: 'open' }, opened = await buildSkillPlan(opens, {}, noOrigin);
  assert.notEqual((await buildSkillPlan({ ...opens, dataRemote: 'https://github.com/synthetic-skill-test/other.git' }, {}, noOrigin)).plan_id, opened.plan_id);
  await assert.rejects(buildSkillPlan({ ...config, historyScope: { mode: 'from-now' } }, {}, noOrigin), { code: 'HISTORY_SCOPE_INVALID' });
});

test('same source with a changed collector endpoint cannot reuse a startup fingerprint', async () => {
  const config = base();
  const collector = { kind: 'codex', recordAdapter: 'codex', recordRoot: 'C:\\Synthetic\\History\\', privateExtra: 'never-disclose-collector-extra' };
  const original = await buildSkillPlan(config, { collector }, noOrigin);
  assert.deepEqual(original.collection.binding_endpoint, { kind: 'codex', recordAdapter: 'codex', recordRoot: 'c:/synthetic/history' });
  assert.equal(JSON.stringify(original).includes('never-disclose-collector-extra'), false);
  const equivalent = await buildSkillPlan(config, { collector: { ...collector, recordRoot: 'c:/synthetic/history', privateExtra: 'different-ignored-extra' } }, noOrigin);
  assert.equal(equivalent.plan_id, original.plan_id);
  for (const patch of [{ recordRoot: 'C:\\Synthetic\\AnotherHistory' }, { kind: 'codex-local' }, { recordAdapter: 'imported-records' }]) {
    const changed = await buildSkillPlan(config, { collector: { ...collector, ...patch } }, noOrigin);
    assert.equal(changed.source_id, original.source_id);
    assert.notEqual(changed.plan_id, original.plan_id);
  }
});

test('direct plan callers derive only saved collector endpoint fields and otherwise expose null', async () => {
  const config = base(), original = await buildSkillPlan(config, {}, noOrigin);
  assert.equal(original.collection.binding_endpoint, null);
  for (const key of ['recordRoot', 'codexSessionsRoot', 'cursorUserData']) {
    const planned = await buildSkillPlan({ ...config, [key]: 'C:\\Synthetic\\FallbackHistory', recordAdapter: 'codex', privateExtra: 'never-disclose-config-extra' }, {}, noOrigin);
    assert.deepEqual(planned.collection.binding_endpoint, { kind: 'codex', recordAdapter: 'codex', recordRoot: 'c:/synthetic/fallbackhistory' });
    assert.notEqual(planned.plan_id, original.plan_id);
    assert.equal(JSON.stringify(planned).includes('never-disclose-config-extra'), false);
  }
});

test('profile snapshots bind execution-specific path changes without exposing their contents', async () => {
  const config = base(), before = hash({ codexHome: 'synthetic-private-before' }), after = hash({ codexHome: 'synthetic-private-after' });
  const original = await buildSkillPlan({ ...config, profileFingerprint: before }, {}, noOrigin);
  const changed = await buildSkillPlan({ ...config, profileFingerprint: after }, {}, noOrigin);
  assert.equal(original.profile_fingerprint, before); assert.equal(changed.profile_fingerprint, after);
  assert.equal(original.source_id, changed.source_id); assert.notEqual(original.plan_id, changed.plan_id);
  assert.equal(JSON.stringify(original).includes('synthetic-private-before'), false);
  assert.equal((await buildSkillPlan(config, {}, noOrigin)).profile_fingerprint, null);
  await assert.rejects(buildSkillPlan({ ...config, profileFingerprint: 'raw-private-profile' }, {}, noOrigin), error => {
    assert.equal(error.code, 'SKILL_PLAN_PROFILE_INVALID'); assert.equal(error.message.includes('raw-private-profile'), false); return true;
  });
});

test('opening describes the service timer separately from frontend action ownership', async () => {
  for (const behavior of ['open', 'sync-open', 'menu']) {
    for (const noOpen of [false, true]) {
      const config = { ...base(), skillDefaultBehavior: behavior, syncIntervalMs: 3600000 };
      const plan = await buildSkillPlan(config, { noOpen }, noOrigin);
      const opens = behavior !== 'menu';
      assert.deepEqual(plan.service, { will_start_or_reuse: opens, background_sync: { enabled: opens, interval_ms: 3600000, model_calls: false }, background_refresh: { enabled: false, interval_ms: 3600000, model_calls: true } });
      assert.deepEqual(plan.execution_stages, {
        open: { service_mode: 'actions', frontend_action: opens && !noOpen ? behavior === 'open' ? 'refresh' : 'sync' : null, model_calls: false, git_transfer: false },
        data: { owner: opens ? 'frontend' : null, wait_for_completion: false, deferred: opens && noOpen, service_start: false, browser_request: false },
      });
      assert.deepEqual(plan.planned_actions, behavior === 'menu' ? [] : behavior === 'open' ? ['open', 'refresh'] : ['open', 'sync']);
      assert.equal(plan.browser.will_request, opens && !noOpen);
      assert.equal(Boolean(plan.destination), opens);
      assert.equal(plan.data_flow.git_upload_paths.length > 0, opens);
      assert.equal(plan.data_flow.git_upload_paths.includes('integrated/'), behavior === 'open');
      assert.equal(Boolean(plan.processing), behavior === 'open'); assert.equal(plan.data_flow.model_inputs.length > 0, behavior === 'open');
      const stopped = await buildSkillPlan({ ...config, syncIntervalMs: 0 }, { noOpen }, noOrigin);
      assert.equal(stopped.service.background_sync.enabled, false);
      assert.equal(Boolean(stopped.destination), opens);
      assert.equal(stopped.data_flow.git_upload_paths.length > 0, opens);
      assert.notEqual(stopped.plan_id, plan.plan_id);
    }
  }
});

test('refresh startup describes frontend synchronization separately from explicit foreground refresh', async () => {
  for (const behavior of ['refresh-open', 'refresh']) {
    const plan = await buildSkillPlan({ ...base(), skillDefaultBehavior: behavior }, {}, noOrigin);
    assert.equal(plan.execution_stages.data.owner, behavior === 'refresh-open' ? 'frontend' : 'foreground');
    assert.equal(plan.execution_stages.data.wait_for_completion, behavior === 'refresh');
    assert.equal(plan.execution_stages.open.frontend_action, behavior === 'refresh-open' ? 'refresh' : null);
    assert.equal(plan.browser.will_request_on_service_start, behavior === 'refresh' && ['win32', 'darwin'].includes(process.platform));
    assert.equal((await buildSkillPlan({ ...base(), skillDefaultBehavior: behavior }, { noOpen: true }, noOrigin)).browser.will_request_on_service_start, false);
    assert.equal(plan.browser.system_default, true); assert.equal(plan.browser.embedded, false);
  }
});

test('hourly service processing is disclosed independently of browser actions and the published-data timer', async () => {
  const config = {
    ...base(), viewer: false, syncIntervalMs: 0,
    processing: { backend: 'codex-cli', model: 'luna-latest', reasoning: 'high' },
    desktopSettings: { autoSyncOnOpen: false },
    desktopProcessing: { configured: true, autonomous: true, canAutoRefresh: false, canManualRefresh: true, reason: 'automatic_sync_disabled' },
  };
  for (const behavior of ['refresh-open', 'open', 'sync-open']) {
    for (const noOpen of [false, true]) {
      const plan = await buildSkillPlan({ ...config, skillDefaultBehavior: behavior }, { noOpen }, noOrigin);
      assert.deepEqual(plan.service.background_refresh, { enabled: true, interval_ms: 3600000, model_calls: true });
      assert.equal(plan.service.background_sync.enabled, false);
      assert.equal(plan.collection.enabled, true);
      assert.deepEqual(plan.processing, config.processing);
      assert.equal(plan.data_flow.model_inputs.length > 0, true);
      assert.equal(plan.data_flow.git_upload_paths.includes('integrated/'), true);
      assert.deepEqual(plan.planned_actions, behavior === 'sync-open' ? ['open', 'sync'] : ['open']);
      assert.equal(plan.execution_stages.open.frontend_action, behavior === 'sync-open' && !noOpen ? 'sync' : null);
      assert.equal(plan.browser.will_request, !noOpen);
    }
  }
  const originOnly = await buildSkillPlan({ ...config, dataRemote: null }, {}, { readRemote: async () => remote });
  assert.equal(originOnly.service.background_refresh.enabled, true, 'A validated checkout origin is an eligible destination.');
  for (const patch of [
    { skillDefaultBehavior: 'menu' }, { skillDefaultBehavior: 'refresh' },
    { localOnly: true }, { demoMode: true }, { setupRequired: true },
    { desktopGitReady: false }, { desktopProcessing: null },
    { desktopProcessing: { ...config.desktopProcessing, configured: false } },
    { desktopProcessing: { ...config.desktopProcessing, autonomous: false } },
    { desktopProcessing: { ...config.desktopProcessing, canManualRefresh: false } },
    { dataRemote: null },
    { dataRemote: 'https://private-secret@github.com/synthetic-skill-test/diary-data.git' },
  ]) {
    const plan = await buildSkillPlan({ ...config, ...patch }, {}, noOrigin);
    assert.equal(plan.service.background_refresh.enabled, false, JSON.stringify(patch));
    assert.equal(JSON.stringify(plan).includes('private-secret'), false);
  }
});

test('read-only startup inspection describes the same actionable hourly service as the native owner', async () => {
  const config = {
    ...base(), viewer: false, readOnly: false, syncIntervalMs: 0,
    processing: { backend: 'codex-cli', model: 'luna-latest', reasoning: 'high' },
    desktopProcessing: { configured: true, autonomous: true, canAutoRefresh: false, canManualRefresh: true, reason: 'automatic_sync_disabled' },
  };
  const inspection = { ...config, viewer: true, readOnly: true };
  const before = structuredClone(inspection);
  for (const behavior of ['refresh-open', 'sync-open']) {
    for (const noOpen of [false, true]) {
      const preview = await buildSkillPlan({ ...inspection, skillDefaultBehavior: behavior }, { noOpen }, noOrigin);
      const native = await buildSkillPlan({ ...config, skillDefaultBehavior: behavior }, { noOpen }, noOrigin);
      assert.equal(preview.service.background_refresh.enabled, true);
      assert.deepEqual(preview, native, 'Inspection flags must not change the intended native service or its pinned plan.');
    }
  }
  assert.deepEqual(inspection, before);
});
