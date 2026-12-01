import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { scriptsRoot, workspaceRoot, atomicJson } from '../core/common.mjs';
import { validatePreferencesDocument, mergePreferencesDocuments, readPreferences } from '../core/preferences.mjs';
import { getFeatures, isFeatureEnabled } from '../core/extensions.mjs';
import { FEATURE_DATA_MANIFEST, migrateFeatureData, validateFeatureDataManifest, mergeFeatureDataManifests, featureDataOwner, safeFeaturePath } from '../core/feature-data.mjs';
import { captureUserData, mergeUserDataCapture, validateUserDataTree, isSharedUserDataPath, isUserDataPath } from '../core/user-data-sync.mjs';
import { copyRuntimeInstall } from './helpers/install.mjs';

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'feature-compat-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const dataRoot = path.join(root, 'data'); await fs.mkdir(dataRoot);
  return { workspaceRoot, scriptsRoot, dataRoot, runtimeRoot: root, sourceId: 'probe-source' };
}
const stamp = time => ({ updated_at: `2026-10-15T00:00:0${time}.000Z`, change_id: 'change-' + time, updated_by: 'probe-source' });

test('unknown preferences and their stamps survive a round trip without becoming executable settings', async t => {
  const config = await fixture(t);
  const before = { schema_version: 1, uiLanguage: 'auto', privateProbeEnabled: true, privateProbeOptions: { mode: 'custom' }, field_versions: { privateProbeEnabled: stamp(1) } };
  validatePreferencesDocument(before);
  const merged = mergePreferencesDocuments(before, { schema_version: 1, privateProbeEnabled: false, field_versions: { privateProbeEnabled: stamp(2) } });
  assert.equal(merged.privateProbeEnabled, false);
  assert.deepEqual(merged.privateProbeOptions, before.privateProbeOptions);
  assert.deepEqual(merged.field_versions.privateProbeEnabled, stamp(2));
  await atomicJson(path.join(config.dataRoot, 'preferences.json'), merged);
  const settings = await readPreferences(config);
  assert.equal(settings.privateProbeEnabled, undefined);
  for (const feature of getFeatures()) if (feature.enabledSetting) assert.equal(settings[feature.enabledSetting], false);
  assert.equal(isFeatureEnabled({ enabledSetting: 'privateProbeEnabled' }, {}), false);
  assert.equal(isFeatureEnabled({ enabledSetting: 'privateProbeEnabled' }, { privateProbeEnabled: 'true' }), false);
  assert.equal(isFeatureEnabled({ enabledSetting: 'privateProbeEnabled' }, { privateProbeEnabled: true }), true);
  assert.throws(() => validatePreferencesDocument({ schema_version: 1, uiLanguage: 'invalid' }), { code: 'SETTINGS_INVALID' });
  assert.throws(() => validatePreferencesDocument({ schema_version: 1, field_versions: { orphan: stamp(1) } }), { code: 'PREFERENCES_INVALID' });
  assert.throws(() => validatePreferencesDocument(JSON.parse('{"schema_version":1,"__proto__":{}}')), { code: 'PREFERENCES_INVALID' });
});

test('a public ownership migration preserves old bytes and permits absent modules to keep their namespaces', async t => {
  const config = await fixture(t);
  config.featureModules = [{ id: 'private-probe', legacyDataRoots: ['old-probe/'] }];
  await fs.mkdir(path.join(config.dataRoot, 'old-probe'));
  const bytes = Buffer.from('opaque bytes are not a JSON document\n');
  await fs.writeFile(path.join(config.dataRoot, 'old-probe', 'saved.bin'), bytes);
  const migrated = await migrateFeatureData(config);
  assert.equal(migrated.manifest.legacy_roots['old-probe/'], 'private-probe');
  assert.equal((await migrateFeatureData(config)).changed, false);
  assert.deepEqual(await fs.readFile(path.join(config.dataRoot, 'old-probe', 'saved.bin')), bytes);
  await fs.mkdir(path.join(config.dataRoot, 'features', 'absent'), { recursive: true });
  await fs.writeFile(path.join(config.dataRoot, 'features', 'absent', 'saved.bin'), bytes);
  await validateUserDataTree(config, config.dataRoot);
  const captured = await captureUserData(config);
  assert.deepEqual(captured.files.map(file => file.path), [FEATURE_DATA_MANIFEST]);
  assert.equal(isSharedUserDataPath('features/absent/saved.bin'), true);
  assert.equal(isSharedUserDataPath('old-probe/saved.bin', migrated.manifest), true);
  assert.equal(featureDataOwner('features/absent/../escape'), null);
  assert.equal(featureDataOwner('sources/another/day.json', migrated.manifest), null);
});

