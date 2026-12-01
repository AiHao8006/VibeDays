import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot, workspaceRoot } from '../core/common.mjs';
import { signalFor } from '../core/cancellation.mjs';
import { startServer } from '../app/server.mjs';
import { createWorkControl } from '../app/work-control.mjs';

const post = (url, route) => fetch(url + route, { method: 'POST', headers: { Origin: url, 'Content-Type': 'application/json' }, body: '{}' });

test('a total pause cancels computation while reads and local editing remain available', async t => {
  const runtimeRoot = await fs.mkdtemp(path.join(scriptsRoot, '.local', 'server-pause-'));
  let edits = 0;
  const observed = [];
  const feature = { id: 'synthetic-edit', contractVersion: 1, http: [
    { method: 'POST', path: '/api/synthetic-edit', write: true, handler: async () => ({ edits: ++edits }) },
    { method: 'POST', path: '/api/synthetic-model', write: true, backgroundWork: true, handler: () => assert.fail('Paused model work cannot run.') },
  ] };
  const config = { workspaceRoot, scriptsRoot, runtimeRoot, dataRoot: path.join(runtimeRoot, 'data'), sourceId: 'pause-test', sourceKind: 'codex', port: 0, syncIntervalMs: 0, featureModules: [feature] };
  await fs.mkdir(config.dataRoot);
  const api = {
    getStatus: async () => ({ state: 'idle' }),
    requestRefresh(active) { observed.push(signalFor(active)); return { accepted: true }; },
  };
  const server = await startServer(config, { api, openBrowser: false });
  t.after(async () => { await server.requestShutdown(); await fs.rm(runtimeRoot, { recursive: true, force: true }); });
  assert.equal((await post(server.url, '/api/refresh')).status, 202);
  server.setPaused(true);
  assert.equal(observed[0].aborted, true);
  assert.equal((await post(server.url, '/api/refresh')).status, 409);
  assert.equal((await post(server.url, '/api/sync')).status, 409);
  assert.equal((await post(server.url, '/api/synthetic-model')).status, 409);
  assert.deepEqual(await post(server.url, '/api/synthetic-edit').then(response => response.json()), { edits: 1 });
  assert.equal((await fetch(server.url + '/api/status').then(response => response.json())).paused, true);
  assert.equal((await fetch(server.url + '/api/health')).status, 200);
  server.setPaused(false);
  assert.equal((await post(server.url, '/api/refresh')).status, 202);
  assert.equal(observed[1].aborted, false);
  assert.notEqual(observed[0], observed[1]);
  await server.requestShutdown();
  assert.equal(observed[1].aborted, true);
});

test('a paused service cannot admit a request delayed before pause and resume', async t => {
  const runtimeRoot = await fs.mkdtemp(path.join(scriptsRoot, '.local', 'server-pause-race-'));
  const entered = Promise.withResolvers(), gate = Promise.withResolvers();
  let calls = 0;
  const config = { workspaceRoot, scriptsRoot, runtimeRoot, dataRoot: path.join(runtimeRoot, 'data'), sourceId: 'pause-race', sourceKind: 'codex', port: 0, syncIntervalMs: 0, featureModules: [] };
  await fs.mkdir(config.dataRoot);
  const api = { getStatus: () => { entered.resolve(); return gate.promise; }, requestRefresh: () => { calls++; return { accepted: true }; } };
  const server = await startServer(config, { api, openBrowser: false });
  t.after(async () => { gate.resolve({ state: 'idle' }); await server.requestShutdown(); await fs.rm(runtimeRoot, { recursive: true, force: true }); });
  const response = post(server.url, '/api/refresh');
  await entered.promise;
  server.setPaused(true); server.setPaused(false);
  gate.resolve({ state: 'idle' });
  assert.equal((await response).status, 409);
  assert.equal(calls, 0);
});

test('session pause never survives a new supervisor and stop cannot be resumed', () => {
  const parent = new AbortController(), first = createWorkControl(parent.signal);
  const before = first.signal;
  first.setPaused(true); first.setPaused(false);
  assert.equal(before.aborted, true);
  assert.equal(first.signal.aborted, false);
  parent.abort(); first.setPaused(false);
  assert.equal(first.signal.aborted, true);
  assert.equal(first.snapshot().stopped, true);
  const reopened = createWorkControl();
  assert.equal(reopened.snapshot().paused, false);
  reopened.stop();
});

test('v2 upload is model-free and ordinary profiles cannot start duplicate frontends', async t => {
  const localRoot = await fs.mkdtemp(path.join(scriptsRoot, '.local', 'server-device-'));
  const config = { workspaceRoot, scriptsRoot, localRoot, runtimeRoot: path.join(localRoot, 'profiles', 'first'), dataRoot: path.join(localRoot, 'data'), sourceId: 'first', sourceKind: 'codex', storageVersion: 2, port: 0, syncIntervalMs: 0, featureModules: [], desktopProcessing: { configured: false, autonomous: false, canManualRefresh: false } };
  let uploads = 0;
  const server = await startServer(config, { api: { getStatus: async () => ({ state: 'idle' }), requestPush: () => { uploads++; return { accepted: true }; } }, openBrowser: false });
  t.after(async () => { await server.requestShutdown(); await fs.rm(localRoot, { recursive: true, force: true }); });
  assert.equal((await post(server.url, '/api/push')).status, 202);
  assert.equal(uploads, 1);
  assert.equal((await post(server.url, '/api/refresh')).status, 409);
  const second = { ...config, sourceId: 'second', runtimeRoot: path.join(localRoot, 'profiles', 'second') };
  await assert.rejects(startServer(second, { api: { getStatus: async () => ({ state: 'idle' }) }, openBrowser: false }), { code: 'SERVICE_RESTART_REQUIRED' });
  assert.equal((await fetch(server.url + '/api/health').then(response => response.json())).sourceId, 'first');
});
