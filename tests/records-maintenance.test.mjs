import test from 'node:test';
import assert from 'node:assert/strict';
import { hash } from '../core/common.mjs';
import { createBatches } from '../core/records/batches.mjs';
import { safeMessage } from '../core/records/privacy.mjs';
import { endpointMetadata } from '../core/records/storage.mjs';
import { maintainRecords, compactDeletionProofs } from '../core/records/maintenance.mjs';
import { recordsFixture, memoryRecordsRepository } from './helpers/records-remote.mjs';

const encode = value => JSON.stringify(value, null, 2) + '\n';
function source({ device = '0'.repeat(32), days = 1, start = '2026-01-01', gap = 1, consumed = false, label = 'Computer' } = {}) {
  const endpoint = { endpoint_id: 'd' + device + '-codex-1', writer_id: device.slice(0, 8) + '-1234-4234-8234-123456789abc', device_id: device, device_label: label, platform: 'codex', slot: 1, label: label + '_codex_1', created_at: '2026-01-01T12:00:00.000Z' };
  const messages = Array.from({ length: days }, (_, index) => safeMessage({ id: 'message-' + index, sessionId: 'session-' + index, timestamp: new Date(Date.parse(start + 'T12:00:00.000Z') + index * gap * 86400000).toISOString(), role: 'user', text: 'A genuine synthetic user prompt for day ' + index, projectId: 'alpha', projectName: 'Alpha' }, endpoint));
  const result = createBatches(messages, endpoint), files = { [`records/${endpoint.endpoint_id}/metadata.json`]: encode(endpointMetadata(endpoint)), [`records/${endpoint.endpoint_id}/head.json`]: encode(result.head) };
  for (const batch of result.batches) files[batch.path] = batch.content;
  if (consumed) files[`published/consumption/${endpoint.endpoint_id}.json`] = encode({ schema_version: 1, endpoint_id: endpoint.endpoint_id, writer_id: endpoint.writer_id, consumed_through_sequence: result.head.sequence, consumed_head_hash: result.head.hash, resolved_through_sequence: result.head.sequence, resolved_head_hash: result.head.hash, discarded_ranges: [], batches: [], prepared: [], publication_version: 'luna-' + hash(endpoint.endpoint_id).slice(0, 24), published_at: '2026-11-01T12:00:00.000Z' });
  return { endpoint, ...result, files, headPath: `records/${endpoint.endpoint_id}/head.json`, retentionPath: `published/retention/${endpoint.endpoint_id}.json`, consumptionPath: `published/consumption/${endpoint.endpoint_id}.json` };
}

test('normal retention counts scattered record days and only authorizes each uploader to remove its own old consumed day', async t => {
  const config = await recordsFixture(t), first = source({ days: 91, gap: 3, consumed: true }), second = source({ device: '1'.repeat(32), days: 91, gap: 2, consumed: true });
  const client = memoryRecordsRepository({ ...first.files, ...second.files });
  const result = await maintainRecords(config, { client, compact: false });
  assert.equal(result.deleted_batches, 0); assert.equal(result.pressure, false);
  for (const endpoint of [first, second]) {
    const retention = JSON.parse(client.get(endpoint.retentionPath));
    assert.equal(retention.kept_record_days.length, 90); assert.equal(retention.deletions.length, 1);
    assert.equal(retention.deletions[0].date, endpoint.batches[0].manifest.date);
    assert.ok(retention.deletions.every(proof => proof.path.startsWith(`records/${endpoint.endpoint.endpoint_id}/`)));
    assert.ok(endpoint.batches.every(batch => client.get(batch.path) !== undefined), 'the main process does not delete an offline source in normal operation');
  }
  assert.ok(client.commits.every(commit => commit.files.every(file => !file.path.startsWith('records/'))));
});

test('an old unintegrated day remains protected beyond the ninety-day window during normal operation', async t => {
  const config = await recordsFixture(t), pending = source({ days: 91, gap: 2 }), client = memoryRecordsRepository(pending.files);
  await maintainRecords(config, { client, compact: false });
  const retention = JSON.parse(client.get(pending.retentionPath)); assert.equal(retention.deletions.length, 0); assert.equal(retention.kept_record_days.length, 90); assert.ok(pending.batches.every(batch => client.get(batch.path)));
});

test('capacity pressure reclaims consumed raw first even when an unprocessed batch is older', async t => {
  const config = await recordsFixture(t), integrated = source({ start: '2026-11-01', consumed: true }), pending = source({ device: '1'.repeat(32), start: '2026-01-01' });
  const client = memoryRecordsRepository({ ...integrated.files, ...pending.files }), total = [...client.snapshot().values()].reduce((sum, value) => sum + Buffer.byteLength(value), 0);
  const target = total - Buffer.byteLength(integrated.batches[0].content) / 2;
  const result = await maintainRecords(config, { client, force: true, compact: false, policy: { budget_bytes: Math.ceil(target / 0.75) } });
  assert.equal(result.deleted_batches, 1); assert.equal(result.discarded_unprocessed, 0); assert.equal(client.get(integrated.batches[0].path), undefined); assert.ok(client.get(pending.batches[0].path));
  assert.deepEqual(JSON.parse(client.get(integrated.headPath)), integrated.head, 'deletion never rewinds the uploader head');
});

