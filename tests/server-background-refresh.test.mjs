import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot, workspaceRoot } from '../core/common.mjs';
import { signalFor } from '../core/cancellation.mjs';
import { BACKGROUND_REFRESH_INTERVAL_MS as hour } from '../app/background-refresh.mjs';
import { startServer } from '../app/server.mjs';

function clock() {
  let time = Date.parse('2026-11-09T00:00:00Z');
  const timers = new Map();
  const options = {
    now: () => time,
    schedule(callback, delay) { const timer = { unref() {} }; timers.set(timer, { callback, at: time + delay }); return timer; },
    cancel: timer => timers.delete(timer),
  };
  async function advance(ms) {
    time += ms;
    for (;;) {
      const entry = [...timers].find(([, value]) => value.at <= time);
      if (!entry) break;
      timers.delete(entry[0]);
      await entry[1].callback();
    }
  }
  return { options, advance, now: options.now, size: () => timers.size };
}

async function fixture(t, patch = {}, serverOptions = {}) {
  const runtimeRoot = await fs.mkdtemp(path.join(scriptsRoot, '.local', 'server-background-refresh-'));
  const c = clock(), requests = [];
  const config = {
    workspaceRoot, scriptsRoot, runtimeRoot, dataRoot: path.join(runtimeRoot, 'data'),
    sourceId: 'codex-hourly-test', sourceKind: 'codex', host: '127.0.0.1', port: 0,
    featureModules: [], syncIntervalMs: 0, desktopGitReady: true,
    dataRemote: 'https://github.com/synthetic-test/diary.git',
    processing: { backend: 'codex-cli', model: 'gpt-6-luna', reasoning: 'high' },
    desktopProcessing: { configured: true, autonomous: true, canAutoRefresh: true, canManualRefresh: true },
    ...patch,
  };
  await fs.mkdir(config.dataRoot);
  let current = { state: 'idle', mode: 'local' };
  const api = {
    getStatus: async () => current,
    hasNewLocalRecords: async () => true,
    requestRefresh(activeConfig) {
      requests.push({ at: c.now(), signal: signalFor(activeConfig), sourceId: activeConfig.sourceId });
      return { accepted: true, action: 'refresh', action_id: 'hourly-' + requests.length };
    },
    requestUpdate: () => assert.fail('Hourly synchronization must use the full refresh workflow.'),
    requestPush: () => assert.fail('Hourly synchronization must integrate all sources.'),
  };
  const service = await startServer(config, { openBrowser: false, api, refreshClock: c.options, ...serverOptions });
  t.after(async () => { await service.requestShutdown(); await fs.rm(runtimeRoot, { recursive: true, force: true }); });
  return { config, api, service, c, requests, setStatus(value) { current = value; } };
}

test('the background service dispatches hourly full refresh without any browser request and reports its schedule', async t => {
  const f = await fixture(t);
  assert.equal(f.requests.length, 0);
  await f.c.advance(hour - 1);
  assert.equal(f.requests.length, 0);
  await f.c.advance(1);
  assert.equal(f.requests.length, 1, 'No HTML page, token or synchronization button was used.');
  assert.equal(f.requests[0].sourceId, f.config.sourceId);
  assert.equal(f.requests[0].signal?.aborted, false, 'Scheduled work must inherit native service cancellation.');
  const status = await fetch(f.service.url + '/api/status').then(response => response.json());
  assert.equal(status.background_refresh.enabled, true);
  assert.equal(status.background_refresh.interval_ms, hour);
  assert.equal(status.background_refresh.last_action_id, 'hourly-1');
  assert.equal(status.background_refresh.last_started_at, new Date(f.c.now()).toISOString());
  assert.equal(status.background_refresh.next_run_at, new Date(f.c.now() + hour).toISOString());
  const health = await fetch(f.service.url + '/api/health').then(response => response.json());
  assert.deepEqual(health.background_refresh, status.background_refresh);
  await f.c.advance(hour);
  assert.equal(f.requests.length, 2);
  await f.service.requestShutdown();
  assert.equal(f.requests[0].signal.aborted, true);
  assert.equal(f.c.size(), 0);
  await f.c.advance(hour * 2);
  assert.equal(f.requests.length, 2);
});

test('remote integration runs even when this device has no new local records', async t => {
  const f = await fixture(t);
  f.api.hasNewLocalRecords = () => assert.fail('Local source activity cannot gate remote integration.');
  await f.c.advance(hour);
  assert.equal(f.requests.length, 1);
  await f.c.advance(hour);
  assert.equal(f.requests.length, 2);
});

test('a running action delays one overdue refresh until the service is idle', async t => {
  const f = await fixture(t);
  f.setStatus({ state: 'idle', data_action: { state: 'running', action: 'refresh' } });
  await f.c.advance(hour);
  assert.equal(f.requests.length, 0);
  let status = await fetch(f.service.url + '/api/status').then(response => response.json());
  assert.equal(status.background_refresh.state, 'waiting');
  f.setStatus({ state: 'scanning' });
  await f.c.advance(30000);
  assert.equal(f.requests.length, 0);
  f.setStatus({ state: 'idle', data_action: { state: 'completed' } });
  await f.c.advance(30000);
  assert.equal(f.requests.length, 1);
  status = await fetch(f.service.url + '/api/status').then(response => response.json());
  assert.equal(status.background_refresh.state, 'scheduled');
  assert.equal(status.background_refresh.next_run_at, new Date(f.c.now() + hour).toISOString());
});

