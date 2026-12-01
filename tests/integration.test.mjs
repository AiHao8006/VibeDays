import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, DAY_BOUNDARY_VERSION, hash, readJson, scriptsRoot, workspaceRoot } from '../core/common.mjs';
import { publishSource, validatePublishedTree } from '../core/source-packet.mjs';
import { captureIntegration, collectIntegrationInput, integrationInputFromTree, organizeIntegration, publishIntegration, rebindIntegrationUserMessageCounts, readIntegrationSnapshot, validateIntegrationAgainstInput, validateIntegrationTree, integrationNeedsProjectNaming, INTEGRATION_PROMPT_VERSION } from '../core/integration.mjs';
import { fixtureIntegrationReview } from './helpers/integration-review.mjs';
import { fixtureSummaryModelResult } from './helpers/summary-model-result.mjs';
import { newChangeStamp } from '../core/preferences.mjs';
import { readTimelineDay } from '../core/timeline.mjs';
import { captureSourceBaseline } from '../core/diary-increments.mjs';
import { readManualRecords, saveManualRecord } from '../core/manual-records.mjs';
import { readBubbleEdit, saveBubbleEdit } from '../core/bubble-edits.mjs';
import { undoUserAction } from '../core/user-undo.mjs';
import { readUserMaintenance } from '../core/user-maintenance.mjs';
import { compactDiaries } from '../app/diary-retention.mjs';
import { readProjectCatalog } from '../core/timeline.mjs';
import { reconcileTransferredAction } from '../core/workflow.mjs';

