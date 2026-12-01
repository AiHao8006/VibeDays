import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot, atomicJson, readJson } from '../core/common.mjs';
import { configureRecordsSettings } from '../app/records-settings.mjs';
import { runCollectorCommand } from '../app/records-command.mjs';

const selectedAt = new Date('2026-11-26T02:00:00Z');
const fingerprint = 'c'.repeat(64);
const repository = 'synthetic-desktop-enrollment/private-diary';

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'desktop-enrollment-'));
  const roots = { scriptsRoot: path.join(root, 'Scripts'), workspaceRoot: root };
  await fs.mkdir(roots.scriptsRoot);
  t.after(async () => {
    assert.ok(root.startsWith(parent + path.sep));
    await fs.rm(root, { recursive: true, force: true });
  });
  const config = { ...roots, dataRoot: path.join(root, 'VibeDaysData') };
  const register = (platform, history, now = selectedAt) => configureRecordsSettings(config, { repository, enabled: true }, {
    registrations: [{ platform, recordRoot: path.join(root, 'native-' + platform) }], history, now, fingerprint,
  });
  return { root, roots, config, register };
}

test('explicit Claude enrollment keeps the existing Codex main and central processor unchanged', async t => {
  const f = await fixture(t), localRoot = path.join(f.roots.scriptsRoot, '.local');
  const mainFile = path.join(localRoot, 'config.json'), desktopFile = path.join(localRoot, 'desktop-settings.json');
  const processing = { backend: 'codex-cli', model: 'luna-latest', reasoning: 'high' };
  const main = { sourceId: 'main-codex', sourceKind: 'codex', writerId: 'synthetic-main-writer', runtimeMode: 'root', dataDirectory: 'VibeDaysData', storageVersion: 2, processing };
  await atomicJson(mainFile, main);
  await atomicJson(desktopFile, { schemaVersion: 1, processing, browser: 'system', autoSyncOnOpen: true });
  const beforeMain = await fs.readFile(mainFile, 'utf8'), beforeDesktop = await fs.readFile(desktopFile, 'utf8');
  const codex = (await f.register('codex', '7d')).settings.endpoints[0];

  // The selected record platform is Claude even when a Codex Agent operates
  // this shared collector API. No second main setup or Claude processor exists.
  const configured = await f.register('claude', '30d');
  const claude = configured.settings.endpoints.find(endpoint => endpoint.platform === 'claude');
  assert.equal(configured.model_called, false);
  assert.deepEqual(configured.settings.endpoints.find(endpoint => endpoint.platform === 'codex'), codex);
  assert.notEqual(claude.endpoint_id, main.sourceId);
  assert.notEqual(claude.writer_id, main.writerId);
  assert.equal(claude.recordRoot, path.join(f.root, 'native-claude'));
  assert.equal(claude.history_scope.mode, '30d');
  assert.equal(claude.history_scope.startAt, '2026-10-27T02:00:00.000Z');
  assert.equal(claude.role, undefined);
  assert.equal(claude.processing, undefined);

  const retried = await f.register('claude', '30d', new Date('2027-01-26T02:00:00Z'));
  assert.deepEqual(retried.settings.endpoints, configured.settings.endpoints);
  const status = await runCollectorCommand(['status'], f.roots);
  assert.equal(status.model_called, false);
  assert.deepEqual(status.endpoints.map(endpoint => endpoint.platform), ['codex', 'claude']);
  assert.equal(await fs.readFile(mainFile, 'utf8'), beforeMain);
  assert.equal(await fs.readFile(desktopFile, 'utf8'), beforeDesktop);
  assert.equal(await fs.stat(f.config.dataRoot).catch(() => null), null);
  assert.equal(await fs.stat(path.join(localRoot, 'profiles')).catch(() => null), null);
});

for (const platform of ['win32', 'darwin']) {
  test(`${platform} Claude upload-only enrollment sends its saved range to the native owner without a main profile`, async t => {
    const f = await fixture(t);
    const endpoint = (await f.register('claude', '7d')).settings.endpoints[0];
    const calls = [];
    const dependencies = {
      platform,
      desktopWork: async (config, action, options) => {
        calls.push(action);
        assert.equal(action, 'upload');
        assert.deepEqual(options.endpointIds, [endpoint.endpoint_id]);
        assert.equal(config.collectorOnly, true);
        assert.equal(config.writerId, undefined);
        assert.equal(config.processing, null);
        assert.equal(config.desktopProcessing.autonomous, false);
        assert.equal(config.records.repository, repository);
        assert.deepEqual(config.records.endpoints[0].history_scope, endpoint.history_scope);
        return { state: 'completed', pending: false, model_called: false };
      },
    };
    const once = await runCollectorCommand(['once', '--source', endpoint.endpoint_id], f.roots, dependencies);
    assert.equal(once.model_called, false);
    await runCollectorCommand(['once', '--source', endpoint.endpoint_id], f.roots, { ...dependencies, now: new Date('2027-01-26T02:00:00Z') });
    assert.deepEqual(calls, ['upload', 'upload']);
    const stored = await readJson(path.join(f.roots.scriptsRoot, '.local', 'records-settings.json'));
    assert.deepEqual(stored.records.endpoints, [endpoint]);
    assert.equal(await fs.stat(path.join(f.roots.scriptsRoot, '.local', 'config.json')).catch(() => null), null);
    assert.equal(await fs.stat(path.join(f.roots.scriptsRoot, '.local', 'desktop-settings.json')).catch(() => null), null);
    assert.equal(await fs.stat(f.config.dataRoot).catch(() => null), null);
    await assert.rejects(runCollectorCommand(['watch'], f.roots, { platform }), { code: 'DESKTOP_TRAY_REQUIRED' });
  });
}