test('emergency raw loss records exact discarded ranges and days without fabricating diary consumption', async t => {
  const config = await recordsFixture(t), pending = source(), client = memoryRecordsRepository(pending.files);
  const result = await maintainRecords(config, { client, force: true, compact: false, policy: { budget_bytes: 256 } });
  assert.equal(result.discarded_unprocessed, 1); assert.equal(client.get(pending.batches[0].path), undefined);
  const retention = JSON.parse(client.get(pending.retentionPath)); assert.deepEqual(retention.discarded_ranges, [{ first_sequence: 1, last_sequence: 1 }]);
  assert.equal(retention.discarded_days['2026-01-01'].messages, 1); assert.equal(retention.discarded_days['2026-01-01'].reason, 'capacity_unprocessed');
  const consumption = JSON.parse(client.get(pending.consumptionPath) || 'null'); assert.ok(!consumption || consumption.consumed_through_sequence === 0); assert.ok(!consumption || consumption.publication_version == null);
  assert.deepEqual(JSON.parse(client.get(pending.headPath)), pending.head);
});

test('repeated own-source cleanup compresses contiguous deleted batches into a bounded hash bridge', async t => {
  const config = await recordsFixture(t), endpoint = source({ days: 20, consumed: true }), client = memoryRecordsRepository(endpoint.files);
  await maintainRecords(config, { client, compact: false, policy: { record_days: 2 } });
  const candidates = JSON.parse(client.get(endpoint.retentionPath)).deletions;
  assert.equal(candidates.length, 18);
  for (const batch of candidates) client.put(batch.path, undefined);
  await maintainRecords(config, { client, compact: false, policy: { record_days: 2 } });
  const retained = JSON.parse(client.get(endpoint.retentionPath));
  assert.equal(retained.bridges.length, 1); assert.equal(retained.bridges[0].first_sequence, 1); assert.equal(retained.bridges[0].last_sequence, 18); assert.equal(retained.deleted.length, 0);
  assert.ok(Buffer.byteLength(client.get(endpoint.retentionPath)) < 5000); assert.ok(client.get(endpoint.batches[18].path)); assert.ok(client.get(endpoint.batches[19].path));
});

test('bridge compression preserves exact endpoints while never deriving a broader loss interval from mixed reasons', () => {
  const firstHash = hash('first'), secondHash = hash('second'), thirdHash = hash('third');
  const result = compactDeletionProofs([{ first_sequence: 1, last_sequence: 1, batch_sequence: 1, previous_hash: '0'.repeat(64), hash: firstHash, reason: 'capacity_consumed' }, { first_sequence: 2, last_sequence: 2, batch_sequence: 2, previous_hash: firstHash, hash: secondHash, reason: 'capacity_unprocessed' }, { first_sequence: 3, last_sequence: 3, batch_sequence: 3, previous_hash: secondHash, hash: thirdHash, reason: 'retention' }]);
  assert.equal(result.length, 1); assert.equal(result[0].first_sequence, 1); assert.equal(result[0].last_sequence, 3); assert.equal(result[0].hash, thirdHash); assert.equal(result[0].contains_discarded, true);
});

test('main history compaction replaces only the current tree using an exact force-with-lease SHA on main', async t => {
  const config = await recordsFixture(t), client = memoryRecordsRepository({ 'unattributed/preserved.json': encode({ value: 'preserved' }) });
  const calls = []; let fetched = null, orphan = 'f'.repeat(40);
  const runGit = async args => {
    calls.push(args);
    if (args[0] === 'fetch') fetched = await client.getHead();
    if (args[0] === 'rev-parse') return { stdout: args[1].endsWith('^{tree}') ? fetched.tree : fetched.sha };
    if (args.includes('commit-tree')) return { stdout: orphan };
    if (args[0] === 'push') {
      const actual = await client.getHead(); assert.ok(args.includes('--force-with-lease=refs/heads/main:' + actual.sha));
      assert.ok(!args.includes('--force')); assert.ok(args.includes(orphan + ':refs/heads/main')); client.replaceHistory(orphan);
    }
    return { stdout: '' };
  };
  const result = await maintainRecords(config, { client, compact: true, runGit });
  assert.equal(result.compacted, true); assert.equal((await client.getHead()).sha, orphan); assert.equal(JSON.parse(client.get('published/protocol.json')).epoch, 2);
  assert.equal(JSON.parse(client.get('unattributed/preserved.json')).value, 'preserved');
  assert.ok(calls.filter(args => args[0] === 'fetch').every(args => args.includes('refs/heads/main')));
});

