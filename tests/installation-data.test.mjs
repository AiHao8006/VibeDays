import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { scriptsRoot, atomicJson, loadConfig } from '../core/common.mjs';
import { resolveInstallationDataRoot, resolvePublishedDataRoot } from '../shared/installation-data.mjs';
import { copyRuntimeInstall } from './helpers/install.mjs';

async function fixture(t, { install = false } = {}) {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'data-directory-'));
  t.after(async () => { assert.ok(path.resolve(root).startsWith(path.resolve(parent) + path.sep)); await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  const roots = { workspaceRoot: root, scriptsRoot: path.join(root, 'VibeDaysScripts') };
  await fs.mkdir(roots.scriptsRoot);
  if (install) await copyRuntimeInstall(roots.scriptsRoot);
  return { root, roots, directory: name => path.join(root, name), profile: (value, name = null) => atomicJson(path.join(roots.scriptsRoot, '.local', ...(name ? ['profiles', name + '.json'] : ['config.json'])), value) };
}

async function tree(root) {
  const result = {};
  const walk = async directory => {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(file);
      else result[path.relative(root, file)] = (await fs.readFile(file)).toString('base64');
    }
  };
  await walk(root); return result;
}

const legacy = { sourceId: 'codex-synthetic-old', writerId: 'synthetic-old-writer', sourceKind: 'codex', diaryId: 'synthetic-old-diary', dataRemote: 'https://github.com/synthetic-data-directory/old-diary.git', runtimeMode: 'root' };

test('new installation resolution chooses VibeDaysData without creating paths or identities', async t => {
  const f = await fixture(t), before = await tree(f.root);
  const selected = await resolveInstallationDataRoot(f.roots, { allowMissing: true });
  assert.equal(selected.dataDirectory, 'VibeDaysData'); assert.equal(selected.dataRoot, f.directory('VibeDaysData')); assert.equal(selected.exists, false);
  assert.deepEqual(await tree(f.root), before);
  assert.equal((await loadConfig({ roots: f.roots, readOnly: true })).dataRoot, f.directory('VibeDaysData'));
  assert.deepEqual(await tree(f.root), before);
  await assert.rejects(loadConfig({ roots: f.roots }), { code: 'SOURCE_NOT_CONFIGURED' });
  assert.deepEqual(await tree(f.root), before);
  assert.equal((await loadConfig({ roots: f.roots, readOnly: true })).sourceKind, 'viewer');
  for (const dataDirectory of ['../elsewhere', 'data', '', '/VibeDaysData']) await assert.rejects(resolveInstallationDataRoot(f.roots, { dataDirectory, allowMissing: true }), { code: 'DATA_DIRECTORY_INVALID' });
});

test('legacy repository state alone pins the old directory and a missing completed checkout cannot be replaced', async t => {
  const f = await fixture(t);
  await atomicJson(path.join(f.roots.scriptsRoot, '.local', 'onboarding', 'state.json'), { schema_version: 1, diary_id: 'synthetic-bound-diary', remote: 'https://github.com/synthetic-data-directory/old.git', bindings: {} });
  await fs.mkdir(f.directory('VibeDaysData'));
  const before = await tree(f.root);
  await assert.rejects(loadConfig({ roots: f.roots }), { code: 'DATA_ROOT_MISSING' });
  assert.deepEqual(await tree(f.root), before);
  await fs.mkdir(f.directory('AIdiaryData'));
  assert.equal((await resolveInstallationDataRoot(f.roots)).dataDirectory, 'AIdiaryData');
});

test('legacy profiles retain their original data path, identity and exact configuration bytes', async t => {
  const f = await fixture(t); await f.profile(legacy); await fs.mkdir(f.directory('AIdiaryData'));
  await fs.mkdir(f.directory('VibeDaysData'));
  const before = await tree(f.root), config = await loadConfig({ roots: f.roots, readOnly: true });
  assert.equal(config.dataRoot, f.directory('AIdiaryData')); assert.equal(config.sourceId, legacy.sourceId); assert.equal(config.writerId, legacy.writerId);
  assert.equal(config.diaryId, legacy.diaryId); assert.equal(config.dataRemote, legacy.dataRemote);
  assert.deepEqual(await tree(f.root), before);
});

test('a missing bound legacy checkout fails before runtime or identity writes and ignores another checkout', async t => {
  const f = await fixture(t); await f.profile({ ...legacy, writerId: undefined }); await fs.mkdir(f.directory('VibeDaysData'));
  const before = await tree(f.root);
  await assert.rejects(loadConfig({ roots: f.roots }), { code: 'DATA_ROOT_MISSING' });
  await assert.rejects(resolveInstallationDataRoot(f.roots, { dataDirectory: 'VibeDaysData', allowMissing: true }), { code: 'DATA_ROOT_BINDING_CONFLICT' });
  assert.deepEqual(await tree(f.root), before);
});

test('new directory bindings choose exactly their saved path and never fall back when it disappears', async t => {
  const f = await fixture(t); await f.profile({ ...legacy, dataDirectory: 'VibeDaysData' });
  await fs.mkdir(f.directory('AIdiaryData')); await fs.mkdir(f.directory('VibeDaysData'));
  assert.equal((await loadConfig({ roots: f.roots, readOnly: true })).dataRoot, f.directory('VibeDaysData'));
  await fs.rmdir(f.directory('VibeDaysData'));
  const before = await tree(f.root);
  await assert.rejects(loadConfig({ roots: f.roots }), { code: 'DATA_ROOT_MISSING' });
  assert.deepEqual(await tree(f.root), before);
});

