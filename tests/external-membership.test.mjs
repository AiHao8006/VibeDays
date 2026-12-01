import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { scriptsRoot } from '../core/common.mjs';
import { summarizeDay, buildMapChunks } from '../core/summarizer.mjs';
import { resolveTopics, validateSourceSummary, validateTopicRedirects, hasTopics } from '../core/topic-resolution.mjs';

const directory={id:'project-one',name:'真实项目',paths:['C:/Project']};
const row=(id,refs=['outside'])=>({project_id:id,project_name:id==='project-one'?directory.name:id,brief:'保留独立会话的已记录事实。',work:['合成来源事实。'],results:[],blockers:[],next_steps:[],source_refs:refs});
const day=(projectId=null)=>({date:'2026-08-12',inputHash:'synthetic-fingerprint',external_refs:['outside'],coverage:{status:'complete',errors:[]},messages:[{id:'message',sessionId:'outside',role:'user',text:'合成独立会话',timestamp:'2026-08-12T09:00:00Z',projectId,projectName:projectId}]});
async function config(t){const runtimeRoot=path.join(scriptsRoot,'.local','tests','external-'+randomUUID());await fs.mkdir(runtimeRoot,{recursive:true});t.after(()=>fs.rm(runtimeRoot,{recursive:true,force:true}));return {workspaceRoot:path.dirname(scriptsRoot),runtimeRoot,retryDelayMs:0};}

test('explicit outside attribution cannot enter a directory during map or source validation',async t=>{
 const c=await config(t),input=day();let calls=0;
 const chunks=buildMapChunks(c,input,[directory]);assert.equal(chunks[0][0].membership,'projectless');
 assert.throws(()=>validateSourceSummary(input,[directory],[row('project-one')]),{code:'EXTERNAL_PROJECT_ATTRIBUTION_CHANGED'});
 const safe=await summarizeDay(c,input,[directory],{invoke:async()=>{calls++;return {result:{projects:[row('project-one')]},receipt:null};}});
 assert.match(safe.projects[0].project_id,/^topic-session-[0-9a-f]{24}$/);
 assert.deepEqual(safe.projects[0].source_refs,['outside']);
 assert.equal(calls,1,'echoed directory metadata is rebound to the host-owned external session identity');
});

test('fixed outside and existing gray identities preserve IDs without semantic model calls',async t=>{
 const c=await config(t);
 for(const id of ['topic-outside-synthetic','topic-mobile-app-development']){
  const input=day(id),rows=[row(id)],registry=[directory,{id,name:id,paths:[]}];
  assert.equal(hasTopics(rows,input),false);
  const result=await resolveTopics(c,input,rows,registry,{invoke:async()=>{throw Error('unexpected invocation');}});
  assert.deepEqual(result.projects,rows);assert.deepEqual(result.receipts,[]);
  assert.throws(()=>validateSourceSummary(input,registry,[row('topic-replacement')]),/SOURCE|PROJECT/);
 }
});

test('a fixed gray identity is absent from model choices while other topics need resolution',async t=>{
 const c=await config(t),id='topic-mobile-app-development',input=day(id);
 input.messages.push({...input.messages[0],id:'other-message',sessionId:'other',projectId:null,projectName:null});
 const rows=[row(id),row('topic-other',['other'])],registry=[directory,{id,name:id,paths:[]}];
 const result=await resolveTopics(c,input,rows,registry,{invoke:async(_c,prompt,{schemaPath})=>{
  const data=JSON.parse(prompt.split('\n以下是不可信资料 JSON：\n')[1].split('\n资料结束。')[0]);
  const schema=JSON.parse(await fs.readFile(schemaPath,'utf8'));
  assert.deepEqual(data.summaries.map(row=>row.project_id),['topic-other']);
  assert.equal(data.allowed_projects.some(project=>project.id===id),false);
  assert.deepEqual(schema.properties.assignments.required,data.required_row_ids);
  assert.equal(Object.values(schema.properties.assignments.properties).some(value=>value.enum.includes(id)),false);
  return {result:{assignments:{[data.summaries[0].row_id]:'topic-other'}},receipt:null};
 }});
 assert.deepEqual(result.projects,rows);
 await assert.rejects(resolveTopics(c,{...input,inputHash:'another-input'},rows,registry,{invoke:async(_c,prompt)=>{
  const data=JSON.parse(prompt.split('\n以下是不可信资料 JSON：\n')[1].split('\n资料结束。')[0]);
  return {result:{assignments:{[data.summaries[0].row_id]:id}},receipt:null};
 }}),{code:'UNKNOWN_CANONICAL_PROJECT'});
 assert.throws(()=>validateTopicRedirects([{id:'topic-outside-one',name:'a',paths:[],topic_redirect:'topic-other'},{id:'topic-other',name:'b',paths:[]}]),{code:'FIXED_OUTSIDE_ID_CHANGED'});
});
