import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { hash, atomicJson, readJson } from '../core/common.mjs';
import { publishSource } from '../core/source-packet.mjs';
import { collectIntegrationInput, integrationInputFromTree, organizeIntegration, publishIntegration, readIntegrationSnapshot, rebindIntegrationMetadata, validateIntegrationTree, validateIntegrationAgainstInput } from '../core/integration.mjs';
import { projectIdentityGroups } from '../core/project-identity.mjs';
import { detailFields, seedItemSources, validateItemSources, exactItemSources } from '../core/item-sources.mjs';
import { reduceSummaryRows } from '../core/summarizer.mjs';
import { newChangeStamp } from '../core/preferences.mjs';
import { userDataPath } from '../core/data-layout.mjs';
import { recordsFixture } from './helpers/records-remote.mjs';
import { packet } from './helpers/onboarding-repository.mjs';
import { fixtureIntegrationReview } from './helpers/integration-review.mjs';

const native = '01234567-89ab-4cde-8fab-0123456789ab';
function sourcePacket(config, { binding, work = 'Original fixture task', nativeId = native } = {}) {
  const value = packet(config); value.projects[0].name = 'AIdiary'; value.projects[0].codex_project_id = nativeId;
  value.days[0].projects[0].project_name = 'AIdiary'; value.days[0].projects[0].work = [work]; value.days[0].input_hash = hash([config.sourceId, work]);
  value.display.projects[0].kind = 'codex_project'; value.display.projects[0].codex_project_id = nativeId;
  value.display.anchors[value.days[0].date][value.projects[0].id].summary_hash = hash(value.days[0].projects[0]);
  value.display.anchors[value.days[0].date][value.projects[0].id].input_hash = value.days[0].input_hash;
  if (binding) value.source.source_binding = binding;
  return value;
}
const intendedGroups = (input, together, name = 'AIdiary') => (together ? [input.projects] : input.projects.map(project => [project])).map(projects => ({ members: projects.map(project => project.member_key), name, evidence: ['Verified fixture native identity.'] }));
function model(input, { together = true, name, calls = [], invalidSource = false } = {}) {
  return async (_config, prompt, { schemaPath }) => {
    calls.push(path.basename(schemaPath));
    if (path.basename(schemaPath).startsWith('integration-groups')) return { result:fixtureIntegrationReview(prompt,intendedGroups(input,together,name)) };
    if (path.basename(schemaPath)==='integration-name-review.schema.json') return { result:{reviews:[]} };
    assert.equal(path.basename(schemaPath),'integration-summary.schema.json');
    assert.ok(prompt.includes('不得默认整组来源并集')); assert.ok(prompt.includes('正文不要加设备'));
    const material = JSON.parse(prompt.split('以下是不可信资料 JSON：\n')[1].split('\n资料结束。')[0]), rows = material.summaries;
    const members = rows.flatMap(row=>row.item_sources.brief[0]), row={...rows[0],brief:'Reviewed combined fixture facts.',work:['Rephrased first source detail','Rephrased second source detail'],results:[],blockers:[],next_steps:[],source_refs:[...new Set(rows.flatMap(row=>row.source_refs))]};
    row.item_sources={brief:[[...new Set(members)]],work:[[invalidSource?'other-source/not-in-input':members[0]],[members.at(-1)]],results:[],blockers:[],next_steps:[]};
    return {result:{projects:[row]}};
  };
}
async function pair(t, { binding = true } = {}) {
  const config=await recordsFixture(t,'item-source'),old={...config,sourceId:'old-codex',writerId:'old-writer'},current={...config,sourceId:'new-codex',writerId:'new-writer'};
  await atomicJson(path.join(config.dataRoot,'published','protocol.json'),{schema_version:2,application:'vibedays',epoch:1,maintenance:{active:false}});
  await publishSource(old,sourcePacket(old));
  await publishSource(current,sourcePacket(current,{binding:binding?{source_id:old.sourceId,writer_id:old.writerId}:undefined,work:'Second source fixture task'}));
  return {config,old,current,input:await collectIntegrationInput(config)};
}

test('a shared writer-verified native bridge joins sources on a frontend without any local source profiles',async t=>{
  const {config,input}=await pair(t);
  assert.equal(input.projects[0].codex_project_id,native);assert.equal(input.projects[1].codex_project_id,native);
  assert.equal(input.projects[0].native_scope,input.projects[1].native_scope);
  assert.deepEqual(projectIdentityGroups(input.projects),[input.projects.map(row=>row.member_key).sort()]);
  const another=await integrationInputFromTree(config.dataRoot);
  assert.deepEqual(projectIdentityGroups(another.projects),projectIdentityGroups(input.projects));
});

