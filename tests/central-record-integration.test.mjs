import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot, workspaceRoot, atomicJson, hash, readJson } from '../core/common.mjs';
import { prepareCentralSources, finalizeCentralConsumption, readConsumption, integrationChanges } from '../core/records/central-integration.mjs';
import { collectIntegrationInput, organizeIntegration, publishIntegration, readIntegrationSnapshot } from '../core/integration.mjs';
import { publishedPath } from '../core/data-layout.mjs';
import { runRecordsDataAction } from '../core/records/central-workflow.mjs';
import { createBatches } from '../core/records/batches.mjs';
import { safeMessage } from '../core/records/privacy.mjs';
import { endpointMetadata, readUploadedRecords } from '../core/records/storage.mjs';
import { rebindIntegrationProvisional } from '../core/integration.mjs';
import { readTimeline, readTimelineDays, readTimelineDay, readProjectHistory, readProjectCatalog } from '../core/timeline.mjs';
import { readManualRecords, saveManualRecord } from '../core/manual-records.mjs';
import { getStatus } from '../core/workflow.mjs';
import { publishSource, validatePublishedTree } from '../core/source-packet.mjs';
import { runMainSync } from '../core/records/main-sync.mjs';
import { walkData } from '../core/records/archive.mjs';
import { memoryRecordsRepository } from './helpers/records-remote.mjs';
import { readUserMessageCount } from '../core/user-message-counts.mjs';
import { repairRecordMessageStatistics } from '../core/records/message-statistics.mjs';
import heartbeat from '../features/heartbeat/index.mjs';
import { publicHeartbeat } from '../features/heartbeat/backend/store.mjs';
import { withUserDataLock, writePreferencePatch } from '../core/preferences.mjs';
import { readBubbleEdit, saveBubbleEdit } from '../core/bubble-edits.mjs';
import { endpointLogPaths } from '../core/records/endpoint-log.mjs';
import { fixtureIntegrationReview } from './helpers/integration-review.mjs';

const endpoint = 'd0123456789abcdef-codex-1';
async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'central-records-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = { workspaceRoot, scriptsRoot, storageVersion: 2, runtimeRoot: path.join(root, 'runtime'), dataRoot: path.join(root, 'data'), sourceId: 'main-codex', writerId: 'main-writer', sourceKind: 'codex', sourceLabel: 'Main', timezone: 'Asia/Shanghai', dayBoundaryHour: 4, maxPromptBytes: 131072, retryDelayMs: 0, featureModules: [] };
  await atomicJson(publishedPath(config, 'protocol.json'), { schema_version: 2, epoch: 1 });
  return config;
}
function records({ date = '2026-11-01', sequence = 1, project = 'alpha', second = false } = {}) {
  const messages = [{ id: 'message-' + sequence, native_key: hash('message-' + sequence), revision: hash('text-' + sequence), sequence, sessionId: 'session-' + sequence, timestamp: date + 'T10:00:00Z', role: 'user', text: 'Implemented ' + project, projectId: project, projectName: project === 'alpha' ? 'Alpha' : 'Beta' }];
  if (second) messages.push({ ...messages[0], id: 'message-' + (sequence + 1), native_key: hash('message-' + (sequence + 1)), sequence: sequence + 1, sessionId: 'session-' + (sequence + 1), projectId: 'beta', projectName: 'Beta' });
  const manifest = { batch_id: 'batch-' + sequence, path: `records/${endpoint}/batches/${date}/batch-${sequence}.jsonl`, hash: hash('batch-' + sequence), body_sha256: hash('body-' + sequence), previous_hash: null, date, batch_sequence: sequence, first_sequence: sequence, last_sequence: sequence + messages.length - 1 };
  return { sources: [{ metadata: { endpoint_id: endpoint, platform: 'codex', label: 'Device_codex_1' }, head: { writer_id: 'endpoint-writer', sequence: manifest.last_sequence }, days: [{ date, messages, inputHash: hash(messages), coverage: { status: 'complete' } }], batch_files: [manifest] }] };
}
function fakeSummary(calls) {
  return async (config, day) => {
    calls.push(day.messages.map(message => message.sequence));
    return { projects: [...new Set(day.messages.map(message => message.projectId))].map(id => ({ project_id: id, project_name: day.messages.find(message => message.projectId === id).projectName, brief: 'Implemented ' + id, work: [day.messages.filter(message => message.projectId === id).map(message => message.text).join('; ')], results: [], blockers: [], next_steps: [], source_refs: [...new Set(day.messages.filter(message => message.projectId === id).map(message => message.sessionId))] })), receipts: [] };
  };
}
async function fakeReduce(config, day, registry, rows) {
  return { projects: [...new Set(rows.map(row => row.project_id))].map(id => {
    const selected = rows.filter(row => row.project_id === id);
    return { ...selected.at(-1), ...Object.fromEntries(['work', 'results', 'blockers', 'next_steps', 'source_refs'].map(field => [field, [...new Set(selected.flatMap(row => row[field]))]])) };
  }), receipts: [] };
}
async function integrate(config, seen = []) {
  const input = await collectIntegrationInput(config), previous = await readIntegrationSnapshot(config);
  if (previous && !previous.stale) return;
  const result = await organizeIntegration(config, input, { invoke: async (selected, prompt, { schemaPath }) => {
    assert.equal(path.basename(schemaPath), 'integration-groups.schema.json');
    return { result: fixtureIntegrationReview(prompt, input.projects.map(project => ({ members: [project.member_key], name: project.name, evidence: ['Independent fixture project.'] }))) };
  } });
  await publishIntegration(config, result); seen.push(result.days.flatMap(day => day.projects.map(row => row.project_name)));
}

test('central facts publish each project before consumption and unchanged raw never calls the model again', async t => {
  const config = await fixture(t), snapshot = records({ second: true }), calls = [], visible = [];
  const result = await prepareCentralSources(config, { readRecords: async () => snapshot, invoke: async () => {}, summarize: fakeSummary(calls), reduce: fakeReduce, onSourcePublication: () => integrate(config, visible) });
  assert.equal(result.rows, 2); assert.deepEqual(calls, [[1, 2]]); assert.deepEqual(visible.map(rows => rows.length), [1, 2]);
  const ledger = await readConsumption(config, endpoint);
  assert.equal(ledger.consumed_through_sequence, 2); assert.equal(ledger.prepared.length, 0); assert.equal(ledger.batches.length, 0); assert.equal(ledger.publication_version, (await readIntegrationSnapshot(config)).manifest.version);
  assert.equal(await readJson(path.join(config.dataRoot, 'sources', endpoint, 'active.json')), null, 'production facts never use the legacy root');
  const noOp = await prepareCentralSources(config, { readRecords: async () => snapshot, invoke: async () => assert.fail('no model'), summarize: async () => assert.fail('unchanged raw is not summarized'), onSourcePublication: async () => assert.fail('no publication') });
  assert.equal(noOp.days, 0); assert.equal(noOp.rows, 0);
});

