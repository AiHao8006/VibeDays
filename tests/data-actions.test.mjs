import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { runPush, runRefresh, requestPush, requestRefresh, waitForAction, getStatus } from '../core/workflow.mjs';
import { scriptsRoot, workspaceRoot } from '../core/common.mjs';
import { getStatus as getEngineStatus } from '../core/engine.mjs';

async function fixture(t) {
  const root=path.join(scriptsRoot,'.local','tests','actions-'+crypto.randomUUID());await fs.mkdir(root,{recursive:true});
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  return {workspaceRoot,scriptsRoot,runtimeRoot:root,dataRoot:path.join(root,'data'),sourceId:'codex-action-test',sourceKind:'codex',writerId:'writer-action'};
}
function dependencies(calls, {stale=0,changed=0,offline=false}={}) {
  return {
    runLocalUpdate:async()=>calls.push('native'),
    prepareSourcePacket:async()=>{calls.push('packet');return {days:[]};},
    organizeSourcePacket:async(_,packet)=>{calls.push('local-luna');return packet;},
    publishSource:async()=>{calls.push('local-publish');return {version:'source-one'};},
    recordCollectorPublication:async()=>{throw new Error('curation must not mark an old native checkpoint current');},
    collectIntegrationInput:async()=>{calls.push('inputs');return {inputHash:'input'};},
    organizeIntegration:async()=>{calls.push('integration-luna');return {};},
    publishIntegration:async()=>{calls.push('integration-publish');if(changed-->0)throw Object.assign(new Error('changed'),{code:'INTEGRATION_INPUT_CHANGED'});return {version:'integrated-one'};},
    captureIntegration:async()=>({files:[],inputHash:'input'}),
    integrationReadStatus:async()=>({state:'ready',usable:true,version:'integrated-one',input_hash:'input',current_input_hash:'input'}),
    runSync:async(_,options)=>{
      calls.push(options.pullOnly?'pull':options.operation||'sync');
      if(offline) return {state:'offline',code:'SYNC_OFFLINE'};
      if(options.operation==='refresh'&&stale-->0)return {state:'pending',code:'SYNC_INTEGRATION_STALE'};
      return {state:'synced',pending:false,revision:'revision'};
    },
  };
}
test('one workflow status read validates the published integration archive once and standalone engine status stays compatible',async t=>{
  const config=await fixture(t),archive=path.resolve(config.dataRoot,'integrated');
  await fs.writeFile(path.join(config.runtimeRoot,'status.json'),JSON.stringify({state:'completed',completed:7,total:7,last_success:'2026-10-19T00:00:00Z'}));
  const originalStat=fs.stat;let validations=0;
  t.mock.method(fs,'stat',async(file,...options)=>{
    if(path.resolve(String(file))===archive)validations++;
    return originalStat.call(fs,file,...options);
  });
  const status=await getStatus(config);
  assert.equal(validations,1,'status progress, revision and integration share one published-archive read');
  assert.equal(status.state,'completed');assert.equal(status.completed,7);assert.equal(status.integration.state,'missing');
  assert.match(status.timeline_revision,/^[0-9a-f]{64}$/);assert.match(status.source_epoch,/^[0-9a-f]{64}$/);
  validations=0;const progress=await getEngineStatus(config,{includeRevision:false});
  assert.equal(validations,0);assert.equal(progress.completed,7);assert.equal(progress.timeline_revision,undefined);
  const standalone=await getEngineStatus(config);
  assert.equal(validations,1);assert.equal(standalone.completed,7);assert.equal(standalone.timeline_revision,status.timeline_revision);assert.equal(standalone.source_epoch,status.source_epoch);
});
test('one status validation reports a corrupt archive as invalid without reopening it to produce revision fields',async t=>{
  const config=await fixture(t),archive=path.resolve(config.dataRoot,'integrated');await fs.mkdir(archive,{recursive:true});
  await fs.writeFile(path.join(archive,'unexpected.json'),'{}');
  const originalStat=fs.stat;let validations=0;
  t.mock.method(fs,'stat',async(file,...options)=>{
    if(path.resolve(String(file))===archive)validations++;
    return originalStat.call(fs,file,...options);
  });
  const status=await getStatus(config);
  assert.equal(validations,1);assert.equal(status.integration.state,'invalid');assert.equal(status.integration.usable,false);
  assert.equal(status.integration.code,'INCOMPLETE_INTEGRATION_TREE');
});
test('push runs local collection and Luna before publishing only its own source',async t=>{
  const config=await fixture(t),calls=[];await runPush(config,dependencies(calls));
  assert.deepEqual(calls,['native','packet','local-luna','local-publish','push']);
  assert.equal(JSON.parse(await fs.readFile(path.join(config.runtimeRoot,'action-status.json'))).state,'completed');
});
test('refresh pulls, organizes local summaries, merges with Luna, then uploads integration',async t=>{
  const config=await fixture(t),calls=[];await runRefresh(config,dependencies(calls));
  assert.deepEqual(calls,['pull','native','packet','local-luna','local-publish','inputs','integration-luna','integration-publish','refresh']);
});

