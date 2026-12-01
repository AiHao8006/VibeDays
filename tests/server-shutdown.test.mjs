import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fixture } from './helpers/server.mjs';
import { signalFor } from '../core/cancellation.mjs';
const post = (url, route) => fetch(url + route, { method: 'POST', headers: { Origin: url, 'Content-Type': 'application/json' }, body: '{}' });

test('quit cancels accepted model work immediately and releases the service', async () => {
  const f = await fixture(), entered = Promise.withResolvers(); let cancelled = false, task;
  f.api.requestRefresh = config => {
    task = new Promise(resolve => signalFor(config).addEventListener('abort', () => { cancelled = true; resolve(); }, { once: true }));
    entered.resolve(); return { accepted: true };
  };
  f.api.waitForAction = () => task;
  try {
    assert.equal((await post(f.service.url, '/api/refresh')).status, 202); await entered.promise;
    const began = performance.now(), quitting = f.service.requestShutdown();
    assert.equal(cancelled, true); assert.equal(f.service.requestShutdown(), quitting);
    assert.equal((await quitting).state, 'stopped'); assert.ok(performance.now() - began < 1800);
    await assert.rejects(fs.access(path.join(f.config.runtimeRoot, 'server.lock')));
  } finally { await f.close(); }
});

test('quit cannot dispatch a model action after an accepted request finishes waiting', async () => {
  const f = await fixture(), gate = Promise.withResolvers(), entered = Promise.withResolvers(); let calls = 0;
  f.api.getStatus = () => { entered.resolve(); return gate.promise; };
  f.api.requestRefresh = () => { calls++; return { accepted: true }; };
  try {
    const response = post(f.service.url, '/api/refresh'); await entered.promise;
    const quitting = f.service.requestShutdown(); gate.resolve({ state: 'idle' });
    assert.equal((await response).status, 503); await quitting; assert.equal(calls, 0);
  } finally { gate.resolve({ state: 'idle' }); await f.close(); }
});

test('an uncooperative task and unavailable status never extend the shutdown budget', async () => {
  const f = await fixture();
  f.api.waitForAction = () => new Promise(() => {});
  f.api.getStatus = () => { throw new Error('Synthetic unavailable status'); };
  try {
    const began = performance.now(); assert.equal((await f.service.requestShutdown()).state, 'stopped');
    assert.ok(performance.now() - began < 1800);
    await assert.rejects(fetch(f.service.url + '/api/health'));
  } finally { await f.close(); }
});

test('quit aborts accepted Git transfer and blocks new mutations while it finishes', async () => {
  const f = await fixture(), entered = Promise.withResolvers(); let aborted = false;
  f.api.runSync = config => new Promise((resolve, reject) => {
    signalFor(config).addEventListener('abort', () => { aborted = true; setTimeout(() => reject(Object.assign(new Error('Interrupted'), { code: 'TASK_INTERRUPTED' })), 50); }, { once: true });
    entered.resolve();
  });
  try {
    assert.equal((await post(f.service.url, '/api/sync')).status, 202); await entered.promise;
    const quitting = f.service.requestShutdown(); assert.equal(aborted, true);
    assert.equal((await post(f.service.url, '/api/refresh')).status, 503);
    assert.equal((await quitting).state, 'stopped');
  } finally { await f.close(); }
});

test('quitting one service cancels its nested copied-config work without cancelling another service', async () => {
  const first = await fixture(), second = await fixture(); const observed = new Map();
  const install = (f, name) => {
    f.api.requestRefresh = config => {
      const copied = { ...config };
      observed.set(name, { signal: signalFor(copied), cancelled: false });
      observed.get(name).signal.addEventListener('abort', () => { observed.get(name).cancelled = true; }, {once:true});
      return { accepted: true };
    };
  };
  install(first, 'first'); install(second, 'second');
  try {
    await Promise.all([post(first.service.url, '/api/refresh'), post(second.service.url, '/api/refresh')]);
    assert.notEqual(observed.get('first').signal, observed.get('second').signal);
    await first.service.requestShutdown(); assert.equal(observed.get('first').cancelled, true); assert.equal(observed.get('second').cancelled, false);
    await second.service.requestShutdown(); assert.equal(observed.get('second').cancelled, true);
  } finally { await first.close(); await second.close(); }
});