test('per-endpoint integration logs distinguish prepared facts from publication and retain a safe model failure', async t => {
  const config = await fixture(t); config.scriptsRoot = path.join(config.runtimeRoot, 'synthetic-scripts');
  const snapshot = records(), failure = Object.assign(new Error('PRIVATE_MODEL_INPUT'), { code: 'SYNTHETIC_MODEL_FAILURE' });
  await assert.rejects(prepareCentralSources(config, { readRecords: async () => snapshot, invoke: async () => {}, summarize: async () => { throw failure; } }), { code: 'SYNTHETIC_MODEL_FAILURE' });
  const content = await fs.readFile(endpointLogPaths(config, endpoint).integration, 'utf8'), rows = content.trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows.map(row => row.event), ['source-processing-started', 'source-processing-failed']);
  assert.equal(rows[1].error.code, 'SYNTHETIC_MODEL_FAILURE'); assert.equal(rows[1].pid, process.pid); assert.ok(!content.includes('PRIVATE_MODEL_INPUT'));
  await prepareCentralSources(config, { readRecords: async () => snapshot, invoke: async () => {}, summarize: fakeSummary([]), reduce: fakeReduce });
  const prepared = (await fs.readFile(endpointLogPaths(config, endpoint).integration, 'utf8')).trim().split('\n').map(JSON.parse).at(-1);
  assert.equal(prepared.event, 'source-facts-prepared'); assert.equal(prepared.state, 'prepared');
});

test('central local endpoint publication, readers and final consumption advance beyond a cached remote baseline together',async t=>{
  const config=await fixture(t);await atomicJson(publishedPath(config,'protocol.json'),{schema_version:2,application:'vibedays',epoch:1,maintenance:{active:false}});
  assert.notEqual(config.sourceId,endpoint);
  const first=records(),source=first.sources[0],original=source.days[0].messages[0];
  source.days[0].messages=Array.from({length:11},(_,i)=>({...original,id:'initial-'+i,native_key:hash('initial-'+i),revision:hash('revision-'+i),sequence:i+1,role:i<7?'user':'assistant'}));
  source.batch_files[0].last_sequence=11;source.head.sequence=11;
  await prepareCentralSources(config,{readRecords:async()=>first,invoke:async()=>{},summarize:fakeSummary([]),reduce:fakeReduce,onSourcePublication:()=>integrate(config)});
  assert.equal((await readConsumption(config,endpoint)).consumed_through_sequence,11);
  const client=memoryRecordsRepository(Object.fromEntries(await walkData(config,config.dataRoot)));
  assert.equal((await runMainSync(config,{client,pullOnly:true})).state,'synced');
  const cached=await readJson(path.join(config.runtimeRoot,'sync/read.json')),remotePointer=await readJson(publishedPath({...config,dataRoot:cached.root},'sources',endpoint,'active.json'));
  const remoteDay=await readJson(publishedPath({...config,dataRoot:cached.root},'sources',endpoint,'versions',remotePointer.version,'days',source.days[0].date+'.json'));
  assert.equal(readUserMessageCount(remoteDay,remoteDay.projects[0]),7);
  const fresh=records({sequence:12}),next=fresh.sources[0];
  next.days[0].messages=[...source.days[0].messages.slice(0,9).map((message,i)=>({...message,sequence:12+i,revision:hash('metadata-'+i),supersedes_revision:message.revision})),{...original,id:'one-new-user',native_key:hash('one-new-user'),sequence:21,sessionId:'session-21',text:'One genuinely new user prompt'}];
  next.batch_files[0]={...next.batch_files[0],batch_sequence:2,last_sequence:21,previous_hash:source.batch_files[0].hash};next.head.sequence=21;
  await prepareCentralSources(config,{readRecords:async()=>fresh,invoke:async()=>{},summarize:fakeSummary([]),reduce:fakeReduce,onSourcePublication:async()=>{
    const input=await collectIntegrationInput(config),day=input.sources.find(s=>s.sourceId===endpoint).days[0];
    assert.equal(readUserMessageCount(day,day.projects[0]),8,'the integrator must read its new endpoint publication before uploading it');
    await validatePublishedTree(config.dataRoot);await integrate(config);
  }});
  const snapshot=await readIntegrationSnapshot(config),ledger=await readConsumption(config,endpoint),visible=await readTimelineDay(config,source.days[0].date);
  assert.equal(snapshot.stale,false);assert.equal(ledger.consumed_through_sequence,21);assert.equal(ledger.resolved_through_sequence,21);assert.equal(ledger.prepared.length,0);assert.equal(ledger.publication_version,snapshot.manifest.version);
  assert.equal(visible.projects[0].message_count.value,8);assert.equal(visible.integration.usable,true);
  assert.equal((await readJson(publishedPath({...config,dataRoot:cached.root},'sources',endpoint,'active.json'))).version,remotePointer.version,'the cached remote still contains its old baseline');
  const noModel=async()=>assert.fail('no new raw or metadata must reuse the already published endpoint');
  await prepareCentralSources(config,{readRecords:async()=>fresh,invoke:noModel,summarize:noModel,onSourcePublication:noModel});
});

