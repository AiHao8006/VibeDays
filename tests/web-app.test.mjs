import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import * as model from '../web/timeline-model.js';
import {harness,fixtureResponse,project} from './helpers/web-app.mjs';

test('main date rail folds actual empty days and refreshes geometry when work arrives', async () => {
  let empty = true;
  const f = await harness({ responseTransform: (value,url) => {
    if (url.startsWith('/api/timeline')) value.days = value.days.map(day=>empty && day.date>='2026-10-05' && day.date<='2026-10-07' ? {...day,projects:[]} : day);
    return value;
  }});
  const gap = f.session.geometry.rows.find(row=>row.type==='gap');
  assert.equal(gap.date,'2026-10-05');assert.equal(gap.endDate,'2026-10-07');
  await f.session.navigateMiniDate('2026-10-06');await f.turn();
  const label = f.nodes.get('date-rail').children.find(node=>node.className.includes('date-range'));
  assert.ok(label);assert.equal(label.textContent,'10.05~10.07');
  assert.equal(label.attributes['aria-label'],'2026-10-05 ~ 2026-10-07');
  f.nodes.get('search').value='no matches';
  await f.nodes.get('search').dispatch('input');await f.turn();
  assert.equal(f.session.geometry.rows.filter(row=>row.type==='gap').length,1);
  empty=false;f.publication={revision:'two',epoch:'four'};f.status={state:'completed',timeline_revision:'two',source_epoch:'four'};await f.session.poll(true);await f.turn();
  assert.equal(f.session.geometry.rows.some(row=>row.type==='gap'),false);
});

test('a startup intent uses the visible sync button once after status and keeps published sync model-free', async () => {
  for (const action of ['refresh', 'sync']) {
    const f = await harness({ frontendHash: '#aidiary-action=' + 'a'.repeat(64), frontendResponse: async () => ({ status: 200, value: { action } }) });
    await f.turn();
    const endpoint = action === 'refresh' ? '/api/refresh' : '/api/sync';
    assert.equal(f.calls.filter(url => url === endpoint).length, 1);
    assert.ok(f.calls.indexOf('/api/status') < f.calls.indexOf('/api/frontend-actions/consume'));
    assert.ok(f.calls.indexOf('/api/frontend-actions/consume') < f.calls.indexOf(endpoint));
    assert.equal(f.calls.includes(action === 'refresh' ? '/api/sync' : '/api/refresh'), false);
    await f.session.poll(true);
    assert.equal(f.calls.filter(url => url === endpoint).length, 1);
  }
});

test('startup intent waits for a successful status read and does not queue a duplicate running action', async () => {
  let unavailable = true;
  const f = await harness({ frontendHash: '#aidiary-action=' + 'b'.repeat(64), statusResponse: async value => ({ status: unavailable ? 503 : 200, value }) });
  assert.equal(f.calls.includes('/api/frontend-actions/consume'), false);
  unavailable = false;
  f.status = { state: 'running', data_action: { state: 'running', action: 'refresh' } };
  await f.session.poll(true);
  assert.equal(f.calls.filter(url => url === '/api/frontend-actions/consume').length, 1);
  assert.equal(f.calls.includes('/api/refresh'), false);
});

test('published-data handoff describes a model-free request and confirms its own background wait', async () => {
  for (const uiLanguage of ['en', 'zh']) {
    const previous = { state: 'completed', timeline_revision: 'one', source_epoch: 'four', data_action: { action_id: 'previous-full-sync', action: 'refresh', state: 'completed', phase: 'done' }, sync: { state: 'synced', pending: false, started_at: 'previous-transfer', diagnostics: { action_id: 'previous-transfer', log_path: 'logs/actions/previous-transfer.jsonl' } } };
    const f = await harness({ uiLanguage, initialStatus: previous, frontendHash: '#aidiary-action=' + 'c'.repeat(64), frontendResponse: async () => ({ status: 200, value: { action: 'sync' } }), syncResponse: async () => ({ status: 202, value: { accepted: true, action: 'sync', action_id: 'published-request' } }) });
    const detail = () => f.nodes.get('status-detail').textContent;
    assert.match(detail(), /Preparing published-data transfer|准备传输已发布数据/);
    assert.doesNotMatch(detail(), /This full sync|Requesting sync: upload|integrate diaries|本次完整同步|正在请求同步：上传本机新增文字/);
    assert.doesNotMatch(f.nodes.get('announcement').textContent, /organizing|merging|整理|合并/);
    f.status = { ...previous, published_sync: { action_id: 'published-request', action: 'sync', state: 'running', phase: 'waiting_sync', diagnostic_log: 'logs/actions/published-request.jsonl' } };
    f.advance(30000); await f.session.poll(true);
    assert.match(detail(), /Waiting for background transfer|等待后台传输/);
    assert.doesNotMatch(detail(), /Unable to confirm whether sync started|暂时无法确认同步是否已启动|This full sync|本次完整同步尚未/);
    assert.match(detail(), /Most recent full sync|最近一次完整同步/);
    assert.match(detail(), /published-request/);
    assert.equal(f.nodes.get('sync').attributes['aria-busy'], 'true');
    assert.equal(f.calls.filter(url => url === '/api/sync').length, 1); assert.equal(f.calls.includes('/api/refresh'), false);
  }
});

test('the initial illustration covers a pending first read and clears on the first diary frame without waiting for status',async()=>{
  const gate=Promise.withResolvers();
  const f=await harness({autoStart:false,statusResponse:value=>gate.promise.then(()=>({status:200,value}))});
  f.delayed=true;
  const opening=f.session.startDiary();await f.turn();
  assert.equal(f.session.timeline,null);
  assert.equal(f.nodes.get('loading').hidden,false);
  assert.equal(f.nodes.get('journal').attributes['aria-busy'],'true');
  assert.equal(f.nodes.get('empty').hidden,true);
  assert.ok(f.waits.length);
  f.delayed=false;for(const read of f.waits)read.resolve();
  await f.turn();await f.turn();
  assert.ok(f.nodes.get('bubbles').querySelectorAll('.bubble').length);
  assert.equal(f.nodes.get('loading').hidden,true);
  assert.equal(f.nodes.get('journal').attributes['aria-busy'],'false');
  gate.resolve();await opening;
  await f.session.showProject('a');
  assert.equal(f.nodes.get('loading').hidden,true,'later project navigation does not replace existing content');
});

test('empty and failed first reads remove the illustration, and a pending retry shows it again',async()=>{
  const empty=await harness({responseTransform:value=>({...value,days:[],projects:[],segments:[]})});
  assert.equal(empty.nodes.get('loading').hidden,true);
  assert.equal(empty.nodes.get('journal').attributes['aria-busy'],'false');
  assert.equal(empty.nodes.get('empty').hidden,false);
  let failed=true;
  const f=await harness({readStatus:url=>failed&&url.startsWith('/api/timeline')?503:200});
  assert.equal(f.nodes.get('loading').hidden,true);
  assert.equal(f.nodes.get('journal').attributes['aria-busy'],'false');
  assert.equal(f.nodes.get('empty').hidden,false);
  assert.equal(f.nodes.get('retry').hidden,false);
  failed=false;f.delayed=true;
  const retry=f.nodes.get('retry').dispatch('click');await f.turn();
  assert.equal(f.nodes.get('loading').hidden,false);
  assert.equal(f.nodes.get('empty').hidden,true);
  f.delayed=false;for(const read of f.waits)read.resolve();await retry;
  assert.equal(f.nodes.get('loading').hidden,true);
  assert.ok(f.session.timeline);
});

test('a legacy manual project without diaries remains navigable and never stalls polling or return to all projects', async () => {
  for (const windowWidth of [1200, 390]) {
    const f = await harness({ windowWidth, viewportWidth: windowWidth === 390 ? 292 : 800, responseTransform(value, url) {
      value.project_catalog = [{ id: 'a', name: 'a' }, { id: 'b', name: 'b' }, { id: 'manual-empty', name: 'Empty legacy project', manual: true, kind: 'external' }];
      if (url.includes('/projects/manual-empty/history')) { value.project = value.project_catalog.at(-1); value.projects = []; value.days = []; value.segments = []; value.range = { from: value.today, to: value.today }; }
      return value;
    } });
    await f.session.showProject('manual-empty');
    assert.equal(f.session.selectedProject, 'manual-empty'); assert.equal(f.session.snake.cells.length, 0); assert.equal(f.nodes.get('empty').hidden, false);
    f.session.onScroll(); await f.turn(); await f.session.poll(true); await f.flushTimers();
    assert.equal(f.session.selectedProject, 'manual-empty'); assert.ok(f.calls.filter(url => url === '/api/status').length < 10, 'empty histories never recursively poll');
    await f.session.showAll(); assert.equal(f.session.selectedProject, null); assert.ok(f.nodes.get('bubbles').querySelectorAll('.bubble').length > 0);
    await f.session.showProject('a'); assert.equal(f.session.selectedProject, 'a'); assert.ok(f.session.snake.cells.some(cell => cell.project));
  }
});

test('a renamed catalog refreshes previously discovered sidebar names even outside the visible date range', async () => {
  const f = await harness();
  f.session.discover({ project_catalog: [{ id: 'a', name: 'New project name' }, { id: 'b', name: 'b' }], projects: [] });
  const button = f.nodes.get('projects').children.find(node => node.dataset.projectId === 'a');
  assert.equal(button.title, 'New project name'); assert.match(button.textContent, /New project name/);
});

test('first diary rendering precedes both startup frames and never waits for status, preferences or extension discovery',async()=>{
  for(const blocked of ['status','preferences','extensions'])for(const windowWidth of [1200,390]){
    const gate=Promise.withResolvers();
    const wait=value=>gate.promise.then(()=>({status:200,value}));
    const f=await harness({autoStart:false,manualFrames:true,windowWidth,viewportWidth:windowWidth===390?292:800,
      ...(blocked==='status'?{statusResponse:wait}:blocked==='preferences'?{preferencesResponse:wait}:{extensionDiscoveryResponse:wait})});
    const opening=f.session.startDiary();await f.turn();
    assert.ok(f.session.timeline,`${blocked}, ${windowWidth}px: timeline loads independently`);
    assert.ok(f.nodes.get('bubbles').querySelectorAll('.bubble').length>0);
    assert.equal(f.calls.includes('/api/status'),true,'status starts once the diary has rendered');
    assert.equal(f.calls.includes('/api/extensions'),false,'extension discovery starts after the diary frame');
    await f.flushFrames();
    assert.equal(f.calls.includes('/api/status'),true,'status does not depend on a painting callback');
    await f.flushFrames();
    assert.equal(f.calls.includes('/api/status'),true);
    assert.equal(f.calls.includes('/api/extensions'),true);
    assert.ok(f.session.timeline);
    gate.resolve();await opening;await f.session.featuresRead;
    assert.equal(f.calls.filter(url=>url.startsWith('/api/timeline')).length,1,'the first status confirms the version already displayed');
    assert.equal(f.transports.some(call=>call.options.method==='POST'),false);
  }
});

test('the quick language preference applies before deferred startup work and a later status publication refreshes the displayed epoch',async()=>{
  const f=await harness({autoStart:false,manualFrames:true,uiLanguage:'en'}),opening=f.session.startDiary();await f.turn();
  assert.equal(f.language,'en');assert.ok(f.session.timeline);
  f.publication={revision:'two',epoch:'new-epoch'};f.status={state:'completed',timeline_revision:'two',source_epoch:'new-epoch'};
  await f.flushFrames();await f.flushFrames();await opening;await f.session.featuresRead;
  assert.equal(f.session.timeline.source_epoch,'new-epoch');assert.equal(f.session.timeline.data_revision,'two');
  assert.equal(f.nodes.get('stage').dataset.sourceEpoch,'new-epoch');
});

test('failed optional discovery leaves diary reading and later status polling available',async()=>{
  const f=await harness({extensionDiscoveryResponse:async()=>({status:503,value:null})});
  assert.ok(f.session.timeline);f.status={state:'running',timeline_revision:'one',source_epoch:'four',data_action:{state:'running',action:'refresh',phase:'uploading'}};
  await f.session.pollStatus(true);
  assert.equal(f.nodes.get('status-label').textContent,'上传');
  assert.ok(f.nodes.get('bubbles').querySelectorAll('.bubble').length>0);
});

test('a failed first diary read still boots status and extensions and an explicit retry restores the saved reading',async()=>{
  const first=await harness();await first.session.loadWindow('2026-03-20',{locate:true});first.pagehide();
  const anchor=first.session.readingAnchor();let unavailable=true;
  const f=await harness({storage:first.storage,readStatus:url=>unavailable&&url.startsWith('/api/timeline')?503:200});
  assert.equal(f.session.timeline,null);assert.equal(f.nodes.get('retry').hidden,false);
  assert.equal(f.calls.filter(url=>url.startsWith('/api/timeline')).length,1,'startup failure is not immediately duplicated by its first status poll');
  assert.equal(f.calls.includes('/api/status'),true);assert.equal(f.calls.includes('/api/extensions'),true);
  unavailable=false;await f.nodes.get('retry').dispatch('click');
  assert.ok(f.session.timeline);assert.equal(f.session.readingAnchor().date,anchor.date);
  assert.ok(Math.abs(f.session.readingAnchor().fraction-anchor.fraction)<.001);
  assert.equal(f.nodes.get('retry').hidden,true);
});

test('the real startup interval recovers a failed first read and its saved project without a page or service restart',async()=>{
  for(const windowWidth of [1200,390]){
    const options={windowWidth,viewportWidth:windowWidth===390?292:800};
    const first=await harness(options);await first.session.showProject('a');first.pagehide();
    let unavailable=true;
    const f=await harness({...options,storage:first.storage,readStatus:url=>unavailable&&url.startsWith('/api/timeline')?503:200});
    assert.equal(f.session.timeline,null);assert.equal(f.nodes.get('retry').hidden,false);
    unavailable=false;f.advance(2499);await f.tickIntervals();
    assert.equal(f.calls.filter(url=>url.startsWith('/api/timeline')).length,1);
    f.advance(1);await f.tickIntervals();
    assert.ok(f.session.timeline);assert.equal(f.session.selectedProject,'a');assert.equal(f.nodes.get('retry').hidden,true);
    assert.ok(f.nodes.get('bubbles').querySelectorAll('.bubble').length>0);assert.equal(f.reloads,0);
    assert.equal(f.transports.some(call=>call.options.method==='POST'&&call.url!=='/api/diagnostics'),false);
  }
});

test('failed first reads back off to thirty seconds while manual Retry reading bypasses the wait',async()=>{
  let unavailable=true;
  const f=await harness({readStatus:url=>unavailable&&url.startsWith('/api/timeline')?503:200});
  let reads=1;
  for(const delay of [2500,5000,10000,20000,30000,30000]){
    f.advance(delay-1);await f.tickIntervals();assert.equal(f.calls.filter(url=>url.startsWith('/api/timeline')).length,reads);
    f.advance(1);await f.tickIntervals();assert.equal(f.calls.filter(url=>url.startsWith('/api/timeline')).length,++reads);
  }
  unavailable=false;await f.nodes.get('retry').dispatch('click');assert.ok(f.session.timeline);
  f.advance(60000);await f.tickIntervals();assert.equal(f.calls.filter(url=>url.startsWith('/api/timeline')).length,reads+1);
});

test('a slow automatic content retry neither duplicates navigation requests nor blocks live status',async()=>{
  let unavailable=true;
  const f=await harness({readStatus:url=>unavailable&&url.startsWith('/api/timeline')?503:200});
  unavailable=false;f.delayed=true;f.advance(2500);
  const recovering=f.tickIntervals();await f.turn();assert.equal(f.waits.length,1);
  assert.equal(f.nodes.get('empty').hidden,false,'the failure remains visible during a background retry');
  f.status={state:'running',data_action:{state:'running',action:'refresh',phase:'uploading'}};
  f.advance(10000);await f.tickIntervals();
  assert.equal(f.nodes.get('status-label').textContent,'上传');assert.equal(f.waits.length,1);
  assert.equal(f.calls.filter(url=>url.startsWith('/api/timeline')).length,2);
  f.delayed=false;f.waits[0].resolve();await recovering;assert.ok(f.session.timeline);
});

test('first-read recovery permits the configured startup action only after content loads and only once',async()=>{
  let unavailable=true;
  const f=await harness({initialStatus:{state:'idle',timeline_revision:'one',source_epoch:'four',auto_refresh_on_open:true},readStatus:url=>unavailable&&url.startsWith('/api/timeline')?503:200});
  assert.equal(f.calls.includes('/api/refresh'),false);
  unavailable=false;f.advance(2500);await f.tickIntervals();assert.ok(f.session.timeline);
  f.advance(10000);await f.tickIntervals();f.advance(10000);await f.tickIntervals();
  assert.equal(f.calls.filter(url=>url==='/api/refresh').length,1);
});

test('first-read diagnostics distinguish connection, JSON, HTTP and timeout failures without diary content',async()=>{
  for(const kind of ['connection','json','http','timeout']){
    const f=await harness({autoStart:false,
      readStatus:url=>{if(url.startsWith('/api/timeline')){if(kind==='connection')throw new TypeError('private connection detail');if(kind==='http')return 503;}return 200;},
      responseTransform:value=>{if(kind==='json')throw new SyntaxError('private response body');return value;}});
    if(kind==='timeout')f.delayed=true;
    const opening=f.session.startDiary();await f.turn();if(kind==='timeout')await f.flushRequestTimeouts();await opening;await f.session.featuresRead;
    const log=JSON.parse(f.transports.find(call=>call.url==='/api/diagnostics').options.body);
    assert.equal(log.category,kind);assert.equal(typeof log.elapsed_ms,'number');
    assert.equal(log.code,{connection:'DIARY_CONNECTION_FAILED',json:'DIARY_RESPONSE_INVALID',http:'DIARY_HTTP_FAILED',timeout:'DIARY_READ_TIMEOUT'}[kind]);
    if(kind==='http')assert.equal(log.http_status,503);if(kind==='json')assert.equal(log.http_status,200);
    assert.doesNotMatch(JSON.stringify(log),/private|response body|connection detail/);
  }
});

test('slow startup keeps loading through timeouts, retries automatically and preserves explicit errors',async()=>{
  for(const uiLanguage of ['zh','en'])for(const windowWidth of [1200,390]){
    const f=await harness({autoStart:false,uiLanguage,windowWidth});f.delayed=true;
    const opening=f.session.startDiary();await f.turn();await f.flushRequestTimeouts();await opening;await f.session.featuresRead;
    assert.equal(f.session.timeline,null);
    assert.equal(f.nodes.get('loading').hidden,false);
    assert.equal(f.nodes.get('empty').hidden,true);
    assert.equal(f.nodes.get('status').dataset.state,'active');
    assert.doesNotMatch(f.nodes.get('status-label').textContent,/无法|暂停|unavailable|paused/i);
    assert.doesNotMatch(f.nodes.get('status-detail').textContent,/无法读取|Unable to read/);
    f.delayed=false;f.advance(2500);await f.tickIntervals();
    assert.ok(f.session.timeline);assert.equal(f.nodes.get('loading').hidden,true);
    assert.equal(f.calls.filter(url=>url==='/api/refresh').length,0);
  }
  const failed=await harness({readStatus:url=>url.startsWith('/api/timeline')?503:200});
  assert.equal(failed.nodes.get('status').dataset.state,'failed');
  assert.equal(failed.nodes.get('loading').hidden,true);
  assert.match(failed.nodes.get('empty').textContent,/无法读取/);
});

test('a startup status timeout keeps loading while explicit HTTP status errors stay visible',async()=>{
  let stalled=true;
  const f=await harness({autoStart:false,statusResponse:async value=>({status:200,value:stalled?new Promise(()=>{}):value})});
  f.delayed=true;const opening=f.session.startDiary();await f.turn();
  const polling=f.session.pollStatus(true,{initialRead:true,statusOnly:true});await f.turn();
  stalled=false;await f.flushRequestTimeouts();await polling;await opening;await f.session.featuresRead;
  assert.equal(f.nodes.get('loading').hidden,false);
  assert.equal(f.nodes.get('status').dataset.state,'active');
  assert.doesNotMatch(f.nodes.get('status-label').textContent,/无法|暂停|unavailable|paused/i);
  const failed=await harness({statusResponse:async()=>({status:503,value:{}})});
  assert.equal(failed.nodes.get('status-label').textContent,'状态暂不可用');
});

test('an expired demo session does not loop automatic retries against its retired token',async()=>{
  const f=await harness({demo:true,readStatus:url=>url.startsWith('/api/timeline')?410:200});
  const reads=f.calls.filter(url=>url.startsWith('/api/timeline')).length;
  f.advance(60000);await f.tickIntervals();assert.equal(f.calls.filter(url=>url.startsWith('/api/timeline')).length,reads);
  assert.equal(f.calls.filter(url=>url==='/api/demo/session').length,1);
  assert.doesNotMatch(f.nodes.get('empty').textContent,/重新启动服务|restart the service/);
});

test('Cursor awaiting states explain the selected model without starting a model action', async () => {
  const f = await harness();
  f.status = { state: 'idle', cursor: { state: 'awaiting_export' } }; await f.session.poll(true);
  assert.match(f.nodes.get('status-detail').textContent, /Cursor · Grok 4.7 \/ Low/);
  assert.match(f.nodes.get('status-detail').textContent, /等待导入真实 Cursor 记录/);
  f.status = { state: 'idle', cursor: { state: 'awaiting_grok' } }; await f.session.poll(true);
  assert.match(f.nodes.get('status-detail').textContent, /请在 Cursor 完成待整理记录/);
  f.status = { state: 'idle', cursor: { state: 'ready', model: 'gpt-6-luna', backend: 'codex-luna' } }; await f.session.poll(true);
  assert.match(f.nodes.get('status-detail').textContent, /Cursor · Luna \/ High/);
  assert.doesNotMatch(f.nodes.get('status-detail').textContent, /Grok/);
  assert.equal(f.transports.some(call => call.options.method === 'POST'), false);
});

