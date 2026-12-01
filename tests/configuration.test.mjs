import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, readJson } from '../core/common.mjs';
import { readSettings, updateSettings } from '../core/settings.mjs';
import { getFeatures } from '../core/extensions.mjs';
import { readDesktopSettings, desktopSettingsFile } from '../app/desktop-settings.mjs';
import { applyConfiguration, checkConfiguration, configurationFile, exportConfiguration, readConfiguration } from '../app/configuration.mjs';
import { fixture } from './helpers/settings.mjs';

async function edit(f, operation) {
  const file = configurationFile(f.config), document = await readJson(file);
  operation(document);
  await atomicJson(file, document);
  return document;
}

function probeFeature(f, { id = 'probe', failApply = () => false, describeError = false } = {}) {
  const file = path.join(f.config.runtimeRoot, id + '.json'), calls = [];
  const defaults = { enabled: false, limit: 4 };
  const validate = async value => {
    if (typeof value.enabled !== 'boolean' || !Number.isInteger(value.limit) || value.limit < 0 || value.limit > 100) throw Object.assign(new Error('Invalid probe settings'), { code: 'PROBE_CONFIG_INVALID' });
    return { enabled: value.enabled, limit: value.limit };
  };
  return {
    id, contractVersion: 1, calls, file,
    privateConfiguration: {
      documentation: 'features/' + id + '/README.md',
      async describe() {
        if (describeError) throw new Error('private exception contents must not leak');
        return { settings: await readJson(file) || defaults, fields: { enabled: { type: 'boolean', default: false }, limit: { type: 'integer', default: 4 } }, file, restart_required: false };
      },
      validate,
      async apply(config, settings, { expected, assertContext } = {}) {
        calls.push({ settings, expected });
        if (failApply()) throw Object.assign(new Error('synthetic failure'), { code: 'PROBE_BUSY' });
        await assertContext?.();
        const current = await readJson(file) || defaults;
        for (const [key, value] of Object.entries(expected || {})) if (current[key] !== value && current[key] !== settings[key]) throw Object.assign(new Error('Changed'), { code: 'PROBE_CONFLICT' });
        await atomicJson(file, await validate(settings));
        return { changed: true, restart_required: false };
      },
    },
  };
}

test('configuration inspection is read-only, reflects existing owners and excludes secrets', async t => {
  const f = await fixture(t), before = await fs.readFile(f.config.configFile, 'utf8');
  const result = await readConfiguration(f.config);
  assert.equal(result.state, 'current'); assert.equal(result.exists, false);
  assert.equal(result.file, configurationFile(f.config));
  assert.deepEqual(result.document.settings.preferences, (await readSettings(f.config)).settings);
  assert.deepEqual(result.document.settings.desktop.processing, { backend: 'codex-cli', model: 'gpt-6-luna', reasoning: 'high' });
  assert.equal(result.document.requires_setup, false);
  assert.equal(result.document.catalog.preferences.port.scope, 'source');
  assert.equal(result.document.catalog.preferences.companionEnabled.default, false);
  assert.equal(result.document.catalog.preferences.heartbeatEnabled.initialDefault, true);
  assert.equal(result.document.reference.read_only, true);
  assert.ok(!JSON.stringify(result).includes('private-test-key'));
  assert.ok(!JSON.stringify(result).includes('projectLinks'));
  assert.equal(await fs.readFile(f.config.configFile, 'utf8'), before);
  await assert.rejects(fs.access(result.file), { code: 'ENOENT' });
  await assert.rejects(fs.access(desktopSettingsFile(f.config)), { code: 'ENOENT' });
  assert.deepEqual(await fs.readdir(f.config.dataRoot), []);
});

test('fresh installation exports defaults without initializing a source or Data', async t => {
  const f = await fixture(t);
  await fs.rm(f.config.configFile); await fs.rm(f.config.dataRoot, { recursive: true });
  const sourceBefore = await fs.readdir(path.dirname(f.config.configFile));
  const read = await readConfiguration(f.config);
  assert.equal(read.document.requires_setup, true); assert.equal(read.document.source.id, null);
  assert.equal(read.document.settings.desktop.processing, null);
  assert.equal(read.document.settings.preferences.companionEnabled, false);
  assert.deepEqual(await fs.readdir(path.dirname(f.config.configFile)), sourceBefore);
  await exportConfiguration(f.config);
  await assert.rejects(fs.access(f.config.configFile), { code: 'ENOENT' });
  await assert.rejects(fs.access(f.config.dataRoot), { code: 'ENOENT' });
  await edit(f, document => { document.settings.preferences.uiLanguage = 'en'; });
  await assert.rejects(applyConfiguration(f.config), { code: 'CONFIGURATION_SETUP_REQUIRED' });
  await assert.rejects(fs.access(f.config.dataRoot), { code: 'ENOENT' });
});

