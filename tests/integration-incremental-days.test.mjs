import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DAY_BOUNDARY_VERSION, hash, scriptsRoot, workspaceRoot } from '../core/common.mjs';
import { publishSource } from '../core/source-packet.mjs';
import { collectIntegrationInput, organizeIntegration, publishIntegration, validateIntegrationTree } from '../core/integration.mjs';

async function fixture(t, count) {
  const parent=path.join(scriptsRoot,'.local','tests');await fs.mkdir(parent,{recursive:true});
  const root=await fs.mkdtemp(path.join(parent,'incremental-days-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const config={workspaceRoot,scriptsRoot,dataRoot:path.join(root,'data'),runtimeRoot:path.join(root,'runtime'),sourceId:'codex-incremental-days',writerId:'writer-incremental-days',sourceKind:'codex',sourceLabel:'Synthetic incremental source',timezone:'Asia/Shanghai',dayBoundaryHour:4,retryDelayMs:0};
  const id='fixture-project',name='FixtureProject';
  const days=Array.from({length:count},(_,index)=>{
    const date=new Date(Date.UTC(2026,10,30)-(count-1-index)*86400000).toISOString().slice(0,10);
    const row={project_id:id,project_name:name,brief:'Published source work on '+date,work:['Source fact '+date],results:['Synthetic source result'],blockers:[],next_steps:[],source_refs:['session-'+date]};
    return {schema_version:1,source_id:config.sourceId,date,timezone:'Asia/Shanghai',day_boundary_hour:4,day_boundary_version:DAY_BOUNDARY_VERSION,input_hash:hash(row),generated_at:'2026-11-30T00:00:00.000Z',model:'gpt-6-luna',reasoning_effort:'high',provisional:false,coverage:{status:'complete',errors:[]},projects:[row]};
  });
  const packet={protocol_version:1,source:{source_id:config.sourceId,kind:'codex',label:config.sourceLabel,writer_id:config.writerId,timezone:'Asia/Shanghai',day_boundary_hour:4},projects:[{id,name,paths:['C:/Fixture/FixtureProject'],repository:'github.com/synthetic/incremental'}],days,display:{protocol_version:1,source_id:config.sourceId,timezone:'Asia/Shanghai',day_boundary_hour:4,day_boundary_version:DAY_BOUNDARY_VERSION,projects:[{project_id:id,kind:'codex_project',repository:'github.com/synthetic/incremental'}],anchors:Object.fromEntries(days.map(day=>[day.date,{[id]:{summary_hash:hash(day.projects[0]),input_hash:day.input_hash,fraction:0.5,source:'message',approximate:false,count:1,kind:'codex_project'}}]))}};
  const update=async()=>{
    for(const day of packet.days){day.input_hash=hash(day.projects);packet.display.anchors[day.date][id].summary_hash=hash(day.projects[0]);packet.display.anchors[day.date][id].input_hash=day.input_hash;}
    await publishSource(config,packet);
  };
  const organize=async()=>{
    const input=await collectIntegrationInput(config);
    return organizeIntegration(config,input,{invoke:async()=>assert.fail('Fixed single-source identities and facts require no model call')});
  };
  return {config,packet,update,organize};
}

const blob=bytes=>createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

test('one changed date in a 156-day diary preserves all 155 historical day bytes and Git blobs',async t=>{
  const f=await fixture(t,156);await f.update();
  const first=await f.organize();await publishIntegration(f.config,first);
  const snapshot=await validateIntegrationTree(f.config.dataRoot);
  const previous=new Map(await Promise.all(snapshot.manifest.dates.map(async date=>[date,await fs.readFile(path.join(snapshot.root,'days',date+'.json'))])));
  f.packet.days.at(-1).projects[0].brief='A real new source fact on the latest date';
  await f.update();const next=await f.organize();
  assert.notEqual(next.inputHash,first.inputHash);
  assert.deepEqual(next.days.slice(0,-1),first.days.slice(0,-1),'unchanged history retains timestamps and every provenance field');
  assert.notDeepEqual(next.days.at(-1),first.days.at(-1));
  const publication=await publishIntegration(f.config,next),saved=await validateIntegrationTree(f.config.dataRoot);
  assert.notEqual(publication.version,snapshot.manifest.version);
  let reused=0,changed=0;
  for(const date of saved.manifest.dates){const bytes=await fs.readFile(path.join(saved.root,'days',date+'.json'));if(bytes.equals(previous.get(date))){reused++;assert.equal(blob(bytes),blob(previous.get(date)));}else changed++;}
  assert.equal(reused,155);assert.equal(changed,1,'a new immutable snapshot path does not imply new historical content');
  const unchanged=await f.organize();assert.deepEqual(unchanged.days,next.days);
  assert.equal((await publishIntegration(f.config,unchanged)).version,publication.version);
});

test('real historical corrections and coverage changes remain incremental updates rather than being suppressed',async t=>{
  const f=await fixture(t,3);await f.update();const first=await f.organize();await publishIntegration(f.config,first);
  f.packet.days[0].projects[0].brief='Corrected historical source fact';
  f.packet.days[1].coverage={status:'partial',errors:['Synthetic scoped coverage limitation']};f.packet.days[1].provisional=true;
  await f.update();const next=await f.organize();
  assert.equal(next.days[0].projects[0].brief,'Corrected historical source fact');
  assert.equal(next.days[1].coverage.status,'partial');assert.equal(next.days[1].provisional,true);
  assert.deepEqual(next.days[2],first.days[2]);
  assert.notDeepEqual(next.days[0],first.days[0]);assert.notDeepEqual(next.days[1],first.days[1]);
  await publishIntegration(f.config,next);
});