test('opening, browsing and status polling remain read-only beside a small explicit sync control', async () => {
  const f = await harness();
  await f.session.poll(true);
  await f.session.showProject('a'); await f.session.showAll();
  assert.equal(f.transports.some(call => call.options.method === 'POST'), false);
  assert.equal(f.calls.some(url => ['/api/update', '/api/push', '/api/refresh'].includes(url)), false);
  assert.equal(f.nodes.has('push'), false); assert.equal(f.nodes.has('refresh'), false);
  const html = await fs.readFile(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /data-actions|id="(?:push|refresh)"|\$aidiary/);
  assert.match(html, /id="sync"[^>]*aria-label="Sync diary"/);
  assert.match(html, /id="sync"[^>]*type="button"[^>]*aria-controls="status-content"[^>]*aria-expanded="false"/);
  assert.doesNotMatch(html.match(/<button\b[^>]*id="sync"[^>]*>/)?.[0] || '', /\btitle\s*=/);
  assert.equal(f.nodes.get('sync').attributes.title, undefined);
  assert.equal(f.nodes.get('sync').title, undefined);
  assert.match(html, /id="status-content"[^>]*role="region"[^>]*hidden/);
  assert.doesNotMatch(html, /status-info|status-dot|<summary\b/);
  assert.equal(f.nodes.has('status-dot'),false);assert.equal(f.nodes.get('status-content').hidden,true);
  assert.equal(f.nodes.get('sync').disabled, false);
  assert.match(html, /id="retry" hidden>Retry reading/);
});

test('agent action progress keeps the single control focusable for details while failures allow retry', async () => {
  const f = await harness();
  f.status = { state: 'running', timeline_revision: 'one', source_epoch: 'four', data_action: { state: 'running', action: 'push', phase: 'organizing_local' } };
  await f.session.poll(true);
  assert.equal(f.nodes.get('status-label').textContent, '整理记录');
  assert.match(f.nodes.get('status-detail').textContent, /推送 · 整理记录/);
  assert.doesNotMatch(f.nodes.get('status-detail').textContent, /\$aidiary/);
  assert.equal(f.nodes.get('sync').disabled, false);
  assert.equal(f.nodes.get('sync').attributes['aria-busy'],'true');
  assert.match(f.nodes.get('status-detail').textContent, /整理记录/);
  await f.nodes.get('sync').dispatch('click');assert.equal(f.nodes.get('status-content').hidden,false);
  f.status = { state: 'failed', error: '合成整理失败', timeline_revision: 'one', source_epoch: 'four', data_action: { state: 'failed', action: 'refresh' } };
  await f.session.poll(true);
  assert.match(f.nodes.get('status-detail').textContent, /合成整理失败/);
  assert.match(f.nodes.get('status-detail').textContent, /点击同步可重试/);
  assert.equal(f.nodes.get('sync').disabled, false);
  assert.equal(f.nodes.get('sync').attributes['aria-label'], '重试同步日记');
  assert.equal(f.nodes.get('retry').hidden, true);
  await f.nodes.get('retry').dispatch('click');
  f.status = { state: 'completed', timeline_revision: 'one', source_epoch: 'four' }; await f.session.poll(true);
  assert.doesNotMatch(f.nodes.get('status-detail').textContent, /\$aidiary/);
  assert.equal(f.nodes.get('retry').hidden, true);
  const viewer = await harness({ initialStatus: { state: 'idle', view_only: true, timeline_revision: 'one', source_epoch: 'four' } });
  assert.equal(viewer.nodes.get('sync').disabled, false);
  assert.match(viewer.nodes.get('status-detail').textContent, /纯查看模式/);
  await viewer.nodes.get('sync').dispatch('click');
  assert.equal(viewer.nodes.get('status-content').hidden,false);assert.equal(viewer.nodes.get('sync').attributes['aria-expanded'],'true');
  assert.ok(viewer.session.timeline.days.length);
  for (const fixture of [f, viewer]) {
    assert.equal(fixture.nodes.has('push'), false); assert.equal(fixture.nodes.has('refresh'), false);
    assert.equal(fixture.transports.some(call => call.options.method === 'POST'), false);
  }
});

test('sync click requests the full refresh once, tracks phases and refreshes published data on completion', async () => {
  let finishRequest;
  const f=await harness({syncResponse:()=>new Promise(resolve=>{finishRequest=resolve;})}),sync=f.nodes.get('sync'),before=f.session.readingAnchor();
  const started=sync.dispatch('click');
  assert.equal(sync.disabled,false);assert.equal(sync.attributes['aria-busy'],'true');
  assert.equal(sync.attributes['aria-expanded'],'true');assert.equal(f.nodes.get('status-content').hidden,false);
  await sync.dispatch('click');
  assert.equal(sync.attributes['aria-expanded'],'false');assert.equal(f.nodes.get('status-content').hidden,true);
  await sync.dispatch('click');assert.equal(f.nodes.get('status-content').hidden,false);
  const writes=()=>f.transports.filter(call=>call.options.method==='POST');
  assert.equal(writes().length,1);assert.equal(writes()[0].url,'/api/refresh');
  assert.equal(writes()[0].options.headers['Content-Type'],'application/json');assert.equal(writes()[0].options.body,'{}');
  f.status={state:'running',timeline_revision:'one',source_epoch:'four',data_action:{state:'running',action:'refresh',phase:'pulling',started_at:'new-action'}};
  finishRequest({status:202,value:{accepted:true,action:'refresh'}});await started;
  assert.equal(sync.disabled,false);assert.equal(sync.attributes['aria-busy'],'true');assert.equal(f.nodes.get('status-label').textContent,'拉取');
  assert.equal(f.nodes.get('status-content').hidden,false,'polling preserves an open status panel');
  assert.match(f.nodes.get('status-detail').textContent,/拉取/);
  f.status={state:'running',timeline_revision:'one',source_epoch:'four',data_action:{state:'running',action:'refresh',phase:'merging_days',started_at:'new-action'}};
  await f.session.poll(true);assert.equal(f.nodes.get('status-label').textContent,'归并日记');assert.match(f.nodes.get('status-detail').textContent,/同步 · 归并日记/);
  assert.match(f.nodes.get('status-detail').textContent,/归并日记/);
  f.publication={revision:'two',epoch:'four'};
  f.status={state:'completed',timeline_revision:'two',source_epoch:'four',sync:{state:'synced'},data_action:{state:'completed',action:'refresh',phase:'done',started_at:'new-action'}};
  await f.session.poll(true);
  assert.equal(sync.disabled,false);assert.equal(sync.attributes['aria-busy'],'false');
  assert.equal(f.nodes.get('status-content').hidden,true,'successful completion closes the status panel');
  assert.equal(sync.attributes['aria-expanded'],'false');
  assert.equal(f.session.timeline.data_revision,'two');assertAnchorUnchanged(f,before);assert.equal(writes().length,1);
});

test('successful sync collapses details despite retained hover and focus, and a fresh page stays collapsed',async()=>{
  for(const uiLanguage of ['en','zh'])for(const windowWidth of [1200,390]){
    const completed={state:'completed',timeline_revision:'one',source_epoch:'four',data_action:{state:'completed',action:'refresh',phase:'done'},sync:{state:'synced',pending:false}};
    const fresh=await harness({uiLanguage,windowWidth,initialStatus:completed});assert.equal(fresh.nodes.get('status-content').hidden,true);
    const f=await harness({uiLanguage,windowWidth,initialStatus:{...completed,state:'running',data_action:{state:'running',action:'refresh',phase:'uploading'},sync:{state:'syncing',pending:true}}});
    const status=f.nodes.get('status'),sync=f.nodes.get('sync');
    await status.dispatch('pointerenter');await status.dispatch('focusin');await sync.dispatch('click');assert.equal(f.nodes.get('status-content').hidden,false);
    f.status=completed;await f.session.poll(true);assert.equal(f.nodes.get('status-content').hidden,true);assert.equal(sync.attributes['aria-expanded'],'false');
    await f.session.poll(true);assert.equal(f.nodes.get('status-content').hidden,true);
    await status.dispatch('pointerleave');await f.flushTimers();await status.dispatch('pointerenter');assert.equal(f.nodes.get('status-content').hidden,false);
  }
});

test('sync details remain readable through pending uploads and failures, then close after verified recovery',async()=>{
  const f=await harness({initialStatus:{state:'running',timeline_revision:'one',source_epoch:'four',data_action:{action:'refresh',state:'running',phase:'uploading'},sync:{state:'syncing',pending:true}}});
  await f.nodes.get('sync').dispatch('click');
  const completed={state:'completed',timeline_revision:'one',source_epoch:'four',data_action:{action:'refresh',state:'completed',phase:'done'}};
  f.status={...completed,sync:{state:'pending',pending:true}};
  await f.session.poll(true);assert.equal(f.nodes.get('status-content').hidden,false);
  f.status={...completed,sync:{state:'failed',pending:true}};await f.session.poll(true);assert.equal(f.nodes.get('status-content').hidden,false);
  f.status={...completed,sync:{state:'synced',pending:false}};await f.session.poll(true);assert.equal(f.nodes.get('status-content').hidden,true);
});

test('an accepted sync stays busy while startup status is stale and also recognizes external action progress', async () => {
  const f=await harness();await f.nodes.get('sync').dispatch('click');
  assert.equal(f.nodes.get('sync').disabled,false);assert.equal(f.nodes.get('sync').attributes['aria-busy'],'true');assert.equal(f.nodes.get('status-label').textContent,'准备同步');
  await f.nodes.get('sync').dispatch('click');assert.equal(f.transports.filter(call=>call.options.method==='POST').length,1);
  f.status={state:'idle',timeline_revision:'one',source_epoch:'four',data_action:{state:'running',action:'refresh',phase:'uploading',started_at:'external-action'}};
  await f.session.poll(true);assert.equal(f.nodes.get('sync').disabled,false);assert.equal(f.nodes.get('sync').attributes['aria-busy'],'true');assert.equal(f.nodes.get('status-label').textContent,'上传');
  f.status={state:'failed',error:'合成启动失败',timeline_revision:'one',source_epoch:'four',data_action:{state:'failed',action:'refresh',started_at:'external-action'}};
  await f.session.poll(true);assert.equal(f.nodes.get('sync').disabled,false);assert.match(f.nodes.get('status-detail').textContent,/合成启动失败/);
});

test('sync request failure preserves content and reading retry while the same sync control can retry', async () => {
  let attempt=0;
  const f=await harness({syncResponse:async()=>++attempt===1?{status:503,value:{error:'UPDATE_UNAVAILABLE'}}:{status:202,value:{accepted:true,action:'refresh'}}});
  const content=f.nodes.get('bubbles').replacements,before=f.session.readingAnchor(),sync=f.nodes.get('sync');
  await sync.dispatch('click');
  assert.equal(sync.disabled,false);assert.match(f.nodes.get('status-detail').textContent,/同步暂时无法启动/);
  assert.equal(f.nodes.get('bubbles').replacements,content);assertAnchorUnchanged(f,before);
  await sync.dispatch('click');assert.equal(attempt,2);assert.equal(sync.disabled,false);assert.equal(sync.attributes['aria-busy'],'true');
  f.status={state:'running',timeline_revision:'one',source_epoch:'four',data_action:{state:'running',action:'refresh',phase:'pulling',started_at:'retry-action'}};
  await f.session.poll(true);assert.doesNotMatch(f.nodes.get('status-detail').textContent,/暂时无法启动/);
});

test('unconfirmed sync startup becomes retryable without losing the current diary',async()=>{
  const f=await harness(),before=f.session.timeline;
  await f.nodes.get('sync').dispatch('click');f.advance(16000);await f.session.poll(true);
  assert.equal(f.nodes.get('sync').disabled,false);assert.match(f.nodes.get('status-detail').textContent,/无法确认同步是否已启动/);
  assert.equal(f.session.timeline,before);
});

test('busy and view-only clicks only toggle the same status panel and never request a data action',async()=>{
  for(const initialStatus of [
    {state:'running',timeline_revision:'one',source_epoch:'four',data_action:{state:'running',action:'refresh',phase:'uploading'}},
    {state:'idle',timeline_revision:'one',source_epoch:'four',view_only:true},
  ]) {
    const f=await harness({initialStatus}),sync=f.nodes.get('sync');
    sync.focus();assert.equal(f.activeElement,sync);assert.equal(sync.disabled,false);
    await sync.dispatch('click',{detail:0});assert.equal(sync.attributes['aria-expanded'],'true');assert.equal(f.nodes.get('status-content').hidden,false);
    await f.session.poll(true);assert.equal(f.nodes.get('status-content').hidden,false);
    await sync.dispatch('click',{detail:0});assert.equal(sync.attributes['aria-expanded'],'false');assert.equal(f.nodes.get('status-content').hidden,true);
    assert.equal(f.transports.some(call=>call.options.method==='POST'),false);
  }
});

test('keyboard-generated button click starts sync and Escape or outside click dismisses only the status panel',async()=>{
  const f=await harness(),sync=f.nodes.get('sync');sync.focus();
  await sync.dispatch('click',{detail:0});assert.equal(sync.attributes['aria-expanded'],'true');
  const writes=()=>f.transports.filter(call=>call.options.method==='POST').length;
  assert.equal(writes(),1);
  await f.documentEvent('click',{target:f.nodes.get('status-detail')});assert.equal(sync.attributes['aria-expanded'],'true');
  await f.documentEvent('keydown',{key:'Escape'});assert.equal(sync.attributes['aria-expanded'],'false');assert.equal(f.activeElement,sync);
  await sync.dispatch('click',{detail:0});assert.equal(sync.attributes['aria-expanded'],'true');assert.equal(writes(),1);
  await f.documentEvent('click',{target:f.nodes.get('timeline-scroll')});assert.equal(sync.attributes['aria-expanded'],'false');assert.equal(writes(),1);
  const closedAnchor=f.session.readingAnchor();await f.session.poll(true);assert.equal(sync.attributes['aria-expanded'],'false');assertAnchorUnchanged(f,closedAnchor);
});

test('hover exposes measured stage progress, exact dates, completed stages and diagnostic references without submitting',async()=>{
  const started='2026-10-22T12:01:02Z',phaseStarted='2026-10-22T12:02:20Z';
  const f=await harness({initialStatus:{state:'running',timeline_revision:'one',source_epoch:'four',date:'2026-10-14',chunks:4,chunk:2,data_action:{state:'running',action:'refresh',action_id:'hover-action',stage:'collecting',phase:'reducing',started_at:started,phase_started_at:phaseStarted,updated_at:phaseStarted,diagnostic_log:'logs/actions/hover-action.jsonl',phase_progress:{completed:2,total:10,unit:'days'},phase_history:[{phase:'pulling',finished_at:phaseStarted,elapsed_ms:4000}]} ,sync:{state:'synced',pending:true},integration:{state:'stale',usable:false}}});
  const status=f.nodes.get('status'),sync=f.nodes.get('sync'),detail=f.nodes.get('status-detail');
  await status.dispatch('pointerenter');
  assert.equal(f.nodes.get('status-content').hidden,false);assert.equal(sync.attributes['aria-expanded'],'true');
  assert.equal(sync.attributes.title, undefined);assert.equal(sync.title, undefined);
  assert.match(detail.textContent,/当前阶段进度：2 \/ 10 天/);assert.match(detail.textContent,/最近一次完整同步开始时间：10月22日.*12:01/);
  assert.match(detail.textContent,/阶段开始时间：10月22日.*12:02/);assert.match(detail.textContent,/进度更新时间：10月22日.*12:02/);
  assert.match(detail.textContent,/已完成阶段：拉取.*10月22日.*12:02/);assert.doesNotMatch(detail.textContent,/已用时|距上次进度更新|\(4 秒\)/);
  assert.match(detail.textContent,/片段 2 \/ 4/);assert.match(detail.textContent,/当前阶段：采集本端记录/);
  assert.match(detail.textContent,/尚有待上传内容：是/);assert.match(detail.textContent,/整合日记可用：否/);
  assert.match(f.nodes.get('status-detail').textContent,/操作编号：hover-action/);assert.match(f.nodes.get('status-detail').textContent,/诊断日志：logs\/actions\/hover-action.jsonl/);
  assert.doesNotMatch(detail.textContent,/各端摘要已同步|\d+\s*%/);
  assert.equal(f.transports.some(call=>call.options.method==='POST'),false);
  await status.dispatch('pointerleave');await f.flushTimers();assert.equal(f.nodes.get('status-content').hidden,true);
  await status.dispatch('focusin');assert.equal(f.nodes.get('status-content').hidden,false);
  await f.documentEvent('keydown',{key:'Escape'});assert.equal(f.nodes.get('status-content').hidden,true);
  await status.dispatch('pointerleave');await f.flushTimers();assert.equal(f.nodes.get('status-content').hidden,true,'leaving the icon does not undo Escape dismissal while focus remains');
});

test('hover leaves an explicitly opened sync panel pinned while unmeasured phases report uncertainty',async()=>{
  const f=await harness({initialStatus:{state:'running',timeline_revision:'one',source_epoch:'four',data_action:{state:'running',action:'refresh',phase:'merging_projects'}}});
  await f.nodes.get('status').dispatch('pointerenter');assert.match(f.nodes.get('status-detail').textContent,/尚无可计量的总数/);
  await f.nodes.get('sync').dispatch('click');await f.nodes.get('status').dispatch('pointerleave');await f.flushTimers();
  assert.equal(f.nodes.get('status-content').hidden,false);assert.equal(f.transports.some(call=>call.options.method==='POST'),false);
});

test('sync hover and keyboard focus show dated full-sync and transfer times in both layouts and languages',async()=>{
  for(const uiLanguage of ['en','zh'])for(const windowWidth of [1200,390]){
    const f=await harness({uiLanguage,windowWidth,initialStatus:{state:'completed',timeline_revision:'one',source_epoch:'four',data_action:{action:'refresh',state:'completed',started_at:'2026-10-22T12:01:02Z',finished_at:'2026-10-22T12:04:05Z'},sync:{state:'synced',pending:false,started_at:'2026-10-22T12:03:04Z',completed_at:'2026-10-22T12:04:04Z',last_success:'2026-10-22T12:04:04Z'}}});
    await f.nodes.get('status').dispatch('pointerenter');
    assert.equal(f.nodes.get('status-content').hidden,false);
    const detail=f.nodes.get('status-detail').textContent;
    assert.match(detail,/Most recent full sync started:.*22 Oct.*12:01|最近一次完整同步开始时间：10月22日.*12:01/);
    assert.match(detail,/Most recent full sync completed:.*22 Oct.*12:04|最近一次完整同步完成时间：10月22日.*12:04/);
    assert.match(detail,/Latest data transfer started:.*22 Oct.*12:03|最近一次数据传输开始时间：10月22日.*12:03/);
    assert.match(detail,/Last successful data transfer:.*22 Oct.*12:04|上次数据传输成功时间：10月22日.*12:04/);
    assert.match(detail,/UTC/);assert.doesNotMatch(detail,/北京时间|Beijing/);
    assert.doesNotMatch(detail,/20:01:02|20:04:05|20:03:04|20:04:04|已用时|\belapsed\b|\bago\b/);
    await f.nodes.get('status').dispatch('pointerleave');await f.flushTimers();
    await f.nodes.get('status').dispatch('focusin');assert.equal(f.nodes.get('status-content').hidden,false);
    assert.equal(f.nodes.get('status-detail').textContent,detail);
    assert.equal(f.transports.some(call=>call.options.method==='POST'),false);
  }
});

test('sync timestamp details retain the previous successful transfer and never label failed or invalid dates as successful',async()=>{
  const f=await harness({uiLanguage:'en',initialStatus:{state:'failed',timeline_revision:'one',source_epoch:'four',data_action:{action:'refresh',state:'failed',started_at:'2026-10-22T13:01:02Z',finished_at:'2026-10-22T13:04:05Z'},sync:{state:'failed',pending:true,started_at:'2026-10-22T13:03:04Z',completed_at:'2026-10-22T13:04:04Z',last_success:'2026-10-22T12:04:04Z'}}});
  let detail=f.nodes.get('status-detail').textContent;
  assert.match(detail,/Most recent full sync ended:.*22 Oct.*13:04/);
  assert.doesNotMatch(detail,/Most recent full sync completed:/);
  assert.match(detail,/Last successful data transfer:.*22 Oct.*12:04/);
  assert.doesNotMatch(detail,/Last successful data transfer:.*21:04/);
  f.status={state:'idle',timeline_revision:'one',source_epoch:'four',sync:{state:'synced',pending:false,last_success:'2026-10-21T01:02:03Z'}};
  await f.session.poll(true);
  assert.match(f.nodes.get('status-detail').textContent,/Last successful data transfer:.*21 Oct.*01:02/);
  f.status={state:'idle',timeline_revision:'one',source_epoch:'four',data_action:{action:'refresh',state:'completed',started_at:'invalid',finished_at:'invalid'},sync:{state:'failed',started_at:'invalid',last_success:'invalid',completed_at:'2026-10-22T13:04:04Z'}};
  await f.session.poll(true);detail=f.nodes.get('status-detail').textContent;
  assert.doesNotMatch(detail,/Invalid Date|started:|completed:|ended:|Last successful data transfer:/);
});

test('old synchronization details keep exact calendar times as days pass instead of growing elapsed-minute counts',async()=>{
  for(const uiLanguage of ['en','zh']){
    const f=await harness({uiLanguage,initialStatus:{state:'running',timeline_revision:'one',source_epoch:'four',data_action:{action:'refresh',state:'running',stage:'collecting',phase:'reducing',started_at:'2026-10-22T12:01:02Z',phase_started_at:'2026-10-22T12:02:03Z',updated_at:'2026-10-22T12:03:04Z',sync_wait:{elapsed_ms:72000000,timeout_ms:600000,attempt:3},phase_history:[{phase:'pulling',finished_at:'2026-10-22T12:02:03Z',elapsed_ms:360000000}]},sync:{state:'synced',pending:false,started_at:'2026-10-21T12:00:00Z',last_success:'2026-10-21T12:01:02Z'}}});
    await f.nodes.get('status').dispatch('pointerenter');
    const detail=f.nodes.get('status-detail').textContent;
    assert.match(detail,uiLanguage==='zh'?/10月22日.*12:01/:/22 Oct.*12:01.*UTC/);
    assert.match(detail,uiLanguage==='zh'?/进度更新时间：10月22日.*12:03/:/Progress updated:.*22 Oct.*12:03/);
    assert.match(detail,uiLanguage==='zh'?/等待后台传输完成；第 3 次检查/:/Waiting for the background transfer to finish; check 3/);
    assert.doesNotMatch(detail,/已用时|用时|距上次|\d+\s*分\s*\d+\s*秒|\d+m\s*\d+s|\belapsed\b|\bago\b/);
    f.advance(7*24*60*60*1000);await f.session.poll(true);
    assert.equal(f.nodes.get('status-detail').textContent,detail);
  }
});