test('export preserves pending edits, unknown data and notes while updating untouched settings', async t => {
  const f = await fixture(t);
  await exportConfiguration(f.config);
  const edited = await edit(f, document => {
    document.notes = { owner: 'Keep this instruction' };
    document.future = { unknown: true };
    document.settings.preferences.uiLanguage = 'en';
    document.settings.preferences.absentEnabled = true;
    document.settings.features.absent = { future: { nested: true } };
    document.settings.desktop.futureOption = 7;
  });
  await updateSettings(f.config, { diaryRetention: 'latest' });
  const refreshed = await exportConfiguration(f.config), doc = refreshed.document;
  assert.deepEqual(doc.notes, edited.notes); assert.deepEqual(doc.future, edited.future);
  assert.equal(doc.settings.preferences.uiLanguage, 'en');
  assert.equal(doc._baseline.settings.preferences.uiLanguage, 'auto');
  assert.equal(doc.settings.preferences.diaryRetention, 'latest');
  assert.equal(doc._baseline.settings.preferences.diaryRetention, 'latest');
  assert.deepEqual(doc.settings.features.absent, edited.settings.features.absent);
  assert.equal(doc.settings.desktop.futureOption, 7);
  const checked = await checkConfiguration(f.config);
  assert.deepEqual(checked.changes, [{ section: 'preferences', key: 'uiLanguage' }]);
});

test('export treats replacement setting objects as opaque and retains unknown feature edits', async t => {
  const f = await fixture(t), feature = probeFeature(f);
  await atomicJson(feature.file, { enabled: false, limit: 4, future: { old: true } });
  f.config.featureModules = [...getFeatures(), feature];
  await exportConfiguration(f.config);
  await edit(f, document => {
    document.settings.desktop.processing = { backend: 'agent-session', model: 'composer-2.5', reasoning: 'default', fast: false };
    document.settings.features.probe.future = { replacement: true };
  });
  const refreshed = await exportConfiguration(f.config);
  assert.deepEqual(refreshed.document.settings.desktop.processing, { backend: 'agent-session', model: 'composer-2.5', reasoning: 'default', fast: false });
  await edit(f, document => { document.settings.desktop.processing = { backend: 'codex-cli', model: 'luna-latest', reasoning: 'high' }; });
  const again = await exportConfiguration(f.config);
  assert.deepEqual(again.document.settings.desktop.processing, { backend: 'codex-cli', model: 'luna-latest', reasoning: 'high' });
  const result = await applyConfiguration(f.config);
  assert.equal(result.state, 'applied');
  assert.deepEqual(result.document.settings.features.probe.future, { replacement: true });
  assert.equal(feature.calls.length, 0, 'Undeclared fields are retained without invoking the module writer.');
  assert.deepEqual((await readJson(feature.file)).future, { old: true });
});

test('apply routes real changes to existing stores and preserves explicit false, null and zero', async t => {
  const f = await fixture(t), before = await fs.readFile(f.config.configFile, 'utf8');
  await exportConfiguration(f.config);
  await edit(f, document => {
    document.settings.desktop.processing = null;
    document.settings.desktop.autoSyncOnOpen = false;
    document.settings.desktop.browser = 'chrome';
    document.settings.preferences.syncIntervalMs = 0;
    document.settings.preferences.uiLanguage = 'en';
    document.settings.preferences.companionEnabled = false;
    document.settings.preferences.secretFutureValue = 'retained only in private document';
  });
  const checked = await checkConfiguration(f.config);
  assert.equal(checked.valid, true); assert.equal(checked.restart_required, true);
  await assert.rejects(fs.access(desktopSettingsFile(f.config)), { code: 'ENOENT' });
  const result = await applyConfiguration(f.config);
  assert.equal(result.state, 'applied'); assert.equal(result.applied, true);
  const desktop = (await readDesktopSettings(f.config)).settings;
  assert.equal(desktop.processing, null); assert.equal(desktop.autoSyncOnOpen, false); assert.equal(desktop.browser, 'chrome');
  const publicSettings = (await readSettings(f.config)).settings;
  assert.equal(publicSettings.syncIntervalMs, 0); assert.equal(publicSettings.uiLanguage, 'en'); assert.equal(publicSettings.companionEnabled, false);
  assert.ok(!JSON.stringify(await readJson(path.join(f.config.dataRoot, 'preferences.json'))).includes('secretFutureValue'));
  assert.equal(result.document.settings.preferences.secretFutureValue, 'retained only in private document');
  assert.equal(await fs.readFile(f.config.configFile, 'utf8'), before);
  assert.deepEqual((await checkConfiguration(f.config)).changes, []);
});

