import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { acquireLock, atomicJson, loadConfig, readJson, scriptsRoot } from '../core/common.mjs';
import { desktopSettingsFile, ensureDesktopSettings, readDesktopSettings, resolveDesktopSettings, updateDesktopSettings, validateDesktopSettings, readDesktopProcessingChoice } from '../app/desktop-settings.mjs';
import { copyRuntimeInstall } from './helpers/install.mjs';

const luna = { backend: 'codex-cli', model: 'gpt-6-luna', reasoning: 'high' };
const session = { backend: 'agent-session', model: 'grok-4.7', reasoning: 'low' };
const api = { backend: 'xai-api', model: 'grok-4.7', reasoning: 'low' };
const composer = { backend: 'agent-session', model: 'composer-2.5', reasoning: 'default', fast: false };
async function fixture(t, extra = {}) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'desktop-settings-'));
  const installation = path.join(root, 'AIdiaryScripts'), runtimeRoot = path.join(installation, '.local');
  const config = { workspaceRoot: root, scriptsRoot: installation, localRoot: runtimeRoot, runtimeRoot, dataRoot: path.join(root, 'AIdiaryData'), configFile: path.join(runtimeRoot, 'config.json'), sourceId: 'codex-desktop-settings', sourceKind: 'codex', writerId: 'same-writer' };
  const saved = { sourceId: config.sourceId, sourceKind: config.sourceKind, writerId: config.writerId, ...extra };
  await fs.mkdir(runtimeRoot, { recursive: true }); await fs.mkdir(config.dataRoot);
  await atomicJson(config.configFile, saved);
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, config, saved, roots: { scriptsRoot: installation, workspaceRoot: root } };
}
async function publishedLuna(f, { writer = f.config.writerId, source = f.config.sourceId, model = luna.model } = {}) {
  const base = path.join(f.config.dataRoot, 'sources', f.config.sourceId), version = 'packet-' + 'a'.repeat(32);
  const root = path.join(base, 'versions', version), date = '2026-10-01';
  await atomicJson(path.join(base, 'active.json'), { schema_version: 1, version });
  await atomicJson(path.join(root, 'source.json'), { schema_version: 1, source_id: source, writer_id: writer });
  await atomicJson(path.join(root, 'publication.json'), { schema_version: 1, source_id: source, version, digest: 'a'.repeat(64), dates: [date] });
  await atomicJson(path.join(root, 'days', date + '.json'), { source_id: source, date, model, reasoning_effort: 'high' });
}

test('unconfigured discovery is read-only and installed/executable hints never select a processor', async t => {
  const f = await fixture(t, { codexExe: process.execPath, codexHome: fakesHome(), dataRemote: 'https://github.com/example/diary.git' });
  const before = await fs.readFile(f.config.configFile, 'utf8');
  const result = await resolveDesktopSettings(f.saved, f.config);
  assert.equal(result.desktopProcessing.configured, false); assert.equal(result.desktopProcessing.canAutoRefresh, false);
  assert.equal(result.origin, 'unconfigured'); assert.equal(result.exists, false);
  assert.equal(await fs.readFile(f.config.configFile, 'utf8'), before);
  await assert.rejects(fs.access(desktopSettingsFile(f.config)), { code: 'ENOENT' });
  assert.deepEqual(await fs.readdir(f.config.dataRoot), []);
});
function fakesHome() { return 'synthetic-codex-home-not-read'; }

test('explicit profile choices and legacy explicit options remain configured without writing discovery', async t => {
  const f = await fixture(t);
  for (const processing of [luna, api, session, composer]) {
    const result = await resolveDesktopSettings({ ...f.saved, processing }, f.config);
    assert.deepEqual(result.settings.processing, processing); assert.equal(result.origin, 'profile');
    assert.equal(result.desktopProcessing.configured, true);
    assert.equal(result.desktopProcessing.canAutoRefresh, processing.backend !== 'agent-session');
    assert.equal(result.desktopProcessing.canManualRefresh, true);
  }
  const legacy = await resolveDesktopSettings({ ...f.saved, model: luna.model, reasoning: luna.reasoning }, f.config);
  assert.deepEqual(legacy.settings.processing, luna); assert.equal(legacy.origin, 'legacy_explicit');
  await assert.rejects(fs.access(desktopSettingsFile(f.config)), { code: 'ENOENT' });
});

