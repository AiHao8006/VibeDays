import { resolveLocale, createTranslator, browserLanguageOptions } from '../shared/i18n.js';
import { addDays, dayDistance, diaryDate, formatLocalTimestamp, windowAround, extendProjectColors, assignSegmentLanes, buildDateRows, bubbleRowGeometry, dateAtOffset, offsetForDate, buildSnakeCells, mainTimelineMetrics, snakeRowGeometry, TIMELINE_GEOMETRY, boundaryChevronGeometry, snakeBoundaryChevronGeometry, endpointGeometry, snakeConnectorGeometry } from './timeline-model.js';
import { TimelineStore, RequestPool, edgeRange, extendSpan } from './timeline-store.js';
import { installTimelinePan } from './timeline-pan.js';
import { installScrollActivity } from './scroll-activity.js';
import { createExtensionHost } from './extensions.js';
import { createFrontendAction } from './frontend-action.js';
import { createBubbleActions } from './bubble-actions.js';
import { diaryItemText } from './diary-source-labels.js';
import { diaryItems } from '../shared/diary-items.js';
import { createEditHistory } from './edit-history.js';
import { createProjectColors } from './project-colors.js';
import { projectIcon } from './project-icon.js';
import { createSidebar } from './sidebar.js';
import { createDiaryRuntime, demoLabels } from './runtime.js';
import { createVisualSchemes } from './visual-schemes.js';

const $ = id => document.getElementById(id);
installScrollActivity(document, window);
const languageOptions = await browserLanguageOptions(window);
const runtime = createDiaryRuntime({document,view:window,languageOptions});
const browserTimeZone=()=>new Intl.DateTimeFormat().resolvedOptions().timeZone;
const currentDiaryDate=()=>runtime.diaryToday(diaryDate(new Date(),browserTimeZone()));
function localTimelineMetadata(value) {
  return {...value,today:currentDiaryDate()};
}
function localDisplayRange(range) {
  if(!range)return range;
  const today=currentDiaryDate();
  return {...range,from:range.from<today?range.from:today,to:range.to>today?range.to:today};
}
const request = (url,options) => runtime.fetch(url,options);
const scroll = $('timeline-scroll');
const svgNS = 'http://www.w3.org/2000/svg';
let timeline = null, overview = null, history = null, geometry = null, snake = null;
let colors = new Map(), registry = new Map(), projectAliases = {}, projectCatalog = null, projectReferenceCatalog = [];
const icons = new Map();
let registryEpoch=null;
let selectedProject = null, expanded = null, returnAnchor = null, selectedDate = null;
let recentBubbleProject = null;
let requestId = 0, miniRequestId = 0, detailRequestId = 0, pendingWindow = '', scrollFrame = 0;
let polling = false, bubbleSaveRefreshPending = false, manualSavePending = null, lastProgress = '', detail = null, detailError = false, miniTimer = null;
let mutationRefreshWaiters=[];
let pendingProject = null;
let today = currentDiaryDate(), rendering = false;
let browserDiaryDay=today;
const cache = new TimelineStore(), requests = new RequestPool(2);
let loadedSpan = null, spanId = 0, transportSequence = 0, expectedRevision = null, expectedEpoch = null;
let mainReturnContext = null, renderKey = '', geometryKey = '', edgeBusy = false, refreshBusy = false;
let virtualFrom = null, virtualTo = null;
const detailPositions=new Map();
let nextPollAt=0, readRetry=null, currentStatus=null;
let readVersionWaiting=false, versionReadRetry=null, readRetrying=false, readFailure=null;
let initialReadFailures=0, initialReadRetryAt=0, initialReadRecovering=false;
let initialReadWaiting=false;
let syncSubmitting=false, syncStarting=null, syncError=null, statusOpen=false, statusSyncPending=false;
let syncFailureDetail=null, statusReadError=null, statusReceivedAt=null;
let syncActionId=null;
let lastRequestedAction=null;
let statusHover=false, statusFocus=false, statusDismissed=false, statusCloseTimer=null;
let publicationRefreshPending=false;
const frontendAction=createFrontendAction({request,synchronize:action=>synchronizeDiary(action)});
const readingStorageKey='aidiary-reading-v1';
let savedReading=null,restoringReading=false;
let deferredReading=null,extensionsRead=null,featuresRead=null,featuresConfigured=false,readingInteraction=0;
let uiPreference=runtime.interfaceLanguage||'auto', migrationPending=false;
const systemLanguages=()=>globalThis.navigator?.languages?.length?globalThis.navigator.languages:[globalThis.navigator?.language];
let locale=resolveLocale(uiPreference,systemLanguages(),languageOptions), t=createTranslator(locale);
const sidebarShell=createSidebar({document,view:window,storage:runtime.localStorage,translate:key=>t(key),beforeResize:captureSidebarLayout,afterResize:state=>{geometryKey='';renderKey='';if(timeline){renderCurrent(state.anchor);if(state.reveal){renderKey='';renderCurrent();revealExpandedBubble();}extensions.refresh();scheduleMini();}}});
const writable=()=>Boolean(currentStatus&&!currentStatus.view_only&&!currentStatus.viewOnly);
let editToast=null,editToastTimer=null,colorFocusContext=null;
function announceEdit(text){
  $('announcement').textContent=text;
  if(!editToast){editToast=el('div','edit-toast');editToast.setAttribute('aria-hidden','true');$('journal').append(editToast);}
  editToast.textContent=text;editToast.hidden=false;window.clearTimeout(editToastTimer);editToastTimer=window.setTimeout(()=>{editToast.hidden=true;},4000);
}
// A notice about an earlier action must not sit over a newly opened dialog's buttons.
function clearEditToast(){window.clearTimeout(editToastTimer);if(editToast)editToast.hidden=true;}
async function editRequest(url,options={}){
  const controller=new AbortController(),timer=window.setTimeout(()=>controller.abort(),15000);
  try{const response=await request(url,{...options,signal:controller.signal}),value=await response.json();if(!response.ok)throw Object.assign(new Error(value.error||'SAVE_FAILED'),{code:value.error,status:response.status});return value;}
  finally{window.clearTimeout(timer);}
}
const editHistory=createEditHistory({document,translate:key=>t(key),writable,request:editRequest,announce:announceEdit,
  flush:options=>extensions.flushEdits(options),blockUndo:()=>bubbleActions.editing,
  undoDraft:()=>projectColors.isOpen()?projectColors.undoDraft():null,
  save:async()=>{if(!await bubbleActions.save())return false;if(!await projectColors.save())return false;saveReading();return true;},
  afterUndo:async result=>{await extensions.afterUndo(result);await projectColors.refresh();publicationRefreshPending=true;if(polling){bubbleSaveRefreshPending=true;await new Promise(resolve=>mutationRefreshWaiters.push(resolve));}else await poll(true);},
});
const projectColors=createProjectColors({document,view:window,root:$('journal'),request:editRequest,t:(key,params)=>t(key,params),announce:announceEdit,
  restoreFocus:()=>restoreActionFocus(colorFocusContext||{}),
  onSaved:(state,mutation)=>editHistory.record(mutation),
  onColorsChanged:state=>{for(const project of state.projects||[]){colors.set(project.id,project.color);icons.set(project.id,project.icon);}if(!timeline)return;const anchor=readingAnchor();renderKey='';renderProjects();renderCurrent(anchor);extensions.refresh();scheduleMini();},
});
const extensions=createExtensionHost({document,view:window,fetch:request,sessionStorage:runtime.sessionStorage,localStorage:runtime.localStorage,scroll,stage:$('stage'),journal:$('journal'),locale:()=>locale,translate:(key,params)=>t(key,params),writable,recordUndo:(...args)=>editHistory.record(...args),projects:()=>[...(projectCatalog||registry).values()],projectAliases:()=>projectAliases,projectReferences:()=>projectReferenceCatalog,color:id=>colors.get(id),today:()=>today,projectView:()=>Boolean(selectedProject),selection:()=>({projectId:selectedProject||null,projectName:selectedProject?(history?.project?.name||projectCatalog?.get(selectedProject)?.name||registry.get(selectedProject)?.name||selectedProject):null}),api,read:readJsonResponse,diagnostic:recordClientDiagnostic,relayout:({heightDelta=0,interactive=false}={})=>{
  const top=scroll.scrollTop,left=scroll.scrollLeft,anchor=interactive?null:readingAnchor();geometryKey='';renderKey='';if(!timeline)return;renderCurrent(anchor);if(interactive)scroll.scrollTop=Math.max(0,top+heightDelta);scroll.scrollLeft=left;renderCurrent();saveReading();
}});
const visualSchemes=createVisualSchemes({document,view:window,request:editRequest,locale:()=>locale,translate:(key,params)=>t(key,params),announce:announceEdit});
let languageSelectionVersion=0, languageSaving=false;
const interfaceLanguage={current:()=>uiPreference,chineseFontAvailable:languageOptions.chineseFontAvailable,async save(uiLanguage){languageSaving=true;++languageSelectionVersion;try{const saved=await editRequest('/api/interface-language',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({uiLanguage})});setInterfaceLanguage(saved.uiLanguage);}finally{languageSaving=false;++languageSelectionVersion;}}};
const bubbleActions=createBubbleActions({document,view:window,fetch:request,scroll,container:$('journal'),beforeMenu:()=>sidebarShell.closeOnSelection(),today:()=>today,projects:()=>[...(projectCatalog||registry).values()],projectColor:id=>colors.get(id),translate:(key,params)=>t(key,params),writable,recordUndo:(...args)=>editHistory.record(...args),colors:(id,context)=>{colorFocusContext=context;clearEditToast();return projectColors.open(id);},actions:context=>extensions.contextActions(context),backgroundActions:context=>extensions.backgroundContextActions(context),visualSchemes,interfaceLanguage,dismissExtensions:()=>extensions.dismiss(),announce:announceEdit,clearNotice:clearEditToast,restoreFocus:restoreActionFocus,saved:context=>{if(context.action)manualSavePending=context;if(polling){bubbleSaveRefreshPending=true;return;}return poll(true);}});
const extensionContext=()=>({view:selectedProject?'project':'main',from:timeline?.from,to:timeline?.to,rangeTo:timeline?.range?.to});
function projectContext(node,id,name,type='track'){extensions.projectContext(node,id,name);bubbleActions.attach(node,()=>({type,project:{project_id:id,project_name:name||projectCatalog?.get(id)?.name||registry.get(id)?.name||id}}));}
function restoreActionFocus(context){
  if(bubbleActions.active)return;
  if(sidebarShell.collapsed&&$('sidebar').contains(context.target)){$('sidebar-toggle').focus({preventScroll:true});return;}
  if(context.target===$('journal')){scroll.focus({preventScroll:true});return;}
  if(context.target?.isConnected&&(context.target.tagName==='BUTTON'||context.target.querySelector?.('.bubble-toggle'))){(context.target.querySelector?.('.bubble-toggle')||context.target).focus?.({preventScroll:true});return;}
  const id=context.project?.project_id||context.project?.id;
  if(id&&context.date){focusBubble(context.date,id);if([...$('bubbles').querySelectorAll('.bubble')].some(card=>card.dataset.date===context.date&&card.dataset.projectId===id))return;}
  const target=[...$('projects').querySelectorAll('button')].find(node=>id?node.dataset.projectId===id:!node.dataset.projectId);
  (target&&!$('projects').hidden?target:scroll).focus({preventScroll:true});
}
async function finishManualSave(context){
  if(bubbleActions.active)return;
  const id=context.result.project_id||context.result.project?.id;
  if(context.action==='create-diary'){await showProject(id);if(bubbleActions.active)return;locateDate(context.result.date);renderKey='';renderSnake();focusBubble(context.result.date,id);}
  else if(context.action==='rename-project'){restoreActionFocus({...context,project:{id}});}
  else if(context.action==='merge-project'){
    if(selectedProject===id)await showProject(context.result.target_id);
    restoreActionFocus({...context,project:{id:context.result.target_id}});
  }
  else if(context.action==='detach-project-source'){restoreActionFocus({...context,project:{id}});}
  else if(context.action==='delete-project'){
    if(selectedProject===id)await showAll();renderProjects();restoreActionFocus({});
  }else if(context.action==='delete-diary'){
    if(expanded?.project_id===id&&expanded.date===context.result.date){expanded=null;detail=null;++detailRequestId;renderKey='';renderCurrent();}
    restoreActionFocus(context);
  }
  $('announcement').textContent=t(context.action==='merge-project'?'projectMerged':context.action==='detach-project-source'?'projectSourceDetached':context.action==='rename-project'?'projectRenamed':context.action==='create-diary'?'diaryCreated':context.action==='delete-project'?'projectDeleted':'diaryDeleted');
}
async function applyPreferences(preferences){const anchor=readingAnchor(),interaction=readingInteraction;if(await extensions.configure(preferences,today)){geometryKey='';renderKey='';if(timeline)renderCurrent(interaction===readingInteraction?anchor:readingAnchor());bubbleActions.dismiss();}}
function readPreferences() {
  const schemeVersion=visualSchemes.selectionVersion,languageVersion=languageSelectionVersion;
  return api('/api/preferences').then(preferences=>{
    if(preferences&&(languageSaving||languageVersion!==languageSelectionVersion))preferences={...preferences,uiLanguage:uiPreference};
    if(preferences){setInterfaceLanguage(preferences.uiLanguage);void visualSchemes.refresh(preferences.visualScheme,schemeVersion);}
    return preferences;
  }).catch(()=>null);
}
function cancelDeferredReading() {
  ++readingInteraction;
  if(!deferredReading)return;
  deferredReading=null;restoringReading=false;saveReading();
}
function finishDeferredReading() {
  if(!deferredReading)return;
  const saved=deferredReading;deferredReading=null;
  if(saved.intent===requestId&&saved.interaction===readingInteraction&&saved.value.projectId===selectedProject) {
    const value=normalizeSavedReading(saved.value);
    if(mainReturnContext&&value.main?.anchor?.extension)mainReturnContext.anchor=value.main.anchor;
    if(value.anchor.extension){renderKey='';renderCurrent(value.anchor);renderCurrent();}
  }
  restoringReading=false;saveReading();
}
function refreshFeatures(preferencesRead) {
  if(featuresRead)return featuresRead;
  featuresRead=(async()=>{
    // Optional modules and their I/O never hold the status or diary reader open.
    const available=await extensionsRead;
    const preferences=await preferencesRead;
    if(available!==false&&preferences){await applyPreferences(preferences);featuresConfigured=true;}
    if(preferences||available===false)finishDeferredReading();
    if(available!==false)await extensions.poll(today);
    if(currentStatus)renderStatus(currentStatus);
  })().catch(()=>{finishDeferredReading();recordClientDiagnostic('extension-lifecycle-failed',{code:'EXTENSION_REFRESH_FAILED'});}).finally(()=>{featuresRead=null;});
  return featuresRead;
}