test('extension ownership cannot claim reserved roots or silently change owners', () => {
  for (const root of ['sources/', 'integrated/', 'preferences/', '../escape/', 'features/']) assert.throws(() => validateFeatureDataManifest({ schema_version: 1, legacy_roots: { [root]: 'probe' } }), { code: 'FEATURE_DATA_MANIFEST_INVALID' });
  assert.throws(() => mergeFeatureDataManifests({ schema_version: 1, legacy_roots: { 'old-probe/': 'first' } }, { schema_version: 1, legacy_roots: { 'old-probe/': 'second' } }), { code: 'FEATURE_DATA_OWNER_CONFLICT' });
});

test('opaque namespaces reject unsafe paths and malformed top-level roots', async t => {
  const config = await fixture(t);
  for (const relative of ['features/absent/name:stream', 'features/absent/CON.txt', 'features/absent/end.', 'features/absent/end ', 'features/absent/new\nline', 'features/absent/.private', 'features/absent/../escape']) {
    assert.equal(safeFeaturePath(relative), false, relative); assert.equal(featureDataOwner(relative), null);
  }
  const base = path.join(config.dataRoot, 'features'); await fs.mkdir(base);
  const malformed = path.join(base, 'unclaimed.bin'); await fs.writeFile(malformed, 'bad root');
  await assert.rejects(validateUserDataTree(config, config.dataRoot), { code: 'SYNC_USER_DATA_SCOPE' });
  await fs.unlink(malformed); await fs.writeFile(path.join(base, 'absent'), 'directory expected');
  await assert.rejects(validateUserDataTree(config, config.dataRoot), { code: 'SYNC_USER_DATA_INVALID' });
});

test('capture decoding rejects another source and duplicate paths before merge', async t => {
  const config = await fixture(t), remote = path.join(config.runtimeRoot, 'incoming'); await fs.mkdir(remote);
  const other = { path: 'preferences/sources/other-source.json', bytes: Buffer.from(JSON.stringify({ schema_version: 1, source_id: 'other-source', port: 4400 })) };
  assert.equal(isUserDataPath(config, other.path), false);
  await assert.rejects(mergeUserDataCapture(config, { files: [other] }, remote), { code: 'SYNC_USER_DATA_SCOPE' });
  const shared = { path: 'preferences.json', bytes: Buffer.from('{"schema_version":1,"uiLanguage":"auto"}') };
  await assert.rejects(mergeUserDataCapture(config, { files: [shared, shared] }, remote), { code: 'SYNC_USER_DATA_SCOPE' });
});