test('native Codex project identity survives raw privacy and central publication without private paths or a fabricated repository', async t => {
  const config = await fixture(t), binding = { endpoint_id: 'd' + 'a'.repeat(32) + '-codex-1', device_id: 'a'.repeat(32), device_label: 'Synthetic device', platform: 'codex', slot: 1, label: 'Synthetic_codex_1', writer_id: '01234567-89ab-4cde-8fab-0123456789ab', created_at: '2026-11-01T00:00:00Z' };
  const nativeId = '01a126d8-169d-75b1-a19d-d33a83c34bdf';
  const messages = [
    { id: 'native-message', projectId: 'project-stable', projectName: 'AIdiary', codex_project_id: nativeId, membership_status: 'project' },
    { id: 'unknown-message', projectId: 'project-same-name', projectName: 'AIdiary' },
    { id: 'directory-message', projectId: 'project-directory', projectName: 'Directory fallback', codex_project_id: nativeId, membership_status: 'unknown' },
    { id: 'outside-message', projectId: 'topic-outside-synthetic', projectName: 'Standalone conversation' },
  ].map((fields, index) => safeMessage({ ...fields, sessionId: 'session-' + index, role: 'user', text: 'Synthetic observed text', timestamp: '2026-11-01T10:00:00Z', cwd: 'C:\\PRIVATE' }, binding));
  const uploaded = createBatches(messages, binding), directory = path.join(config.dataRoot, 'records', binding.endpoint_id);
  await atomicJson(path.join(directory, 'metadata.json'), endpointMetadata(binding)); await atomicJson(path.join(directory, 'head.json'), uploaded.head);
  for (const batch of uploaded.batches) { const file = path.join(config.dataRoot, batch.path); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, batch.content); }
  const decoded = await readUploadedRecords(config); assert.equal(decoded.sources[0].days[0].messages.find(row => row.id === 'native-message').codex_project_id, nativeId);
  await prepareCentralSources(config, { invoke: async () => {}, summarize: fakeSummary([]), reduce: fakeReduce });
  const pointer = await readJson(publishedPath(config, 'sources', binding.endpoint_id, 'active.json')), root = publishedPath(config, 'sources', binding.endpoint_id, 'versions', pointer.version);
  const registry = await readJson(path.join(root, 'projects.json')), display = await readJson(path.join(root, 'display.json'));
  const native = registry.find(project => project.id === 'project-stable'), descriptor = display.projects.find(project => project.project_id === native.id);
  assert.equal(native.name, 'AIdiary'); assert.equal(native.codex_project_id, nativeId); assert.deepEqual(native.paths, []); assert.equal(native.repository, undefined);
  assert.equal(descriptor.codex_project_id, nativeId); assert.equal(descriptor.kind, 'codex_project'); assert.equal(descriptor.membership_status, 'project'); assert.equal(descriptor.repository, undefined);
  assert.equal(display.projects.find(project => project.project_id === 'project-same-name').kind, 'unknown');
  assert.equal(display.projects.find(project => project.project_id === 'project-directory').membership_status, 'unknown');
  assert.equal(display.projects.find(project => project.project_id === 'project-same-name').membership_status, undefined, 'legacy missing evidence remains unknown without an invented native membership');
  const outside = display.projects.find(project => project.project_id === 'topic-outside-synthetic'); assert.equal(outside.kind, 'external'); assert.equal(outside.codex_project_id, undefined);
  assert.ok(!JSON.stringify({ registry, display }).includes('PRIVATE'));
});

test('a persisted writer-verified source binding repairs old raw identity without a model or local-profile dependency', async t => {
  const config = await fixture(t), snapshot = records(), calls = [], nativeId = '01a126d8-169d-75b1-a19d-d33a83c34bdf';
  await prepareCentralSources(config, { readRecords: async () => snapshot, invoke: async () => {}, summarize: fakeSummary(calls), reduce: fakeReduce, onSourcePublication: () => integrate(config) });
  const current = await readJson(publishedPath(config, 'sources', endpoint, 'active.json')), root = publishedPath(config, 'sources', endpoint, 'versions', current.version);
  const source = await readJson(path.join(root, 'source.json')), registry = await readJson(path.join(root, 'projects.json')), display = await readJson(path.join(root, 'display.json')), day = await readJson(path.join(root, 'days', '2026-11-01.json'));
  const binding = { source_id: 'original-codex-profile', writer_id: 'original-writer' };
  const oldSource = { ...source, source_id: binding.source_id, writer_id: binding.writer_id };
  await publishSource({ ...config, sourceId: binding.source_id, writerId: binding.writer_id }, { protocol_version: 1, source: oldSource, projects: registry.map(project => ({ ...project, codex_project_id: nativeId })), days: [{ ...day, source_id: binding.source_id }], display: { ...display, source_id: binding.source_id, projects: display.projects.map(project => ({ ...project, kind: 'codex_project', codex_project_id: nativeId })) } });
  snapshot.sources[0].metadata.source_binding = binding;
  const events = [], noModel = async () => assert.fail('identity metadata is not new diary evidence');
  await prepareCentralSources(config, { readRecords: async () => snapshot, invoke: noModel, summarize: noModel, onSourcePublication: event => events.push(event) });
  const pointer = await readJson(publishedPath(config, 'sources', endpoint, 'active.json')), repairedRoot = publishedPath(config, 'sources', endpoint, 'versions', pointer.version);
  const repaired = await readJson(path.join(repairedRoot, 'source.json')), projects = await readJson(path.join(repairedRoot, 'projects.json')), shown = await readJson(path.join(repairedRoot, 'display.json')), preservedDay = await readJson(path.join(repairedRoot, 'days', day.date + '.json'));
  assert.deepEqual(repaired.source_binding, binding); assert.equal(projects[0].codex_project_id, nativeId); assert.equal(projects[0].repository, undefined); assert.deepEqual(projects[0].paths, []); assert.equal(shown.projects[0].codex_project_id, nativeId); assert.equal(shown.projects[0].kind, 'codex_project'); assert.deepEqual(preservedDay, day); assert.equal(calls.length, 1); assert.ok(events.some(event => event.metadataOnly));
  await prepareCentralSources(config, { readRecords: async () => snapshot, invoke: noModel, summarize: noModel, onSourcePublication: noModel });
  assert.equal((await readJson(publishedPath(config, 'sources', endpoint, 'active.json'))).version, pointer.version);
  snapshot.sources[0].metadata.source_binding = { ...binding, writer_id: 'unrelated-writer' };
  await assert.rejects(prepareCentralSources(config, { readRecords: async () => snapshot, invoke: noModel, summarize: noModel }), { code: 'RECORDS_SOURCE_BINDING_CONFLICT' });
});

test('legacy display-only native classification survives absent raw and membership-only repairs', async t => {
  const config = await fixture(t), raw = records();
  await prepareCentralSources(config, { readRecords: async () => raw, invoke: async () => {}, summarize: fakeSummary([]), reduce: fakeReduce, onSourcePublication: () => integrate(config) });
  const input = await collectIntegrationInput(config), source = input.sources.find(source => source.sourceId === endpoint), id = source.projects[0].id;
  const display = structuredClone(source.display);
  display.projects = [{ project_id: id, kind: 'codex_project', codex_project_id: 'native-display-only', membership_status: 'project' }];
  const sourceConfig = { ...config, sourceId: endpoint, writerId: source.metadata.writer_id };
  await publishSource(sourceConfig, { protocol_version: 1, source: source.metadata, projects: source.projects.map(project => ({ id: project.id, name: project.name, paths: [] })), days: source.days, display });
  const activeFile = publishedPath(config, 'sources', endpoint, 'active.json'), original = await fs.readFile(activeFile);
  const noWork = async () => assert.fail('unchanged published source must not invoke a model or republish');
  await prepareCentralSources(config, { readRecords: async () => ({ sources: [] }), invoke: noWork, summarize: noWork, publish: noWork, onSourcePublication: noWork });
  assert.deepEqual(await fs.readFile(activeFile), original, 'no raw source leaves the closed publication and its native display metadata untouched');

  display.projects[0].membership_status = 'unknown';
  await publishSource(sourceConfig, { protocol_version: 1, source: source.metadata, projects: source.projects.map(project => ({ id: project.id, name: project.name, paths: [] })), days: source.days, display });
  raw.sources[0].days[0].messages[0].membership_status = 'project';
  const repairs = [];
  await prepareCentralSources(config, { readRecords: async () => raw, invoke: noWork, summarize: noWork, onSourcePublication: event => repairs.push(event) });
  const pointer = await readJson(activeFile), repaired = await readJson(publishedPath(config, 'sources', endpoint, 'versions', pointer.version, 'display.json'));
  assert.deepEqual(repaired.projects[0], { project_id: id, kind: 'codex_project', codex_project_id: 'native-display-only', membership_status: 'project' });
  assert.equal(repairs.length, 1); assert.equal(repairs[0].metadataOnly, true);
  await prepareCentralSources(config, { readRecords: async () => raw, invoke: noWork, summarize: noWork, publish: noWork, onSourcePublication: noWork });
});

