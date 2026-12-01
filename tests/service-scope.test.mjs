import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { describeServiceScope, verifyServiceScope } from '../app/service-scope.mjs';
import { hash, inside } from '../core/common.mjs';

const scriptsRoot = path.resolve(import.meta.dirname, '..');
const fixturesRoot = path.join(scriptsRoot, '.local', 'tests');
const remote = 'https://github.com/synthetic-service-test/diary-data.git';
const origin = { readRemote: async () => 'git@github.com:synthetic-service-test/diary-data.git' };
const base = () => ({ workspaceRoot: scriptsRoot, scriptsRoot, dataRoot: path.join(scriptsRoot, 'SyntheticServiceData'), sourceId: 'codex-service', sourceKind: 'codex', profileFingerprint: hash({ codexHome: 'synthetic-private-history' }), dataRemote: null, port: 4318, syncIntervalMs: 3600000, featureModules: [] });

test('legacy origin and the same explicitly frozen destination describe the same service scope', async () => {
  const config = base(), before = structuredClone(config);
  const legacy = await describeServiceScope(config, origin);
  const explicit = await describeServiceScope({ ...config, dataRemote: remote }, origin);
  assert.match(legacy.fingerprint, /^[a-f0-9]{64}$/); assert.equal(legacy.fingerprint, explicit.fingerprint);
  assert.equal(legacy.remote, 'git@github.com:synthetic-service-test/diary-data.git'); assert.equal(explicit.remote, remote);
  assert.deepEqual(await verifyServiceScope(config, explicit.fingerprint, origin), legacy);
  assert.deepEqual(config, before);
});

test('service fingerprints bind profile, destination, interval, port and normalized data path', async () => {
  const config = base(), original = await describeServiceScope(config, origin);
  const changes = [
    { profileFingerprint: hash({ codexHome: 'synthetic-changed-history' }) },
    { syncIntervalMs: 0 }, { syncIntervalMs: 1800000 }, { port: 4319 },
    { dataRoot: path.join(scriptsRoot, 'AnotherSyntheticData') },
  ];
  for (const patch of changes) assert.notEqual((await describeServiceScope({ ...config, ...patch }, origin)).fingerprint, original.fingerprint);
  const destination = await describeServiceScope({ ...config, dataRemote: 'https://github.com/synthetic-service-test/another-diary.git' }, { readRemote: async () => null });
  assert.notEqual(destination.fingerprint, original.fingerprint);
  const paused = await describeServiceScope({ ...config, syncIntervalMs: 0 }, origin);
  assert.equal(paused.remote, 'git@github.com:synthetic-service-test/diary-data.git', 'ordinary page synchronization still binds its destination when the timer is off');
  const firstPath = await describeServiceScope({ ...config, dataRoot: 'C:\\Synthetic\\Data\\' }, origin);
  const samePath = await describeServiceScope({ ...config, dataRoot: 'c:/synthetic/data' }, origin);
  assert.equal(firstPath.fingerprint, samePath.fingerprint);
});

test('verification rejects malformed or changed scopes with a generic message and no secret disclosure', async () => {
  const config = { ...base(), privateExtra: 'never-disclose-this-private-value' }, original = await describeServiceScope(config, origin);
  assert.deepEqual(Object.keys(original).sort(), ['fingerprint', 'remote']);
  assert.equal(JSON.stringify(original).includes(config.privateExtra), false);
  let reads = 0;
  for (const expected of [undefined, null, false, '', 'invalid-private-secret', 'a'.repeat(63), 'G'.repeat(64)]) {
    await assert.rejects(verifyServiceScope(config, expected, { readRemote: async () => { reads++; return remote; } }), error => {
      assert.equal(error.code, 'SKILL_SERVICE_SCOPE_CHANGED'); assert.equal(error.message.includes('private-secret'), false); return true;
    });
  }
  assert.equal(reads, 0);
  await assert.rejects(verifyServiceScope({ ...config, port: 4319 }, original.fingerprint, origin), { code: 'SKILL_SERVICE_SCOPE_CHANGED' });
  await assert.rejects(verifyServiceScope({ ...config, dataRemote: 'https://private-secret@github.com/synthetic-service-test/diary-data.git' }, original.fingerprint, origin), error => {
    assert.equal(error.code, 'SKILL_SERVICE_SCOPE_CHANGED'); assert.equal(error.message.includes('private-secret'), false); return true;
  });
});