test('published diaries can trigger independent work while decoration and upload are still pending', async t => {
  for (const action of ['push', 'refresh']) {
    const config = await fixture(t), calls = [], deps = dependencies(calls), events = [], notified = new Set();
    let decorationReached, finishDecoration, finishSpeech;
    const decorating = new Promise(resolve => { decorationReached = resolve; });
    const decorationGate = new Promise(resolve => { finishDecoration = resolve; });
    const speechGate = new Promise(resolve => { finishSpeech = resolve; });
    let speech;
    config.featureModules = [{ id: 'publication-observer',
      afterDiaryPublication: async ({ event }) => {
        events.push(event); calls.push('publication-observed');
        if (!notified.has(event.id)) {
          notified.add(event.id);
          speech = speechGate.then(() => calls.push('speech-completed'));
        }
      },
      afterSynchronization: async ({ event }) => { events.push(event); calls.push('transfer-completed'); },
    }];
    deps.assignMissingProjectIcons = async () => { decorationReached(); await decorationGate; return { assigned: 1 }; };
    const running = (action === 'push' ? runPush : runRefresh)(config, deps);
    try {
      await decorating;
      assert.equal(events.length, action === 'push' ? 1 : 2);
      assert.ok(Date.parse(events[0].publishedAt));
      assert.ok(calls.indexOf('publication-observed') > calls.indexOf('local-publish'));
      if (action === 'refresh') assert.ok(calls.indexOf('publication-observed') < calls.indexOf('integration-luna'), 'local diary publication need not wait for integration');
      assert.equal(calls.includes(action), false, 'upload has not begun');
      finishSpeech(); await speech;
      const progress = JSON.parse(await fs.readFile(path.join(config.runtimeRoot, 'action-status.json')));
      assert.equal(progress.state, 'running', 'observer work finishes while synchronization remains running');
      finishDecoration(); await running;
      assert.equal(events.length, action === 'push' ? 2 : 3);
      assert.ok(events.every(event => event.id === events[0].id), 'publications and completion share a logical action for deduplication');
      assert.equal(calls.filter(call => call === 'speech-completed').length, 1);
      assert.ok(calls.indexOf('speech-completed') < calls.indexOf(action));
      assert.ok(calls.indexOf('transfer-completed') > calls.indexOf(action));
    } finally { finishSpeech(); finishDecoration(); await running; }
  }
});