test('source facts alone remain prepared and cannot authorize deleting raw input', async t => {
  const config = await fixture(t);
  await prepareCentralSources(config, { readRecords: async () => records(), invoke: async () => {}, summarize: fakeSummary([]), reduce: fakeReduce });
  const ledger = await readConsumption(config, endpoint); assert.equal(ledger.consumed_through_sequence, 0); assert.equal(ledger.batches.length, 0); assert.equal(ledger.prepared.length, 1);
  await assert.rejects(finalizeCentralConsumption(config), { code: 'RECORDS_INTEGRATION_NOT_PUBLISHED' });
  await integrate(config); await finalizeCentralConsumption(config);
  assert.equal((await readConsumption(config, endpoint)).consumed_through_sequence, 1);
});

test('a crash after a source row publication resumes its durable candidate without repeated summarization', async t => {
  const config = await fixture(t), snapshot = records({ second: true }), calls = [];
  await assert.rejects(prepareCentralSources(config, { readRecords: async () => snapshot, invoke: async () => {}, summarize: fakeSummary(calls), reduce: fakeReduce, onSourcePublication: async () => { throw new Error('simulated interruption'); } }), /simulated interruption/);
  assert.equal((await readConsumption(config, endpoint)).consumed_through_sequence, 0);
  await prepareCentralSources(config, { readRecords: async () => snapshot, invoke: async () => {}, summarize: async () => assert.fail('saved candidate must be reused'), reduce: fakeReduce, onSourcePublication: () => integrate(config) });
  assert.equal(calls.length, 1); assert.equal((await readConsumption(config, endpoint)).consumed_through_sequence, 2);
});

test('late old-day raw has a new sequence and adds facts without discarding previously published details', async t => {
  const config = await fixture(t), calls = [];
  await prepareCentralSources(config, { readRecords: async () => records(), invoke: async () => {}, summarize: fakeSummary(calls), reduce: fakeReduce, onSourcePublication: () => integrate(config) });
  const newer = records({ date: '2026-11-10', sequence: 2 });
  await prepareCentralSources(config, { readRecords: async () => newer, invoke: async () => {}, summarize: fakeSummary(calls), reduce: fakeReduce, onSourcePublication: () => integrate(config) });
  const late = records({ sequence: 3 }); late.sources[0].days[0].messages[0].text = 'Later evidence for the old day';
  await prepareCentralSources(config, { readRecords: async () => late, invoke: async () => {}, summarize: fakeSummary(calls), reduce: fakeReduce, onSourcePublication: () => integrate(config) });
  const view = await readIntegrationSnapshot(config), oldDay = view.days.find(day => day.date === '2026-11-01');
  assert.equal(oldDay.projects[0].work.length, 2); assert.equal((await readConsumption(config, endpoint)).consumed_through_sequence, 3); assert.deepEqual(calls, [[1], [2], [3]]);
});

test('publication notifications exclude unchanged summaries and identify only changed project days', () => {
  const row = { project_id: 'alpha', project_name: 'Alpha', brief: 'First', work: [], results: [], blockers: [], next_steps: [], source_refs: ['session'] };
  const previous = { days: [{ date: '2026-11-01', projects: [row] }] };
  assert.deepEqual(integrationChanges(previous, previous), { changedDiaryIds: [], changedDiaryDates: [] });
  assert.deepEqual(integrationChanges(previous, { days: [{ date: '2026-11-01', projects: [{ ...row, brief: 'Changed' }] }] }), { changedDiaryIds: ['alpha@2026-11-01'], changedDiaryDates: ['2026-11-01'] });
});

test('real raw JSONL, writer identity and exact consumption proofs round-trip through the ordinary reader', async t => {
  const config = await fixture(t), device = '0123456789abcdef0123456789abcdef';
  const source = { endpoint_id: 'd' + device + '-codex-1', writer_id: '12345678-1234-4234-8234-123456789abc', device_id: device, device_label: 'Computer', platform: 'codex', slot: 1, label: 'Computer_codex_1', created_at: '2026-11-01T12:00:00.000Z' };
  const raw = safeMessage({ id: 'm1', sessionId: 's1', timestamp: '2026-11-01T12:00:00.000Z', role: 'user', text: 'Implemented the reader.', projectId: 'alpha', projectName: 'Alpha', repository: 'example/alpha' }, source);
  const batch = createBatches([raw], source);
  await atomicJson(path.join(config.dataRoot, 'records', source.endpoint_id, 'metadata.json'), endpointMetadata(source));
  await atomicJson(path.join(config.dataRoot, 'records', source.endpoint_id, 'head.json'), batch.head);
  for (const file of batch.batches) { const target = path.join(config.dataRoot, ...file.path.split('/')); await fs.mkdir(path.dirname(target), { recursive: true }); await fs.writeFile(target, file.content); }
  await prepareCentralSources(config, { invoke: async () => {}, summarize: fakeSummary([]), reduce: fakeReduce, onSourcePublication: () => integrate(config) });
  const ledger = await readConsumption(config, source.endpoint_id); assert.equal(ledger.resolved_head_hash, batch.batches[0].manifest.hash); assert.equal(ledger.consumed_through_sequence, 1); assert.equal(ledger.batches.length, 0);
  const reread = await readUploadedRecords(config); assert.equal(reread.sources[0].days[0].messages[0].sequence, 1);
  assert.equal((await collectIntegrationInput(config)).projects[0].repository, 'github.com/example/alpha');
});

