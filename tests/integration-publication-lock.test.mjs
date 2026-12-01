import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, DAY_BOUNDARY_VERSION, hash, readJson, scriptsRoot, workspaceRoot } from '../core/common.mjs';
import { publishSource } from '../core/source-packet.mjs';
import { collectIntegrationInput, organizeIntegration, publishIntegration, validateIntegrationTree } from '../core/integration.mjs';
import { withUserDataLock } from '../core/preferences.mjs';

async function fixture(t) {
  const parent = path.resolve(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'integration-publication-lock-'));
  t.after(async () => {
    assert.ok(path.resolve(root).startsWith(parent + path.sep));
    await fs.rm(root, { recursive: true, force: true });
  });
  const config = { workspaceRoot, scriptsRoot, runtimeRoot: path.join(root, 'runtime'), dataRoot: path.join(root, 'data'), sourceId: 'codex-publication', writerId: 'writer-publication', sourceKind: 'codex', sourceLabel: 'Synthetic publication source', timezone: 'Asia/Shanghai', dayBoundaryHour: 4, maxPromptBytes: 131072, retryDelayMs: 0, featureModules: [] };
  return config;
}
function packet(config, brief) {
  const date = '2026-11-30', id = 'fixture-project', name = 'FixtureProject';
  const row = { project_id: id, project_name: name, brief, work: [brief], results: ['Synthetic result'], blockers: [], next_steps: [], source_refs: ['synthetic-session'] };
  const day = { schema_version: 1, source_id: config.sourceId, date, timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION, input_hash: hash(brief), generated_at: '2026-11-30T01:00:00Z', model: 'gpt-6-luna', reasoning_effort: 'high', provisional: false, coverage: { status: 'complete', errors: [] }, projects: [row] };
  return { protocol_version: 1, source: { source_id: config.sourceId, kind: config.sourceKind, label: config.sourceLabel, writer_id: config.writerId, timezone: 'Asia/Shanghai', day_boundary_hour: 4 }, projects: [{ id, name, paths: ['C:/Synthetic/FixtureProject'], repository: 'github.com/synthetic/publication' }], days: [day], display: { protocol_version: 1, source_id: config.sourceId, timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION, projects: [{ project_id: id, kind: 'codex_project', repository: 'github.com/synthetic/publication' }], anchors: { [date]: { [id]: { summary_hash: hash(row), input_hash: day.input_hash, fraction: 0.5, source: 'message', approximate: false, count: 1, kind: 'codex_project' } } } } };
}
async function prepare(config, brief) {
  await publishSource(config, packet(config, brief));
  const input = await collectIntegrationInput(config);
  return organizeIntegration(config, input, { invoke: async () => assert.fail('fixed synthetic identities require no model') });
}
async function heldLock(config) {
  let release, entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const held = withUserDataLock(config, () => new Promise(resolve => { release = resolve; entered(); }));
  await ready;
  return async () => { release(); await held; };
}
const versions = config => fs.readdir(path.join(config.dataRoot, 'integrated', 'versions')).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
async function privateCandidateReady(config) {
  const root = path.join(config.runtimeRoot, 'integration', 'candidates');
  for (let attempt = 0; attempt < 200; attempt++) {
    const candidates = await fs.readdir(root).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
    for (const candidate of candidates) if (await readJson(path.join(root, candidate, 'manifest.json'))) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('publication did not stage its private candidate');
}

test('background publication waits for a short user-data write without exposing the staged snapshot or repeating inference', async t => {
  const config = await fixture(t), original = await prepare(config, 'Original synthetic work');
  await publishIntegration(config, original);
  const candidate = await prepare(config, 'New synthetic work'), old = await readJson(path.join(config.dataRoot, 'integrated', 'active.json'));
  const release = await heldLock(config);
  let settled = false;
  const pending = publishIntegration(config, candidate).then(value => { settled = true; return value; });
  try {
    await privateCandidateReady(config);
    assert.equal(settled, false);
    assert.equal((await versions(config)).length, 1);
    assert.deepEqual(await readJson(path.join(config.dataRoot, 'integrated', 'active.json')), old);
  } finally { await release(); }
  const published = await pending;
  assert.notEqual(published.version, old.version);
  assert.equal((await validateIntegrationTree(config.dataRoot)).active.version, published.version);
});

test('cancellation during publication admission leaves no public or private orphan candidate', async t => {
  const config = await fixture(t), original = await prepare(config, 'Original synthetic work');
  await publishIntegration(config, original);
  const candidate = await prepare(config, 'New synthetic work'), controller = new AbortController(), release = await heldLock(config);
  const pending = publishIntegration({ ...config, signal: controller.signal }, candidate).then(() => null, error => error);
  try { await privateCandidateReady(config); controller.abort(); assert.equal((await pending).code, 'TASK_INTERRUPTED'); }
  finally { await release(); }
  assert.equal((await versions(config)).length, 1);
  assert.deepEqual(await fs.readdir(path.join(config.runtimeRoot, 'integration', 'candidates')), []);
});

test('a source change while waiting rejects privately before the active pointer can move', async t => {
  const config = await fixture(t), original = await prepare(config, 'Original synthetic work');
  await publishIntegration(config, original);
  const candidate = await prepare(config, 'Candidate synthetic work'), old = await readJson(path.join(config.dataRoot, 'integrated', 'active.json')), release = await heldLock(config);
  const pending = publishIntegration(config, candidate).then(() => null, error => error);
  try { await privateCandidateReady(config); await publishSource(config, packet(config, 'Newer source work')); }
  finally { await release(); }
  assert.equal((await pending).code, 'INTEGRATION_INPUT_CHANGED');
  assert.deepEqual(await readJson(path.join(config.dataRoot, 'integrated', 'active.json')), old);
  assert.equal((await versions(config)).length, 1);
});

test('an active-pointer write failure removes only the newly installed public candidate', async t => {
  const config = await fixture(t), original = await prepare(config, 'Original synthetic work');
  await publishIntegration(config, original);
  const candidate = await prepare(config, 'New synthetic work'), file = path.join(config.dataRoot, 'integrated', 'active.json'), old = await readJson(file), rename = fs.rename;
  t.mock.method(fs, 'rename', async (from, to) => {
    if (to === file) throw Object.assign(new Error('Synthetic pointer write denied'), { code: 'EACCES' });
    return rename(from, to);
  });
  await assert.rejects(publishIntegration(config, candidate), { code: 'EACCES' });
  assert.deepEqual(await readJson(file), old);
  assert.equal((await versions(config)).length, 1);
  assert.deepEqual(await fs.readdir(path.join(config.runtimeRoot, 'integration', 'candidates')), []);
});

test('a remotely replaced active pointer during lock admission cannot be overwritten', async t => {
  const config = await fixture(t), first = await prepare(config, 'First synthetic work');
  await publishIntegration(config, first);
  const file = path.join(config.dataRoot, 'integrated', 'active.json'), firstActive = await readJson(file);
  await publishIntegration(config, await prepare(config, 'Second synthetic work'));
  const candidate = await prepare(config, 'Third synthetic work'), release = await heldLock(config);
  const pending = publishIntegration(config, candidate).then(() => null, error => error);
  try { await privateCandidateReady(config); await atomicJson(file, firstActive); }
  finally { await release(); }
  assert.equal((await pending).code, 'INTEGRATION_ACTIVE_CHANGED');
  assert.deepEqual(await readJson(file), firstActive);
  assert.equal((await versions(config)).length, 2);
});

test('a directory link introduced during publication admission cannot redirect the staged candidate', async t => {
  const config = await fixture(t), candidate = await prepare(config, 'Synthetic boundary check'), controller = new AbortController(), release = await heldLock(config);
  const pending = publishIntegration({ ...config, signal: controller.signal }, candidate).then(() => null, error => error);
  const outside = path.join(config.runtimeRoot, 'link-target');
  let linked = false;
  try {
    await privateCandidateReady(config);
    await fs.mkdir(outside, { recursive: true });
    await fs.mkdir(path.join(config.dataRoot, 'integrated'), { recursive: true });
    try { await fs.symlink(outside, path.join(config.dataRoot, 'integrated', 'versions'), 'junction'); linked = true; }
    catch (error) {
      if (!['EACCES', 'EPERM', 'ENOTSUP'].includes(error.code)) throw error;
      controller.abort(); t.skip('Directory-link creation is unavailable.');
    }
  } finally { await release(); }
  const error = await pending;
  if (!linked) return;
  assert.equal(error.code, 'INTEGRATION_SYMLINK');
  assert.deepEqual(await fs.readdir(outside), []);
  assert.deepEqual(await fs.readdir(path.join(config.runtimeRoot, 'integration', 'candidates')), []);
});