test('push and refresh assign missing project icons before their published-data upload',async t=>{
  for(const action of ['push','refresh']) {
    const config=await fixture(t),calls=[],deps=dependencies(calls);
    config.processing={backend:'xai-api',model:'grok-4.7',reasoning:'low'};
    const processing=structuredClone(config.processing),invoke=async()=>{throw new Error('real model work is not part of this test');};deps.invoke=invoke;
    deps.assignMissingProjectIcons=async(actualConfig,options)=>{assert.equal(actualConfig,config);assert.equal(options.invoke,invoke);assert.deepEqual(actualConfig.processing,processing);calls.push('icons');return {assigned:1};};
    const result=await (action==='push'?runPush:runRefresh)(config,deps);
    assert.equal(calls.filter(call=>call==='icons').length,1);
    assert.ok(calls.indexOf('icons')>calls.indexOf(action==='push'?'local-publish':'integration-publish'));
    assert.ok(calls.indexOf('icons')<calls.indexOf(action));
    assert.deepEqual(result.project_icons,{assigned:1,state:'completed'});
    assert.deepEqual(config.processing,processing);
  }
});
test('optional icon failures retain pending diagnostics while push and refresh upload the completed diaries',async t=>{
  for(const action of ['push','refresh']) for(const code of ['MODEL_TIMEOUT','PROJECT_ICONS_MODEL_INVALID','AGENT_SESSION_REQUIRED']) {
    const config=await fixture(t),calls=[],deps=dependencies(calls);
    deps.assignMissingProjectIcons=async()=>{calls.push('icons');throw Object.assign(new Error('private icon prompt must not enter action diagnostics'),{code,category:'model'});};
    const result=await (action==='push'?runPush:runRefresh)(config,deps);
    const progress=JSON.parse(await fs.readFile(path.join(config.runtimeRoot,'action-status.json')));
    assert.equal(result.sync.state,'synced');assert.equal(progress.state,'completed');
    assert.deepEqual(result.project_icons,{state:'pending',code,category:'model'});
    assert.deepEqual(progress.project_icons,result.project_icons);
    assert.equal(calls.filter(call=>call==='icons').length,1);
    assert.equal(calls.filter(call=>call==='local-luna').length,1);
    assert.equal(calls.filter(call=>call==='integration-luna').length,action==='refresh'?1:0);
    assert.ok(calls.indexOf(action)>calls.indexOf('icons'));
    const log=await fs.readFile(path.join(config.runtimeRoot,progress.diagnostic_log),'utf8');
    const pending=log.trim().split('\n').map(line=>JSON.parse(line)).find(row=>row.event==='project-icons-pending');
    assert.equal(pending.state,'pending');assert.equal(pending.code,code);assert.equal(pending.error.code,code);
    assert.equal(log.includes('private icon prompt'),false);
  }
});
test('unconfigured icon processing stays pending and can complete in a later action without changing the processor',async t=>{
  const config=await fixture(t),calls=[],deps=dependencies(calls);
  const first=await runPush(config,deps);
  assert.deepEqual(first.project_icons,{assigned:0,reason:'processing_not_configured',state:'pending'});
  assert.equal(config.processing,undefined);
  deps.assignMissingProjectIcons=async()=>({assigned:1});
  const second=await runPush(config,deps);
  assert.deepEqual(second.project_icons,{assigned:1,state:'completed'});
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(config.runtimeRoot,'action-status.json'))).project_icons,second.project_icons);
});
test('icon cancellation and application exit still stop push and refresh before upload',async t=>{
  for(const action of ['push','refresh']) for(const cancellation of ['interrupted','abort-error','shutdown-error','shutdown-result']) {
    const config=await fixture(t),calls=[],deps=dependencies(calls),controller=new AbortController();config.signal=controller.signal;
    deps.assignMissingProjectIcons=async()=>{
      calls.push('icons');
      if(cancellation==='interrupted')throw Object.assign(new Error('interrupted'),{code:'TASK_INTERRUPTED'});
      if(cancellation==='abort-error')throw Object.assign(new Error('aborted'),{name:'AbortError'});
      controller.abort();
      if(cancellation==='shutdown-error')throw new Error('shutdown while model was pending');
      return {assigned:1};
    };
    await assert.rejects((action==='push'?runPush:runRefresh)(config,deps),cancellation==='abort-error'?{name:'AbortError'}:{code:'TASK_INTERRUPTED'});
    assert.equal(calls.includes(action),false);
    const progress=JSON.parse(await fs.readFile(path.join(config.runtimeRoot,'action-status.json')));
    assert.equal(progress.state,'failed');assert.equal(progress.project_icons,undefined);
    assert.equal(progress.local_publication_version,'source-one');
  }
});
test('a diagnosed user-data race retries only the transfer and reuses the reviewed integration',async t=>{
  const config=await fixture(t),calls=[],deps=dependencies(calls);let uploads=0,firstCapture;
  deps.runSync=async(_,options)=>{
    calls.push(options.pullOnly?'pull':options.operation);
    if(options.pullOnly)return {state:'synced',pending:false};
    if(!firstCapture)firstCapture=options.integrationCapture;
    assert.equal(options.integrationCapture,firstCapture);
    return ++uploads===1?{state:'pending',pending:true,pending_source:false,pending_user_data:true,pending_user_data_files:1}:{state:'synced',pending:false,revision:'settled'};
  };
  const result=await runRefresh(config,deps);
  assert.equal(result.sync.revision,'settled');assert.equal(uploads,2);
  assert.equal(calls.filter(call=>call==='native').length,1);
  assert.equal(calls.filter(call=>call==='integration-luna').length,1);
  assert.deepEqual(calls.slice(-2),['refresh','refresh']);
});
test('continuously changing user data stops after three transfers without repeating model work',async t=>{
  const config=await fixture(t),calls=[],deps=dependencies(calls);let uploads=0;
  deps.runSync=async(_,options)=>options.pullOnly?{state:'synced',pending:false}:(uploads++,{state:'pending',pending:true,pending_source:false,pending_user_data:true});
  await assert.rejects(runRefresh(config,deps),{code:'SYNC_INPUT_CHANGING'});
  assert.equal(uploads,3);assert.equal(calls.filter(call=>call==='integration-luna').length,1);
});
test('a changed source is not mistaken for a shared-data-only race',async t=>{
  const config=await fixture(t),calls=[],deps=dependencies(calls);let uploads=0;
  deps.runSync=async(_,options)=>options.pullOnly?{state:'synced',pending:false}:(uploads++,{state:'pending',pending:true,pending_source:true,pending_user_data:true});
  await assert.rejects(runRefresh(config,deps),{code:'SYNC_NOT_COMPLETED'});assert.equal(uploads,1);
});
test('enabled extension hooks receive the same grouped input before upload and source hooks run on push',async t=>{
  const config=await fixture(t),calls=[],deps=dependencies(calls);
  config.featureModules=[{id:'probe',enabledSetting:'probeEnabled',resultKey:'probe_review',afterSourcePublication:async()=>{calls.push('source-hook');},afterIntegration:async({input,integrated})=>{
    assert.equal(input.inputHash,'input');assert.equal(integrated,grouped);
    calls.push('extension-review');return {state:'completed',checked:2,completed:1};
  }}];
  deps.readPreferences=async()=>({probeEnabled:true});
  const grouped={projectMap:{schema_version:1,members:{'source/project':'canonical'}}};
  deps.organizeIntegration=async()=>{calls.push('integration-luna');return grouped;};
  const result=await runRefresh(config,deps);
  assert.equal(result.probe_review.completed,1);
  assert.ok(calls.indexOf('extension-review')>calls.indexOf('integration-publish'));
  assert.ok(calls.indexOf('extension-review')<calls.indexOf('refresh'));
  assert.equal(JSON.parse(await fs.readFile(path.join(config.runtimeRoot,'action-status.json'))).probe_review.checked,2);
  calls.length=0;await runPush(config,deps);assert.equal(calls.includes('extension-review'),false);assert.equal(calls.includes('source-hook'),true);
  calls.length=0;deps.readPreferences=async()=>({});await runRefresh(config,deps);assert.equal(calls.includes('extension-review'),false);assert.equal(calls.includes('source-hook'),false);
});
test('push never marks an incomplete, unknown or still-running upload completed',async t=>{
  for(const status of [{state:'synced',pending:true},{state:'synced'},{state:'syncing',pending:false},null]) {
    const config=await fixture(t),calls=[],deps=dependencies(calls);
    deps.runSync=async()=>status;
    await assert.rejects(runPush(config,deps),{code:'SYNC_NOT_COMPLETED'});
    const action=JSON.parse(await fs.readFile(path.join(config.runtimeRoot,'action-status.json')));
    assert.equal(action.state,'failed');assert.equal(action.local_publication_version,'source-one');
    assert.equal(action.last_success,undefined);assert.equal(calls.filter(c=>c==='local-luna').length,1);
  }
});
test('refresh may pull with local pending uploads but completes only after a matching usable local view',async t=>{
  const config=await fixture(t),calls=[],deps=dependencies(calls);let verified=0;
  deps.runSync=async(_,options)=>({state:'synced',pending:Boolean(options.pullOnly),revision:'uploaded'});
  deps.integrationReadStatus=async()=>{
    assert.equal(JSON.parse(await fs.readFile(path.join(config.runtimeRoot,'action-status.json'))).state,'running');
    verified++;return {state:'ready',usable:true,version:'integrated-one',input_hash:'input',current_input_hash:'input'};
  };
  const result=await runRefresh(config,deps),action=JSON.parse(await fs.readFile(path.join(config.runtimeRoot,'action-status.json')));
  assert.equal(verified,1);assert.equal(result.sync.pending,false);assert.equal(result.integration_status.usable,true);
  assert.equal(action.state,'completed');assert.equal(action.integrated_version,'integrated-one');assert.equal(action.integrated_input_hash,'input');
});
test('refresh retains local publication and reports failure when upload or local integration remains incomplete',async t=>{
  for(const issue of ['pending','missing','invalid']) {
    const config=await fixture(t),calls=[],deps=dependencies(calls);
    if(issue==='pending')deps.runSync=async(_,options)=>({state:'synced',pending:options.operation==='refresh'});
    else deps.integrationReadStatus=async()=>({state:issue,usable:false});
    await assert.rejects(runRefresh(config,deps),{code:issue==='pending'?'SYNC_NOT_COMPLETED':'INTEGRATION_NOT_USABLE'});
    const action=JSON.parse(await fs.readFile(path.join(config.runtimeRoot,'action-status.json')));
    assert.equal(action.state,'failed');assert.equal(action.local_publication_version,'source-one');assert.equal(action.last_success,undefined);
    assert.equal(calls.filter(c=>c==='integration-luna').length,1);
  }
});
test('a changed local view after upload retries fresh integration input without recollecting or recurating local facts',async t=>{
  const config=await fixture(t),calls=[],deps=dependencies(calls);let updated=false;
  deps.collectIntegrationInput=async()=>{calls.push('inputs');return {inputHash:updated?'fresh-input':'input'};};
  deps.publishIntegration=async()=>{calls.push('integration-publish');return {version:updated?'integrated-fresh':'integrated-one'};};
  deps.captureIntegration=async()=>({files:[],inputHash:updated?'fresh-input':'input'});
  deps.integrationReadStatus=async()=>{
    if(!updated){updated=true;return {state:'stale',usable:false,input_hash:'input',current_input_hash:'fresh-input'};}
    return {state:'ready',usable:true,version:'integrated-fresh',input_hash:'fresh-input',current_input_hash:'fresh-input'};
  };
  const result=await runRefresh(config,deps),action=JSON.parse(await fs.readFile(path.join(config.runtimeRoot,'action-status.json')));
  assert.equal(result.integration_status.input_hash,'fresh-input');assert.equal(action.integrated_version,'integrated-fresh');
  assert.equal(calls.filter(c=>c==='pull').length,2);assert.equal(calls.filter(c=>c==='integration-luna').length,2);
  assert.equal(calls.filter(c=>c==='native').length,1);assert.equal(calls.filter(c=>c==='local-luna').length,1);
});
test('persistent local input or version mismatches exhaust bounded integration retries without declaring completion',async t=>{
  for(const mismatch of [{version:'other-version',input_hash:'input',current_input_hash:'input'},{version:'integrated-one',input_hash:'other-input',current_input_hash:'other-input'},{version:'integrated-one',input_hash:'input',current_input_hash:'other-input'}]) {
    const config=await fixture(t),calls=[],deps=dependencies(calls);
    deps.integrationReadStatus=async()=>({state:'ready',usable:true,...mismatch});
    await assert.rejects(runRefresh(config,deps),{code:'INTEGRATION_INPUT_CHANGED'});
    assert.equal(calls.filter(c=>c==='integration-luna').length,3);assert.equal(calls.filter(c=>c==='native').length,1);
    assert.equal(JSON.parse(await fs.readFile(path.join(config.runtimeRoot,'action-status.json'))).state,'failed');
  }
});
test('new remote source data triggers a bounded fresh Luna merge instead of publishing stale integration',async t=>{
  const config=await fixture(t),calls=[];await runRefresh(config,dependencies(calls,{stale:1}));
  assert.equal(calls.filter(c=>c==='pull').length,2);assert.equal(calls.filter(c=>c==='integration-luna').length,2);assert.equal(calls.filter(c=>c==='native').length,1);
});
test('a changed local input during model work is recollected and merged again',async t=>{
  const config=await fixture(t),calls=[];await runRefresh(config,dependencies(calls,{changed:1}));
  assert.equal(calls.filter(c=>c==='integration-luna').length,2);assert.equal(calls.filter(c=>c==='refresh').length,1);
});
test('offline refresh stops before models and records a resumable failure',async t=>{
  const config=await fixture(t),calls=[];await assert.rejects(runRefresh(config,dependencies(calls,{offline:true})),{code:'SYNC_OFFLINE'});
  assert.deepEqual(calls,['pull']);assert.equal(JSON.parse(await fs.readFile(path.join(config.runtimeRoot,'action-status.json'))).state,'failed');
});
test('viewer and overlapping push/refresh cannot start another writer',async t=>{
  const config=await fixture(t),calls=[];assert.deepEqual(requestPush({...config,viewer:true}),{accepted:false,reason:'view_only'});
  const deps=dependencies(calls);let release;deps.runLocalUpdate=()=>new Promise(resolve=>{release=resolve;});
  assert.equal(requestPush(config,deps).accepted,true);assert.deepEqual(requestRefresh(config,deps),{accepted:false,reason:'running'});
  while(!release)await new Promise(resolve=>setImmediate(resolve));release();await waitForAction(config);
});
test('source publication changes during Luna cause fresh collection and never overwrite with stale facts',async t=>{
  const config=await fixture(t),calls=[],deps=dependencies(calls);let attempts=0;
  deps.prepareSourcePacket=async()=>({source:{},projects:[],days:[{revision:attempts}],display:{}});
  deps.publishSource=async(_,packet,options)=>{
    assert.equal(typeof options.expectedInputHash,'string');
    if(attempts++===0)throw Object.assign(new Error('new source publication'),{code:'SOURCE_INPUT_CHANGED'});
    assert.equal(packet.days[0].revision,1);return {version:'fresh'};
  };
  await runPush(config,deps);assert.equal(attempts,2);assert.equal(calls.filter(c=>c==='local-luna').length,2);
});
test('a periodic sync already holding its lock is waited for without repeating model work',async t=>{
  const config=await fixture(t),calls=[],deps=dependencies(calls);let tries=0;
  deps.syncBusyPollMs=1;deps.runSync=async()=>tries++<2?{state:'busy',busy:true}:{state:'synced',pending:false,revision:'ready'};
  await runPush(config,deps);assert.equal(tries,3);assert.equal(calls.filter(c=>c==='local-luna').length,1);
});
test('a healthy five-minute background transfer completes within the default wait without repeating model work',async t=>{
  const config=await fixture(t),calls=[],deps=dependencies(calls),waits=[];let now=Date.now(),tries=0;
  t.mock.method(Date,'now',()=>now);
  deps.syncBusyPollMs=0;
  deps.runSync=async()=>{
    if(tries++)waits.push((await getStatus(config)).data_action.sync_wait);
    if(tries<=2){now+=150000;return {state:'busy',busy:true};}
    return {state:'synced',pending:false,revision:'ready'};
  };
  await runPush(config,deps);
  assert.equal((await getStatus(config)).data_action.state,'completed');assert.equal(tries,3);
  assert.deepEqual(waits.map(wait=>wait.elapsed_ms),[150000,300000]);
  assert.ok(waits.every(wait=>wait.timeout_ms===600000));
  assert.equal(calls.filter(call=>call==='local-luna').length,1);
  assert.equal(calls.filter(call=>call==='local-publish').length,1);
});
test('action owns the collector lock throughout native collection and source curation',async t=>{
  const config=await fixture(t),calls=[],deps=dependencies(calls);
  deps.runLocalUpdate=async(_,options)=>{
    assert.equal(JSON.parse(await fs.readFile(path.join(config.runtimeRoot,'collector.lock'))).pid,process.pid);
    assert.equal(typeof options.acquireCollectorLock,'function');
    await (await options.acquireCollectorLock()).release();
  };
  deps.organizeSourcePacket=async(_,packet)=>{
    assert.equal(JSON.parse(await fs.readFile(path.join(config.runtimeRoot,'collector.lock'))).kind,'data-action-collector');return packet;
  };
  await runPush(config,deps);await assert.rejects(fs.access(path.join(config.runtimeRoot,'collector.lock')),{code:'ENOENT'});
});
test('dead or mismatched action owner is interrupted instead of disabling buttons forever',async t=>{
  const config=await fixture(t);
  const file=path.join(config.runtimeRoot,'action-status.json'),lock=path.join(config.runtimeRoot,'data-action.lock');
  await fs.writeFile(file,JSON.stringify({state:'running',action:'refresh',writer:{pid:99999999,instanceId:'gone'}}));
  await fs.writeFile(lock,JSON.stringify({pid:99999999,instanceId:'gone'}));
  assert.equal((await getStatus(config)).data_action.error,'DATA_ACTION_INTERRUPTED');
  await fs.writeFile(lock,JSON.stringify({pid:process.pid,instanceId:'another'}));
  assert.equal((await getStatus(config)).data_action.error,'DATA_ACTION_INTERRUPTED');
});

