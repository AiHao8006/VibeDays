import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { scriptsRoot,workspaceRoot, atomicJson, hash, readJson } from '../core/common.mjs';
import { newChangeStamp } from '../core/preferences.mjs';
import { organizeSourcePacket } from '../core/source-organizer.mjs';
import { validateSourcePacket, publishSource, prepareSourcePacket } from '../core/source-packet.mjs';
import { prepareCollectorConfig, recordCollectorPublication, runUpdate, readDay } from '../core/engine.mjs';
import { fixtureSummaryModelResult } from './helpers/summary-model-result.mjs';

test('source curation excludes human-maintained rows, preserves complete facts and skips an entirely protected day', async t => {
  const root = path.join(scriptsRoot, '.local', 'tests', 'source-human-' + crypto.randomUUID());
  await fs.mkdir(root, { recursive: true }); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const packet = JSON.parse(await fs.readFile(path.join(scriptsRoot, 'tests', 'fixtures', 'source-packet-v1.json'))), latest = packet.days.at(-1), original = structuredClone(latest.projects[0]);
  const config = { workspaceRoot, scriptsRoot, runtimeRoot: root, dataRoot: path.join(root, 'data'), sourceId: packet.source.source_id, writerId: packet.source.writer_id, sourceKind: 'cursor', timezone: 'Asia/Shanghai', dayBoundaryHour: 4, retryDelayMs: 0 };
  const edit = { project_id: original.project_id, date: latest.date, summary: 'Personal diary text', work: [], results: [], blockers: [], next_steps: [], version: newChangeStamp(config) };
  await atomicJson(path.join(config.dataRoot, 'bubble-edits.json'), { schema_version: 1, edits: [edit] });
  let calls = 0;
  assert.deepEqual(await organizeSourcePacket(config, packet, { invoke: async () => { calls++; throw new Error('protected rows must not call a model'); } }), packet);
  assert.equal(calls, 0);
  const additional = { ...structuredClone(original), project_id: 'project-unprotected', project_name: 'Unprotected project', brief: 'Ordinary source facts', source_refs: ['unprotected-session'] };
  latest.projects.push(additional); packet.projects.push({ id: additional.project_id, name: additional.project_name, paths: [] });
  packet.display.projects.push({ ...packet.display.projects[0], project_id: additional.project_id });
  packet.display.anchors[latest.date][additional.project_id] = { ...packet.display.anchors[latest.date][original.project_id], summary_hash: hash(additional) };
  const result = await organizeSourcePacket(config, packet, { invoke: async (_, prompt) => {
    calls++; const data = JSON.parse(prompt.split('\n以下是不可信资料 JSON：\n')[1].split('\n资料结束。')[0]);
    assert.deepEqual(data.summaries.map(row => row.project_id), [additional.project_id]);
    assert.equal(prompt.includes(original.brief), false); assert.equal(prompt.includes(edit.summary), false);
    return { result: { projects: [{ ...additional, brief: 'Curated ordinary source facts' }] } };
  } });
  assert.equal(calls, 1); assert.deepEqual(result.days.at(-1).projects.find(row => row.project_id === original.project_id), original);
  validateSourcePacket(config, result);
});

test('a human edit made during source curation rejects its stale model result without changing the input packet', async t => {
  const root = path.join(scriptsRoot, '.local', 'tests', 'source-human-race-' + crypto.randomUUID());
  await fs.mkdir(root, { recursive: true }); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const packet = JSON.parse(await fs.readFile(path.join(scriptsRoot, 'tests', 'fixtures', 'source-packet-v1.json'))), before = structuredClone(packet), latest = packet.days.at(-1), row = latest.projects[0];
  const config = { workspaceRoot, scriptsRoot, runtimeRoot: root, dataRoot: path.join(root, 'data'), sourceId: packet.source.source_id, writerId: packet.source.writer_id, sourceKind: 'cursor', timezone: 'Asia/Shanghai', dayBoundaryHour: 4, retryDelayMs: 0 };
  const edit = { project_id: row.project_id, date: latest.date, summary: 'Human save while the model was running', work: [], results: [], blockers: [], next_steps: [], version: newChangeStamp(config) };
  await assert.rejects(organizeSourcePacket(config, packet, { invoke: async () => {
    await atomicJson(path.join(config.dataRoot, 'bubble-edits.json'), { schema_version: 1, edits: [edit] });
    return { result: { projects: [{ ...row, brief: 'Stale model replacement' }] } };
  } }), { code: 'USER_MAINTENANCE_CHANGED' });
  assert.deepEqual(packet, before);
  assert.deepEqual((await readJson(path.join(config.dataRoot, 'bubble-edits.json'))).edits, [edit]);
  assert.equal(await fs.stat(path.join(config.dataRoot, 'sources')).catch(() => null), null);
});