test('accepted action identity rejects old terminal status and recognizes matching completion between polls',async()=>{
  const f=await harness({initialStatus:{state:'completed',timeline_revision:'one',source_epoch:'four',data_action:{state:'completed',action:'refresh',action_id:'previous-action',started_at:'2026-10-13T04:00:00Z'}},syncResponse:async()=>({status:202,value:{accepted:true,action:'refresh',action_id:'requested-action',diagnostic_log:'logs/actions/requested-action.jsonl'}})});
  await f.nodes.get('sync').dispatch('click');assert.equal(f.nodes.get('sync').attributes['aria-busy'],'true');
  assert.match(f.nodes.get('status-detail').textContent,/操作编号：requested-action/);
  assert.match(f.nodes.get('status-detail').textContent,/正在等待服务确认本次请求的进度/);assert.match(f.nodes.get('status-detail').textContent,/请求时间：\d+月\d+日.*\d{2}:\d{2}/);assert.doesNotMatch(f.nodes.get('status-detail').textContent,/同步 · 完成|本次同步已用时|previous-action/);
  await f.session.poll(true);assert.equal(f.nodes.get('sync').attributes['aria-busy'],'true','old completion cannot confirm the new action');
  f.status={state:'completed',timeline_revision:'one',source_epoch:'four',data_action:{state:'completed',action:'refresh',phase:'done',action_id:'requested-action',started_at:'2026-10-14T04:00:00Z'},sync:{state:'synced',pending:false},integration:{state:'ready',usable:true}};
  await f.session.poll(true);assert.equal(f.nodes.get('sync').attributes['aria-busy'],'false');assert.match(f.nodes.get('status-detail').textContent,/尚有待上传内容：否/);
  assert.equal(f.transports.filter(call=>call.url==='/api/refresh').length,1);
});

test('action failure remains retryable even when local publication status still reports completed',async()=>{
  const f=await harness({initialStatus:{state:'completed',timeline_revision:'one',source_epoch:'four',data_action:{state:'failed',action:'refresh',phase:'uploading',action_id:'upload-failed',error:{code:'SYNC_OFFLINE',message:'上传网络暂不可用'},diagnostic_log:'logs/actions/upload-failed.jsonl'},sync:{state:'synced',pending:true},integration:{state:'ready',usable:false}}});
  assert.equal(f.nodes.get('status').dataset.state,'failed');assert.equal(f.nodes.get('sync').attributes['aria-label'],'重试同步日记');
  assert.match(f.nodes.get('status-detail').textContent,/上传网络暂不可用/);assert.match(f.nodes.get('status-detail').textContent,/点击同步可重试/);
  assert.doesNotMatch(f.nodes.get('status-detail').textContent,/各端摘要已同步/);
});

test('status outages show last confirmed state and log once per failure while recovery preserves diary content',async()=>{
  let unavailable=false;
  const f=await harness({initialStatus:{state:'completed',timeline_revision:'one',source_epoch:'four',sync:{state:'synced',pending:false}},statusResponse:async value=>({status:unavailable?503:200,value}),diagnosticResponse:async()=>{throw new Error('offline');}}),before=f.nodes.get('bubbles').replacements;
  unavailable=true;f.advance(30000);await f.session.poll(true);await f.session.poll(true);
  assert.equal(f.nodes.get('status-label').textContent,'状态暂不可用');assert.equal(f.nodes.get('status').dataset.state,'failed');
  assert.match(f.nodes.get('status-detail').textContent,/最后确认的状态/);assert.match(f.nodes.get('status-detail').textContent,/上次确认状态时间：\d+月\d+日.*\d{2}:\d{2}/);assert.doesNotMatch(f.nodes.get('status-detail').textContent,/距最后确认状态|30 秒/);
  const logs=f.transports.filter(call=>call.url==='/api/diagnostics');assert.equal(logs.length,1);
  const {elapsed_ms,...fields}=JSON.parse(logs[0].options.body);assert.equal(typeof elapsed_ms,'number');
  assert.deepEqual(fields,{event:'status-read-failed',operation:'status',code:'STATUS_READ_FAILED',category:'http',http_status:503});
  assert.equal(f.nodes.get('bubbles').replacements,before);assert.equal(f.transports.some(call=>call.url==='/api/refresh'),false);
  unavailable=false;await f.session.poll(true);assert.equal(f.nodes.get('status-label').textContent,'已同步');assert.doesNotMatch(f.nodes.get('status-detail').textContent,/最后确认的状态/);
});

test('failed sync requests keep safe correlation details in diagnostics and expose the server error for retry',async()=>{
  const f=await harness({syncResponse:async()=>({status:503,value:{accepted:false,error:{code:'SYNC_WAIT_TIMEOUT',message:'后台传输没有在期限内结束'},action_id:'failed-request',diagnostic_log:'logs/actions/failed-request.jsonl'}})});
  await f.nodes.get('sync').dispatch('click');
  assert.match(f.nodes.get('status-detail').textContent,/HTTP 503/);assert.match(f.nodes.get('status-detail').textContent,/后台传输没有在期限内结束/);assert.match(f.nodes.get('status-detail').textContent,/操作编号：failed-request/);
  const log=JSON.parse(f.transports.find(call=>call.url==='/api/diagnostics').options.body);
  assert.equal(log.event,'refresh-request-failed');assert.equal(log.code,'SYNC_WAIT_TIMEOUT');assert.equal(log.action_id,'failed-request');assert.equal(log.http_status,503);assert.equal(typeof log.elapsed_ms,'number');
  assert.doesNotMatch(JSON.stringify(log),/后台传输没有在期限内结束|diagnostic_log/);
});

test('an unanswered sync request times out and becomes retryable after checking live status',async()=>{
  const f=await harness({syncResponse:()=>new Promise(()=>{})}),request=f.nodes.get('sync').dispatch('click');
  await f.flushTimers();await request;
  assert.equal(f.nodes.get('sync').attributes['aria-busy'],'false');assert.match(f.nodes.get('status-detail').textContent,/请求超过 15 秒未响应/);
  assert.equal(JSON.parse(f.transports.find(call=>call.url==='/api/diagnostics').options.body).code,'SYNC_REQUEST_TIMEOUT');
});

test('a stalled status body releases polling after its timeout and can recover on the next read',async()=>{
  let stalled=false;
  const f=await harness({statusResponse:async value=>({status:200,value:stalled?new Promise(()=>{}):value})});
  stalled=true;const polling=f.session.poll(true);await f.turn();await f.flushTimers();await polling;
  assert.equal(f.nodes.get('status-label').textContent,'状态暂不可用');assert.match(f.nodes.get('status-detail').textContent,/实时状态超过 15 秒未响应/);
  const diagnostic=JSON.parse(f.transports.find(call=>call.url==='/api/diagnostics').options.body);assert.equal(diagnostic.code,'STATUS_READ_TIMEOUT');
  stalled=false;await f.session.poll(true);assert.equal(f.nodes.get('status-label').textContent,'本地');
});

test('a stalled sync response body obeys the same request timeout as a stalled connection',async()=>{
  const f=await harness({syncResponse:async()=>({status:202,value:new Promise(()=>{})})});
  const request=f.nodes.get('sync').dispatch('click');await f.turn();await f.flushTimers();await request;
  assert.equal(f.nodes.get('sync').attributes['aria-busy'],'false');assert.match(f.nodes.get('status-detail').textContent,/请求超过 15 秒未响应/);
  assert.equal(f.transports.filter(call=>call.url==='/api/refresh').length,1);
});

test('a stalled preferences read cannot prevent sync status updates or later polling',async()=>{
  let stalled=false;
  const f=await harness({preferencesResponse:async value=>({status:200,value:stalled?new Promise(()=>{}):value})});
  stalled=true;f.status={state:'running',timeline_revision:'one',source_epoch:'four',data_action:{state:'running',action:'refresh',phase:'uploading'}};
  const polling=f.session.poll(true);await f.turn();await f.flushRequestTimeouts();await polling;
  assert.equal(f.nodes.get('status-label').textContent,'上传');assert.equal(f.nodes.get('sync').attributes['aria-busy'],'true');
  stalled=false;f.status={state:'completed',timeline_revision:'one',source_epoch:'four',data_action:{state:'completed',action:'refresh',phase:'done'},sync:{state:'synced',pending:false}};await f.session.poll(true);
  assert.equal(f.nodes.get('status-label').textContent,'已同步');assert.equal(f.nodes.get('sync').attributes['aria-busy'],'false');
});

test('a stalled publication read becomes a reading retry and releases status polling',async()=>{
  const f=await harness(),before=f.session.timeline;f.delayed=true;f.publication={revision:'two',epoch:'four'};
  f.status={state:'completed',timeline_revision:'two',source_epoch:'four',data_action:{state:'completed',action:'refresh',phase:'done',action_id:'stalled-view'},sync:{state:'synced',pending:false}};
  const polling=f.session.poll(true);await f.turn();await f.flushRequestTimeouts();await polling;
  assert.equal(f.nodes.get('retry').hidden,false);assert.equal(f.nodes.get('status-label').textContent,'读取暂停');assert.equal(f.session.timeline,before);
  const log=JSON.parse(f.transports.find(call=>call.url==='/api/diagnostics').options.body);assert.equal(log.code,'DIARY_READ_TIMEOUT');assert.equal(log.action_id,'stalled-view');
  await f.session.poll(true);assert.equal(f.nodes.get('retry').hidden,false,'sync status remains readable while the content retry is pending');
});

test('running sync distinguishes earlier published successes and reports incomplete diagnostics truthfully',async()=>{
  const f=await harness({initialStatus:{state:'running',timeline_revision:'one',source_epoch:'four',data_action:{state:'running',action:'refresh',stage:'collecting',phase:'reducing',diagnostic_log:'logs/actions/incomplete.jsonl',diagnostic_error:{code:'EACCES'}},sync:{state:'synced',pending:false,phase:'sync-completed',diagnostic_error:{code:'EACCES'}},integration:{state:'ready',usable:true}}});
  const detail=f.nodes.get('status-detail').textContent;
  assert.match(detail,/本次完整同步尚未进入最终上传阶段/);assert.match(detail,/最近已确认的数据传输：已同步/);
  assert.match(detail,/当前已发布的整合日记可用；本次同步尚未完成/);assert.match(detail,/日志可能不完整/);
  assert.doesNotMatch(detail,/各端日记已合并|各端摘要已同步|上传状态：已同步/);
  assert.equal((detail.match(/诊断日志写入失败/g)||[]).length,1);
});

test('a later background transfer failure exposes its own diagnostic owner after an earlier full action completed',async()=>{
  let unavailable=false;
  const f=await harness({initialStatus:{state:'completed',timeline_revision:'one',source_epoch:'four',data_action:{state:'completed',action:'refresh',phase:'done',action_id:'old-action',diagnostic_log:'logs/actions/old-action.jsonl'},sync:{state:'failed',pending:true,error:'后台传输失败',diagnostics:{action_id:'new-transfer',log_path:'logs/actions/new-transfer.jsonl'}}},statusResponse:async value=>({status:unavailable?503:200,value})});
  assert.match(f.nodes.get('status-detail').textContent,/当前数据传输操作编号：new-transfer/);assert.match(f.nodes.get('status-detail').textContent,/当前数据传输诊断日志：logs\/actions\/new-transfer.jsonl/);
  assert.match(f.nodes.get('status-detail').textContent,/最近一次完整同步操作编号：old-action/);assert.match(f.nodes.get('status-detail').textContent,/最近一次完整同步诊断日志：logs\/actions\/old-action.jsonl/);
  unavailable=true;await f.session.poll(true);const log=JSON.parse(f.transports.find(call=>call.url==='/api/diagnostics').options.body);assert.equal(log.action_id,'new-transfer');
});

test('a completed full refresh and later successful transfer retain separately labeled calendar times, history and diagnostic references',async()=>{
  const fullStart='2026-10-14T04:00:00Z',fullFinish='2026-10-14T04:05:29Z',transferStart='2026-10-14T04:10:00Z',transferFinish='2026-10-14T04:10:48Z';
  const f=await harness({initialStatus:{state:'completed',timeline_revision:'one',source_epoch:'four',data_action:{state:'completed',action:'refresh',phase:'done',action_id:'completed-full',diagnostic_log:'logs/actions/completed-full.jsonl',started_at:fullStart,finished_at:fullFinish,phase_progress:{completed:1,total:1,unit:'actions'},phase_history:[{phase:'merging_projects',finished_at:fullFinish,elapsed_ms:120000}]},sync:{state:'synced',pending:false,phase:'sync-completed',started_at:transferStart,completed_at:transferFinish,diagnostics:{action_id:'later-transfer',log_path:'logs/actions/later-transfer.jsonl'}}}});
  const detail=f.nodes.get('status-detail').textContent;
  assert.match(detail,/最近一次完整同步：完成/);assert.match(detail,/最近一次完整同步开始时间：10月14日.*04:00/);assert.match(detail,/最近一次完整同步完成时间：10月14日.*04:05/);
  assert.match(detail,/最近一次完整同步已完成阶段：合并项目.*10月14日.*04:05/);
  assert.match(detail,/最近一次完整同步末阶段进度：1 \/ 1 次操作/);assert.match(detail,/最近一次数据传输开始时间：10月14日.*04:10/);assert.match(detail,/上次数据传输成功时间：10月14日.*04:10/);
  assert.match(detail,/最近一次完整同步操作编号：completed-full/);assert.match(detail,/最近一次完整同步诊断日志：logs\/actions\/completed-full.jsonl/);
  assert.match(detail,/当前数据传输操作编号：later-transfer/);assert.match(detail,/当前数据传输诊断日志：logs\/actions\/later-transfer.jsonl/);
  assert.doesNotMatch(detail,/已用时|用时|5 分 29 秒|48 秒/);
});

test('model progress describes the active cross-source stage without claiming it is local organization',async()=>{
  const f=await harness({initialStatus:{state:'running',timeline_revision:'one',source_epoch:'four',data_action:{state:'running',action:'refresh',phase:'model',stage:'merging_projects'}}});
  assert.equal(f.nodes.get('status-label').textContent,'模型正在合并跨端项目');assert.doesNotMatch(f.nodes.get('status-detail').textContent,/模型正在整理新增记录/);
});

test('upload verification reports its transfer attempt without presenting a model attempt',async()=>{
  const f=await harness({initialStatus:{state:'running',timeline_revision:'one',source_epoch:'four',data_action:{state:'running',action:'refresh',stage:'uploading',phase:'sync-verifying',attempt:1,attempt_total:3},sync:{state:'syncing',phase:'sync-verifying',attempt:1,attempt_total:3,pending:true}}});
  assert.match(f.nodes.get('status-detail').textContent,/传输尝试：1 \/ 3/);assert.doesNotMatch(f.nodes.get('status-detail').textContent,/模型尝试|本次尝试/);
  f.status={state:'running',timeline_revision:'one',source_epoch:'four',data_action:{state:'running',action:'refresh',stage:'merging_projects',phase:'model',attempt:2,attempt_total:3}};await f.session.poll(true);
  assert.match(f.nodes.get('status-detail').textContent,/模型尝试：2 \/ 3/);assert.doesNotMatch(f.nodes.get('status-detail').textContent,/传输尝试/);
});

test('validation rejection remains visible during the following model attempt and clears at a later stage',async()=>{
  const failure={code:'INTEGRATION_MEMBER_COVERAGE',attempt:1,attempt_total:3,missing:0,duplicates:3,unknown:0};
  for(const details of [{last_validation_failure:failure},{code:failure.code,missing_members:0,duplicate_members:3,unknown_members:0}]){
    const f=await harness({initialStatus:{state:'running',timeline_revision:'one',source_epoch:'four',data_action:{state:'running',action:'refresh',phase:'model',stage:'merging_projects',attempt:2,attempt_total:3,...details}}});
    assert.match(f.nodes.get('status-detail').textContent,/正在自动重试/);assert.match(f.nodes.get('status-detail').textContent,/重复成员：3/);assert.match(f.nodes.get('status-detail').textContent,/模型尝试：2 \/ 3/);
    f.status={state:'completed',timeline_revision:'one',source_epoch:'four',data_action:{state:'failed',action:'refresh',phase:'integrating-projects-retry',stage:'merging_projects',error:'INTEGRATION_MEMBER_COVERAGE',error_message:'已保留现有日记，可重试。',...details}};await f.session.poll(true);
    assert.match(f.nodes.get('status-detail').textContent,/模型结果校验失败/);assert.match(f.nodes.get('status-detail').textContent,/已保留现有日记/);assert.doesNotMatch(f.nodes.get('status-detail').textContent,/正在自动重试/,'exhausted retries are no longer described as running');
    f.status={state:'running',timeline_revision:'one',source_epoch:'four',data_action:{state:'running',action:'refresh',phase:'integrating-day',stage:'merging_days',...details}};await f.session.poll(true);
    assert.doesNotMatch(f.nodes.get('status-detail').textContent,/模型结果校验未通过/,'old validation details cannot describe a later successful stage');
  }
});

test('first view has exactly 31 days of height while DOM contains only nearby dates', async () => {
  const f=await harness();
  assert.equal(f.session.geometry.totalHeight,31*156);
  assert.equal(f.nodes.get('timeline-scroll').scrollTop,31*156-400);
  assert.ok(f.nodes.get('date-rail').children.length <= 11);
  assert.equal(f.session.timeline.range.from,'2026-01-01');
});

test('search dynamically ranks project names and restores ordinary ordering without changing the reading context',async()=>{
  for (const [uiLanguage,term] of [['en','Alpha'],['zh','图谱']]) for (const narrow of [false,true]) {
    const projects=[{...project('a'),name:term},{...project('b'),name:`${term} notes`},{id:'substring',name:`My ${term}`,kind:'external'},{...project('unmatched'),name:'Other',pinned:true,latest_activity:999}];
    const f=await harness({uiLanguage,demo:true,search:'?lang='+uiLanguage,...(narrow?{windowWidth:390,viewportWidth:260}:{}),responseTransform:value=>{
      value.projects=value.projects.map(row=>({...row,...projects.find(p=>p.id===row.id)}));
      if(value.project)value.project={...value.project,...projects.find(p=>p.id===value.project.id)};
      return value;
    }});
    f.session.discover({projects});await f.session.showProject('b');
    const list=f.nodes.get('projects'),search=f.nodes.get('search');
    const ids=()=>list.children.filter(node=>node.dataset.projectId).map(node=>node.dataset.projectId);
    const ordinary=ids(),anchor=f.session.readingAnchor(),calls=f.calls.length;
    const input=async value=>{search.value=value;await search.dispatch('input');await f.turn();};
    list.scrollTop=100;search.focus();
    await input(`  ${term.toUpperCase()}  `);
    assert.deepEqual(ids(),['a','b','substring','unmatched']);
    assert.equal(list.children[0].dataset.projectId,undefined,'All projects remains first');
    assert.equal(list.scrollTop,0,'the strongest match is visible immediately');
    assert.equal(f.activeElement,search);assert.equal(f.session.selectedProject,'b');
    assert.equal(list.children.find(node=>node.dataset.projectId==='b').className,'selected');
    assert.deepEqual(f.session.readingAnchor(),anchor);
    await input(`${term} notes`);assert.equal(ids()[0],'b','editing the query recalculates the strongest match');
    await input('nothing matches');assert.deepEqual(ids(),ordinary);
    await input('');assert.deepEqual(ids(),ordinary);
    await input('   ');assert.deepEqual(ids(),ordinary);
    assert.equal(f.calls.length,calls,'typing does not fetch history or write preferences');
  }
});

test('search ranks content matches by unique loaded diary days and reorders after a publication refresh',async()=>{
  const f=await harness({responseTransform:value=>{
    for(const day of value.days||[])for(const row of day.projects){
      row.brief='ordinary';
      if(value.data_revision==='one'){
        if(row.project_id==='a'&&day.date==='2026-10-09')row.work=['needle'];
        if(row.project_id==='b'&&day.date>='2026-10-09'&&day.date<='2026-10-10')row.sourceEntries=[{source_name:'Needle source',brief:'needle'}];
      }else if(row.project_id==='a'&&day.date>='2026-10-08'&&day.date<='2026-10-10')row.next_steps=['needle'];
    }
    return value;
  }});
  const search=f.nodes.get('search'),ids=()=>f.nodes.get('projects').children.filter(node=>node.dataset.projectId).map(node=>node.dataset.projectId);
  search.value='needle';await search.dispatch('input');await f.turn();
  assert.deepEqual(ids(),['b','a'],'content matches can override the default project order');
  await f.session.showProject('a');
  assert.deepEqual(ids(),['b','a'],'the same note in project history and the timeline is counted once');
  f.publication={revision:'two',epoch:'four'};f.status={state:'completed',timeline_revision:'two',source_epoch:'four'};
  await f.session.poll(true);await f.turn();
  assert.deepEqual(ids(),['a','b'],'new matching notes replace stale search scores while the query stays active');
  await f.session.showAll();
  assert.deepEqual(ids(),['a','b']);
});