function applyInterfaceLanguage() {
  document.documentElement.lang=locale==='zh'?'zh-CN':'en'; document.title=t('title');
  const text={ 'diary-title':'diary', 'status-label':'connecting', 'loading-label':'loading', retry:'retryRead', 'boundary-label':migrationPending?'boundaryLegacy':'boundary' };
  for(const [id,key] of Object.entries(text))$(id).textContent=t(key);
  const labels={sidebar:'sidebar', 'status-content':'syncStatus', search:'searchLabel', minimap:'minimap', projects:'projects', journal:'journal', 'timeline-scroll':'timeline'};
  for(const [id,key] of Object.entries(labels))$(id).setAttribute('aria-label',t(key));
  $('search').placeholder=t('search'); $('latest').title=t('latestTitle');
  sidebarShell.label();
  renderLatestAction();
  $('sync').removeAttribute('title');
  if(!currentStatus)$('sync').setAttribute('aria-label',t('sync'));
  extensions.languageChanged();
  if(runtime.demo){const labels=demoLabels(locale);$('demo-banner').hidden=false;$('demo-name').textContent=labels.name;$('demo-banner').setAttribute('aria-label',labels.name);}
}
function setInterfaceLanguage(preference=uiPreference) {
  uiPreference=['auto','en','zh'].includes(preference)?preference:'auto';
  const next=resolveLocale(uiPreference,systemLanguages(),languageOptions);if(next===locale)return;
  const anchor=readingAnchor();locale=next;t=createTranslator(locale);applyInterfaceLanguage();
  renderProjects();renderKey='';renderCurrent(anchor);if(currentStatus)renderStatus(currentStatus);
}
applyInterfaceLanguage();