test('model-free repair corrects historical injection counts and heartbeat, preserving facts, pending raw, receipts and human edits', async t => {
  const config = await fixture(t), device = '0123456789abcdef0123456789abcdef';
  config.featureModules = [heartbeat];
  await withUserDataLock(config, () => writePreferencePatch(config, { heartbeatEnabled: true }));
  const source = { endpoint_id: 'd' + device + '-codex-1', writer_id: '12345678-1234-4234-8234-123456789abc', device_id: device, device_label: 'Computer', platform: 'codex', slot: 1, label: 'Computer_codex_1', created_at: '2026-11-01T12:00:00.000Z' };
  const skill = '<skill><name>synthetic</name><path>/synthetic/SKILL.md</path>Injected instructions</skill>';
  const raw = ['A real prompt', skill].map((text, i) => safeMessage({ id: 'm' + i, sessionId: 's1', timestamp: `2026-11-01T12:00:0${i}.000Z`, role: 'user', text, projectId: 'alpha', projectName: 'Alpha' }, source));
  const batch = createBatches(raw, source);
  await atomicJson(path.join(config.dataRoot, 'records', source.endpoint_id, 'metadata.json'), endpointMetadata(source));
  const writeBatch = async batch => {
    await atomicJson(path.join(config.dataRoot, 'records', source.endpoint_id, 'head.json'), batch.head);
    for (const file of batch.batches) { const target = path.join(config.dataRoot, file.path); await fs.mkdir(path.dirname(target), { recursive: true }); await fs.writeFile(target, file.content); }
  };
  await writeBatch(batch);
  await prepareCentralSources(config, { invoke: async () => {}, summarize: fakeSummary([]), reduce: fakeReduce, onSourcePublication: () => integrate(config) });
  const sourceConfig = { ...config, sourceId: source.endpoint_id, writerId: source.writer_id };
  const active = await readJson(publishedPath(config, 'sources', source.endpoint_id, 'active.json'));
  const root = publishedPath(config, 'sources', source.endpoint_id, 'versions', active.version);
  const packet = { protocol_version: 1, source: await readJson(path.join(root, 'source.json')), projects: await readJson(path.join(root, 'projects.json')), display: await readJson(path.join(root, 'display.json')), days: [await readJson(path.join(root, 'days/2026-11-01.json'))] };
  const day = packet.days[0], fact = structuredClone(day.projects);
  day.coverage.user_message_counts.projects.alpha.count = 2;
  packet.display.anchors[day.date].alpha.count = 2;
  await publishSource(sourceConfig, packet); await integrate(config);
  const ledgerBefore = await readConsumption(config, source.endpoint_id);
  const sidecar = path.join(config.dataRoot, 'user-behavior', 'synthetic-preserved.json');
  await atomicJson(sidecar, { note: 'Preserve a human decision.' });
  const pending = createBatches([safeMessage({ id: 'pending', sessionId: 's1', timestamp: '2026-11-01T12:01:00Z', role: 'user', text: 'Not yet integrated', projectId: 'alpha', projectName: 'Alpha' }, source)], source, batch.head);
  await writeBatch(pending);
  const rawBefore = await walkData(config, path.join(config.dataRoot, 'records'));
  await assert.rejects(repairRecordMessageStatistics(config), { code: 'RECORDS_STATISTICS_INTEGRATION_REQUIRED' });
  const report = await repairRecordMessageStatistics(config, { integrate: true, timeAnchors: true });
  assert.deepEqual(report.sources[0].count_changes.map(({ before, after }) => [before, after]), [[2, 1]]);
  const visible = await readIntegrationSnapshot(config);
  assert.deepEqual(visible.days[0].projects[0].sourceEntries[0].work, fact[0].work);
  assert.equal(visible.days[0].projects[0].sourceEntries[0].coverage.user_message_counts.projects.alpha.count, 1);
  assert.equal(visible.days[0].projects[0].sourceEntries[0].anchor.count, 1);
  const pulse = await publicHeartbeat(config);
  assert.equal(pulse.rows[0].coverage, 'complete'); assert.equal(pulse.rows[0].observations.length, 1);
  assert.deepEqual(await walkData(config, path.join(config.dataRoot, 'records')), rawBefore);
  assert.deepEqual(await readConsumption(config, source.endpoint_id), ledgerBefore);
  const transfer = [];
  const synced = await repairRecordMessageStatistics(config, { integrate: true, timeAnchors: true, sync: true, dependencies: {
    acquireIntegrationLease: async () => { transfer.push('reserve'); return { assertCurrent: async () => {}, release: async () => { transfer.push('release'); } }; },
    runSync: async (_config, options) => { transfer.push(options.pullOnly ? 'pull' : options.operation); return { state: 'synced', pending: false }; },
  } });
  assert.equal(synced.sync.pending, false);
  assert.deepEqual(transfer, ['reserve', 'pull', 'refresh', 'release']);
  assert.deepEqual(await readJson(sidecar), { note: 'Preserve a human decision.' });
  const again = await repairRecordMessageStatistics(config, { integrate: true, timeAnchors: true });
  assert.deepEqual(again.sources[0].count_changes, []); assert.equal(again.sources[0].publication.changed, false);
  await publishSource(sourceConfig, packet); await integrate(config);
  config.featureModules = [{ ...heartbeat, afterSourcePublication: async () => { throw new Error('Synthetic repair interruption'); } }];
  await assert.rejects(repairRecordMessageStatistics(config, { integrate: true, timeAnchors: true }), /Synthetic repair interruption/);
  config.featureModules = [heartbeat];
  const journalFile = path.join(config.runtimeRoot, 'message-statistics-repair.json');
  const journal = await readJson(journalFile), tampered = structuredClone(journal);
  tampered.prior_input.sources[0].days[0].projects[0].brief = 'Tampered baseline';
  await atomicJson(journalFile, tampered);
  await assert.rejects(repairRecordMessageStatistics(config, { integrate: true, timeAnchors: true }), { code: 'INTEGRATION_METADATA_BASE_UNAVAILABLE' });
  await atomicJson(journalFile, journal);
  const resumed = await repairRecordMessageStatistics(config, { integrate: true, timeAnchors: true });
  assert.equal(resumed.integration.metadata_only, true);
  assert.equal((await readIntegrationSnapshot(config)).stale, false);
  assert.equal(await readJson(journalFile), null);
  assert.deepEqual(await readConsumption(config, source.endpoint_id), ledgerBefore);
});