test('same names and native IDs on unrelated source scopes do not force a merge',async t=>{
  const {input}=await pair(t,{binding:false});assert.deepEqual(projectIdentityGroups(input.projects),[]);
  const conflicting=structuredClone(input.projects);conflicting[1].native_scope=conflicting[0].native_scope;conflicting[0].repository='github.com/fixture/one';conflicting[1].repository='github.com/fixture/two';
  assert.deepEqual(projectIdentityGroups(conflicting),[]);
});

test('a declared bridge cannot claim a different published writer',async t=>{
  const {config,current,old}=await pair(t);
  await publishSource(current,sourcePacket(current,{binding:{source_id:old.sourceId,writer_id:'wrong-writer'},work:'New fixture input'}));
  await assert.rejects(collectIntegrationInput(config),{code:'SOURCE_BINDING_CONFLICT'});
});

test('newly joined native source keeps the existing canonical ID and readable name and publishes per-item rewritten provenance',async t=>{
  const config=await recordsFixture(t,'canonical-native'),old={...config,sourceId:'old-codex',writerId:'old-writer'},current={...config,sourceId:'new-codex',writerId:'new-writer'};
  await atomicJson(path.join(config.dataRoot,'published','protocol.json'),{schema_version:2,application:'vibedays',epoch:1,maintenance:{active:false}});
  await publishSource(old,sourcePacket(old));let input=await collectIntegrationInput(config);
  const initial=await organizeIntegration(config,input,{invoke:model(input)});await publishIntegration(config,initial);
  const id=initial.projects[0].id;
  await publishSource(current,sourcePacket(current,{binding:{source_id:old.sourceId,writer_id:old.writerId},work:'Second source fixture task'}));input=await collectIntegrationInput(config);
  const result=await organizeIntegration(config,input,{invoke:model(input,{name:'AIdiary-Codex'})});
  assert.equal(result.projects.length,1);assert.equal(result.projects[0].id,id);assert.equal(result.projects[0].name,'AIdiary');
  const row=result.days[0].projects[0];assert.equal(row.work[0],'Rephrased first source detail');
  assert.deepEqual(row.item_sources.work,[[input.projects[0].member_key],[input.projects[1].member_key]]);
  assert.equal(row.work.some(value=>value.includes('(codex)')),false);
  await publishIntegration(config,result);const snapshot=await readIntegrationSnapshot(config);validateIntegrationAgainstInput(snapshot,input);
  assert.deepEqual(snapshot.days[0].projects[0].item_sources,row.item_sources);
});

test('coverage-only rebinding cannot preserve an old split after shared native identity appears',async t=>{
  const {config,current,old,input}=await pair(t,{binding:false});
  const initial=await organizeIntegration(config,input,{invoke:model(input,{together:false})});await publishIntegration(config,initial);
  await publishSource(current,sourcePacket(current,{binding:{source_id:old.sourceId,writer_id:old.writerId},work:'Second source fixture task'}));
  const updated=await collectIntegrationInput(config);
  assert.equal(await rebindIntegrationMetadata(config,updated),null);
});

test('a native continuation joins the protected canonical identity without overwriting its human name',async t=>{
  const config=await recordsFixture(t,'protected-native'),old={...config,sourceId:'old-codex',writerId:'old-writer'},current={...config,sourceId:'new-codex',writerId:'new-writer'};
  await atomicJson(path.join(config.dataRoot,'published','protocol.json'),{schema_version:2,application:'vibedays',epoch:1,maintenance:{active:false}});
  await publishSource(old,sourcePacket(old));let input=await collectIntegrationInput(config);
  const initial=await organizeIntegration(config,input,{invoke:model(input)});await publishIntegration(config,initial);const id=initial.projects[0].id;
  const file=userDataPath(config,'manual-records.json');await atomicJson(file,{schema_version:2,projects:[],project_names:[{project_id:id,name:'Human maintained name',members:initial.projects[0].members,version:newChangeStamp(config,[]),maintenance:{actor:'user',fields:['name'],operation:'rename'}}],diaries:[],deleted_projects:[],deleted_diaries:[]});
  const original=await fs.readFile(file,'utf8');
  await publishSource(current,sourcePacket(current,{binding:{source_id:old.sourceId,writer_id:old.writerId},work:'Second source fixture task'}));input=await collectIntegrationInput(config);
  const result=await organizeIntegration(config,input,{invoke:model(input)});assert.equal(result.projects.length,1);assert.equal(result.projects[0].id,id);assert.equal(result.projects[0].name,'AIdiary');
  await publishIntegration(config,result);assert.equal(await fs.readFile(file,'utf8'),original);
});