test('unbound coexistence requires a choice; conflicting profiles and setup state are rejected', async t => {
  const f = await fixture(t); await fs.mkdir(f.directory('AIdiaryData')); await fs.mkdir(f.directory('VibeDaysData'));
  await assert.rejects(resolveInstallationDataRoot(f.roots), { code: 'DATA_ROOT_AMBIGUOUS' });
  assert.equal((await resolveInstallationDataRoot(f.roots, { dataDirectory: 'VibeDaysData' })).dataRoot, f.directory('VibeDaysData'));
  await f.profile(legacy); await f.profile({ sourceId: 'cursor-synthetic-new', dataDirectory: 'VibeDaysData' }, 'cursor-synthetic-new');
  await assert.rejects(resolveInstallationDataRoot(f.roots), { code: 'DATA_ROOT_BINDING_CONFLICT' });
  await fs.unlink(path.join(f.roots.scriptsRoot, '.local', 'profiles', 'cursor-synthetic-new.json'));
  await atomicJson(path.join(f.roots.scriptsRoot, '.local', 'onboarding', 'state.json'), { schema_version: 1, data_directory: 'VibeDaysData', bindings: {} });
  await assert.rejects(resolveInstallationDataRoot(f.roots), { code: 'DATA_ROOT_BINDING_CONFLICT' });
});

test('configuration-free published discovery never reads private profiles and preserves explicit --data-root', async t => {
  const f = await fixture(t); await fs.mkdir(f.directory('VibeDaysData'));
  await fs.mkdir(path.join(f.roots.scriptsRoot, '.local')); await fs.writeFile(path.join(f.roots.scriptsRoot, '.local', 'config.json'), 'invalid private profile');
  assert.equal(await resolvePublishedDataRoot(f.root), f.directory('VibeDaysData'));
  await fs.mkdir(f.directory('AIdiaryData'));
  await assert.rejects(resolvePublishedDataRoot(f.root), { code: 'HISTORY_DATA_AMBIGUOUS' });
  assert.equal(await resolvePublishedDataRoot(f.root, f.directory('AIdiaryData')), f.directory('AIdiaryData'));
  await fs.rmdir(f.directory('AIdiaryData')); await fs.rmdir(f.directory('VibeDaysData'));
  await assert.rejects(resolvePublishedDataRoot(f.root), { code: 'HISTORY_DATA_NOT_FOUND' });
});

test('the real history reader discovers either data directory without opening private configuration', async t => {
  const f = await fixture(t, { install: true }); await fs.mkdir(f.directory('VibeDaysData'));
  await fs.mkdir(path.join(f.roots.scriptsRoot, '.local')); await fs.writeFile(path.join(f.roots.scriptsRoot, '.local', 'config.json'), 'invalid private profile');
  const { loadHistory } = await import(pathToFileURL(path.join(f.roots.scriptsRoot, 'core', 'history.mjs')));
  const options = { featureModules: [], timeline: async () => ({ days: [], projects: [], aliases: {}, integration: { state: 'missing' } }), preferencesReader: async () => ({ uiLanguage: 'en' }) };
  assert.equal((await loadHistory(options)).metadata.data_root, f.directory('VibeDaysData'));
  await fs.mkdir(f.directory('AIdiaryData'));
  await assert.rejects(loadHistory(options), { code: 'HISTORY_DATA_AMBIGUOUS' });
  assert.equal((await loadHistory({ ...options, dataRoot: f.directory('AIdiaryData') })).metadata.data_root, f.directory('AIdiaryData'));
});

test('real source and Cursor initialization inherit one new installation directory across default switches', async t => {
  const f = await fixture(t, { install: true });
  const run = args => {
    const value = spawnSync(process.execPath, ['cli.mjs', ...args], { cwd: f.roots.scriptsRoot, encoding: 'utf8', windowsHide: true, env: { ...process.env, USERPROFILE: f.directory('synthetic-user'), APPDATA: f.directory('synthetic-appdata'), TMP: f.root, TEMP: f.root, TMPDIR: f.root } });
    assert.equal(value.status, 0, value.stderr); return JSON.parse(value.stdout);
  };
  run(['init-source', '--id', 'codex-synthetic-new', '--kind', 'codex', '--default']);
  run(['init-source', '--id', 'imported-synthetic-new', '--kind', 'imported', '--default']);
  run(['init-cursor', '--id', 'cursor-synthetic-new']);
  const { loadConfig: installedConfig } = await import(pathToFileURL(path.join(f.roots.scriptsRoot, 'core', 'common.mjs')));
  for (const sourceId of ['codex-synthetic-new', 'imported-synthetic-new', 'cursor-synthetic-new']) {
    const config = await installedConfig({ sourceId, readOnly: true });
    assert.equal(config.dataRoot, f.directory('VibeDaysData')); assert.equal(config.dataDirectory, 'VibeDaysData');
  }
  assert.equal((await fs.stat(f.directory('VibeDaysData'))).isDirectory(), true);
  assert.equal(await fs.stat(f.directory('AIdiaryData')).catch(() => null), null);
});