test('visible project list prioritizes pins then recent activity and keeps independent outside identities gray',async()=>{
 const f=await harness();
 const meta=[{...project('pin-old'),pinned:true,latest_activity:100,order:1},{...project('pin-new'),pinned:true,latest_activity:200,order:8},{...project('recent'),latest_activity:500,order:0},{id:'topic-outside-independent',name:'独立灰色对话',kind:'external',latest_activity:9000,order:0}];
 f.session.discover({projects:meta});
 const buttons=()=>f.nodes.get('projects').children.filter(n=>n.dataset.projectId);
 assert.deepEqual(buttons().slice(0,3).map(n=>n.dataset.projectId),['pin-new','pin-old','recent']);
 assert.equal(buttons().at(-1).dataset.projectId,'topic-outside-independent');
 assert.equal(buttons().at(-1).style['--project-color'],model.PROJECT_NEUTRAL_COLOR);
 const originalColors=new Map(buttons().map(n=>[n.dataset.projectId,n.style['--project-color']]));
 f.session.discover({projects:[{...meta[0],latest_activity:300}]});
 assert.equal(buttons()[0].dataset.projectId,'pin-old');
 assert.ok(buttons().every(n=>n.style['--project-color']===originalColors.get(n.dataset.projectId)));
});
test('delayed older prefetch followed by reverse scrolling retains visible dates and the current anchor', async () => {
  const f=await harness();f.delayed=true;
  const scroll=f.nodes.get('timeline-scroll');scroll.scrollTop=100;f.session.onScroll();await f.turn();await f.turn();
  assert.equal(f.waits.length,1);
  assert.match(f.waits[0].url,/from=2026-08-28&to=2026-09-10/);
  scroll.scrollTop=4300;f.session.onScroll();await f.turn();
  const before=model.dateAtOffset(f.session.geometry,scroll.scrollTop+200);
  f.waits[0].resolve();await f.turn();await f.turn();
  const after=model.dateAtOffset(f.session.geometry,scroll.scrollTop+200);
  assert.deepEqual(after,before);
  assert.equal(f.session.loadedSpan.from,'2026-08-28');
  assert.ok(f.nodes.get('bubbles').querySelectorAll('.bubble').some(node=>node.dataset.date===before.date));
});
test('fast project requests resolve out of order and returning restores the cached main context', async () => {
  const f=await harness(),scroll=f.nodes.get('timeline-scroll');scroll.scrollTop=2500;
  const before=model.dateAtOffset(f.session.geometry,2700);f.delayed=true;
  const a=f.session.showProject('a'),b=f.session.showProject('b');await f.turn();
  assert.equal(f.waits.length,2);f.waits.find(item=>item.url.includes('/b/')).resolve();await b;
  f.waits.find(item=>item.url.includes('/a/')).resolve();await a;
  assert.equal(f.session.selectedProject,'b');
  f.delayed=false;await f.session.showAll();
  assert.equal(f.session.selectedProject,null);
  assert.deepEqual(model.dateAtOffset(f.session.geometry,scroll.scrollTop+200),before);
  assert.equal(f.calls.filter(url=>url.startsWith('/api/timeline')).length,1);
});
test('status progress without a publication change leaves the rendered DOM and requests intact', async () => {
  const f=await harness(), count=f.nodes.get('bubbles').replacements;
  assert.equal(f.nodes.get('status').dataset.state,'idle');
  f.status={state:'running',completed:15,timeline_revision:'one',source_epoch:'four'};
  await f.session.poll(true);
  assert.equal(f.nodes.get('status').dataset.state,'active');
  assert.equal(f.nodes.get('bubbles').replacements,count);
  assert.equal(f.calls.filter(url=>url.startsWith('/api/timeline')).length,1);
  f.status={state:'failed',error:'Synthetic update failure',timeline_revision:'one',source_epoch:'four'};
  await f.session.poll(true);
  assert.equal(f.nodes.get('status').dataset.state,'failed');
  assert.equal(f.nodes.get('status-label').textContent,'更新暂停');
  assert.equal(f.nodes.get('retry').hidden,true);
  f.status={state:'completed',timeline_revision:'one',source_epoch:'four'};
  await f.session.poll(true);
  assert.equal(f.nodes.get('status').dataset.state,'idle');
  assert.equal(f.nodes.get('retry').hidden,true);
  assert.equal(f.nodes.get('bubbles').replacements,count,'quiet and failed status presentations do not redraw content');
  assert.equal(f.calls.filter(url=>url.startsWith('/api/timeline')).length,1);
});

function assertAnchorUnchanged(f,before) {
  const after=f.session.readingAnchor();
  const error=Math.abs(model.offsetForDate(f.session.geometry,after)-model.offsetForDate(f.session.geometry,before));
  assert.ok(error<=1,`reading anchor moved ${error}px`);
  assert.equal(after.scrollLeft,before.scrollLeft);
  assert.equal(f.nodes.get('timeline-scroll').dataset.anchorDate,after.date);
}
function assertVisibleBubble(f,date=f.session.readingAnchor().date) {
  assert.ok(f.nodes.get('bubbles').querySelectorAll('.bubble').some(node=>node.dataset.date===date),`missing cached bubble ${date}`);
}

test('a full-page reload in the same tab restores date and both scroll offsets without storing diary content', async () => {
  for(const windowWidth of [1200,390]) {
    const options={windowWidth,viewportWidth:windowWidth===390?348:800};
    const first=await harness(options),scroll=first.nodes.get('timeline-scroll');
    scroll.scrollTop=2810;scroll.scrollLeft=104;first.session.onScroll();await first.turn();first.pagehide();
    const before=first.session.readingAnchor(),persisted=JSON.parse(first.storage.get('aidiary-reading-v1'));
    assert.deepEqual(Object.keys(persisted).sort(),['anchor','main','projectId','span','version']);
    assert.equal(persisted.projectId,null);
    assert.equal(JSON.stringify(persisted).includes('brief'),false);
    assert.equal(JSON.stringify(persisted).includes('work'),false);
    const reloaded=await harness({...options,storage:first.storage});
    assertAnchorUnchanged(reloaded,before);assertVisibleBubble(reloaded);
    assert.equal(reloaded.nodes.get('timeline-scroll').scrollTop,2810);
    assert.equal(reloaded.nodes.get('timeline-scroll').scrollLeft,104);
    const freshTab=await harness(options);
    assert.equal(freshTab.nodes.get('timeline-scroll').scrollTop,31*156-400);
    assert.equal(freshTab.nodes.get('timeline-scroll').scrollLeft,0);
  }
});

test('a selected project survives full-page reload and returning to all restores the earlier main reading position', async () => {
  const first=await harness(),scroll=first.nodes.get('timeline-scroll');
  await first.session.jumpTo({date:'2026-03-20',project_id:'a'});
  scroll.scrollLeft=104;first.session.onScroll();await first.turn();
  const mainAnchor=first.session.readingAnchor();
  await first.session.showProject('a');
  scroll.scrollTop=800;scroll.scrollLeft=37;first.session.onScroll();await first.turn();first.pagehide();
  const projectAnchor=first.session.readingAnchor(),reloaded=await harness({storage:first.storage});
  assert.equal(reloaded.session.selectedProject,'a');
  const restored=reloaded.session.readingAnchor();
  assert.equal(restored.date,projectAnchor.date);
  assert.equal(restored.cellType,projectAnchor.cellType);
  assert.equal(restored.fraction,projectAnchor.fraction);
  assert.equal(restored.scrollLeft,projectAnchor.scrollLeft);
  assert.equal(reloaded.nodes.get('stage').dataset.view,'project');
  await reloaded.session.showAll();
  assert.equal(reloaded.session.selectedProject,null);
  assertAnchorUnchanged(reloaded,mainAnchor);assertVisibleBubble(reloaded);
  assert.equal(reloaded.session.loadedSpan.from,'2026-03-05');
  assert.equal(reloaded.session.loadedSpan.to,'2026-04-04');
});

test('malformed tab reading state falls back to the latest view', async () => {
  for(const value of ['{broken',JSON.stringify({version:1,anchor:{date:'2026-02-30',fraction:.5,scrollLeft:10}})]) {
    const f=await harness({storage:new Map([['aidiary-reading-v1',value]])});
    assert.equal(f.session.selectedProject,null);
    assert.equal(f.nodes.get('timeline-scroll').scrollTop,31*156-400);
    assert.equal(f.nodes.get('timeline-scroll').scrollLeft,0);
  }
});

test('shared daily bubble shows one numbered detail list with sources on desktop and narrow screens', async () => {
  for (const windowWidth of [1200,390]) {
    const f=await harness({windowWidth,viewportWidth:windowWidth===390?348:800,responseTransform:value=>{
      for(const day of value.days||[value])for(const p of day.projects||[]) { p.sourceEntries=[
        {...p,source_id:'codex-win',source_name:'本机 Codex',brief:'本机完成实现',coverage:{status:'complete'},provisional:false,work:['本机工作']},
        {...p,source_id:'codex-linux',source_name:'Linux Codex',brief:'服务器等待验证',coverage:{status:'partial'},provisional:true,work:['服务器工作']},
        {...p,source_id:'cursor-win',source_name:'Cursor',brief:'Cursor 修复界面',coverage:{status:'unknown'},provisional:false,work:['界面工作']},
      ]; p.work=['本机工作','服务器工作','界面工作']; p.source_labels = { [`codex-win/${p.project_id}`]: 'win-codex', [`codex-linux/${p.project_id}`]: 'linux-codex', [`cursor-win/${p.project_id}`]: 'win-cursor' }; }
      return value;
    }});
    const day=f.session.timeline.days.at(-1),p=day.projects[0];
    await f.session.toggleBubble(day.date,p);
    const body=f.nodes.get('bubbles').querySelector('.bubble.expanded .bubble-detail');
    assert.equal(body.querySelectorAll('.bubble-source').length,0);
    assert.equal(body.querySelectorAll('ol').length,1);
    assert.deepEqual(body.querySelectorAll('li').map(node=>node.textContent), ['本机工作 (win-codex)','服务器工作 (linux-codex)','界面工作 (win-cursor)']);
    assert.equal(body.textContent.includes('本机完成实现'),false,'source synopses do not repeat the overall summary');
    body.scrollTop=120;body.focus();
    const anchor=f.session.readingAnchor();
    f.publication={revision:'two',epoch:'four'};
    f.status={state:'completed',timeline_revision:'two',source_epoch:'four',sync:{state:'failed',error:'离线，等待重试'}};
    await f.session.poll(true);
    assertAnchorUnchanged(f,anchor);
    assert.equal(f.nodes.get('bubbles').querySelector('.bubble.expanded .bubble-detail').scrollTop,120);
    assert.equal(f.nodes.get('status-detail').textContent.includes('离线，等待重试'),true);
  }
});

test('merged facts form one sourced list without repeating originals and publication preserves reading positions', async () => {
  for (const windowWidth of [1200, 390]) {
    const f = await harness({ windowWidth, viewportWidth: windowWidth === 390 ? 348 : 800, responseTransform: value => {
      for (const day of value.days || [value]) for (const p of day.projects || []) {
        const originals = [
          { ...p, source_id: 'codex-win', source_name: '本机 Codex', brief: '本机原文：完成上传接口', work: ['本机原始工作'], results: ['本机原始成果'], next_steps: ['本机原始下一步'], coverage: { status: 'complete' }, provisional: false },
          { ...p, source_id: 'codex-linux', source_name: 'Linux Codex', brief: '服务器原文：仍有验收阻碍', work: ['服务器原始工作'], results: ['服务器原始成果'], blockers: ['服务器原始阻碍'], next_steps: ['服务器原始下一步'], coverage: { status: 'partial' }, provisional: true },
        ];
        const revised = /two$/.test(day.content_revision || '');
        p.integrated = true; p.brief = revised ? 'Luna 合并后：保留跨端阻碍并更新成果' : 'Luna 合并后：同一任务只记录一份进度';
        p.work = ['共同整理后的工作']; p.results = ['共同整理后的成果']; p.blockers = ['合并保留的阻碍']; p.next_steps = ['共同下一步']; p.sourceEntries = originals;
        const win = `codex-win/${p.project_id}`, linux = `codex-linux/${p.project_id}`;
        p.source_labels = { [win]: 'win-codex', [linux]: 'linux-codex' };
        p.item_sources = { work: [[win,linux]], results: [[win]], blockers: [[linux]], next_steps: [[win,linux]] };
      }
      return value;
    } });
    const scroll = f.nodes.get('timeline-scroll'); scroll.scrollTop = 4300; scroll.scrollLeft = 75; f.session.onScroll(); await f.turn();
    const day = f.session.timeline.days.find(day => day.date === '2026-10-10'); await f.session.toggleBubble(day.date, day.projects[0]);
    const body = f.nodes.get('bubbles').querySelector('.bubble.expanded .bubble-detail'); body.scrollTop = 146; body.focus();
    assert.equal(body.querySelectorAll('.bubble-source').length,0);
    assert.equal(body.children[0].tagName,'OL');
    assert.equal(body.children.some(node => node.textContent === 'Luna 合并后：同一任务只记录一份进度'), false);
    const facts = body.querySelectorAll('li').map(node => node.textContent);
    assert.deepEqual(facts,['共同整理后的工作 (linux-codex, win-codex)','共同整理后的成果 (win-codex)','合并保留的阻碍 (linux-codex)','共同下一步 (linux-codex, win-codex)']);
    assert.equal(body.textContent.includes('本机原文'),false);
    const entries = JSON.stringify(f.session.detail.projects[0].sourceEntries), anchor = f.session.readingAnchor();
    f.publication = { revision: 'two', epoch: 'four' };
    f.status = { state: 'completed', timeline_revision: 'two', source_epoch: 'four', data_action: { state: 'completed', action: 'refresh' }, integration: { state: 'ready' } };
    await f.session.poll(true);
    const refreshed = f.nodes.get('bubbles').querySelector('.bubble.expanded .bubble-detail');
    assert.equal(f.nodes.get('bubbles').querySelector('.bubble.expanded').querySelector('.bubble-brief').textContent, 'Luna 合并后：保留跨端阻碍并更新成果');
    assert.equal(refreshed.children.some(node => node.textContent === 'Luna 合并后：保留跨端阻碍并更新成果'), false);
    assert.equal(refreshed.scrollTop, 146); assertAnchorUnchanged(f, anchor);
    assert.equal(f.session.expanded.key, '2026-10-10/a');
    const updatedOriginals = f.session.detail.projects[0].sourceEntries;
    assert.deepEqual(updatedOriginals.map(entry => entry.brief), JSON.parse(entries).map(entry => entry.brief), 'source original text is unchanged by the merged refresh');
    assert.equal(f.transports.some(call => call.options.method === 'POST'), false);
    f.session.onScroll(); await f.turn(); f.pagehide();
    const persisted = JSON.parse(f.storage.get('aidiary-reading-v1'));
    assert.equal(persisted.anchor.date, anchor.date); assert.equal(persisted.anchor.scrollLeft, anchor.scrollLeft);
  }
});

test('single-source detail includes its source and legacy mixed restatements stay unconfirmed', async () => {
  for (const multi of [false,true]) {
    const f=await harness({ responseTransform:value=>{
      for(const day of value.days||[value])for(const p of day.projects||[]) {
        p.integrated=true; p.work=['Paraphrased detail']; p.sourceEntries=[{...p,sourceEntries:undefined,source_id:'codex-one',work:['Exact source fact'],brief:p.brief}];
        if(multi)p.sourceEntries.push({...p.sourceEntries[0],source_id:'codex-two',work:['Another source fact']});
      }
      return value;
    }});
    const day=f.session.timeline.days.at(-1);await f.session.toggleBubble(day.date,day.projects[0]);
    const body=f.nodes.get('bubbles').querySelector('.bubble.expanded .bubble-detail');
    const details=body.querySelectorAll('li').map(node=>node.textContent);
    assert.ok(details.includes(multi?'Paraphrased detail (来源未确认)':'Paraphrased detail (codex)'));
    assert.equal(body.querySelectorAll('.bubble-source').length,0);
    assert.equal(details.some(text=>text.startsWith('Exact source fact')),false);
  }
});

test('real sync states expose offline and pending work after an earlier success without invoking an update', async () => {
  const f=await harness(),initial=f.nodes.get('bubbles').replacements,calls=f.calls.length;
  const states=[
    ['syncing',false,'同步中','active','正在同步各端摘要'],
    ['synced',false,'已同步','idle','各端摘要已同步'],
    ['offline',true,'同步待重试','failed','网络离线'],
    ['pending',true,'待同步','idle','等待上传'],
    ['synced',true,'待同步','idle','等待上传'],
    ['failed',true,'同步待重试','failed','写入身份冲突'],
  ];
  for(const [state,pending,label,presentation,text] of states) {
    f.status={state:'completed',timeline_revision:'one',source_epoch:'four',sync:{state,pending,last_success:'2026-10-11T10:00:00Z',error:state==='offline'?'网络离线':state==='failed'?'写入身份冲突':null}};
    await f.session.poll(true);
    assert.equal(f.nodes.get('status-label').textContent,label);
    assert.equal(f.nodes.get('status').dataset.state,presentation);
    assert.equal(f.nodes.get('status-detail').textContent.includes(text),true);
    if(state==='offline'||pending)assert.equal(f.nodes.get('status-detail').textContent.includes('各端摘要已同步'),false);
    assert.equal(f.nodes.get('retry').hidden,true,'sync failure retries periodically without offering a model update');
    assert.equal(f.nodes.get('bubbles').replacements,initial,'status-only changes preserve the reading DOM');
  }
  assert.equal(f.calls.slice(calls).every(url=>['/api/status','/api/preferences','/api/project-appearance'].includes(url)),true);
});

test('twenty rapid scroll round trips during a 3.5 second response keep cached bubbles and preserve the final anchor', async () => {
  const f=await harness(),scroll=f.nodes.get('timeline-scroll');f.delayed=true;
  for(let i=0;i<20;i++) {
    scroll.scrollTop=100;f.session.onScroll();await f.turn();assertVisibleBubble(f);
    f.advance(85);scroll.scrollTop=f.session.geometry.totalHeight-600;f.session.onScroll();await f.turn();assertVisibleBubble(f);
    f.advance(85);assert.ok(f.session.requests.active<=2);
  }
  assert.equal(f.waits.length,1);f.advance(100);
  const anchor=f.session.readingAnchor();f.waits[0].resolve();await f.turn();await f.turn();
  assertAnchorUnchanged(f,anchor);assertVisibleBubble(f);
  assert.equal(f.session.cache.hasRange('2026-08-28','2026-10-11'),true);
  const calls=f.calls.filter(url=>url.startsWith('/api/timeline')).length;
  for(let i=0;i<20;i++) {
    scroll.scrollTop=2500;f.session.onScroll();await f.turn();assertVisibleBubble(f);
    scroll.scrollTop=f.session.geometry.totalHeight-600;f.session.onScroll();await f.turn();assertVisibleBubble(f);
  }
  assert.equal(f.calls.filter(url=>url.startsWith('/api/timeline')).length,calls);
});

test('a failed edge read keeps existing bubbles and the existing retry control retries GET without updating data', async () => {
  const f=await harness(),scroll=f.nodes.get('timeline-scroll');f.delayed=true;
  scroll.scrollTop=2400;f.session.onScroll();await f.turn();const before=f.session.readingAnchor(),count=f.nodes.get('bubbles').replacements;
  const load=f.session.extendEdge(-1);await f.turn();f.waits[0].fail();await load;
  assert.equal(f.session.loadedSpan.from,'2026-09-11');assert.equal(f.nodes.get('bubbles').replacements,count);
  assert.equal(f.nodes.get('retry').hidden,false);assertVisibleBubble(f);
  assert.equal(f.nodes.get('retry').textContent,'重试读取');
  f.status={state:'running',completed:15,total:30,timeline_revision:'one',source_epoch:'four'};
  await f.session.poll(true);
  assert.equal(f.nodes.get('status-label').textContent,'读取暂停');
  assert.equal(f.nodes.get('status').dataset.state,'failed','read failure remains visible even when an unrelated update is running');
  assert.match(f.nodes.get('status-detail').textContent,/日记读取失败，当前内容仍可浏览。/);
  assert.match(f.nodes.get('status-detail').textContent,/日记服务返回 HTTP 503/);
  assert.match(f.nodes.get('status-detail').textContent,/记录整理进度：15 \/ 30/,'reading failures retain the independent sync progress');
  assert.equal(f.nodes.get('retry').textContent,'重试读取');assert.equal(f.waits.length,1);
  const retry=f.nodes.get('retry').dispatch('click');await f.turn();assert.equal(f.waits.length,2);
  assert.match(f.nodes.get('status-detail').textContent,/正在读取日记/);
  assert.doesNotMatch(f.nodes.get('status-detail').textContent,/读取失败|读取暂停/);
  f.advance(3500);f.waits[1].resolve();await retry;
  assertAnchorUnchanged(f,before);assertVisibleBubble(f);assert.equal(f.session.loadedSpan.from,'2026-08-28');
  assert.equal(f.nodes.get('retry').hidden,true);assert.equal(f.nodes.get('status-label').textContent,'更新 15 / 30');
  assert.equal(f.nodes.get('status').dataset.state,'active');
  assert.equal(f.calls.some(url=>url==='/api/update'),false);
});

test('a publication epoch changing ahead of status automatically rereads without reporting a failed read', async () => {
  for(const uiLanguage of ['zh','en']) {
    const f=await harness({uiLanguage}),before=f.session.readingAnchor();
    const span={...f.session.loadedSpan};
    f.publication={revision:'two',epoch:'new-epoch'};
    await f.session.extendEdge(-1);
    assert.equal(f.session.timeline.source_epoch,'four');assertAnchorUnchanged(f,before);
    assert.equal(f.nodes.get('retry').hidden,true);
    assert.equal(f.nodes.get('status').dataset.state,'active');
    assert.match(f.nodes.get('status-detail').textContent,/正在自动读取最新日记|Reading the latest diary automatically/);
    assert.doesNotMatch(f.nodes.get('status-detail').textContent,/读取失败|读取暂停|reading failed|Reading paused/);
    await f.session.poll(true); // The cached status still describes the previous epoch.
    assert.equal(f.nodes.get('sync').attributes['aria-busy'],'true');
    f.status={state:'running',timeline_revision:'old-cached',source_epoch:'old-cached',publication_read:{state:'running'}};
    await f.session.poll(true);
    assert.equal(f.session.timeline.source_epoch,'four');
    f.status={state:'completed',timeline_revision:'two',source_epoch:'new-epoch',publication_read:{state:'completed'}};
    await f.session.poll(true);
    assert.equal(f.session.timeline.source_epoch,'new-epoch');assertAnchorUnchanged(f,before);
    assert.equal(f.session.loadedSpan.from,model.addDays(span.from,-14),'automatic recovery completes the requested edge read');assert.equal(f.session.loadedSpan.to,span.to);
    assert.equal(f.nodes.get('retry').hidden,true);assert.equal(f.nodes.get('sync').attributes['aria-busy'],'false');
    assert.equal(f.transports.filter(call=>call.url==='/api/diagnostics'&&JSON.parse(call.options.body).event==='view-read-failed').length,0);
    assert.equal(f.calls.some(url=>url==='/api/refresh'||url==='/api/sync'),false,'reading a new version cannot start model or transfer work');
  }
});

test('automatic version recovery completes the requested navigation instead of reopening the old month', async () => {
  const f=await harness();
  f.publication={revision:'two',epoch:'new-epoch'};
  await f.session.loadWindow('2026-03-20',{locate:true});
  assert.equal(f.session.timeline.source_epoch,'four');
  f.status={state:'completed',timeline_revision:'two',source_epoch:'new-epoch'};
  await f.session.poll(true);
  assert.equal(f.session.timeline.source_epoch,'new-epoch');
  assert.equal(f.session.readingAnchor().date,'2026-03-20');
  assert.equal(f.nodes.get('retry').hidden,true);
});