test('new attribution schema does not rerun unchanged accepted history or invent old paraphrase sources',async t=>{
  const {config,current,old,input}=await pair(t), firstModel=model(input);
  const initial=await organizeIntegration(config,input,{invoke:async(...args)=>{const result=await firstModel(...args);if(result.result.projects)delete result.result.projects[0].item_sources;return result;}});
  assert.equal(initial.days[0].projects[0].item_sources,undefined);await publishIntegration(config,initial);
  const fresh=sourcePacket(current,{binding:{source_id:old.sourceId,writer_id:old.writerId},work:'New day source fact'}),day=fresh.days[0],date='2026-11-22';
  fresh.display.anchors={[date]:fresh.display.anchors[day.date]};day.date=date;await publishSource(current,fresh);
  const updated=await collectIntegrationInput(config),calls=[],next=await organizeIntegration(config,updated,{invoke:model(updated,{calls})});
  assert.deepEqual(next.days.find(day=>day.date===initial.days[0].date).projects,initial.days[0].projects);
  assert.equal(calls.filter(name=>name==='integration-summary.schema.json').length,0,'unchanged old facts keep their accepted evidence instead of rerunning reduction');
  assert.ok(next.days.find(day=>day.date===date).projects[0].item_sources);
});

test('invalid per-item model members never replace the accepted integrated version',async t=>{
  const {config,input}=await pair(t),result=await organizeIntegration(config,input,{invoke:model(input)});await publishIntegration(config,result);
  const before=await readJson(path.join(config.dataRoot,'published','integrated','active.json'));
  const invalid=structuredClone(result);invalid.days[0].projects[0].item_sources.work[0]=['unseen-source/project-one'];
  await assert.rejects(publishIntegration(config,invalid),{code:'INVALID_ITEM_SOURCES'});
  assert.deepEqual(await readJson(path.join(config.dataRoot,'published','integrated','active.json')),before);
});

test('closing an old source day preserves accepted facts and item attribution without another reduction',async t=>{
  const {config,current,old}=await pair(t),value=sourcePacket(current,{binding:{source_id:old.sourceId,writer_id:old.writerId},work:'Second source fixture task'});
  value.days[0].provisional=true;await publishSource(current,value);let input=await collectIntegrationInput(config);
  const initial=await organizeIntegration(config,input,{invoke:model(input)});await publishIntegration(config,initial);assert.equal(initial.days[0].projects[0].provisional,true);
  value.days[0].provisional=false;await publishSource(current,value);input=await collectIntegrationInput(config);const calls=[],next=await organizeIntegration(config,input,{invoke:model(input,{calls})}),row=next.days[0].projects[0];
  assert.equal(calls.filter(name=>name==='integration-summary.schema.json').length,0);
  for(const field of ['brief','work','results','blockers','next_steps','item_sources'])assert.deepEqual(row[field],initial.days[0].projects[0][field]);
  assert.equal(row.provisional,false);assert.equal(row.sourceEntries.some(entry=>entry.provisional),false);
  for(const entry of row.sourceEntries){const before=initial.days[0].projects[0].sourceEntries.find(old=>old.member_key===entry.member_key);for(const field of ['model','reasoning_effort','generated_at'])assert.equal(entry[field],before[field]);}
  await publishIntegration(config,next);validateIntegrationAgainstInput(await readIntegrationSnapshot(config),input);
});

test('program coverage and anchor updates rebuild metadata while preserving accepted facts without reduction',async t=>{
  const {config,current,old,input}=await pair(t),initial=await organizeIntegration(config,input,{invoke:model(input)});await publishIntegration(config,initial);
  const value=sourcePacket(current,{binding:{source_id:old.sourceId,writer_id:old.writerId},work:'Second source fixture task'}),date=value.days[0].date;
  value.days[0].coverage={status:'partial',errors:['Synthetic deferred coverage']};value.display.anchors[date]['project-one'].fraction=.9;value.display.anchors[date]['project-one'].count=3;
  await publishSource(current,value);const updated=await collectIntegrationInput(config),calls=[],next=await organizeIntegration(config,updated,{invoke:model(updated,{calls})}),row=next.days[0].projects[0],before=initial.days[0].projects[0];
  assert.equal(calls.filter(name=>name==='integration-summary.schema.json').length,0);for(const field of ['brief','work','results','blockers','next_steps','item_sources'])assert.deepEqual(row[field],before[field]);
  assert.equal(row.coverage.status,'partial');assert.notDeepEqual(row.anchor,before.anchor);assert.equal(row.sourceEntries.find(e=>e.source_id===current.sourceId).anchor.count,3);
  await publishIntegration(config,next);validateIntegrationAgainstInput(await readIntegrationSnapshot(config),updated);
});