test('Composer desktop settings preserve explicit standard speed across writes and reloads', async t => {
  const f = await fixture(t, { processing: session }), before = await fs.readFile(f.config.configFile);
  const changed = await updateDesktopSettings(f.config, { processing: composer });
  assert.deepEqual(changed.settings.processing, composer); assert.equal(changed.readiness.canAutoRefresh, false);
  const loaded = await loadConfig({ roots: f.roots, readOnly: true });
  assert.deepEqual(loaded.processing, composer); assert.equal(loaded.fast, false); assert.equal(loaded.codexExe, null);
  assert.deepEqual(await fs.readFile(f.config.configFile), before);
  await assert.rejects(updateDesktopSettings(loaded, { processing: { ...composer, fast: true } }), { code: 'PROCESSING_MODEL_UNSUPPORTED' });
  assert.deepEqual((await readDesktopSettings(loaded)).settings.processing, composer);
});

test('implicit Luna migrates only when the published source and writer match', async t => {
  const f = await fixture(t), profileBefore = await fs.readFile(f.config.configFile, 'utf8');
  await publishedLuna(f, { writer: 'another-writer' });
  assert.equal((await resolveDesktopSettings(f.saved, f.config)).desktopProcessing.configured, false);
  await publishedLuna(f, { source: 'codex-foreign' });
  assert.equal((await resolveDesktopSettings(f.saved, f.config)).desktopProcessing.configured, false);
  await publishedLuna(f, { model: 'an-unselected-model' });
  assert.equal((await resolveDesktopSettings(f.saved, f.config)).desktopProcessing.configured, false);
  await publishedLuna(f);
  const discovered = await resolveDesktopSettings(f.saved, f.config);
  assert.equal(discovered.origin, 'legacy_publication'); assert.deepEqual(discovered.settings.processing, luna);
  const migrated = await ensureDesktopSettings(f.config);
  assert.equal(migrated.exists, true); assert.equal(migrated.origin, 'file'); assert.deepEqual(migrated.settings.processing, luna);
  assert.equal(await fs.readFile(f.config.configFile, 'utf8'), profileBefore);
  assert.deepEqual(Object.keys(await readJson(desktopSettingsFile(f.config))).sort(), ['autoSyncOnOpen', 'browser', 'processing', 'schemaVersion']);
});

test('editable defaults contain no identity or credentials and do not create a source', async t => {
  const f = await fixture(t);
  await fs.rm(f.config.configFile);
  const fresh = { ...f.config, sourceId: 'viewer', writerId: undefined };
  const result = await ensureDesktopSettings(fresh);
  assert.deepEqual(result.settings, { schemaVersion: 1, processing: null, autoSyncOnOpen: true, browser: 'system' });
  assert.equal(result.readiness.configured, false); assert.equal(result.source_id, null);
  await assert.rejects(fs.access(f.config.configFile), { code: 'ENOENT' });
  assert.deepEqual(await fs.readdir(f.config.dataRoot), []);
});

test('an explicit clear overrides an inherited processor and persists across fresh loads', async t => {
  const f = await fixture(t, { processing: luna }), before = await fs.readFile(f.config.configFile, 'utf8');
  const initial = await loadConfig({ roots: f.roots, readOnly: true });
  assert.equal(initial.desktopProcessing.canAutoRefresh, true);
  const changed = await updateDesktopSettings(initial, { processing: null });
  assert.deepEqual(changed.changed_keys, ['processing']); assert.equal(changed.restart_required, true);
  const fresh = await loadConfig({ roots: f.roots, readOnly: true });
  assert.equal(fresh.processing, null); assert.equal(fresh.desktopProcessing.canManualRefresh, false);
  assert.equal(fresh.desktopProcessing.canAutoRefresh, false); assert.equal(fresh.desktopProcessing.reason, 'not_configured');
  assert.equal(await fs.readFile(f.config.configFile, 'utf8'), before);
});

