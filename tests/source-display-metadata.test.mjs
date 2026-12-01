import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot, atomicJson } from '../core/common.mjs';
import { timelineSources, timelineRevision } from '../core/timeline-revision.mjs';
import { addProjectSourceLabels } from '../core/project-display-names.mjs';
import { integrationDisplayInput } from '../core/integration-display-input.mjs';
import { hasNativeProjectMembership } from '../shared/project-color-model.js';

const endpoint = `d${'a'.repeat(32)}-codex-1`, writer = '11111111-1111-4111-8111-111111111111';

test('stale publication reconstruction retains proven membership without importing newer source classifications', () => {
  const entries = ['unknown', 'project'].map((membership_status, index) => ({ project_id: 'p', project_name: 'Native project', brief: 'Existing facts', work: [], results: [], blockers: [], next_steps: [], source_refs: ['s'], member_key: endpoint + '/p', source_id: endpoint, source_name: 'Codex', producer: 'codex', kind: 'codex_project', membership_status, coverage: {}, anchor: {}, generated_at: '2026-11-20T10:00:00Z' }));
  const snapshot = { root: 'unused', manifest: { input_hash: 'published', source_digests: {} }, days: entries.map((entry, index) => ({ date: '2026-11-2' + index, projects: [{ sourceEntries: [entry] }] })), projects: [{ name: 'Native project', kind: 'codex_project', members: [endpoint + '/p'] }] };
  const retained = integrationDisplayInput(snapshot, [{ sourceId: endpoint, display: { projects: [{ project_id: 'p', membership_status: 'projectless' }] } }]);
  assert.equal(hasNativeProjectMembership(retained.sources[0].display.projects[0]), true);
  assert.equal(retained.sources[0].display.projects[0].membership_status, 'project');
});
async function fixture(t, { remote = false } = {}) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'source-display-os-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = { scriptsRoot, workspaceRoot: root, runtimeRoot: path.join(root, '.local'), dataRoot: path.join(root, 'Data'), sourceId: 'main-controller', storageVersion: 2, viewer: true };
  const dataRoot = remote ? path.join(config.runtimeRoot, 'remote-tree') : config.dataRoot;
  const sourceFile = path.join(dataRoot, 'published', 'sources', endpoint, 'source.json');
  await atomicJson(sourceFile, { schema_version: 1, source_id: endpoint, writer_id: writer, label: 'Windows Codex is an editable label', kind: 'codex', timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: 'asia-shanghai-0400-v1' });
  await atomicJson(path.join(path.dirname(sourceFile), 'display.json'), {});
  const metadataFile = path.join(dataRoot, 'records', endpoint, 'metadata.json');
  const metadata = { schema_version: 1, endpoint_id: endpoint, writer_id: writer, device_id: 'a'.repeat(32), device_label: 'Synthetic device', platform: 'codex', slot: 1, label: 'Synthetic Codex', created_at: '2026-11-22T00:00:00Z' };
  if (remote) await atomicJson(path.join(config.runtimeRoot, 'sync', 'read.json'), { root: dataRoot, revision: 'b'.repeat(40) });
  return { root, config, metadataFile, metadata, sourceFile, source: async () => (await timelineSources(config))[0] };
}

test('bound endpoint OS overlays display read-only and invalidates timeline revisions without changing publication facts', async t => {
  const f = await fixture(t), original = await fs.readFile(f.sourceFile);
  const revision = () => timelineRevision(f.config, { integrationState: { status: { state: 'missing', usable: false }, snapshot: null } });
  const before = await revision();
  assert.equal(addProjectSourceLabels(new Map(), await f.source(), [{ id: 'p', paths: [] }]).get(endpoint + '/p'), 'codex');
  await atomicJson(f.metadataFile, { ...f.metadata, device_os: 'linux' });
  const source = await f.source();
  assert.equal(source.metadata.device_os, 'linux');
  assert.equal(addProjectSourceLabels(new Map(), source, [{ id: 'p', paths: [] }]).get(endpoint + '/p'), 'linux-codex');
  const retained = integrationDisplayInput({ root: f.root, manifest: { input_hash: 'published-hash', source_digests: {} }, days: [], projects: [{ name: 'Retained project', kind: 'codex_project', members: [endpoint+'/p'] }] }, [source]);
  assert.equal(retained.sources[0].metadata.device_os, 'linux', 'pending integration retains verified source OS without importing new facts');
  assert.equal(Object.hasOwn(retained.input.sources[0].metadata, 'device_os'), false, 'OS remains a display hint outside integration input facts');
  const after = await revision(); assert.notEqual(after.data_revision, before.data_revision); assert.notEqual(after.source_epoch, before.source_epoch);
  assert.deepEqual(await fs.readFile(f.sourceFile), original);
});