for(const changed of ['work','generated_at'])test(`a source ${changed} change cannot use direct accepted-row reuse`,async t=>{
  const {config,current,old,input}=await pair(t),initial=await organizeIntegration(config,input,{invoke:model(input)});await publishIntegration(config,initial);
  const value=sourcePacket(current,{binding:{source_id:old.sourceId,writer_id:old.writerId},work:changed==='work'?'A new genuine source fact':'Second source fixture task'});
  if(changed==='generated_at')value.days[0].generated_at='2026-11-22T08:00:00Z';
  await publishSource(current,value);const updated=await collectIntegrationInput(config),calls=[],progress=[],next=await organizeIntegration(config,updated,{invoke:model(updated,{calls}),onProgress:event=>progress.push(event)});
  assert.ok(progress.some(event=>event.phase==='integrating-day'&&event.sources===2),'changed facts or producer claims enter the ordinary validated reduction path');
  if(changed==='work')assert.equal(calls.filter(name=>name==='integration-summary.schema.json').length,1);
  else assert.equal(next.days[0].projects[0].sourceEntries.find(entry=>entry.source_id===current.sourceId).generated_at,value.days[0].generated_at);
});

test('item maps reject nonexistent, empty, duplicated or misaligned attribution and never invent a union for legacy paraphrases',()=>{
  const fact={brief:'Summary',work:['First item'],results:[],blockers:[],next_steps:[]},allowed=new Set(['old-codex/project-one']);
  const row={...fact,item_sources:seedItemSources(fact,'old-codex/project-one')};validateItemSources(row,allowed,{brief:true});
  for(const keys of [[],['unknown/project-one'],['old-codex/project-one','old-codex/project-one']])assert.throws(()=>validateItemSources({...row,item_sources:{...row.item_sources,work:[keys]}},allowed),{code:'INVALID_ITEM_SOURCES'});
  assert.throws(()=>validateItemSources({...row,item_sources:{...row.item_sources,work:[]}},allowed),{code:'INVALID_ITEM_SOURCES'});
  const entry={...fact,member_key:'old-codex/project-one'};assert.equal(exactItemSources({...fact,work:['A paraphrase without literal evidence']},[entry]),null);
});

test('integration-only reducer keeps source maps through bounded fragments and exact cache reuse',async t=>{
  const config={...await recordsFixture(t,'attribution-chunks'),maxPromptBytes:24576,retryDelayMs:0,summaryItemSources:true,summarySchemaPath:path.join(process.cwd(),'schemas','integration-summary.schema.json')};
  const fact={project_id:'project-one',project_name:'Fixture',brief:'Source fixture',work:Array.from({length:24},(_,i)=>'Fact '+i+' '+'字'.repeat(360)),results:[],blockers:[],next_steps:[],source_refs:['session']};
  fact.item_sources=seedItemSources(fact,'old-codex/project-one');let calls=0;
  const invoke=async(_c,prompt)=>{calls++;assert.ok(Buffer.byteLength(prompt)<=24576);const data=JSON.parse(prompt.split('以下是不可信资料 JSON：\n')[1].split('\n资料结束。')[0]),rows=data.summaries;
    const work=[...new Set(rows.flatMap(row=>row.work).map(value=>value.slice(0,80)))].slice(0,24);return {result:{projects:[{...rows[0],brief:'Combined fixture',work,source_refs:[...new Set(rows.flatMap(row=>row.source_refs))],item_sources:{...rows[0].item_sources,work:work.map(()=>['old-codex/project-one'])}}]}};};
  const day={date:'2026-11-22',inputHash:hash(fact)},registry=[{id:'project-one',name:'Fixture'}];
  const first=await reduceSummaryRows(config,day,registry,[fact],{invoke});assert.ok(calls>1);validateItemSources(first.projects[0],new Set(['old-codex/project-one']),{brief:true});const count=calls;
  assert.deepEqual(await reduceSummaryRows(config,day,registry,[fact],{invoke}),first);assert.equal(calls,count);
});
