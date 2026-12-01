import { copyRuntimeInstall } from './helpers/install.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readSettings, updateSettings, migrateSettings } from '../core/settings.mjs';
import { acquireLock, loadConfig } from '../core/common.mjs';
import { PREFERENCE_DEFAULTS, readPreferencesDocument, readSourcePreferencesDocument, mergePreferencesDocuments } from '../core/preferences.mjs';

import { scriptsRoot, fixture, privateConfig } from './helpers/settings.mjs';

test('configuration compare-and-set rejects stale preference values and permits idempotent retry', async t => {
  const f = await fixture(t);
  await updateSettings(f.config, { uiLanguage: 'en' });
  await assert.rejects(updateSettings(f.config, { uiLanguage: 'zh' }, { expected: { uiLanguage: 'auto' } }), { code: 'SETTINGS_CONFLICT' });
  assert.equal((await readSettings(f.config)).settings.uiLanguage, 'en');
  assert.deepEqual((await updateSettings(f.config, { uiLanguage: 'en' }, { expected: { uiLanguage: 'auto' } })).changed_keys, []);
});

test('read-only settings expose defaults and never migrate or disclose private config', async t => {
  const f = await fixture(t), before = await fs.readFile(f.config.configFile, 'utf8');
  const result = await readSettings(f.config);
  assert.deepEqual(result.settings, { port: 4318, syncIntervalMs: 300000, ...PREFERENCE_DEFAULTS });
  assert.equal(result.config, path.join(f.config.dataRoot, 'preferences.json'));
  assert.equal(result.source_config, path.join(f.config.dataRoot, 'preferences', 'sources', f.config.sourceId + '.json'));
  assert.equal(result.restart_required, false);
  for (const secret of ['private-test', 'writerId', 'projectLinks', 'codexHome', 'custom']) assert.ok(!JSON.stringify(result).includes(secret));
  assert.equal(await fs.readFile(f.config.configFile, 'utf8'), before);
  assert.deepEqual(await fs.readdir(f.config.dataRoot), []);
});

test('all supported preferences are written to Data while runtime identity remains private', async t => {
  const f = await fixture(t, { cursor: true });
  const result = await updateSettings(f.config, { port: 4328, syncIntervalMs: 0, uiLanguage: 'en', cursorAutoExport: true });
  assert.deepEqual(result.settings, { port: 4328, syncIntervalMs: 0, ...PREFERENCE_DEFAULTS, uiLanguage: 'en', cursorAutoExport: true });
  assert.deepEqual(await privateConfig(f), f.saved);
  assert.equal(result.restart_required, true);
  const shared = await readPreferencesDocument(f.config), source = await readSourcePreferencesDocument(f.config);
  assert.equal(shared.uiLanguage, 'en');
  assert.equal(source.port, 4328); assert.equal(source.cursorAutoExport, true);
  assert.ok(!JSON.stringify([shared, source]).includes('private-test'));
  const after = await updateSettings(f.config, { uiLanguage: 'zh' });
  assert.equal(after.restart_required, false);
  assert.deepEqual(after.changed_keys, ['uiLanguage']);
  assert.equal((await readSettings(f.config)).settings.uiLanguage, 'zh');
});

test('shared interface settings apply across sources while ports stay source scoped', async t => {
  const f = await fixture(t), cursorFile = path.join(f.config.localRoot, 'profiles', 'cursor-second.json');
  await fs.writeFile(cursorFile, JSON.stringify({ sourceId: 'cursor-second', sourceKind: 'cursor', writerId: 'second', port: 4319 }));
  const second = { ...f.config, sourceId: 'cursor-second', sourceKind: 'cursor', configFile: cursorFile };
  await updateSettings(f.config, { uiLanguage: 'zh', port: 4328 });
  const settings = (await readSettings(second)).settings;
  assert.equal(settings.uiLanguage, 'zh'); assert.equal(settings.port, 4319);
  await updateSettings(second, { uiLanguage: 'en', port: 4329 });
  assert.equal((await readSettings(f.config)).settings.uiLanguage, 'en');
  assert.equal((await readSettings(f.config)).settings.port, 4328);
});

