import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import companion from '../index.mjs';
import { applyCompanionSettings, companionSettingsFile, describeCompanionSettings, readCompanionSettings, validateCompanionSettings } from '../backend/settings.mjs';
import { readConfiguration } from '../../../app/configuration.mjs';

const scriptsRoot = fileURLToPath(new URL('../../../', import.meta.url));
async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const workspaceRoot = await fs.mkdtemp(path.join(parent, 'companion-settings-'));
  t.after(() => fs.rm(workspaceRoot, { recursive: true, force: true }));
  return { workspaceRoot, scriptsRoot: path.join(workspaceRoot, 'Scripts'), localRoot: path.join(workspaceRoot, 'Scripts', '.local'), runtimeRoot: path.join(workspaceRoot, 'runtime'), dataRoot: path.join(workspaceRoot, 'Data'), codexHome: path.join(workspaceRoot, 'login'), codexExe: process.execPath };
}
async function save(config, value) {
  const file = companionSettingsFile(config); await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(value)); return file;
}

test('private configuration description is lazy, default-compatible and never persists defaults', async t => {
  const config = await fixture(t), value = await companion.privateConfiguration.describe(config);
  assert.deepEqual(value.settings, { model: 'luna-latest', reasoning: 'low', codexHome: null, codexExecutable: null, timeoutMs: 90000, maxPromptBytes: 131072 });
  assert.equal(value.file, path.join(config.runtimeRoot, 'features', 'companion', 'settings.json'));
  assert.equal(value.restart_required, false);
  assert.deepEqual(Object.keys(value.fields).sort(), Object.keys(value.settings).sort());
  assert.ok(Object.values(value.fields).every(field => field.help && Object.hasOwn(field, 'default') && Object.hasOwn(field, 'effective')));
  assert.equal(value.fields.codexHome.effective, config.codexHome);
  assert.equal(value.fields.codexExecutable.effective, config.codexExe);
  await assert.rejects(fs.stat(config.runtimeRoot), { code: 'ENOENT' });
  await assert.rejects(fs.stat(config.dataRoot), { code: 'ENOENT' });
});

test('generic configuration inspection includes the companion settings and keyed field catalog', async t => {
  const config = await fixture(t);
  Object.assign(config, { runtimeRoot: path.join(config.localRoot, 'profiles', 'synthetic-source'), sourceId: 'synthetic-source', sourceKind: 'codex', featureModules: [companion] });
  const { document } = await readConfiguration(config);
  assert.equal(document.settings.features.companion.model, 'luna-latest');
  assert.equal(document.settings.features.companion.reasoning, 'low');
  assert.deepEqual(document.catalog.features.companion.fields.reasoning.enum, ['low', 'high']);
  assert.equal(document.catalog.features.companion.fields.model.default, 'luna-latest');
  assert.ok(document.catalog.features.companion.documentation.endsWith('/features/companion/README.md'));
  assert.ok(!document.modules.errors.some(error => error.id === 'companion'));
  await assert.rejects(fs.stat(config.runtimeRoot), { code: 'ENOENT' });
});

test('Luna pins, scoped high effort, private path references and bounded budgets validate', () => {
  const value = validateCompanionSettings({ model: 'gpt-6.1-luna-2026-11-01', reasoning: 'high', codexHome: path.resolve('login'), codexExecutable: process.execPath, timeoutMs: 120000, maxPromptBytes: 65536 });
  assert.equal(value.reasoning, 'high'); assert.equal(value.model, 'gpt-6.1-luna-2026-11-01');
  for (const patch of [{ model: 'gpt-6-sol' }, { model: 'gpt-6-luna-preview' }, { reasoning: 'medium' }, { reasoning: 'max' }, { timeoutMs: 999 }, { timeoutMs: 900001 }, { maxPromptBytes: 4095 }, { maxPromptBytes: 131073 }, { codexHome: 'relative/login' }, { codexExecutable: path.resolve('codex.cmd') }, { codexExecutable: 'bad\u0000path' }]) {
    assert.throws(() => validateCompanionSettings(patch), { code: 'COMPANION_SETTINGS_INVALID' });
  }
  assert.throws(() => validateCompanionSettings(JSON.parse('{"__proto__":{}}')), { code: 'COMPANION_SETTINGS_INVALID' });
});