test('processor choice revisions distinguish explicit same-value clears from template and browser writes', async t => {
  const f = await fixture(t);
  await ensureDesktopSettings(f.config);
  assert.equal(await readDesktopProcessingChoice(f.config), null);
  await updateDesktopSettings(f.config, { browser: 'chrome' });
  assert.equal(await readDesktopProcessingChoice(f.config), null);
  await updateDesktopSettings(f.config, { processing: null });
  const first = await readDesktopProcessingChoice(f.config);
  assert.match(first, /^[a-f0-9-]{36}$/);
  await updateDesktopSettings(f.config, { browser: 'system' });
  assert.equal(await readDesktopProcessingChoice(f.config), first);
  await updateDesktopSettings(f.config, { processing: null });
  assert.notEqual(await readDesktopProcessingChoice(f.config), first);
});

test('invalid processor choice evidence is preserved and prevents a new processor write', async t => {
  const f = await fixture(t);
  await ensureDesktopSettings(f.config);
  const before = await fs.readFile(desktopSettingsFile(f.config), 'utf8');
  const marker = path.join(f.config.runtimeRoot, 'processing-choice.json'), invalid = { schemaVersion: 2, revision: 'future' };
  await atomicJson(marker, invalid);
  await assert.rejects(updateDesktopSettings(f.config, { processing: luna }), { code: 'DESKTOP_SETTINGS_EVIDENCE_INVALID' });
  assert.equal(await fs.readFile(desktopSettingsFile(f.config), 'utf8'), before);
  assert.deepEqual(await readJson(marker), invalid);
});

test('malformed or unsupported editable settings disable model work while loading remains usable', async t => {
  const f = await fixture(t, { processing: luna });
  for (const contents of ['not JSON private-secret', JSON.stringify({ schemaVersion: 1, processing: { ...luna, model: 'unsupported' }, autoSyncOnOpen: true }), JSON.stringify({ schemaVersion: 1, processing: luna, autoSyncOnOpen: true, writerId: 'forbidden' })]) {
    await fs.writeFile(desktopSettingsFile(f.config), contents);
    const loaded = await loadConfig({ roots: f.roots, readOnly: true });
    assert.equal(loaded.desktopProcessing.configured, false); assert.equal(loaded.desktopProcessing.reason, 'invalid_configuration');
    assert.equal(loaded.sourceId, f.config.sourceId); assert.equal(loaded.dataRoot, f.config.dataRoot);
    const result = await readDesktopSettings(loaded);
    assert.equal(result.valid, false); assert.equal(JSON.stringify(result).includes('private-secret'), false);
    assert.equal(await fs.readFile(desktopSettingsFile(f.config), 'utf8'), contents, 'Reading preserves the invalid input for the Agent to repair.');
  }
  const fixed = await updateDesktopSettings(f.config, { processing: luna, autoSyncOnOpen: false });
  assert.equal(fixed.valid, true); assert.equal(fixed.readiness.canAutoRefresh, false); assert.equal(fixed.readiness.canManualRefresh, true);
});

test('supported choices are source-independent, session processing is Agent-owned and changes apply next load', async t => {
  const f = await fixture(t, { processing: luna });
  const loaded = await loadConfig({ roots: f.roots, readOnly: true });
  const selected = await updateDesktopSettings(loaded, { processing: session });
  assert.equal(selected.readiness.reason, 'agent_required'); assert.equal(selected.readiness.autonomous, false);
  assert.equal(selected.readiness.canAutoRefresh, false); assert.equal(selected.restart_required, true);
  assert.deepEqual(loaded.processing, luna, 'The loaded process configuration is a stable snapshot.');
  const next = await loadConfig({ roots: f.roots, readOnly: true });
  assert.deepEqual(next.processing, session); assert.equal(next.sourceKind, 'codex'); assert.equal(next.writerId, f.config.writerId);
  assert.equal(next.model, 'grok-4.7'); assert.equal(next.codexExe, null);
  await updateDesktopSettings(next, { processing: api });
  const apiNext = await loadConfig({ roots: f.roots, readOnly: true });
  assert.equal(apiNext.grokBackend, 'api'); assert.equal(apiNext.desktopProcessing.canAutoRefresh, true);
});