test('a real GitHub connection failure stays failed while the diary version is being reread', async () => {
  for(const uiLanguage of ['zh','en']) {
    const f=await harness({uiLanguage});
    f.publication={revision:'two',epoch:'new-epoch'};
    await f.session.extendEdge(-1);
    f.status={state:'failed',timeline_revision:'one',source_epoch:'four',publication_read:{state:'running'},data_action:{state:'failed',action:'refresh',error:'GITHUB_API_FAILED',failure_kind:'connection',request_method:'PATCH',error_message:'Generic English diagnostics',phase:'merging_projects'}};
    await f.session.poll(true);
    assert.equal(f.nodes.get('status').dataset.state,'failed');
    assert.doesNotMatch(f.nodes.get('status-label').textContent,/正在读取|Reading diary/);
    assert.match(f.nodes.get('status-detail').textContent,/连接 GitHub 时网络中断|connection to GitHub was interrupted/);
    assert.match(f.nodes.get('status-detail').textContent,/GITHUB_API_FAILED/);
    assert.doesNotMatch(f.nodes.get('status-detail').textContent,/Generic English diagnostics|日记读取失败|Diary reading failed/);
    assert.equal(f.nodes.get('retry').hidden,true);
  }
});

test('non-contiguous cross-month jumps retain earlier session reads and returning to an already read month makes no request', async () => {
  const f=await harness();
  await f.session.jumpTo({date:'2026-03-20',project_id:'a'});
  assert.equal(f.session.loadedSpan.from,'2026-03-05');assert.equal(f.session.loadedSpan.to,'2026-04-04');
  assert.equal(f.session.readingAnchor().date,'2026-03-20');assertVisibleBubble(f);
  const reads=f.calls.filter(url=>url.startsWith('/api/timeline')).length;
  await f.session.jumpTo({date:'2026-10-08',project_id:'a'});
  assert.equal(f.calls.filter(url=>url.startsWith('/api/timeline')).length,reads);
  assert.equal(f.session.readingAnchor().date,'2026-10-08');assertVisibleBubble(f);
  assert.equal(f.session.cache.snapshot('2026-03-20','2026-03-20').days[0].projects[0].brief,'2026-03-20 one');
});

test('minimap navigation bridges contiguous session reads without shrinking the old span or making a request', async () => {
  const f=await harness();
  const originalTo=f.session.loadedSpan.to;
  f.session.cache.ingest(fixtureResponse('2026-08-14','2026-09-13'),100);
  const reads=f.calls.filter(url=>url.startsWith('/api/timeline')).length;
  f.session.navigateMiniDate('2026-08-29');await f.turn();
  assert.equal(f.session.readingAnchor().date,'2026-08-29');assertVisibleBubble(f);
  assert.equal(f.session.loadedSpan.from,'2026-08-14');assert.equal(f.session.loadedSpan.to,originalTo);
  assert.equal(f.session.timeline.days.length,59);
  assert.equal(f.calls.filter(url=>url.startsWith('/api/timeline')).length,reads);
});

test('minimap navigation across an unread gap opens a new 31 day branch while preserving earlier cached data', async () => {
  const f=await harness();
  f.session.cache.ingest(fixtureResponse('2026-03-05','2026-03-20'),100);
  f.session.navigateMiniDate('2026-03-20');await f.turn();await f.turn();
  assert.equal(f.session.loadedSpan.from,'2026-03-05');assert.equal(f.session.loadedSpan.to,'2026-04-04');
  assert.equal(f.session.geometry.totalHeight,31*156);assert.equal(f.session.readingAnchor().date,'2026-03-20');
  assert.equal(f.calls.filter(url=>url.startsWith('/api/timeline')).length,2);
  assert.equal(f.session.cache.hasRange('2026-09-11','2026-10-11'),true);assertVisibleBubble(f);
});

test('a revised summary updates an expanded bubble while polling preserves its inner scroll and reading anchor', async () => {
  const f=await harness(),scroll=f.nodes.get('timeline-scroll');scroll.scrollTop=4300;f.session.onScroll();await f.turn();
  const day=f.session.timeline.days.find(day=>day.date==='2026-10-10');await f.session.toggleBubble(day.date,day.projects[0]);
  const body=f.nodes.get('bubbles').querySelector('.bubble.expanded .bubble-detail');body.scrollTop=145;body.focus();
  const before=f.session.readingAnchor(),oldInput=f.session.detail.input_hash;
  f.status={state:'completed',timeline_revision:'two',source_epoch:'four'};f.publication={revision:'two',epoch:'four'};f.delayed=true;
  const poll=f.session.poll(true);await f.turn();assert.equal(f.waits.length,1);
  f.advance(3500);f.waits[0].resolve();await poll;
  assert.equal(f.session.expanded.key,'2026-10-10/a');assert.equal(f.session.detail.input_hash,oldInput);
  assert.equal(f.session.detail.content_revision,'2026-10-10-two');
  const refreshed=f.nodes.get('bubbles').querySelector('.bubble.expanded .bubble-detail');
  assert.equal(f.nodes.get('bubbles').querySelector('.bubble.expanded').querySelector('.bubble-brief').textContent,'2026-10-10 two');assert.equal(refreshed.scrollTop,145);
  assertAnchorUnchanged(f,before);
});

function redirectedCanonicalResponse(value) {
  if (value.data_revision !== 'two') return value;
  const redirect = id => id === 'a' ? 'canonical-b' : id === 'b' ? 'canonical-c' : id;
  const metadata = item => ({ ...item, id: redirect(item.id), name: '合并后的 ' + redirect(item.id), codex_project_id: null });
  if (value.project) value.project = metadata(value.project);
  if (value.projects) value.projects = value.projects.map(metadata);
  for (const day of value.days || [value]) for (const p of day.projects || []) {
    p.project_id = redirect(p.project_id); p.project_name = '合并后的 ' + p.project_id;
    p.segment_id = p.project_id + ':2026-01-01'; p.brief = day.date + ' canonical refreshed facts';
  }
  for (const segment of value.segments || []) {
    segment.project_id = redirect(segment.project_id); segment.id = segment.project_id + ':2026-01-01';
    for (const relation of ['previous', 'next']) if (segment[relation]) segment[relation].project_id = redirect(segment[relation].project_id);
  }
  return value;
}

test('canonical project redirection during refresh retains the complete snake history, expansion and both reading positions without stale sidebar IDs', async () => {
  for (const windowWidth of [1200, 390]) {
    const f = await harness({ windowWidth, viewportWidth: windowWidth === 390 ? 348 : 800, responseTransform: redirectedCanonicalResponse });
    await f.session.showProject('a');
    const cell = f.session.snake.cells.find(cell => cell.type === 'day' && cell.date === '2026-09-29');
    await f.session.toggleBubble(cell.date, cell.project);
    const scroll = f.nodes.get('timeline-scroll'); scroll.scrollLeft = 37; f.session.onScroll(); await f.turn();
    const body = f.nodes.get('bubbles').querySelector('.bubble.expanded .bubble-detail'); body.scrollTop = 183; body.focus();
    const before = f.session.readingAnchor();
    assert.equal(f.session.selectedProject, 'a'); assert.equal(f.session.expanded.key, '2026-09-29/a');
    f.publication = { revision: 'two', epoch: 'integrated' };
    f.status = { state: 'completed', timeline_revision: 'two', source_epoch: 'integrated' };
    await f.session.poll(true); await f.flushTimers(); await f.turn();
    assert.equal(f.session.selectedProject, 'canonical-b');
    assert.equal(f.session.snake.cells.filter(cell => cell.type === 'day' && cell.project).length, 31, 'all published historical dates remain visible after the ID changes');
    assert.ok(f.nodes.get('bubbles').querySelectorAll('.bubble').length > 0, 'redirected history is never an empty reading pane');
    assert.ok(f.nodes.get('bubbles').querySelectorAll('.bubble').every(card => card.dataset.projectId === 'canonical-b'));
    assert.equal(f.session.expanded.key, '2026-09-29/canonical-b'); assert.equal(f.session.expanded.project_id, 'canonical-b');
    const refreshed = f.nodes.get('bubbles').querySelector('.bubble.expanded .bubble-detail');
    assert.ok(refreshed); assert.equal(refreshed.scrollTop, 183); assert.equal(f.nodes.get('bubbles').querySelector('.bubble.expanded').querySelector('.bubble-brief').textContent, '2026-09-29 canonical refreshed facts');
    const after = f.session.readingAnchor();
    assert.equal(after.date, before.date); assert.equal(after.cellType, before.cellType); assert.equal(after.scrollLeft, before.scrollLeft);
    assert.ok(Math.abs(after.fraction - before.fraction) < 1e-9, 'canonical redirection preserves the position within the snake row');
    const sidebar = f.nodes.get('projects').children.filter(node => node.dataset.projectId).map(node => node.dataset.projectId);
    assert.ok(sidebar.includes('canonical-b')); assert.equal(sidebar.some(id => id === 'a' || id === 'b'), false, 'raw and integrated project identities never appear as duplicate sidebar entries');
  }
});

test('showing a cached project adopts the resolved canonical identity from its revalidated history', async () => {
  const f = await harness({ responseTransform: redirectedCanonicalResponse });
  await f.session.showProject('a'); await f.session.showAll();
  f.publication = { revision: 'two', epoch: 'four' }; f.status = { state: 'completed', timeline_revision: 'two', source_epoch: 'four' };
  await f.session.poll(true);
  assert.equal(f.session.cache.history('a').data_revision, 'one', 'the navigation first activates a cached pre-redirect history');
  await f.session.showProject('a');
  assert.equal(f.session.selectedProject, 'canonical-b');
  assert.equal(f.session.snake.cells.filter(cell => cell.type === 'day' && cell.project).length, 31);
  assert.ok(f.nodes.get('bubbles').querySelectorAll('.bubble').length > 0);
  assert.ok(f.nodes.get('bubbles').querySelectorAll('.bubble').every(card => card.dataset.projectId === 'canonical-b'));
});

test('a canonical project that splits in a stale integration returns to current raw facts at the same date without repeating 404 reads', async () => {
  for(const windowWidth of [1200,390]) {
    const f=await harness({windowWidth,viewportWidth:windowWidth===390?348:800,readStatus:(url,{epoch})=>epoch==='stale'&&url.includes('/projects/a/history')?404:200});
    await f.session.showProject('a');
    const cell=f.session.snake.cells.find(cell=>cell.type==='day'&&cell.date==='2026-09-29');
    await f.session.toggleBubble(cell.date,cell.project);
    const scroll=f.nodes.get('timeline-scroll');scroll.scrollLeft=37;f.session.onScroll();await f.turn();
    const before=f.session.readingAnchor();
    f.publication={revision:'two',epoch:'stale'};
    f.status={state:'completed',timeline_revision:'two',source_epoch:'stale',integration:{state:'stale',usable:false}};
    await f.session.poll(true);await f.flushTimers();await f.turn();
    assert.equal(f.session.selectedProject,null);
    assert.equal(f.session.timeline.source_epoch,'stale');
    assert.equal(f.session.timeline.days.every(day=>day.content_revision.endsWith('-two')),true);
    assert.equal(f.session.readingAnchor().date,before.date);
    assert.equal(f.session.readingAnchor().scrollLeft,before.scrollLeft);
    assert.match(f.nodes.get('announcement').textContent,/相同日期/);
    assert.equal(f.nodes.get('retry').hidden,true);
    const missingReads=f.calls.filter(url=>url==='/api/projects/a/history').length;
    await f.session.poll(true);
    assert.equal(f.calls.filter(url=>url==='/api/projects/a/history').length,missingReads,'the stale canonical request is not retried after returning to all projects');
    f.publication={revision:'three',epoch:'ready'};
    f.status={state:'completed',timeline_revision:'three',source_epoch:'ready',integration:{state:'ready',usable:true}};
    await f.session.poll(true);
    assert.equal(f.session.selectedProject,null);assert.equal(f.session.timeline.source_epoch,'ready');
    assert.equal(f.session.readingAnchor().date,before.date);
  }
});

test('a transient project history failure keeps the selected project and its reading position for retry', async () => {
  const f=await harness({readStatus:(url,{epoch})=>epoch==='stale'&&url.includes('/history')?503:200});
  await f.session.showProject('a');const before=f.session.readingAnchor();
  f.publication={revision:'two',epoch:'stale'};
  f.status={state:'completed',timeline_revision:'two',source_epoch:'stale',integration:{state:'stale',usable:false}};
  await f.session.poll(true);
  assert.equal(f.session.selectedProject,'a');assert.equal(f.session.readingAnchor().date,before.date);
  assert.equal(f.nodes.get('retry').hidden,false);assert.match(f.nodes.get('status-label').textContent,/读取暂停/);
});

test('a late prefetch from the previous published epoch cannot replace the newly active view', async () => {
  const f=await harness(),scroll=f.nodes.get('timeline-scroll'),originalSpan={...f.session.loadedSpan};f.delayed=true;scroll.scrollTop=100;
  const prefetch=f.session.extendEdge(-1);await f.turn();
  f.status={state:'completed',timeline_revision:'two',source_epoch:'new-epoch'};f.publication={revision:'two',epoch:'new-epoch'};
  const poll=f.session.poll(true);await f.turn();assert.equal(f.waits.length,2);
  f.waits[1].resolve();await f.turn();await f.turn();
  assert.equal(f.waits.length,3);assert.equal(f.session.timeline.source_epoch,'four');
  assert.equal(f.session.loadedSpan.from,originalSpan.from);assert.equal(f.session.loadedSpan.to,originalSpan.to);
  f.waits[2].resolve();await poll;const anchor=f.session.readingAnchor();
  f.advance(3500);f.waits[0].resolve();await prefetch;
  assert.equal(f.session.cache.epoch,'new-epoch');assert.equal(f.session.timeline.source_epoch,'new-epoch');
  assert.equal(f.session.loadedSpan.from,originalSpan.from);assert.equal(f.session.loadedSpan.to,originalSpan.to);
  assert.equal(f.session.timeline.days.every(day=>day.content_revision.endsWith('-two')),true);
  assertAnchorUnchanged(f,anchor);assertVisibleBubble(f);
});

test('revisiting previously cached dates revalidates changed summaries without replacing the continuous scroll range', async () => {
  const f=await harness(),scroll=f.nodes.get('timeline-scroll');await f.session.extendEdge(-1);
  const span={...f.session.loadedSpan};
  f.publication={revision:'two',epoch:'four'};f.status={state:'completed',timeline_revision:'two',source_epoch:'four'};
  await f.session.poll(true);
  assert.equal(f.session.cache.snapshot('2026-09-01','2026-09-01').days[0].content_revision,'2026-09-01-one');
  scroll.scrollTop=500;f.session.onScroll();await f.turn();const anchor=f.session.readingAnchor();assertVisibleBubble(f);
  await f.flushTimers();
  assert.equal(f.session.timeline.days.find(day=>day.date===anchor.date).content_revision,`${anchor.date}-two`);
  assert.equal(f.session.loadedSpan.from,span.from);assert.equal(f.session.loadedSpan.to,span.to);
  assertAnchorUnchanged(f,anchor);assertVisibleBubble(f);
  const reads=f.calls.filter(url=>url.startsWith('/api/timeline')).length;
  scroll.scrollTop=f.session.geometry.totalHeight-600;f.session.onScroll();await f.turn();await f.flushTimers();
  assert.equal(f.calls.filter(url=>url.startsWith('/api/timeline')).length,reads);
});

test('returning from a project after a new epoch immediately restores the old main span, then refreshes the same span coherently', async () => {
  const f=await harness(),scroll=f.nodes.get('timeline-scroll');await f.session.extendEdge(-1);
  scroll.scrollTop=2700;f.session.onScroll();await f.turn();const before=f.session.readingAnchor(),span={...f.session.loadedSpan};
  await f.session.showProject('a');
  f.publication={revision:'two',epoch:'new-epoch'};f.status={state:'completed',timeline_revision:'two',source_epoch:'new-epoch'};
  await f.session.poll(true);f.delayed=true;
  const returning=f.session.showAll();await f.turn();
  assert.equal(f.session.selectedProject,null);assert.equal(f.session.loadedSpan.from,span.from);assert.equal(f.session.loadedSpan.to,span.to);
  assert.equal(f.session.timeline.source_epoch,'four');assertAnchorUnchanged(f,before);assertVisibleBubble(f);
  f.waits[0].resolve();await f.turn();await f.turn();
  assert.ok(f.waits.length>1);assert.equal(f.session.timeline.source_epoch,'four');
  for(const pending of f.waits.slice(1))pending.resolve();await returning;
  assert.equal(f.session.timeline.source_epoch,'new-epoch');assert.equal(f.session.timeline.days.length,45);
  assert.equal(f.session.timeline.days.every(day=>day.content_revision.endsWith('-two')),true);
  assert.equal(f.session.loadedSpan.from,span.from);assert.equal(f.session.loadedSpan.to,span.to);
  assertAnchorUnchanged(f,before);assertVisibleBubble(f);
});

function svgNumber(node,name) { return Number(node.attributes[name]); }

function packingResponse(value) {
  const segments = [
    ...['a', 'b', 'c', 'd', 'e'].map(id => ({ id: `${id}:dense`, project_id: id, start: '2026-06-01', end: '2026-06-10' })),
    { id: 'z:long', project_id: 'z', start: '2026-06-02', end: '2026-07-20' },
    { id: 'recent:one', project_id: 'recent', start: '2026-10-01', end: '2026-10-11' },
  ].filter(segment => value.data_revision !== 'two' || segment.project_id === 'z' || segment.project_id === 'recent');
  value.range = { from: '2026-05-01', to: '2026-10-11' };
  value.segments = segments.filter(segment => segment.start <= value.to && segment.end >= value.from)
    .map(segment => ({ ...segment, start_kind: 'start', end_kind: 'stop', open: false }));
  value.projects = value.segments.map(segment => project(segment.project_id));
  for (const day of value.days) day.projects = value.segments.filter(segment => segment.start <= day.date && segment.end >= day.date)
    .map(segment => ({ project_id: segment.project_id, project_name: segment.project_id, segment_id: segment.id, brief: day.date, work: ['work'], results: [], blockers: [], next_steps: [], source_refs: ['synthetic'], anchor: { fraction: .5 } }));
  return value;
}

test('dense windows put the longest task first and returning reproduces minimum-width lanes', async () => {
  for (const windowWidth of [1280, 390]) {
    const viewportWidth = windowWidth === 390 ? 348 : 1124;
    const f = await harness({ windowWidth, viewportWidth, responseTransform: packingResponse });
    const metrics = model.mainTimelineMetrics(viewportWidth, { narrow: windowWidth === 390 });
    const cardLeft = () => Number.parseFloat(f.nodes.get('bubbles').querySelectorAll('.bubble').find(card => card.dataset.projectId === 'z').style.left);
    await f.session.loadWindow('2026-06-08', { locate: true });
    closeTo(cardLeft(), metrics.gutter, 'the later-started long task takes the first column');
    const denseWidth = Math.max(viewportWidth, metrics.gutter + 5 * metrics.laneWidth + metrics.bubbleWidth + metrics.trailingGap);
    assert.equal(Number.parseFloat(f.nodes.get('stage').style.width), denseWidth, 'six overlapping tasks need exactly six columns');
    const densePositions = () => f.nodes.get('bubbles').querySelectorAll('.bubble').map(card => [card.dataset.date, card.dataset.projectId, card.style.left]);
    const before = densePositions();
    await f.session.loadWindow('2026-07-17', { locate: true });
    closeTo(cardLeft(), metrics.gutter, 'a lone project starts in the first column after visiting six occupied columns');
    assert.equal(Number.parseFloat(f.nodes.get('stage').style.width), Math.max(viewportWidth, metrics.gutter + metrics.bubbleWidth + metrics.trailingGap));
    await f.session.loadWindow('2026-06-08', { locate: true });
    closeTo(cardLeft(), metrics.gutter);
    assert.equal(Number.parseFloat(f.nodes.get('stage').style.width), denseWidth);
    assert.deepEqual(densePositions(), before, 'returning to the same intervals reproduces every task position');
  }
});

test('minimum columns and newer equal-length tasks agree with main rendering and pause jump navigation', async () => {
  for (const windowWidth of [1280, 390]) {
    const viewportWidth = windowWidth === 390 ? 286 : 1124;
    const f = await harness({ windowWidth, viewportWidth, responseTransform(value) {
      const segments = [
        { id: 'early', project_id: 'p2', start: '2026-10-04', end: '2026-10-06' },
        { id: 'middle', project_id: 'p0', start: '2026-10-05', end: '2026-10-08' },
        { id: 'late', project_id: 'p1', start: '2026-10-09', end: '2026-10-12' },
        { id: 'resume', project_id: 'p0', start: '2026-10-09', end: '2026-10-09' },
      ];
      value.segments = segments.filter(segment => segment.start <= value.to && segment.end >= value.from)
        .map(segment => ({ ...segment, start_kind: segment.id === 'resume' ? 'resume' : 'start', end_kind: 'stop' }));
      value.projects = ['p0', 'p1', 'p2'].map(project);
      for (const day of value.days) day.projects = value.segments.filter(segment => segment.start <= day.date && segment.end >= day.date)
        .map(segment => ({ project_id: segment.project_id, project_name: segment.project_id, segment_id: segment.id, brief: day.date, work: ['work'], results: [], blockers: [], next_steps: [], source_refs: ['synthetic'], anchor: { fraction: .5 } }));
      return value;
    } });
    const metrics = model.mainTimelineMetrics(viewportWidth, { narrow: windowWidth === 390 });
    const card = (date, id) => f.nodes.get('bubbles').querySelectorAll('.bubble').find(value => value.dataset.date === date && value.dataset.projectId === id);
    assert.equal(Number.parseFloat(f.nodes.get('stage').style.width), Math.max(viewportWidth,
      metrics.gutter + metrics.laneWidth + metrics.bubbleWidth + metrics.trailingGap), 'the four-interval first-fit counterexample uses exactly two columns');
    closeTo(Number.parseFloat(card('2026-10-10', 'p1').style.left), metrics.gutter, 'the newer of the two longest tasks is leftmost');
    closeTo(Number.parseFloat(card('2026-10-09', 'p0').style.left), metrics.gutter + metrics.laneWidth, 'the adjacent same-project part keeps the minimum-width chain');
    await f.session.jumpTo({ date: '2026-10-07', project_id: 'p0' });
    assert.equal(f.activeElement, card('2026-10-07', 'p0').querySelector('button'));
    if (windowWidth === 390) assert.equal(f.nodes.get('timeline-scroll').scrollLeft, metrics.laneWidth, 'jump navigation uses the same assignment as rendering');
    await f.session.jumpTo({ date: '2026-10-10', project_id: 'p1' });
    assert.equal(f.nodes.get('timeline-scroll').scrollLeft, 0);
    assert.equal(f.activeElement, card('2026-10-10', 'p1').querySelector('button'));
  }
});

