import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, DAY_BOUNDARY_VERSION, hash, inside, scriptsRoot } from '../core/common.mjs';
import { publishSource } from '../core/source-packet.mjs';
import { collectIntegrationInput, organizeIntegration, publishIntegration } from '../core/integration.mjs';
import { writeIntegrationVerification } from '../core/integration-read-cache.mjs';
import { readTimelineDays } from '../core/timeline.mjs';
import { fixtureIntegrationReview } from './helpers/integration-review.mjs';

const boundary = { timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION };
const firstDate = '2026-10-01', secondDate = '2026-10-02', nativeId = 'native-project';
const fact = brief => ({ project_id: nativeId, project_name: 'Synthetic project', brief, work: ['Synthetic work'], results: ['Synthetic result'], blockers: [], next_steps: ['Synthetic next step'], source_refs: ['synthetic-session'] });
const viewer = dataRoot => ({ workspaceRoot: dataRoot, dataRoot, sourceId: 'viewer', viewer: true, publishedOnly: true, readOnly: true });

async function files(root) {
  const names = await fs.readdir(root, { recursive: true });
  return (await Promise.all(names.map(async name => {
    const file = path.join(root, name), info = await fs.stat(file);
    return [name.replaceAll('\\', '/'), info.isFile() ? hash(await fs.readFile(file)) : 'directory'];
  }))).sort(([one], [two]) => one.localeCompare(two));
}

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'history-published-'));
  t.after(async () => { assert.ok(inside(parent, root)); await fs.rm(root, { recursive: true, force: true }); });
  const config = { workspaceRoot: root, scriptsRoot, runtimeRoot: path.join(root, 'runtime'), dataRoot: path.join(root, 'data'), sourceId: 'synthetic-source', writerId: 'synthetic-writer', sourceKind: 'codex', timezone: 'Asia/Shanghai', dayBoundaryHour: 4 };
  async function publish(brief = 'Published day one') {
    const days = [firstDate, secondDate].map(date => ({ schema_version: 1, source_id: config.sourceId, date, ...boundary, input_hash: hash([date, brief]), generated_at: '2026-10-12T08:00:00Z', model: 'gpt-6-luna', reasoning_effort: 'high', provisional: false, coverage: { status: 'complete' }, projects: [fact(date === firstDate ? brief : 'Published day two')] }));
    await publishSource(config, { protocol_version: 1, source: { source_id: config.sourceId, kind: 'codex', label: 'Synthetic source', writer_id: config.writerId, ...boundary }, projects: [{ id: nativeId, name: 'Synthetic project', paths: [] }], days, display: { protocol_version: 1, source_id: config.sourceId, ...boundary, projects: [{ project_id: nativeId, kind: 'codex_project' }], anchors: {} } });
  }
  await publish();
  const input = await collectIntegrationInput(config);
  let calls = 0;
  const integrated = await organizeIntegration(config, input, { invoke: async (_, prompt) => {
    calls++;
    return { result: fixtureIntegrationReview(prompt, [{ members: [input.projects[0].member_key], name: 'Reviewed synthetic project', evidence: ['Synthetic single-project identity'] }]) };
  } });
  await publishIntegration(config, integrated);
  await atomicJson(path.join(config.dataRoot, 'bubble-edits.json'), { schema_version: 1, edits: [{ project_id: nativeId, date: secondDate, summary: 'Manual published correction', work: ['Manual work'], results: ['Manual result'], blockers: [], next_steps: ['Manual next step'], version: { updated_at: '2026-10-12T09:00:00.000Z', change_id: 'synthetic-manual-edit', updated_by: config.sourceId } }] });
  const receiptRoot = path.join(config.runtimeRoot, 'integration', 'read-verification');
  assert.ok(inside(root, receiptRoot));
  await fs.rm(receiptRoot, { recursive: true, force: true });
  return { root, config, publish, canonicalId: integrated.projects[0].id, calls: () => calls };
}

test('a minimal published viewer reads integrated history and corrected bubbles without enrollment or runtime state', async t => {
  const f = await fixture(t), before = await files(f.root), count = f.calls();
  const result = await readTimelineDays(viewer(f.config.dataRoot));
  assert.equal(result.integration.state, 'ready');
  assert.equal(result.integration.usable, true);
  assert.equal(result.projects[0].id, f.canonicalId);
  assert.equal(result.aliases[nativeId], f.canonicalId);
  assert.equal(result.reference_projects.find(project => project.id === f.canonicalId).name, 'Reviewed synthetic project');
  for (const [field, value] of Object.entries(boundary)) assert.equal(result[field], value);
  assert.equal(result.days[0].projects[0].brief, 'Published day one');
  assert.equal(result.days[1].projects[0].brief, 'Manual published correction');
  assert.equal(result.days[1].projects[0].edited, true);
  assert.equal(result.days[1].projects[0].integrated, true);
  assert.equal(f.calls(), count, 'reading never invokes the synthetic model callback');
  assert.deepEqual(await files(f.root), before, 'published reads create no runtime directories or cache files');
});

test('published-only readers ignore a poisoned runtime pointer and retain fresh fallback facts and correction aliases', async t => {
  const f = await fixture(t);
  await fs.mkdir(path.join(f.config.runtimeRoot, 'sync'), { recursive: true });
  await fs.writeFile(path.join(f.config.runtimeRoot, 'sync', 'read.json'), '{invalid runtime pointer');
  const config = { ...viewer(f.config.dataRoot), runtimeRoot: f.config.runtimeRoot };
  assert.equal((await readTimelineDays(config)).integration.usable, true);
  await f.publish('Newest published day one');
  const before = await files(f.root), result = await readTimelineDays(config);
  assert.equal(result.integration.state, 'stale');
  assert.equal(result.integration.usable, false);
  const currentId = result.projects[0].id;
  assert.equal(result.aliases[nativeId], currentId);
  assert.equal(result.aliases[f.canonicalId], currentId);
  assert.equal(result.days[0].projects[0].brief, 'Newest published day one');
  assert.equal(result.days[0].projects[0].integrated, undefined);
  assert.equal(result.days[1].projects[0].brief, 'Manual published correction');
  assert.deepEqual(result.days[1].projects[0].work, ['Manual work']);
  assert.deepEqual(await files(f.root), before);
});

test('read-only validation cannot persist a receipt even with a valid writable runtime path', async t => {
  const f = await fixture(t), before = await files(f.root), digest = 'a'.repeat(64);
  assert.equal(await writeIntegrationVerification({ ...f.config, readOnly: true }, f.config.dataRoot, digest, digest, digest), false);
  assert.deepEqual(await files(f.root), before);
  assert.equal(await writeIntegrationVerification(f.config, f.config.dataRoot, digest, digest, digest), true, 'the same fixture path is writable for ordinary application readers');
});