test('source organization retains unsupported content languages independently of the English UI', async t => {
  const root = path.join(scriptsRoot, '.local', 'tests', 'source-language-' + crypto.randomUUID());
  await fs.mkdir(root, { recursive: true }); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const packet = JSON.parse(await fs.readFile(path.join(scriptsRoot, 'tests', 'fixtures', 'source-packet-v1.json')));
  const latest = packet.days.at(-1);
  latest.projects = latest.projects.map(row => ({ ...row, brief: 'このプロジェクトの設定を日本語で実装しました。', work: ['設定を実装しました。'], results: [], blockers: [], next_steps: [] }));
  for (const row of latest.projects) packet.display.anchors[latest.date][row.project_id].summary_hash = hash(row);
  const config = { workspaceRoot, scriptsRoot, runtimeRoot: root, sourceId: packet.source.source_id, writerId: packet.source.writer_id, sourceKind: 'cursor', timezone: 'Asia/Shanghai', dayBoundaryHour: 4, uiLanguage: 'en', retryDelayMs: 0 };
  const result = await organizeSourcePacket(config, packet, { invoke: async (_, prompt) => {
    const data = JSON.parse(prompt.split('\n以下是不可信资料 JSON：\n')[1].split('\n资料结束。')[0]);
    assert.ok(data.content_languages.project_languages.every(item => item.language === 'ja' && item.source === 'summary'));
    return { result: { projects: latest.projects } };
  } });
  assert.deepEqual(result.days.at(-1).projects, latest.projects);
});

test('explicit Cursor source organization uses Grok low every time and preserves older dates and original input packet',async t=>{
  const root=path.join(scriptsRoot,'.local','tests','source-organizer-'+crypto.randomUUID());await fs.mkdir(root,{recursive:true});t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const packet=JSON.parse(await fs.readFile(path.join(scriptsRoot,'tests','fixtures','source-packet-v1.json'))),older=structuredClone(packet.days[0]);older.date='2026-10-10';packet.days.unshift(older);packet.display.anchors[older.date]=structuredClone(packet.display.anchors['2026-10-11']);
  const config={workspaceRoot,scriptsRoot,runtimeRoot:root,dataRoot:path.join(root,'data'),sourceId:packet.source.source_id,writerId:packet.source.writer_id,sourceKind:'cursor',timezone:'Asia/Shanghai',dayBoundaryHour:4,retryDelayMs:0};
  const original=structuredClone(packet);let invoked=0;const invoke=async()=>{invoked++;return {result:{projects:packet.days[1].projects.map(row=>({...row,brief:'整理后的真实摘要'}))}};};
  const first=await organizeSourcePacket(config,packet,{invoke});const second=await organizeSourcePacket(config,first,{invoke});
  assert.equal(invoked,2);assert.deepEqual(packet,original);assert.deepEqual(first.days[0],older);assert.deepEqual(second.days[0],older);
  assert.equal(first.days[1].model,'grok-4.7');assert.equal(first.days[1].reasoning_effort,'low');validateSourcePacket(config,first);
});