test('stale edits conflict while unchanged exports cannot overwrite newer public choices', async t => {
  const f = await fixture(t);
  await exportConfiguration(f.config);
  await updateSettings(f.config, { uiLanguage: 'zh' });
  // An unchanged exported value is not a requested change.
  assert.deepEqual((await checkConfiguration(f.config)).changes, []);
  await applyConfiguration(f.config);
  assert.equal((await readSettings(f.config)).settings.uiLanguage, 'zh');
  await edit(f, document => { document.settings.preferences.uiLanguage = 'en'; });
  await updateSettings(f.config, { uiLanguage: 'auto' });
  const before = await fs.readFile(configurationFile(f.config), 'utf8');
  await assert.rejects(checkConfiguration(f.config), { code: 'CONFIGURATION_CONFLICT' });
  await assert.rejects(applyConfiguration(f.config), { code: 'CONFIGURATION_CONFLICT' });
  assert.equal((await readSettings(f.config)).settings.uiLanguage, 'auto');
  assert.equal(await fs.readFile(configurationFile(f.config), 'utf8'), before);
});

test('all values validate before any writer runs and future schemas remain byte-identical', async t => {
  const f = await fixture(t);
  await exportConfiguration(f.config);
  await edit(f, document => { document.settings.desktop.browser = 'chrome'; document.settings.preferences.port = 0; });
  await assert.rejects(applyConfiguration(f.config), { code: 'SETTINGS_INVALID' });
  await assert.rejects(fs.access(desktopSettingsFile(f.config)), { code: 'ENOENT' });
  assert.deepEqual(await fs.readdir(f.config.dataRoot), []);
  await edit(f, document => { document.schemaVersion = 99; });
  const before = await fs.readFile(configurationFile(f.config), 'utf8');
  for (const action of [exportConfiguration, checkConfiguration, applyConfiguration]) await assert.rejects(action(f.config), { code: 'CONFIGURATION_SCHEMA_UNSUPPORTED' });
  assert.equal(await fs.readFile(configurationFile(f.config), 'utf8'), before);
});

test('feature hooks are discovered generically; new fields, unknown modules and notes survive', async t => {
  const f = await fixture(t), feature = probeFeature(f);
  await exportConfiguration(f.config);
  await edit(f, document => { document.settings.features.absent = { mode: 'future' }; document.notes = 'preserve'; });
  f.config.featureModules = [...getFeatures(), feature];
  const exported = await exportConfiguration(f.config);
  assert.deepEqual(exported.document.settings.features.probe, { enabled: false, limit: 4 });
  assert.equal(exported.document.settings.features.absent.mode, 'future');
  await edit(f, document => { document.settings.features.probe.limit = 0; document.settings.features.probe.extra = 'not executable'; });
  const result = await applyConfiguration(f.config);
  assert.equal(result.state, 'applied');
  assert.deepEqual(await readJson(feature.file), { enabled: false, limit: 0 });
  assert.deepEqual(feature.calls[0].expected, { enabled: false, limit: 4 });
  assert.equal(result.document.settings.features.probe.extra, 'not executable');
  assert.equal(result.document.notes, 'preserve');
  assert.equal(result.document.settings.features.absent.mode, 'future');
  assert.deepEqual((await checkConfiguration(f.config)).changes, []);
});

test('feature validation happens before desktop writes and partial apply is truthful and retryable', async t => {
  const f = await fixture(t); let busy = true;
  const feature = probeFeature(f, { failApply: () => busy }); f.config.featureModules = [...getFeatures(), feature];
  await exportConfiguration(f.config);
  await edit(f, document => { document.settings.desktop.browser = 'chrome'; document.settings.features.probe.limit = 101; });
  await assert.rejects(applyConfiguration(f.config), { code: 'PROBE_CONFIG_INVALID' });
  await assert.rejects(fs.access(desktopSettingsFile(f.config)), { code: 'ENOENT' });
  await edit(f, document => { document.settings.features.probe.limit = 5; });
  const before = await fs.readFile(configurationFile(f.config), 'utf8'), partial = await applyConfiguration(f.config);
  assert.equal(partial.state, 'incomplete'); assert.equal(partial.applied, false);
  assert.equal(partial.error.code, 'PROBE_BUSY');
  assert.deepEqual(partial.changed_keys, ['desktop.browser']);
  assert.equal((await readDesktopSettings(f.config)).settings.browser, 'chrome');
  assert.equal(await fs.readFile(configurationFile(f.config), 'utf8'), before);
  busy = false;
  const result = await applyConfiguration(f.config);
  assert.equal(result.state, 'applied');
  assert.deepEqual(result.changed_keys, ['features.probe.limit']);
  assert.deepEqual((await checkConfiguration(f.config)).changes, []);
});