test('an install without extensions can onboard and roundtrip preferences while preserving opaque Git blobs', async t => {
  const config = await fixture(t), root = config.runtimeRoot, scripts = path.join(root, 'AIdiaryScripts'); await copyRuntimeInstall(scripts);
  const features = path.resolve(scripts, 'features'); assert.ok(features.startsWith(path.resolve(root) + path.sep));
  await fs.rm(features, { recursive: true, force: true }); await fs.mkdir(features);
  const load = relative => import(pathToFileURL(path.join(scripts, relative)).href);
  const global = path.join(root, 'git-global.config'); await fs.writeFile(global, '');
  const git = (args, cwd = root, binary = false) => {
    const result = spawnSync('git', ['-c', 'safe.directory=' + cwd.replaceAll('\\', '/'), '-c', 'user.name=Compatibility tests', '-c', 'user.email=tests@localhost', '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=' + path.join(root, 'no-hooks'), ...args], { cwd, windowsHide: true, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: global, TEMP: root, TMP: root, TMPDIR: root } });
    assert.equal(result.status, 0, result.stderr?.toString('utf8')); return binary ? result.stdout : result.stdout.toString('utf8').trim();
  };
  const remote = path.join(root, 'remote.git'), seed = path.join(root, 'seed'); await fs.mkdir(seed);
  git(['init', '--bare', '--initial-branch=main', remote]); git(['init', '--initial-branch=main'], seed);
  const namespace = 'features/absent/saved.bin', legacy = 'old-probe/saved.dat', bytes = Buffer.from([0, 255, 128, 13, 10, 42]);
  await atomicJson(path.join(seed, '.aidiary.json'), { schema_version: 1, application: 'aidiary', diary_id: '01234567-89ab-4cde-8f01-234567890abc' });
  await atomicJson(path.join(seed, FEATURE_DATA_MANIFEST), { schema_version: 1, legacy_roots: { 'old-probe/': 'absent' } });
  await atomicJson(path.join(seed, 'preferences.json'), { schema_version: 1, uiLanguage: 'auto', absentEnabled: true, absentOptions: { mode: 'preserved' }, field_versions: { absentEnabled: stamp(1) } });
  for (const relative of [namespace, legacy]) { await fs.mkdir(path.dirname(path.join(seed, relative)), { recursive: true }); await fs.writeFile(path.join(seed, relative), bytes); }
  git(['add', '.'], seed); git(['commit', '-m', 'Seed opaque feature data'], seed); git(['remote', 'add', 'origin', remote], seed); git(['push', 'origin', 'main'], seed);
  const original = new Map([namespace, legacy].map(relative => [relative, git(['rev-parse', 'main:' + relative], remote)]));
  const isolated = { ...config, scriptsRoot: scripts, runtimeRoot: path.join(root, 'runtime'), dataRemote: remote, sourceKind: 'imported', writerId: 'compat-writer' };
  const { inspectDiaryRepository, initializeDiaryRepository } = await load('app/onboarding-repository.mjs');
  const inspected = await inspectDiaryRepository(isolated, { remote, allowLocalBare: true }); assert.equal(inspected.type, 'aidiary');
  assert.equal((await initializeDiaryRepository(isolated, { remote, allowLocalBare: true })).diary_id, inspected.diary_id);
  const preferences = await load('core/preferences.mjs');
  await preferences.withUserDataLock(isolated, () => preferences.writePreferencePatch(isolated, { uiLanguage: 'zh' }));
  const { runSync, readRemoteSnapshot } = await load('core/sync.mjs');
  const synced = await runSync(isolated); assert.equal(synced.state, 'synced', JSON.stringify(synced)); assert.equal(synced.pending, false);
  const snapshot = await readRemoteSnapshot(isolated); assert.ok(snapshot);
  for (const relative of [namespace, legacy]) {
    assert.equal(git(['rev-parse', 'main:' + relative], remote), original.get(relative)); assert.deepEqual(await fs.readFile(path.join(snapshot.root, relative)), bytes);
  }
  const published = JSON.parse(git(['show', 'main:preferences.json'], remote)); assert.equal(published.uiLanguage, 'zh'); assert.equal(published.absentEnabled, true); assert.deepEqual(published.absentOptions, { mode: 'preserved' }); assert.deepEqual(published.field_versions.absentEnabled, stamp(1));
  assert.equal((await preferences.readPreferences(isolated)).absentEnabled, undefined);
  // A machine without the module never uploads or rewrites its local opaque bytes.
  await fs.mkdir(path.dirname(path.join(config.dataRoot, namespace)), { recursive: true }); await fs.writeFile(path.join(config.dataRoot, namespace), 'local unknown bytes');
  const again = await runSync(isolated); assert.equal(again.state, 'synced'); assert.equal(again.pending, false);
  assert.deepEqual(git(['show', 'main:' + namespace], remote, true), bytes); assert.equal(await fs.readFile(path.join(config.dataRoot, namespace), 'utf8'), 'local unknown bytes');
});