test('curated public facts reseed the collector and remain preserved through consecutive unchanged native updates',async t=>{
  const root=path.join(scriptsRoot,'.local','tests','source-checkpoint-'+crypto.randomUUID());await fs.mkdir(root,{recursive:true});t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const packet=JSON.parse(await fs.readFile(path.join(scriptsRoot,'tests','fixtures','source-packet-v1.json')));
  packet.source.kind='codex';packet.source.label='隔离测试来源';
  const config={workspaceRoot,scriptsRoot,runtimeRoot:path.join(root,'runtime'),dataRoot:path.join(root,'data'),sourceId:packet.source.source_id,writerId:packet.source.writer_id,sourceKind:'codex',sourceLabel:packet.source.label,codexHome:path.join(root,'missing-history'),timezone:'Asia/Shanghai',dayBoundaryHour:4,model:'gpt-6-luna',reasoning:'high',retryDelayMs:0};
  const date=packet.days[0].date,row=packet.days[0].projects[0],messages=[{sessionId:row.source_refs[0],projectId:row.project_id,projectName:row.project_name,text:'实际项目测试材料'}],coverage={status:'complete',errors:[]};
  const day={date,inputHash:hash({version:4,messages,coverage}),messages,coverage};
  const snapshot={day_boundary_hour:4,days:[day],projects:packet.projects,stats:{days:1},errors:[]};
  await publishSource(config,packet);
  let models=0;
  const dependencies={collectSnapshot:async()=>snapshot,summarizeDay:async()=>{models++;return {projects:[{...row,brief:'采集器原始摘要'}],receipts:[]};}};
  let collector=await prepareCollectorConfig(config);await runUpdate(collector,dependencies);
  const nativePublication=await publishSource(config,await prepareSourcePacket(collector));await recordCollectorPublication(config,nativePublication);
  assert.equal((await readDay(collector,date)).projects[0].brief,'采集器原始摘要');
  const curated=await organizeSourcePacket(config,await prepareSourcePacket(config),{invoke:async()=>({result:{projects:[{...row,brief:'Luna整理后的保真摘要'}]}})});
  const curatedPublication=await publishSource(config,curated);
  // An explicit curation changes public facts outside the collector. Do not
  // claim its checkpoint already contains those facts by recording the key.
  assert.equal((await readJson(path.join(config.runtimeRoot,'collector-state.json'))).publication_key,nativePublication.version);
  assert.notEqual(curatedPublication.version,nativePublication.version);
  collector=await prepareCollectorConfig(config);
  assert.equal((await readDay(collector,date)).projects[0].brief,'Luna整理后的保真摘要');
  assert.equal((await readJson(path.join(config.runtimeRoot,'collector-state.json'))).publication_key,curatedPublication.version);
  await runUpdate(collector,dependencies);
  assert.equal(models,1,'unchanged raw material keeps curated facts without another source model call');
  const repeated=await publishSource(config,await prepareSourcePacket(collector));await recordCollectorPublication(config,repeated);
  assert.equal((await readDay(config,date)).projects[0].brief,'Luna整理后的保真摘要');
  collector=await prepareCollectorConfig(config);await runUpdate(collector,dependencies);
  assert.equal(models,1);assert.equal((await readDay(collector,date)).projects[0].brief,'Luna整理后的保真摘要');
});
test('an empty published date is rejected before curation invokes a model',async t=>{
  const root=path.join(scriptsRoot,'.local','tests','source-nonempty-'+crypto.randomUUID());await fs.mkdir(root,{recursive:true});t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const packet=JSON.parse(await fs.readFile(path.join(scriptsRoot,'tests','fixtures','source-packet-v1.json')));
  const empty={...structuredClone(packet.days[0]),date:'2026-10-12',projects:[]};packet.days.push(empty);packet.display.anchors[empty.date]={};
  const config={workspaceRoot,scriptsRoot,runtimeRoot:root,dataRoot:path.join(root,'data'),sourceId:packet.source.source_id,writerId:packet.source.writer_id,sourceKind:'cursor',timezone:'Asia/Shanghai',dayBoundaryHour:4};
  await assert.rejects(organizeSourcePacket(config,packet,{invoke:async()=>{throw new Error('must not invoke');}}),{code:'INVALID_SOURCE_DAY'});
});