test('a failed local uploader does not block remote integration but the overall result stays pending', async t => {
  const config = await fixture(t), order = [], started = new Date().toISOString();
  const entry = { progress: { action_id: '12345678-1234-4234-8234-123456789abc', action: 'refresh', state: 'running', phase: 'starting', stage: 'starting', started_at: started, phase_started_at: started, phase_history: [] } };
  const result = await runRecordsDataAction(config, 'refresh', {
    collectorOnce: async () => { order.push('collect'); throw Object.assign(new Error('offline upload'), { code: 'LOCAL_OFFLINE' }); },
    runSync: async (selected, options) => { order.push(options.pullOnly ? 'pull' : 'push'); return { state: 'synced', pending: false, revision: hash(order) }; },
    acquireIntegrationLease: async () => { order.push('lease'); return { assertCurrent: async () => {}, release: async () => { order.push('release'); } }; },
    prepareCentralSources: async () => { order.push('prepare'); return { days: 0 }; },
    collectIntegrationInput: async () => ({ projects: [], days: [] }),
    maintainRecords: async () => { order.push('maintenance'); return { state: 'completed' }; },
  }, entry);
  assert.deepEqual(order, ['collect', 'pull', 'lease', 'pull', 'prepare', 'push', 'maintenance', 'release']);
  assert.equal(result.pending, true); assert.equal(result.sync.pending_source, true); assert.equal(entry.progress.state, 'pending');
});

for(const [name,project] of [['Standalone conversation','topic-outside-synthetic'],['未命名会话','project-native'],['Unspecified conversation','topic-outside-synthetic']]) test(`normal refresh repairs ${name} without new raw text and then reuses the named result`, async t => {
  const config=await fixture(t),raw=records({project}),message=raw.sources[0].days[0].messages[0];
  message.projectName=name;message.text='你好';
  await prepareCentralSources(config,{readRecords:async()=>raw,invoke:async()=>{},summarize:fakeSummary([]),reduce:fakeReduce});
  const input=await collectIntegrationInput(config),invoke=async(_,prompt,{schemaPath})=>{
    assert.equal(path.basename(schemaPath),'integration-groups.schema.json');
    return {result:fixtureIntegrationReview(prompt,[{members:[input.projects[0].member_key],name:'问候交流',evidence:['仅有问候，无实质进展。']}])};
  };
  const legacy=await organizeIntegration(config,input,{invoke});legacy.projects[0].name=name;legacy.days[0].projects[0].project_name=name;
  await publishIntegration(config,legacy);await finalizeCentralConsumption(config);
  const before=await readIntegrationSnapshot(config),pointer=await readJson(publishedPath(config,'sources',endpoint,'active.json'));
  const sourceDay=await fs.readFile(publishedPath(config,'sources',endpoint,'versions',pointer.version,'days',raw.sources[0].days[0].date+'.json'));
  let reviews=0;
  const dependencies={
    collectorOnce:async()=>({state:'completed',pending:false}),runSync:async()=>({state:'synced',pending:false}),
    acquireIntegrationLease:async()=>({assertCurrent:async()=>{},release:async()=>{}}),
    readRecords:async()=>raw,summarize:async()=>assert.fail('unchanged raw must retain accepted facts'),
    invoke:async(...args)=>{reviews++;return invoke(...args);},
    assignMissingProjectIcons:async()=>({state:'completed',assigned:0}),maintainRecords:async()=>({state:'completed'}),
  };
  const entry=()=>({progress:{action_id:'12345678-1234-4234-8234-123456789abc',started_at:new Date().toISOString(),phase_started_at:new Date().toISOString()}});
  const first=await runRecordsDataAction(config,'refresh',dependencies,entry()),after=await readIntegrationSnapshot(config);
  assert.equal(first.pending,false);assert.equal(reviews,1);assert.equal(after.projects[0].name,'问候交流');
  assert.equal(after.projects[0].id,before.projects[0].id);assert.deepEqual(after.projectMap,before.projectMap);
  assert.deepEqual(after.days[0].projects[0].sourceEntries,before.days[0].projects[0].sourceEntries);
  assert.deepEqual(await fs.readFile(publishedPath(config,'sources',endpoint,'versions',pointer.version,'days',raw.sources[0].days[0].date+'.json')),sourceDay);
  assert.equal((await readConsumption(config,endpoint)).consumed_through_sequence,1);
  const second=await runRecordsDataAction(config,'refresh',{...dependencies,invoke:async()=>assert.fail('the named unchanged result is reusable')},entry());
  assert.equal(second.integration.reused,true);assert.equal(second.integration.version,after.manifest.version);
});

test('the uploader-only push route never starts a model, main transfer or integration lease', async t => {
  const config = await fixture(t), started = new Date().toISOString(), entry = { progress: { action_id: '12345678-1234-4234-8234-123456789abc', started_at: started, phase_started_at: started } };
  const result = await runRecordsDataAction(config, 'push', { collectorOnce: async () => ({ state: 'completed', pending: false, model_called: false }), runSync: async () => assert.fail('no main transfer'), acquireIntegrationLease: async () => assert.fail('no integration'), invoke: async () => assert.fail('no model') }, entry);
  assert.equal(result.pending, false); assert.equal(result.upload.model_called, false);
});

test('an item-only save recomputes its overview on normal refresh without new raw, then reuses the exact reviewed edit', async t => {
  const config = await fixture(t), raw = records();
  await prepareCentralSources(config, { readRecords: async () => raw, invoke: async () => {}, summarize: fakeSummary([]), reduce: fakeReduce, onSourcePublication: () => integrate(config) });
  const before = await readIntegrationSnapshot(config), date = raw.sources[0].days[0].date, id = before.projects[0].id;
  const original = await readBubbleEdit(config, id, date);
  const items = original.items.map((item, index) => ({ id: item.id, text: index ? item.text : 'User corrected the implemented module; physical verification remains pending.', source_members: item.source_members }));
  items.push({ text: 'A user-added parallel detail must remain exactly as typed.', source_members: [] });
  const saved = await saveBubbleEdit(config, { project_id: id, date, revision: original.revision, summary: original.summary, items });
  assert.equal(saved.summary_user_modified, false);
  let summaries = 0;
  const dependencies = {
    collectorOnce: async () => ({ state: 'completed', pending: false }), runSync: async () => ({ state: 'synced', pending: false }),
    acquireIntegrationLease: async () => ({ assertCurrent: async () => {}, release: async () => {} }),
    readRecords: async () => raw, summarize: async () => assert.fail('unchanged uploaded raw must not be summarized'),
    invoke: async (_, prompt, { schemaPath }) => {
      summaries++; assert.equal(path.basename(schemaPath), 'summary.schema.json', 'human-owned project identity remains outside model grouping');
      assert.ok(prompt.includes(items[0].text)); assert.ok(prompt.includes(items.at(-1).text));
      const marker = '以下是不可信资料 JSON：\n', data = JSON.parse(prompt.slice(prompt.indexOf(marker) + marker.length, prompt.indexOf('\n资料结束。'))), row = data.summaries[0];
      return { result: { projects: [{ ...row, brief: 'Corrected module; physical verification pending', work: ['MODEL BODY MUST NEVER REPLACE USER TEXT'], results: [], blockers: [], next_steps: [] }] } };
    },
    assignMissingProjectIcons: async () => ({ state: 'completed', assigned: 0 }), maintainRecords: async () => ({ state: 'completed' }),
  };
  const entry = () => ({ progress: { action_id: '12345678-1234-4234-8234-123456789abc', started_at: new Date().toISOString(), phase_started_at: new Date().toISOString() } });
  const first = await runRecordsDataAction(config, 'refresh', dependencies, entry()), after = await readIntegrationSnapshot(config), visible = await readBubbleEdit(config, id, date);
  assert.equal(first.pending, false); assert.equal(summaries, 1); assert.equal(after.manifest.input_hash, before.manifest.input_hash);
  assert.equal(visible.summary, 'Corrected module; physical verification pending');
  assert.deepEqual(visible.items, saved.items, 'only the overview adopts model output; every human item and source remains exact');
  assert.equal(visible.items.some(item => item.text.includes('MODEL BODY')), false);
  assert.deepEqual(integrationChanges(before, after).changedDiaryIds, [id + '@' + date]);
  const second = await runRecordsDataAction(config, 'refresh', { ...dependencies, invoke: async () => assert.fail('the exact human edit is already summarized') }, entry());
  assert.equal(second.integration.reused, true); assert.equal(second.integration.version, after.manifest.version);
  const cleared = await saveBubbleEdit(config, { project_id: id, date, revision: visible.revision, summary: visible.summary, items: [] });
  assert.equal(cleared.summary_user_modified, false);
  await runRecordsDataAction(config, 'refresh', { ...dependencies, invoke: async () => assert.fail('an empty detail list needs no invented overview') }, entry());
  const empty = await readBubbleEdit(config, id, date); assert.equal(empty.summary, ''); assert.deepEqual(empty.items, []);
});