test('foreign writer, endpoint or unsupported OS evidence stays unknown', async t => {
  const f = await fixture(t);
  for (const changed of [{ writer_id: '22222222-2222-4222-8222-222222222222', device_os: 'win32' }, { endpoint_id: `d${'a'.repeat(32)}-codex-2`, slot: 2, device_os: 'win32' }, { device_os: 'windows' }]) {
    await atomicJson(f.metadataFile, { ...f.metadata, ...changed });
    assert.equal((await f.source()).metadata.device_os, undefined);
  }
});

test('synchronized publications use their matching snapshot OS rather than a different local tree', async t => {
  const f = await fixture(t, { remote: true });
  await atomicJson(f.metadataFile, { ...f.metadata, device_os: 'darwin' });
  await atomicJson(path.join(f.config.dataRoot, 'records', endpoint, 'metadata.json'), { ...f.metadata, device_os: 'win32' });
  assert.equal((await f.source()).metadata.device_os, 'darwin');
});

test('v2 central readers prefer a locally published endpoint over its older synchronized snapshot', async t => {
  const f=await fixture(t,{remote:true}),remote=JSON.parse(await fs.readFile(f.sourceFile,'utf8'));
  assert.notEqual(f.config.sourceId,endpoint);
  await atomicJson(path.join(f.config.dataRoot,'published/sources',endpoint,'source.json'),{...remote,label:'New local publication'});
  await atomicJson(path.join(f.config.dataRoot,'published/sources',endpoint,'display.json'),{});
  const selected=await f.source();assert.equal(selected.remote,false);assert.equal(selected.label,'New local publication');assert.equal(selected.metadata.writer_id,writer);
});

test('v2 central readers retain the synchronized source when no corresponding local publication exists',async t=>{
  const f=await fixture(t,{remote:true});await atomicJson(path.join(f.config.dataRoot,'records',endpoint,'metadata.json'),{...f.metadata,device_os:'win32'});
  assert.equal((await f.source()).remote,true);assert.equal((await f.source()).base,path.dirname(f.sourceFile));
});

test('legacy readers still prefer another source synchronized snapshot over a local copy',async t=>{
  const f=await fixture(t,{remote:true}),remoteRoot=path.resolve(f.sourceFile,'../../../..');
  await fs.cp(path.dirname(f.sourceFile),path.join(remoteRoot,'sources',endpoint),{recursive:true});
  const remote=JSON.parse(await fs.readFile(f.sourceFile,'utf8'));await atomicJson(path.join(f.config.dataRoot,'sources',endpoint,'source.json'),{...remote,label:'Legacy local pending copy'});
  await atomicJson(path.join(f.config.dataRoot,'sources',endpoint,'display.json'),{});
  const selected=(await timelineSources({...f.config,storageVersion:1}))[0];assert.equal(selected.remote,true);assert.equal(selected.label,remote.label);
});

test('linked metadata directories are not read for display OS', async t => {
  const f = await fixture(t); await atomicJson(f.metadataFile, { ...f.metadata, device_os: 'win32' });
  const directory = path.dirname(f.metadataFile), moved = path.join(f.root, 'moved-endpoint');
  await fs.rename(directory, moved); await fs.symlink(moved, directory, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await f.source()).metadata.device_os, undefined);
});