test('a concurrent remote update makes history replacement fail without overwriting the new data', async t => {
  const config = await recordsFixture(t), client = memoryRecordsRepository(); let fetched = null, attempted = false;
  const runGit = async args => {
    if (args[0] === 'fetch') fetched = await client.getHead();
    if (args[0] === 'rev-parse') return { stdout: args[1].endsWith('^{tree}') ? fetched.tree : fetched.sha };
    if (args.includes('commit-tree')) { client.put('unattributed/concurrent.json', encode({ value: 'arrived during maintenance' })); return { stdout: 'f'.repeat(40) }; }
    if (args[0] === 'push') {
      attempted = true; const current = await client.getHead();
      assert.ok(!args.includes('--force-with-lease=refs/heads/main:' + current.sha));
      throw Object.assign(new Error('force-with-lease rejected a changed branch'), { code: 'RECORDS_REMOTE_CONFLICT' });
    }
    return { stdout: '' };
  };
  await assert.rejects(maintainRecords(config, { client, compact: true, runGit }), { code: 'RECORDS_REMOTE_CONFLICT' });
  assert.equal(attempted, true); assert.equal(JSON.parse(client.get('unattributed/concurrent.json')).value, 'arrived during maintenance'); assert.notEqual((await client.getHead()).sha, 'f'.repeat(40));
});

test('an invalid shared capacity policy fails before any cross-source raw deletion', async t => {
  const config = await recordsFixture(t), endpoint = source(), client = memoryRecordsRepository(endpoint.files);
  const stored = JSON.parse(client.get('published/protocol.json'));
  client.put('published/protocol.json', encode({ ...stored, retention: { budget_bytes: -1 } }));
  await assert.rejects(maintainRecords(config, { client, compact: false }), { code: 'RECORDS_RETENTION_POLICY_INVALID' });
  assert.ok(client.get(endpoint.batches[0].path)); assert.equal(client.commits.length, 0);
});

test('maintenance refuses a non-main branch before any metadata write or raw deletion', async t => {
  const config = await recordsFixture(t), endpoint = source(), client = memoryRecordsRepository(endpoint.files); client.branch = 'separate-data';
  await assert.rejects(maintainRecords(config, { client, compact: true, runGit: async () => assert.fail('no Git history operation') }), { code: 'RECORDS_MAIN_BRANCH_REQUIRED' });
  assert.equal(client.commits.length, 0); assert.ok(client.get(endpoint.batches[0].path));
});

test('lagging provider history size cannot repeatedly delete fresh unprocessed text when the current tree is small', async t => {
  const config = await recordsFixture(t), endpoint = source(), client = memoryRecordsRepository(endpoint.files); client.repositorySizeKiB = 1000000;
  const first = await maintainRecords(config, { client, compact: false });
  assert.equal(first.pressure, false); assert.equal(first.deleted_batches, 0); assert.ok(client.get(endpoint.batches[0].path));
  const raw = safeMessage({ id: 'fresh', sessionId: 'fresh-session', timestamp: '2026-11-01T12:00:00.000Z', role: 'user', text: 'Fresh material must survive a stale size estimate.', projectId: 'alpha', projectName: 'Alpha' }, endpoint.endpoint);
  const next = createBatches([raw], endpoint.endpoint, endpoint.head);
  for (const batch of next.batches) client.put(batch.path, batch.content); client.put(endpoint.headPath, encode(next.head));
  const second = await maintainRecords(config, { client, compact: false });
  assert.equal(second.pressure, false); assert.equal(second.discarded_unprocessed, 0); assert.equal(second.deleted_batches, 0); assert.ok(client.get(next.batches[0].path)); assert.ok(client.get(endpoint.batches[0].path));
});

test('history references outside main stop automatic replacement without deleting tags or current content', async t => {
  const config = await recordsFixture(t), endpoint = source({ consumed: true }), client = memoryRecordsRepository(endpoint.files), calls = [];
  const runGit = async args => {
    calls.push(args);
    if (args[0] === 'ls-remote') return { stdout: 'a'.repeat(40) + '\trefs/heads/main\n' + 'b'.repeat(40) + '\trefs/tags/preserved-snapshot\n' };
    return { stdout: '' };
  };
  await assert.rejects(maintainRecords(config, { client, compact: true, runGit }), { code: 'RECORDS_HISTORY_REFERENCES' });
  assert.ok(calls.every(args => args[0] !== 'push')); assert.ok(client.get(endpoint.batches[0].path)); assert.equal(JSON.parse(client.get('published/protocol.json')).maintenance.active, false);
});