test('explicit migration preserves secrets and removes local public settings only when idle', async t => {
  const f = await fixture(t, { cursor: true });
  await fs.writeFile(f.config.configFile, JSON.stringify({ ...f.saved, uiLanguage: 'zh' }));
  const active = await acquireLock(f.config, path.join(f.config.runtimeRoot, 'data-action.lock'));
  try { await assert.rejects(migrateSettings(f.config), { code: 'SETTINGS_BUSY' }); }
  finally { await active.release(); }
  assert.equal((await privateConfig(f)).uiLanguage, 'zh');
  const result = await migrateSettings(f.config);
  assert.equal(result.migrated, true); assert.equal(result.settings.uiLanguage, 'zh');
  const retained = { ...f.saved }; for (const key of ['port', 'syncIntervalMs', 'cursorAutoExport']) delete retained[key];
  assert.deepEqual(await privateConfig(f), retained);
  assert.equal((await readSettings(f.config)).settings.uiLanguage, 'zh');
  const before = await fs.readFile(path.join(f.config.dataRoot, 'preferences.json'), 'utf8');
  await migrateSettings(f.config);
  assert.equal(await fs.readFile(path.join(f.config.dataRoot, 'preferences.json'), 'utf8'), before);
});

test('unsupported fields, coercion, invalid ranges and source kinds cannot modify settings', async t => {
  const f = await fixture(t), before = await fs.readFile(f.config.configFile, 'utf8');
  for (const patch of [null, [], false, 4318, 'port']) await assert.rejects(updateSettings(f.config, patch), { code: 'SETTINGS_INVALID' });
  for (const key of ['writerId', 'sourceId', 'sourceKind', 'model', 'reasoning', 'processingBackend', 'dayBoundaryHour', 'timezone', 'dataRemote', 'host', '__proto__', 'cursorAutoExport']) await assert.rejects(updateSettings(f.config, JSON.parse(JSON.stringify({ [key]: 'private-test-value' }))), { code: 'SETTINGS_UNKNOWN_KEY' });
  for (const port of [0, 65536, 2.5, '4318', true, null, NaN, Infinity]) await assert.rejects(updateSettings(f.config, { port }), { code: 'SETTINGS_INVALID' });
  for (const syncIntervalMs of [-1, 1, 999, 86400001, 1000.5, '300000', null, NaN, Infinity]) await assert.rejects(updateSettings(f.config, { syncIntervalMs }), { code: 'SETTINGS_INVALID' });
  for (const uiLanguage of ['', 'EN', 'en-US', 'fr', null, false, 1, {}, []]) await assert.rejects(updateSettings(f.config, { uiLanguage }), { code: 'SETTINGS_INVALID' });
  assert.equal(await fs.readFile(f.config.configFile, 'utf8'), before);
});

test('empty and unchanged patches leave both repositories untouched', async t => {
  const f = await fixture(t), before = await fs.readFile(f.config.configFile, 'utf8');
  for (const patch of [{}, { port: 4318 }, { uiLanguage: 'auto' }]) assert.deepEqual((await updateSettings(f.config, patch)).changed_keys, []);
  assert.equal(await fs.readFile(f.config.configFile, 'utf8'), before);
  assert.equal(await readPreferencesDocument(f.config), null);
  await updateSettings(f.config, { uiLanguage: 'en' });
  const preferenceBytes = await fs.readFile(path.join(f.config.dataRoot, 'preferences.json'), 'utf8');
  await updateSettings(f.config, { uiLanguage: 'en' });
  assert.equal(await fs.readFile(path.join(f.config.dataRoot, 'preferences.json'), 'utf8'), preferenceBytes);
});