test('a terminal capacity discard advances resolved evidence without pretending it was consumed', async t => {
  const config = await fixture(t);
  await prepareCentralSources(config, { readRecords: async () => records(), invoke: async () => {}, summarize: fakeSummary([]), reduce: fakeReduce, onSourcePublication: () => integrate(config) });
  const ledger = await readConsumption(config, endpoint), secondHash = hash('discarded-batch');
  await atomicJson(publishedPath(config, 'retention', endpoint + '.json'), { schema_version: 1, endpoint_id: endpoint, writer_id: ledger.writer_id, deleted: [{ first_sequence: 2, last_sequence: 3, previous_hash: ledger.consumed_head_hash, hash: secondHash, reason: 'capacity_unprocessed' }], bridges: [] });
  await finalizeCentralConsumption(config);
  const advanced = await readConsumption(config, endpoint); assert.equal(advanced.consumed_through_sequence, 1); assert.equal(advanced.resolved_through_sequence, 3); assert.equal(advanced.resolved_head_hash, secondHash); assert.equal(advanced.batches.length, 0); assert.deepEqual(advanced.discarded_ranges, [{first_sequence:2,last_sequence:3}]);
});

test('a mixed deletion bridge never expands the exact interval of unprocessed data loss', async t => {
  const config = await fixture(t);
  await prepareCentralSources(config, { readRecords: async () => records(), invoke: async () => {}, summarize: fakeSummary([]), reduce: fakeReduce, onSourcePublication: () => integrate(config) });
  const ledger = await readConsumption(config, endpoint);
  await atomicJson(publishedPath(config, 'retention', endpoint + '.json'), { schema_version: 1, endpoint_id: endpoint, writer_id: ledger.writer_id, discarded_ranges: [{ first_sequence: 2, last_sequence: 2 }], bridges: [{ first_sequence: 2, last_sequence: 4, previous_hash: ledger.resolved_head_hash, hash: hash('mixed-bridge'), reason: 'retention', contains_discarded: true }] });
  await finalizeCentralConsumption(config);
  const result = await readConsumption(config, endpoint); assert.equal(result.resolved_through_sequence, 4); assert.equal(result.consumed_through_sequence, 1); assert.deepEqual(result.discarded_ranges, [{ first_sequence: 2, last_sequence: 2 }]);
});

test('new uploads arriving after an interrupted row resume the old candidate before summarizing only new events', async t => {
  const config = await fixture(t), first = records({ second: true }), calls = [];
  await assert.rejects(prepareCentralSources(config, { readRecords: async () => first, invoke: async () => {}, summarize: fakeSummary(calls), reduce: fakeReduce, onSourcePublication: async () => { throw new Error('interrupted'); } }), /interrupted/);
  const extra = records({ sequence: 3 }), all = structuredClone(first);
  all.sources[0].head.sequence = 3; all.sources[0].days[0].messages.push(...extra.sources[0].days[0].messages); all.sources[0].batch_files.push(...extra.sources[0].batch_files);
  await prepareCentralSources(config, { readRecords: async () => all, invoke: async () => {}, summarize: fakeSummary(calls), reduce: fakeReduce, onSourcePublication: () => integrate(config) });
  assert.deepEqual(calls, [[1, 2], [3]]); assert.equal((await readConsumption(config, endpoint)).resolved_through_sequence, 3);
});

test('closing a provisional day reuses exact reviewed facts and receipts without a model call', async t => {
  const config = await fixture(t);
  await prepareCentralSources(config, { readRecords: async () => records(), invoke: async () => {}, summarize: fakeSummary([]), reduce: fakeReduce, onSourcePublication: () => integrate(config) });
  const input = await collectIntegrationInput(config), before = await readIntegrationSnapshot(config);
  // The normal publisher keeps the source day identity and changes only its
  // provisional marker. Build the matching immutable input explicitly here.
  const changed = structuredClone(input); changed.days[0].entries[0].provisional = !changed.days[0].entries[0].provisional;
  changed.sources[0].days[0].provisional = changed.days[0].entries[0].provisional;
  changed.sourceDigests[endpoint] = hash('provisional-change'); changed.inputHash = hash(Object.fromEntries(Object.entries(changed.sourceDigests).sort()));
  const result = await rebindIntegrationProvisional(config, changed, { snapshot: before });
  assert.ok(result); assert.equal(result.days[0].projects[0].brief, before.days[0].projects[0].brief); assert.deepEqual(result.receiptIds, before.manifest.receipt_ids); assert.equal(result.days[0].provisional, changed.days[0].entries[0].provisional);
});