test('accepted refresh exposes its new identity before lock acquisition instead of the previous completed action',async t=>{
  const config=await fixture(t),deps=dependencies([]);
  await fs.writeFile(path.join(config.runtimeRoot,'action-status.json'),JSON.stringify({state:'completed',action:'refresh',action_id:'old-action',phase:'done'}));
  let unlock;
  deps.acquireActionLock=()=>new Promise(resolve=>{unlock=()=>resolve({pid:process.pid,instanceId:'fixture',release:async()=>{}});});
  const accepted=requestRefresh(config,deps);
  assert.match(accepted.action_id,/^[0-9a-f-]{36}$/);
  const status=await getStatus(config);
  assert.equal(status.data_action.action_id,accepted.action_id);
  assert.equal(status.data_action.state,'running');
  assert.equal(status.data_action.stage,'starting');
  assert.equal(status.data_action.phase_progress,null);
  while(!unlock)await new Promise(resolve=>setImmediate(resolve));unlock();
  await waitForAction(config);
  assert.equal((await getStatus(config)).data_action.action_id,accepted.action_id);
});

test('collection and model activity retain exact counters, major stage, timestamps and private action correlation',async t=>{
  const config=await fixture(t),deps=dependencies([]);let finish;
  deps.runLocalUpdate=async(_,options)=>{
    await options.onProgress({phase:'scan',scan:{completed:12,total:30},raw_message:'never report this'});
    let action=(await getStatus(config)).data_action;
    assert.equal(action.stage,'collecting');assert.equal(action.phase,'scan');
    assert.deepEqual(action.phase_progress,{completed:12,total:30,unit:'sessions'});
    await options.onProgress({phase:'summarize',scan:{completed:30,total:30},date:'2026-10-14',completed:2,total:4});
    await options.onProgress({phase:'model',event:'turn.started',completed:2,total:4});
    action=(await getStatus(config)).data_action;
    assert.equal(action.stage,'collecting');assert.equal(action.phase,'model');
    assert.deepEqual(action.phase_progress,{completed:2,total:4,unit:'days'});
    assert.ok(Number.isFinite(Date.parse(action.phase_started_at)));assert.ok(action.elapsed_ms>=0);
    await new Promise(resolve=>{finish=resolve;});
  };
  const accepted=requestRefresh(config,deps);
  while(!finish)await new Promise(resolve=>setImmediate(resolve));finish();await waitForAction(config);
  const action=(await getStatus(config)).data_action;
  assert.equal(action.action_id,accepted.action_id);assert.equal(action.state,'completed');
  assert.ok(action.phase_history.some(row=>row.phase==='collecting'&&row.elapsed_ms>=0));
  assert.ok(action.phase_history.some(row=>row.phase==='verifying'));
  const log=await fs.readFile(path.join(config.runtimeRoot,action.diagnostic_log),'utf8');
  const rows=log.trim().split('\n').map(line=>JSON.parse(line));
  assert.ok(rows.every(row=>row.action_id===accepted.action_id));
  assert.ok(rows.some(row=>row.stage==='collecting'&&row.phase_progress?.completed===12));
  assert.ok(rows.some(row=>row.event==='action-completed'&&row.state==='completed'));
  assert.ok(rows.some(row=>row.event==='action-released'&&row.state==='completed'));
  assert.equal(log.includes('never report this'),false);
});