test('settings and migration respect configuration/action/collector/writer/shared operation locks', async t => {
  const f = await fixture(t);
  for (const file of [path.join(f.config.localRoot, 'configuration.lock'), ...['settings.lock', 'data-action.lock', 'collector.lock'].map(name => path.join(f.config.runtimeRoot, name)), path.join(f.config.dataRoot, '.runtime', f.config.sourceId, 'writer.lock'), path.join(f.config.dataRoot, '.runtime', 'shared', 'user-data.lock')]) {
    const owner = await acquireLock(f.config, file);
    try {
      await assert.rejects(updateSettings(f.config, { port: 4328 }), { code: 'SETTINGS_BUSY' });
      await assert.rejects(migrateSettings(f.config), { code: 'SETTINGS_BUSY' });
      assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).instanceId, owner.instanceId);
    } finally { await owner.release(); }
  }
  await fs.writeFile(path.join(f.config.runtimeRoot, 'collector.lock'), JSON.stringify({ pid: 2147483647, instanceId: 'dead' }));
  assert.equal((await updateSettings(f.config, { port: 4328 })).settings.port, 4328);
});

test('parallel updates retain every successful shared or source patch', async t => {
  const f = await fixture(t), patches = [{ port: 4328 }, { uiLanguage: 'en' }];
  const results = await Promise.allSettled(patches.map(patch => updateSettings(f.config, patch)));
  const settings = (await readSettings(f.config)).settings;
  assert.ok(results.some(result => result.status === 'fulfilled'));
  results.forEach((result, index) => {
    if (result.status === 'fulfilled') for (const [key, value] of Object.entries(patches[index])) assert.equal(settings[key], value);
    else assert.equal(result.reason.code, 'SETTINGS_BUSY');
  });
});

test('settings rejects foreign identities, corrupt JSON and directory links', async t => {
  const f = await fixture(t);
  await assert.rejects(readSettings({ ...f.config, sourceId: 'foreign' }), { code: 'SETTINGS_SOURCE_INVALID' });
  await assert.rejects(readSettings({ ...f.config, configFile: path.join(f.root, 'public.json') }), { code: 'SETTINGS_SOURCE_INVALID' });
  const linkedRoot = path.join(f.root, 'linked-data');
  try { await fs.symlink(f.config.dataRoot, linkedRoot, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) return; throw error; }
  await assert.rejects(updateSettings({ ...f.config, dataRoot: linkedRoot }, { uiLanguage: 'en' }), { code: 'SOURCE_SYMLINK' });
  await fs.writeFile(f.config.configFile, 'private-test-corrupt-config');
  await assert.rejects(readSettings(f.config), error => error.code === 'SETTINGS_SOURCE_INVALID' && !error.message.includes('private-test'));
});

test('startup config uses source-scoped Data preferences and explicit port override', async t => {
  const f = await fixture(t, { cursor: true });
  await fs.writeFile(path.join(f.config.localRoot, 'config.json'), JSON.stringify({ sourceId: 'codex-default', sourceKind: 'codex', writerId: 'default-writer' }));
  await updateSettings(f.config, { port: 4328, syncIntervalMs: 1000, cursorAutoExport: true, uiLanguage: 'en' });
  const roots = { scriptsRoot: f.config.scriptsRoot, workspaceRoot: f.root };
  const config = await loadConfig({ sourceId: f.config.sourceId, viewer: true, roots });
  for (const [key, value] of Object.entries({ port: 4328, syncIntervalMs: 1000, cursorAutoExport: true, uiLanguage: 'en' })) assert.equal(config[key], value);
  assert.equal((await loadConfig({ sourceId: f.config.sourceId, viewer: true, port: 4330, roots })).port, 4330);
});

test('CLI settings writes data preferences and keeps named-source identity private', async t => {
  const f = await fixture(t, { cursor: true });
  await copyRuntimeInstall(f.config.scriptsRoot);
  await fs.copyFile(path.join(scriptsRoot, 'cli.mjs'), path.join(f.config.scriptsRoot, 'cli.mjs'));
  await fs.writeFile(path.join(f.config.localRoot, 'config.json'), JSON.stringify({ sourceId: 'codex-default', writerId: 'default-writer', sourceKind: 'codex' }));
  const run = args => spawnSync(process.execPath, ['cli.mjs', 'settings', '--source', f.config.sourceId, ...args], { cwd: f.config.scriptsRoot, encoding: 'utf8', windowsHide: true });
  const updating = run(['--set', JSON.stringify({ port: 4329, uiLanguage: 'en' })]);
  assert.equal(updating.status, 0, updating.stderr);
  assert.equal(JSON.parse(updating.stdout).settings.uiLanguage, 'en');
  assert.ok(!updating.stdout.includes('private-test'));
  assert.deepEqual(await privateConfig(f), f.saved);
  const invalid = run(['--set', '{private-test-invalid']); assert.equal(invalid.status, 1); assert.ok(!invalid.stderr.includes('private-test'));
});

