import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { publishSource } from '../core/source-packet.mjs';
import { runSync, readRemoteSnapshot } from '../core/sync.mjs';
import { integrationInputFromTree } from '../core/integration.mjs';
import { withUserDataLock, writePreferencePatch } from '../core/preferences.mjs';
import { DAY_BOUNDARY_VERSION, hash } from '../core/common.mjs';
import { fixture } from './helpers/sync.mjs';

function packet(config, date, brief) {
  const row = { project_id: 'project-one', project_name: 'Project', brief, work: [brief], results: [], blockers: [], next_steps: [], source_refs: ['fixture-session'] };
  const day = { schema_version: 1, source_id: config.sourceId, date, timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION, input_hash: hash([date, brief]), generated_at: '2026-10-12T10:00:00Z', model: 'gpt-6-luna', reasoning_effort: 'high', provisional: false, coverage: { status: 'complete', errors: [] }, projects: [row] };
  return { protocol_version: 1, source: { source_id: config.sourceId, kind: 'codex', label: config.sourceId, writer_id: config.writerId, timezone: 'Asia/Shanghai', day_boundary_hour: 4 }, projects: [{ id: row.project_id, name: row.project_name, paths: [] }], days: [day], display: { protocol_version: 1, source_id: config.sourceId, timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION, projects: [{ project_id: row.project_id, kind: 'unknown', repository: null }], anchors: { [date]: { [row.project_id]: { summary_hash: hash(row), input_hash: day.input_hash, fraction: .5, source: 'producer', approximate: true, count: 1, kind: 'unknown' } } } } };
}

test('shared latest-only policy removes historical copies on Git round trips without changing other sources or losing dates', async t => {
  const f = await fixture(t), first = await f.config('codex-current'), second = await f.config('cursor-other-device');
  for (const config of [first, second]) {
    await publishSource(config, packet(config, '2026-10-01', config.sourceId + ' first date'));
    await publishSource(config, packet(config, '2026-10-02', config.sourceId + ' second date'));
    assert.equal((await runSync(config)).state, 'synced');
  }
  await runSync(first, { pullOnly: true });
  const before = await integrationInputFromTree((await readRemoteSnapshot(first)).root);
  await withUserDataLock(first, () => writePreferencePatch(first, { diaryRetention: 'latest' }));
  const result = await runSync(first);
  assert.equal(result.state, 'synced', JSON.stringify(result)); assert.equal(result.pending, false);
  const pointer = await readRemoteSnapshot(first), after = await integrationInputFromTree(pointer.root);
  assert.equal(after.inputHash, before.inputHash);
  for (const config of [first, second]) assert.equal((await fs.readdir(path.join(pointer.root, 'sources', config.sourceId, 'versions'))).length, 1);
  assert.deepEqual((await fs.readdir(path.join(first.runtimeRoot, 'sync/revisions'))), [pointer.revision]);
  const count = await f.count();
  assert.equal((await runSync(first)).state, 'synced'); assert.equal(await f.count(), count);
  // The other source can still have old local copies when it receives the
  // policy. Its next transfer must not reintroduce those copies remotely.
  const other = await runSync(second); assert.equal(other.state, 'synced', JSON.stringify(other));
  const remote = (await readRemoteSnapshot(second)).root;
  for (const config of [first, second]) assert.equal((await fs.readdir(path.join(remote, 'sources', config.sourceId, 'versions'))).length, 1);
  assert.equal((await integrationInputFromTree(remote)).inputHash, before.inputHash);
});