test('apply preserves unknown wrapper and setting data and writes only private state', async t => {
  const config = await fixture(t), file = await save(config, { schemaVersion: 1, futureOwner: { revision: 7 }, settings: { reasoning: 'low', futureModel: { enabled: false } } });
  const before = await describeCompanionSettings(config);
  const result = await companion.privateConfiguration.apply(config, { ...before.settings, reasoning: 'high' }, { expected: before.settings });
  assert.equal(result.changed, true); assert.equal(result.restart_required, false);
  const saved = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.deepEqual(saved.futureOwner, { revision: 7 }); assert.deepEqual(saved.settings.futureModel, { enabled: false });
  assert.equal(saved.settings.reasoning, 'high');
  assert.equal((await applyCompanionSettings(config, result.settings, { expected: result.settings })).changed, false);
  await assert.rejects(fs.stat(config.dataRoot), { code: 'ENOENT' });
});

test('compare-and-swap merges independent edits and refuses conflicting stale edits', async t => {
  const config = await fixture(t), original = await readCompanionSettings(config);
  await applyCompanionSettings(config, { ...original, reasoning: 'high', addedLater: { note: 'retain' } });
  await applyCompanionSettings(config, { ...original, timeoutMs: 180000 }, { expected: original });
  const merged = await readCompanionSettings(config);
  assert.equal(merged.reasoning, 'high'); assert.equal(merged.timeoutMs, 180000); assert.deepEqual(merged.addedLater, { note: 'retain' });
  await assert.rejects(applyCompanionSettings(config, { ...original, timeoutMs: 120000 }, { expected: original }), { code: 'COMPANION_SETTINGS_CONFLICT' });
  assert.equal((await readCompanionSettings(config)).timeoutMs, 180000);
});

test('trusted binding checks run under the configuration lock before any setting write', async t => {
  const config = await fixture(t), error = Object.assign(new Error('Synthetic binding changed'), { code: 'CONFIGURATION_SOURCE_CHANGED' });
  let checks = 0;
  const assertContext = async () => { checks++; throw error; };
  await assert.rejects(applyCompanionSettings(config, { reasoning: 'high' }, { assertContext }), { code: 'CONFIGURATION_SOURCE_CHANGED' });
  await assert.rejects(fs.stat(companionSettingsFile(config)), { code: 'ENOENT' });
  await applyCompanionSettings(config, { reasoning: 'high' });
  const before = await fs.readFile(companionSettingsFile(config), 'utf8');
  await assert.rejects(applyCompanionSettings(config, { reasoning: 'low' }, { assertContext }), { code: 'CONFIGURATION_SOURCE_CHANGED' });
  assert.equal(await fs.readFile(companionSettingsFile(config), 'utf8'), before); assert.equal(checks, 2);
});

test('malformed and future-version documents fail closed without rewriting', async t => {
  const config = await fixture(t);
  for (const value of [{ schemaVersion: 2, settings: { future: true } }, { schemaVersion: 1, settings: { reasoning: 'ultra' } }, { schemaVersion: 1 }, []]) {
    const file = await save(config, value), before = await fs.readFile(file, 'utf8');
    await assert.rejects(readCompanionSettings(config), { code: value.schemaVersion === 2 ? 'COMPANION_SETTINGS_VERSION_UNSUPPORTED' : 'COMPANION_SETTINGS_INVALID' });
    await assert.rejects(applyCompanionSettings(config, { reasoning: 'high' }));
    assert.equal(await fs.readFile(file, 'utf8'), before);
  }
  const file = companionSettingsFile(config); await fs.writeFile(file, '{ broken');
  await assert.rejects(readCompanionSettings(config), { code: 'COMPANION_SETTINGS_INVALID' });
  assert.equal(await fs.readFile(file, 'utf8'), '{ broken');
});

test('settings cannot escape the workspace or pass through directory links', async t => {
  const config = await fixture(t);
  await assert.rejects(readCompanionSettings({ ...config, runtimeRoot: path.dirname(config.workspaceRoot) }), { code: 'COMPANION_SETTINGS_PATH_INVALID' });
  const target = path.join(config.workspaceRoot, 'target'); await fs.mkdir(target);
  await fs.mkdir(config.runtimeRoot, { recursive: true });
  const link = path.join(config.runtimeRoot, 'features');
  try { await fs.symlink(target, link, 'junction'); } catch (error) { if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) return t.skip('Directory links unavailable on this host'); throw error; }
  await assert.rejects(readCompanionSettings(config), { code: 'COMPANION_SETTINGS_PATH_INVALID' });
  await assert.rejects(applyCompanionSettings(config, { reasoning: 'high' }), { code: 'COMPANION_SETTINGS_PATH_INVALID' });
  assert.deepEqual(await fs.readdir(target), []);
});
