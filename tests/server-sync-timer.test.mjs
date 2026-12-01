import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot, workspaceRoot } from '../core/common.mjs';
import { startServer } from '../app/server.mjs';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function fixture(t, desktopGitReady) {
  const runtimeRoot = await fs.mkdtemp(path.join(scriptsRoot, '.local', 'server-sync-timer-'));
  const config = {
    workspaceRoot, scriptsRoot, runtimeRoot, dataRoot: path.join(runtimeRoot, 'data'),
    sourceId: 'codex-sync-timer', sourceKind: 'codex', port: 0, featureModules: [], syncIntervalMs: 15,
    dataRemote: 'https://github.com/synthetic-test/diary.git', desktopGitReady,
    processing: null,
    desktopProcessing: { configured: false, autonomous: false, canAutoRefresh: false, canManualRefresh: false, reason: 'not_configured' },
  };
  await fs.mkdir(config.dataRoot);
  let calls = 0;
  const entered = Promise.withResolvers();
  const service = await startServer(config, { openBrowser: false, sync: async () => { calls++; entered.resolve(); return { state: 'synced', pending: false }; } });
  t.after(async () => { await service.requestShutdown(); await fs.rm(runtimeRoot, { recursive: true, force: true }); });
  return { config, service, entered: entered.promise, calls: () => calls };
}

test('a verified destination retains its published-data timer without a configured AI', async t => {
  const f = await fixture(t, true);
  await Promise.race([f.entered, pause(1000).then(() => assert.fail('The verified destination did not run its saved timer.'))]);
  assert.ok(f.calls() > 0);
  const health = await fetch(f.service.url + '/api/health').then(response => response.json());
  assert.equal(health.model, null);
  assert.equal(health.processing.auto_refresh, false);
  const rejected = await fetch(f.service.url + '/api/refresh', { method: 'POST', headers: { Origin: f.service.url, 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(rejected.status, 409);
  assert.equal((await rejected.json()).error, 'PROCESSING_NOT_CONFIGURED');
});

test('an explicitly rejected destination cannot regain its timer from a saved remote string', async t => {
  const f = await fixture(t, false);
  assert.ok(f.config.dataRemote, 'The rejected scope still has the saved remote that used to bypass validation.');
  await pause(f.config.syncIntervalMs * 6);
  assert.equal(f.calls(), 0);
  assert.equal((await fetch(f.service.url + '/api/health')).status, 200, 'Published diary reading remains available.');
});
