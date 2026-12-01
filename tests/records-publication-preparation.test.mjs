import test from 'node:test';
import assert from 'node:assert/strict';
import { acquireRemoteIntegrationLease } from '../core/records/main-sync.mjs';
import { recordsFixture, memoryRecordsRepository } from './helpers/records-remote.mjs';

const leasePath = 'published/leases/integration.json';
const preferencesPath = 'user-behavior/preferences.json';
const encode = value => JSON.stringify(value, null, 2) + '\n';
const publicationFor = async client => ({ base: await client.getHead(), files: [{ path: preferencesPath, content: encode({ schema_version: 1, uiLanguage: 'zh', field_versions: {} }) }], message: 'Publish prepared synthetic data' });

test('bulk immutable preparation permits heartbeat renewal beyond the original expiry and preserves unrelated uploads', { timeout: 12000 }, async t => {
  const config = await recordsFixture(t, 'lease-preparation-heartbeat'), client = memoryRecordsRepository();
  let now = 1000, begin, finish;
  const started = new Promise(resolve => { begin = resolve; }), gate = new Promise(resolve => { finish = resolve; });
  const lease = await acquireRemoteIntegrationLease(config, { client, ttlMs: 6000, now: () => now });
  t.after(() => lease.release());
  const expected = client.snapshot(), publication = await publicationFor(client), originalExpiry = JSON.parse(client.get(leasePath)).expires_at;
  client.prepareFiles = async () => { now = 5000; begin(); await gate; };
  const pending = lease.commitFiles(client, publication, expected);
  try {
    assert.equal(await Promise.race([started.then(() => 'preparing'), pending.then(() => 'published')]), 'preparing');
    for (let attempt = 0; attempt < 90 && JSON.parse(client.get(leasePath)).expires_at === originalExpiry; attempt++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(JSON.parse(client.get(leasePath)).expires_at > originalExpiry, 'the heartbeat writes while object preparation is blocked');
    assert.equal(client.commits.filter(commit => commit.message === publication.message).length, 0);
    assert.equal(JSON.parse(client.get(preferencesPath)).uiLanguage, 'en');
    now = 9000;
    assert.ok(now > originalExpiry, 'preparation spans the original reservation lifetime');
    client.put('unattributed/concurrent.json', encode({ preserved: true }));
  } finally { finish(); }
  await pending;
  assert.equal(JSON.parse(client.get(preferencesPath)).uiLanguage, 'zh');
  assert.deepEqual(JSON.parse(client.get('unattributed/concurrent.json')), { preserved: true });
  assert.equal(client.commits.filter(commit => commit.message === publication.message).length, 1);
  await lease.assertCurrent();
});

test('a selected remote path changed during object preparation prevents the final ref update', async t => {
  const config = await recordsFixture(t, 'lease-preparation-conflict'), client = memoryRecordsRepository();
  const lease = await acquireRemoteIntegrationLease(config, { client }); t.after(() => lease.release());
  const expected = client.snapshot(), publication = await publicationFor(client);
  client.prepareFiles = async () => client.put(preferencesPath, encode({ schema_version: 1, uiLanguage: 'ja', field_versions: {} }));
  await assert.rejects(lease.commitFiles(client, publication, expected), { code: 'RECORDS_REMOTE_CONFLICT' });
  assert.equal(JSON.parse(client.get(preferencesPath)).uiLanguage, 'ja');
  assert.equal(client.commits.filter(commit => commit.message === publication.message).length, 0);
  await lease.assertCurrent();
});

test('changed reservation ownership during object preparation prevents publication and preserves the replacement owner', async t => {
  const config = await recordsFixture(t, 'lease-preparation-owner'), client = memoryRecordsRepository();
  const lease = await acquireRemoteIntegrationLease(config, { client });
  const expected = client.snapshot(), publication = await publicationFor(client), replacement = { schema_version: 1, lease_id: 'replacement-owner', owner: 'other-device', expires_at: Date.now() + 180000 };
  client.prepareFiles = async () => client.put(leasePath, encode(replacement));
  await assert.rejects(lease.commitFiles(client, publication, expected), { code: 'INTEGRATION_LEASE_LOST' });
  assert.equal(client.commits.filter(commit => commit.message === publication.message).length, 0);
  await lease.release();
  assert.deepEqual(JSON.parse(client.get(leasePath)), replacement);
  assert.equal(JSON.parse(client.get(preferencesPath)).uiLanguage, 'en');
});