test('synchronization lock timeout reports the actual wait and retains one local organization',async t=>{
  for(const [name,timeout,step,override] of [['default ten minutes',600000,150000,false],['shorter override',90000,30000,true],['immediate override',0,0,true]])await t.test(name,async sub=>{
    const config=await fixture(sub),calls=[],deps=dependencies(calls);let now=Date.now(),tries=0;
    sub.mock.method(Date,'now',()=>now);deps.syncBusyPollMs=0;
    if(override)deps.syncBusyTimeoutMs=timeout;
    const lock=path.join(config.runtimeRoot,'sync','sync.lock'),owner=JSON.stringify({pid:process.pid,instanceId:'healthy-background-transfer'});
    await fs.mkdir(path.dirname(lock),{recursive:true});await fs.writeFile(lock,owner);
    deps.runSync=async()=>{now+=step;tries++;return {state:'busy',busy:true};};
    await assert.rejects(runPush(config,deps),{code:'SYNC_BUSY_TIMEOUT'});
    const action=(await getStatus(config)).data_action;
    assert.equal(action.state,'failed');assert.equal(action.phase,'waiting_sync');
    assert.deepEqual(action.sync_wait,{elapsed_ms:timeout,timeout_ms:timeout,attempt:tries});
    assert.equal(tries,timeout?timeout/step:1);assert.equal(await fs.readFile(lock,'utf8'),owner);
    assert.equal(calls.filter(call=>call==='local-luna').length,1);
    assert.equal(calls.filter(call=>call==='local-publish').length,1);
    const rows=(await fs.readFile(path.join(config.runtimeRoot,action.diagnostic_log),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
    assert.ok(rows.some(row=>row.event==='action-error'&&row.error.code==='SYNC_BUSY_TIMEOUT'));
  });
});

test('failed model metadata survives a failed status write without recording source text or replacing the original error',async t=>{
  const config=await fixture(t),deps=dependencies([]),original=Object.assign(new Error('bearer private-token raw diary message'),{code:'MODEL_TIMEOUT',category:'transient'});
  const rename=fs.rename;
  deps.organizeSourcePacket=async()=>{
    t.mock.method(fs,'rename',async(...args)=>{
      if(args[1]===path.join(config.runtimeRoot,'action-status.json'))throw Object.assign(new Error('status inaccessible'),{code:'EIO'});
      return rename(...args);
    });
    throw original;
  };
  await assert.rejects(runPush(config,deps),error=>error===original);
  const logs=await fs.readdir(path.join(config.runtimeRoot,'logs','actions'));
  assert.equal(logs.length,1);
  const log=await fs.readFile(path.join(config.runtimeRoot,'logs','actions',logs[0]),'utf8');
  const rows=log.trim().split('\n').map(line=>JSON.parse(line));
  assert.ok(rows.some(row=>row.event==='action-error'&&row.error.code==='MODEL_TIMEOUT'&&row.error.category==='transient'));
  assert.ok(rows.some(row=>row.event==='status-write-failed'&&row.error.code==='EIO'));
  assert.equal(log.includes('private-token'),false);assert.equal(log.includes('raw diary message'),false);
});

test('a private diagnostic write failure stays visible in successful terminal status without aborting publication',async t=>{
  const config=await fixture(t),deps=dependencies([]);
  t.mock.method(fs,'appendFile',async()=>{throw Object.assign(new Error('diagnostic unavailable'),{code:'EIO'});});
  const result=await runRefresh(config,deps),action=(await getStatus(config)).data_action;
  assert.equal(result.sync.pending,false);assert.equal(action.state,'completed');
  assert.equal(action.diagnostic_error.code,'EIO');assert.equal(action.diagnostic_error.category,'action');
  assert.match(action.diagnostic_log,/^logs\/actions\/[0-9a-f-]{36}\.jsonl$/);
});

test('integration validation rejection remains visible during retry model activity and clears after successful validation or stage change',async t=>{
  const config=await fixture(t),deps=dependencies([]),receipt=crypto.randomUUID();
  deps.organizeIntegration=async(_,input,{onProgress})=>{
    await onProgress({phase:'integrating-projects-retry',event:'validation-failed',code:'INTEGRATION_MEMBER_COVERAGE',attempt:1,attempt_total:3,missing_members:2,duplicate_members:3,unknown_members:1,receipt_id:receipt});
    await onProgress({phase:'integrating-projects',attempt:2,attempt_total:3,completed:0,total:51,unit:'projects'});
    assert.equal((await getStatus(config)).data_action.event,null,'an eventless retry-start update does not repeat the previous rejection event');
    await onProgress({phase:'model',event:'turn.started'});
    let action=(await getStatus(config)).data_action;
    assert.equal(action.stage,'merging_projects');assert.equal(action.phase,'model');
    assert.deepEqual(action.last_validation_failure,{code:'INTEGRATION_MEMBER_COVERAGE',attempt:1,attempt_total:3,missing:2,duplicates:3,unknown:1,receipt_id:receipt});
    await onProgress({phase:'integrating-projects',event:'validation-completed',attempt:2,completed:51,total:51,unit:'projects'});
    action=(await getStatus(config)).data_action;
    assert.equal(action.last_validation_failure,null);assert.equal(action.code,null);
    assert.equal(action.missing_members,null);assert.equal(action.duplicate_members,null);assert.equal(action.unknown_members,null);assert.equal(action.receipt_id,null);
    // A major transition also clears a retained rejection even when an adapter
    // finishes successfully without emitting a validation-completed event.
    await onProgress({phase:'integrating-projects-retry',event:'validation-failed',code:'INVALID_INTEGRATION_GROUP',attempt:2,missing_members:1,duplicate_members:0,unknown_members:0});
    return {};
  };
  deps.publishIntegration=async()=>{
    const action=(await getStatus(config)).data_action;
    assert.equal(action.stage,'publishing_integrated');assert.equal(action.last_validation_failure,null);assert.equal(action.code,null);
    assert.equal(action.missing_members,null);assert.equal(action.duplicate_members,null);assert.equal(action.unknown_members,null);
    return {version:'integrated-one'};
  };
  await runRefresh(config,deps);
  const action=(await getStatus(config)).data_action;
  assert.equal(action.state,'completed');assert.equal(action.last_validation_failure,null);
  const rows=(await fs.readFile(path.join(config.runtimeRoot,action.diagnostic_log),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  assert.ok(rows.some(row=>row.phase==='model'&&row.last_validation_failure?.duplicates===3));
  assert.equal(rows.filter(row=>row.event==='validation-failed'&&row.code==='INTEGRATION_MEMBER_COVERAGE').length,1);
  assert.ok(rows.every(row=>row.phase!=='integrating-projects'||row.attempt!==2||row.detail_event!=='validation-failed'));
});