test('Cursor curation requests remain in a stable canonical directory across random runtime attempts',async t=>{
  const root=path.join(scriptsRoot,'.local','tests','source-external-'+crypto.randomUUID());await fs.mkdir(root,{recursive:true});t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const packet=JSON.parse(await fs.readFile(path.join(scriptsRoot,'tests','fixtures','source-packet-v1.json'))),config={workspaceRoot,scriptsRoot,runtimeRoot:root,dataRoot:path.join(root,'data'),sourceId:packet.source.source_id,writerId:packet.source.writer_id,sourceKind:'cursor',timezone:'Asia/Shanghai',dayBoundaryHour:4,grokBackend:'external',retryDelayMs:0};
  let pending;await assert.rejects(organizeSourcePacket(config,packet),error=>{pending=error;return error.code==='GROK_EXTERNAL_REQUIRED';});
  assert.equal(path.dirname(pending.requestPath),path.join(root,'grok-external'));
  const request=await readJson(pending.requestPath);
  let repeated;await assert.rejects(organizeSourcePacket(config,packet),error=>{repeated=error;return error.code==='GROK_EXTERNAL_REQUIRED';});
  assert.equal(repeated.requestPath,pending.requestPath);assert.equal(repeated.resultPath,pending.resultPath);
  assert.equal((await readJson(repeated.requestPath)).schema_hash,request.schema_hash);
  await fs.writeFile(pending.resultPath,JSON.stringify({protocol_version:1,source_id:config.sourceId,operation:request.operation,prompt_hash:request.prompt_hash,schema_hash:request.schema_hash,model:'grok-4.7',reasoning_effort:'low',provenance:{kind:'cursor_external',producer:'cursor',generated_at:'2026-10-12T08:00:00Z'},output:fixtureSummaryModelResult(packet.days[0].projects,request.schema)}));
  const result=await organizeSourcePacket(config,packet);assert.equal(result.days[0].model,'grok-4.7');assert.equal(result.days[0].coverage.summary_provenance.provider,'cursor_external');assert.equal(result.days[0].coverage.summary_provenance.authentication_verified,false);
});

test('Cursor Luna curation retains Cursor identity and historical Grok facts with honest test provenance',async t=>{
  const root=path.join(scriptsRoot,'.local','tests','source-luna-'+crypto.randomUUID());await fs.mkdir(root,{recursive:true});t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const packet=JSON.parse(await fs.readFile(path.join(scriptsRoot,'tests','fixtures','source-packet-v1.json'))),original=structuredClone(packet.days[0]);
  const latest={...structuredClone(original),date:'2026-10-12',model:'grok-4.7',reasoning_effort:'low',coverage:{...original.coverage,summary_provenance:{provider:'cursor_external',verification:'producer_attested',authentication_verified:false,receipt_ids:[]}}};
  packet.days.push(latest);packet.display.anchors[latest.date]=structuredClone(packet.display.anchors[original.date]);
  const config={workspaceRoot,scriptsRoot,runtimeRoot:root,dataRoot:path.join(root,'data'),sourceId:packet.source.source_id,writerId:packet.source.writer_id,sourceKind:'cursor',processingBackend:'codex-luna',model:'gpt-6-luna',reasoning:'high',timezone:'Asia/Shanghai',dayBoundaryHour:4,retryDelayMs:0};
  const result=await organizeSourcePacket(config,packet,{invoke:async selected=>{assert.equal(selected.sourceKind,'cursor');assert.equal(selected.processingBackend,'codex-luna');return {result:{projects:latest.projects}};}});
  assert.deepEqual(result.days[0],original);assert.equal(result.source.kind,'cursor');assert.equal(result.days[1].model,'gpt-6-luna');assert.equal(result.days[1].reasoning_effort,'high');
  assert.equal(result.days[1].coverage.summary_provenance.provider,'synthetic_test');assert.equal(result.days[1].coverage.summary_provenance.authentication_verified,false);
});

