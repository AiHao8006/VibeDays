import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readSettings, updateSettings, migrateSettings } from '../../../core/settings.mjs';
import { loadConfig } from '../../../core/common.mjs';
import { readPreferencesDocument } from '../../../core/preferences.mjs';
import { copyRuntimeInstall } from '../../../tests/helpers/install.mjs';
import { fixture, privateConfig } from '../../../tests/helpers/settings.mjs';

test('todo is missing-safe, strictly boolean and shared across independent sources', async t => {
  const f = await fixture(t), bytes = await fs.readFile(f.config.configFile, 'utf8');
  assert.equal((await readSettings(f.config)).settings.todoEnabled, false);
  assert.deepEqual((await updateSettings(f.config, { todoEnabled: false })).changed_keys, []);
  assert.equal(await readPreferencesDocument(f.config), null);
  for (const todoEnabled of ['true', 1, null]) await assert.rejects(updateSettings(f.config, { todoEnabled }), { code: 'SETTINGS_INVALID' });
  assert.equal(await fs.readFile(f.config.configFile, 'utf8'), bytes);
  const changed = await updateSettings(f.config, { todoEnabled: true });
  assert.equal(changed.restart_required, false); assert.deepEqual(changed.changed_keys, ['todoEnabled']);
  assert.equal((await readPreferencesDocument(f.config)).todoEnabled, true);
  const secondFile = path.join(f.config.localRoot, 'profiles', 'codex-second.json');
  await fs.writeFile(secondFile, JSON.stringify({ sourceId: 'codex-second', sourceKind: 'codex', writerId: 'second', port: 4329 }));
  const second = { ...f.config, sourceId: 'codex-second', configFile: secondFile };
  assert.equal((await readSettings(second)).settings.todoEnabled, true);
  await updateSettings(second, { todoEnabled: false });
  assert.equal((await readSettings(f.config)).settings.todoEnabled, false);
  assert.equal(await fs.readFile(f.config.configFile, 'utf8'), bytes);
});

test('todo unchanged patches do not rewrite shared data and migration preserves its shared flag', async t => {
  const f = await fixture(t);
  await updateSettings(f.config, { todoEnabled: true });
  await fs.writeFile(f.config.configFile, JSON.stringify({ ...f.saved, todoEnabled: false }));
  await migrateSettings(f.config);
  assert.equal((await privateConfig(f)).todoEnabled, undefined);
  assert.equal((await readSettings(f.config)).settings.todoEnabled, true);
  const bytes = await fs.readFile(path.join(f.config.dataRoot, 'preferences.json'), 'utf8');
  assert.deepEqual((await updateSettings(f.config, { todoEnabled: true })).changed_keys, []);
  assert.equal(await fs.readFile(path.join(f.config.dataRoot, 'preferences.json'), 'utf8'), bytes);
  await updateSettings(f.config, { todoEnabled: false });
  assert.equal((await readSettings(f.config)).settings.todoEnabled, false);
});

test('explicit migration carries a legacy todo flag into missing shared Data preferences', async t => {
  const f = await fixture(t);
  await fs.writeFile(f.config.configFile, JSON.stringify({ ...f.saved, todoEnabled: true }));
  assert.equal(await readPreferencesDocument(f.config), null);
  await migrateSettings(f.config);
  assert.equal((await privateConfig(f)).todoEnabled, undefined);
  assert.equal((await readSettings(f.config)).settings.todoEnabled, true);
  assert.equal((await readPreferencesDocument(f.config)).todoEnabled, true);
});

test('todo Data setting survives startup, CLI changes and new source initialization', async t => {
  const f = await fixture(t, { cursor: true });
  await copyRuntimeInstall(f.config.scriptsRoot);
  await fs.writeFile(path.join(f.config.localRoot, 'config.json'), JSON.stringify({ sourceId: 'codex-default', writerId: 'default-writer', sourceKind: 'codex' }));
  await fs.writeFile(path.join(f.config.localRoot, 'cursor-profile.json'), JSON.stringify({ sourceId: f.config.sourceId }));
  const run = args => spawnSync(process.execPath, ['cli.mjs', ...args], { cwd: f.config.scriptsRoot, encoding: 'utf8', windowsHide: true });
  const changed = run(['settings', '--source', f.config.sourceId, '--set', JSON.stringify({ todoEnabled: true })]);
  assert.equal(changed.status, 0, changed.stderr); assert.equal(JSON.parse(changed.stdout).settings.todoEnabled, true);
  assert.deepEqual(await privateConfig(f), f.saved);
  const loaded = await loadConfig({ sourceId: f.config.sourceId, viewer: true, roots: { scriptsRoot: f.config.scriptsRoot, workspaceRoot: f.root } });
  assert.equal(loaded.todoEnabled, true);
  for (const args of [['init-cursor'], ['init-source', '--id', 'codex-new', '--kind', 'codex']]) {
    const initialized = run(args); assert.equal(initialized.status, 0, initialized.stderr);
    assert.equal((await readPreferencesDocument(f.config)).todoEnabled, true);
  }
  assert.equal((await privateConfig(f)).todoEnabled, undefined);
  const fresh = JSON.parse(await fs.readFile(path.join(f.config.localRoot, 'profiles', 'codex-new.json'), 'utf8'));
  assert.equal(fresh.todoEnabled, undefined);
});
