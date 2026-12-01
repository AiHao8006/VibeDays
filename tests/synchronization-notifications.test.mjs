import test from 'node:test';
import assert from 'node:assert/strict';
import { notifyDiaryPublication, notifySynchronization } from '../core/extensions.mjs';
import { syncPublished } from '../app/published-sync.mjs';

test('logical synchronization observers are lazy, default off and isolated from transfer success', async () => {
  const calls = [], featureModules = [{ id: 'observer', enabledSetting: 'observerEnabled', afterSynchronization: async value => calls.push(value.event) },
    { id: 'broken', afterSynchronization: async () => { throw Object.assign(new Error('private detail'), { code: 'OBSERVER_FAILURE' }); } }];
  const config = { featureModules }, event = { id: 'logical-one', kind: 'refresh', origin: 'foreground' };
  assert.deepEqual(await notifySynchronization(config, event, { preferencesReader: async () => ({}) }), [{ id: 'broken', state: 'failed', error: 'OBSERVER_FAILURE' }]);
  assert.equal(calls.length, 0);
  await notifySynchronization(config, event, { preferencesReader: async () => ({ observerEnabled: true }) });
  assert.deepEqual(calls, [event]);
  for (const extra of [{ viewer: true }, { demoMode: true }]) await notifySynchronization({ ...config, ...extra }, event, { preferencesReader: async () => { throw new Error('must not read'); } });
  assert.equal(calls.length, 1);
});

test('published sync notifies once after success, not busy retries, pulls or failed transfers', async () => {
  const seen = [], config = { featureModules: [{ id: 'observer', afterSynchronization: async ({ event }) => seen.push(event) }] };
  let calls = 0;
  const sync = async () => ++calls === 1 ? { busy: true } : { state: 'synced', pending: false, sync_id: 'transfer-one' };
  await syncPublished(config, { actionId: 'logical-action' }, { sync, pause: async () => {} });
  assert.equal(seen.length, 1); assert.equal(seen[0].id, 'logical-action');
  await syncPublished(config, { pullOnly: true }, { sync });
  assert.equal(seen.length, 1);
  await assert.rejects(syncPublished(config, {}, { sync: async () => ({ state: 'failed', code: 'SYNC_OFFLINE' }) }), { code: 'SYNC_OFFLINE' });
  assert.equal(seen.length, 1);
});

test('diary publication observers are gated and isolated independently of completed transfers', async () => {
  const seen = [], event = { id: 'publication-one', kind: 'refresh', publishedAt: new Date().toISOString() };
  const config = { featureModules: [
    { id: 'observer', enabledSetting: 'observerEnabled', afterDiaryPublication: async ({ event }) => seen.push(event), afterSynchronization: async () => { throw new Error('not a completed transfer'); } },
    { id: 'broken', afterDiaryPublication: async () => { throw new Error('private detail'); } },
  ] };
  const options = { preferencesReader: async () => ({ observerEnabled: true }) };
  assert.deepEqual(await notifyDiaryPublication(config, event, options), [
    { id: 'observer', state: 'notified' }, { id: 'broken', state: 'failed', error: 'EXTENSION_NOTIFICATION_FAILED' },
  ]);
  assert.deepEqual(seen, [event]);
  await notifyDiaryPublication(config, event, { preferencesReader: async () => ({}) });
  await notifyDiaryPublication(config, event, { preferencesReader: async () => { throw new Error('unavailable'); } });
  for (const extra of [{ viewer: true }, { demoMode: true }]) await notifyDiaryPublication({ ...config, ...extra }, event, options);
  assert.equal(seen.length, 1);
});