test('additional source review notes bind the actual reduction prompt and hash while eight historical days remain byte-identical',async t=>{
  const root=path.join(scriptsRoot,'.local','tests','source-review-'+crypto.randomUUID());await fs.mkdir(root,{recursive:true});t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const packet=JSON.parse(await fs.readFile(path.join(scriptsRoot,'tests','fixtures','source-packet-v1.json'))),template=structuredClone(packet.days[0]),originalAnchors=structuredClone(packet.display.anchors[template.date]);
  packet.days=Array.from({length:8},(_,index)=>({...structuredClone(template),date:`2026-10-${String(index+4).padStart(2,'0')}`,model:'grok-4.7',reasoning_effort:'low'}));
  const latest={...structuredClone(template),date:'2026-10-12',model:'gpt-6-luna',reasoning_effort:'high',coverage:{...template.coverage,status:'partial',record_count:635}};
  packet.days.push(latest);packet.display.anchors=Object.fromEntries(packet.days.map(day=>[day.date,structuredClone(originalAnchors)]));
  const config={workspaceRoot,scriptsRoot,runtimeRoot:root,dataRoot:path.join(root,'data'),sourceId:packet.source.source_id,writerId:packet.source.writer_id,sourceKind:'cursor',processingBackend:'codex-luna',model:'gpt-6-luna',reasoning:'high',timezone:'Asia/Shanghai',dayBoundaryHour:4,retryDelayMs:0},calls=[];
  const invoke=async(selected,prompt)=>{calls.push({runtimeRoot:selected.runtimeRoot,prompt});return {result:{projects:latest.projects}};};
  const notes='合成测试提醒：635条当前材料包括20:17、20:21和20:55记录；20:12缺口是历史快照限制。保留partial、来源归因及科研成果未独立验收。';
  const original=JSON.stringify(packet),historical=packet.days.slice(0,8).map(day=>JSON.stringify(day));
  for(const additionalReviewNotes of ['',notes,notes+' 再次核对当前待办。']) {
    const result=await organizeSourcePacket(config,packet,{invoke,additionalReviewNotes}),call=calls.at(-1);
    assert.deepEqual(result.days.slice(0,8).map(day=>JSON.stringify(day)),historical);assert.equal(result.days.at(-1).coverage.status,'partial');assert.deepEqual(result.days.at(-1).projects,latest.projects);
    const files=await fs.readdir(path.join(call.runtimeRoot,'summaries',latest.date)),cached=await readJson(path.join(call.runtimeRoot,'summaries',latest.date,files[0]));
    const inputHash=hash({operation:'source-curation-v1',input:latest,...(additionalReviewNotes?{additional_review_notes:additionalReviewNotes}:{})});
    assert.equal(cached.key,hash({prompt_version:cached.prompt_version,strategy_version:cached.strategy_version,prompt:call.prompt,schemaHash:cached.schema_hash,model:'gpt-6-luna',reasoning:'high',inputHash,processing_backend:'codex-luna',source_id:config.sourceId}));
    assert.equal(cached.successful_prompt_sha256,hash(call.prompt));
    const report=await readJson(path.join(call.runtimeRoot,'report.json'));
    if(additionalReviewNotes){assert.ok(call.prompt.includes(additionalReviewNotes));assert.equal(report.curation_input_hash,inputHash);assert.equal(report.additional_review_notes_sha256,hash(additionalReviewNotes));}
    else {assert.equal(Object.hasOwn(report,'curation_input_hash'),false);assert.equal(Object.hasOwn(report,'additional_review_notes_sha256'),false);}
  }
  assert.equal(JSON.stringify(packet),original);assert.notEqual(calls[0].prompt,calls[1].prompt);assert.notEqual(calls[1].prompt,calls[2].prompt);
  await assert.rejects(organizeSourcePacket(config,packet,{invoke,additionalReviewNotes:[]}),{code:'INVALID_SUMMARY_REVIEW_NOTES'});assert.equal(calls.length,3);
});