test('a failed two-file preference write reports the persisted subset and retries only remaining values', async t => {
  const f = await fixture(t);
  await exportConfiguration(f.config);
  await edit(f, document => { document.settings.preferences.uiLanguage = 'en'; document.settings.preferences.port = 4455; });
  const before = await fs.readFile(configurationFile(f.config), 'utf8');
  const sourceFile = path.join(f.config.dataRoot, 'preferences', 'sources', f.config.sourceId + '.json');
  const rename = fs.rename; let sourceRenames = 0, result;
  fs.rename = async (from, to) => {
    if (to === sourceFile && ++sourceRenames === 2) throw Object.assign(new Error('Injected source-file failure'), { code: 'EIO' });
    return rename(from, to);
  };
  try { result = await applyConfiguration(f.config); } finally { fs.rename = rename; }
  assert.equal(result.state, 'incomplete'); assert.equal(result.error.code, 'EIO');
  assert.deepEqual(result.changed_keys, ['preferences.uiLanguage']);
  assert.deepEqual(result.pending_keys, ['preferences.port']); assert.deepEqual(result.unknown_keys, []);
  assert.equal(result.verification.state, 'verified'); assert.equal(result.restart_required, false);
  assert.deepEqual(result.steps, [{ section: 'preferences', state: 'partial', changed_keys: ['preferences.uiLanguage'], pending_keys: ['preferences.port'], unknown_keys: [], restart_required: false, verification: 'current_values' }]);
  const actual = (await readSettings(f.config)).settings;
  assert.equal(actual.uiLanguage, 'en'); assert.equal(actual.port, 4318);
  assert.equal(await fs.readFile(configurationFile(f.config), 'utf8'), before);
  const shared = await readJson(path.join(f.config.dataRoot, 'preferences.json'));
  const retry = await applyConfiguration(f.config);
  assert.equal(retry.state, 'applied'); assert.deepEqual(retry.changed_keys, ['preferences.port']);
  assert.equal((await readSettings(f.config)).settings.port, 4455);
  assert.deepEqual((await readJson(path.join(f.config.dataRoot, 'preferences.json'))).field_versions.uiLanguage, shared.field_versions.uiLanguage);
  assert.deepEqual((await checkConfiguration(f.config)).changes, []);
});

test('readback after a writer error includes persisted restart fields, or explicitly reports unknown values', async t => {
  for (const readable of [true, false]) await t.test(readable ? 'committed before error' : 'readback unavailable', async t => {
    const f = await fixture(t);
    await exportConfiguration(f.config);
    await edit(f, document => { document.settings.preferences.uiLanguage = 'en'; document.settings.preferences.port = 4455; });
    const sourceFile = path.join(f.config.dataRoot, 'preferences', 'sources', f.config.sourceId + '.json');
    const sharedFile = path.join(f.config.dataRoot, 'preferences.json'), rename = fs.rename, readFile = fs.readFile;
    let sourceRenames = 0, failed = false, result;
    fs.rename = async (from, to) => {
      if (to === sourceFile && ++sourceRenames === 2) {
        if (readable) await rename(from, to);
        failed = true;
        throw Object.assign(new Error('Injected source-file failure'), { code: 'EIO' });
      }
      return rename(from, to);
    };
    fs.readFile = async (file, ...args) => {
      if (failed && !readable && file === sharedFile) throw Object.assign(new Error('Injected readback failure'), { code: 'EIO' });
      return readFile(file, ...args);
    };
    try { result = await applyConfiguration(f.config); } finally { fs.rename = rename; fs.readFile = readFile; }
    assert.equal(result.state, 'incomplete');
    if (readable) {
      assert.deepEqual(result.changed_keys, ['preferences.port', 'preferences.uiLanguage']);
      assert.deepEqual(result.pending_keys, []); assert.deepEqual(result.unknown_keys, []);
      assert.equal(result.steps[0].state, 'verified'); assert.equal(result.restart_required, true);
      assert.equal((await applyConfiguration(f.config)).changed_keys.length, 0);
    } else {
      assert.equal(result.verification.state, 'unavailable'); assert.equal(result.verification.error.code, 'EIO');
      assert.deepEqual(result.unknown_keys, ['preferences.port', 'preferences.uiLanguage']);
      assert.equal(result.steps[0].state, 'unknown'); assert.deepEqual(result.pending_keys, []);
      assert.equal((await applyConfiguration(f.config)).state, 'applied');
    }
  });
});