test('settings reject private fields, unsafe paths, changed source bindings and operation locks', async t => {
  const f = await fixture(t, { processing: luna });
  for (const patch of [null, [], { writerId: 'forbidden' }, { processing: undefined }, { processing: { ...luna, model: 'arbitrary' } }, { autoSyncOnOpen: 'true' }]) await assert.rejects(updateDesktopSettings(f.config, patch));
  for (const file of [path.join(f.config.localRoot, 'configuration.lock'), ...['desktop-settings.lock', 'data-action.lock', 'collector.lock'].map(name => path.join(f.config.runtimeRoot, name)), path.join(f.config.dataRoot, '.runtime', f.config.sourceId, 'writer.lock')]) {
    const held = await acquireLock(f.config, file);
    try { await assert.rejects(updateDesktopSettings(f.config, { processing: api }), { code: 'DESKTOP_SETTINGS_BUSY' }); }
    finally { await held.release(); }
  }
  await atomicJson(f.config.configFile, { ...f.saved, writerId: 'foreign-writer' });
  await assert.rejects(updateDesktopSettings(f.config, { processing: api }), { code: 'DESKTOP_SETTINGS_SOURCE_CHANGED' });
  await atomicJson(f.config.configFile, f.saved);
  const link = path.join(f.root, 'settings-link');
  try { await fs.symlink(f.config.runtimeRoot, link, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) return; throw error; }
  await assert.rejects(updateDesktopSettings({ ...f.config, runtimeRoot: link }, { processing: api }), { code: 'SOURCE_SYMLINK' });
});

test('document validation has no coercion and rejects undeclared fields', () => {
  assert.deepEqual(validateDesktopSettings({ schemaVersion: 1, processing: luna, autoSyncOnOpen: true }), { schemaVersion: 1, processing: luna, autoSyncOnOpen: true, browser: 'system' });
  for (const value of [{}, { schemaVersion: 2, processing: null, autoSyncOnOpen: true }, { schemaVersion: 1, autoSyncOnOpen: true }, { schemaVersion: 1, processing: null, autoSyncOnOpen: 1 }, { schemaVersion: 1, processing: null, autoSyncOnOpen: true, command: 'arbitrary' }]) assert.throws(() => validateDesktopSettings(value));
});

test('configuration compare-and-set preserves concurrent desktop edits and permits completed retries', async t => {
  const f = await fixture(t, { processing: luna });
  await updateDesktopSettings(f.config, { browser: 'chrome' });
  await assert.rejects(updateDesktopSettings(f.config, { browser: 'edge' }, { expected: { browser: 'system' } }), { code: 'DESKTOP_SETTINGS_CONFLICT' });
  assert.equal((await readDesktopSettings(f.config)).settings.browser, 'chrome');
  assert.deepEqual((await updateDesktopSettings(f.config, { browser: 'chrome' }, { expected: { browser: 'system' } })).changed_keys, []);
});

test('public processing command reads, sets and clears one local file without model work or identity changes', async t => {
  const f = await fixture(t, { processing: luna });
  await copyRuntimeInstall(f.config.scriptsRoot);
  const before = await fs.readFile(f.config.configFile, 'utf8');
  const run = (args, command = 'processing') => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(f.config.scriptsRoot, 'agent.mjs'), command, ...args], { cwd: f.root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', errors = ''; child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { errors += chunk; });
    child.once('error', reject); child.once('close', code => code === 0 ? resolve(JSON.parse(output)) : reject(new Error(errors)));
  });
  assert.equal((await run([])).readiness.canAutoRefresh, true);
  await assert.rejects(fs.access(desktopSettingsFile(f.config)), { code: 'ENOENT' });
  assert.equal((await run(['--set', JSON.stringify({ processing: session })])).readiness.reason, 'agent_required');
  assert.equal((await run(['--clear'])).readiness.configured, false);
  const options = await run([], 'settings');
  assert.equal(options.settings.browser, 'system');
  assert.ok(options.browser_options.some(row => row.value === 'chrome'));
  const browser = await run(['--set', JSON.stringify({ browser: 'chrome' })], 'settings');
  assert.equal(browser.settings.browser, 'chrome'); assert.equal(browser.restart_required, false);
  assert.equal((await run([], 'settings')).settings.browser, 'chrome');
  await assert.rejects(run(['--set', JSON.stringify({ browser: 'chrome', port: 4320 })], 'settings'), /separately/);
  await assert.rejects(run(['--set', '{}', '--clear']), /cannot be combined/);
  assert.equal(await fs.readFile(f.config.configFile, 'utf8'), before);
  assert.deepEqual(await fs.readdir(f.config.dataRoot), ['.runtime'], 'Only the source writer lock directory was touched by explicit configuration writes.');
});