test('scope mismatch performs only injected origin reads and leaves configuration and directories untouched', async t => {
  const root = path.join(fixturesRoot, 'service-scope-' + crypto.randomUUID());
  await fs.mkdir(root, { recursive: true });
  t.after(async () => { assert.ok(inside(fixturesRoot, root)); await fs.rm(root, { recursive: true, force: true }); });
  const config = { ...base(), workspaceRoot: root, scriptsRoot: path.join(root, 'AIdiaryScripts'), dataRoot: path.join(root, 'AIdiaryData') };
  let reads = 0;
  const dependencies = { readRemote: async () => { reads++; return remote; }, runProcess: () => { throw new Error('No network process is permitted.'); } };
  const original = structuredClone(config), first = await describeServiceScope(config, dependencies);
  const before = await fs.readdir(root);
  await assert.rejects(verifyServiceScope({ ...config, syncIntervalMs: 300000 }, first.fingerprint, dependencies), { code: 'SKILL_SERVICE_SCOPE_CHANGED' });
  assert.deepEqual(config, original); assert.deepEqual(await fs.readdir(root), before); assert.equal(reads, 2);
});

test('a local-only service scope is distinct and needs no destination inspection or saved preference mutation', async () => {
  const config = base(), before = structuredClone(config);
  let remoteReads = 0;
  const localOptions = { localOnly: true, readRemote: async () => { remoteReads++; throw new Error('No destination read is needed for local viewing.'); } };
  const local = await describeServiceScope(config, localOptions);
  assert.equal(local.remote, null); assert.equal(remoteReads, 0);
  assert.deepEqual(await verifyServiceScope({ ...config, localOnly: true, viewer: true, port: 0 }, local.fingerprint, localOptions), local);
  assert.notEqual(local.fingerprint, (await describeServiceScope({ ...config, syncIntervalMs: 0 }, origin)).fingerprint);
  assert.deepEqual(await describeServiceScope({ ...config, dataRemote: 'invalid saved remote', port: 65000 }, localOptions), local);
  assert.deepEqual(config, before);
});

test('service scope binds hourly model work even with the published-data timer and opening refresh disabled', async () => {
  const config = {
    ...base(), syncIntervalMs: 0,
    processing: { backend: 'codex-cli', model: 'luna-latest', reasoning: 'high' },
    desktopProcessing: { configured: true, autonomous: true, canAutoRefresh: false, canManualRefresh: true, reason: 'automatic_sync_disabled' },
  };
  const scheduled = await describeServiceScope(config, origin);
  const demo = await describeServiceScope({ ...config, demoMode: true }, origin);
  assert.notEqual(scheduled.fingerprint, demo.fingerprint, 'The service guard must bind background model eligibility.');
  await assert.rejects(verifyServiceScope({ ...config, demoMode: true }, scheduled.fingerprint, origin), { code: 'SKILL_SERVICE_SCOPE_CHANGED' });
});

test('read-only inspection and native loading bind the same ordinary actionable service scope', async () => {
  const config = {
    ...base(), viewer: false, readOnly: false, syncIntervalMs: 0,
    processing: { backend: 'codex-cli', model: 'luna-latest', reasoning: 'high' },
    desktopProcessing: { configured: true, autonomous: true, canAutoRefresh: true, canManualRefresh: true, reason: 'ready' },
  };
  const inspection = { ...config, viewer: true, readOnly: true };
  const before = structuredClone(inspection);
  const preview = await describeServiceScope(inspection, origin);
  assert.deepEqual(preview, await describeServiceScope(config, origin));
  assert.deepEqual(await verifyServiceScope(config, preview.fingerprint, origin), preview);
  assert.deepEqual(inspection, before, 'Preview scope discovery must leave read-only configuration untouched.');
});