test('removing older blockers during publication refresh compacts the remaining track without moving the reading date', async () => {
  const f = await harness({ responseTransform: packingResponse });
  await f.session.loadWindow('2026-06-08', { locate: true });
  const before = f.session.readingAnchor();
  const oldWidth = Number.parseFloat(f.nodes.get('stage').style.width);
  f.publication = { revision: 'two', epoch: 'four' };
  f.status = { state: 'completed', timeline_revision: 'two', source_epoch: 'four' };
  await f.session.poll(true);
  const metrics = model.mainTimelineMetrics(800);
  const remaining = f.nodes.get('bubbles').querySelectorAll('.bubble');
  assert.ok(remaining.length > 0);
  assert.ok(remaining.every(card => card.dataset.projectId === 'z' && Math.abs(Number.parseFloat(card.style.left)-metrics.gutter)<1e-9));
  assert.ok(Number.parseFloat(f.nodes.get('stage').style.width) < oldWidth);
  assertAnchorUnchanged(f, before);
});

function mainTracks(f) { return f.nodes.get('lines').querySelectorAll('line').filter(node=>svgNumber(node,'stroke-width')===model.TIMELINE_GEOMETRY.trackWidth); }
test('minimap dates sit inside the slider and only the older year is shown across New Year',async()=>{
  const f=await harness();
  for(const [from,to,first,last] of [
    ['2026-10-01','2026-10-13','10.01','10.13'],
    ['2026-12-29','2027-01-08','2026.12.29','01.08'],
    ['2027-01-01','2027-01-01','01.01','01.01'],
  ]){
    f.session.overview={from,to,projects:[],days:[]};f.session.renderMini();
    assert.equal(f.nodes.get('mini-from').textContent,first);
    assert.equal(f.nodes.get('mini-to').textContent,last);
    assert.equal(f.nodes.get('mini-from').attributes.datetime,from);
    assert.equal(f.nodes.get('mini-to').attributes.datetime,to);
  }
  const html=await fs.readFile(new URL('../web/index.html',import.meta.url),'utf8');
  assert.match(html,/<div id="minimap"[^>]*>[^]*?<time id="mini-from"[^>]*><\/time><time id="mini-to"[^>]*><\/time><\/div><\/div>/);
  assert.doesNotMatch(html,/minimap-wrap"><span/);
});

test('the Today action follows the displayed minimap range and returns after browsing older dates',async()=>{
  for(const uiLanguage of ['zh','en']){
    const f=await harness({uiLanguage});await f.flushTimers();
    const today=f.session.timeline.today,latest=f.nodes.get('latest');
    assert.ok(f.session.overview.from<=today&&f.session.overview.to>=today);
    assert.equal(latest.hidden,true,'Today is redundant while its date is already in the displayed overview');
    await f.session.loadWindow('2026-03-20',{locate:true});await f.flushTimers();
    assert.ok(f.session.overview.to<today);
    assert.equal(latest.hidden,false,'an older overview retains a visible return-to-Today action');
    await latest.dispatch('click');await f.turn();await f.turn();await f.flushTimers();
    assert.equal(f.session.timeline.to,today);
    assert.ok(f.session.overview.from<=today&&f.session.overview.to>=today);
    assert.equal(latest.hidden,true,'returning to Today removes the redundant action again');
    assert.equal(f.transports.some(call=>call.options.method==='POST'),false);
  }
});

test('an unavailable overview keeps the Today return action available instead of hiding navigation',async()=>{
  const f=await harness({readStatus:()=>503});
  assert.equal(f.session.overview,null);
  f.session.renderMini();
  assert.equal(Boolean(f.nodes.get('latest').hidden),false,'a failed first read cannot hide the fallback navigation action');
  assert.equal(f.calls.some(url=>['/api/refresh','/api/sync'].includes(url)),false);
});

test('hiding a focused Today action transfers keyboard focus to the minimap',async()=>{
  const f=await harness();await f.session.loadWindow('2026-03-20',{locate:true});await f.flushTimers();
  const latest=f.nodes.get('latest');assert.equal(latest.hidden,false);latest.focus();
  await f.session.loadWindow('2026-10-11',{locate:true});await f.flushTimers();
  assert.equal(latest.hidden,true);assert.equal(f.activeElement,f.nodes.get('minimap'));
});

test('a new diary day restores Today navigation even when the published revision has not changed',async()=>{
  const f=await harness();await f.flushTimers();
  const latest=f.nodes.get('latest'),reads=f.calls.filter(url=>url.startsWith('/api/timeline')).length;
  assert.equal(latest.hidden,true);assert.equal(f.session.overview.to,'2026-10-11');
  f.advance(86400000);await f.session.poll(true);
  assert.equal(f.session.overview.to,'2026-10-11','the previous displayed range remains readable without a new publication');
  assert.equal(latest.hidden,false,'the previous overview no longer contains the new diary day');
  assert.equal(f.calls.filter(url=>url.startsWith('/api/timeline')).length,reads,'visibility refresh does not reload unchanged diary content');
});

test('project histories retain their Latest action and can return to the last active day independently of Today',async()=>{
  const f=await harness({uiLanguage:'en',viewportHeight:800});await f.session.showProject('a');await f.flushTimers();
  const latest=f.nodes.get('latest'),scroll=f.nodes.get('timeline-scroll');
  assert.equal(latest.hidden,false,'Latest keeps its project-specific meaning even when the shared overview contains Today');
  f.session.navigateMiniDate('2026-09-12');await f.turn();await f.flushTimers();
  assert.equal(latest.hidden,false);
  await latest.dispatch('click');f.session.onScroll();await f.turn();await f.flushTimers();
  assert.equal(f.session.selectedProject,'a');
  const last=f.nodes.get('bubbles').querySelectorAll('.bubble').find(card=>card.dataset.date==='2026-10-11');
  assert.ok(last,'the last active project day is rendered again');
  const bounds=cardBounds(last);
  assert.ok(bounds.top>=scroll.scrollTop&&bounds.bottom<=scroll.scrollTop+scroll.clientHeight,'Latest reveals the complete final project card');
  assert.equal(latest.hidden,false);
  assert.equal(f.transports.some(call=>call.options.method==='POST'),false);
});

test('true starts and terminal circles fit entirely inside main-range edges without inventing ends for open segments',async()=>{
  const f=await harness({responseTransform(value,url){fourProjectResponse(value,url);if(value.days)value.range={from:value.from,to:value.to};return value;}});
  const scroll=f.nodes.get('timeline-scroll');
  scroll.scrollTop=0;f.session.onScroll();await f.turn();
  const starts=f.nodes.get('bubbles').querySelectorAll('.endpoint').filter(node=>node.dataset.kind==='start');
  assert.equal(starts.length,4);
  for(const marker of starts){assert.equal(marker.children[0].children[0].tagName,'CIRCLE');assert.equal(marker.disabled,false,'core diary actions keep genuine endpoint context menus reachable');assert.ok(endpointPaintBounds(marker,2.5).top>=0);}
  scroll.scrollTop=f.session.geometry.totalHeight;f.session.onScroll();await f.turn();
  const stops=f.nodes.get('bubbles').querySelectorAll('.endpoint').filter(node=>node.dataset.kind==='stop');
  assert.equal(stops.length,4);
  for(const marker of stops)assert.ok(endpointPaintBounds(marker,2.5).bottom<=f.session.geometry.totalHeight);
  const open=await harness();
  assert.equal(open.nodes.get('bubbles').querySelectorAll('.endpoint').length,0,'clipped starts and an ongoing tail create no artificial endpoint');
});
function directionArrows(f) { return f.nodes.get('lines').querySelectorAll('path').filter(node=>node.attributes['data-direction-arrow']==='true'); }
function arrowPoints(node) { const numbers=node.attributes.d.match(/-?\d+(?:\.\d+)?/g).map(Number);return Array.from({length:numbers.length/2},(_,index)=>({x:numbers[index*2],y:numbers[index*2+1]})); }
function endpointCenter(node) { return {x:Number.parseFloat(node.style.left)+15,y:Number.parseFloat(node.style.top)+15}; }
function insideEndpointFill(endpoint,point){
  const center=endpointCenter(endpoint),local={x:point.x-center.x+12,y:point.y-center.y+12},icon=endpoint.children[0].children.at(-1);
  if(icon.tagName==='CIRCLE')return (local.x-svgNumber(icon,'cx'))**2+(local.y-svgNumber(icon,'cy'))**2<svgNumber(icon,'r')**2;
  if(icon.tagName==='RECT')return local.x>svgNumber(icon,'x')&&local.x<svgNumber(icon,'x')+svgNumber(icon,'width')&&local.y>svgNumber(icon,'y')&&local.y<svgNumber(icon,'y')+svgNumber(icon,'height');
  const points=icon.attributes.points.split(' ').map(value=>{const [x,y]=value.split(',').map(Number);return{x,y};});
  const crosses=points.map((start,index)=>{const end=points[(index+1)%points.length];return(end.x-start.x)*(local.y-start.y)-(end.y-start.y)*(local.x-start.x);});
  return crosses.every(value=>value>0)||crosses.every(value=>value<0);
}
function endpointPaintBounds(endpoint,strokeWidth){
  const center=endpointCenter(endpoint),icon=endpoint.children[0].children.at(-1),padding=strokeWidth/2;
  let left,right,top,bottom;
  if(icon.tagName==='CIRCLE'){left=svgNumber(icon,'cx')-svgNumber(icon,'r');right=svgNumber(icon,'cx')+svgNumber(icon,'r');top=svgNumber(icon,'cy')-svgNumber(icon,'r');bottom=svgNumber(icon,'cy')+svgNumber(icon,'r');}
  else if(icon.tagName==='RECT'){left=svgNumber(icon,'x');right=left+svgNumber(icon,'width');top=svgNumber(icon,'y');bottom=top+svgNumber(icon,'height');}
  else{const points=icon.attributes.points.split(' ').map(value=>value.split(',').map(Number));left=Math.min(...points.map(point=>point[0]));right=Math.max(...points.map(point=>point[0]));top=Math.min(...points.map(point=>point[1]));bottom=Math.max(...points.map(point=>point[1]));}
  return{left:center.x+left-12-padding,right:center.x+right-12+padding,top:center.y+top-12-padding,bottom:center.y+bottom-12+padding};
}
function trackOverlaidByFill(endpoint,tracks){
  return tracks.some(track=>{
    if(track.attributes.stroke!==endpoint.style['--project-color'])return false;
    const from={x:svgNumber(track,'x1'),y:svgNumber(track,'y1')},to={x:svgNumber(track,'x2'),y:svgNumber(track,'y2')};
    const dx=to.x-from.x,dy=to.y-from.y,length=Math.hypot(dx,dy),half=svgNumber(track,'stroke-width')/2;
    if(!length)return false;
    return[from,to].some(point=>[-1,1].every(sign=>insideEndpointFill(endpoint,{x:point.x+sign*dy/length*half,y:point.y-sign*dx/length*half})));
  });
}
function assertEndpointJoined(endpoint,lines){
  const tracks=lines.filter(node=>svgNumber(node,'stroke-width')===model.TIMELINE_GEOMETRY.trackWidth);
  const icon=endpoint.children[0].children.at(-1);
  assert.equal(icon.tagName,endpoint.dataset.kind==='pause'?'POLYGON':endpoint.dataset.kind==='resume'?'RECT':'CIRCLE');
  if(icon.tagName!=='POLYGON')return assert.ok(trackOverlaidByFill(endpoint,tracks),'circle and square fills cover the whole track tip');
  assert.equal(endpoint.children[0].children.length,1,'only the filled triangle overlays the thin shaft');
  const center=endpointCenter(endpoint),points=icon.attributes.points.split(' ').map(value=>value.split(',').map(Number));
  const base={x:center.x+(points[0][0]+points[1][0])/2-12,y:center.y+(points[0][1]+points[1][1])/2-12};
  const track=tracks.find(node=>node.attributes.stroke===endpoint.style['--project-color']&&svgNumber(node,endpoint.dataset.kind==='pause'?'x2':'x1')===base.x&&svgNumber(node,endpoint.dataset.kind==='pause'?'y2':'y1')===base.y);
  assert.ok(track,'the thin shaft edge aligns exactly with the triangle flat base');
}
function assertSnakeArrowOnBoundary(f,arrow){
  const {snake}=f.session,from=snake.cells.find(cell=>cell.type==='day'&&cell.date===arrow.attributes['data-from-date']),to=snake.cells.find(cell=>cell.type==='day'&&cell.date===arrow.attributes['data-to-date']);
  assert.ok(from&&to,'direction mark names its two actual diary dates');assert.equal(to.date,model.addDays(from.date,1));assert.equal(from.segment_id,to.segment_id);
  const cellX=cell=>18+cell.column*snake.cellWidth,lineY=cell=>snake.rowGeometry[cell.row].trackY;
  const end={x:cellX(from)+(from.direction==='right'?snake.cellWidth-10:10),y:lineY(from)},start={x:cellX(to)+(to.direction==='right'?10:snake.cellWidth-10),y:lineY(to)};
  const route=f.nodes.get('lines').querySelectorAll('path').find(node=>{if(svgNumber(node,'stroke-width')!==model.TIMELINE_GEOMETRY.trackWidth)return false;const numbers=node.attributes.d.match(/-?\d+(?:\.\d+)?/g).map(Number);return numbers[0]===end.x&&numbers[1]===end.y&&numbers.at(-2)===start.x&&numbers.at(-1)===start.y;});
  assert.ok(route,'direction mark is on the connector between its two date cells');
  const numbers=route.attributes.d.match(/-?\d+(?:\.\d+)?/g).map(Number),points=Array.from({length:numbers.length/2},(_,index)=>({x:numbers[index*2],y:numbers[index*2+1]}));
  let expectedCenter,tangent;
  if(points.length===2){const sign=from.direction==='right'?1:-1;expectedCenter={x:(points[0].x+points[1].x)/2+sign*model.TIMELINE_GEOMETRY.boundaryChevronOffset,y:(points[0].y+points[1].y)/2};tangent={x:points[1].x-points[0].x,y:points[1].y-points[0].y};}
  else{
    const targetY=snake.tops[to.row]+model.TIMELINE_GEOMETRY.boundaryChevronOffset;
    const at=(key,t)=>(1-t)**3*points[0][key]+3*(1-t)**2*t*points[1][key]+3*(1-t)*t*t*points[2][key]+t**3*points[3][key];
    let low=0,high=1;for(let i=0;i<52;i++){const t=(low+high)/2;if(at('y',t)<targetY)low=t;else high=t;}
    const t=(low+high)/2,derivative=key=>3*(1-t)**2*(points[1][key]-points[0][key])+6*(1-t)*t*(points[2][key]-points[1][key])+3*t*t*(points[3][key]-points[2][key]);
    expectedCenter={x:at('x',t),y:targetY};tangent={x:derivative('x'),y:derivative('y')};
  }
  const mark=arrowPoints(arrow),center={x:((mark[0].x+mark[2].x)/2+mark[1].x)/2,y:((mark[0].y+mark[2].y)/2+mark[1].y)/2};
  closeTo(center.x,expectedCenter.x,'direction mark stays centered on the real connector x');closeTo(center.y,expectedCenter.y,'direction mark sits just after its actual date boundary y');
  let flow={x:mark[1].x-center.x,y:mark[1].y-center.y};
  if(arrow.attributes.transform){const rotation=arrow.attributes.transform.match(/^rotate\((-?[\d.]+) (-?[\d.]+) (-?[\d.]+)\)$/);assert.ok(rotation);closeTo(Number(rotation[2]),center.x,'rotation center x');closeTo(Number(rotation[3]),center.y,'rotation center y');const angle=Number(rotation[1])*Math.PI/180;flow={x:flow.x*Math.cos(angle)-flow.y*Math.sin(angle),y:flow.x*Math.sin(angle)+flow.y*Math.cos(angle)};}
  const flowLength=Math.hypot(flow.x,flow.y),tangentLength=Math.hypot(tangent.x,tangent.y);
  closeTo(flow.x/flowLength,tangent.x/tangentLength,'direction mark follows actual connector tangent x');closeTo(flow.y/flowLength,tangent.y/tangentLength,'direction mark follows actual connector tangent y');
}
function closeTo(actual,expected,label) { assert.ok(Math.abs(actual-expected)<1e-9,`${label}: ${actual} != ${expected}`); }
function closedFullSegments(value) {
  if(!value.days)return value;
  const ids=value.projects.map(p=>p.id);
  value.segments=ids.map(id=>({id:`${id}:visible`,project_id:id,start:value.from,end:value.to,open:false,start_kind:'start',end_kind:'stop'}));
  for(const day of value.days)for(const p of day.projects)p.segment_id=`${p.project_id}:visible`;
  return value;
}

function fourProjectResponse(value,url) {
  if(url.includes('/history'))return value;
  const ids=['a','b','c','d'],days=value.days||[value];
  if(value.days)value.projects=ids.map(project);
  for(const day of days){
    const entry=(day.projects||[])[0];
    if(!entry)continue;
    day.projects=ids.map(id=>({...entry,project_id:id,project_name:id,segment_id:`${id}:visible`,brief:id==='d'?'A longer daily summary uses the same normal card size and text size as its neighbors.':entry.brief}));
  }
  if(value.days)value.segments=ids.map(id=>({id:`${id}:visible`,project_id:id,start:value.from,end:value.to,open:false,start_kind:'start',end_kind:'stop'}));
  return value;
}

function cardBounds(card) {
  const left=Number.parseFloat(card.style.left);
  const top=Number.parseFloat(card.style.top);
  return{left,right:left+card.offsetWidth,top,bottom:top+card.offsetHeight,width:card.offsetWidth,height:card.offsetHeight};
}

function assertHorizontalNeighbors(cards) {
  const ordered=cards.map(cardBounds).sort((a,b)=>a.left-b.left);
  for(let index=1;index<ordered.length;index++)assert.ok(ordered[index].left>ordered[index-1].right,'neighboring project cards have visible separation');
  return ordered;
}

test('four normal project columns retain full size and can scroll clear of the floating rail at desktop widths',async()=>{
  const css=await fs.readFile(new URL('../web/style.css',import.meta.url),'utf8');
  assert.match(css.match(/\.bubble-brief\s*\{([^}]+)\}/)?.[1],/font-size\s*:\s*14px(?:;|$)/,'summary text remains readable in the reference-inspired cards');
  for(const windowWidth of [1100,1200,1280]){
    const viewportWidth=windowWidth-156,f=await harness({windowWidth,viewportWidth,viewportHeight:800,responseTransform:fourProjectResponse});
    const cards=f.nodes.get('bubbles').querySelectorAll('.bubble').filter(card=>card.dataset.date==='2026-10-10');
    assert.equal(cards.length,4);
    const bounds=assertHorizontalNeighbors(cards),metrics=model.mainTimelineMetrics(viewportWidth);
    assert.ok(bounds.every(bound=>bound.width===metrics.bubbleWidth&&bound.width>=180),'all four normal cards have the same readable width');
    assert.ok(bounds[0].left>=metrics.gutter,'the date rail stays before the first bubble');
    assert.equal(Number.parseFloat(f.nodes.get('stage').style.width),Math.max(viewportWidth,bounds.at(-1).right+metrics.trailingGap),'the final card has enough canvas to scroll clear of the floating rail');
    assert.ok(cards.every(card=>card.offsetHeight===104&&card.style.top===cards[0].style.top));
    assert.equal(f.session.geometry.totalHeight,31*156+32,'16px at each closed range edge keeps hollow endpoints visible');
    assert.ok(f.session.geometry.rows.filter(row=>row.type==='day').every(row=>row.height===156),'main rows use the 156px date height');
    assert.equal(f.nodes.get('timeline-scroll').scrollTop,31*156+32-800,'latest date and its terminal circle stay at the bottom of the full-height reading area');
  }
});

test('an expanded middle project column shifts later columns without overlap and closing returns the same cached reading position',async()=>{
  const f=await harness({windowWidth:1200,viewportWidth:1044,viewportHeight:800,responseTransform:fourProjectResponse});
  const scroll=f.nodes.get('timeline-scroll'),before=f.session.readingAnchor(),day=f.session.timeline.days.find(day=>day.date===before.date);
  const cardsAtDay=()=>f.nodes.get('bubbles').querySelectorAll('.bubble').filter(card=>card.dataset.date===day.date);
  const original=new Map(cardsAtDay().map(card=>[card.dataset.projectId,cardBounds(card)]));
  const reads=f.calls.filter(url=>url.startsWith('/api/timeline')).length;
  await f.session.toggleBubble(day.date,day.projects.find(entry=>entry.project_id==='b'));
  const expanded=cardsAtDay().find(card=>card.dataset.projectId==='b'),added=expanded.offsetWidth-original.get('b').width;
  assert.ok(added>0);assert.equal(expanded.offsetHeight,310);
  assertHorizontalNeighbors(cardsAtDay());
  for(const card of cardsAtDay()){
    const bound=cardBounds(card),old=original.get(card.dataset.projectId);
    closeTo(bound.left,old.left+(['c','d'].includes(card.dataset.projectId)?added:0),`${card.dataset.projectId} shifts only to clear the expanded card`);
    if(card!==expanded)assert.equal(card.offsetHeight,104);
  }
  assertAnchorUnchanged(f,before);
  f.session.closeBubble();
  assertAnchorUnchanged(f,before);assert.equal(scroll.scrollLeft,before.scrollLeft);
  assert.equal(f.session.geometry.totalHeight,31*156+32);
  assert.ok(cardsAtDay().every(card=>card.offsetWidth===original.get(card.dataset.projectId).width));
  assert.equal(f.calls.filter(url=>url.startsWith('/api/timeline')).length,reads,'expanding a cached summary does not reload the main window');
});

test('resizing desktop and returning from a project preserves cached dates, anchors and the four-column layout',async()=>{
  const f=await harness({windowWidth:1280,viewportWidth:1124,viewportHeight:800,responseTransform:fourProjectResponse}),scroll=f.nodes.get('timeline-scroll');
  scroll.scrollTop=2500;scroll.scrollLeft=0;f.session.onScroll();await f.turn();
  const before=f.session.readingAnchor(),span={...f.session.loadedSpan},reads=f.calls.filter(url=>url.startsWith('/api/timeline')).length;
  f.resize(1100,944);await f.flushTimers();await f.turn();
  assertAnchorUnchanged(f,before);assertVisibleBubble(f);
  const metrics=model.mainTimelineMetrics(scroll.clientWidth);
  assert.equal(Number.parseFloat(f.nodes.get('stage').style.width),Math.max(scroll.clientWidth,metrics.gutter+3*metrics.laneWidth+metrics.bubbleWidth+metrics.trailingGap));
  await f.session.showProject('a');await f.session.showAll();
  assert.equal(f.session.loadedSpan.from,span.from);assert.equal(f.session.loadedSpan.to,span.to);
  assertAnchorUnchanged(f,before);assertVisibleBubble(f);
  assert.equal(f.calls.filter(url=>url.startsWith('/api/timeline')).length,reads,'responsive layout and project return reuse the same main range');
  const cards=f.nodes.get('bubbles').querySelectorAll('.bubble').filter(card=>card.dataset.date===before.date);
  assert.equal(cards.length,4);assert.ok(assertHorizontalNeighbors(cards).at(-1).right<=Number.parseFloat(f.nodes.get('stage').style.width)-metrics.trailingGap);
});