test('source rebind immediately before acquiring a store lock prevents writes to either data binding', async t => {
  const f = await fixture(t);
  await exportConfiguration(f.config);
  await edit(f, document => { document.settings.preferences.uiLanguage = 'en'; });
  const documentBefore = await fs.readFile(configurationFile(f.config), 'utf8');
  const configurationLock = path.join(f.config.localRoot, 'configuration.lock'), newData = path.join(f.root, 'VibeDaysData');
  const lstat = fs.lstat; let rebound = false, result;
  fs.lstat = async (file, ...args) => {
    if (file === configurationLock && !rebound) {
      rebound = true;
      await atomicJson(f.config.configFile, { ...f.saved, dataDirectory: 'VibeDaysData' });
    }
    return lstat(file, ...args);
  };
  try { result = await applyConfiguration(f.config); } finally { fs.lstat = lstat; }
  assert.equal(rebound, true); assert.equal(result.state, 'incomplete');
  assert.equal(result.error.code, 'CONFIGURATION_SOURCE_CHANGED');
  assert.equal(result.verification.state, 'unavailable');
  assert.deepEqual(result.unknown_keys, ['preferences.uiLanguage']);
  await assert.rejects(fs.access(path.join(f.config.dataRoot, 'preferences.json')), { code: 'ENOENT' });
  await assert.rejects(fs.access(path.join(f.config.dataRoot, 'preferences')), { code: 'ENOENT' });
  await assert.rejects(fs.access(newData), { code: 'ENOENT' });
  assert.equal(await fs.readFile(configurationFile(f.config), 'utf8'), documentBefore);
});

test('edits saved during apply remain pending instead of being overwritten at baseline refresh', async t => {
  const f = await fixture(t), feature = probeFeature(f), apply = feature.privateConfiguration.apply;
  feature.privateConfiguration.apply = async (...args) => {
    const result = await apply(...args);
    await edit(f, document => { document.settings.features.probe.limit = 7; document.notes = 'Saved during application'; });
    return result;
  };
  f.config.featureModules = [...getFeatures(), feature];
  await exportConfiguration(f.config);
  await edit(f, document => { document.settings.features.probe.limit = 5; });
  const result = await applyConfiguration(f.config);
  assert.equal(result.state, 'applied');
  assert.equal((await readJson(feature.file)).limit, 5);
  assert.equal(result.document.settings.features.probe.limit, 7);
  assert.equal(result.document._baseline.settings.features.probe.limit, 5);
  assert.equal(result.document.notes, 'Saved during application');
  assert.deepEqual((await checkConfiguration(f.config)).changes, [{ section: 'features', key: 'limit', feature: 'probe' }]);
});

test('broken feature descriptions are isolated and changed source bindings cannot apply', async t => {
  const f = await fixture(t), broken = probeFeature(f, { describeError: true });
  f.config.featureModules = [...getFeatures(), broken];
  const exported = await exportConfiguration(f.config);
  assert.deepEqual(exported.document.modules.errors, [{ id: 'probe', code: 'CONFIGURATION_EXTENSION_UNAVAILABLE' }]);
  assert.ok(!JSON.stringify(exported).includes('private exception'));
  await edit(f, document => { document.settings.desktop.browser = 'edge'; });
  assert.equal((await applyConfiguration(f.config)).state, 'applied');
  await atomicJson(f.config.configFile, { ...f.saved, writerId: 'another-writer' });
  const before = await fs.readFile(configurationFile(f.config), 'utf8');
  await assert.rejects(applyConfiguration(f.config), { code: 'CONFIGURATION_SOURCE_CHANGED' });
  assert.equal(await fs.readFile(configurationFile(f.config), 'utf8'), before);
});

test('custom document paths stay private and reject links or published directories', async t => {
  const f = await fixture(t);
  await assert.rejects(checkConfiguration(f.config, { file: path.join(f.config.dataRoot, 'preferences.json') }), { code: 'CONFIGURATION_PATH_INVALID' });
  const outside = path.join(f.root, 'outside'); await fs.mkdir(outside);
  const linked = path.join(f.config.localRoot, 'linked');
  try { await fs.symlink(outside, linked, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) return; throw error; }
  await assert.rejects(checkConfiguration(f.config, { file: path.join(linked, 'settings.json') }), { code: 'SOURCE_SYMLINK' });
});