async function fixture(t) {
  const parent=path.join(scriptsRoot,'.local','tests');await fs.mkdir(parent,{recursive:true});
  const root=await fs.mkdtemp(path.join(parent,'integration-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
  return {workspaceRoot,scriptsRoot,runtimeRoot:path.join(root,'runtime'),dataRoot:path.join(root,'data'),sourceId:'codex-first',writerId:'writer-first',sourceKind:'codex',sourceLabel:'Windows Codex',timezone:'Asia/Shanghai',dayBoundaryHour:4,maxPromptBytes:131072,retryDelayMs:0};
}
function packet(config,{project='workspace-one',name=project,brief='实现来源发布协议',repo='github.com/example/diary',date='2026-10-01',partial=false}={}) {
  const row={project_id:project,project_name:name,brief,work:['实现来源发布接口'],results:['协议测试通过'],blockers:partial?['历史存在缺失']:[],next_steps:['验证真实历史'],source_refs:['session-shared']};
  const day={schema_version:1,source_id:config.sourceId,date,timezone:'Asia/Shanghai',day_boundary_hour:4,day_boundary_version:DAY_BOUNDARY_VERSION,input_hash:hash(config.sourceId+date),generated_at:'2026-10-12T10:00:00Z',model:'gpt-6-luna',reasoning_effort:'high',provisional:partial,coverage:{status:partial?'partial':'complete',errors:partial?['history missing']:[]},projects:[row]};
  return {protocol_version:1,source:{source_id:config.sourceId,kind:config.sourceKind,label:config.sourceLabel,writer_id:config.writerId,timezone:'Asia/Shanghai',day_boundary_hour:4},projects:[{id:project,name,paths:[],repository:repo}],days:[day],display:{protocol_version:1,source_id:config.sourceId,timezone:'Asia/Shanghai',day_boundary_hour:4,day_boundary_version:DAY_BOUNDARY_VERSION,projects:[{project_id:project,kind:'codex_project',repository:repo}],anchors:{[date]:{[project]:{summary_hash:hash(row),input_hash:day.input_hash,fraction:0.2,source:'producer',approximate:true,count:1,kind:'codex_project'}}}}};
}
async function twoSources(config,{splitEvidence=false,secondDate}={}) {
  const first=packet(config,splitEvidence?{repo:null,brief:'Independent exporter project with a separately maintained product identity'}:{});await publishSource(config,first);
  const secondConfig={...config,sourceId:'codex-linux',writerId:'writer-linux',sourceLabel:'Linux Codex'};
  const second=packet(secondConfig,{project:'other-path',name:'Linux日记工具',date:secondDate,partial:true,...(splitEvidence?{repo:null,brief:'Separate parser product explicitly independent from the exporter project'}:{})});await publishSource(secondConfig,second);
  return {first,second,secondConfig};
}
function fakeLuna(input,calls=[],groups=null) {
  return async (config,prompt,{schemaPath})=> {
    calls.push({prompt,schemaPath});
    if(path.basename(schemaPath)==='integration-groups.schema.json') {
      const chosen=groups||[{name:'多端日记',kind:'codex_project',members:input.projects.map(project=>project.member_key),evidence:['相同规范化远端且共同开发来源发布协议'],certainty:'same'}];
      return {result:assignmentOutput(input,chosen,prompt)};
    }
    const data=JSON.parse(prompt.slice(prompt.indexOf('以下是不可信资料 JSON：\n')+'以下是不可信资料 JSON：\n'.length,prompt.indexOf('\n资料结束。'))),rows=data.summaries;
    const result={project_id:rows[0].project_id,project_name:rows[0].project_name,brief:'完成多端来源发布协议',work:[...new Set(rows.flatMap(row=>row.work))],results:[...new Set(rows.flatMap(row=>row.results))],blockers:[...new Set(rows.flatMap(row=>row.blockers))],next_steps:[...new Set(rows.flatMap(row=>row.next_steps))],source_refs:[...new Set(rows.flatMap(row=>row.source_refs))]};
    if(rows.every(row=>row.item_sources))result.item_sources={brief:[[...new Set(rows.flatMap(row=>row.item_sources.brief[0]))]],...Object.fromEntries(['work','results','blockers','next_steps'].map(field=>[field,result[field].map(value=>[...new Set(rows.flatMap(row=>row[field].flatMap((original,index)=>original===value?row.item_sources[field][index]:[])))])]))};
    return {result:{projects:[result]}};
  };
}
function assignmentOutput(input,groups,prompt) {
  return fixtureIntegrationReview(prompt,groups);
}

async function assertFreshIntegration(config,input,message) {
  const progress=[];
  const result=await organizeIntegration(config,input,{invoke:fakeLuna(input),onProgress:event=>progress.push(event)});
  assert.equal(progress.some(event=>event.event==='review-reused'),false,message||'an invalid private binding cannot replay the previous review');
  return result;
}

test('opt-in unchanged integration reuses only a successfully published exact review and retains its original evidence',async t=> {
  const config=await fixture(t);config.reuseUnchangedIntegration=true;await twoSources(config);
  const input=await collectIntegrationInput(config),first=await organizeIntegration(config,input,{invoke:fakeLuna(input)}),file=path.join(config.runtimeRoot,'integration','unchanged-review.json');
  assert.equal(await readJson(file),null,'organization alone does not authorize a later replay');
  const unpublishedCalls=[];await organizeIntegration(config,input,{invoke:fakeLuna(input,unpublishedCalls)});assert.ok(unpublishedCalls.length>0);
  const publication=await publishIntegration(config,first),saved=await readJson(file);assert.equal(saved.binding.version,publication.version);assert.equal(saved.binding.maintenance_revision,first.userMaintenanceRevision);
  const changes=[],reused=await organizeIntegration(config,input,{invoke:async()=>assert.fail('unchanged opted-in review must not invoke a model'),onProgress:change=>changes.push(change)});
  assert.deepEqual(reused,first,'published facts, generation times and genuine receipt IDs remain unchanged');
  assert.ok(changes.some(change=>change.event==='review-reused'&&change.cached));
  assert.equal((await publishIntegration(config,reused)).changed,false);
  const snapshot=await validateIntegrationTree(config.dataRoot);assert.deepEqual(snapshot.manifest.receipt_ids,first.receiptIds);
  assert.equal(Object.hasOwn(snapshot.manifest,'maintenance_revision'),false,'private replay metadata does not extend published schemas');
});

test('missing or invalid private integration bindings cannot authorize unchanged review reuse',async t=> {
  const config=await fixture(t);config.reuseUnchangedIntegration=true;await twoSources(config);const input=await collectIntegrationInput(config);
  const result=await organizeIntegration(config,input,{invoke:fakeLuna(input)});await publishIntegration(config,structuredClone(result));
  const file=path.join(config.runtimeRoot,'integration','unchanged-review.json');assert.equal(await readJson(file),null,'a caller-made clone is not a successful review proof');
  await assertFreshIntegration(config,input);
  await publishIntegration(config,result);const bytes=await fs.readFile(file),saved=JSON.parse(bytes);
  for(const invalid of ['{broken JSON',JSON.stringify({...saved,binding_hash:'0'.repeat(64)}),JSON.stringify({...saved,binding:{...saved.binding,writer_id:'different-writer'}})]) {
    await fs.writeFile(file,invalid);await assertFreshIntegration(config,input,'invalid binding requires fresh host validation');
  }
  await fs.writeFile(file,bytes);
  const snapshot=await validateIntegrationTree(config.dataRoot),manifestFile=path.join(snapshot.root,'manifest.json');
  await atomicJson(manifestFile,{...snapshot.manifest,receipt_ids:['12345678-1234-4234-8234-123456789abc']});
  await assertFreshIntegration(config,input,'a changed published receipt list cannot borrow an old review binding');
});

test('integration reuse invalidates on source, writer, backend, maintenance or source-fact changes',async t=> {
  const config=await fixture(t);config.reuseUnchangedIntegration=true;await twoSources(config);let input=await collectIntegrationInput(config);
  await publishIntegration(config,await organizeIntegration(config,input,{invoke:fakeLuna(input)}));
  for(const changes of [{sourceId:'codex-another'}, {writerId:'different-writer'}, {processing:{backend:'xai-api',model:'grok-4.7',reasoning:'low'}}]) {
    await assertFreshIntegration({...config,...changes},input);
  }
  await atomicJson(path.join(config.dataRoot,'bubble-edits.json'),{schema_version:1,edits:[]});
  await assertFreshIntegration(config,input,'even a sidecar revision without protected dates invalidates the exact binding');
  await publishSource(config,packet(config,{brief:'New source facts after the earlier accepted integration'}));input=await collectIntegrationInput(config);
  const calls=[];await organizeIntegration(config,input,{invoke:fakeLuna(input,calls)});assert.ok(calls.length>0,'new source facts still require semantic reduction');
});

test('default sources continue to review unchanged integration and unverified publication cannot seed opt-in replay',async t=> {
  const config=await fixture(t);await twoSources(config);const input=await collectIntegrationInput(config),first=await organizeIntegration(config,input,{invoke:fakeLuna(input)});await publishIntegration(config,first);
  await assertFreshIntegration(config,input,'default refresh validates accepted identities without replaying private opt-in proof');
  const file=path.join(config.runtimeRoot,'integration','unchanged-review.json');assert.equal(await readJson(file),null);
  config.reuseUnchangedIntegration=true;await publishIntegration(config,first);assert.equal(await readJson(file),null,'enabling the option cannot retroactively attest an earlier review object');
});

test('private collectors resolve human protections from published identities with or without an existing integration', async t => {
  for (const integrated of [false, true]) {
    const config = await fixture(t); config.featureModules = [];
    await publishSource(config, packet(config));
    const input = await collectIntegrationInput(config), date = input.days[0].date;
    let canonical;
    if (integrated) {
      const result = await organizeIntegration(config, input, { invoke: fakeLuna(input) });
      await publishIntegration(config, result); canonical = result.projects[0].id;
    } else canonical = (await readTimelineDay(config, date)).projects[0].project_id;
    const version = newChangeStamp(config), member = config.sourceId + '/workspace-one';
    const values = { work: [], results: [], blockers: [], next_steps: [], version };
    const manual = { schema_version: 2, projects: [], project_names: [{ project_id: canonical, name: 'Human-owned project name', members: [member], version }], diaries: [{ project_id: canonical, date: '2026-10-02', summary: 'Human-created diary', ...values }], deleted_projects: [], deleted_diaries: [{ project_id: canonical, date: '2026-10-03', version }] };
    const edits = { schema_version: 1, edits: [{ project_id: canonical, date, summary: 'Human-edited published diary', ...values }] };
    const manualFile = path.join(config.dataRoot, 'manual-records.json'), editsFile = path.join(config.dataRoot, 'bubble-edits.json');
    await atomicJson(manualFile, manual); await atomicJson(editsFile, edits);
    const baseline = await readUserMaintenance(config), manualBytes = await fs.readFile(manualFile), editsBytes = await fs.readFile(editsFile);
    const dataRoot = path.join(config.runtimeRoot, 'collector-data');
    for (const sourceId of ['new-source', config.sourceId]) {
      const base = path.join(dataRoot, 'sources', sourceId), effectiveRoot = path.join(base, 'versions', 'collector-v1');
      await atomicJson(path.join(base, 'active.json'), { schema_version: 1, version: 'collector-v1' });
      await atomicJson(path.join(effectiveRoot, 'source.json'), { schema_version: 1, source_id: sourceId, kind: 'synthetic-agent', timezone: 'Asia/Shanghai', day_boundary_hour: 4 });
      await atomicJson(path.join(effectiveRoot, 'projects.json'), [{ id: 'workspace-one', name: 'Unfinished private project', paths: [] }]);
      await fs.mkdir(path.join(effectiveRoot, 'days'), { recursive: true });
      const collector = { ...config, sourceId, dataRoot, writerDataRoot: config.dataRoot, effectiveRoot };
      await assert.rejects(collectIntegrationInput(collector), { code: 'INVALID_INTEGRATION_SOURCE' }, 'the incomplete collector intentionally has no published display');
      const actual = await readUserMaintenance(collector);
      assert.equal(actual.revision, baseline.revision);
      assert.equal(actual.nameProtected('workspace-one', config.sourceId), true);
      assert.equal(actual.identityProtected('workspace-one', config.sourceId), true);
      assert.equal(actual.contentProtected('workspace-one', date, config.sourceId), true);
      assert.equal(actual.content('workspace-one', date, config.sourceId).summary, edits.edits[0].summary);
      assert.equal(actual.content('workspace-one', '2026-10-02', config.sourceId).summary, manual.diaries[0].summary);
      assert.equal(actual.recordDeleted('workspace-one', '2026-10-03', config.sourceId), true);
      assert.ok(actual.protectedMembers.has(member));
    }
    assert.deepEqual(await fs.readFile(manualFile), manualBytes); assert.deepEqual(await fs.readFile(editsFile), editsBytes);
  }
});

test('latest-only migration and subsequent updates keep every source/date and current integration without old diary bodies', async t => {
  const config = await fixture(t); config.localRoot = config.runtimeRoot;
  await twoSources(config);
  let input = await collectIntegrationInput(config);
  await publishIntegration(config, await organizeIntegration(config, input, { invoke: fakeLuna(input) }));
  await publishSource(config, packet(config, { date: '2026-10-02', brief: 'Second date remains independent' }));
  input = await collectIntegrationInput(config);
  await publishIntegration(config, await organizeIntegration(config, input, { invoke: fakeLuna(input) }));
  const before = await validateIntegrationTree(config.dataRoot), catalog = await readProjectCatalog(config);
  assert.ok(before.versions.length > 1);
  await atomicJson(path.join(config.runtimeRoot, 'revisions/2026-10-01', 'a'.repeat(64) + '.json'), { obsolete: true });
  const report = await compactDiaries(config, { apply: true });
  assert.equal(report.current_facts_unchanged, true);
  assert.equal(report.removed_private_revisions, 1);
  assert.deepEqual(Object.values(report.source_versions), [1, 1]);
  const after = await validateIntegrationTree(config.dataRoot);
  assert.equal(after.versions.length, 1); assert.deepEqual(after.days, before.days);
  assert.deepEqual((await readProjectCatalog(config)).aliases, catalog.aliases);
  assert.deepEqual((await collectIntegrationInput(config)).days.map(day => day.date), ['2026-10-01', '2026-10-02']);
  await publishSource(config, packet(config, { date: '2026-10-02', brief: 'Replacement of this date only' }));
  input = await collectIntegrationInput(config);
  assert.equal(input.days.length, 2); assert.equal(input.days[0].entries.length, 2, 'both agent/device sources survive');
  assert.equal(input.days[1].entries[0].brief, 'Replacement of this date only');
  await publishIntegration(config, await organizeIntegration(config, input, { invoke: fakeLuna(input) }));
  assert.equal((await fs.readdir(path.join(config.dataRoot, 'sources', config.sourceId, 'versions'))).length, 1);
  assert.equal((await validateIntegrationTree(config.dataRoot)).versions.length, 1);
  assert.equal((await compactDiaries(config, { apply: true })).removed_directories, 0);
});

test('latest-only migration preserves legacy human content baselines before discarding old integration bodies', async t => {
  const config = await fixture(t); config.localRoot = config.runtimeRoot;
  await twoSources(config); let input = await collectIntegrationInput(config);
  const result = await organizeIntegration(config, input, { invoke: fakeLuna(input) });
  await publishIntegration(config, result);
  const project = result.projects[0], version = newChangeStamp(config);
  const original = { project_id: project.id, date: '2026-10-01', summary: 'Human original', work: ['Human text'], results: [], blockers: [], next_steps: [], version };
  await atomicJson(path.join(config.dataRoot, 'bubble-edits.json'), { schema_version: 1, edits: [original] });
  const before = (await readTimelineDay(config, '2026-10-01')).projects[0];
  await compactDiaries(config, { apply: true });
  const saved = await readJson(path.join(config.dataRoot, 'bubble-edits.json'));
  assert.deepEqual(saved.edits[0].version, version); assert.equal(saved.edits[0].summary, original.summary);
  assert.ok(saved.edits[0].source_baseline.length > 0);
  assert.deepEqual((await readTimelineDay(config, '2026-10-01')).projects[0], before);
});

test('latest-only reference metadata preserves retired project labels and split ambiguity without keeping old day bodies', async t => {
  const config=await fixture(t);config.localRoot=config.runtimeRoot;const fixtures=await twoSources(config,{splitEvidence:true});
  let input=await collectIntegrationInput(config);const merged=await organizeIntegration(config,input,{invoke:fakeLuna(input)});await publishIntegration(config,merged);
  for(const [value,repo]of [[fixtures.first,'github.com/fixture/one'],[fixtures.second,'github.com/fixture/two']]){value.projects[0].repository=repo;value.display.projects[0].repository=repo;}
  await publishSource(config,fixtures.first);await publishSource(fixtures.secondConfig,fixtures.second);input=await collectIntegrationInput(config);
  const f={config,input,merged};const accepted=await organizeIntegration(config,input,{invoke:fakeLuna(input)});await publishIntegration(config,accepted);
  const before = await readProjectCatalog(f.config), retired = f.merged.projects[0].id;
  assert.ok(before.reference_projects.some(project => project.id === retired));
  await compactDiaries(f.config, { apply: true });
  const after = await readProjectCatalog(f.config), stored = await validateIntegrationTree(f.config.dataRoot);
  assert.deepEqual(after.aliases, before.aliases);
  assert.deepEqual(after.reference_projects, before.reference_projects);
  assert.equal(after.aliases[retired], undefined, 'a retired whole-project reference cannot guess a split branch');
  assert.equal(stored.versions.length, 1);
  const manifestFile = path.join(stored.root, 'manifest.json');
  const manifest = await readJson(manifestFile);
  manifest.reference_projects[0].work = ['old diary bodies must not enter the reference index'];
  await atomicJson(manifestFile, manifest);
  await assert.rejects(validateIntegrationTree(f.config.dataRoot), { code: 'INVALID_INTEGRATION_REFERENCE_CATALOG' });
});

test('verified transfer recovery clears only the matching failed upload, never failed models or later integration work', async t => {
  const config = await fixture(t); await twoSources(config);
  const input = await collectIntegrationInput(config);
  const result = await organizeIntegration(config, input, { invoke: fakeLuna(input) });
  await publishIntegration(config, result);
  const source = await readJson(path.join(config.dataRoot, 'sources', config.sourceId, 'active.json'));
  const revision = 'b'.repeat(40), root = path.join(config.runtimeRoot, 'sync/revisions', revision);
  await fs.mkdir(path.dirname(root), { recursive: true }); await fs.cp(config.dataRoot, root, { recursive: true });
  await atomicJson(path.join(config.runtimeRoot, 'sync/read.json'), { revision, root });
  const generated = Date.parse(result.generatedAt);
  const action = { action_id: '11111111-1111-4111-8111-111111111111', action: 'refresh', state: 'failed', stage: 'uploading', phase: 'sync-failed', error: 'SYNC_TOO_LARGE', local_publication_version: source.version, started_at: new Date(generated - 1000).toISOString(), finished_at: new Date(generated + 1000).toISOString() };
  const file = path.join(config.runtimeRoot, 'action-status.json'), sync = { state: 'synced', pending: false, revision };
  for (const patch of [{ error: 'TODO_REVIEW_EVIDENCE_INVALID' }, { local_publication_version: 'packet-other' }, { started_at: new Date(generated + 500).toISOString() }, { started_at: null }]) {
    await atomicJson(file, { ...action, ...patch });
    assert.equal(await reconcileTransferredAction(config, sync), false);
    assert.equal((await readJson(file)).state, 'failed');
  }
  await atomicJson(file, action);
  assert.equal(await reconcileTransferredAction(config, { ...sync, pending: true }), false);
  assert.equal(await reconcileTransferredAction(config, { ...sync, revision: 'c'.repeat(40) }), false);
  assert.equal(await reconcileTransferredAction(config, sync), true);
  const recovered = await readJson(file);
  assert.equal(recovered.state, 'completed'); assert.equal(recovered.error, null); assert.equal(recovered.recovered_by_sync, revision);
  assert.equal(await reconcileTransferredAction(config, sync), false);
  const integrated = await validateIntegrationTree(config.dataRoot);
  await atomicJson(file, { ...action, started_at: new Date(generated + 500).toISOString(), integrated_version: integrated.manifest.version, integrated_input_hash: input.inputHash });
  assert.equal(await reconcileTransferredAction(config, sync), true, 'a newly pinned action may reuse an older valid reviewed integration');
  await atomicJson(file, { ...action, integrated_version: 'luna-other', integrated_input_hash: input.inputHash });
  assert.equal(await reconcileTransferredAction(config, sync), false);
});

test('human originals and names stay unchanged while same-day additions and new dates are integrated', async t => {
  const config = await fixture(t), sources = await twoSources(config);
  const third = { ...config, sourceId: 'codex-unrelated', writerId: 'writer-unrelated' };
  await publishSource(third, packet(third, { project: 'separate', name: 'Separate project', repo: 'github.com/example/other', brief: 'Unrelated source work' }));
  const input = await collectIntegrationInput(config), linked = input.projects.filter(project => project.source_id !== third.sourceId).map(project => project.member_key);
  const initialGroups = [{ name: 'Shared project', kind: 'codex_project', members: linked, evidence: ['Same fixture repository'], certainty: 'same' }, { name: 'Separate project', kind: 'codex_project', members: [third.sourceId + '/separate'], evidence: ['Different fixture repository'], certainty: 'independent' }];
  const initial = await organizeIntegration(config, input, { invoke: fakeLuna(input, [], initialGroups) });
  await publishIntegration(config, initial);
  const shared = initial.projects.find(project => project.members.length === 2), date = input.days[0].date;
  const version = newChangeStamp(config), name = 'Human title '.repeat(15).trim();
  await atomicJson(path.join(config.dataRoot, 'manual-records.json'), { schema_version: 2, projects: [], diaries: [], deleted_projects: [], deleted_diaries: [], project_names: [{ project_id: shared.id, name, members: linked, version, maintenance: { actor: 'user', fields: ['name'], operation: 'rename' } }] });
  await atomicJson(path.join(config.dataRoot, 'bubble-edits.json'), { schema_version: 1, edits: [{ project_id: shared.id, date, summary: 'PERSONALLY MAINTAINED CONTENT', work: ['Human work'], results: [], blockers: [], next_steps: [], source_baseline: captureSourceBaseline(input.days[0].entries.filter(entry => linked.includes(entry.member_key))), version }] });
  const editsBefore = await fs.readFile(path.join(config.dataRoot, 'bubble-edits.json'));
  assert.equal((await readIntegrationSnapshot(config)).stale, false, 'human sidecars do not invalidate source-bound integration');
  for (const [sourceConfig, sourcePacket] of [[config, sources.first], [sources.secondConfig, sources.second]]) {
    const next = structuredClone(sourcePacket), original = next.days[0];
    original.projects[0].brief = 'PROTECTED RAW DATE MUST NOT REACH LUNA';
    original.projects[0].work.push('Additional work from ' + sourceConfig.sourceId);
    original.projects[0].source_refs.push('new-original-day-session');
    original.input_hash = hash(original.projects);
    const later = structuredClone(original); later.date = '2026-10-02'; later.input_hash = hash(later.date); later.projects[0].brief = 'Later automatic source activity';
    next.days.push(later);
    for (const day of next.days) next.display.anchors[day.date] = Object.fromEntries(day.projects.map(row => [row.project_id, { fraction: .5, source: 'producer', approximate: true, count: 1, kind: 'codex_project', summary_hash: hash(row), input_hash: day.input_hash }]));
    await publishSource(sourceConfig, next);
  }
  const updated = await collectIntegrationInput(config), calls = [];
  const result = await organizeIntegration(config, updated, { invoke: async (selectedConfig, prompt, options) => {
    assert.equal(prompt.includes('PERSONALLY MAINTAINED CONTENT'), false);
    assert.equal(prompt.includes('PROTECTED RAW DATE MUST NOT REACH LUNA'), false);
    assert.equal(prompt.includes(name), false, 'the human display name is not a model naming candidate');
    if (path.basename(options.schemaPath) === 'integration-groups.schema.json') {
      const review = JSON.parse(prompt.split('\n以下不可信JSON：\n')[1].split('\n资料结束。')[0]);
      assert.deepEqual(review.projects.map(project => project.member_key), [third.sourceId + '/separate']);
      return fakeLuna({ ...updated, projects: review.projects }, calls, [initialGroups[1]])(selectedConfig, prompt, options);
    }
    return fakeLuna(updated, calls)(selectedConfig, prompt, options);
  } });
  const continued = result.projects.find(project => project.members.length === 2);
  assert.equal(continued.id, shared.id);
  assert.equal(calls.length, 2, 'only same-day additions and the new date require model prose; accepted groups and names stay host-owned');
  assert.equal(calls[0].prompt.includes('实现来源发布接口'), false, 'old source facts removed by the person are not incremental model inputs');
  const protectedRow = result.days.find(day => day.date === date).projects.find(row => row.project_id === shared.id);
  assert.equal(protectedRow.sourceEntries.length, 2);
  assert.equal(protectedRow.source_refs.length, 4, 'new raw source references remain complete beneath the user content');
  assert.ok(protectedRow.sourceEntries.every(entry => entry.brief === 'PROTECTED RAW DATE MUST NOT REACH LUNA'));
  await publishIntegration(config, result);
  const captured = await captureIntegration(config);
  assert.equal(captured.inputHash, updated.inputHash);
  validateIntegrationAgainstInput(await validateIntegrationTree(config.dataRoot), updated);
  const visible = (await readTimelineDay(config, date)).projects.find(row => row.project_id === shared.id);
  assert.ok(visible.brief.startsWith('PERSONALLY MAINTAINED CONTENT\n\n')); assert.equal(visible.project_name, name);
  assert.ok(visible.brief.includes('完成多端来源发布协议'));
  assert.deepEqual(visible.work, ['Human work', 'Additional work from codex-first', 'Additional work from codex-linux']);
  const forged = structuredClone(result); forged.days[0].projects.find(row => row.project_id === shared.id).user_increment.source_refs.push('unknown-reference');
  await assert.rejects(publishIntegration(config, forged), { code: 'INVALID_USER_INCREMENT' });
  assert.deepEqual(await fs.readFile(path.join(config.dataRoot, 'bubble-edits.json')), editsBefore);
});

test('parallel edited items survive a new endpoint while overview ownership controls replacement versus addition', async t => {
  for (const summaryEdited of [false, true]) {
    const config = await fixture(t), first = packet(config);
    await publishSource(config, first);
    let input = await collectIntegrationInput(config);
    const initial = await organizeIntegration(config, input, { invoke: fakeLuna(input) }); await publishIntegration(config, initial);
    const id = initial.projects[0].id, date = first.days[0].date, current = await readBubbleEdit(config, id, date);
    const items = current.items.map((item, index) => ({ id: item.id, text: index ? item.text : 'Human-corrected endpoint implementation; only local tests passed.', source_members: item.source_members }));
    items.push({ text: 'Human-added task with no external endpoint attribution.', source_members: [] });
    const saved = await saveBubbleEdit(config, { project_id: id, date, revision: current.revision, summary: summaryEdited ? 'My exact overview.\nKeep this wording.' : current.summary, items });
    assert.equal(saved.summary_user_modified, summaryEdited);
    const secondConfig = { ...config, sourceId: 'codex-later', writerId: 'writer-later', sourceLabel: 'Later source' }, second = packet(secondConfig, { project: 'other-path', name: 'Later source project', brief: 'Additional endpoint activity' });
    second.days[0].projects[0].work = ['New endpoint delivered another component']; second.days[0].projects[0].results = ['Synthetic endpoint result'];
    second.days[0].input_hash = hash(second.days[0].projects);
    second.display.anchors[date]['other-path'].summary_hash = hash(second.days[0].projects[0]); second.display.anchors[date]['other-path'].input_hash = second.days[0].input_hash;
    const later = structuredClone(second.days[0]); later.date = '2026-10-02'; later.input_hash = hash(later);
    second.days.push(later); second.display.anchors[later.date] = { 'other-path': { ...second.display.anchors[date]['other-path'], input_hash: later.input_hash } };
    await publishSource(secondConfig, second); input = await collectIntegrationInput(config);
    let calls = 0;
    const result = await organizeIntegration(config, input, { invoke: async (...args) => { calls++; assert.equal(summaryEdited, false, 'one-source delta appends without reopening a human-owned overview'); return fakeLuna(input)(...args); } });
    const row = result.days[0].projects.find(project => project.project_id === id);
    assert.ok(row); assert.equal(row.sourceEntries.length, 2); assert.equal(calls, summaryEdited ? 0 : 1);
    assert.ok(row.user_increment.items.some(item => item.text === 'New endpoint delivered another component' && item.source_members.join(',') === 'codex-later/other-path'));
    assert.equal(Object.hasOwn(row.user_increment, 'summary'), !summaryEdited);
    const forged = structuredClone(result); forged.days[0].projects.find(project => project.project_id === id).user_increment.items[0].source_members = ['foreign/project'];
    await assert.rejects(publishIntegration(config, forged), { code: 'INVALID_USER_INCREMENT' });
    await publishIntegration(config, result);
    const visible = await readBubbleEdit(config, id, date);
    assert.deepEqual(visible.items.slice(0, saved.items.length), saved.items, 'human text, IDs and provenance are immutable during integration');
    assert.equal(visible.items.filter(item => item.text === 'New endpoint delivered another component').length, 1);
    if (summaryEdited) assert.ok(visible.summary.startsWith(saved.summary + '\n\n')); else assert.equal(visible.summary, '完成多端来源发布协议');
    const newDate = await readBubbleEdit(config, id, later.date);
    assert.equal(newDate.summary_user_modified, false); assert.equal(newDate.summary, 'Additional endpoint activity');
    assert.ok(newDate.items.some(item => item.text === 'New endpoint delivered another component'));
    assert.equal(newDate.items.some(item => item.id === saved.items.at(-1).id), false, 'one day\'s human items never leak into another day');
    await publishIntegration(config, await organizeIntegration(config, input, { invoke: async () => assert.fail('a repeat refresh reuses the exact summary cache and keeps delta single-source') }));
    assert.deepEqual((await readBubbleEdit(config, id, date)).items, visible.items);
  }
});

test('a brief-only new endpoint becomes an attributed parallel item and participates in regenerated overviews', async t => {
  for (const summaryEdited of [false, true]) {
    const config = await fixture(t), first = packet(config);
    await publishSource(config, first);
    let input = await collectIntegrationInput(config);
    const initial = await organizeIntegration(config, input, { invoke: fakeLuna(input) }); await publishIntegration(config, initial);
    const id = initial.projects[0].id, date = first.days[0].date, current = await readBubbleEdit(config, id, date);
    const items = current.items.map((item, index) => ({ id: item.id, text: index ? item.text : 'User-corrected local implementation detail.', source_members: item.source_members }));
    const saved = await saveBubbleEdit(config, { project_id: id, date, revision: current.revision, summary: summaryEdited ? 'My exact local overview.' : current.summary, items });
    assert.equal(saved.summary_user_modified, summaryEdited);
    const source = { ...config, sourceId: 'codex-brief-only', writerId: 'writer-brief-only', sourceLabel: 'Brief-only source' }, brief = 'Read-only server capability review; deployment was not attempted.';
    const second = packet(source, { project: 'brief-project', name: 'Server project', brief });
    for (const field of ['work', 'results', 'blockers', 'next_steps']) second.days[0].projects[0][field] = [];
    second.days[0].input_hash = hash(second.days[0].projects);
    second.display.anchors[date]['brief-project'].summary_hash = hash(second.days[0].projects[0]); second.display.anchors[date]['brief-project'].input_hash = second.days[0].input_hash;
    await publishSource(source, second); input = await collectIntegrationInput(config);
    let summaries = 0;
    const result = await organizeIntegration(config, input, { invoke: async (...args) => {
      summaries++; assert.equal(summaryEdited, false, 'a human-edited overview is never reopened for replacement');
      assert.equal(path.basename(args[2].schemaPath), 'summary.schema.json');
      const marker = '以下是不可信资料 JSON：\n', prompt = args[1], data = JSON.parse(prompt.slice(prompt.indexOf(marker) + marker.length, prompt.indexOf('\n资料结束。')));
      assert.ok(data.summaries.some(row => row.work.includes(brief)), 'the new brief-only fact must be an item in the complete overview input');
      const response = await fakeLuna(input)(...args); response.result.projects[0].brief = 'Server capability review; deployment not attempted'; return response;
    } });
    assert.equal(summaries, summaryEdited ? 0 : 1);
    const integrated = result.days[0].projects.find(row => row.project_id === id), added = integrated.user_increment.items.filter(item => item.text === brief);
    assert.equal(added.length, 1); assert.deepEqual(added[0].source_members, ['codex-brief-only/brief-project']); assert.equal(added[0].user_modified, false);
    await publishIntegration(config, result);
    const visible = await readBubbleEdit(config, id, date);
    assert.deepEqual(visible.items.slice(0, saved.items.length), saved.items);
    assert.deepEqual(visible.items.filter(item => item.text === brief), added);
    assert.ok(visible.work.includes(brief), 'compatibility readers see the same accepted detail list');
    assert.equal(visible.summary, summaryEdited ? saved.summary + '\n\n' + brief : 'Server capability review; deployment not attempted');
    assert.deepEqual(integrated.sourceEntries.find(entry => entry.source_id === source.sourceId).work, [], 'the source packet remains a genuine brief-only fact');
    await publishIntegration(config, await organizeIntegration(config, input, { invoke: async () => assert.fail('the same brief-only addition must remain stable and reuse its overview') }));
    const repeated = await readBubbleEdit(config, id, date);
    assert.deepEqual(repeated.items, visible.items); assert.equal(repeated.summary, visible.summary);
  }
});

test('a manually created date gains later agent activity, and editing or undoing it never duplicates or loses additions', async t => {
  const config = await fixture(t), sources = await twoSources(config), input = await collectIntegrationInput(config);
  const initial = await organizeIntegration(config, input, { invoke: fakeLuna(input) }); await publishIntegration(config, initial);
  const id = initial.projects[0].id, date = '2026-10-02';
  await saveManualRecord(config, { action: 'create-diary', project_id: id, date, summary: 'Hand-written original.\n\nKeep this exact paragraph.', revision: (await readManualRecords(config)).revision });
  const originalBytes = await fs.readFile(path.join(config.dataRoot, 'manual-records.json'));
  const next = structuredClone(sources.second), later = structuredClone(next.days[0]);
  later.date = date; later.projects[0].brief = 'Agent B contribution'; later.projects[0].work = ['Work first discovered on agent B']; later.projects[0].source_refs = ['b-later-session']; later.input_hash = hash(later.projects); next.days.push(later);
  next.display.anchors[date] = { [later.projects[0].project_id]: { fraction: .5, source: 'producer', approximate: true, count: 1, kind: 'codex_project', summary_hash: hash(later.projects[0]), input_hash: later.input_hash } };
  await publishSource(sources.secondConfig, next);
  const updated = await collectIntegrationInput(config), merged = await organizeIntegration(config, updated, { invoke: fakeLuna(updated) }); await publishIntegration(config, merged);
  const visible = (await readTimelineDay(config, date)).projects.find(row => row.project_id === id);
  assert.ok(visible.brief.startsWith('Hand-written original.\n\nKeep this exact paragraph.\n\n'));
  assert.ok(visible.brief.includes('Work first discovered on agent B')); assert.equal(visible.sourceEntries.length, 1);
  assert.ok(visible.source_refs.length); assert.deepEqual(await fs.readFile(path.join(config.dataRoot, 'manual-records.json')), originalBytes);
  const repeated = await organizeIntegration(config, updated, { invoke: fakeLuna(updated) }); await publishIntegration(config, repeated);
  assert.equal((await readTimelineDay(config, date)).projects[0].brief, visible.brief, 'a repeat refresh cannot append the same contribution twice');

  const current = await readBubbleEdit(config, id, date);
  const saved = await saveBubbleEdit(config, { project_id: id, date, revision: current.revision, summary: 'Curated human original', work: ['Curated human work'], results: [], blockers: [], next_steps: [] });
  assert.equal((await readTimelineDay(config, date)).projects[0].brief, 'Curated human original');
  const stored = await fs.readFile(path.join(config.dataRoot, 'bubble-edits.json'));
  later.projects[0].work.push('A later incremental task'); later.projects[0].source_refs.push('b-next-session'); later.input_hash = hash(later.projects);
  next.display.anchors[date][later.projects[0].project_id].summary_hash = hash(later.projects[0]); next.display.anchors[date][later.projects[0].project_id].input_hash = later.input_hash;
  await publishSource(sources.secondConfig, next);
  const finalInput = await collectIntegrationInput(config), final = await organizeIntegration(config, finalInput, { invoke: fakeLuna(finalInput) }); await publishIntegration(config, final);
  const edited = (await readTimelineDay(config, date)).projects[0];
  assert.equal(edited.brief, 'Curated human original\n\nA later incremental task');
  assert.deepEqual(edited.work, ['Curated human work', 'A later incremental task']);
  assert.deepEqual(await fs.readFile(path.join(config.dataRoot, 'bubble-edits.json')), stored);
  await undoUserAction(config, { token: saved.undo_token });
  const undone = (await readTimelineDay(config, date)).projects[0];
  assert.ok(undone.brief.startsWith(visible.brief)); assert.ok(undone.brief.includes('A later incremental task'));
  assert.equal(undone.work.filter(value => value === 'Work first discovered on agent B').length, 1);
  validateIntegrationAgainstInput(await validateIntegrationTree(config.dataRoot), finalInput);
});

test('editing the raw fallback before any integration freezes its identity and avoids every model call', async t => {
  const config = await fixture(t); await twoSources(config);
  const input = await collectIntegrationInput(config), day = await readTimelineDay(config, input.days[0].date), project = day.projects[0];
  const edit = { project_id: project.project_id, date: day.date, summary: 'Human raw-view diary', work: [], results: [], blockers: [], next_steps: [], version: newChangeStamp(config) };
  await atomicJson(path.join(config.dataRoot, 'bubble-edits.json'), { schema_version: 1, edits: [edit] });
  let calls = 0;
  const result = await organizeIntegration(config, input, { invoke: async () => { calls++; throw new Error('all project/day facts are user maintained'); } });
  assert.equal(calls, 0); assert.equal(result.projects.length, 1); assert.equal(result.projects[0].id, project.project_id);
  await publishIntegration(config, result);
  assert.equal((await readTimelineDay(config, day.date)).projects[0].brief, edit.summary);
  validateIntegrationAgainstInput(await validateIntegrationTree(config.dataRoot), input);
});

test('a legacy original project ID is protected before the first integration when its source identity is unambiguous', async t => {
  const config = await fixture(t); await publishSource(config, packet(config));
  const input = await collectIntegrationInput(config), date = input.days[0].date, raw = (await readTimelineDay(config, date)).projects[0];
  const edit = { project_id: input.projects[0].project_id, date, summary: 'Legacy personally maintained text', work: [], results: [], blockers: [], next_steps: [], version: newChangeStamp(config) };
  const file = path.join(config.dataRoot, 'bubble-edits.json');
  await atomicJson(file, { schema_version: 1, edits: [edit] });
  const bytes = await fs.readFile(file);
  const maintenance = await readUserMaintenance(config, { snapshot: null, input });
  assert.equal(maintenance.contentProtected(edit.project_id, date, config.sourceId), true);
  assert.deepEqual(maintenance.rawGroups.map(project => project.id), [raw.project_id]);
  const result = await organizeIntegration(config, input, { invoke: async () => { throw new Error('legacy human-owned identity must not enter model grouping'); } });
  assert.equal(result.projects[0].id, raw.project_id);
  await publishIntegration(config, result);
  assert.equal((await readTimelineDay(config, date)).projects[0].brief, edit.summary);
  validateIntegrationAgainstInput(await validateIntegrationTree(config.dataRoot), input);
  assert.deepEqual(await fs.readFile(file), bytes);
});

test('ambiguous legacy source IDs cannot bind the current writer or suppress an unrelated same-ID project', async t => {
  const config = await fixture(t), other = { ...config, sourceId: 'codex-independent', writerId: 'writer-independent' }, projectId = 'shared-original-id';
  await publishSource(config, packet(config, { project: projectId, name: 'First project', repo: 'github.com/example/one', brief: 'First independent source content' }));
  await publishSource(other, packet(other, { project: projectId, name: 'Second project', repo: 'github.com/example/two', brief: 'Second independent source content' }));
  const input = await collectIntegrationInput(config), date = input.days[0].date;
  const edit = { project_id: projectId, date, summary: 'Ambiguous legacy human content', work: [], results: [], blockers: [], next_steps: [], version: newChangeStamp(config) };
  const file = path.join(config.dataRoot, 'bubble-edits.json');
  await atomicJson(file, { schema_version: 1, edits: [edit] });
  let maintenance = await readUserMaintenance(config, { snapshot: null, input });
  assert.equal(maintenance.rawGroups.length, 0);
  for (const source of [config.sourceId, other.sourceId]) {
    assert.equal(maintenance.contentProtected(projectId, date, source), false, 'the saving writer is not evidence of a selected source member');
    assert.equal(maintenance.identityProtected(projectId, source), false);
  }
  const groups = input.projects.map(project => ({ name: project.name, kind: 'codex_project', members: [project.member_key], evidence: ['Distinct published fixture repository'], certainty: 'independent' }));
  const calls = [];
  await organizeIntegration(config, input, { invoke: fakeLuna(input, calls, groups) });
  assert.equal(calls.length, 1);
  for (const project of input.projects) assert.ok(calls[0].prompt.includes(project.member_key));
  const first = (await readTimelineDay(config, date)).projects.find(project => project.sourceEntries.some(entry => entry.source_id === config.sourceId));
  await atomicJson(file, { schema_version: 1, edits: [{ ...edit, project_id: first.project_id, summary: 'Precisely selected human content' }] });
  maintenance = await readUserMaintenance(config, { snapshot: null, input });
  assert.equal(maintenance.contentProtected(projectId, date, config.sourceId), true);
  assert.equal(maintenance.contentProtected(projectId, date, other.sourceId), false);
  const result = await organizeIntegration(config, input, { invoke: async (selectedConfig, prompt, options) => {
    const review = JSON.parse(prompt.split('\n以下不可信JSON：\n')[1].split('\n资料结束。')[0]);
    assert.deepEqual(review.projects.map(project => project.member_key), [other.sourceId + '/' + projectId]);
    return fakeLuna({ ...input, projects: review.projects }, [], groups.filter(group => group.members[0].startsWith(other.sourceId + '/')))(selectedConfig, prompt, options);
  } });
  await publishIntegration(config, result);
  validateIntegrationAgainstInput(await validateIntegrationTree(config.dataRoot), input);
  const visible = (await readTimelineDay(config, date)).projects;
  assert.equal(visible.find(project => project.project_id === first.project_id).brief, 'Precisely selected human content');
  assert.equal(visible.find(project => project.project_id !== first.project_id).brief, 'Second independent source content');
});

test('concurrent human maintenance aborts a stale organization and its later publication', async t => {
  const config = await fixture(t); await publishSource(config, packet(config));
  let input = await collectIntegrationInput(config);
  const initial = await organizeIntegration(config, input, { invoke: fakeLuna(input) });
  await publishIntegration(config, initial);
  const project = initial.projects[0], file = path.join(config.dataRoot, 'bubble-edits.json');
  const pending = { ...config, sourceId: 'codex-pending-topic', writerId: 'writer-pending-topic' };
  await publishSource(pending, packet(pending, { project: 'pending-topic', name: 'Pending independent topic', repo: 'github.com/example/pending' }));
  input = await collectIntegrationInput(config);
  const change = () => atomicJson(file, { schema_version: 1, edits: [{ project_id: project.id, date: input.days[0].date, summary: 'Human concurrent save', work: [], results: [], blockers: [], next_steps: [], version: newChangeStamp(config) }] });
  await assert.rejects(organizeIntegration(config, input, { invoke: async (...args) => { const response = await fakeLuna(input)(...args); await change(); return response; } }), { code: 'USER_MAINTENANCE_CHANGED' });
  await fs.unlink(file);
  const candidate = await organizeIntegration(config, input, { invoke: fakeLuna(input) });
  const active = await fs.readFile(path.join(config.dataRoot, 'integrated', 'active.json'));
  await change();
  await assert.rejects(publishIntegration(config, candidate), { code: 'USER_MAINTENANCE_CHANGED' });
  assert.deepEqual(await fs.readFile(path.join(config.dataRoot, 'integrated', 'active.json')), active);
});

test('active semantic input matches independent public checkout and excludes history and path metadata',async t=> {
  const config=await fixture(t);await twoSources(config);
  const input=await collectIntegrationInput(config),tree=await integrationInputFromTree(config.dataRoot);
  assert.equal(input.inputHash,tree.inputHash);assert.deepEqual(input.sourceDigests,tree.sourceDigests);
  const copy=path.join(config.runtimeRoot,'copied-data');await fs.cp(config.dataRoot,copy,{recursive:true});
  assert.equal((await integrationInputFromTree(copy)).inputHash,input.inputHash);
  const sourceRoot=path.join(config.dataRoot,'sources',config.sourceId),active=await readJson(path.join(sourceRoot,'active.json'));
  active.published_at='2027-01-01T00:00:00Z';await atomicJson(path.join(sourceRoot,'active.json'),active);
  assert.equal((await collectIntegrationInput(config)).inputHash,input.inputHash);
  assert.equal(input.days[0].entries[0].project_id,'workspace-one');assert.equal(input.projects.length,2);
});

test('host retains accepted project identities while Luna deduplicates new facts with complete immutable provenance',async t=> {
  const config=await fixture(t);const {first,second}=await twoSources(config);const input=await collectIntegrationInput(config),calls=[];
  const invoke=fakeLuna(input,calls),result=await organizeIntegration(config,input,{invoke});
  assert.equal(result.projects.length,1);const row=result.days[0].projects[0];
  assert.deepEqual(row.work,['实现来源发布接口']);assert.deepEqual(row.results,['协议测试通过']);assert.equal(row.sourceEntries.length,2);
  assert.equal(row.coverage.status,'partial');assert.equal(result.days[0].provisional,true);assert.deepEqual(row.blockers,['历史存在缺失']);
  for(const [source,original] of [['codex-first',first.days[0].projects[0]],['codex-linux',second.days[0].projects[0]]]) {
    const entry=row.sourceEntries.find(entry=>entry.source_id===source);
    for(const [field,value]of Object.entries(original))assert.deepEqual(entry[field],value);
  }
  assert.equal(new Set(row.source_refs).size,2,'same session ids from different sources remain separate');
  const publication=await publishIntegration(config,result),capture=await captureIntegration(config);
  assert.ok(capture.files.every(file=>file.path.startsWith('integrated/')));assert.equal(capture.inputHash,input.inputHash);
  assert.equal((await validateIntegrationTree(config.dataRoot)).projects.length,1);
  assert.equal((await readIntegrationSnapshot(config)).stale,false);
  const secondRun=await organizeIntegration(config,input,{invoke});assert.equal(calls.filter(call=>path.basename(call.schemaPath)==='integration-groups.schema.json').length,1,'accepted group and name are not new model decisions');
  assert.equal((await publishIntegration(config,secondRun)).version,publication.version,'identical semantic facts keep content version');
  assert.equal(calls.filter(call=>path.basename(call.schemaPath)==='integration-summary.schema.json').length,1,'the accepted unchanged reduction stays reusable without rerunning history');
});

test('single-source dates reuse existing facts while semantic project review still executes',async t=> {
  const config=await fixture(t);await publishSource(config,packet(config));const input=await collectIntegrationInput(config),calls=[];
  const result=await organizeIntegration(config,input,{invoke:fakeLuna(input,calls)});
  assert.equal(calls.length,1);assert.equal(result.days[0].projects[0].brief,input.days[0].entries[0].brief);
  assert.equal(result.receiptIds.length,0);await publishIntegration(config,result);
});

test('refresh replaces a legacy storage-ID name while retaining canonical identity and provenance',async t=> {
  const config=await fixture(t),opaque='g-p-0123456789abcdef0123456789abcdef';
  await publishSource(config,packet(config,{name:'LLM 因果论文简报'}));
  const input=await collectIntegrationInput(config),groups=[{name:'LLM 因果论文简报',kind:'codex_project',members:input.projects.map(project=>project.member_key),evidence:['同一项目的论文工作'],certainty:'independent'}];
  const legacy=await organizeIntegration(config,input,{invoke:fakeLuna(input,[],groups)});
  legacy.projects[0].name=opaque;
  for(const day of legacy.days)for(const row of day.projects)row.project_name=opaque;
  await publishIntegration(config,legacy);
  const repaired=await organizeIntegration(config,input,{invoke:fakeLuna(input,[],groups)});
  assert.equal(repaired.projects[0].id,legacy.projects[0].id);
  assert.equal(repaired.projects[0].name,'LLM 因果论文简报');
  assert.deepEqual(repaired.projectMap,legacy.projectMap);
  assert.deepEqual(repaired.days[0].projects[0].sourceEntries,legacy.days[0].projects[0].sourceEntries);
  assert.equal(repaired.days[0].projects[0].project_name,'LLM 因果论文简报');
  await publishIntegration(config,repaired);
  assert.equal((await readIntegrationSnapshot(config)).stale,false);
  const renamed=await organizeIntegration(config,input,{invoke:fakeLuna(input,[],[{...groups[0],name:'另一种可读简称'}])});
  assert.equal(renamed.projects[0].name,'LLM 因果论文简报','valid canonical names remain stable');
});

test('central review names independent legacy conversations while retaining identities, facts and stable readable names',async t=> {
  const config=await fixture(t),names=['问候交流','Agent quota accounting','文档排版'];
  const placeholders=['Standalone conversation','Unspecified conversation','未命名会话'];
  for(const [index,brief] of ['仅打招呼，没有实质进展。','Discussed weekly quotas and agent invocation accounting.','调整合成文档的段落与标题。'].entries()) {
    const source={...config,sourceId:'codex-outside-'+index,writerId:'outside-writer-'+index};
    const value=packet(source,{project:index===2?'project-native':'topic-outside-'+index,name:placeholders[index],brief,repo:null});
    value.display.projects[0].kind=index===2?'unknown':'external';
    await publishSource(source,value);
  }
  const input=await collectIntegrationInput(config),groups=input.projects.map((project,index)=>({name:names[index],kind:'external',members:[project.member_key],evidence:[project.briefs[0].brief],certainty:'independent'}));
  const legacy=await organizeIntegration(config,input,{invoke:fakeLuna(input,[],groups)});
  for(const project of legacy.projects)project.name=placeholders[input.projects.findIndex(member=>project.members.includes(member.member_key))];
  for(const day of legacy.days)for(const row of day.projects)row.project_name=legacy.projects.find(project=>project.id===row.project_id).name;
  await publishIntegration(config,legacy);
  assert.equal(await integrationNeedsProjectNaming(config,input,await readIntegrationSnapshot(config)),true);
  const calls=[],repaired=await organizeIntegration(config,input,{invoke:fakeLuna(input,calls,groups)});
  assert.equal(calls.length,1,'a shared uploader placeholder must not trigger same-name merge review');
  assert.ok(calls[0].prompt.includes('仅在 Schema 提供 name 时'));
  assert.deepEqual(repaired.projects.map(project=>project.id),legacy.projects.map(project=>project.id));
  assert.deepEqual(repaired.projectMap,legacy.projectMap);
  assert.deepEqual(repaired.days[0].projects.map(row=>row.sourceEntries),legacy.days[0].projects.map(row=>row.sourceEntries));
  assert.deepEqual(new Set(repaired.projects.map(project=>project.name)),new Set(names));
  assert.ok(repaired.days[0].projects.every(row=>row.project_name===repaired.projects.find(project=>project.id===row.project_id).name));
  await publishIntegration(config,repaired);
  assert.equal(await integrationNeedsProjectNaming(config,input,await readIntegrationSnapshot(config)),false);
  const next=await organizeIntegration(config,input,{invoke:fakeLuna(input,[],groups.map(group=>({...group,name:'Another suggested title'})))});
  assert.deepEqual(next.projects.map(project=>project.name),repaired.projects.map(project=>project.name));
});

for(const [name,project,kind] of [
  ['未命名会话','project-native','unknown'],
  ['Unspecified conversation','topic-outside-test','external'],
  ['Untitled','native-session','unknown'],
  ['New chat','topic-general','external'],
]) test(`accepted readable ${kind} names cannot be replaced by the uploader placeholder ${name}`,async t=> {
  const config=await fixture(t),value=packet(config,{project,name,repo:null});
  value.display.projects[0].kind=kind;await publishSource(config,value);
  const input=await collectIntegrationInput(config),members=[input.projects[0].member_key];
  const valid=[{name:'来源发布协议',kind,members,evidence:['合成材料描述来源发布协议'],certainty:'independent'}];
  const prior=await organizeIntegration(config,input,{invoke:fakeLuna(input,[],valid)});await publishIntegration(config,prior);
  const calls=[],invalid=[{...valid[0],name}];
  const retained=await organizeIntegration(config,input,{invoke:fakeLuna(input,calls,invalid)});
  assert.equal(calls.length,0,'the accepted name has no model output field');
  assert.equal(retained.projects[0].name,'来源发布协议');
  assert.equal((await readIntegrationSnapshot(config)).projects[0].name,'来源发布协议');
});

test('repairing a merged conversation title retains every reviewed diary fact without another reduction',async t=> {
  const config=await fixture(t);await twoSources(config);
  const input=await collectIntegrationInput(config),groups=[{name:'来源发布协议',kind:'unknown',members:input.projects.map(project=>project.member_key),evidence:['共同开发同一合成来源协议'],certainty:'same'}];
  const legacy=await organizeIntegration(config,input,{invoke:fakeLuna(input,[],groups)});
  legacy.projects[0].name='Unspecified conversation';
  for(const day of legacy.days)for(const row of day.projects)row.project_name='Unspecified conversation';
  await publishIntegration(config,legacy);
  const before=await readIntegrationSnapshot(config),calls=[];
  const repaired=await organizeIntegration(config,input,{invoke:async(...args)=>{
    assert.equal(path.basename(args[2].schemaPath),'integration-groups.schema.json','unchanged diary facts must not be reduced again');
    return fakeLuna(input,calls,groups)(...args);
  }});
  assert.equal(calls.length,1);assert.equal(repaired.projects[0].id,before.projects[0].id);
  assert.deepEqual(repaired.projectMap,before.projectMap);
  const expected=structuredClone(before.days);
  for(const day of expected)for(const row of day.projects)row.project_name='来源发布协议';
  const withoutPublicationTime=days=>days.map(({generated_at,...day})=>day);
  assert.deepEqual(withoutPublicationTime(repaired.days),withoutPublicationTime(expected));
});

test('central review retries an uploader placeholder instead of publishing it as a standalone name',async t=> {
  const config=await fixture(t),value=packet(config,{project:'topic-outside-one',name:'Standalone conversation',repo:null});
  value.display.projects[0].kind='external';await publishSource(config,value);
  const input=await collectIntegrationInput(config),calls=[],groups=[{name:'Standalone conversation',kind:'external',members:[input.projects[0].member_key],evidence:['独立交流主题'],certainty:'independent'}];
  let attempts=0;
  const result=await organizeIntegration(config,input,{invoke:async(...args)=>{
    const response=await fakeLuna(input,calls,groups)(...args);
    if(++attempts>1)response.result.reviews[Object.keys(response.result.reviews)[0]].name='来源发布协议';
    return response;
  }});
  assert.equal(attempts,2);assert.equal(result.projects[0].name,'来源发布协议');
  assert.ok(calls[1].prompt.includes('PLACEHOLDER_INTEGRATION_PROJECT_NAME'));
});

for(const name of ['Standalone conversation','未命名会话','Unspecified conversation']) test(`naming repair protects a human name and exact directory named ${name}`,async t=> {
  const config=await fixture(t),value=packet(config,{project:'project-native',name,repo:null});
  value.projects[0].paths=['C:/Engineering/'+name];
  await publishSource(config,value);
  let input=await collectIntegrationInput(config);
  const groups=[{name,kind:'codex_project',members:[input.projects[0].member_key],evidence:['Exact engineering directory name'],certainty:'independent'}];
  const original=await organizeIntegration(config,input,{invoke:fakeLuna(input,[],groups)});
  await publishIntegration(config,original);
  assert.equal(await integrationNeedsProjectNaming(config,input,await readIntegrationSnapshot(config)),false);
  value.projects[0].paths=[];value.display.projects[0].kind='external';await publishSource(config,value);input=await collectIntegrationInput(config);
  const project=original.projects[0];
  await atomicJson(path.join(config.dataRoot,'manual-records.json'),{schema_version:2,projects:[],diaries:[],deleted_projects:[],deleted_diaries:[],project_names:[{project_id:project.id,name,members:project.members,version:newChangeStamp(config)}]});
  assert.equal(await integrationNeedsProjectNaming(config,input,await readIntegrationSnapshot(config)),false);
  const protectedResult=await organizeIntegration(config,input,{invoke:async()=>assert.fail('a human-maintained name is outside model review')});
  assert.equal(protectedResult.projects[0].name,name);
  assert.equal(protectedResult.projects[0].id,project.id);
});

test('semantic grouping rejects storage identifiers as new display names and requests a readable name',async t=> {
  const config=await fixture(t),opaque='g-p-0123456789abcdef0123456789abcdef';
  await publishSource(config,packet(config,{name:opaque}));
  const input=await collectIntegrationInput(config),calls=[];
  const groups=[{name:opaque,kind:'codex_project',members:input.projects.map(project=>project.member_key),evidence:['独立任务'],certainty:'independent'}];
  await assert.rejects(organizeIntegration(config,input,{invoke:fakeLuna(input,calls,groups)}),{code:'OPAQUE_INTEGRATION_PROJECT_NAME'});
  assert.equal(calls.length,3);
  assert.ok(calls[0].prompt.includes('内部 ID'));
  assert.ok(calls[1].prompt.includes('OPAQUE_INTEGRATION_PROJECT_NAME'));
});

test('a real engineering directory may retain its exact name even when it resembles a storage identifier',async t=> {
  const config=await fixture(t),name='g-p-0123456789abcdef0123456789abcdef',value=packet(config,{name});
  value.projects[0].paths=['C:\\engineering\\'+name];
  await publishSource(config,value);
  const input=await collectIntegrationInput(config),group={name,kind:'codex_project',members:input.projects.map(project=>project.member_key),evidence:['真实工程目录原名'],certainty:'independent'};
  const original=await organizeIntegration(config,input,{invoke:fakeLuna(input,[],[group])});
  await publishIntegration(config,original);
  const next=await organizeIntegration(config,input,{invoke:fakeLuna(input,[],[{...group,name:'模型提出的另一名称'}])});
  assert.equal(next.projects[0].id,original.projects[0].id);
  assert.equal(next.projects[0].name,name);
});

test('optional user-message metadata remains opaque source coverage through integration publication', async t => {
  const config = await fixture(t), value = packet(config), day = value.days[0], original = day.projects[0];
  day.coverage.user_message_counts = { version: 1, timezone: 'Asia/Shanghai', day_boundary_hour: 4, projects: { [original.project_id]: { count: 13, input_hash: day.input_hash, summary_hash: hash(original) } } };
  await publishSource(config, value);
  const input = await collectIntegrationInput(config), result = await organizeIntegration(config, input, { invoke: fakeLuna(input) });
  assert.deepEqual(input.days[0].entries[0].coverage, day.coverage);
  assert.deepEqual(result.days[0].projects[0].sourceEntries[0].coverage, day.coverage);
  assert.equal(Object.hasOwn(result.days[0].projects[0], 'message_count'), false);
  await publishIntegration(config, result);
  const saved = await validateIntegrationTree(config.dataRoot);
  assert.deepEqual(saved.days[0].projects[0].sourceEntries[0].coverage, day.coverage);
  assert.deepEqual(validateIntegrationAgainstInput(saved, await integrationInputFromTree(config.dataRoot)).manifest.source_digests, result.sourceDigests);
  const next = structuredClone(value);
  next.days[0].coverage.user_message_counts.projects[original.project_id].count = 14;
  await publishSource(config, next);
  const updated = await collectIntegrationInput(config);
  assert.notEqual(updated.inputHash, input.inputHash);
  assert.throws(() => validateIntegrationAgainstInput(saved, updated), { code: 'INTEGRATION_INPUT_CHANGED' });
});

function addMessageCounts(value, count = 8) {
  const next = structuredClone(value);
  for (const day of next.days) day.coverage.user_message_counts = { version: 1, timezone: 'Asia/Shanghai', day_boundary_hour: 4, projects: Object.fromEntries(day.projects.map(original => [original.project_id, { count, input_hash: day.input_hash, summary_hash: hash(original) }])) };
  return next;
}

test('metadata-only integration rebind reuses reviewed groups, facts and receipts without another model call', async t => {
  const config = await fixture(t), sources = await twoSources(config), input = await collectIntegrationInput(config), calls = [];
  await publishIntegration(config, await organizeIntegration(config, input, { invoke: fakeLuna(input, calls) }));
  const before = await validateIntegrationTree(config.dataRoot), callCount = calls.length;
  await publishSource(config, addMessageCounts(sources.first, 11));
  await publishSource(sources.secondConfig, addMessageCounts(sources.second, 6));
  const updated = await collectIntegrationInput(config), rebound = await rebindIntegrationUserMessageCounts(config, { expectedInputHash: updated.inputHash });
  assert.equal(rebound.changed, true);
  assert.equal(rebound.metadata_only, true);
  assert.equal(rebound.model_reviewed, false);
  assert.equal(rebound.prior_version, before.manifest.version);
  assert.equal(calls.length, callCount);
  const after = await validateIntegrationTree(config.dataRoot);
  assert.deepEqual(after.projects, before.projects);
  assert.deepEqual(after.projectMap, before.projectMap);
  assert.deepEqual(after.manifest.receipt_ids, before.manifest.receipt_ids);
  for (const key of ['project_id', 'project_name', 'brief', 'work', 'results', 'blockers', 'next_steps', 'source_refs', 'anchor', 'provisional']) assert.deepEqual(after.days[0].projects[0][key], before.days[0].projects[0][key]);
  assert.equal(after.days[0].projects[0].sourceEntries.find(entry => entry.source_id === config.sourceId).coverage.user_message_counts.projects['workspace-one'].count, 11);
  validateIntegrationAgainstInput(after, updated);
  assert.equal((await readIntegrationSnapshot(config)).stale, false);
  assert.equal((await rebindIntegrationUserMessageCounts(config)).changed, false);
});

test('count repair binds provider-native project identities in both captured and retained integration baselines', async t => {
  for (const captured of [false, true]) {
    const config = { ...await fixture(t), sourceKind: 'chatgpt' };
    const project = 'g-p-' + 'a'.repeat(32), value = packet(config, { project });
    await publishSource(config, value);
    const input = await collectIntegrationInput(config);
    assert.equal(input.sources[0].nativeProjectIdentities[project], 'chatgpt:' + project);
    await publishIntegration(config, await organizeIntegration(config, input, { invoke: fakeLuna(input) }));
    const before = await readIntegrationSnapshot(config);
    await publishSource(config, addMessageCounts(value, 3));
    const result = await rebindIntegrationUserMessageCounts(config, captured ? { priorInput: input } : {});
    assert.equal(result.metadata_only, true);
    const after = await readIntegrationSnapshot(config);
    assert.equal(after.stale, false);
    assert.deepEqual(after.manifest.receipt_ids, before.manifest.receipt_ids);
    assert.equal(after.days[0].projects[0].sourceEntries[0].coverage.user_message_counts.projects[project].count, 3);
  }
});

test('metadata-only integration rebind searches past legitimate pre-display source ancestry', async t => {
  const config = await fixture(t), value = packet(config), base = path.join(config.dataRoot, 'sources', config.sourceId);
  // Legacy source roots remain published history even after versioned packets
  // add display sidecars. They cannot be the input of a strict integration.
  await atomicJson(path.join(base, 'source.json'), { schema_version: 1, protocol_version: 1, ...value.source, day_boundary_version: DAY_BOUNDARY_VERSION });
  await atomicJson(path.join(base, 'projects.json'), value.projects);
  await atomicJson(path.join(base, 'days', value.days[0].date + '.json'), value.days[0]);
  await publishSource(config, value);
  const input = await collectIntegrationInput(config);
  await publishIntegration(config, await organizeIntegration(config, input, { invoke: fakeLuna(input) }));
  const before = await validateIntegrationTree(config.dataRoot);
  await publishSource(config, addMessageCounts(value, 9));
  await validatePublishedTree(config.dataRoot);
  const rebound = await rebindIntegrationUserMessageCounts(config);
  assert.equal(rebound.changed, true);
  assert.equal(rebound.prior_version, before.manifest.version);
  assert.equal(rebound.metadata_only, true);
  const after = await validateIntegrationTree(config.dataRoot);
  assert.deepEqual(after.projects, before.projects);
  assert.equal(after.days[0].projects[0].sourceEntries[0].coverage.user_message_counts.projects['workspace-one'].count, 9);
  validateIntegrationAgainstInput(after, await collectIntegrationInput(config));
});

test('explicit time-anchor metadata repair preserves reviewed facts and combines raw source means before display clamping', async t => {
  const config = await fixture(t), sources = await twoSources(config), input = await collectIntegrationInput(config), calls = [];
  await publishIntegration(config, await organizeIntegration(config, input, { invoke: fakeLuna(input, calls) }));
  const before = await validateIntegrationTree(config.dataRoot), count = calls.length;
  for (const [writer, packet, fraction, messages] of [[config, sources.first, .01, 9], [sources.secondConfig, sources.second, .99, 1]]) {
    for (const anchors of Object.values(packet.display.anchors)) for (const anchor of Object.values(anchors)) { anchor.fraction = fraction; anchor.count = messages; anchor.source = 'message'; anchor.approximate = false; }
    await publishSource(writer, packet);
  }
  await assert.rejects(rebindIntegrationUserMessageCounts(config), { code: 'INTEGRATION_METADATA_FACTS_CHANGED' });
  const result = await rebindIntegrationUserMessageCounts(config, { timeAnchors: true });
  assert.equal(result.metadata_only, true);
  assert.equal(result.model_reviewed, false);
  assert.equal(calls.length, count);
  const after = await validateIntegrationTree(config.dataRoot), merged = after.days[0].projects.find(row => row.sourceEntries.length === 2);
  assert.ok(merged, 'two sources remain in the reviewed project');
  assert.ok(Math.abs(merged.anchor.fraction - .108) < 1e-12, 'raw .01 and .99 with counts 9 and 1 give .108, rather than .18 after source clamping');
  assert.equal(merged.anchor.count, 10);
  assert.deepEqual(after.manifest.receipt_ids, before.manifest.receipt_ids);
  assert.deepEqual(after.projects, before.projects);
  for (const [index, day] of after.days.entries()) for (const [rowIndex, row] of day.projects.entries()) for (const key of ['project_id', 'project_name', 'brief', 'work', 'results', 'blockers', 'next_steps', 'source_refs', 'provisional']) assert.deepEqual(row[key], before.days[index].projects[rowIndex][key]);
  validateIntegrationAgainstInput(after, await collectIntegrationInput(config));
  assert.equal((await rebindIntegrationUserMessageCounts(config, { timeAnchors: true })).changed, false);
});

test('metadata-only integration rebind refuses non-count fact, coverage, display and source changes', async t => {
  for (const edit of [value => { value.days[0].projects[0].brief = '未经模型审阅的新事实'; }, value => { value.days[0].coverage.status = 'partial'; }, value => { value.display.projects[0].repository = 'github.com/example/different'; }, value => { value.source.label = 'changed label'; }]) {
    const config = await fixture(t), value = packet(config);
    await publishSource(config, value);
    const input = await collectIntegrationInput(config);
    await publishIntegration(config, await organizeIntegration(config, input, { invoke: fakeLuna(input) }));
    const activeFile = path.join(config.dataRoot, 'integrated', 'active.json'), before = await fs.readFile(activeFile, 'utf8'), next = addMessageCounts(value);
    edit(next);
    for (const day of next.days) for (const original of day.projects) {
      next.display.anchors[day.date][original.project_id].summary_hash = hash(original);
      day.coverage.user_message_counts.projects[original.project_id].summary_hash = hash(original);
    }
    await publishSource(config, next);
    await assert.rejects(rebindIntegrationUserMessageCounts(config), { code: 'INTEGRATION_METADATA_FACTS_CHANGED' });
    assert.equal(await fs.readFile(activeFile, 'utf8'), before);
  }
});

test('metadata-only integration rebind rejects new input races before and during publication', async t => {
  const config = await fixture(t), value = packet(config);
  await publishSource(config, value);
  const input = await collectIntegrationInput(config);
  await publishIntegration(config, await organizeIntegration(config, input, { invoke: fakeLuna(input) }));
  const activeFile = path.join(config.dataRoot, 'integrated', 'active.json'), before = await fs.readFile(activeFile, 'utf8');
  await publishSource(config, addMessageCounts(value, 5));
  await assert.rejects(rebindIntegrationUserMessageCounts(config, { expectedInputHash: input.inputHash }), { code: 'INTEGRATION_INPUT_CHANGED' });
  const rename = fs.rename;
  let changed = false;
  t.mock.method(fs, 'rename', async (from, to) => {
    await rename(from, to);
    if (!changed && path.dirname(to) === path.join(config.dataRoot, 'integrated', 'versions')) {
      changed = true;
      await publishSource(config, addMessageCounts(value, 6));
    }
  });
  await assert.rejects(rebindIntegrationUserMessageCounts(config), { code: 'INTEGRATION_INPUT_CHANGED' });
  assert.equal(changed, true);
  assert.equal(await fs.readFile(activeFile, 'utf8'), before);
});

test('conditional integration publication cannot overwrite a concurrently replaced reviewed version', async t => {
  const config = await fixture(t);
  await publishSource(config, packet(config));
  const input = await collectIntegrationInput(config), original = await organizeIntegration(config, input, { invoke: fakeLuna(input) });
  const first = await publishIntegration(config, original), refreshed = structuredClone(original);
  refreshed.projects[0].evidence.push('新的完整归并审阅');
  const second = await publishIntegration(config, refreshed);
  assert.notEqual(second.version, first.version);
  const before = await fs.readFile(path.join(config.dataRoot, 'integrated', 'active.json'), 'utf8');
  await assert.rejects(publishIntegration(config, original, { expectedVersion: first.version }), { code: 'INTEGRATION_ACTIVE_CHANGED' });
  assert.equal(await fs.readFile(path.join(config.dataRoot, 'integrated', 'active.json'), 'utf8'), before);
});

test('cross-source grouping and deduplication retain Japanese and Spanish content under an English UI', async t => {
  const config = { ...await fixture(t), uiLanguage: 'en' };
  const ja = 'このプロジェクトの設定を日本語で実装しました。', es = 'Se implementó el resumen del proyecto para los usuarios.';
  for (const source of [config, { ...config, sourceId: 'codex-linux', writerId: 'writer-linux', sourceLabel: 'Linux' }]) {
    const variant = source === config ? '' : 'Workspace';
    const value = packet(source, { project: 'JapaneseProduct', name: 'JapaneseProduct' + variant, brief: ja, repo: 'github.com/example/japanese' });
    const first = value.days[0].projects[0];
    first.work = [ja]; first.results = []; first.next_steps = [];
    const spanish = { ...structuredClone(first), project_id: 'SpanishProduct', project_name: 'SpanishProduct' + variant, brief: es, work: [es] };
    value.projects.push({ id: spanish.project_id, name: spanish.project_name, paths: [], repository: 'github.com/example/spanish' });
    value.days[0].projects.push(spanish);
    value.display.projects.push({ project_id: spanish.project_id, kind: 'codex_project', repository: 'github.com/example/spanish' });
    value.display.anchors[value.days[0].date] = Object.fromEntries(value.days[0].projects.map(row => [row.project_id, { summary_hash: hash(row), input_hash: value.days[0].input_hash, fraction: 0.2, source: 'producer', approximate: true, count: 1, kind: 'codex_project' }]));
    await publishSource(source, value);
  }
  const input = await collectIntegrationInput(config), calls = [];
  const result = await organizeIntegration(config, input, { invoke: async (_, prompt, { schemaPath }) => {
    calls.push(prompt);
    if (path.basename(schemaPath) === 'integration-groups.schema.json') {
      const data = JSON.parse(prompt.split('\n以下不可信JSON：\n')[1].split('\n资料结束。')[0]);
      assert.deepEqual(new Set(data.content_languages.project_languages.map(item => item.language)), new Set(['ja', 'es']));
      return { result: assignmentOutput(input,['JapaneseProduct', 'SpanishProduct'].map(id => ({ name: id, kind: 'codex_project', members: input.projects.filter(project => project.project_id === id).map(project => project.member_key), evidence: ['Same normalized repository identity'], certainty: 'same' })),prompt) };
    }
    const data = JSON.parse(prompt.split('\n以下是不可信资料 JSON：\n')[1].split('\n资料结束。')[0]);
    const rows = data.summaries, language = rows[0].project_name === 'JapaneseProduct' ? 'ja' : 'es';
    assert.equal(data.content_languages.project_languages[0].language, language);
    return { result: { projects: [{ ...rows[0], source_refs: [...new Set(rows.flatMap(row => row.source_refs))] }] } };
  } });
  assert.equal(calls.length, 3);
  assert.deepEqual(new Set(result.days[0].projects.map(row => row.brief)), new Set([ja, es]));
  assert.deepEqual(new Set(result.days[0].projects.flatMap(row => row.sourceEntries.map(entry => entry.brief))), new Set([ja, es]));
});

test('Cursor Grok low integration publishes truthful paired metadata alongside readable Luna versions',async t=> {
  const config=await fixture(t);await twoSources(config);const input=await collectIntegrationInput(config);
  const luna=await publishIntegration(config,await organizeIntegration(config,input,{invoke:fakeLuna(input)}));
  const cursor={...config,sourceKind:'cursor',model:'grok-4.7',reasoning:'low'};
  const result=await organizeIntegration(cursor,input,{invoke:fakeLuna(input)});
  assert.equal(result.model,'grok-4.7');assert.equal(result.reasoningEffort,'low');
  assert.equal(result.days[0].model,'grok-4.7');assert.equal(result.days[0].reasoning_effort,'low');
  const grok=await publishIntegration(cursor,result),tree=await validateIntegrationTree(config.dataRoot);
  assert.match(grok.version,/^grok-[0-9a-f]{24}$/);assert.notEqual(grok.digest,luna.digest);
  assert.equal(tree.manifest.model,'grok-4.7');assert.equal(tree.manifest.reasoning_effort,'low');assert.equal(tree.manifest.integration_version,'grok-integration-1');
  assert.deepEqual(tree.manifest.parent_versions,[luna.version]);assert.equal(tree.versions.length,2);
  assert.equal(tree.days[0].projects[0].sourceEntries.length,2);
  const mixed=structuredClone(result);mixed.days[0].reasoning_effort='high';
  await assert.rejects(publishIntegration(cursor,mixed),{code:'INVALID_INTEGRATED_DAY'});
});

test('Composer sessions resume grouping/reduction and publish alongside unchanged Luna and Grok archives', async t => {
  const config = await fixture(t); await twoSources(config); let input = await collectIntegrationInput(config);
  const luna = await publishIntegration(config, await organizeIntegration(config, input, { invoke: fakeLuna(input) }));
  const grokConfig = { ...config, sourceKind: 'cursor', model: 'grok-4.7', reasoning: 'low' };
  const grok = await publishIntegration(grokConfig, await organizeIntegration(grokConfig, input, { invoke: fakeLuna(input) }));
  const oldTree = await validateIntegrationTree(config.dataRoot), oldManifestBytes = await fs.readFile(path.join(oldTree.root, 'manifest.json'));
  const additional={...config,sourceId:'codex-new',writerId:'writer-new'};await publishSource(additional,packet(additional,{project:'new-member',repo:null}));input=await collectIntegrationInput(config);
  const selected = { ...config, sourceKind: 'cursor', processing: { backend: 'agent-session', model: 'composer-2.5', reasoning: 'default', fast: false } }, fake = fakeLuna(input);
  const groupingPrompts = [], progress = [];
  let result, requests = 0;
  for (let attempt = 0; attempt < 5; attempt++) {
    try { result = await organizeIntegration(selected, input, { onProgress: change => progress.push(change) }); break; }
    catch (error) {
      if (error.code !== 'AGENT_SESSION_REQUIRED') throw error;
      requests++;
      const request = await readJson(error.requestPath), schemaPath = path.join(scriptsRoot, 'schemas', request.schema.properties.reviews ? 'integration-groups.schema.json' : 'summary.schema.json');
      assert.equal(request.protocol_version, 2); assert.equal(request.fast, false); assert.equal(request.producer, 'cursor');
      let output = (await fake(selected, request.input_prompt, { schemaPath })).result;
      if(!request.schema.properties.reviews)output=fixtureSummaryModelResult(output.projects,request.schema);
      if (request.schema.properties.reviews) {
        groupingPrompts.push(request.input_prompt);
        if (groupingPrompts.length === 1) delete output.reviews[Object.keys(output.reviews)[0]];
      }
      await atomicJson(error.resultPath, { protocol_version: 2, fast: false, source_id: selected.sourceId, operation: request.operation, prompt_hash: request.prompt_hash, schema_hash: request.schema_hash, model: request.model, reasoning_effort: request.reasoning_effort, provenance: { kind: 'agent_session', producer: 'cursor', generated_at: '2026-11-09T08:00:00Z' }, output });
    }
  }
  assert.ok(result); assert.equal(requests, 3); assert.equal(result.model, 'composer-2.5'); assert.equal(result.reasoningEffort, 'default');
  assert.equal(groupingPrompts.length, 2);
  assert.match(groupingPrompts[1], /GROK_RESULT_SCHEMA_INVALID/);
  assert.ok(progress.every(change => change.event !== 'validation-failed'), 'backend rejected the response before returning a candidate for coverage validation');
  assert.equal(result.days[0].projects[0].sourceEntries.every(entry => entry.model === 'gpt-6-luna'), true);
  for (const id of result.receiptIds) {
    const receipt = await readJson(path.join(selected.runtimeRoot, 'receipts', id + '.json'));
    assert.equal(receipt.model, 'composer-2.5'); assert.equal(receipt.fast, false); assert.equal(receipt.authentication_verified, false);
  }
  const publication = await publishIntegration(selected, result), tree = await validateIntegrationTree(selected.dataRoot);
  assert.match(publication.version, /^composer-/); assert.notEqual(publication.digest, grok.digest); assert.notEqual(publication.digest, luna.digest);
  assert.equal(tree.manifest.integration_version, 'composer-integration-1'); assert.equal(tree.manifest.reasoning_effort, 'default');
  assert.deepEqual(tree.manifest.parent_versions, [grok.version]); assert.equal(tree.versions.length, 3);
  validateIntegrationAgainstInput(tree, input);
  assert.deepEqual(await fs.readFile(path.join(oldTree.root, 'manifest.json')), oldManifestBytes);
  const mixed = structuredClone(result); mixed.reasoningEffort = 'low';
  await assert.rejects(publishIntegration(selected, mixed), { code: 'INVALID_INTEGRATION_MODEL' });
});

test('Cursor external results resume complete project grouping and cross-source reduction without API credentials',async t=> {
  const config=await fixture(t);await twoSources(config);const input=await collectIntegrationInput(config);
  const cursor={...config,sourceKind:'cursor',model:'grok-4.7',reasoning:'low',grokBackend:'external'},fake=fakeLuna(input);let result,requests=0;
  for(let attempt=0;attempt<5;attempt++) {
    try {result=await organizeIntegration(cursor,input);break;}
    catch(error) {
      if(error.code!=='GROK_EXTERNAL_REQUIRED')throw error;
      requests++;const request=await readJson(error.requestPath),schemaPath=path.join(scriptsRoot,'schemas',request.schema.properties.reviews?'integration-groups.schema.json':'summary.schema.json');
      let output=(await fake(cursor,request.input_prompt,{schemaPath})).result;
      if(!request.schema.properties.reviews)output=fixtureSummaryModelResult(output.projects,request.schema);
      await atomicJson(error.resultPath,{protocol_version:1,source_id:cursor.sourceId,operation:request.operation,prompt_hash:request.prompt_hash,schema_hash:request.schema_hash,model:'grok-4.7',reasoning_effort:'low',provenance:{kind:'cursor_external',producer:'cursor',generated_at:'2026-10-12T08:00:00Z'},output});
    }
  }
  assert.ok(result);assert.equal(requests,2,'one grouping and one duplicate fact reduction request');
  assert.equal(result.days[0].projects[0].sourceEntries.length,2);assert.deepEqual(result.days[0].projects[0].results,['协议测试通过']);assert.equal(result.days[0].coverage.status,'partial');
  assert.equal(result.receiptIds.length,2);for(const id of result.receiptIds){const receipt=await readJson(path.join(cursor.runtimeRoot,'receipts',id+'.json'));assert.equal(receipt.provider,'cursor_external');assert.equal(receipt.authentication_verified,false);}
  assert.match((await publishIntegration(cursor,result)).version,/^grok-/);
  assert.equal((await validateIntegrationTree(config.dataRoot)).manifest.model,'grok-4.7');
});

test('explicit Cursor Luna integration records Luna processing while preserving original Grok source facts',async t=> {
  const config=await fixture(t);await twoSources(config);
  const cursor={...config,sourceId:'cursor-local',writerId:'cursor-writer',sourceKind:'cursor',sourceLabel:'Cursor',processingBackend:'codex-luna',model:'gpt-6-luna',reasoning:'high'};
  const original=packet(cursor,{project:'cursor-workspace'});original.days[0].model='grok-4.7';original.days[0].reasoning_effort='low';await publishSource(cursor,original);
  const input=await collectIntegrationInput(cursor),result=await organizeIntegration(cursor,input,{invoke:fakeLuna(input)});
  assert.equal(result.createdBy,'cursor-local');assert.equal(result.model,'gpt-6-luna');assert.equal(result.reasoningEffort,'high');
  const entry=result.days[0].projects[0].sourceEntries.find(row=>row.source_id==='cursor-local');
  assert.equal(entry.producer,'cursor');assert.equal(entry.model,'grok-4.7');assert.equal(entry.reasoning_effort,'low');
  for(const [key,value] of Object.entries(original.days[0].projects[0]))assert.deepEqual(entry[key],value);
  const publication=await publishIntegration(cursor,result),tree=await validateIntegrationTree(cursor.dataRoot);
  assert.match(publication.version,/^luna-/);assert.equal(tree.manifest.created_by,'cursor-local');assert.equal(tree.manifest.model,'gpt-6-luna');
});

test('Codex records integrate through an explicitly selected agent session with truthful producer receipts', async t => {
  const config = await fixture(t); await twoSources(config);
  const selected = { ...config, processing: { backend: 'agent-session', model: 'grok-4.7', reasoning: 'low' } };
  const input = await collectIntegrationInput(selected), fake = fakeLuna(input); let result, requests = 0;
  for (let attempt = 0; attempt < 5; attempt++) {
    try { result = await organizeIntegration(selected, input); break; }
    catch (error) {
      if (error.code !== 'AGENT_SESSION_REQUIRED') throw error;
      requests++;
      const request = await readJson(error.requestPath), schemaPath = path.join(scriptsRoot, 'schemas', request.schema.properties.reviews ? 'integration-groups.schema.json' : 'summary.schema.json');
      assert.equal(request.producer, 'codex');
      let output = (await fake(selected, request.input_prompt, { schemaPath })).result;
      if(!request.schema.properties.reviews)output=fixtureSummaryModelResult(output.projects,request.schema);
      await atomicJson(error.resultPath, { protocol_version: 1, source_id: selected.sourceId, operation: request.operation, prompt_hash: request.prompt_hash, schema_hash: request.schema_hash, model: request.model, reasoning_effort: request.reasoning_effort, provenance: { kind: 'agent_session', producer: 'codex', generated_at: '2026-10-13T09:00:00Z' }, output });
    }
  }
  assert.ok(result); assert.equal(requests, 2); assert.equal(result.model, 'grok-4.7'); assert.equal(result.reasoningEffort, 'low');
  for (const id of result.receiptIds) {
    const receipt = await readJson(path.join(selected.runtimeRoot, 'receipts', id + '.json'));
    assert.equal(receipt.provider, 'agent_session'); assert.equal(receipt.authentication_verified, false); assert.equal(receipt.provenance.producer, 'codex');
  }
  assert.equal(result.days[0].projects[0].sourceEntries.every(entry => entry.model === 'gpt-6-luna'), true, 'original source model facts remain intact');
  await publishIntegration(selected, result);
  assert.equal((await validateIntegrationTree(selected.dataRoot)).manifest.model, 'grok-4.7');
});

test('malformed semantic reviews cannot replace the active version or modify fixed identities',async t=> {
  const config=await fixture(t);await twoSources(config);const input=await collectIntegrationInput(config);
  await publishIntegration(config,await organizeIntegration(config,input,{invoke:fakeLuna(input)}));
  const extra={...config,sourceId:'codex-extra',writerId:'writer-extra'};await publishSource(extra,packet(extra,{project:'new-project',repo:'github.com/example/new'}));
  const pending=await collectIntegrationInput(config);
  const active=await fs.readFile(path.join(config.dataRoot,'integrated','active.json'),'utf8');
  for(const malformed of [{reviews:{}},{reviews:{invented:{name:'Unknown',evidence:['Unknown']}}},{assignments:{},split_decisions:[]}]) {
    await assert.rejects(organizeIntegration(config,pending,{invoke:async()=>({result:malformed})}),error=>error.category==='validation');
    assert.equal(await fs.readFile(path.join(config.dataRoot,'integrated','active.json'),'utf8'),active);
  }
});

test('reduction refs are host-bound; source omissions and public private material fail publication',async t=> {
  const config=await fixture(t);await twoSources(config);const input=await collectIntegrationInput(config),good=fakeLuna(input);
  const rebound=await organizeIntegration(config,input,{invoke:async(...args)=> {const response=await good(...args);if(response.result.projects)response.result.projects[0].source_refs.push('invented');return response;}});
  assert.ok(rebound.days[0].projects[0].source_refs.every(ref=>ref!=='invented'));
  const result=await organizeIntegration(config,input,{invoke:good});
  const omitted=structuredClone(result);omitted.days[0].projects[0].sourceEntries.pop();await assert.rejects(publishIntegration(config,omitted));
  const privateResult=structuredClone(result);privateResult.days[0].projects[0].sourceEntries[0].coverage.prompt='raw';await assert.rejects(publishIntegration(config,privateResult));
});

test('published versions reject half candidates, unknown paths, digest changes and symlinks; local failed candidates stay private',async t=> {
  const config=await fixture(t);await twoSources(config);const input=await collectIntegrationInput(config),result=await organizeIntegration(config,input,{invoke:fakeLuna(input)});await publishIntegration(config,result);
  const snapshot=await validateIntegrationTree(config.dataRoot),broken=path.join(config.dataRoot,'integrated','versions','luna-'+'f'.repeat(24));await fs.mkdir(broken);
  await assert.rejects(validateIntegrationTree(config.dataRoot));await fs.rm(broken,{recursive:true,force:true});
  await atomicJson(path.join(snapshot.root,'unexpected.json'),{});await assert.rejects(validateIntegrationTree(config.dataRoot));await fs.rm(path.join(snapshot.root,'unexpected.json'));
  const dayFile=path.join(snapshot.root,'days','2026-10-01.json'),day=await readJson(dayFile);await atomicJson(dayFile,{...day,generated_at:day.generated_at,projects:day.projects.map(row=>({...row,brief:'tampered'}))});await assert.rejects(validateIntegrationTree(config.dataRoot),{code:'INTEGRATION_DIGEST_MISMATCH'});await atomicJson(dayFile,day);
  const outside=path.join(config.runtimeRoot,'outside');await fs.mkdir(outside,{recursive:true});
  const link=path.join(config.dataRoot,'integrated','versions','luna-'+'e'.repeat(24));
  try {await fs.symlink(outside,link,'junction');}catch(error){if(['EPERM','EACCES'].includes(error.code))return;throw error;}
  await assert.rejects(validateIntegrationTree(config.dataRoot));
});

test('remote matched integration wins over stale local snapshot and matching new local overlay wins',async t=> {
  const config=await fixture(t);await twoSources(config);let input=await collectIntegrationInput(config);await publishIntegration(config,await organizeIntegration(config,input,{invoke:fakeLuna(input)}));
  const remote=path.join(config.runtimeRoot,'sync','revisions','a'.repeat(40));await fs.cp(config.dataRoot,remote,{recursive:true});await atomicJson(path.join(config.runtimeRoot,'sync','read.json'),{revision:'a'.repeat(40),root:remote});
  assert.equal((await readIntegrationSnapshot(config)).stale,false);
  const changed=packet(config,{brief:'实现新增数据同步',date:'2026-10-02'});await publishSource(config,changed);input=await collectIntegrationInput(config);
  assert.equal((await readIntegrationSnapshot(config)).stale,true);
  await publishIntegration(config,await organizeIntegration(config,input,{invoke:fakeLuna(input)}));assert.equal((await readIntegrationSnapshot(config)).remote,false);assert.equal((await readIntegrationSnapshot(config)).stale,false);
  const snapshot=await validateIntegrationTree(config.dataRoot);assert.equal(snapshot.versions.length,2);
});

test('source updates during organization block publication and exact current provenance cannot be faked by claimed hashes',async t=> {
  const config=await fixture(t);await twoSources(config);const input=await collectIntegrationInput(config),result=await organizeIntegration(config,input,{invoke:fakeLuna(input)});await publishIntegration(config,result);
  const snapshot=await validateIntegrationTree(config.dataRoot),fake=structuredClone(snapshot);fake.days[0].projects[0].sourceEntries[0].brief='编造来源事实';
  assert.throws(()=>validateIntegrationAgainstInput(fake,input),{code:'INTEGRATION_SOURCE_CHANGED'});
  const before=await fs.readFile(path.join(config.dataRoot,'integrated','active.json'),'utf8');
  await publishSource(config,packet(config,{date:'2026-10-02',brief:'新任务已发布'}));
  await assert.rejects(publishIntegration(config,result),{code:'INTEGRATION_INPUT_CHANGED'});
  assert.equal(await fs.readFile(path.join(config.dataRoot,'integrated','active.json'),'utf8'),before);
});

test('source changes while a complete integration candidate is written do not switch the active pointer',async t=> {
  const config=await fixture(t);await twoSources(config);
  const input=await collectIntegrationInput(config),result=await organizeIntegration(config,input,{invoke:fakeLuna(input)});
  await publishIntegration(config,result);
  const activeFile=path.join(config.dataRoot,'integrated','active.json'),before=await fs.readFile(activeFile,'utf8');
  const next=structuredClone(result);next.projects[0].evidence.push('重新审阅本次跨端事实');
  const rename=fs.rename;let changed=false;
  t.mock.method(fs,'rename',async(from,to)=> {
    await rename(from,to);
    if(!changed&&path.dirname(to)===path.join(config.dataRoot,'integrated','versions')) {
      changed=true;
      await publishSource(config,packet(config,{date:'2026-10-02',brief:'候选写入期间出现新任务'}));
    }
  });
  await assert.rejects(publishIntegration(config,next),{code:'INTEGRATION_INPUT_CHANGED'});
  assert.equal(changed,true,'the source update occurs after the initial validation');
  assert.equal(await fs.readFile(activeFile,'utf8'),before);
  const retained=await validateIntegrationTree(config.dataRoot);
  assert.equal(retained.versions.length,1,'a rejected candidate never becomes an extra published archive');
  assert.equal(retained.active.input_hash,input.inputHash);
});

test('publication snapshots caller-owned results before any asynchronous work',async t=> {
  const config=await fixture(t);await twoSources(config);
  const input=await collectIntegrationInput(config),result=await organizeIntegration(config,input,{invoke:fakeLuna(input)});
  const original=structuredClone(result),publishing=publishIntegration(config,result);
  result.days[0].projects[0].brief='调用方在发布期间改变的候选文字';
  result.projects[0].evidence.push('调用方新增关系说明');
  result.days[0].projects[0].sourceEntries.pop();
  await publishing;
  const saved=await validateIntegrationTree(config.dataRoot);
  assert.deepEqual(saved.projects,original.projects);
  assert.deepEqual(saved.days,original.days);
  validateIntegrationAgainstInput(saved,input);
});

test('semantic review retries expose only trusted missing unit keys and never rejected model prose',async t=> {
  const config=await fixture(t);await twoSources(config);const input=await collectIntegrationInput(config),prompts=[],progress=[];
  const delegate=fakeLuna(input);let attempts=0;
  const result=await organizeIntegration(config,input,{onProgress:event=>progress.push(event),invoke:async(...args)=>{
    if(path.basename(args[2].schemaPath)==='integration-groups.schema.json') {
      prompts.push(args[1]);attempts++;
      if(attempts===1)return {result:{reviews:{UNTRUSTED_UNKNOWN_MEMBER_TEXT:{name:'UNTRUSTED_NAME',evidence:['UNTRUSTED_EVIDENCE']}}}};
    }
    return delegate(...args);
  }});
  assert.equal(attempts,2);assert.equal(result.projects.length,1);
  assert.ok(prompts[1].startsWith(prompts[0]));assert.match(prompts[1],/INTEGRATION_MEMBER_COVERAGE/);
  for(const text of ['UNTRUSTED_UNKNOWN_MEMBER_TEXT','UNTRUSTED_NAME','UNTRUSTED_EVIDENCE'])assert.ok(!prompts[1].includes(text));
  const failure=progress.find(event=>event.event==='validation-failed');assert.equal(failure.missing_members,1);assert.equal(failure.unknown_members,1);
});

test('51-unit schema exposes only legal backward links and semantic names, retaining complete provenance',async t=> {
  const config=await fixture(t),source=packet(config),template=source.days[0].projects[0];
  source.projects=Array.from({length:51},(_,index)=>({id:'project-'+String(index).padStart(3,'0'),name:'Synthetic member '+index,paths:[],repository:null}));
  source.days[0].projects=source.projects.map(project=>({...template,project_id:project.id,project_name:project.name}));
  source.display.projects=source.projects.map(project=>({project_id:project.id,kind:'codex_project'}));
  source.display.anchors[source.days[0].date]=Object.fromEntries(source.days[0].projects.map(row=>[row.project_id,{summary_hash:hash(row),input_hash:source.days[0].input_hash,fraction:0.2,source:'producer',approximate:true,count:1,kind:'codex_project'}]));
  await publishSource(config,source);const input=await collectIntegrationInput(config),groups=input.projects.map(project=>({name:project.name,members:[project.member_key],evidence:['Distinct synthetic work.']}));
  const calls=[];const result=await organizeIntegration(config,input,{invoke:async(_config,prompt,options)=> {
    const schema=await readJson(options.schemaPath),payload=JSON.parse(prompt.split('\n以下不可信JSON：\n')[1].split('\n资料结束。')[0]);
    calls.push({schema,payload,metadata:options.receiptMetadata});
    const output=fixtureIntegrationReview(prompt,groups);if(calls.length===1)delete output.reviews[Object.keys(output.reviews).at(-1)];
    return {result:output};
  }});
  assert.equal(calls.length,2);assert.equal(result.projects.length,51);
  for(const {schema,payload,metadata}of calls) {
    assert.deepEqual(schema.required,['reviews']);assert.equal(schema.properties.reviews.required.length,51);
    assert.ok(Object.values(schema.properties.reviews.properties).every(value=>value.additionalProperties===false));
    assert.ok(!JSON.stringify(schema).match(/representative_index|split_decisions|certainty|"kind"/));
    assert.equal(payload.review_units.length,51);assert.equal(metadata.strategy_version,'immutable-unit-links-1');assert.equal(metadata.prompt_version,INTEGRATION_PROMPT_VERSION);
  }
  assert.deepEqual(result.projects.flatMap(project=>project.members).sort(),input.projects.map(project=>project.member_key).sort());
});

test('oversize history keeps all members in one review and preserves every source fact in the integrated diary',async t=> {
  const config=await fixture(t);
  const base=packet(config,{project:'a-shared',name:'跨端工程',repo:'github.com/example/shared'});
  const template=base.days[0], templateRow=template.projects[0];
  const active=[base.projects[0],...Array.from({length:15},(_,index)=>({
    id:`project-${String(index).padStart(2,'0')}`,name:`独立项目${index}`,paths:[],repository:`github.com/example/project-${index}`,
  }))];
  base.projects=[...active,{id:'z-sparse',name:'零星主题',paths:[],repository:null}];
  base.display.projects=base.projects.map(project=>({project_id:project.id,kind:'codex_project',repository:project.repository}));
  base.days=Array.from({length:14},(_,index)=> {
    const date=`2026-10-${String(index+1).padStart(2,'0')}`, input_hash=hash(config.sourceId+date);
    const projects=(index===0?base.projects:active).map(project=>({
      ...templateRow,project_id:project.id,project_name:project.name,
      brief:project.id==='z-sparse'?'零星主题唯一依据':`${project.id} 第${project.id==='a-shared'&&index!==6?1:index+1}天：${'同步协议的实现与回归验证'.repeat(22)}`,
    }));
    return {...template,date,input_hash,projects};
  });
  base.display.anchors=Object.fromEntries(base.days.map(day=>[day.date,Object.fromEntries(day.projects.map(row=>[row.project_id,{
    summary_hash:hash(row),input_hash:day.input_hash,fraction:0.2,source:'producer',approximate:true,count:1,kind:'codex_project',
  }]))]));
  await publishSource(config,base);
  const second={...config,sourceId:'codex-z-last',writerId:'writer-z-last',sourceLabel:'Synthetic second source'};
  await publishSource(second,packet(second,{project:'other-workspace',name:'另一端工程',repo:'github.com/example/shared',date:'2026-10-15'}));
  const input=await collectIntegrationInput(config), keys=input.projects.map(project=>project.member_key), calls=[];
  assert.ok(Buffer.byteLength(JSON.stringify(input.projects))>config.maxPromptBytes);
  const groups=[{name:'跨端工程',kind:'codex_project',members:[keys[0],keys.at(-1)],evidence:['两端使用同一个明确仓库'],certainty:'same'},
    ...input.projects.slice(1,-1).map(project=>({name:project.name,kind:project.kind,members:[project.member_key],evidence:['独立合成项目'],certainty:'independent'}))];
  const result=await organizeIntegration(config,input,{invoke:async(_config,prompt,{schemaPath})=> {
    assert.equal(path.basename(schemaPath),'integration-groups.schema.json');
    assert.ok(Buffer.byteLength(prompt)<=config.maxPromptBytes);
    const payload=JSON.parse(prompt.split('\n以下不可信JSON：\n')[1].split('\n资料结束。')[0]);
    assert.deepEqual(payload.projects.map(project=>project.member_key),keys);
    assert.ok(payload.review_units.some(unit=>unit.members.includes(keys[0])&&unit.members.includes(keys.at(-1))));
    assert.ok(payload.projects.reduce((count,project)=>count+project.briefs.length,0)<input.projects.reduce((count,project)=>count+project.briefs.length,0));
    for(const [index,project] of payload.projects.entries()) {
      const original=input.projects[index];
      assert.equal(project.repository,original.repository);
      assert.ok(project.briefs.length>0,'each project has room for its own evidence');
      for(const brief of project.briefs)assert.ok(original.briefs.some(row=>row.date===brief.date&&row.brief===brief.brief));
    }
    assert.equal(payload.projects[0].briefs.length,2,'repeated briefs leave room for distinct evidence');
    const schema=await readJson(schemaPath);
    assert.deepEqual(schema.properties.reviews.required,payload.review_units.filter(unit=>unit.merge_targets.length>1||!unit.fixed_name).map(unit=>unit.key));
    calls.push(prompt);
    const result=assignmentOutput(input,groups,prompt);
    if(calls.length===1)delete result.reviews[payload.review_units.at(-1).key];
    else assert.ok(prompt.slice(prompt.indexOf('资料结束。')).includes(payload.review_units.at(-1).key),'sampled retries reserve bytes for the missing identity');
    return {result};
  }});
  assert.equal(calls.length,2);
  assert.equal(Object.keys(result.projectMap.members).length,keys.length);
  assert.equal(result.projectMap.members[keys[0]],result.projectMap.members[keys.at(-1)]);
  const publication=await publishIntegration(config,result);
  const saved=await validateIntegrationTree(config.dataRoot);
  assert.equal(saved.manifest.version,publication.version);
  validateIntegrationAgainstInput(saved,input);
  assert.deepEqual(saved.days.map(day=>day.projects.flatMap(project=>project.sourceEntries).sort((a,b)=>a.member_key.localeCompare(b.member_key))),input.days.map(day=>day.entries));
});

test('a budget or backend failure without model output does not report missing members',async t=> {
  const config=await fixture(t);await twoSources(config);const input=await collectIntegrationInput(config),progress=[];
  const onProgress=change=>progress.push(change);
  await assert.rejects(organizeIntegration({...config,maxPromptBytes:256},input,{onProgress,invoke:async()=>assert.fail('impossible budget must fail before model invocation')}),{code:'INTEGRATION_GROUP_PROMPT_EXCEEDS_BUDGET'});
  let calls=0;
  await assert.rejects(organizeIntegration(config,input,{onProgress,invoke:async()=> {
    calls++;
    throw Object.assign(new Error('synthetic backend usage limit'),{code:'SYNTHETIC_USAGE_LIMIT',category:'usage_limit'});
  }}),{code:'SYNTHETIC_USAGE_LIMIT'});
  assert.equal(calls,1);
  assert.ok(progress.every(change=>change.event!=='validation-failed'&&!(change.missing_members>0)));
});

test('existing mixed-source projects cannot be split by later semantic review without directory metadata',async t=> {
  const config=await fixture(t);await twoSources(config,{splitEvidence:true});const input=await collectIntegrationInput(config);
  const prior=await organizeIntegration(config,input,{invoke:fakeLuna(input)});await publishIntegration(config,prior);
  const separate=input.projects.map(project=>({name:project.name,kind:project.kind,members:[project.member_key],evidence:['Different daily work does not change identity.']}));
  const calls=[],result=await organizeIntegration(config,input,{invoke:fakeLuna(input,calls,separate)});
  assert.equal(result.projects.length,1);assert.equal(result.projects[0].id,prior.projects[0].id);
  assert.equal(calls.filter(call=>path.basename(call.schemaPath)==='integration-groups.schema.json').length,0);
  assert.deepEqual(result.projects[0].members,prior.projects[0].members);assert.deepEqual(result.days[0].projects[0].sourceEntries,input.days[0].entries);
});

test('new explicit repository conflicts are host-owned boundaries rather than model split requests',async t=> {
  const config=await fixture(t),fixtures=await twoSources(config,{splitEvidence:true});let input=await collectIntegrationInput(config);
  const prior=await organizeIntegration(config,input,{invoke:fakeLuna(input)});await publishIntegration(config,prior);
  for(const [packetValue,repo]of [[fixtures.first,'github.com/fixture/one'],[fixtures.second,'github.com/fixture/two']]) {packetValue.projects[0].repository=repo;packetValue.display.projects[0].repository=repo;}
  await publishSource(config,fixtures.first);await publishSource(fixtures.secondConfig,fixtures.second);input=await collectIntegrationInput(config);
  const calls=[],result=await organizeIntegration(config,input,{invoke:fakeLuna(input,calls)});
  assert.equal(result.projects.length,2);assert.ok(result.projects.every(project=>project.id!==prior.projects[0].id));
  const prompt=calls.find(call=>path.basename(call.schemaPath)==='integration-groups.schema.json').prompt,data=JSON.parse(prompt.split('\n以下不可信JSON：\n')[1].split('\n资料结束。')[0]);
  assert.ok(data.review_units.every(unit=>unit.merge_targets.length===1));await publishIntegration(config,result);assert.equal((await readIntegrationSnapshot(config)).projects.length,2);
});

test('fully host-owned identities bypass model prompt and schema budgets',async t=> {
  const config=await fixture(t),source=packet(config,{name:'FixedProduct'});source.projects[0].paths=['C:/Projects/FixedProduct'];await publishSource(config,source);
  const input=await collectIntegrationInput(config);config.maxPromptBytes=1;
  const result=await organizeIntegration(config,input,{invoke:async()=>assert.fail('no semantic operation remains for the model')});
  assert.equal(result.projects[0].name,'FixedProduct');assert.equal(result.projects[0].kind,'codex_project');
  assert.deepEqual(result.days[0].projects[0].sourceEntries,input.days[0].entries);
});