test('source initializers preserve Data preferences and never recreate local public fields', async t => {
  const f = await fixture(t, { cursor: true });
  await copyRuntimeInstall(f.config.scriptsRoot);
  await fs.copyFile(path.join(scriptsRoot, 'cli.mjs'), path.join(f.config.scriptsRoot, 'cli.mjs'));
  await fs.writeFile(path.join(f.config.localRoot, 'config.json'), JSON.stringify({ sourceId: 'codex-default', writerId: 'default-writer', sourceKind: 'codex' }));
  await fs.writeFile(path.join(f.config.localRoot, 'cursor-profile.json'), JSON.stringify({ sourceId: f.config.sourceId }));
  await updateSettings(f.config, { port: 4329, syncIntervalMs: 600000, cursorAutoExport: true, uiLanguage: 'zh', heartbeatEnabled: false, milestonesEnabled: false });
  const run = args => spawnSync(process.execPath, ['cli.mjs', ...args], { cwd: f.config.scriptsRoot, encoding: 'utf8', windowsHide: true });
  const cursor = run(['init-cursor']); assert.equal(cursor.status, 0, cursor.stderr);
  assert.equal(JSON.parse(cursor.stdout).port, 4329); assert.equal(JSON.parse(cursor.stdout).auto_export, true);
  let local = await privateConfig(f);
  for (const key of [...Object.keys(PREFERENCE_DEFAULTS), 'port', 'syncIntervalMs', 'cursorAutoExport']) assert.equal(local[key], undefined);
  assert.equal(local.writerId, f.saved.writerId);
  const reset = run(['init-cursor', '--port', '4331', '--no-auto-export']); assert.equal(reset.status, 0, reset.stderr);
  let settings = (await readSettings(f.config)).settings;
  assert.equal(settings.port, 4331); assert.equal(settings.cursorAutoExport, false); assert.equal(settings.uiLanguage, 'zh');
  const codex = run(['init-source', '--id', 'codex-new', '--kind', 'codex', '--port', '4332']); assert.equal(codex.status, 0, codex.stderr);
  local = JSON.parse(await fs.readFile(path.join(f.config.localRoot, 'profiles', 'codex-new.json'), 'utf8'));
  assert.equal(local.port, undefined); assert.equal(local.uiLanguage, undefined);
  assert.equal(JSON.parse(await fs.readFile(path.join(f.config.dataRoot, 'preferences', 'sources', 'codex-new.json'), 'utf8')).port, 4332);
  assert.equal((await readPreferencesDocument(f.config)).uiLanguage, 'zh');
  for (const key of ['heartbeatEnabled', 'milestonesEnabled', 'todoEnabled']) assert.equal((await readSettings(f.config)).settings[key], false, 'source initialization must preserve saved feature choices');
});

test('preferences merge independent known and unknown fields deterministically and reject reserved names', () => {
  const stamp = (time, id) => ({ updated_at: '2026-10-14T00:00:0' + time + '.000Z', change_id: id, updated_by: 'codex-test' });
  const a = { schema_version: 1, uiLanguage: 'zh', privateFeatureEnabled: false, field_versions: { uiLanguage: stamp(2, 'a'), privateFeatureEnabled: stamp(1, 'a') } };
  const b = { schema_version: 1, uiLanguage: 'en', privateFeatureEnabled: true, field_versions: { uiLanguage: stamp(1, 'b'), privateFeatureEnabled: stamp(2, 'b') } };
  const merged = mergePreferencesDocuments(a, b);
  assert.equal(merged.uiLanguage, 'zh'); assert.equal(merged.privateFeatureEnabled, true);
  assert.deepEqual(mergePreferencesDocuments(b, a), merged);
  assert.throws(() => mergePreferencesDocuments({ ...a, ['__proto__']: 'private' }, b), { code: 'PREFERENCES_INVALID' });
});
