import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, readJson, scriptsRoot, workspaceRoot } from '../core/common.mjs';
import { assertUpdateWriter, runUpdate } from '../core/engine.mjs';

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const runtimeRoot = await fs.mkdtemp(path.join(parent, 'engine-writer-'));
  t.after(() => fs.rm(runtimeRoot, { recursive: true, force: true }));
  const config = { scriptsRoot, workspaceRoot, runtimeRoot, dataRoot: path.join(runtimeRoot, 'data'), sourceId: 'codex-writer-test', writerId: 'writer-one', timezone: 'Asia/Shanghai', dayBoundaryHour: 4, sourceKind: 'codex', model: 'gpt-6-luna', reasoning: 'high' };
  return { config, base: path.join(config.dataRoot, 'sources', config.sourceId) };
}
function disallowedDependencies(calls, extra = {}) {
  return { collectSnapshot: async () => { calls.scans++; throw new Error('scanner must not run'); }, summarizeDay: async () => { calls.models++; throw new Error('model must not run'); }, ...extra };
}

test('local base ownership mismatch stops before scanning, model calls or published identity changes', async t => {
  const { config, base } = await fixture(t), calls = { scans: 0, models: 0 };
  const identity = { schema_version: 1, source_id: config.sourceId, writer_id: 'other-device' };
  await atomicJson(path.join(base, 'source.json'), identity);
  const original = await fs.readFile(path.join(base, 'source.json'));
  await assert.rejects(runUpdate(config, disallowedDependencies(calls)), { code: 'SOURCE_WRITER_CONFLICT' });
  assert.deepEqual(calls, { scans: 0, models: 0 });
  assert.deepEqual(await fs.readFile(path.join(base, 'source.json')), original);
  assert.equal((await readJson(path.join(config.runtimeRoot, 'status.json'))).state, 'failed');
});

test('effective version ownership is checked separately from the base identity', async t => {
  const { config, base } = await fixture(t), calls = { scans: 0, models: 0 };
  await atomicJson(path.join(base, 'source.json'), { writer_id: config.writerId });
  await atomicJson(path.join(base, 'active.json'), { schema_version: 1, version: 'published-one' });
  await atomicJson(path.join(base, 'versions', 'published-one', 'source.json'), { writer_id: 'other-device' });
  await assert.rejects(runUpdate(config, disallowedDependencies(calls)), { code: 'SOURCE_WRITER_CONFLICT' });
  assert.deepEqual(calls, { scans: 0, models: 0 });
});

test('real fetched read pointer ownership stops updates even when local ownership matches', async t => {
  const { config, base } = await fixture(t), calls = { scans: 0, models: 0 };
  await atomicJson(path.join(base, 'source.json'), { writer_id: config.writerId });
  const revision = 'a'.repeat(40), root = path.join(config.runtimeRoot, 'sync', 'revisions', revision);
  await atomicJson(path.join(root, 'sources', config.sourceId, 'source.json'), { writer_id: 'another-writer' });
  await atomicJson(path.join(config.runtimeRoot, 'sync', 'read.json'), { revision, root });
  await assert.rejects(runUpdate(config, disallowedDependencies(calls)), { code: 'SOURCE_WRITER_CONFLICT' });
  assert.deepEqual(calls, { scans: 0, models: 0 });
});

test('legacy unclaimed sources and matching native/remote identities remain compatible', async t => {
  const { config, base } = await fixture(t);
  await atomicJson(path.join(base, 'source.json'), { source_id: config.sourceId });
  await assertUpdateWriter(config);
  await atomicJson(path.join(base, 'source.json'), { writer_id: config.writerId });
  const revision = 'b'.repeat(40), root = path.join(config.runtimeRoot, 'sync', 'revisions', revision);
  const remoteBase = path.join(root, 'sources', config.sourceId);
  await atomicJson(path.join(remoteBase, 'source.json'), { writer_id: config.writerId });
  await atomicJson(path.join(remoteBase, 'active.json'), { schema_version: 1, version: 'remote-current' });
  await atomicJson(path.join(remoteBase, 'versions', 'remote-current', 'source.json'), { writer_id: config.writerId });
  await atomicJson(path.join(config.runtimeRoot, 'sync', 'read.json'), { revision, root });
  await assertUpdateWriter(config);
  await atomicJson(path.join(remoteBase, 'versions', 'remote-current', 'source.json'), { writer_id: 'foreign-current' });
  await assert.rejects(assertUpdateWriter(config), { code: 'SOURCE_WRITER_CONFLICT' });
});