test('closing during an asynchronous status read cannot launch a late refresh', async t => {
  const f = await fixture(t), entered = Promise.withResolvers(), gate = Promise.withResolvers();
  f.api.getStatus = async () => { entered.resolve(); await gate.promise; return { state: 'idle' }; };
  const dispatch = f.c.advance(hour);
  await entered.promise;
  await f.service.close();
  gate.resolve();
  await dispatch;
  assert.equal(f.requests.length, 0);
  assert.equal(f.c.size(), 0);
});

test('a published-data transfer keeps the hourly full refresh pending until its owner finishes', async t => {
  const f = await fixture(t), gate = Promise.withResolvers();
  f.api.runSync = () => gate.promise;
  t.after(() => gate.resolve({ state: 'synced', pending: false }));
  const response = await fetch(f.service.url + '/api/sync', {
    method: 'POST', headers: { Origin: f.service.url, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(response.status, 202);
  await f.c.advance(hour);
  assert.equal(f.requests.length, 0);
  gate.resolve({ state: 'synced', pending: false });
  // Completion is published before asynchronous diagnostics finish. Wait for
  // the public owner flag too; the scheduling clock cannot advance disk I/O.
  // Five real seconds bound slow CI filesystem cleanup without a fixed sleep.
  const timeoutMs = 5000, deadline = performance.now() + timeoutMs;
  let status;
  do {
    status = await fetch(f.service.url + '/api/status').then(result => result.json());
    if (status.published_sync?.state === 'failed' || status.published_sync?.state === 'completed' && status.shutdown?.published_sync === false) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  } while (performance.now() < deadline);
  assert.equal(status.published_sync?.state, 'completed', `Published transfer must complete within ${timeoutMs}ms: ${JSON.stringify(status.published_sync)}`);
  assert.equal(status.shutdown?.published_sync, false, `Transfer owner must release after diagnostic finalization within ${timeoutMs}ms: ${JSON.stringify(status.shutdown)}`);
  await f.c.advance(30000);
  assert.equal(f.requests.length, 1, 'The overdue refresh runs exactly once after the transfer owner releases it.');
});

test('view-only, setup, read-only and rejected-destination services never acquire an hourly timer', async t => {
  for (const patch of [{ viewer: true }, { readOnly: true }, { localOnly: true }, { setupRequired: true }, { desktopGitReady: false }, { desktopProcessing: { configured: true, autonomous: false, canManualRefresh: true } }]) {
    const f = await fixture(t, patch);
    assert.equal(f.c.size(), 0, JSON.stringify(patch));
    await f.c.advance(hour * 3);
    assert.equal(f.requests.length, 0);
    const status = await fetch(f.service.url + '/api/status').then(response => response.json());
    assert.equal(status.background_refresh.enabled, false);
    await f.service.requestShutdown();
  }
});


test('the upload interval is independent of model configuration and stops with the application', async t => {
  const uploadClock = clock(), uploads = [];
  const f = await fixture(t, { desktopProcessing: { configured: false, autonomous: false, canManualRefresh: false } }, {
    collectorClock: uploadClock.options,
    recordsSettings: { enabled: true, intervalMs: 60000 },
    collector: async (config, { signal }) => { uploads.push(signal); return { state: 'completed', model_called: false, pending: false, endpoints: [{ id: 'synthetic' }] }; },
  });
  await uploadClock.advance(60000);
  assert.equal(uploads.length, 1);
  assert.equal(f.requests.length, 0);
  const status = await fetch(f.service.url + '/api/status').then(response => response.json());
  assert.equal(status.background_upload.interval_ms, 60000);
  assert.equal(status.upload.model_called, false);
  assert.equal(status.upload.endpoint_count, 1);
  f.service.setPaused(true);
  assert.equal(uploads[0].aborted, true);
  await uploadClock.advance(hour);
  assert.equal(uploads.length, 1);
  f.service.setPaused(false);
  await uploadClock.advance(0);
  assert.equal(uploads.length, 2);
  assert.equal(uploads[1].aborted, false);
  await f.service.requestShutdown();
  assert.equal(uploads[1].aborted, true);
  assert.equal(uploadClock.size(), 0);
});

test('an invalid uploader schedule reports its blocker without closing the readable diary', async t => {
  const f = await fixture(t, { desktopProcessing: { configured: false, autonomous: false, canManualRefresh: false } }, {
    recordsSettings: { enabled: true, intervalMs: -1 },
    collector: () => assert.fail('Invalid uploader settings must not dispatch collection.'),
  });
  const status = await fetch(f.service.url + '/api/status').then(response => response.json());
  assert.equal(status.upload.state, 'failed');
  assert.equal(status.upload.pending, true);
  assert.equal(status.upload.agent_required, true);
  assert.equal(status.upload.code, 'RECORDS_SETTINGS_INVALID');
  assert.equal((await fetch(f.service.url + '/api/health')).status, 200);
});