test('390px narrow view retains readable card width, compact date spacing and scrollable adjacent projects',async()=>{
  const viewportWidth=390-104,f=await harness({windowWidth:390,viewportWidth,viewportHeight:844,responseTransform:fourProjectResponse});
  const cards=f.nodes.get('bubbles').querySelectorAll('.bubble').filter(card=>card.dataset.date==='2026-10-10');
  assert.equal(cards.length,4);assert.ok(cards.every(card=>card.offsetWidth===180&&card.offsetHeight===104));
  assert.equal(f.session.geometry.totalHeight,31*156+32);
  const bounds=assertHorizontalNeighbors(cards),metrics=model.mainTimelineMetrics(viewportWidth,{narrow:true});
  assert.ok(bounds[0].left>=metrics.gutter);
  assert.ok(bounds[0].right<=viewportWidth,'the first normal card is complete on a narrow screen');
  assert.ok(Number.parseFloat(f.nodes.get('stage').style.width)>=bounds.at(-1).right,'later projects are retained for horizontal browsing');
});

test('desktop and 390px main timelines leave half a card between dates and keep expanded details clear of neighboring dates',async()=>{
  for(const windowWidth of [1280,390]){
    const viewportWidth=windowWidth===390?286:1124;
    const f=await harness({windowWidth,viewportWidth,viewportHeight:800,responseTransform:fourProjectResponse});
    assert.equal(f.session.geometry.totalHeight,4836+32,'the full 31-day window retains 156px dates plus endpoint margins on both screens');
    const cards=()=>f.nodes.get('bubbles').querySelectorAll('.bubble').filter(card=>card.dataset.projectId==='a');
    const ordered=cards().sort((a,b)=>a.dataset.date.localeCompare(b.dataset.date));
    const scroll=f.nodes.get('timeline-scroll');
    const complete=ordered.filter(card=>Number.parseFloat(card.style.top)>=scroll.scrollTop&&Number.parseFloat(card.style.top)+card.offsetHeight<=scroll.scrollTop+scroll.clientHeight);
    assert.ok(complete.length>=4,'an 800px pane retains several complete readable daily cards');
    for(let index=1;index<ordered.length;index++){
      assert.equal(Number.parseFloat(ordered[index].style.top)-(Number.parseFloat(ordered[index-1].style.top)+ordered[index-1].offsetHeight),52);
    }
    const before=f.session.readingAnchor(),date=before.date;
    await f.session.toggleBubble(date,f.session.timeline.days.find(day=>day.date===date).projects.find(p=>p.project_id==='a'));
    const detail=cards().find(card=>card.dataset.date===date);
    const previous=cards().find(card=>card.dataset.date===model.addDays(date,-1)),next=cards().find(card=>card.dataset.date===model.addDays(date,1));
    assert.ok(previous&&next,'both neighbors remain rendered around the expanded date');
    assert.equal(detail.offsetHeight,310);
    assert.equal(f.session.geometry.byDate.get(date).height,360);
    const beforeGap=Number.parseFloat(detail.style.top)-(Number.parseFloat(previous.style.top)+previous.offsetHeight);
    const afterGap=Number.parseFloat(next.style.top)-(Number.parseFloat(detail.style.top)+detail.offsetHeight);
    assert.ok(beforeGap>=40,'expanded detail clears the preceding card');
    closeTo(afterGap,beforeGap,'expanded detail has the same clearance from both neighboring dates');
    assertAnchorUnchanged(f,{...before,scrollLeft:scroll.scrollLeft});
    f.session.closeBubble();assertAnchorUnchanged(f,before);
    assert.equal(f.session.geometry.totalHeight,4836+32);
    await f.session.showProject('a');
    assert.ok(f.session.snake.heights.every(height=>height===200),'individual project snake retains its existing row size');
    await f.session.showAll();assertAnchorUnchanged(f,before);
  }
});

test('project search stays in the left navigation while current view and latest navigation float over the full-height timeline',async()=>{
  const html=await fs.readFile(new URL('../web/index.html',import.meta.url),'utf8'),css=await fs.readFile(new URL('../web/style.css',import.meta.url),'utf8');
  const aside=html.match(/<aside\b[^>]*>[\s\S]*?<\/aside>/)?.[0],journal=html.match(/<section\b[^>]*class="journal"[^>]*>[\s\S]*?<\/section>/)?.[0];
  assert.ok(aside&&journal,'sidebar and journal stay independently labelled regions');
  for(const id of ['search','status','projects']){
    assert.match(aside,new RegExp(`id="${id}"`),`${id} belongs to the sidebar`);
    assert.doesNotMatch(journal,new RegExp(`id="${id}"`),`${id} stays in the project navigation`);
  }
  for(const id of ['view-title','latest','minimap']){
    assert.doesNotMatch(aside,new RegExp(`id="${id}"`),`${id} leaves room for the complete project list`);
    assert.match(journal,new RegExp(`id="${id}"`),`${id} remains available beside the timeline`);
  }
  assert.match(journal,/class="timeline-overview"/);
  assert.match(journal,/id="timeline-scroll"/);assert.match(journal,/id="empty"/);
  assert.doesNotMatch(journal,/<(?:header|footer)\b|class="view-head"/,'right reading pane has no header or footer rows');
  assert.match(css.match(/\.page\s*\{([^}]+)\}/)?.[1],/height\s*:\s*100dvh(?:;|$)/);
  assert.doesNotMatch(css.match(/\.page\s*\{([^}]+)\}/)?.[1],/\bpadding\s*:\s*[1-9]/,'no outer page padding reduces the reading height');
  assert.match(css.match(/\.workspace\s*\{([^}]+)\}/)?.[1],/height\s*:\s*100%(?:;|$)/,'workspace reaches both vertical page edges');
  assert.match(css.match(/#timeline-scroll\s*\{([^}]+)\}/)?.[1],/flex\s*:\s*1(?:;|$)/,'timeline fills all remaining height of the right pane');
  assert.match(html,/<p\b[^>]*class="sr-only"[^>]*>\s*<span id="range-label"/,'range and boundary captions remain accessible without occupying the canvas');
  const accessibleOnly=css.match(/\.sr-only\s*\{([^}]+)\}/)?.[1];
  for(const property of ['top','left','margin','padding','border'])assert.match(accessibleOnly,new RegExp(`\\b${property}\\s*:\\s*0(?:px)?(?:;|$)`),`accessible-only paragraphs reset ${property} so they cannot create an outer-page scrollbar`);
  assert.match(accessibleOnly,/position\s*:\s*absolute(?:;|$)/,'accessible captions stay outside the full-height flex layout');
  assert.match(css.match(/#status-label\s*\{([^}]+)\}/)?.[1],/clip-path\s*:\s*inset\(50%\)/,'all status text remains accessible without widening the small sync control');
  assert.match(css.match(/\.sidebar-head\s*\{([^}]+)\}/)?.[1],/flex-wrap\s*:\s*nowrap(?:;|$)/,'sync remains beside the diary title in every state');
});

test('main cards cover the shaft at their left third without docking points or thin connectors',async()=>{
  const f=await harness({responseTransform(value){
    for(const day of value.days||[value])for(const p of day.projects||[]){
      const mixed=day.date==='2026-10-09';p.anchor=day.date==='2026-10-08'?{source:'missing'}:{fraction:p.project_id==='a'?(mixed?NaN:-2):(mixed?Infinity:3)};
      p.brief=p.project_id==='a'?'short':'A long summary that must remain the same size as the other project bubble despite different docking times.';
    }
    return closedFullSegments(value);
  }});
  const metrics=model.mainTimelineMetrics(f.nodes.get('timeline-scroll').clientWidth);
  const cards=f.nodes.get('bubbles').querySelectorAll('.bubble');
  assert.ok(cards.length>4);
  assert.equal(f.nodes.get('lines').querySelectorAll('circle').length,0,'daily docking dots are removed');
  assert.ok(mainTracks(f).every(node=>svgNumber(node,'x1')===svgNumber(node,'x2')),'main cards have no separate horizontal docking connectors');
  for(const date of new Set(cards.map(card=>card.dataset.date))){
    const sameDay=cards.filter(card=>card.dataset.date===date),row=f.session.geometry.byDate.get(date);
    assert.equal(sameDay.length,2);
    for(const card of sameDay){
      closeTo(Number.parseFloat(card.style.top),row.y+(row.height-104)/2,`${date} bubble center`);
      assert.equal(card.offsetHeight,104);assert.equal(card.offsetWidth,metrics.bubbleWidth);
      const x=Number.parseFloat(card.style.left)+card.offsetWidth/3;
      const track=mainTracks(f).find(node=>svgNumber(node,'x1')===x&&node.attributes['data-project-id']===card.dataset.projectId);
      assert.ok(track,`${date} ${card.dataset.projectId} shaft is under the left third`);
      assert.ok(svgNumber(track,'y1')<=row.y&&svgNumber(track,'y2')>=row.bottom);
      const source=f.session.timeline.days.find(day=>day.date===date).projects.find(project=>project.project_id===card.dataset.projectId);
      const expected=source.project_id==='a'?(date==='2026-10-09'?NaN:-2):(date==='2026-10-09'?Infinity:3);
      if(date==='2026-10-08')assert.deepEqual(source.anchor,{source:'missing'});
      else assert.ok(Object.is(source.anchor.fraction,expected),'presentation never rewrites authentic anchor metadata');
    }
  }
  const day=f.session.timeline.days.find(day=>day.date==='2026-10-10');
  await f.session.toggleBubble(day.date,day.projects[0]);
  const row=f.session.geometry.byDate.get(day.date),sameDay=f.nodes.get('bubbles').querySelectorAll('.bubble').filter(card=>card.dataset.date===day.date);
  assert.equal(sameDay.find(card=>card.dataset.projectId==='a').offsetHeight,310);
  const ordinary=sameDay.find(card=>card.dataset.projectId==='b');
  closeTo(Number.parseFloat(ordinary.style.top),row.y+(row.height-104)/2,'ordinary bubble remains daily centered beside expanded detail');
  assert.equal(ordinary.offsetHeight,104);assert.equal(ordinary.offsetWidth,metrics.bubbleWidth);
  for(const card of f.nodes.get('bubbles').querySelectorAll('.bubble')){
    const x=Number.parseFloat(card.style.left)+card.offsetWidth/3;
    assert.ok(mainTracks(f).some(track=>Math.abs(svgNumber(track,'x1')-x)<1e-9&&track.attributes['data-project-id']===card.dataset.projectId),'both expanded and ordinary cards keep their own left-third shaft');
  }
});

test('main direction V marks stay centered on each shaft just below a continuous date divider',async()=>{
  const f=await harness({responseTransform(value){
    for(const day of value.days||[])for(const p of day.projects)p.anchor=day.date==='2026-10-09'?{source:'missing'}:{fraction:p.project_id==='a'?-2:3};
    return closedFullSegments(value);
  }});
  const stage=f.nodes.get('stage'),tracks=mainTracks(f),arrows=directionArrows(f);
  const expectedRows=f.session.geometry.rows.filter(row=>row.type==='day'&&row.date>=stage.dataset.renderFrom&&row.date<stage.dataset.renderTo&&row.date<f.session.timeline.to);
  const xs=[...new Set(tracks.map(node=>svgNumber(node,'x1')))];
  assert.equal(xs.length,2);assert.equal(arrows.length,expectedRows.length*2);
  assert.equal(f.nodes.get('lines').querySelectorAll('circle').length,0);
  for(const x of xs)for(const row of expectedRows){
    const boundary=f.session.geometry.byDate.get(model.addDays(row.date,1))?.y??row.bottom;
    const matches=arrows.filter(node=>{const points=arrowPoints(node);return points[1].x===x&&Math.abs((points[0].y+points[1].y)/2-boundary-model.TIMELINE_GEOMETRY.boundaryChevronOffset)<1e-9;});
    assert.equal(matches.length,1,`${row.date} boundary has one V for each continuous project`);
    const points=arrowPoints(matches[0]);
    closeTo((points[0].y+points[1].y)/2,boundary+8,'the V center stays eight pixels below the real date divider');
    closeTo((points[0].x+points[2].x)/2,x,'both arrow wings stay balanced around the shaft');
    assert.ok(Math.abs(points[0].x-points[2].x)>model.TIMELINE_GEOMETRY.trackWidth,'the arrow remains visible beside its thin track');
    assert.ok(svgNumber(matches[0],'stroke-width')>=1,'direction mark has a visible stroke');
    assert.ok(Math.min(...points.map(p=>p.y))>boundary,'the complete V clears the date divider');
    assert.ok(f.nodes.get('bubbles').querySelectorAll('.date-divider').some(divider=>Number.parseFloat(divider.style.top)===boundary),'a rendered divider marks the same next-day boundary');
    const cardBoundsAtDate=f.nodes.get('bubbles').querySelectorAll('.bubble').filter(card=>card.dataset.date===row.date).map(cardBounds);
    for(const card of cardBoundsAtDate)assert.ok(card.bottom<Math.min(...points.map(point=>point.y))-svgNumber(matches[0],'stroke-width')/2,'the date boundary remains visible between cards');
  }
});

test('main direction marks keep the actual day boundary across a transparent year separator whose label clears the shaft',async()=>{
  const f=await harness({responseTransform(value,url){
    if(!url.startsWith('/api/timeline'))return value;
    const response=closedFullSegments(fixtureResponse('2026-12-29','2027-01-02'));
    response.today='2027-01-02';response.range={from:'2026-12-29',to:'2027-01-02'};
    for(const day of response.days)for(const p of day.projects)p.anchor={fraction:p.project_id==='a'?.9:.1};
    return response;
  }});
  const yearRow=f.session.geometry.rows.find(row=>row.type==='year'),arrows=directionArrows(f);
  assert.ok(yearRow);assert.equal(arrows.length,8,'five dates have four continuous boundaries for both projects');
  const label=f.nodes.get('bubbles').querySelector('.year-row');assert.equal(label.textContent,'2027');
  const css=await fs.readFile(new URL('../web/style.css',import.meta.url),'utf8');
  assert.match(css.match(/\.year-row\s*\{([^}]+)\}/)?.[1],/background\s*:\s*transparent(?:;|$)/,'full-width year row does not cover the continuous shaft or the lower half of its direction V');
  const firstShaft=Math.min(...mainTracks(f).map(track=>svgNumber(track,'x1'))),firstArrow=arrows.find(arrow=>arrowPoints(arrow)[1].x===firstShaft);
  const rightEdge=Math.max(...arrowPoints(firstArrow).map(point=>point.x))+svgNumber(firstArrow,'stroke-width')/2;
  assert.ok(Number.parseFloat(label.style.paddingLeft)>=firstShaft+18,'year label starts beyond the shaft with an 18px margin');
  assert.ok(Number.parseFloat(label.style.paddingLeft)>rightEdge,'year text does not cover the larger direction mark');
  const boundary=f.session.geometry.byDate.get('2027-01-01').y;
  assert.equal(arrows.filter(node=>{const points=arrowPoints(node);return (points[0].y+points[1].y)/2===boundary+8;}).length,2);
  for(const arrow of arrows){const points=arrowPoints(arrow),center=(points[0].y+points[1].y)/2;assert.ok(center<=yearRow.y||center>=yearRow.bottom,'year divider is not an extra diary day');}
  for(const card of f.nodes.get('bubbles').querySelectorAll('.bubble')){
    const row=f.session.geometry.byDate.get(card.dataset.date),bounds=cardBounds(card);
    assert.ok(bounds.top>row.y&&bounds.bottom<row.bottom,'cards leave every calendar boundary visible');
  }
});

test('hollow main symbols cover the track, clear the cards, and disappear when their segment ends are offscreen',async()=>{
  const f=await harness({responseTransform(value){
    if(!value.days)return value;
    value.segments=[
      {id:'a:first',project_id:'a',start:'2026-10-01',end:'2026-10-07',open:false,start_kind:'start',end_kind:'pause',next:{date:'2026-10-10',project_id:'a'}},
      {id:'a:second',project_id:'a',start:'2026-10-10',end:'2026-10-11',open:false,start_kind:'resume',end_kind:'stop',previous:{date:'2026-10-07',project_id:'a'}},
      {id:'b:only',project_id:'b',start:'2026-10-01',end:'2026-10-11',open:false,start_kind:'start',end_kind:'stop'},
    ];
    for(const day of value.days){day.projects=day.projects.filter(p=>day.date>='2026-10-01'&&(p.project_id==='b'||day.date<='2026-10-07'||day.date>='2026-10-10'));for(const p of day.projects){p.segment_id=p.project_id==='b'?'b:only':day.date<='2026-10-07'?'a:first':'a:second';p.anchor={fraction:p.project_id==='a'&&day.date==='2026-10-10'?0:1};}}
    return value;
  }});
  const css=await fs.readFile(new URL('../web/style.css',import.meta.url),'utf8'),strokeWidth=Number(css.match(/\.endpoint svg \*\s*\{([^}]+)\}/)?.[1].match(/stroke-width\s*:\s*([\d.]+)/)?.[1]);
  assert.ok(strokeWidth>0);
  const assertJoined=()=>{
    const endpoints=f.nodes.get('bubbles').querySelectorAll('.endpoint'),tracks=mainTracks(f);
    assert.ok(endpoints.some(node=>node.dataset.kind==='resume'));
    assert.ok(endpoints.some(node=>node.dataset.kind==='pause'));
    assert.ok(endpoints.some(node=>node.dataset.kind==='stop'));
    for(const endpoint of endpoints){
      assertEndpointJoined(endpoint,f.nodes.get('lines').querySelectorAll('line'));
      const bounds=endpointPaintBounds(endpoint,strokeWidth);
      const cards=f.nodes.get('bubbles').querySelectorAll('.bubble').filter(card=>card.style['--project-color']===endpoint.style['--project-color']);
      assert.ok(cards.length);
      for(const card of cards){const rect=cardBounds(card);assert.ok(rect.right<bounds.left||rect.left>bounds.right||rect.bottom<bounds.top||rect.top>bounds.bottom,`${endpoint.dataset.kind} painted outline remains visible beside the cards`);}
    }
  };
  assertJoined();
  const scroll=f.nodes.get('timeline-scroll');scroll.scrollTop=0;f.session.onScroll();await f.turn();
  const renderTo=f.nodes.get('stage').dataset.renderTo;
  const starts=f.session.timeline.segments.filter(segment=>segment.start<=renderTo).length;
  const ends=f.session.timeline.segments.filter(segment=>segment.end<=renderTo).length;
  assert.equal(f.nodes.get('bubbles').querySelectorAll('.endpoint').length,starts+ends);
  scroll.scrollTop=f.session.geometry.totalHeight-400;f.session.onScroll();await f.turn();assertJoined();
});