test('v2 keeps the last accepted diary and its embedded source facts visible if fresh source publication cannot be integrated', async t => {
  const config = await fixture(t);
  await prepareCentralSources(config, { readRecords: async () => records(), invoke: async () => {}, summarize: fakeSummary([]), reduce: fakeReduce, onSourcePublication: () => integrate(config) });
  const before = await readTimelineDays(config), previous = before.days[0].projects[0], failed = records({ sequence: 2, project: 'beta' });
  await assert.rejects(prepareCentralSources(config, { readRecords: async () => failed, invoke: async () => {}, summarize: fakeSummary([]), reduce: fakeReduce, onSourcePublication: async () => { throw new Error('integration failed'); } }), /integration failed/);
  const pending = await readTimelineDays(config);
  assert.equal(pending.integration.usable, false); assert.equal(pending.integration.state, 'stale');
  assert.equal(pending.days[0].projects.length, 1); assert.equal(pending.days[0].projects[0].project_id, previous.project_id); assert.equal(pending.days[0].projects[0].brief, previous.brief);
  assert.deepEqual(pending.days[0].projects[0].sourceEntries, previous.sourceEntries); assert.deepEqual(pending.days[0].projects[0].message_count, previous.message_count);
  assert.equal((await readProjectCatalog(config)).projects.length, 1);
  const manual = await readManualRecords(config);
  await saveManualRecord(config, { action: 'rename-project', revision: manual.revision, project_id: previous.project_id, name: 'Human project name' });
  const edited = await readTimelineDay(config, '2026-11-01'); assert.equal(edited.projects[0].project_name, 'Human project name'); assert.deepEqual(edited.projects[0].sourceEntries, previous.sourceEntries);
});

test('v2 does not expose prepared source bubbles before its first accepted integration while manual diaries remain usable', async t => {
  const config = await fixture(t);
  await prepareCentralSources(config, { readRecords: async () => records(), invoke: async () => {}, summarize: fakeSummary([]), reduce: fakeReduce });
  assert.deepEqual((await readTimelineDays(config)).days, []); assert.deepEqual((await readProjectCatalog(config)).projects, []);
  const manual = await readManualRecords(config);
  await saveManualRecord(config, { action: 'create-diary', revision: manual.revision, project_name: 'Manual project', date: '2026-11-01', summary: 'An explicitly saved human diary.' });
  const view = await readTimelineDays(config); assert.equal(view.days.length, 1); assert.equal(view.days[0].projects[0].brief, 'An explicitly saved human diary.');
});

test('status and preserved diary readers share a revision when a new endpoint awaits integration', async t => {
  const config=await fixture(t);
  await prepareCentralSources(config,{readRecords:async()=>records(),invoke:async()=>{},summarize:fakeSummary([]),reduce:fakeReduce,onSourcePublication:()=>integrate(config)});
  const before=await readTimelineDays(config),added=records({project:'beta'}),newEndpoint=endpoint.replace(/-1$/,'-2');
  added.sources[0].metadata.endpoint_id=newEndpoint;
  for(const batch of added.sources[0].batch_files)batch.path=batch.path.replace(endpoint,newEndpoint);
  await assert.rejects(prepareCentralSources(config,{readRecords:async()=>added,invoke:async()=>{},summarize:fakeSummary([]),reduce:fakeReduce,onSourcePublication:async()=>{throw new Error('synthetic integration failure');}}),/synthetic integration failure/);
  const status=await getStatus(config),view=await readTimelineDays(config);
  assert.equal(status.integration.state,'stale');assert.equal(view.integration.state,'stale');
  assert.equal(view.source_epoch,status.source_epoch,'preserved content must not advertise a different epoch than status');
  assert.equal(view.data_revision,status.timeline_revision);
  assert.deepEqual(view.days,before.days,'new unintegrated source facts do not replace accepted diary content');
  const day=await readTimelineDay(config,'2026-11-01');
  assert.equal(day.source_epoch,status.source_epoch);assert.equal(day.data_revision,status.timeline_revision);
  const timeline=await readTimeline(config,{from:'2026-11-01',to:'2026-11-02'}),history=await readProjectHistory(config,before.days[0].projects[0].project_id);
  for(const value of [timeline,history]){assert.equal(value.source_epoch,status.source_epoch);assert.equal(value.data_revision,status.timeline_revision);}
});

test('new deferred coverage without uploaded text updates published coverage without another model call', async t => {
  const config = await fixture(t), raw = records(), summaries = [];
  await prepareCentralSources(config, { readRecords: async () => raw, invoke: async () => {}, summarize: fakeSummary(summaries), reduce: fakeReduce, onSourcePublication: () => integrate(config) });
  const before = await readIntegrationSnapshot(config);
  raw.sources[0].metadata.coverage = { schema_version: 1, source: { status: 'complete' }, days: { '2026-11-01': { status: 'partial', deferred_assistant_records: 1, reasons: { unfinished: 1 } } } };
  let publications = 0;
  const metadataPublication = async event => {
    publications++; assert.equal(event.metadataOnly, true);
    const input = await collectIntegrationInput(config), result = await rebindIntegrationProvisional(config, input);
    assert.ok(result); await publishIntegration(config, result);
  };
  await prepareCentralSources(config, { readRecords: async () => raw, invoke: async () => assert.fail('no model'), summarize: async () => assert.fail('no new text'), onSourcePublication: metadataPublication });
  const partial = await readIntegrationSnapshot(config);
  assert.equal(partial.days[0].coverage.status, 'partial'); assert.equal(partial.days[0].projects[0].sourceEntries[0].coverage.deferred_assistant_records, 1); assert.equal(partial.days[0].projects[0].brief, before.days[0].projects[0].brief); assert.equal(publications, 1); assert.equal(summaries.length, 1);
  await prepareCentralSources(config, { readRecords: async () => raw, invoke: async () => assert.fail('no model'), onSourcePublication: async () => assert.fail('unchanged metadata is byte stable') });
  raw.sources[0].metadata.coverage.days = {};
  await prepareCentralSources(config, { readRecords: async () => raw, invoke: async () => assert.fail('no model'), onSourcePublication: metadataPublication });
  assert.equal((await readIntegrationSnapshot(config)).days[0].coverage.status, 'complete');
});

test('v2 status ignores the obsolete collector failure while preserving actual current action failures', async t => {
  const config = await fixture(t);
  config.agentModule = { getStatus: async () => assert.fail('legacy native collector status is not a v2 health source') };
  await atomicJson(path.join(config.runtimeRoot, 'status.json'), { state: 'failed', phase: 'legacy-model', error: 'OBSOLETE_LEGACY_FAILURE' });
  const idle = await getStatus(config); assert.equal(idle.state, 'idle'); assert.equal(idle.mode, 'records-v2'); assert.equal(idle.error, undefined);
  await atomicJson(path.join(config.runtimeRoot, 'action-status.json'), { action_id: '12345678-1234-4234-8234-123456789abc', action: 'refresh', state: 'failed', phase: 'uploading', error: 'CURRENT_UPLOAD_FAILURE' });
  const failed = await getStatus(config); assert.equal(failed.state, 'failed'); assert.equal(failed.error, 'CURRENT_UPLOAD_FAILURE'); assert.equal(failed.data_action.error, 'CURRENT_UPLOAD_FAILURE');
});
