import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, readJson } from '../core/common.mjs';
import { recoverMaintenanceFence } from '../core/records/maintenance-recovery.mjs';
import { maintainRecords } from '../core/records/maintenance.mjs';
import { recordsFixture, memoryRecordsRepository } from './helpers/records-remote.mjs';

const receiptId = '12345678-1234-4234-8234-123456789abc';
async function recoveryFixture(t) {
  const config = await recordsFixture(t), client = memoryRecordsRepository();
  const protocol = { schema_version: 2, application: 'vibedays', epoch: 1, maintenance: { active: true, id: 'reservation-one', owner: 'main', expires_at: '2099-01-01T00:00:00.000Z' } };
  client.put('published/protocol.json', JSON.stringify(protocol));
  const file = path.join(config.runtimeRoot, 'history-maintenance', receiptId, 'receipt.json');
  await atomicJson(file, { schema_version: 1, maintenance_id: 'reservation-one', repository: client.repository, branch: 'main', state: 'preparing', process_id: 12345 });
  return { config, client, protocol, file };
}

test('unknown process permissions never count as proof that an active maintenance owner died', async t => {
  const f = await recoveryFixture(t);
  const result = await recoverMaintenanceFence(f.config, f.client, { protocol: f.protocol, now: new Date('2026-11-01'), processProbe: () => null });
  assert.equal(result.recovered, false); assert.equal(result.reason, 'active_owner'); assert.equal(f.client.commits.length, 0); assert.equal((await readJson(f.file)).state, 'preparing');
});

test('a positively dead matching process permits recovery with a normal non-destructive compare-and-set commit', async t => {
  const f = await recoveryFixture(t);
  const result = await recoverMaintenanceFence(f.config, f.client, { protocol: f.protocol, now: new Date('2026-11-01'), processProbe: () => false });
  assert.equal(result.recovered, true); assert.equal(f.client.commits.length, 1); assert.equal(JSON.parse(f.client.get('published/protocol.json')).maintenance.active, false); assert.equal((await readJson(f.file)).state, 'recovered');
});

test('a receipt for another repository cannot release an unexpired maintenance reservation', async t => {
  const f = await recoveryFixture(t); await atomicJson(f.file, { ...await readJson(f.file), repository: 'another/private' });
  const result = await recoverMaintenanceFence(f.config, f.client, { protocol: f.protocol, now: new Date('2026-11-01'), processProbe: () => false });
  assert.equal(result.recovered, false); assert.equal(f.client.commits.length, 0);
});

test('recovery rejects a symlink in a runtime ancestor before reading or changing the reservation', async t => {
  const f = await recoveryFixture(t), target = path.join(path.dirname(f.config.runtimeRoot), 'linked-target'), link = path.join(f.config.runtimeRoot, 'redirect');
  await fs.mkdir(target, { recursive: true }); await fs.symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  const config = { ...f.config, runtimeRoot: path.join(link, 'nested-runtime') };
  await assert.rejects(recoverMaintenanceFence(config, f.client, { protocol: f.protocol, now: new Date('2100-01-01'), processProbe: () => false }), { code: 'SOURCE_SYMLINK' });
  assert.equal(f.client.commits.length, 0); assert.deepEqual(await fs.readdir(target), []);
});

test('history compaction rejects a linked receipt root before writing receipts or invoking Git', async t => {
  const config = await recordsFixture(t), client = memoryRecordsRepository(), target = path.join(path.dirname(config.runtimeRoot), 'receipt-target');
  await fs.mkdir(config.runtimeRoot, { recursive: true }); await fs.mkdir(target); await fs.symlink(target, path.join(config.runtimeRoot, 'history-maintenance'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(maintainRecords(config, { client, compact: true, runGit: async () => assert.fail('no Git through a linked receipt root') }), { code: 'SOURCE_SYMLINK' });
  assert.deepEqual(await fs.readdir(target), []);
  assert.ok(client.commits.every(commit => commit.files.every(file => !file.path.endsWith('protocol.json') || JSON.parse(file.content).maintenance.active !== true)), 'unsafe receipt paths never acquire a remote history fence');
});