test('endpoint hit areas stay transparent while their interiors mask the thin track',async()=>{
  const css=await fs.readFile(new URL('../web/style.css',import.meta.url),'utf8');
  assert.match(css.match(/\.bubble\s*\{([^}]+)\}/)?.[1],/height\s*:\s*104px(?:;|$)/,'ordinary bubble height matches the rendered DOM harness');
  assert.match(css.match(/\.bubble\.expanded\s*\{([^}]+)\}/)?.[1],/height\s*:\s*310px(?:;|$)/,'expanded bubble height matches the rendered DOM harness');
  for(const selector of ['.endpoint','.endpoint:hover']){
    const rule=css.match(new RegExp(selector.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'\\s*\\{([^}]+)\\}'))?.[1];
    assert.match(rule,/background\s*:\s*transparent(?:;|$)/,`${selector} must not hide the track with its hit rectangle`);
  }
  const iconRule=css.match(/\.endpoint svg \*\s*\{([^}]+)\}/)?.[1];
  assert.match(iconRule,/fill\s*:\s*(?:white|#fff(?:fff)?|var\(--paper\))(?:;|$)/,'the endpoint interior masks the track with the page surface');
  assert.match(css,/\.endpoint svg polygon\s*\{\s*fill:\s*var\(--paper\);/);
  assert.doesNotMatch(css,/endpoint-cover/);
});

test('snake cards cover the lower-third shaft in both directions while preserving supplied time metadata',async()=>{
  const f=await harness({responseTransform(value,url){
    if(!url.includes('/history'))return value;
    const response=closedFullSegments(fixtureResponse('2026-10-05','2026-10-11','a'));
    for(const day of response.days)day.projects[0].anchor={fraction:day.date==='2026-10-08'?3:-2};
    return response;
  }});
  await f.session.showProject('a');
  const {snake}=f.session,cards=f.nodes.get('bubbles').querySelectorAll('.bubble'),dots=f.nodes.get('lines').querySelectorAll('circle');
  assert.ok(snake.cells.some(cell=>cell.direction==='left'));
  assert.equal(dots.length,0,'the project view has no docking dots');
  assert.ok(mainTracks(f).every(node=>svgNumber(node,'y1')===svgNumber(node,'y2')),'snake cards have no separate vertical docking connectors');
  for(const cell of snake.cells.filter(cell=>cell.type==='day')){
    const card=cards.find(card=>card.dataset.date===cell.date);assert.ok(card);
    const y=snake.rowGeometry[cell.row].trackY;
    closeTo(Number.parseFloat(card.style.top)+card.offsetHeight*2/3,y,`${cell.date} ${cell.direction} shaft lies at the card's lower third`);
    assert.deepEqual(cell.project.anchor,{fraction:cell.date==='2026-10-08'?3:-2},'the visual change never rewrites the mean');
    assert.ok(snake.rowGeometry[cell.row].dateY>Number.parseFloat(card.style.top)+card.offsetHeight+12,'the date clears the complete card');
    assert.equal(card.offsetHeight,104);assert.equal(card.offsetWidth,224);
    const sameRow=cards.filter(other=>snake.cells.find(cell=>cell.date===other.dataset.date)?.row===cell.row);
    assert.ok(sameRow.every(other=>other.style.top===card.style.top));
  }
  assert.equal(directionArrows(f).length,snake.cells.filter(cell=>cell.type==='day').length-1,'seven continuous dates have exactly six direction marks');
  for(const arrow of directionArrows(f))assertSnakeArrowOnBoundary(f,arrow);
  for(const endpoint of f.nodes.get('bubbles').querySelectorAll('.endpoint')){
    const paint=endpointPaintBounds(endpoint,model.TIMELINE_GEOMETRY.endpointStroke);
    for(const card of cards){const rect=cardBounds(card);assert.ok(rect.right<paint.left||rect.left>paint.right||rect.bottom<paint.top||rect.top>paint.bottom,'opaque project cards do not cover hollow endpoint outlines');}
  }
});

test('expanding a fully visible card near the viewport top reveals the entire expanded heading and detail',async()=>{
  for(const windowWidth of [1280,390]){
    const f=await harness({windowWidth,viewportWidth:windowWidth===390?286:1124,viewportHeight:800,responseTransform:fourProjectResponse});
    const scroll=f.nodes.get('timeline-scroll'),cards=f.nodes.get('bubbles').querySelectorAll('.bubble').filter(card=>card.dataset.projectId==='a');
    const target=cards.find(card=>Number.parseFloat(card.style.top)>=scroll.scrollTop&&Number.parseFloat(card.style.top)<scroll.scrollTop+150);
    assert.ok(target);
    const date=target.dataset.date,project=f.session.timeline.days.find(day=>day.date===date).projects.find(project=>project.project_id==='a');
    const before=f.session.readingAnchor();
    await f.session.toggleBubble(date,project);
    const card=f.nodes.get('bubbles').querySelector('.bubble.expanded'),rect=cardBounds(card);
    assert.ok(rect.top>=scroll.scrollTop+12,'expanded heading clears the viewport top');
    assert.ok(rect.bottom<=scroll.scrollTop+scroll.clientHeight-12,'the full detail fits in the viewport');
    const usableWidth=scroll.clientWidth-model.mainTimelineMetrics(scroll.clientWidth,{narrow:windowWidth===390}).trailingGap;
    assert.ok(rect.left>=scroll.scrollLeft,'the expanded card clears the left edge');
    assert.ok(rect.right<=scroll.scrollLeft+usableWidth,'the expanded card clears the floating navigation rail');
    f.session.closeBubble();
    assertAnchorUnchanged(f,before);
  }
});

test('expanded snake rows keep the lower-third shaft, date labels and neighboring rows clear',async()=>{
  for(const windowWidth of [1280,390]){
    const f=await harness({windowWidth,viewportWidth:windowWidth===390?286:1124,viewportHeight:800});
    await f.session.showProject('a');
    const target=f.nodes.get('bubbles').querySelectorAll('.bubble').at(-1),date=target.dataset.date;
    const project=f.session.snake.cells.find(cell=>cell.date===date&&cell.project).project;
    await f.session.toggleBubble(date,project);
    const {snake}=f.session;
    for(const cell of snake.cells.filter(cell=>cell.project)){
      const card=f.nodes.get('bubbles').querySelectorAll('.bubble').find(card=>card.dataset.date===cell.date);
      if(!card)continue;
      const rect=cardBounds(card),rowTop=snake.tops[cell.row],rowBottom=rowTop+snake.heights[cell.row];
      closeTo(rect.top+rect.height*2/3,snake.rowGeometry[cell.row].trackY,'all cards retain the lower-third shaft after expansion');
      assert.ok(rect.top>rowTop&&rect.bottom<rowBottom);
      assert.ok(snake.rowGeometry[cell.row].dateY>=rect.bottom+14-1e-9,'row dates remain beneath every card');
    }
    assert.ok(snake.width-snake.contentWidth>=model.mainTimelineMetrics(f.nodes.get('timeline-scroll').clientWidth,{narrow:windowWidth===390}).trailingGap,'snake turns leave scroll clearance for the floating rail');
  }
});

test('300px and 320px reading panes reveal expanded headings while restoring the original reading anchor on close',async()=>{
  for(const height of [300,320])for(const view of ['all','project']){
    const f=await harness({windowWidth:1280,viewportWidth:1040,viewportHeight:height,responseTransform:fourProjectResponse});
    if(view==='project')await f.session.showProject('a');
    const scroll=f.nodes.get('timeline-scroll');
    const target=f.nodes.get('bubbles').querySelectorAll('.bubble').find(card=>card.dataset.projectId==='a'&&Number.parseFloat(card.style.top)>=scroll.scrollTop&&Number.parseFloat(card.style.top)+card.offsetHeight<=scroll.scrollTop+height);
    assert.ok(target,`${height}px ${view}: an ordinary card is visible before expansion`);
    const before=f.session.readingAnchor();
    await f.session.toggleBubble(target.dataset.date,{project_id:'a'});
    const card=f.nodes.get('bubbles').querySelector('.bubble.expanded'),bounds=cardBounds(card);
    assert.ok(bounds.top>=scroll.scrollTop,`${height}px ${view}: the expanded title is not clipped at the viewport top`);
    assert.ok(bounds.top+102<=scroll.scrollTop+height,`${height}px ${view}: the whole heading fits`);
    if(height>=card.offsetHeight)assert.ok(bounds.bottom<=scroll.scrollTop+height,`${height}px ${view}: the complete card fits when physically possible`);
    f.session.closeBubble();assertAnchorUnchanged(f,before);
  }
});

test('cross-year snake direction marks cover only continuous date boundaries and pauses retain a gray dashed connector',async()=>{
  const f=await harness({responseTransform(value,url){
    if(!url.includes('/history'))return value;
    const response=fixtureResponse('2026-12-29','2027-01-05','a');
    response.days=response.days.filter(day=>day.date<='2027-01-01'||day.date==='2027-01-05');
    response.segments=[{id:'a:year-first',project_id:'a',start:'2026-12-29',end:'2027-01-01',open:false,start_kind:'start',end_kind:'pause',next:{date:'2027-01-05',project_id:'a'}},{id:'a:year-last',project_id:'a',start:'2027-01-05',end:'2027-01-05',open:false,start_kind:'resume',end_kind:'stop',previous:{date:'2027-01-01',project_id:'a'}}];
    for(const day of response.days)day.projects[0].segment_id=day.date<='2027-01-01'?'a:year-first':'a:year-last';
    return response;
  }});
  await f.session.showProject('a');
  assert.ok(f.session.snake.cells.some(cell=>cell.type==='year'));
  assert.ok(f.session.snake.cells.some(cell=>cell.type==='pause'));
  assert.equal(directionArrows(f).length,3,'four continuous dates spanning a year have three direction marks, without marks at a pause or final day');
  for(const arrow of directionArrows(f))assertSnakeArrowOnBoundary(f,arrow);
  const pauseRoutes=f.nodes.get('lines').querySelectorAll('path').filter(node=>node.attributes.stroke===model.TIMELINE_GEOMETRY.pauseColor&&node.attributes['stroke-dasharray']);
  assert.equal(pauseRoutes.length,1);assert.equal(pauseRoutes[0].attributes['marker-end'],'url(#pause-arrow)');
  const endpoints=f.nodes.get('bubbles').querySelectorAll('.endpoint');
  for(const endpoint of endpoints){
    assertEndpointJoined(endpoint,f.nodes.get('lines').querySelectorAll('line'));
    if(endpoint.dataset.kind==='pause'){
      const cell=f.session.snake.cells.find(cell=>cell.type==='day'&&(endpoint.dataset.kind==='pause'?cell.date===cell.segment.end&&cell.segment.end_kind==='pause':cell.date===cell.segment.start&&cell.segment.start_kind==='resume'));
      assert.ok(cell);
      const points=endpoint.children[0].children.at(-1).attributes.points.split(' ').map(value=>value.split(',').map(Number));
      assert.equal(points[2][1],12,'single-project triangles point horizontally');
      assert.equal(points[2][0]>points[0][0],cell.direction==='right','pause triangles follow each snake cell direction');
    }
  }
});

test('a pause spanning many years remains visible in a year-only viewport after both activity cards are virtualized away',async()=>{
  const f=await harness({windowWidth:390,viewportWidth:286,viewportHeight:400,responseTransform(value,url){
    if(!url.includes('/history'))return value;
    const response=fixtureResponse('2020-01-01','2020-01-01','a');
    const first=response.days[0],last={...first,date:'2040-01-01',projects:first.projects.map(p=>({...p,segment_id:'a:2040-01-01'}))};
    response.days=[first,last];response.from='2020-01-01';response.to=response.today='2040-01-01';response.range={from:response.from,to:response.to};
    response.segments=[
      {id:'a:2020-01-01',project_id:'a',start:first.date,end:first.date,start_kind:'start',end_kind:'pause',next:{project_id:'a',date:last.date,segment_id:'a:2040-01-01'}},
      {id:'a:2040-01-01',project_id:'a',start:last.date,end:last.date,start_kind:'resume',end_kind:'stop',previous:{project_id:'a',date:first.date,segment_id:'a:2020-01-01'}},
    ];
    first.projects[0].segment_id=response.segments[0].id;
    return response;
  }});
  await f.session.showProject('a');
  const {snake}=f.session,middle=snake.cells.find(cell=>cell.type==='year'&&cell.year===2030);
  assert.ok(middle,'the skipped calendar years retain their own reading cells');
  const scroll=f.nodes.get('timeline-scroll');scroll.scrollTop=snake.tops[middle.row];f.session.onScroll();await f.turn();
  assert.equal(f.nodes.get('bubbles').querySelectorAll('.bubble').length,0,'distant source and resume cards stay outside the virtual render window');
  assert.ok(f.nodes.get('bubbles').querySelectorAll('.snake-year').length>0,'the viewport contains the actual year-only part of the pause');
  const routes=f.nodes.get('lines').querySelectorAll('path').filter(node=>node.attributes.stroke===model.TIMELINE_GEOMETRY.pauseColor&&node.attributes['stroke-dasharray']);
  assert.equal(routes.length,1,'the long pause is rendered when its curve crosses the viewport even though its source card is offscreen');
  assert.equal(routes[0].attributes['marker-end'],'url(#pause-arrow)');
  assert.equal(directionArrows(f).length,0,'a multi-year pause creates no false continuous-day arrow');
});


test('system language and unsupported locales choose the interface without translating diary content', async () => {
  for(const [systemLanguages,expected] of [[['en-US'],'en'],[['zh-TW'],'zh-CN'],[['ja-JP'],'en'],[[],'en']]) {
    const f=await harness({systemLanguages,responseTransform:value=>{for(const day of value.days||[])for(const row of day.projects){row.project_name='日本語の計画';row.brief='計画を更新した';}return value;}});
    assert.equal(f.language,expected);
    assert.equal(f.title,'VibeDays');
    assert.equal(f.nodes.get('diary-title').textContent,'VibeDays');
    assert.equal(f.nodes.get('search').placeholder,expected==='en'?'Search':'搜索');
    assert.equal(f.nodes.get('projects').children[0].textContent,expected==='en'?'All projects':'全部项目');
    assert.equal(f.nodes.get('bubbles').querySelector('.bubble-brief').textContent,'計画を更新した');
    assert.equal(f.transports.some(call=>call.options.method==='POST'),false);
  }
});

test('skill language preference applies during polling and preserves project, details and reading position', async()=>{
  const f=await harness();await f.session.showProject('a');
  const row=f.session.timeline.days.at(-1)?.projects[0]||f.session.cache.bucket?.days.values().next().value?.projects[0];
  const card=f.nodes.get('bubbles').querySelector('.bubble');
  await card.querySelector('.bubble-toggle').dispatch('click');
  const detail=f.nodes.get('bubbles').querySelector('.bubble-detail');detail.scrollTop=35;detail.focus();
  const before=f.session.readingAnchor(),span=f.session.loadedSpan,requests=f.calls.filter(url=>url.includes('/history')||url.startsWith('/api/timeline')).length;
  f.uiLanguage='en';await f.session.poll(true);
  assert.equal(f.language,'en');assert.equal(f.nodes.get('diary-title').textContent,'VibeDays');
  assert.equal(f.session.selectedProject,'a');assert.ok(f.session.expanded);
  assert.deepEqual(f.session.readingAnchor(),before);assert.deepEqual(f.session.loadedSpan,span);
  assert.equal(f.nodes.get('bubbles').querySelector('.bubble-detail').scrollTop,35);
  assert.equal(f.activeElement,f.nodes.get('bubbles').querySelector('.bubble-detail'));
  assert.equal(f.calls.filter(url=>url.includes('/history')||url.startsWith('/api/timeline')).length,requests);
  f.uiLanguage='auto';await f.session.poll(true);assert.equal(f.language,'zh-CN');
  assert.equal(f.transports.some(call=>call.options.method==='POST'),false);
});

test('Escape-restored bubble focus survives the next virtual scroll render without stealing focus from controls', async()=>{
  for(const windowWidth of [1280,390])for(const view of ['all','project']) {
    const f=await harness({windowWidth,viewportWidth:windowWidth-(windowWidth===390?104:156),viewportHeight:800});
    if(view==='project')await f.session.showProject('a');
    const date=f.nodes.get('bubbles').querySelectorAll('.bubble').filter(card=>card.dataset.projectId==='a').at(-1).dataset.date;
    const findCard=()=>f.nodes.get('bubbles').querySelectorAll('.bubble').find(card=>card.dataset.date===date&&card.dataset.projectId==='a');
    await findCard().querySelector('.bubble-toggle').dispatch('click');
    findCard().querySelector('.bubble-detail').focus();
    await f.documentEvent('keydown',{key:'Escape'});
    const restored=findCard().querySelector('.bubble-toggle');
    assert.equal(f.activeElement,restored,`${windowWidth}px ${view}: Escape restores the button`);
    const scroll=f.nodes.get('timeline-scroll'),before=f.nodes.get('bubbles').replacements;
    scroll.scrollTop=Math.max(0,scroll.scrollTop-156);f.session.onScroll();await f.turn();
    const replacement=findCard().querySelector('.bubble-toggle');
    assert.ok(f.nodes.get('bubbles').replacements>before,'scroll crosses a virtual render boundary');
    assert.notEqual(replacement,restored,'the old button was replaced by the virtual render');
    assert.equal(f.activeElement,replacement,`${windowWidth}px ${view}: the replacement button keeps keyboard focus`);
    const search=f.nodes.get('search');search.focus();
    scroll.scrollTop=Math.max(0,scroll.scrollTop-156);f.session.onScroll();await f.turn();
    assert.equal(f.activeElement,search,'a later render does not steal focus from another control');
  }
});

test('legacy bubble counts retain distinct conversation fallback and explain it only on a small star', async()=>{
  const f=await harness({responseTransform:value=>{
    for(const day of value.days||[])for(const row of day.projects){
      row.project_name='跨端日记系统';
      row.source_refs=Array.from({length:15},(_,i)=>`source-${i%2}/session-${i}`);
      row.source_refs.push(row.source_refs[0],row.source_refs[1]);
      row.sourceEntries=[{source_id:'source-0',source_refs:['session-0']},{source_id:'source-1',source_refs:['session-0']}];
      row.anchor={fraction:.5,source:'message',count:152};
    }
    return value;
  }});
  const check=()=>{
    const cards=f.nodes.get('bubbles').querySelectorAll('.bubble');assert.ok(cards.length);
    for(const card of cards){
      assert.equal(card.querySelector('.bubble-project-name').textContent,'跨端日记系统');
      assert.equal(card.querySelector('.bubble-count').textContent,'·15条*');
      assert.equal(card.querySelector('.bubble-count-separator').attributes['aria-hidden'],'true');
      assert.match(card.querySelector('.bubble-count-status').title,/用户消息数.*会话数代替/);
      assert.match(card.querySelector('.bubble-toggle').attributes['aria-label'],/跨端日记系统 · 15条/);
      assert.equal(card.offsetHeight,card.className.includes('expanded')?310:104);
    }
  };
  check();await f.session.showProject('a');check();
  await f.nodes.get('bubbles').querySelector('.bubble-toggle').dispatch('click');check();
  assert.ok(f.nodes.get('bubbles').querySelector('.bubble-detail'));
  f.uiLanguage='en';await f.session.poll(true);
  assert.equal(f.nodes.get('bubbles').querySelector('.bubble-count').textContent,'·15 messages*');
  assert.match(f.nodes.get('bubbles').querySelector('.bubble-count-status').title,/conversation counts are used instead/);
  assert.equal(f.transports.some(call=>call.options.method==='POST'),false);
});

test('hovering any bubble does not expose positioning hints, even when its time is unavailable', async()=>{
  for(const anchor of [{fraction:.5,source:'message',count:33},{fraction:.5,source:'session',approximate:true,count:9},{fraction:.5,source:'missing',count:0}]){
    const f=await harness({responseTransform:value=>{
      for(const day of value.days||[])for(const row of day.projects){row.anchor=anchor;row.source_refs=['one-session'];}
      return value;
    }});
    const check=()=>{
      const cards=f.nodes.get('bubbles').querySelectorAll('.bubble');assert.ok(cards.length);
      for(const card of cards){
        const button=card.querySelector('.bubble-toggle');
        assert.equal(button.title,undefined);assert.equal(button.attributes.title,undefined);assert.equal(card.title,undefined);
        assert.equal(card.querySelector('.bubble-count').textContent,'·1条*');
        assert.equal(button.attributes['aria-expanded'],String(card.className.includes('expanded')));
      }
    };
    check();await f.session.showProject('a');check();
    await f.nodes.get('bubbles').querySelector('.bubble-toggle').dispatch('click');check();
  }
});

test('bubble count handles a single English legacy estimate and unavailable references without inventing zero',async()=>{
  const f=await harness({uiLanguage:'en',responseTransform:value=>{
    for(const day of value.days||[])for(const row of day.projects)row.source_refs=row.project_id==='a'?['session','',' ',null,'session']:undefined;
    return value;
  }});
  const cards=f.nodes.get('bubbles').querySelectorAll('.bubble');assert.ok(cards.length);
  for(const card of cards){
    const count=card.querySelector('.bubble-count');
    if(card.dataset.projectId==='a')assert.equal(count.textContent,'·1 message*');
    else{assert.equal(count,null);assert.doesNotMatch(card.querySelector('.bubble-toggle').attributes['aria-label'],/0 messages/);}
  }
});

test('published user counts replace sessions without a star, including known zero and project histories',async()=>{
  const f=await harness({responseTransform:value=>{
    for(const day of value.days||[])for(const row of day.projects){
      row.source_refs=['one-session'];row.anchor={fraction:.5,source:'message',count:999};
      row.message_count={value:row.project_id==='a'?15:0,incomplete:false,fallback_sources:[]};
    }
    return value;
  }});
  const check=()=>{
    const cards=f.nodes.get('bubbles').querySelectorAll('.bubble');assert.ok(cards.length);
    for(const card of cards){
      assert.equal(card.querySelector('.bubble-count').textContent,card.dataset.projectId==='a'?'·15条':'·0条');
      assert.equal(card.querySelector('.bubble-count-status'),null);
      assert.doesNotMatch(card.querySelector('.bubble-toggle').attributes['aria-label'],/暂估/);
      assert.equal(card.querySelector('.bubble-toggle').title,undefined);
    }
  };
  check();await f.session.showProject('a');check();
  await f.nodes.get('bubbles').querySelector('.bubble-toggle').dispatch('click');check();
});

test('mixed-source count names missing sources on the star and removes it when those sources update',async()=>{
  let legacy=true;
  const f=await harness({responseTransform:value=>{
    for(const day of value.days||[])for(const row of day.projects){
      row.message_count={value:legacy?12:30,incomplete:legacy,fallback_sources:legacy?[{source_id:'linux-old',source_name:'Linux Codex'}]:[]};
    }
    return value;
  }});
  await f.session.showProject('a');await f.nodes.get('bubbles').querySelector('.bubble-toggle').dispatch('click');
  const body=f.nodes.get('bubbles').querySelector('.bubble-detail');body.scrollTop=35;
  const before=f.session.readingAnchor();
  assert.equal(f.nodes.get('bubbles').querySelector('.bubble-count').textContent,'·12条*');
  const star=f.nodes.get('bubbles').querySelector('.bubble-count-status');
  assert.match(star.title,/会话数代替：Linux Codex/);
  assert.equal(star.attributes['aria-label'],star.title);
  assert.match(f.nodes.get('bubbles').querySelector('.bubble-toggle').attributes['aria-label'],/暂估/);
  legacy=false;f.publication={revision:'two',epoch:'four'};f.status={state:'idle',timeline_revision:'two',source_epoch:'four'};
  await f.session.poll(true);
  assert.equal(f.nodes.get('bubbles').querySelector('.bubble-count').textContent,'·30条');
  assert.equal(f.nodes.get('bubbles').querySelector('.bubble-count-status'),null);
  assert.ok(f.session.expanded);assert.deepEqual(f.session.readingAnchor(),before);
  assert.equal(f.nodes.get('bubbles').querySelector('.bubble-detail').scrollTop,35);
  assert.equal(f.transports.some(call=>call.options.method==='POST'),false);
});

test('a click during background data transfer still requests the complete refresh once',async()=>{
  const f=await harness({initialStatus:{state:'idle',timeline_revision:'one',source_epoch:'four',sync:{state:'syncing',pending:true}}});
  await f.nodes.get('sync').dispatch('click');
  assert.equal(f.transports.filter(call=>call.options.method==='POST'&&call.url==='/api/refresh').length,1);
  await f.nodes.get('sync').dispatch('click');
  assert.equal(f.transports.filter(call=>call.options.method==='POST').length,1);
});

test('a publication arriving during the return-to-main read is applied even after its status revision was consumed',async()=>{
  const f=await harness();await f.session.showProject('a');
  f.publication={revision:'two',epoch:'four'};f.status={state:'completed',timeline_revision:'two',source_epoch:'four'};
  await f.session.poll(true);
  f.delayed=true;const returning=f.session.showAll();await f.turn();await f.turn();
  assert.ok(f.waits.length);
  f.publication={revision:'three',epoch:'four'};
  f.status={state:'completed',timeline_revision:'three',source_epoch:'four',sync:{state:'synced',pending:false},data_action:{state:'completed',action:'refresh',phase:'done'},integration:{state:'ready',usable:true}};
  await f.session.poll(true);
  f.delayed=false;for(const waiting of f.waits)waiting.resolve();await returning;
  await f.session.poll(true);
  assert.equal(f.session.timeline.data_revision,'three');
  assert.equal(f.session.selectedProject,null);
  assert.equal(f.nodes.get('sync').attributes['aria-busy'],'false');
});