function savedAnchor(value) {
  value=extensions.normalizeAnchor(value);
  if(!value||typeof value.date!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value.date)||!Number.isFinite(Date.parse(value.date))||new Date(value.date).toISOString().slice(0,10)!==value.date||!Number.isFinite(value.fraction)||!Number.isFinite(value.scrollLeft))return null;
  return {date:value.date,type:value.type==='year'?'year':'day',snake:Boolean(value.snake),...(typeof value.extension==='string'?{extension:value.extension}:{}),cellType:['day','pause','year'].includes(value.cellType)?value.cellType:'day',fraction:Math.max(0,Math.min(1,value.fraction)),viewportOffset:scroll.clientHeight/2,scrollLeft:Math.max(0,value.scrollLeft)};
}
function savedSpan(value) {
  const from=savedAnchor({date:value?.from,fraction:0,scrollLeft:0}),to=savedAnchor({date:value?.to,fraction:0,scrollLeft:0});
  return from&&to&&from.date<=to.date?{from:from.date,to:to.date}:null;
}
function readSavedReading() {
  try {
    const value=JSON.parse(runtime.sessionStorage?.getItem(readingStorageKey)||'null'),anchor=savedAnchor(value?.anchor);
    if(value?.version!==1||!anchor||value.projectId!=null&&(typeof value.projectId!=='string'||!/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(value.projectId)))return null;
    return {projectId:value.projectId||null,anchor,span:savedSpan(value.span),main:{anchor:savedAnchor(value.main?.anchor),span:savedSpan(value.main?.span)},rawAnchors:{anchor:value.anchor,main:value.main?.anchor}};
  } catch { return null; }
}
function normalizeSavedReading(value) {
  // Legacy feature markers remain memory-only until the owning module mounts.
  return {...value,anchor:savedAnchor(value.rawAnchors?.anchor||value.anchor)||value.anchor,main:{...value.main,anchor:savedAnchor(value.rawAnchors?.main||value.main?.anchor)||value.main?.anchor}};
}
function saveReading() {
  if(restoringReading)return;
  const anchor=savedAnchor(readingAnchor());if(!anchor)return;
  const main=selectedProject?{anchor:savedAnchor(mainReturnContext?.anchor||returnAnchor),span:savedSpan(mainReturnContext?.span)}:{anchor,span:savedSpan(loadedSpan)};
  try {runtime.sessionStorage?.setItem(readingStorageKey,JSON.stringify({version:1,projectId:selectedProject,anchor,span:selectedProject?null:savedSpan(loadedSpan),main}));} catch {}
}
async function restoreSavedReading(value,{intent=requestId,interaction=readingInteraction}={}) {
  const main=value.projectId?value.main:{anchor:value.anchor,span:value.span},anchor=main.anchor||value.anchor;
  const bounds=localDisplayRange(timeline.range),windowRange=windowAround(anchor.date,{firstDate:bounds.from,lastDate:bounds.to});
  let span=main.span||{from:windowRange.start,to:windowRange.end};
  const earliest=bounds.from<addDays(bounds.to,-30)?bounds.from:addDays(bounds.to,-30);
  span={from:span.from<earliest?earliest:span.from,to:span.to>bounds.to?bounds.to:span.to};
  if(span.from>span.to)span={from:windowRange.start,to:windowRange.end};
  if(!await ensureSpan(span,intent)||intent!==requestId||interaction!==readingInteraction)return null;
  applyMulti(span,anchor);
  if(value.projectId&&intent===requestId) {
    const navigating=selectedProject!==value.projectId||pendingProject;
    const navigation=intent+(navigating?1:0),nextInteraction=interaction+(navigating?1:0);
    await showProject(value.projectId);
    if(requestId!==navigation||readingInteraction!==nextInteraction)return null;
    if(history&&selectedProject===history.project?.id) {restoreAnchor(value.anchor);selectedDate=value.anchor.date;renderKey='';renderSnake();scheduleMini(value.anchor.date);updateVisible();}
    return {intent:navigation,interaction:nextInteraction};
  }
  return {intent,interaction};
}
async function restoreInitialReading() {
  if(!timeline||!savedReading)return;
  const saved=featuresConfigured?normalizeSavedReading(savedReading):savedReading;savedReading=null;
  const restored=await restoreSavedReading(saved,{intent:requestId,interaction:readingInteraction});
  if(!restored||restored.intent!==requestId||restored.interaction!==readingInteraction){restoringReading=false;saveReading();return;}
  if(!featuresConfigured)deferredReading={value:saved,...restored};
  else {restoringReading=false;saveReading();}
}
async function startDiary() {
  try{await runtime.initialize();today=currentDiaryDate();browserDiaryDay=today;}
  catch(error){readRetry=()=>startDiary();statusReadError=error.message||t('readUnavailable');renderStatus(currentStatus||{state:'idle'});setInitialLoading(false);$('empty').hidden=false;$('empty').textContent=t('readUnavailable');return;}
  savedReading=readSavedReading();restoringReading=Boolean(savedReading);
  const preferencesRead=readPreferences();
  // A launch request and its progress must not depend on a visible browser frame.
  setInterval(()=>Promise.all([
    poll(false,{refreshExtensions:Boolean(extensionsRead),initialRead:true,statusOnly:!timeline||Boolean(pendingWindow)}),
    recoverInitialRead(),
  ]),2500);
  // The published timeline is sufficient to display a coherent first view.
  const firstRead=loadWindow(today,{initial:true});
  await firstRead;
  if(timeline){expectedRevision=timeline.data_revision||null;expectedEpoch=timeline.source_epoch||null;}
  // The application owns startup: published content first, then the sync control.
  // Neither optional modules, reading restoration nor suspended frames can delay it.
  const startupStatus=poll(true,{preferencesRead,refreshExtensions:false,initialRead:true,statusOnly:true});
  if(timeline)await restoreInitialReading();
  await new Promise(resolve=>{const timer=window.setTimeout(resolve,250);requestAnimationFrame(()=>requestAnimationFrame(()=>{window.clearTimeout(timer);resolve();}));});
  extensionsRead=extensions.load().then(()=>true).catch(()=>{recordClientDiagnostic('extension-lifecycle-failed',{code:'EXTENSION_DISCOVERY_FAILED'});return false;});
  refreshFeatures(preferencesRead);
  await startupStatus;
  await poll(true,{preferencesRead,refreshExtensions:false,initialRead:true});
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}
function contentEl(tag, cls, text) {
  const node=el(tag,cls,text);node.setAttribute('dir','auto');return node;
}
function shape(tag, attributes) {
  const node = document.createElementNS(svgNS, tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  return node;
}
function line(x1, y1, x2, y2, color, width = TIMELINE_GEOMETRY.trackWidth, projectId=null) {
  const node=shape('line', {x1,y1,x2,y2,stroke:color,'stroke-width':width,'stroke-linecap':width===TIMELINE_GEOMETRY.trackWidth?'butt':'round'});
  if(projectId){node.setAttribute('data-project-id',projectId);projectContext(node,projectId);} $('lines').append(node);
}
function path(d, color, width = TIMELINE_GEOMETRY.trackWidth, attributes={}) { const node=shape('path',{d,stroke:color,'stroke-width':width,fill:'none','stroke-linecap':'round','stroke-linejoin':'round',...attributes});if(attributes['data-project-id'])projectContext(node,attributes['data-project-id']);$('lines').append(node); }
function directionMark(chevron,color,attributes={}) {
  const transform=chevron.rotation?`rotate(${chevron.rotation} ${chevron.center.x} ${chevron.center.y})`:null;
  path(chevron.d,'var(--paper)',chevron.strokeWidth+3,transform?{transform}:{});
  path(chevron.d,color,chevron.strokeWidth,{'data-direction-arrow':'true',...attributes,...(transform?{transform}:{})});
}
async function readJsonResponse(url,{timeoutMs=15000,code='DIARY_READ_TIMEOUT'}={}) {
  const controller=globalThis.AbortController?new AbortController():null;
  const startedAt=Date.now();let timer,phase='connection',httpStatus,timedOut=false;
  const pending=(async()=>{const response=await request(url,controller?{signal:controller.signal}:{});httpStatus=response.status;phase='json';const result=response.ok?await response.json():null;return {response,result,elapsed_ms:Date.now()-startedAt};})();
  try{return await Promise.race([pending,new Promise((_,reject)=>{timer=window.setTimeout(()=>{timedOut=true;reject(Object.assign(new Error(code),{code}));controller?.abort();},timeoutMs);})]);}
  catch(error){throw Object.assign(new Error(error?.message||code),{code:timedOut?code:phase==='json'?'DIARY_RESPONSE_INVALID':'DIARY_CONNECTION_FAILED',read_category:timedOut?'timeout':phase,read_phase:phase,elapsed_ms:Date.now()-startedAt,timeout_ms:timeoutMs,...(httpStatus?{status:httpStatus}:{})});}
  finally{window.clearTimeout(timer);}
}
async function api(url) {
  const options=url==='/api/status'?{code:'STATUS_READ_TIMEOUT'}:url==='/api/preferences'?{timeoutMs:5000,code:'PREFERENCES_READ_TIMEOUT'}:{};
  const {response,result,elapsed_ms}=await readJsonResponse(url,options);
  if(runtime.demo&&response.status===410)throw Object.assign(new Error(demoLabels(locale).expired),{status:410,code:'DEMO_SESSION_EXPIRED'});
  if(!response.ok)throw Object.assign(new Error(String(response.status)),{status:response.status,code:'DIARY_HTTP_FAILED',read_category:'http',elapsed_ms});
  return result;
}
function readFailureDetails(error) {
  return {code:/^[A-Z][A-Z0-9_]{0,79}$/.test(error?.code||'')?error.code:'DIARY_READ_FAILED',category:error?.read_category||'presentation',...(error?.read_phase?{phase:error.read_phase}:{}),...(error?.status?{http_status:error.status}:{}),...(Number.isFinite(error?.elapsed_ms)?{elapsed_ms:error.elapsed_ms}:{}),...(Number.isFinite(error?.timeout_ms)?{timeout_ms:error.timeout_ms}:{})};
}
function discover(value) {
  if(value.source_epoch&&registryEpoch!==value.source_epoch) {registry.clear();projectAliases={};projectCatalog=null;projectReferenceCatalog=[];registryEpoch=value.source_epoch;}
  if(value.aliases)projectAliases={...value.aliases};
  if(value.project_catalog){projectCatalog=new Map(value.project_catalog.map(project=>[project.id,project]));registry=new Map([...registry].filter(([id])=>projectCatalog.has(id)));for(const project of projectCatalog.values())if(project.manual||registry.has(project.id))registry.set(project.id,{...registry.get(project.id),...project});}
  if(Array.isArray(value.reference_projects))projectReferenceCatalog=value.reference_projects;
  migrationPending=Boolean(value.migration_pending);$('boundary-label').textContent=migrationPending?t('boundaryLegacy'):t('boundary');
  const projects = value.projects || (value.project ? [value.project] : []);
  for (const p of projects) registry.set(p.id, { ...registry.get(p.id), ...p });
  for (const day of value.days || []) for (const p of day.projects || []) if(!registry.has(p.project_id))registry.set(p.project_id,{id:p.project_id,name:p.project_name,kind:'external'});
  colors = extendProjectColors(colors, [...registry.values(), ...(projectCatalog?.values()||[])]);
  for(const project of projectColors.snapshot()?.projects||[])colors.set(project.id,project.color);
  renderProjects();
}
function projectSearchRanks(query) {
  const ranks = new Map();
  if (!query) return ranks;
  for (const {id,name} of registry.values()) {
    const text = (name || '').trim().toLocaleLowerCase();
    ranks.set(id,[text===query?3:text.startsWith(query)?2:text.includes(query)?1:0,0]);
  }
  // Search only current, already loaded notes; typing never starts history reads.
  const notes = new Map();
  const collect = days => {
    for (const day of days || []) for (const project of day.projects || [])
      notes.set(`${day.date}/${project.project_id}`,project);
  };
  for (const {day,revision} of cache.bucket?.days.values() || []) if (revision===expectedRevision) collect([day]);
  for (const {id} of registry.values()) collect(cache.history(id,expectedRevision)?.days);
  for (const project of notes.values()) if (projectMatchesQuery(project,query) && ranks.has(project.project_id)) ranks.get(project.project_id)[1]++;
  return ranks;
}
function renderProjects() {
  const focused = document.activeElement, restoreFocus = $('projects').contains(focused), focusedId = focused?.dataset?.projectId;
  const fragment = document.createDocumentFragment();
  const all = el('button',selectedProject ? '' : 'selected',t('allProjects'));
  all.prepend(projectIcon(document,'layers')); all.addEventListener('click',()=>{sidebarShell.closeOnSelection();return showAll();}); bubbleActions.attach(all,{type:'all'}); fragment.append(all);
  const ranks=projectSearchRanks($('search').value.trim().toLocaleLowerCase());
  const ordered=[...registry.values()].sort((a,b)=>(ranks.get(b.id)?.[0]||0)-(ranks.get(a.id)?.[0]||0)||(ranks.get(b.id)?.[1]||0)-(ranks.get(a.id)?.[1]||0)||Number(b.id===recentBubbleProject)-Number(a.id===recentBubbleProject)||Number(b.kind==='codex_project')-Number(a.kind==='codex_project')||Number(Boolean(b.pinned))-Number(Boolean(a.pinned))||(b.latest_activity||0)-(a.latest_activity||0)||(a.pinned&&b.pinned?(a.pinned_order??Infinity)-(b.pinned_order??Infinity):0)||(a.order??Infinity)-(b.order??Infinity)||a.id.localeCompare(b.id));
  for (const {id,name} of ordered) {
    const button = el('button',selectedProject === id ? 'selected' : '');
    button.style.setProperty('--project-color',colors.get(id));
    button.dataset.projectId = id; button.title = name;
    button.append(projectIcon(document,icons.get(id)),contentEl('span','',name));
    bubbleActions.attach(button,{type:'project',project:{project_id:id,project_name:name}});
    button.addEventListener('click',()=>{sidebarShell.closeOnSelection();return showProject(id);}); fragment.append(button);
  }
  const top = $('projects').scrollTop;
  $('projects').replaceChildren(fragment); $('projects').scrollTop = top;
  if(restoreFocus) [...$('projects').querySelectorAll('button')].find(node=>node.dataset.projectId===focusedId)?.focus({preventScroll:true});
}
function readingAnchor() {
  const extensionAnchor=extensions.readingAnchor(scroll.scrollTop+scroll.clientHeight/2);
  if(extensionAnchor)return extensionAnchor;
  if (selectedProject && snake) {
    const y=scroll.scrollTop+scroll.clientHeight/2;
    const row=snake.rows.find((r,i)=>snake.tops[i]+snake.heights[i]>y)||snake.rows.at(-1);
    const cell=row?.cells.find(c=>c.type==='day')||row?.cells[0];
    if(!cell)return null;
    return {snake:true,cellType:cell.type,date:cell.date,fraction:Math.max(0,Math.min(1,(y-snake.tops[cell.row])/snake.heights[cell.row])),viewportOffset:scroll.clientHeight/2,scrollLeft:scroll.scrollLeft};
  }
  if (!geometry) return null;
  return {...dateAtOffset(geometry,scroll.scrollTop + scroll.clientHeight / 2),viewportOffset:scroll.clientHeight / 2,scrollLeft:scroll.scrollLeft};
}
function restoreAnchor(anchor) {
  if (!anchor) return;
  if(extensions.restoreAnchor(anchor))return;
  if(selectedProject && snake && anchor.snake) {
    const cell=snake.cells.find(c=>c.type===(anchor.cellType||'day')&&c.date===anchor.date);
    if(cell)scroll.scrollTop=Math.max(0,snake.tops[cell.row]+snake.heights[cell.row]*anchor.fraction-anchor.viewportOffset);
    if(Number.isFinite(anchor.scrollLeft))scroll.scrollLeft=anchor.scrollLeft;
    return;
  }
  if (!geometry) return;
  scroll.scrollTop = Math.max(0,offsetForDate(geometry,anchor) - (anchor.viewportOffset ?? scroll.clientHeight / 2));
  if (Number.isFinite(anchor.scrollLeft)) scroll.scrollLeft = anchor.scrollLeft;
}
function beginNavigation() {
  cancelDeferredReading();
  ++requestId;
  if(readRetry){readRetry=null;renderStatus(currentStatus||{state:'idle'});}
  requests.cancelGroup('navigation');requests.cancelGroup('minimap');requests.cancelGroup('detail');
  ++miniRequestId;++detailRequestId;
  return requestId;
}
function refreshExpandedDetail(days) {
  if(!expanded)return;
  const day=days.find(day=>day.date===expanded.date);
  if(day&&(!detail||day.content_revision!==detail.content_revision)){
    detail=day;detailError=false;++detailRequestId;requests.cancelGroup('detail');
  }
}
async function fetchRange(from,to,{force=false,priority=0,group=null}={}) {
  if(from && cache.hasRange(from,to,force?null:expectedRevision) && !force&&!readVersionWaiting)return cache.snapshot(from,to);
  const stamp=++transportSequence, key=`timeline/${expectedEpoch||cache.epoch}/${expectedRevision}/${from||'initial'}/${to||''}`;
  return requests.request(key,async()=>{
    const displayToday=currentDiaryDate();
    const value=localTimelineMetadata(await api(from?`/api/timeline?from=${from}&to=${to}`:`/api/timeline?from=${addDays(displayToday,-30)}&to=${displayToday}`));
    const currentEpoch=!cache.epoch||!expectedEpoch||!value.source_epoch||value.source_epoch===expectedEpoch;
    if(cache.ingest(value,stamp,{activate:currentEpoch})){today=value.today;browserDiaryDay=today;discover(value);}
    if(!currentEpoch){nextPollAt=0;throw Object.assign(new Error('The effective diary version changed while reading.'),{code:'DIARY_VERSION_CHANGED',read_category:'version'});}
    return value;
  },priority,{group});
}
async function ensureSpan(span,intent=requestId) {
  const epoch=expectedEpoch,revision=expectedRevision;
  const ranges=[];
  for(let from=span.from;from<=span.to;from=addDays(from,31)){
    const proposed=addDays(from,30),to=proposed<span.to?proposed:span.to;
    if(!cache.hasRange(from,to,revision))ranges.push({from,to});
  }
  for(let i=0;i<ranges.length;i+=2){
    if(intent!==requestId||epoch!==expectedEpoch||revision!==expectedRevision)return false;
    await Promise.all(ranges.slice(i,i+2).map(range=>fetchRange(range.from,range.to)));
  }
  return intent===requestId&&epoch===expectedEpoch&&revision===expectedRevision&&cache.hasRange(span.from,span.to);
}
function applyMulti(span,anchor=null,epoch=cache.epoch) {
  const value=cache.snapshot(span.from,span.to,epoch);if(!value)return;
  loadedSpan={...span};timeline=value;refreshExpandedDetail(value.days);geometryKey='';renderKey='';$('date-rail').style.display='';
  renderMulti();restoreAnchor(anchor);renderMulti();scheduleMini();updateVisible();saveReading();
  initialReadFailures=0;initialReadRetryAt=0;initialReadWaiting=false;
  setInitialLoading(false);
}
function setInitialLoading(active) {
  $('loading').hidden=!active;
  $('journal').setAttribute('aria-busy',String(active));
  if(active)$('empty').hidden=true;
}
async function loadWindow(anchorDate = today, {initial = false, locate = false, preserve = null, preserveFixed = false} = {}) {
  if(!timeline&&!initialReadRecovering)setInitialLoading(true);
  pendingProject=null;
  const seq=beginNavigation();const branch=++spanId;
  const bounds=localDisplayRange(cache.bucket?.meta?.range||timeline?.range);
  const target=bounds?windowAround(anchorDate,{firstDate:bounds.from,lastDate:bounds.to}):null;
  pendingWindow=target?`${target.start}/${target.end}`:'initial';
  let applied=false;
  const apply=span=>{const anchor=preserveFixed&&!applied?preserve:readingAnchor()||preserve;applyMulti(span,anchor);if(initial&&!applied)scroll.scrollTop=geometry.totalHeight;else if(locate&&!applied)locateDate(anchorDate);applied=true;renderMulti();scheduleMini();saveReading();};
  if(target&&cache.hasRange(target.start,target.end))apply({from:target.start,to:target.end});
  try {
    const value=await fetchRange(target?.start,target?.end,{priority:10,group:'navigation'});
    if(seq!==requestId||branch!==spanId||selectedProject)return;
    apply({from:target?.start||value.from,to:target?.end||value.to});
    if(initial)await restoreInitialReading();
    clearReadFailure();
    $('announcement').textContent=t('shown',{from:loadedSpan.from,to:loadedSpan.to});
  } catch(error){if(seq===requestId)reportReadError(()=>loadWindow(anchorDate,{initial,locate,preserve,preserveFixed}),error);}
  finally{if(seq===requestId)pendingWindow='';}
}
async function extendEdge(direction) {
  if(edgeBusy||pendingProject||selectedProject||!loadedSpan||!timeline)return;
  const extra=edgeRange(loadedSpan,direction,localDisplayRange(timeline.range));if(!extra)return;
  const intent=requestId,branch=spanId;edgeBusy=true;
  try {
    if(!cache.hasRange(extra.from,extra.to,expectedRevision))await fetchRange(extra.from,extra.to);
    if(intent!==requestId||branch!==spanId||selectedProject)return;
    if(timeline.source_epoch!==cache.epoch&&!await ensureSpan(loadedSpan,intent))return;
    const anchor=readingAnchor();applyMulti(extendSpan(loadedSpan,extra),anchor);
    clearReadFailure();
  } catch(error){if(intent===requestId)reportReadError(()=>extendEdge(direction),error);}
  finally{edgeBusy=false;}
}
function reportReadError(retry=()=>refreshCurrent(),error=null) {
  if(error?.code==='DIARY_VERSION_CHANGED'){
    const intent=requestId;versionReadRetry=()=>intent===requestId?retry():refreshCurrent();
    readVersionWaiting=true;readRetry=null;readFailure=null;publicationRefreshPending=true;nextPollAt=0;
    renderStatus(currentStatus||{state:'idle'});return;
  }
  recordClientDiagnostic('view-read-failed',{operation:selectedProject?'project_history':'timeline',...readFailureDetails(error)});
  readVersionWaiting=false;versionReadRetry=null;readFailure=readFailureDetails(error);
  initialReadWaiting=!timeline&&!history&&error?.code==='DIARY_READ_TIMEOUT';
  readRetry=retry;renderStatus(currentStatus||{state:'idle'});
  if (!timeline && !history) {
    initialReadRetryAt=error?.code==='DEMO_SESSION_EXPIRED'?Infinity:Date.now()+Math.min(30000,2500*2**Math.min(initialReadFailures++,4));
    setInitialLoading(initialReadWaiting);
    if(!initialReadWaiting){$('empty').hidden = false; $('empty').textContent = error?.code==='DEMO_SESSION_EXPIRED'?error.message:t('readUnavailable');}
  }
}
function clearReadFailure() {
  readRetry=null;readVersionWaiting=false;versionReadRetry=null;readFailure=null;
  if(currentStatus)renderStatus(currentStatus);
}
function diaryReadFailureReason() {
  if(readFailure?.category==='http'||readFailure?.http_status>=400)return t('diaryReadHttp',{status:readFailure.http_status});
  const key={DIARY_READ_TIMEOUT:'diaryReadTimeout',DIARY_CONNECTION_FAILED:'diaryReadConnection',DIARY_RESPONSE_INVALID:'diaryReadInvalid'}[readFailure?.code];
  return key?t(key):readFailure?t('failureCode',{code:readFailure.code}):'';
}
async function recoverInitialRead() {
  // Content recovery has its own lane: slow reads never hold status polling,
  // and an in-flight navigation or another retry must not be duplicated.
  if(timeline||history||pendingWindow||initialReadRecovering||!readRetry||Date.now()<initialReadRetryAt)return;
  const retry=readRetry;initialReadRecovering=true;
  try{await retry();}
  catch(error){reportReadError(retry,error);}
  finally{initialReadRecovering=false;}
}
function setStage(width,height) {
  $('stage').style.width = `${width}px`; $('stage').style.height = `${height}px`;
  $('lines').setAttribute('width',width); $('lines').setAttribute('height',height);
  extensions.clearDecorations();
  $('lines').replaceChildren(); $('bubbles').replaceChildren(); $('date-rail').replaceChildren();
  const defs=shape('defs',{}),marker=shape('marker',{id:'pause-arrow',viewBox:'0 0 8 8',refX:7,refY:4,markerWidth:5,markerHeight:5,orient:'auto-start-reverse'});
  marker.append(shape('path',{d:'M 1 1 L 7 4 L 1 7',fill:'none',stroke:TIMELINE_GEOMETRY.pauseColor,'stroke-width':1.3}));defs.append(marker);$('lines').append(defs);
}
function timelineViewportInsets() {
  const narrow=window.innerWidth<=700;
  const {gutter,trailingGap}=mainTimelineMetrics(scroll.clientWidth,{narrow});
  const left=selectedProject?0:($('date-rail').clientWidth||gutter);
  let right=trailingGap;
  const viewport=scroll.getBoundingClientRect();
  for(const id of ['view-title','latest','minimap']) {
    const control=$(id).getBoundingClientRect();
    if(control.width>0&&control.left>=viewport.left&&control.left<viewport.right)right=Math.max(right,viewport.right-control.left);
  }
  return {left,right};
}
function expandedBubbleWidth() {
  const narrow=window.innerWidth<=700;
  const {left,right}=timelineViewportInsets();
  const available=scroll.clientWidth-left-right-12;
  return Math.max(1,Math.min(narrow?280:340,available));
}
function captureDetailScroll() {
  const card=$('bubbles').querySelector('.bubble.expanded');
  if(!card || expanded?.key!==`${card.dataset.date}/${card.dataset.projectId}`)return null;
  const body=card.querySelector('.bubble-detail');
  const saved={top:body?.scrollTop||0,focused:document.activeElement===body};detailPositions.set(expanded.key,saved);return saved;
}
function restoreDetailScroll(saved) {
  saved=saved||detailPositions.get(expanded?.key);
  if(!saved)return;
  const body=$('bubbles').querySelector('.bubble.expanded .bubble-detail');
  if(body){body.scrollTop=saved.top;if(saved.focused)body.focus({preventScroll:true});}
}
function captureBubbleFocus() {
  const card=[...$('bubbles').querySelectorAll('.bubble')].find(card=>card.querySelector('.bubble-toggle')===document.activeElement);
  return card?{date:card.dataset.date,id:card.dataset.projectId}:null;
}
function projectMatchesQuery(project,q) {
  return !q || [project.project_name,project.brief,...diaryItems(project).map(item=>item.text),...(project.sourceEntries||[]).flatMap(entry=>[entry.source_name,entry.project_name,entry.brief])].join(' ').toLocaleLowerCase().includes(q);
}
function queryMatches(project) { return projectMatchesQuery(project,$('search').value.trim().toLocaleLowerCase()); }
function endpoint(kind,x,y,color,target,label,direction='down',projectId=null) {
  const button = el('button','endpoint');
  button.style.left = `${x-15}px`; button.style.top = `${y-15}px`;
  button.style.setProperty('--project-color',color); button.title = label;
  button.setAttribute('aria-label',label); button.dataset.kind = kind;
  if (target) { button.dataset.targetDate = target.date; button.addEventListener('click',()=>jumpTo(target)); }
  else { button.disabled = false; }
  if(projectId)projectContext(button,projectId,undefined,'marker');
  const icon = shape('svg',{viewBox:'0 0 24 24','aria-hidden':'true'});
  const geometry=endpointGeometry(kind,12,12,direction);
  icon.append(shape(geometry.tag,geometry.attributes));
  button.append(icon); $('bubbles').append(button);
}
function bubble(date,project,x,y,{width,expandedWidth}={}) {
  const key = `${date}/${project.project_id}`, isExpanded = expanded?.key === key;
  const card = el('article',`bubble${isExpanded?' expanded':''}${queryMatches(project)?'':' dimmed'}`);
  card.dataset.date = date; card.dataset.projectId = project.project_id;
  card.style.left = `${x}px`; card.style.top = `${y}px`;
  card.style.setProperty('--project-color',colors.get(project.project_id));
  bubbleActions.attach(card,{date,project,card});
  if (width) card.style.width = `${isExpanded?expandedWidth:width}px`;
  const button = el('button','bubble-toggle');
  const metric = project.message_count;
  const supplied = Number.isSafeInteger(metric?.value) && metric.value >= 0 && typeof metric.incomplete === 'boolean';
  const count = supplied ? metric.value : new Set((project.source_refs || []).filter(ref=>typeof ref==='string'&&ref.trim())).size;
  const incomplete = supplied ? metric.incomplete : true;
  const countText = supplied || count ? t(count===1?'bubbleCountOne':'bubbleCount',{count}) : '';
  const countLabel = countText ? ` · ${countText}` : '';
  button.setAttribute('aria-expanded',String(isExpanded));
  button.setAttribute('aria-label',t('bubbleLabel',{name:project.project_name+countLabel+(countLabel&&incomplete?t('bubbleCountEstimatedLabel'):''),date,brief:project.brief || t('viewDiary')}));
  const name = el('span','bubble-name');
  name.append(contentEl('span','bubble-project-name',project.project_name));
  if (countLabel) {
    const countNode = el('span','bubble-count');
    const separator = el('span','bubble-count-separator','·'); separator.setAttribute('aria-hidden','true');
    const value = el('span','bubble-count-value',countText);
    if (incomplete) {
      const sources = [...new Set((metric?.fallback_sources || []).map(source=>source.source_name||source.source_id).filter(Boolean))].join(locale==='zh'?'、':', ') || t('bubbleCountLegacySources');
      const explanation = t('bubbleCountIncomplete',{sources});
      const star = el('sup','bubble-count-status','*');
      star.title = explanation; star.setAttribute('aria-label',explanation);
      value.append(star);
    }
    countNode.append(separator,value); name.append(countNode);
  }
  const briefNode=contentEl('span','bubble-brief',project.brief || project.work?.[0] || t('hasRecord'));
  button.append(name,briefNode);
  button.addEventListener('click',()=>toggleBubble(date,project));
  if (selectedProject) {
    card.addEventListener('pointerenter',()=>focusDate(date));
    card.addEventListener('focusin',()=>focusDate(date));
  }
  card.append(button);
  if (isExpanded) {
    const body = el('div','bubble-detail'); body.tabIndex = 0; body.setAttribute('aria-label',t('detailLabel'));
    if (detailError) body.append(el('p','',t('detailUnavailable')));
    else if (!detail) body.append(el('p','',t('loading')));
    else {
      const p = detail.projects.find(p=>p.project_id === project.project_id);
      if (p) {
        if(p.manual&&p.brief)body.append(contentEl('p','manual-diary-text',p.brief));
        const items=diaryItems(p);
        if(items.length) {
          const list=el('ol','diary-items');
          for(const item of items)list.append(contentEl('li','diary-item',diaryItemText(p,item,{user:t('detailSourceUser'),unconfirmed:t('detailSourceUnconfirmed')})));
          body.append(list);
        }
        const meta=[];
        if(p.edited)meta.push(t('bubbleEdited'));
        if(detail.provisional)meta.push(t('provisional'));
        if(detail.coverage?.status==='partial')meta.push(t('partial'));
        if(detail.coverage?.status==='unknown')meta.push(t('coverageUnknown'));
        if(p.source_refs?.length)meta.push(t('conversations',{count:new Set(p.source_refs).size}));
        if(meta.length)body.append(el('p','bubble-meta',meta.join(' · ')));
      }
    }
    card.append(body);
  }
  $('bubbles').append(card);
  // The opened heading keeps its two-line clamp for the timeline geometry. A
  // summary cut short there is shown whole above the details, as manual notes are.
  const detailBody=card.querySelector('.bubble-detail');
  if(isExpanded&&project.brief&&detailBody&&detail&&!detailError&&!detailBody.querySelector('.manual-diary-text')&&briefNode.scrollHeight>briefNode.clientHeight+1)detailBody.prepend(contentEl('p','manual-diary-text bubble-full-brief',project.brief));
  extensions.decorateBubble({ date, project, card, title: name, button, body: detailBody, expanded: isExpanded, color: colors.get(project.project_id) });
}
function renderMulti() {
  if (!timeline) return;
  const narrow = window.innerWidth <= 700, expandedWidth = expandedBubbleWidth();
  const {bubbleWidth:baseWidth,laneWidth,gutter,trailingGap}=mainTimelineMetrics(scroll.clientWidth,{narrow});
  const topPadding=timeline.segments.some(segment=>segment.start===timeline.from)?16:0;
  const bottomPadding=timeline.segments.some(segment=>segment.end===timeline.to&&segment.end_kind!=='open')?16:0;
  const featureContext=extensionContext(),extensionHeight=extensions.height(featureContext);
  const geometryTo=extensionHeight>0&&today>timeline.to?today:timeline.to;
  const emptyDates=timeline.days.filter(day=>Array.isArray(day.projects)&&!day.projects.length).map(day=>day.date).join(',');
  const nextGeometryKey=`${timeline.from}/${geometryTo}/${emptyDates}/${expanded?.date||''}/${topPadding}/${bottomPadding}/${extensions.layoutKey(featureContext)}`;
  if(geometryKey!==nextGeometryKey){geometry=buildDateRows({start:timeline.from,end:geometryTo,days:timeline.days,expandedDate:expanded?.date,expandedHeight:360,topPadding,bottomPadding});geometry.extensionTop=geometry.totalHeight;geometry.totalHeight+=extensionHeight;geometryKey=nextGeometryKey;}
  const overscan=Math.max(scroll.clientHeight,480);
  const firstVisible=dateAtOffset(geometry,Math.max(0,scroll.scrollTop-overscan));
  const lastVisible=dateAtOffset(geometry,scroll.scrollTop+scroll.clientHeight+overscan);
  virtualFrom=firstVisible.date;virtualTo=lastVisible.date;
  Object.assign($('stage').dataset,{view:'all',loadedFrom:loadedSpan.from,loadedTo:loadedSpan.to,renderFrom:virtualFrom,renderTo:virtualTo,sourceEpoch:timeline.source_epoch||'',dataRevision:timeline.data_revision||''});
  const key=`multi/${virtualFrom}/${virtualTo}/${nextGeometryKey}/${timeline.data_revision}/${detail?.content_revision||!!detail}/${detailError}/${scroll.clientWidth}/${$('search').value}`;
  if(renderKey===key)return;
  renderKey=key;const detailScroll=captureDetailScroll(),focusedBubble=captureBubbleFocus();rendering=true;
  const assigned = assignSegmentLanes(timeline.segments,{today:timeline.today,projects:[...(projectCatalog?.values()||timeline.projects||[])],days:timeline.days});
  const segmentMap = new Map(assigned.segments.map(s=>[s.id,s]));
  const selectedLane = expanded ? segmentMap.get(timeline.days.find(d=>d.date===expanded.date)?.projects.find(p=>p.project_id===expanded.project_id)?.segment_id)?.lane ?? null : null;
  const expandedDelta=selectedLane!==null?Math.max(0,expandedWidth-baseWidth):0;
  const laneX = lane => gutter + lane*laneWidth + (selectedLane !== null && lane > selectedLane ? expandedDelta : 0) + (lane===selectedLane?expandedWidth:baseWidth)/3;
  const width = Math.max(scroll.clientWidth,gutter+(Math.max(1,assigned.laneCount)-1)*laneWidth+baseWidth+trailingGap+expandedDelta);
  setStage(width,geometry.totalHeight);
  extensions.position({top:geometry.extensionTop,width,context:featureContext});
  for (const row of geometry.rows) {
    if ((row.endDate||row.date) < virtualFrom || row.date > virtualTo) continue;
    if (row.type === 'year') { const year = el('div','year-row',String(row.year)); year.style.top=`${row.y}px`; year.style.height=`${row.height}px`; year.style.paddingLeft=`${laneX(0)+18}px`; $('bubbles').append(year); }
    else {
      const divider=el('div','date-divider');divider.setAttribute('aria-hidden','true');divider.style.top=`${row.y}px`;$('bubbles').append(divider);
      const label=el('div',`date-label${row.type==='gap'?' date-range':''}${row.date===today||row.endDate===today?' today':''}`);
      const dateText=date=>date.slice(5).replace('-','.');
      if(row.type==='gap') {
        label.dataset.from=row.date;label.dataset.to=row.endDate;
        label.setAttribute('aria-label',`${row.date} ~ ${row.endDate}`);label.title=`${row.date} ~ ${row.endDate}`;
        const wave=el('span','date-range-wave','~');wave.setAttribute('aria-hidden','true');
        label.append(el('span','',dateText(row.date)),wave,el('span','',dateText(row.endDate)));
      } else label.textContent=dateText(row.date);
      label.style.top=`${row.y+row.height/2}px`; $('date-rail').append(label);
    }
  }
  for (const segment of assigned.segments) {
    if(segment.start>virtualTo||segment.end<virtualFrom)continue;
    const first=geometry.byDate.get(segment.start<virtualFrom?virtualFrom:segment.start);
    const last=geometry.byDate.get(segment.end>virtualTo?virtualTo:segment.end);
    if (!first || !last) continue;
    const x=laneX(segment.lane), color=colors.get(segment.project_id);
    const startsWithMarker=segment.start>=virtualFrom;
    const endsWithMarker=segment.end<=virtualTo&&segment.end_kind!=='open';
    const y1=first.y-(startsWithMarker?TIMELINE_GEOMETRY.endpointBoundaryOffset:0);
    const y2=last.bottom+(endsWithMarker?TIMELINE_GEOMETRY.endpointBoundaryOffset:0);
    const startMark=startsWithMarker?endpointGeometry(segment.start_kind,x,y1):null;
    const endMark=segment.end<=virtualTo&&segment.end_kind!=='open'?endpointGeometry(segment.end_kind,x,y2):null;
    line(x,startMark?.trackExit.y??y1,x,endMark?.trackEntry.y??y2,color,TIMELINE_GEOMETRY.trackWidth,segment.project_id);
    for (const row of geometry.rows) if (row.type==='day' && row.date>=first.date && row.date<=last.date && row.date<segment.end){const next=geometry.byDate.get(addDays(row.date,1));const chevron=boundaryChevronGeometry(x,next?.y??row.bottom);directionMark(chevron,color,{'data-from-date':row.date,'data-to-date':addDays(row.date,1),'data-project-id':segment.project_id});}
    if (startsWithMarker) endpoint(segment.start_kind,x,y1,color,segment.previous,segment.start_kind==='resume'?t('resume',{date:segment.previous?.date||t('previousSegment')}):t('projectStart'),'down',segment.project_id);
    if (segment.end<=virtualTo && segment.end_kind!=='open') endpoint(segment.end_kind,x,y2,color,segment.next,segment.next?t('pause',{date:segment.next.date}):t('noLater'),'down',segment.project_id);
  }
  const matches=timeline.days.reduce((sum,day)=>sum+(day.projects||[]).filter(queryMatches).length,0);
  for (const day of timeline.days) for (const project of day.projects || []) {
    if(day.date<virtualFrom||day.date>virtualTo)continue;
    const row=geometry.byDate.get(day.date), segment=segmentMap.get(project.segment_id);
    if (!row || !segment) continue;
    const isExpanded=expanded?.key===`${day.date}/${project.project_id}`;
    const x=laneX(segment.lane), {y}=bubbleRowGeometry(row,project.anchor?.fraction,{expanded:isExpanded});
    bubble(day.date,project,x-(isExpanded?expandedWidth:baseWidth)/3,y,{width:baseWidth,expandedWidth});
  }
  $('view-title').textContent = (readingAnchor()?.date || timeline.to).slice(0,4);
  $('view-title').setAttribute('dir','ltr');
  renderLatestAction();
  $('empty').hidden=matches>0; $('empty').textContent=$('search').value.trim()?t('noMatches'):t('noDiary');
  $('range-label').textContent=t('range',{from:timeline.from.replaceAll('-','.'),to:timeline.to.replaceAll('-','.'),count:timeline.projects.length});
  restoreDetailScroll(detailScroll);
  if(focusedBubble)focusBubble(focusedBubble.date,focusedBubble.id);
  rendering=false;
}
function snakeMetrics() {
  const narrow=window.innerWidth<=700, baseCellWidth=narrow?224:268;
  const {trailingGap}=mainTimelineMetrics(scroll.clientWidth,{narrow});
  const columns=Math.max(2,Math.floor((scroll.clientWidth-36-trailingGap)/baseCellWidth));
  const cellWidth=expanded?Math.max(baseCellWidth,expandedBubbleWidth()+44):baseCellWidth;
  const cells=buildSnakeCells(history.days,history.segments,{columns,projectId:selectedProject});
  const heights=cells.rows.map(r=>r.cells.some(c=>c.date===expanded?.date && c.project)?410:200);
  const tops=[]; let height=0; for(const h of heights){tops.push(height);height+=h;}
  const rowGeometry=cells.rows.map((row,index)=>snakeRowGeometry({y:tops[index],height:heights[index]},{expanded:row.cells.some(cell=>cell.date===expanded?.date&&cell.project)}));
  const contentWidth=columns*cellWidth+36;
  return {...cells,cellWidth,columns,tops,heights,rowGeometry,totalHeight:height+30+extensions.height(extensionContext()),contentWidth,width:contentWidth+trailingGap};
}
function renderSnake() {
  if (!history) return;
  const detailScroll=captureDetailScroll();
  rendering=true; snake=snakeMetrics();
  Object.assign($('stage').dataset,{view:'project',projectId:selectedProject,loadedFrom:history.days[0]?.date||'',loadedTo:history.days.at(-1)?.date||'',sourceEpoch:history.source_epoch||'',dataRevision:history.data_revision||''});
  const overscan=Math.max(scroll.clientHeight,600);
  const key=`snake/${selectedProject}/${Math.floor(scroll.scrollTop/100)}/${history.data_revision}/${expanded?.key||''}/${detail?.content_revision||!!detail}/${detailError}/${scroll.clientWidth}/${$('search').value}/${extensions.layoutKey(extensionContext())}`;
  if(renderKey===key){rendering=false;return;}renderKey=key;
  const focusedBubble=captureBubbleFocus();
  setStage(snake.width,snake.totalHeight); $('date-rail').style.display='none';
  extensions.position({top:snake.totalHeight-extensions.height(extensionContext()),width:snake.width,context:extensionContext()});
  const color=colors.get(selectedProject), bw=window.innerWidth<=700?180:224;
  const ew=expandedBubbleWidth();
  const xCell=c=>18+c.column*snake.cellWidth;
  const lineY=c=>snake.rowGeometry[c.row].trackY;
  const rowTracks=snake.rowGeometry.map(row=>row.trackY);
  const renderTop=scroll.scrollTop-overscan,renderBottom=scroll.scrollTop+scroll.clientHeight+overscan;
  const segMap=new Map(history.segments.map(s=>[s.id,s]));
  const directionMarks=[];
  for(let i=0;i<snake.cells.length;i++) {
    const cell=snake.cells[i], x=xCell(cell), y=lineY(cell), cy=snake.tops[cell.row];
    const rowVisible=cy+snake.heights[cell.row]>=renderTop&&cy<=renderBottom;
    if(cell.type==='year') { if(rowVisible){const label=el('div','snake-year',String(cell.year));label.style.cssText=`left:${x}px;top:${cy+60}px;width:${snake.cellWidth}px`; $('bubbles').append(label);} continue; }
    if(cell.type==='pause') continue;
    const segment=cell.segment || segMap.get(cell.segment_id);
    if(!segment) continue;
    const start=cell.direction==='right'?x+10:x+snake.cellWidth-10;
    const end=cell.direction==='right'?x+snake.cellWidth-10:x+10;
    const startMark=cell.date===segment.start?endpointGeometry(segment.start_kind,start,y,cell.direction):null;
    const endMark=cell.date===segment.end&&segment.end_kind!=='open'?endpointGeometry(segment.end_kind,end,y,cell.direction):null;
    if(rowVisible) {
      const date=el('div','snake-date',cell.date.slice(5).replace('-','.')); date.style.cssText=`left:${x}px;top:${snake.rowGeometry[cell.row].dateY}px;width:${snake.cellWidth}px`; $('bubbles').append(date);
      line(startMark?.trackExit.x??start,y,endMark?.trackEntry.x??end,y,color,TIMELINE_GEOMETRY.trackWidth,selectedProject);
    }
    let nextIndex=i+1;while(nextIndex<snake.cells.length&&snake.cells[nextIndex].type!=='day')nextIndex++;
    const next=snake.cells[nextIndex];
    const pause=cell.date===segment.end&&segment.end_kind==='pause';
    if(next?.type==='day' && (next.segment_id===cell.segment_id||pause&&next.start_kind==='resume')) {
      const nx=xCell(next), ny=lineY(next), nstart=next.direction==='right'?nx+10:nx+snake.cellWidth-10;
      const padding=(pause?TIMELINE_GEOMETRY.pauseStroke:TIMELINE_GEOMETRY.trackWidth)/2;
      if(Math.max(y,ny)+padding>=renderTop&&Math.min(y,ny)-padding<=renderBottom) {
        const nextMark=pause?endpointGeometry('resume',nstart,ny,next.direction):null;
        const route=snakeConnectorGeometry({x:endMark?.exit.x??end,y,row:cell.row,direction:cell.direction},{x:nextMark?.entry.x??nstart,y:ny,row:next.row,direction:next.direction},{stageWidth:snake.contentWidth,pause,rowTracks});
        if(route.bounds.bottom>=renderTop&&route.bounds.top<=renderBottom) {
          path(route.d,route.color||color,route.strokeWidth,{'data-project-id':selectedProject,...(route.arrowEnd?{'stroke-dasharray':route.dasharray,'marker-end':'url(#pause-arrow)'}:{})});
          if(!pause && dayDistance(cell.date,next.date)===1) {
            const chevron=cell.row===next.row?boundaryChevronGeometry((end+nstart)/2,y,cell.direction):snakeBoundaryChevronGeometry(route,snake.tops[next.row]);
            directionMarks.push({chevron,attributes:{'data-from-date':cell.date,'data-to-date':next.date,'data-project-id':selectedProject}});
          }
        }
      }
    }
    if(!rowVisible)continue;
    if(cell.date===segment.start) endpoint(segment.start_kind,start,y,color,segment.previous,segment.start_kind==='resume'?t('resume',{date:segment.previous?.date||t('previousSegment')}):t('projectStart'),cell.direction,selectedProject);
    if(cell.date===segment.end && segment.end_kind!=='open') endpoint(segment.end_kind,end,y,color,segment.next,segment.next?t('pause',{date:segment.next.date}):t('noLater'),cell.direction,selectedProject);
    if(cell.project) {
      const isExpanded=expanded?.key===`${cell.date}/${selectedProject}`;
      const h=isExpanded?TIMELINE_GEOMETRY.expandedCardHeight:TIMELINE_GEOMETRY.normalCardHeight, bx=x+(snake.cellWidth-(isExpanded?ew:bw))/2;
      const by=y-h*2/3;
      bubble(cell.date,cell.project,bx,by,{width:bw,expandedWidth:ew});
    }
  }
  for(const {chevron,attributes} of directionMarks)directionMark(chevron,color,attributes);
  $('view-title').textContent=history.project?.name || registry.get(selectedProject)?.name;
  $('view-title').setAttribute('dir','auto');
  renderLatestAction(); $('empty').hidden=history.days.length>0;
  $('range-label').textContent=`${history.days[0]?.date||''} — ${history.days.at(-1)?.date||''}`;
  restoreDetailScroll(detailScroll);
  if(focusedBubble)focusBubble(focusedBubble.date,focusedBubble.id);
  rendering=false;
}
function renderCurrent(anchor=null) {
  if(selectedProject) {renderSnake();restoreAnchor(anchor);} else { $('date-rail').style.display='';renderMulti();restoreAnchor(anchor); }
  scheduleMini();updateVisible();
}
async function toggleBubble(date,project) {
  recentBubbleProject=project.project_id;
  renderProjects();$('projects').scrollTop=0;
  const key=`${date}/${project.project_id}`;
  if(expanded?.key===key) {closeBubble();return;}
  const anchor=readingAnchor(), oldY=scroll.scrollTop;
  const cachedDay=selectedProject?history.days.find(day=>day.date===date):cache.bucket?.days.get(date)?.day;
  expanded={key,date,project_id:project.project_id,previousAnchor:anchor,previousScrollLeft:scroll.scrollLeft}; detail=cachedDay||null;detailError=false;
  renderCurrent(anchor);
  if(selectedProject) { locateDate(date);focusDate(date); }
  else if(oldY!==scroll.scrollTop) updateVisible();
  revealExpandedBubble();
  expanded.revealedScrollLeft=scroll.scrollLeft;
  expanded.revealedScrollTop=scroll.scrollTop;
  const seq=++detailRequestId;
  const currentRevision=selectedProject?history.data_revision:cache.bucket?.days.get(date)?.revision;
  if(cachedDay&&(!expectedRevision||currentRevision===expectedRevision)){focusBubble(date,project.project_id);return;}
  try {const value=await requests.request(`detail/${expectedEpoch}/${expectedRevision}/${date}`,()=>api(`/api/days/${date}`),10,{group:'detail'});if(seq!==detailRequestId||expanded?.key!==key||value.source_epoch&&expectedEpoch&&value.source_epoch!==expectedEpoch||value.data_revision&&expectedRevision&&value.data_revision!==expectedRevision)return;detail=value;}
  catch {if(seq!==detailRequestId||expanded?.key!==key)return;detailError=true;}
  const current=readingAnchor(), top=scroll.scrollTop,left=scroll.scrollLeft;
  renderCurrent(current); if(selectedProject)scroll.scrollTop=top;scroll.scrollLeft=left;
  focusBubble(date,project.project_id);
}
function captureSidebarLayout() {
  const state={anchor:readingAnchor(),reveal:expandedBubbleInView()};
  if(state.reveal&&selectedProject&&snake){
    const cell=snake.cells.find(cell=>cell.type==='day'&&cell.date===expanded.date);
    if(cell)state.anchor={snake:true,cellType:'day',date:expanded.date,fraction:0,viewportOffset:snake.tops[cell.row]-scroll.scrollTop,scrollLeft:scroll.scrollLeft};
  }
  return state;
}
function expandedBubbleInView() {
  if(!expanded)return false;
  const card=[...$('bubbles').querySelectorAll('.bubble')].find(node=>node.dataset.date===expanded.date&&node.dataset.projectId===expanded.project_id);
  if(!card)return false;
  const top=parseFloat(card.style.top),left=parseFloat(card.style.left);
  return top+card.offsetHeight>scroll.scrollTop&&top<scroll.scrollTop+scroll.clientHeight&&left+card.offsetWidth>scroll.scrollLeft&&left<scroll.scrollLeft+scroll.clientWidth;
}
function revealExpandedBubble() {
  if(!expanded)return;
  // Bring the expanded bubble's own lane into view without changing its day.
  const card=[...$('bubbles').querySelectorAll('.bubble')].find(n=>n.dataset.date===expanded.date && n.dataset.projectId===expanded.project_id);
  if(card) {
    const left=Number.parseFloat(card.style.left),insets=timelineViewportInsets();
    const leading=insets.left+6,usableWidth=scroll.clientWidth-insets.right-6;
    if(left<scroll.scrollLeft+leading||left+card.offsetWidth>scroll.scrollLeft+usableWidth)scroll.scrollLeft=Math.max(0,left-leading);
    const top=Number.parseFloat(card.style.top),bottom=top+card.offsetHeight;
    const verticalMargin=Math.min(12,Math.max(0,(scroll.clientHeight-card.offsetHeight)/2));
    if(card.offsetHeight>scroll.clientHeight)scroll.scrollTop=Math.max(0,top);
    else if(top<scroll.scrollTop+verticalMargin)scroll.scrollTop=Math.max(0,top-verticalMargin);
    else if(bottom>scroll.scrollTop+scroll.clientHeight-verticalMargin)scroll.scrollTop=Math.max(0,bottom-scroll.clientHeight+verticalMargin);
  }
}
function closeBubble() {
  if(!expanded)return;
  const previous=expanded,top=scroll.scrollTop;
  let anchor=top===previous.revealedScrollTop&&previous.previousAnchor?{...previous.previousAnchor,scrollLeft:scroll.scrollLeft}:readingAnchor();
  if(anchor&&Number.isFinite(previous.previousScrollLeft)&&scroll.scrollLeft===previous.revealedScrollLeft)anchor.scrollLeft=previous.previousScrollLeft;
  expanded=null;detail=null;detailError=false;++detailRequestId;
  renderCurrent(anchor); if(selectedProject&&!anchor)scroll.scrollTop=top;
  focusBubble(previous.date,previous.project_id);
}
function focusBubble(date,id) {
  [...$('bubbles').querySelectorAll('.bubble')].find(n=>n.dataset.date===date&&n.dataset.projectId===id)?.querySelector('button')?.focus({preventScroll:true});
}
function locateDate(date) {
  if(selectedProject && snake) {
    const cell=snake.cells.find(c=>c.type==='day'&&c.date===date) || snake.cells.filter(c=>c.project).reduce((best,c)=>!best||Math.abs(dayDistance(c.date,date))<Math.abs(dayDistance(best.date,date))?c:best,null);
    if(cell){scroll.scrollTop=snake.tops[cell.row];scroll.scrollLeft=Math.max(0,18+cell.column*snake.cellWidth-30);selectedDate=cell.date;}
  } else if(geometry) {
    const row=geometry.byDate.get(date);if(row)scroll.scrollTop=row.y+row.height/2-scroll.clientHeight/2;
  }
  updateVisible();
}
async function jumpTo(target) {
  expanded=null;detail=null;++detailRequestId;
  if(selectedProject){renderSnake();locateDate(target.date);focusDate(target.date);}
  else {const intent=requestId+1;await loadWindow(target.date,{locate:true});if(requestId!==intent||selectedProject)return;const p=timeline?.days.find(d=>d.date===target.date)?.projects.find(p=>p.project_id===target.project_id);if(p){const assigned=assignSegmentLanes(timeline.segments,{today:timeline.today,projects:[...(projectCatalog?.values()||timeline.projects||[])],days:timeline.days});const lane=assigned.segments.find(n=>n.id===p.segment_id)?.lane||0;scroll.scrollLeft=Math.max(0,lane*mainTimelineMetrics(scroll.clientWidth,{narrow:window.innerWidth<=700}).laneWidth);}focusBubble(target.date,target.project_id);}
}
async function fetchHistory(id,{force=false,group='navigation'}={}) {
  const existing=cache.history(id,force?null:expectedRevision);if(existing&&!force)return existing;
  const stamp=++transportSequence;
  return requests.request(`history/${expectedEpoch||cache.epoch}/${expectedRevision}/${id}`,async()=>{
    const value=await api(`/api/projects/${encodeURIComponent(id)}/history`);cache.saveHistory(id,value,stamp);return value;
  },10,{group});
}
function replaceProjectHistory(value,requestedId) {
  const resolvedId=value.project?.id||requestedId,previousId=selectedProject,saved=captureDetailScroll();
  if(resolvedId!==selectedProject) {
    selectedProject=resolvedId;
    if(expanded&&(expanded.project_id===requestedId||expanded.project_id===previousId)) {
      expanded={...expanded,project_id:resolvedId,key:`${expanded.date}/${resolvedId}`};
      if(saved)detailPositions.set(expanded.key,saved);
    }
  }
  history=value;refreshExpandedDetail(value.days);discover(value);
}
async function showProject(id) {
  if(selectedProject===id&&!pendingProject)return;
  pendingProject=id;
  if(!selectedProject){returnAnchor=readingAnchor();mainReturnContext={span:loadedSpan?{...loadedSpan}:null,anchor:returnAnchor,epoch:cache.epoch};}
  const seq=beginNavigation();pendingWindow='';
  const activate=value=>{
    selectedProject=value.project?.id||id;history=value;expanded=null;detail=null;++detailRequestId;renderKey='';
    discover(value);renderSnake();const latest=value.days.at(-1)?.date||today;selectedDate=latest;locateDate(latest);scroll.scrollTop=snake.totalHeight;renderSnake();scheduleMini(latest);
  };
  const existing=cache.history(id);if(existing)activate(existing);
  try {
    const value=await fetchHistory(id);
    if(seq!==requestId)return;
    if(!existing)activate(value);
    else{const anchor=readingAnchor();replaceProjectHistory(value,id);renderKey='';renderSnake();restoreAnchor(anchor);renderSnake();scheduleMini();}
    clearReadFailure();
  } catch(error){if(seq===requestId)reportReadError(()=>selectedProject===id?refreshCurrent():showProject(id),error);}
  finally {if(seq===requestId){pendingProject=null;saveReading();}}
}
async function showAll() {
  if(pendingProject){pendingProject=null;beginNavigation();}
  if(!selectedProject)return;
  selectedProject=null;history=null;snake=null;expanded=null;detail=null;++detailRequestId;++miniRequestId;
  const anchor=returnAnchor;returnAnchor=null;
  const context=mainReturnContext;mainReturnContext=null;renderProjects();
  if(context?.span&&cache.hasRange(context.span.from,context.span.to,null,context.epoch)){
    beginNavigation();++spanId;applyMulti(context.span,context.anchor,context.epoch);await refreshCurrent();
  }else await loadWindow(anchor?.date || today,{preserve:anchor,preserveFixed:true});
  saveReading();
}
async function loadMini(date) {
  const seq=++miniRequestId,intent=requestId;
  const bounds=localDisplayRange(cache.bucket?.meta?.range||timeline?.range || history?.range);
  const w=bounds?windowAround(date,{firstDate:bounds.from,lastDate:bounds.to}):null;
  if(w&&cache.hasRange(w.start,w.end,expectedRevision)){overview=cache.snapshot(w.start,w.end);renderMini();return;}
  try {
    const value=await fetchRange(w?.start,w?.end,{group:'minimap'});if(seq!==miniRequestId||intent!==requestId)return;
    overview=cache.snapshot(w?.start||value.from,w?.end||value.to);
    if(!selectedProject&&loadedSpan){
      const anchor=readingAnchor();
      if(timeline.source_epoch!==cache.epoch){
        if(cache.hasRange(loadedSpan.from,loadedSpan.to))applyMulti(loadedSpan,anchor);
        else await refreshCurrent();
      }
      else {
        const current=new Map(timeline.days.map(day=>[day.date,day.content_revision]));
        const next=cache.snapshot(loadedSpan.from,loadedSpan.to);
        if(next.data_revision!==timeline.data_revision||next.days.some(day=>day.content_revision!==current.get(day.date)))applyMulti(loadedSpan,anchor);
      }
    }
    renderMini();
  }
  catch(error){if(seq===miniRequestId)reportReadError(undefined,error);}
}
function focusDate(date) {
  if(!selectedProject)return;
  selectedDate=date;scheduleMini(date);
}
function scheduleMini(date=selectedProject?selectedDate:readingAnchor()?.date) {
  if(!date)return;
  const bounds=localDisplayRange(cache.bucket?.meta?.range||timeline?.range);
  if(bounds){const w=windowAround(date,{firstDate:bounds.from,lastDate:bounds.to});if(cache.hasRange(w.start,w.end)){overview=cache.snapshot(w.start,w.end);renderMini();}}
  clearTimeout(miniTimer);miniTimer=setTimeout(()=>loadMini(date),100);
}
function renderLatestAction() {
  const button=$('latest'),label=t(selectedProject?'latest':'today');
  if(button.textContent!==label)button.textContent=label;
  const covered=Boolean(overview?.from&&overview?.to&&overview.from<=today&&today<=overview.to);
  const hidden=!selectedProject&&covered;
  if(hidden&&document.activeElement===button)$('minimap').focus({preventScroll:true});
  if(button.hidden!==hidden)button.hidden=hidden;
}
function renderMini() {
  renderLatestAction();
  if(!overview)return;
  const crossYear=overview.from.slice(0,4)!==overview.to.slice(0,4);
  $('mini-from').textContent=(crossYear?overview.from:overview.from.slice(5)).replaceAll('-','.');
  $('mini-to').textContent=overview.to.slice(5).replace('-','.');
  for(const [id,date] of [['mini-from',overview.from],['mini-to',overview.to]]){$(id).setAttribute('datetime',date);$(id).title=date;}
  const miniWidth=Math.max(1,$('minimap').clientWidth||160),miniHeight=Math.max(1,$('minimap').clientHeight||310);
  const svg=$('mini-svg');svg.setAttribute('viewBox',`0 0 ${miniWidth} ${miniHeight}`);svg.replaceChildren();
  const ids=overview.projects.map(p=>p.id),count=dayDistance(overview.from,overview.to)+1;
  const spacing=Math.min(8,Math.max(1,miniWidth-8)/Math.max(1,ids.length)),radius=Math.min(2,spacing*.32);
  for(let i=0;i<ids.length;i++) {
    const id=ids[i],x=miniWidth/2+(i-(ids.length-1)/2)*spacing;
    const days=overview.days.filter(d=>d.projects.some(p=>p.project_id===id));
    let previous=null;
    for(const day of days) {
      const y=8+(dayDistance(overview.from,day.date)+.5)/count*Math.max(1,miniHeight-16);
      if(previous && dayDistance(previous.date,day.date)===1)svg.append(shape('line',{x1:x,y1:previous.y,x2:x,y2:y,stroke:colors.get(id),'stroke-width':radius*2,'stroke-linecap':'round'}));
      svg.append(shape('circle',{cx:x,cy:y,r:radius,fill:colors.get(id)}));previous={date:day.date,y};
    }
  }
  $('minimap').setAttribute('aria-valuemin','0');$('minimap').setAttribute('aria-valuemax',String(count-1));
  updateVisible();
}
function updateVisible() {
  renderLatestAction();
  const anchor=readingAnchor();
  if(anchor)Object.assign(scroll.dataset,{anchorDate:anchor.date,anchorFraction:String(anchor.fraction),anchorCellType:anchor.cellType||'day',anchorOffset:String(anchor.viewportOffset),anchorScrollLeft:String(scroll.scrollLeft)});
  if(!overview)return;
  let first,last;
  if(selectedProject){first={date:selectedDate || history?.days.at(-1)?.date || today,fraction:0};last={...first,fraction:1};}
  else if(geometry){first=dateAtOffset(geometry,scroll.scrollTop);last=dateAtOffset(geometry,scroll.scrollTop+scroll.clientHeight);$('view-title').textContent=first.date.slice(0,4);}
  if(!first||!last)return;
  const count=dayDistance(overview.from,overview.to)+1;
  const top=Math.max(0,Math.min(1,(dayDistance(overview.from,first.date)+(first.fraction||0))/count));
  const bottom=Math.max(top,Math.min(1,(dayDistance(overview.from,last.date)+(last.fraction||0))/count));
  $('mini-shade').style.top=`${top*100}%`;$('mini-shade').style.height=`${Math.max(100/count,(bottom-top)*100)}%`;
  $('minimap').setAttribute('aria-valuenow',String(Math.max(0,Math.min(count-1,dayDistance(overview.from,first.date)))));
  $('minimap').setAttribute('aria-valuetext',first.date);
}
function onScroll() {
    if(scrollFrame)return;scrollFrame=requestAnimationFrame(()=>{
    scrollFrame=0;if(rendering)return;updateVisible();if(pendingProject)return;
    if(selectedProject){renderSnake();const row=snake?.rows.find((r,i)=>snake.tops[i]+snake.heights[i]>scroll.scrollTop+scroll.clientHeight/2);const date=row?.cells.filter(c=>c.project).at(-1)?.date;if(date&&date!==selectedDate)focusDate(date);saveReading();return;}
    if(!timeline||!geometry)return;
    renderMulti();scheduleMini();
    saveReading();
    if(scroll.scrollTop<scroll.clientHeight)extendEdge(-1);
    else if(geometry.totalHeight-scroll.scrollTop-scroll.clientHeight<scroll.clientHeight)extendEdge(1);
  });
}
function setStatusOpen(open) {
  statusOpen=Boolean(open);
  const visible=statusOpen||!statusDismissed&&(statusHover||statusFocus);
  $('status-content').hidden=!visible;$('sync').setAttribute('aria-expanded',String(visible));
}
function statusTimestamp(value) {
  return formatLocalTimestamp(value,locale,browserTimeZone());
}
function statusError(value) {
  return typeof value==='string'?value:value?.message||value?.code||null;
}
function recordClientDiagnostic(event,details={}) {
  const currentAction=currentStatus?.data_action,transferId=currentStatus?.sync?.diagnostics?.action_id;
  const currentOwner=currentAction?.state==='running'?currentAction.action_id:transferId||currentAction?.action_id;
  const actionId=details.action_id||(event==='refresh-request-failed'?syncActionId:syncStarting?.actionId||currentOwner||syncActionId);
  request('/api/diagnostics',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({event,...details,...(actionId?{action_id:actionId}:{})})}).catch(()=>{});
}
function renderStatus(value) {
  currentStatus=value;
  if(runtime.demo){
    const labels=demoLabels(locale),failed=Boolean(statusReadError||readRetry&&!initialReadWaiting);
    $('status').dataset.state=failed?'failed':readVersionWaiting||readRetrying?'active':'idle';$('status-label').textContent=failed?t('readPaused'):readVersionWaiting||readRetrying?t('readingDiary'):labels.name;
    $('status-detail').textContent=[labels.frozen,labels.explanation,...(statusReadError?[t('statusReadFailed'),statusReadError]:[]),...(readRetry&&!initialReadWaiting?[t('readNewUnavailable'),diaryReadFailureReason()]:[]),...(readVersionWaiting||readRetrying?[t(readVersionWaiting?'readingNewVersion':'readingDiaryDetail')]:[]),...(initialReadWaiting?[t('startupReading')]:[])].join('\n');
    $('retry').hidden=!readRetry;$('retry').textContent=t('retryRead');$('sync').disabled=false;$('sync').setAttribute('aria-busy',String(readVersionWaiting||readRetrying));$('sync').setAttribute('aria-label',labels.name);$('sync').removeAttribute('title');setStatusOpen(statusOpen);return;
  }
  const reportedAction=value.data_action||{},reportedActive=['running','scanning'].includes(value.state)||reportedAction.state==='running',migration=value.scope?.kind==='day-boundary-migration',sync=value.sync,transferRequest=value.published_sync;
  const confirmed=syncStarting&&(syncStarting.action==='sync'?(syncStarting.actionId&&transferRequest?.action_id===syncStarting.actionId)||Boolean(sync?.started_at&&sync.started_at!==syncStarting.previousSync):syncStarting.actionId?reportedAction.action_id===syncStarting.actionId:reportedAction.started_at?reportedAction.started_at!==syncStarting.previous:reportedActive);
  if(confirmed){syncStarting=null;syncFailureDetail=null;}
  else if(syncStarting&&!syncSubmitting&&Date.now()-syncStarting.requestedAt>15000){syncStarting=null;syncError='syncUnconfirmed';}
  const awaitingAction=Boolean(syncStarting),action=awaitingAction?{}:reportedAction,active=!awaitingAction&&reportedActive;
  const publishedOnly=!reportedActive&&(syncStarting?.action==='sync'||lastRequestedAction==='sync'||transferRequest?.state==='running');
  const transferRunning=publishedOnly&&transferRequest?.state==='running',transferFailed=publishedOnly&&transferRequest?.state==='failed';
  if(active&&!syncStarting){syncError=null;syncFailureDetail=null;}
  const syncing=sync?.state==='syncing',syncFailed=['offline','failed'].includes(sync?.state),waiting=sync?.state==='pending'||Boolean(sync?.pending);
  const starting=syncSubmitting||Boolean(syncStarting),refreshingView=(publicationRefreshPending||value.publication_read?.changed)&&value.state!=='failed'&&action.state!=='failed'&&!syncFailed&&!syncError&&!active&&!syncing&&!starting&&!readRetry;
  const fullActionIncomplete=!publishedOnly&&(starting||Boolean(action.action)&&action.state!=='completed'),publishedRequestIncomplete=publishedOnly&&(starting||transferRunning);
  const actionFailed=action.state==='failed',busy=active||syncing||starting||transferRunning||refreshingView,failed=!publishedOnly&&(value.state==='failed'||actionFailed)||transferFailed||syncFailed||Boolean(syncError)||Boolean(statusReadError);
  if(active||syncing||starting||transferRunning)statusSyncPending=true;
  if(statusSyncPending&&!busy&&!failed&&!waiting&&!fullActionIncomplete&&!publishedRequestIncomplete){statusSyncPending=false;statusDismissed=true;setStatusOpen(false);}
  const backgroundSync=syncing&&!active&&!starting;
  const actionLabels={push:t('push'),refresh:t('refresh')};
  const transferDiagnostics=publishedOnly&&transferRequest?{action_id:transferRequest.action_id,log_path:transferRequest.diagnostic_log}:sync?.diagnostics;
  const separateTransfer=!active&&!awaitingAction&&action.action_id&&transferDiagnostics?.action_id&&action.action_id!==transferDiagnostics.action_id;
  const recentActionLabel=action.action==='refresh'?t('fullSync'):actionLabels[action.action]||t('organizing');
  const phaseLabels={
    starting:t('starting'),waiting_sync:t('waitingTransfer'),waiting_collector:t('waitingCollector'),pulling:t('pulling'),collecting:t('collectingRecords'),
    scan:t('scanningRecords'),model:t('summarizingRecords'),summarize:t('summarizingRecords'),summarizing:t('summarizingRecords'),organizing_local:t('collecting'),reducing:t('reducing'),'collection-completed':t('collectionCompleted'),
    publishing_local:t('publishingLocal'),merging_projects:t('mergingProjects'),merging_days:t('mergingDays'),'integrating-projects':t('mergingProjects'),'integrating-projects-retry':t('retryingMerge'),'integrating-day':t('mergingDays'),publishing_integrated:t('publishingIntegrated'),...extensions.statusLabels().stages,uploading:t('uploading'),verifying:t('verifyingSync'),done:t('completed'),failed:t('updatePaused'),
    'sync-preparing':t('preparingTransfer'),'sync-capturing':t('capturingPublication'),'sync-fetching':t('fetchingPublication'),'sync-validating':t('validatingPublication'),'sync-applying':t('applyingPublication'),'sync-staging':t('stagingUpload'),'sync-uploading':t('uploading'),'sync-verifying':t('verifyingSync'),'sync-retrying':t('retryingTransfer'),'sync-completed':t('transferCompleted'),'sync-failed':t('syncRetry'),'sync-waiting':t('waitingTransfer'),'sync-interrupted':t('transferInterrupted'),
  };
  phaseLabels.model=action.stage==='merging_projects'?t('modelMergingProjects'):action.stage==='merging_days'?t('modelMergingDays'):extensions.statusLabels().modelStages[action.stage]? extensions.statusLabels().modelStages[action.stage]:['collecting','organizing_local'].includes(action.stage)?t('summarizingRecords'):t('modelProcessing');
  $('status').dataset.state=readRetry&&!initialReadWaiting?'failed':busy?'active':failed?'failed':initialReadWaiting||readVersionWaiting||readRetrying?'active':'idle';
  $('status-label').textContent=active?`${migration?t('adjusting'):t('updating')} ${value.completed||0} / ${value.total||'…'}`:value.state==='failed'||actionFailed?t('updatePaused'):syncing?t('syncing'):syncFailed?t('syncRetry'):waiting?t('waitingSync'):sync?.state==='synced'?t('synced'):{idle:value.view_only?t('browse'):t('local'),completed:t('updated')}[value.state]||t('local');
  if(active&&action.action)$('status-label').textContent=phaseLabels[action.phase]||actionLabels[action.action]||t('organizing');
  if(starting&&!active)$('status-label').textContent=t('preparingSync');
  else if(syncError&&!busy)$('status-label').textContent=t('syncRetry');
  else if(refreshingView)$('status-label').textContent=t('refreshingView');
  if(publishedOnly&&(starting||transferRunning))$('status-label').textContent=phaseLabels[transferRequest?.phase]||t('preparingTransfer');
  else if(transferFailed)$('status-label').textContent=t('syncRetry');
  if(statusReadError)$('status-label').textContent=t('statusUnavailable');
  const processingNotice=value.processing?.agent_required?(value.processing.configured&&!value.processing.autonomous?'agentSessionRequired':value.processing.reason==='invalid_configuration'?'agentProcessingInvalid':'agentProcessingRequired'):null;
  if(!busy&&processingNotice)$('status-label').textContent=t(processingNotice);
  if(value.shutdown?.state==='draining')$('status-label').textContent=t('serviceShuttingDown');
  const liveVersion=value.script_version,retainedVersions=[value.upload?.script_version,sync?.script_version,value.result?.script_version];
  const liveChecked=Date.parse(liveVersion?.checked_at);
  // A failed warning write can leave the live file older than the run result.
  const unpersistedVersion=retainedVersions.find(version=>{
    if(version?.warning!==true||version.persistence_error!==true)return false;
    const failedChecked=Date.parse(version.checked_at);
    const contained=Array.isArray(liveVersion?.contained_revisions)?liveVersion.contained_revisions:[];
    const requirementsProven=Array.isArray(version.required_revisions)&&version.required_revisions.every(revision=>revision===liveVersion?.local_revision||contained.includes(revision));
    return !(requirementsProven&&liveVersion?.check_available===true&&liveVersion.persistence_error!==true&&Number.isFinite(liveChecked)&&Number.isFinite(failedChecked)&&liveChecked>failedChecked);
  });
  const versionState=unpersistedVersion??liveVersion??retainedVersions.find(version=>version?.warning===true);
  const versionWarning=versionState?.warning===true;
  const lines=[t('currentSyncStatus',{status:$('status-label').textContent})];
  if(versionWarning)lines.push(t('scriptVersionWarning'));
  if(processingNotice)lines.push(t(processingNotice));
  if(value.shutdown?.state==='draining')lines.push(t('serviceShuttingDown'));
  if(awaitingAction){lines.push(t('awaitingActionStatus'));lines.push(t('syncRequestStartedAt',{time:statusTimestamp(new Date(syncStarting.requestedAt).toISOString())}));}
  if(statusReadError){lines.push(t('statusReadFailed'));if(statusReceivedAt!==null)lines.push(t('lastStatusConfirmedAt',{time:statusTimestamp(new Date(statusReceivedAt).toISOString())}));lines.push(t('failureReason',{error:statusReadError}));}
  if(!awaitingAction){if(value.date)lines.push(value.date);if(value.chunks)lines.push(t('chunks',{current:value.chunk||0,total:value.chunks}));}
  if(value.cursor){
    lines.push(value.cursor.model==='gpt-6-luna'?'Cursor · Luna / High':'Cursor · Grok 4.7 / Low');
    if(value.cursor.state==='awaiting_export')lines.push(t('awaitingExport'));
    else if(value.cursor.state==='awaiting_grok')lines.push(t('awaitingGrok'));
  }
  if(!awaitingAction&&!publishedOnly&&(value.state==='failed'||actionFailed)) {
    const errorCode=action.error?.code||action.code||action.error||value.error?.code||value.error;
    const failureKind=action.failure_kind||action.error?.failure_kind;
    const githubReason=errorCode==='GITHUB_API_FAILED'?failureKind==='timeout'?t('githubRequestTimeout'):['connection','dns'].includes(failureKind)?t('githubConnectionFailed'):null:null;
    lines.push(githubReason||statusError(action.error)||statusError(value.error)||t('updateFailed'));
    if(typeof action.error_message==='string'&&!githubReason)lines.push(action.error_message);
    const code=action.error?.code||action.code||(githubReason?errorCode:null);if(code)lines.push(t('failureCode',{code}));
    lines.push(value.view_only?t('viewerRetry'):t('retrySync'));
  }
  if(migration&&active)lines.push(t('migrating'));
  if(transferRunning)lines.push(t('currentStage',{stage:phaseLabels[transferRequest.phase]||t('preparingTransfer')}));
  if(transferFailed){lines.push(t('syncFailed'));if(transferRequest.error)lines.push(t('failureCode',{code:transferRequest.error}));}
  if(action.action){const phase=actionFailed?t('updatePaused'):phaseLabels[action.phase]|| (action.state==='completed'?t('completed'):t('organizing'));lines.push(separateTransfer?t('recentActionStatus',{action:recentActionLabel,phase}):`${actionLabels[action.action]||t('organizing')} · ${phase}`);}
  if(reportedAction.action){
    const action=reportedAction.action==='refresh'?t('fullSync'):actionLabels[reportedAction.action]||t('organizing'),started=statusTimestamp(reportedAction.started_at),finished=statusTimestamp(reportedAction.finished_at)||(reportedAction.state==='completed'?statusTimestamp(reportedAction.last_success):null);
    if(started)lines.push(t('recentActionStartedAt',{action,time:started}));
    if(finished&&['completed','failed'].includes(reportedAction.state))lines.push(t(reportedAction.state==='completed'?'recentActionCompletedAt':'recentActionEndedAt',{action,time:finished}));
  }
  if(action.stage&&action.stage!==action.phase)lines.push(t('currentStage',{stage:phaseLabels[action.stage]||action.stage}));
  if(action.git_operation)lines.push(t('gitOperation',{operation:action.git_operation}));
  const phaseStarted=statusTimestamp(action.phase_started_at),progressUpdated=statusTimestamp(action.updated_at);
  if(phaseStarted)lines.push(t('phaseStartedAt',{time:phaseStarted}));
  if(active&&progressUpdated)lines.push(t('progressUpdatedAt',{time:progressUpdated}));
  const progress=action.phase_progress;
  if(progress&&Number.isFinite(progress.completed)&&Number.isFinite(progress.total)&&progress.total>0){
    const units={days:t('unitDays'),projects:t('unitProjects'),chunks:t('unitChunks'),records:t('unitRecords'),sources:t('unitSources'),sessions:t('unitSessions'),...extensions.statusLabels().units,actions:t('unitActions'),items:t('unitItems')};
    lines.push(t(separateTransfer?'recentPhaseProgress':'phaseProgress',{action:recentActionLabel,completed:progress.completed,total:progress.total,unit:units[progress.unit]||progress.unit||''}));
  }else if(active&&Number.isFinite(value.total)&&value.total>0)lines.push(t('organizationProgress',{completed:value.completed||0,total:value.total}));
  else if(active)lines.push(t('progressUnknown'));
  if(action.sync_wait&&active)lines.push(t('transferWaitState',{attempt:action.sync_wait.attempt||1}));
  const modelAttemptStages=['organizing_local','merging_projects','merging_days',...extensions.statusLabels().modelAttemptStages],modelAttemptPhases=['model','summarize','summarizing','reducing','organizing_local','merging_projects','merging_days','integrating-projects','integrating-projects-retry','integrating-day',...extensions.statusLabels().modelAttemptPhases];
  const modelAttempt=action.stage?modelAttemptStages.includes(action.stage)||action.stage==='collecting'&&modelAttemptPhases.includes(action.phase):modelAttemptPhases.includes(action.phase);
  if(modelAttempt&&Number.isFinite(action.attempt)&&action.attempt>0)lines.push(action.attempt_total?t('syncAttemptTotal',{attempt:action.attempt,total:action.attempt_total}):t('syncAttempt',{attempt:action.attempt}));
  const retainedValidation=action.last_validation_failure||(action.stage==='merging_projects'&&action.code&&[action.missing_members,action.duplicate_members,action.unknown_members].some(Number.isFinite)?{code:action.code,missing:action.missing_members,duplicates:action.duplicate_members,unknown:action.unknown_members}:null);
  if(action.stage==='merging_projects'&&retainedValidation||action.phase==='integrating-projects-retry'){
    const failure=retainedValidation||{code:action.code,missing:action.missing_members,duplicates:action.duplicate_members,unknown:action.unknown_members};
    lines.push(t(active?'validationRetry':'validationFailed',{code:failure.code||t('unknown'),missing:failure.missing??t('unknown'),duplicates:failure.duplicates??t('unknown'),unknown:failure.unknown??t('unknown')}));
  }
  if(Number.isFinite(action.collected_records))lines.push(t('collectedRecords',{count:action.collected_records}));
  if(Number.isFinite(action.imported_records))lines.push(t('importedRecords',{count:action.imported_records}));
  const finishedPhases=(action.phase_history||[]).filter(row=>row.finished_at).slice(-10);
  if(finishedPhases.length)lines.push(t(separateTransfer?'recentFinishedStages':'finishedStages',{action:recentActionLabel,stages:finishedPhases.map(row=>`${phaseLabels[row.phase]||row.phase}${statusTimestamp(row.finished_at)?` (${statusTimestamp(row.finished_at)})`:''}`).join(' → ')}));
  if(value.integration?.state==='ready')lines.push(t(value.integration.usable===false?'integratedInvalid':fullActionIncomplete?'publishedIntegratedReady':'integratedReady'));
  else if(value.integration?.state==='stale')lines.push(t('integratedStale'));
  else if(value.integration?.state==='invalid')lines.push(t('integratedInvalid'));
  if(syncing)lines.push(t('syncingSources'));
  else if(syncFailed)lines.push(statusError(sync.error)||t('syncFailed'));
  else if(waiting)lines.push(statusError(sync.error)||t('uploadWaiting'));
  else if(sync?.state==='synced'&&!publishedRequestIncomplete)lines.push(t(fullActionIncomplete?'lastTransferSynced':'sourcesSynced'));
  if(!publishedOnly&&(active||starting)&&!['uploading','verifying','done'].includes(action.stage||action.phase))lines.push(t('uploadNotStarted'));
  if(sync)lines.push(t((fullActionIncomplete||publishedRequestIncomplete)&&!syncing?'lastTransferState':'uploadState',{state:syncing?t('syncing'):syncFailed?t('syncRetry'):waiting?t('waitingSync'):sync.state==='synced'?t('synced'):sync.state||t('local'),pending:sync.pending===false?t('no'):sync.pending===true?t('yes'):t('unknown')}));
  if(sync?.phase)lines.push(t('transferStage',{stage:phaseLabels[sync.phase]||sync.phase}));
  const transferStarted=statusTimestamp(sync?.started_at),lastTransferSuccess=statusTimestamp(sync?.last_success)||(sync?.state==='synced'?statusTimestamp(sync.completed_at):null);
  if(transferStarted)lines.push(t('transferStartedAt',{time:transferStarted}));
  if(lastTransferSuccess)lines.push(t('lastTransferSuccessAt',{time:lastTransferSuccess}));
  if(sync?.attempt>0&&sync.attempt_total)lines.push(t('transferAttempt',{attempt:sync.attempt,total:sync.attempt_total}));
  if(Number.isFinite(sync?.changed_files))lines.push(t('changedFiles',{count:sync.changed_files}));
  if(value.integration)lines.push(t(fullActionIncomplete||publishedRequestIncomplete?'publishedMergedUsable':'mergedUsable',{usable:value.integration.usable===true?t('yes'):value.integration.usable===false?t('no'):t('unknown')}));
  if(refreshingView)lines.push(t('refreshingView'));
  if(starting&&!active)lines.push(t(publishedOnly?'preparingTransfer':'requestingSync'));
  if(syncError)lines.push(t(syncError));
  if(syncFailureDetail)lines.push(syncFailureDetail);
  const transferOwner=!active&&transferDiagnostics?.action_id;
  const actionId=awaitingAction?syncStarting.actionId:transferOwner||action.action_id,diagnosticLog=awaitingAction?syncStarting.diagnosticLog:transferOwner?transferDiagnostics.log_path:action.diagnostic_log;
  if(separateTransfer){
    lines.push(t('recentActionId',{action:recentActionLabel,id:action.action_id}));if(action.diagnostic_log)lines.push(t('recentDiagnosticLog',{action:recentActionLabel,path:action.diagnostic_log}));
    lines.push(t('transferActionId',{id:transferDiagnostics.action_id}));if(transferDiagnostics.log_path)lines.push(t('transferDiagnosticLog',{path:transferDiagnostics.log_path}));
    if(action.diagnostic_error)lines.push(t('scopedDiagnosticWriteFailed',{scope:t('recentActionScope',{action:recentActionLabel}),code:action.diagnostic_error.code||t('unknown')}));
    if(sync?.diagnostic_error)lines.push(t('scopedDiagnosticWriteFailed',{scope:t('currentTransfer'),code:sync.diagnostic_error.code||t('unknown')}));
  }else{
    if(actionId)lines.push(t('syncActionId',{id:actionId}));if(diagnosticLog)lines.push(t('syncDiagnosticLog',{path:diagnosticLog}));
    const diagnosticErrors=new Set([action.diagnostic_error?.code,sync?.diagnostic_error?.code].filter(Boolean));
    for(const code of diagnosticErrors)lines.push(t('diagnosticWriteFailed',{code}));
  }
  if(value.view_only)lines.push(t('viewOnly'));
  else if(!busy&&!publishedOnly)lines.push(t('syncExplanation'));
  if(!lines.length)lines.push(t('localDiary'));$('status-detail').textContent=lines.join('\n');$('retry').hidden=!readRetry;
  $('retry').textContent=t('retryRead');
  if(readRetry&&!initialReadWaiting){$('status-label').textContent=t('readPaused');$('status-detail').textContent=[t('readNewUnavailable'),diaryReadFailureReason(),...lines].filter(Boolean).join('\n');}
  else if(readVersionWaiting||readRetrying){if(!failed)$('status-label').textContent=t('readingDiary');$('status-detail').textContent=[t(readVersionWaiting?'readingNewVersion':'readingDiaryDetail'),...lines].join('\n');}
  else if(initialReadWaiting&&!failed){$('status-label').textContent=t('startupReading');$('status-detail').textContent=[t('startupReadingDetail'),...lines].join('\n');}
  $('sync').disabled=false;
  $('sync').setAttribute('aria-busy',String(busy||initialReadWaiting||readVersionWaiting||readRetrying));
  const syncLabel=busy&&!backgroundSync||value.view_only?t('viewSyncStatus'):failed?t('retrySyncLabel'):t('sync');
  $('sync').setAttribute('aria-label',versionWarning?`${syncLabel} · ${t('scriptVersionWarning')}`:syncLabel);
  if(versionWarning)$('sync').setAttribute('title',t('scriptVersionWarning'));
  else $('sync').removeAttribute('title');
  setStatusOpen(statusOpen);
}
async function synchronizeDiary(action='refresh',{showStatus=false}={}) {
  if(runtime.demo){if(showStatus)setStatusOpen(!statusOpen);return;}
  if(!['refresh','sync'].includes(action))action='refresh';
  const busy=syncSubmitting||syncStarting||['running','scanning'].includes(currentStatus?.state)||currentStatus?.data_action?.state==='running'||currentStatus?.published_sync?.state==='running';
  if(!currentStatus||currentStatus.view_only||busy){if(showStatus)setStatusOpen(!statusOpen);await poll(true);return;}
  if(currentStatus.shutdown?.state==='draining'||action==='refresh'&&currentStatus.processing&&currentStatus.processing.manual_refresh!==true){
    if(showStatus)setStatusOpen(true);
    const notice=currentStatus.shutdown?.state==='draining'?'serviceShuttingDown':currentStatus.processing.configured&&!currentStatus.processing.autonomous?'agentSessionRequired':currentStatus.processing.reason==='invalid_configuration'?'agentProcessingInvalid':'agentProcessingRequired';
    $('announcement').textContent=t(notice);renderStatus(currentStatus);return;
  }
  if(showStatus)setStatusOpen(true);
  const requestStartedAt=Date.now();
  lastRequestedAction=action;
  syncSubmitting=true;syncStarting={action,previous:currentStatus.data_action?.started_at,previousSync:currentStatus.sync?.started_at,requestedAt:requestStartedAt};syncActionId=null;syncError=null;syncFailureDetail=null;renderStatus(currentStatus);
  const controller=globalThis.AbortController?new AbortController():null;
  let requestTimer;
  try {
    const {response,result}=await Promise.race([(async()=>{const response=await request(action==='sync'?'/api/sync':'/api/refresh',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}',...(controller?{signal:controller.signal}:{})});return {response,result:await response.json()};})(),new Promise((_,reject)=>{requestTimer=window.setTimeout(()=>{controller?.abort();reject(new Error('SYNC_REQUEST_TIMEOUT'));},15000);})]);
    if(response.ok&&result.accepted){syncActionId=result.action_id||null;if(syncStarting){syncStarting.actionId=result.action_id;syncStarting.diagnosticLog=result.diagnostic_log;}$('announcement').textContent=t(action==='sync'?'preparingTransfer':'syncRequested');}
    else if(response.status===409&&result.reason==='running'){syncStarting=null;$('announcement').textContent=t('actionBusy');}
    else {
      syncStarting=null;
      const errorCode=typeof result.error==='string'?result.error:result.error?.code;
      recordClientDiagnostic('refresh-request-failed',{operation:'refresh',http_status:response.status,elapsed_ms:Date.now()-requestStartedAt,code:/^[A-Z][A-Z0-9_]{0,79}$/.test(errorCode)?errorCode:'SYNC_START_FAILED',...(result.action_id?{action_id:result.action_id}:{})});
      syncFailureDetail=t('requestFailureDetail',{status:response.status||'?',error:statusError(result.error)||result.reason||t('unknown')});
      if(result.action_id)syncFailureDetail+=`\n${t('syncActionId',{id:result.action_id})}`;
      if(result.diagnostic_log)syncFailureDetail+=`\n${t('syncDiagnosticLog',{path:result.diagnostic_log})}`;
      if(result.agent_required){currentStatus={...currentStatus,processing:{...currentStatus.processing,manual_refresh:false,auto_refresh:false,agent_required:true,reason:result.reason}};syncError='agentProcessingRequired';}
      else if(result.reason==='view_only'){currentStatus={...currentStatus,view_only:true};syncError='viewOnly';}
      else syncError='syncStartFailed';
      $('announcement').textContent=t(syncError);
    }
  } catch(error) {
    recordClientDiagnostic('refresh-request-failed',{operation:'refresh',elapsed_ms:Date.now()-requestStartedAt,code:error.message==='SYNC_REQUEST_TIMEOUT'?'SYNC_REQUEST_TIMEOUT':'SYNC_CONNECTION_FAILED'});
    syncStarting=null;syncError='syncConnectFailed';$('announcement').textContent=t(syncError);
    syncFailureDetail=t('failureReason',{error:error.message==='SYNC_REQUEST_TIMEOUT'?t('syncRequestTimeout'):error.message||t('unknown')});
  } finally {window.clearTimeout(requestTimer);syncSubmitting=false;renderStatus(currentStatus);await poll(true);}
}
function viewMatchesPublication() {
  const value=selectedProject?history:timeline;
  return Boolean(value&&(!expectedRevision||value.data_revision===expectedRevision)&&(!expectedEpoch||value.source_epoch===expectedEpoch));
}
async function refreshCurrent() {
  if(refreshBusy||pendingProject)return;
  const intent=requestId;refreshBusy=true;
  try{
    if(selectedProject){const id=selectedProject;const value=await fetchHistory(id,{group:null});if(intent!==requestId||id!==selectedProject)return;const anchor=readingAnchor();replaceProjectHistory(value,id);renderKey='';renderSnake();restoreAnchor(anchor);renderSnake();scheduleMini();updateVisible();saveReading();clearReadFailure();}
    else if(loadedSpan&&timeline){
      const anchorDate=readingAnchor()?.date||loadedSpan.to;
      const bounds=localDisplayRange(timeline.range),w=windowAround(anchorDate,{firstDate:bounds.from,lastDate:bounds.to});
      if(!readVersionWaiting&&cache.hasRange(w.start,w.end,expectedRevision)&&viewMatchesPublication()&&timeline.source_epoch===cache.epoch&&cache.epoch===expectedEpoch)return;
      await fetchRange(w.start,w.end,{force:readVersionWaiting});if(intent!==requestId||selectedProject)return;
      if(timeline.source_epoch!==cache.epoch&&!await ensureSpan(loadedSpan,intent))return;
      if(intent!==requestId||selectedProject)return;
      const anchor=readingAnchor();applyMulti(loadedSpan,anchor);
      clearReadFailure();
    }
  }catch(error){
    if(intent!==requestId)return;
    if(selectedProject&&error.status===404&&history?.source_epoch!==expectedEpoch){
      const anchor=readingAnchor();mainReturnContext=null;returnAnchor=anchor;
      await showAll();
      $('announcement').textContent=t('membershipChanged');
    }else reportReadError(undefined,error);
  }
  finally{
    refreshBusy=false;
    if(!readVersionWaiting&&viewMatchesPublication()){if(publicationRefreshPending&&currentStatus?.data_action?.action_id)recordClientDiagnostic('view-refresh-completed',{operation:'refresh_view'});publicationRefreshPending=false;readRetry=null;}
    else if(publicationRefreshPending&&!readRetry)nextPollAt=0;
    if(currentStatus)renderStatus(currentStatus);
  }
}
async function poll(force=false,{preferencesRead=null,refreshExtensions=true,initialRead=false,statusOnly=false}={}) {
  if(polling||!force&&Date.now()<nextPollAt)return;polling=true;
  let statusReadSucceeded=false;
  const nextDiaryDay=currentDiaryDate();
  if(nextDiaryDay!==browserDiaryDay){today=nextDiaryDay;browserDiaryDay=nextDiaryDay;if(cache.bucket?.meta)cache.bucket.meta=localTimelineMetadata(cache.bucket.meta);if(timeline)timeline=localTimelineMetadata(timeline);geometryKey='';renderKey='';renderLatestAction();}
  try {preferencesRead ||= readPreferences();if(refreshExtensions)refreshFeatures(preferencesRead);
    const value=await api('/api/status');statusReadSucceeded=true;statusReadError=null;statusReceivedAt=Date.now();renderStatus(value);const signature=JSON.stringify([value.state,value.completed,value.last_success]);
    nextPollAt=Date.now()+(['running','scanning'].includes(value.state)||value.data_action?.state==='running'||value.published_sync?.state==='running'||value.sync?.state==='syncing'||value.publication_read?.state==='running'||syncStarting?2500:10000);
    // Dispatch before navigation/publication reads, which may be slow or pending.
    try{if(!runtime.demo)await frontendAction(value,{ready:Boolean(timeline)});}catch(error){syncError='syncConnectFailed';syncFailureDetail=t('failureReason',{error:error.message||t('unknown')});renderStatus(currentStatus);}
    if(syncStarting)nextPollAt=Date.now()+2500;
    // Pending publication metadata describes the last verified view, not the
    // current one. Keep reading/edit state until its fresh revision is ready.
    if(statusOnly||value.publication_read?.state==='running')return;
    bubbleActions.invalidateManualRecords(value.timeline_revision || null);
    await projectColors.refresh({revision:JSON.stringify([value.timeline_revision,value.project_colors_revision,value.project_icons_revision])}).catch(()=>{});
    if(pendingProject)return;
    const changed=value.timeline_revision?value.timeline_revision!==expectedRevision||value.source_epoch!==expectedEpoch:signature!==lastProgress;
    expectedRevision=value.timeline_revision||expectedRevision;expectedEpoch=value.source_epoch||expectedEpoch;
    if(changed)publicationRefreshPending=true;
    if(!timeline&&!initialRead){
      await loadWindow(today,{initial:true});
      await restoreInitialReading();
    }
    else if(changed||publicationRefreshPending&&!readRetry){if(readVersionWaiting&&versionReadRetry)await versionReadRetry();else await refreshCurrent();}
    if(!readVersionWaiting&&viewMatchesPublication())publicationRefreshPending=false;
    renderStatus(value);
    lastProgress=signature;
  } catch(error){
    if(!statusReadSucceeded){
      const message=error.code==='STATUS_READ_TIMEOUT'?t('statusReadTimeout'):error.message||t('unknown');
      if(statusReadError!==message)recordClientDiagnostic('status-read-failed',{operation:'status',...readFailureDetails(error),code:error.code==='STATUS_READ_TIMEOUT'?'STATUS_READ_TIMEOUT':'STATUS_READ_FAILED'});
      if(error.code==='STATUS_READ_TIMEOUT'&&!timeline&&!history&&!statusReadError){initialReadWaiting=true;setInitialLoading(true);}
      else statusReadError=message;
      nextPollAt=Date.now()+2500;renderStatus(currentStatus||{state:'idle'});
    }
    if(!timeline&&!initialRead){await loadWindow(today,{initial:true});await restoreInitialReading();}
  }
  finally{polling=false;if(bubbleSaveRefreshPending){bubbleSaveRefreshPending=false;await poll(true);}else if(manualSavePending){const context=manualSavePending;manualSavePending=null;await finishManualSave(context);}if(!polling&&!bubbleSaveRefreshPending){const waiters=mutationRefreshWaiters;mutationRefreshWaiters=[];for(const resolve of waiters)resolve();}}
}
bubbleActions.attach($('journal'),event=>{
  if(projectColors.isOpen()||event.target?.closest?.('button,input,textarea,select,.bubble,.endpoint,.bubble-context-menu,.bubble-dialog-backdrop,#minimap,#status')||extensions.containsTarget(event.target))return null;
  return {type:'all',surface:'journal',mainDiary:!selectedProject};
});
bubbleActions.attach($('sidebar'),event=>{
  if(projectColors.isOpen()||event.target?.closest?.('button,input,textarea,select,#status'))return null;
  return {type:'all'};
});
bubbleActions.attach($('view-title'),()=>selectedProject?{type:'marker',project:{project_id:selectedProject,project_name:history?.project.name||registry.get(selectedProject)?.name||selectedProject}}:{type:'all'});
scroll.addEventListener('scroll',onScroll,{passive:true});
for(const event of ['pointerdown','wheel','touchstart','keydown'])scroll.addEventListener(event,cancelDeferredReading,{passive:true});
installTimelinePan(scroll,onScroll,window);
$('search').addEventListener('input',()=>{const anchor=readingAnchor();renderProjects();$('projects').scrollTop=0;renderCurrent(anchor);});
$('latest').addEventListener('click',()=>{cancelDeferredReading();if(pendingProject){pendingProject=null;beginNavigation();}if(selectedProject){expanded=null;renderSnake();const date=history.days.at(-1)?.date||today;locateDate(date);scroll.scrollTop=snake.totalHeight;focusDate(date);}else loadWindow(today,{initial:true});});
$('retry').addEventListener('click',async()=>{if(!readRetry||readRetrying)return;const retry=readRetry;readRetry=null;readRetrying=true;renderStatus(currentStatus||{state:'idle'});try{await retry();}finally{readRetrying=false;renderStatus(currentStatus||{state:'idle'});}});
$('sync').addEventListener('click',()=>synchronizeDiary('refresh',{showStatus:true}));
$('status').addEventListener('pointerenter',()=>{window.clearTimeout(statusCloseTimer);statusHover=true;statusDismissed=false;if(currentStatus)renderStatus(currentStatus);else setStatusOpen(statusOpen);});
$('status').addEventListener('pointerleave',()=>{statusHover=false;statusCloseTimer=window.setTimeout(()=>setStatusOpen(statusOpen),160);});
$('status').addEventListener('focusin',()=>{statusFocus=true;statusDismissed=false;setStatusOpen(statusOpen);});
$('status').addEventListener('focusout',event=>{if(!$('status').contains(event.relatedTarget)){statusFocus=false;setStatusOpen(statusOpen);}});
scroll.addEventListener('click',event=>{if(!event.target.closest('.bubble,.endpoint')&&!extensions.containsTarget(event.target)&&!bubbleActions.containsTarget(event.target))closeBubble();});
document.addEventListener('click',event=>{if(!$('status').contains(event.target)){statusDismissed=true;setStatusOpen(false);}});
document.addEventListener('keydown',event=>{if(bubbleActions.active)return;if(event.key==='Escape'){extensions.dismiss();if(!$('status-content').hidden){statusDismissed=true;setStatusOpen(false);$('sync').focus();statusDismissed=true;setStatusOpen(false);}closeBubble();}if(event.key==='/'&&!['INPUT','TEXTAREA'].includes(document.activeElement?.tagName)){event.preventDefault();$('search').focus();}});
let dragging=false;
function navigateMiniDate(date) {
  cancelDeferredReading();
  if(pendingProject){pendingProject=null;beginNavigation();}
  if(selectedProject){locateDate(date);renderSnake();focusDate(selectedDate||date);return;}
  if(geometry?.byDate.has(date)){locateDate(date);onScroll();}
  else if(loadedSpan){
    const epoch=timeline.source_epoch||cache.epoch;
    let from=date<loadedSpan.from?date:loadedSpan.from,to=date>loadedSpan.to?date:loadedSpan.to;
    if(cache.hasRange(from,to,null,epoch)){
      const days=cache.epochs.get(epoch).days;
      while(days.has(addDays(from,-1)))from=addDays(from,-1);
      while(days.has(addDays(to,1)))to=addDays(to,1);
      beginNavigation();++spanId;applyMulti(extendSpan(loadedSpan,{from,to}),null,epoch);
      locateDate(date);renderMulti();scheduleMini();
    }else loadWindow(date,{locate:true});
  }else loadWindow(date,{locate:true});
}
function miniNavigate(event) {
  if(!overview)return;const box=$('minimap').getBoundingClientRect(),fraction=Math.max(0,Math.min(.999,(event.clientY-box.top)/box.height));
  const date=addDays(overview.from,Math.floor(fraction*(dayDistance(overview.from,overview.to)+1)));
  navigateMiniDate(date);
}
$('minimap').addEventListener('pointerdown',event=>{dragging=true;$('minimap').setPointerCapture(event.pointerId);miniNavigate(event);});
$('minimap').addEventListener('pointermove',event=>{if(dragging)miniNavigate(event);});
$('minimap').addEventListener('pointerup',()=>{dragging=false;});$('minimap').addEventListener('pointercancel',()=>{dragging=false;});
$('minimap').addEventListener('keydown',event=>{if(!overview)return;const current=selectedProject?selectedDate:readingAnchor()?.date;if(['ArrowUp','ArrowDown','Home','End'].includes(event.key)){event.preventDefault();const date=event.key==='Home'?overview.from:event.key==='End'?overview.to:addDays(current,event.key==='ArrowUp'?-1:1);navigateMiniDate(date);}});
let resizeTimer;
window.addEventListener('resize',()=>{clearTimeout(resizeTimer);resizeTimer=setTimeout(()=>{extensions.refresh();const anchor=readingAnchor();renderKey='';renderCurrent(anchor);},100);});
window.addEventListener('pagehide',saveReading);
window.addEventListener('pagehide',()=>{runtime.close();});
window.addEventListener('pageshow',event=>{if(runtime.demo&&event.persisted)window.location.reload();});
window.addEventListener('languagechange',()=>setInterfaceLanguage());
window.addEventListener('hashchange',()=>{if(!runtime.demo&&window.location.hash.startsWith('#aidiary-action='))poll(true,{refreshExtensions:false,initialRead:true,statusOnly:true});});
await startDiary();
