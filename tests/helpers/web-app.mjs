import fs from 'node:fs/promises';
import vm from 'node:vm';
import * as model from '../../web/timeline-model.js';
import * as store from '../../web/timeline-store.js';
import * as i18n from '../../shared/i18n.js';
import * as diarySourceLabels from '../../web/diary-source-labels.js';
import {diaryItems} from '../../shared/diary-items.js';
import {installTimelinePan} from '../../web/timeline-pan.js';
import {installScrollActivity} from '../../web/scroll-activity.js';
import {createExtensionHost} from '../../web/extensions.js';
import {createFrontendAction} from '../../web/frontend-action.js';
import {createBubbleActions} from '../../web/bubble-actions.js';
import {createVisualSchemes} from '../../web/visual-schemes.js';
import {createEditHistory} from '../../web/edit-history.js';
import {createProjectColors} from '../../web/project-colors.js';
import {projectIcon} from '../../web/project-icon.js';
import {createSidebar} from '../../web/sidebar.js';
import {createDiaryRuntime,demoLabels} from '../../web/runtime.js';
import {loadHtmlShell} from './html-shell.mjs';
import {scriptsRoot} from '../../shared/paths.mjs';

const source = (await fs.readFile(new URL('../../web/app.js', import.meta.url), 'utf8')).replace(/^import .*;$/gm, '').replace(/^await startDiary\(\);.*$/m, '');
const shell = await fs.readFile(new URL('../../web/index.html', import.meta.url), 'utf8');
export const project = id => ({ id, name: id, kind: 'codex_project', codex_project_id: id });
export function fixtureResponse(from = '2026-09-11', to = '2026-10-11', id = null, revision='one', epoch='four') {
  const ids = id ? [id] : ['a', 'b'];
  const days = model.datesBetween(from, to).map(date => ({ date, input_hash:'unchanged-input',content_revision: `${date}-${revision}`, projects: ids.map(id => ({ project_id: id, project_name: id, brief: `${date} ${revision}`, work: ['work'], results: [], blockers: [], next_steps: [], source_refs: ['synthetic'], anchor: { fraction: .5 }, segment_id: `${id}:2026-01-01` })) }));
  return { from, to, today: '2026-10-11', range: { from: '2026-01-01', to: '2026-10-11' }, data_revision: revision, source_epoch: epoch, projects: ids.map(project), project: id ? project(id) : undefined, days, segments: ids.map(id => ({ id: `${id}:2026-01-01`, project_id: id, start: '2026-01-01', end: '2026-10-11', open: true, start_kind: 'start', end_kind: 'open' })) };
}
export async function harness({ responseTransform = value => value, readStatus = () => 200, statusResponse=async value=>({status:200,value}), preferencesResponse=async value=>({status:200,value}), extensionDiscoveryResponse=async value=>({status:200,value}), extensionResponse=async()=>null, extensions=[], preferences={}, diagnosticResponse=async()=>({status:202,value:{accepted:true}}), syncResponse = async () => ({ status: 202, value: { accepted: true, action: 'refresh' } }), frontendHash='', frontendResponse=async()=>({status:200,value:{action:'refresh'}}), windowWidth = 1200, viewportWidth = 800, viewportHeight = 400, storage = new Map(), initialStatus = null, uiLanguage='auto', systemLanguages=['zh-CN'], autoStart=true, manualFrames=false, demo=false, search='', demoSessionResponse=async locale=>({status:200,value:{token:'demo-fixture-token',today:'2026-10-25',dataset_id:'local-demo-v1',locale}}), strictDom=false, shellHtml=shell, chineseFontAvailable=true, initialTime='2026-10-11T12:00:00Z', browserTimeZone='UTC' } = {}) {
  // Core UI tests install no optional modules. A module suite supplies its own
  // descriptor, public preference values and route responses through this seam.
  const browserFeatures=extensions.filter(feature=>feature.browser);
  const assetLists=await Promise.all(browserFeatures.map(feature=>typeof feature.assets==='function'?feature.assets({scriptsRoot}):feature.assets||[]));
  const browserAssets=new Map(assetLists.flatMap(assets=>assets.map(asset=>[asset.path,asset])));
  const nodes = new Map(), waits = [], calls = [], transports = [], timers=new Map(),timerDelays=new Map(),intervals=new Map(),frames=[];
  let delayed = false, status = initialStatus || { state: 'idle', timeline_revision: 'one', source_epoch: 'four' },publication={revision:'one',epoch:'four'},clock=Date.parse(initialTime),timerId=0,demoLocale=null,reloads=0;
  class Node {
    constructor(tag, id = '') { this.tagName = tag.toUpperCase(); this.id = id; this.className = ''; this.children = []; this.dataset = {}; this.attributes = {}; this.style = { setProperty(key, value) { this[key] = value; }, set cssText(value) { for (const declaration of value.split(';')) { const separator=declaration.indexOf(':'); if(separator>0)this[declaration.slice(0,separator).trim()]=declaration.slice(separator+1).trim(); } } }; this.clientWidth = 800; this.clientHeight = 400; this.value = ''; this._top = 0; this.scrollLeft = 0; this.replacements = 0; }
    set scrollTop(value) { const height = Number.parseFloat(nodes.get('stage')?.style.height) || Infinity; this._top = this.id === 'timeline-scroll' ? Math.max(0, Math.min(value, height - this.clientHeight)) : value; }
    get scrollTop() { return this._top; }
    get textContent() { return (this._textContent||'')+this.children.map(child=>child.textContent||'').join(''); }
    get classList() {
      const node = this;
      return { add(...values) { node.className = [...new Set([...node.className.split(' ').filter(Boolean), ...values])].join(' '); }, remove(...values) { node.className = node.className.split(' ').filter(value => !values.includes(value)).join(' '); }, contains: value => node.className.split(' ').includes(value), toggle(value, enabled) { const names = new Set(node.className.split(' ').filter(Boolean)); const next = enabled ?? !names.has(value); if (next) names.add(value); else names.delete(value); node.className = [...names].join(' '); return next; } };
    }
    set textContent(value) { this._textContent=value==null?'':String(value);this.children=[]; }
    get offsetHeight() { return this.className.includes('expanded') ? model.TIMELINE_GEOMETRY.expandedCardHeight : model.TIMELINE_GEOMETRY.normalCardHeight; }
    get offsetWidth() { return Number.parseFloat(this.style.width) || 224; }
    getBoundingClientRect() {
      const viewport=nodes.get('timeline-scroll'),width=this.id==='timeline-scroll'?viewport.clientWidth:this.id==='date-rail'?this.clientWidth:0;
      return {left:0,top:0,right:width,bottom:this.id==='timeline-scroll'?viewport.clientHeight:0,width,height:this.id==='timeline-scroll'?viewport.clientHeight:0};
    }
    setAttribute(key, value) { this.attributes[key] = String(value); }
    getAttribute(key) { return this.attributes[key] ?? null; }
    hasAttribute(key) { return Object.hasOwn(this.attributes,key); }
    removeAttribute(key) {delete this.attributes[key];}
    remove() {if(this.parent)this.parent.children=this.parent.children.filter(child=>child!==this);this.parent=null;}
    get nextSibling(){return this.parent?.children[this.parent.children.indexOf(this)+1]||null;}
    addEventListener(name,fn) { (this.listeners ||= new Map());if(!this.listeners.has(name))this.listeners.set(name,[]);this.listeners.get(name).push(fn); }
    async dispatch(name,event={}) { for(const fn of this.listeners?.get(name)||[])await fn(event); }
    click() { return this.dispatch('click'); }
    append(...children) { for (const child of children) { if(child?.tagName === 'FRAGMENT')this.append(...child.children);else{if(child?.parent)child.parent.children=child.parent.children.filter(value=>value!==child);this.children.push(child);if(child)child.parent=this;} } }
    insertBefore(node,next){if(node===next)return;if(node.parent)node.parent.children=node.parent.children.filter(value=>value!==node);const index=this.children.indexOf(next);node.parent=this;this.children.splice(index<0?this.children.length:index,0,node);}
    prepend(child) { this.children.unshift(child); }
    replaceChildren(...children) { this.replacements++; this._textContent='';this.children = []; this.append(...children); }
    matches(selector) {
      if (selector.includes(',')) return selector.split(',').some(part => this.matches(part.trim()));
      if (selector.startsWith('#')) return this.id === selector.slice(1);
      return selector.startsWith('.') ? selector.slice(1).split('.').every(name => this.className.split(' ').includes(name)) : this.tagName.toLowerCase() === selector;
    }
    closest(selector) { return this.matches(selector) ? this : this.parent?.closest?.(selector) || null; }
    querySelectorAll(selector) { const parts=selector.split(' '),result=[];const visit=node=>{for(const child of node.children){if(child.matches?.(parts.at(-1))&&(parts.length===1||child.parent?.matches?.(parts[0])))result.push(child);visit(child);}};visit(this);return result; }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    contains(node) { return node===this||this.children.some(child=>child.contains?.(node)); }
    focus() { document.activeElement = this; }
  }
  const documentListeners=new Map(),document = { documentElement:{lang:'',dataset:{visualScheme:'classic'}}, activeElement: null, getElementById(id) { if(strictDom)return document.documentElement?.querySelector('#'+id)||null;if(!nodes.has(id))nodes.set(id,new Node('div',id));return nodes.get(id); }, createElement: tag => new Node(tag), createElementNS: (_,tag) => new Node(tag), createDocumentFragment: () => new Node('fragment'), addEventListener(name,fn) {if(!documentListeners.has(name))documentListeners.set(name,[]);documentListeners.get(name).push(fn);} };
  if(strictDom){const parsed=loadHtmlShell(shellHtml,tag=>new Node(tag));if(!parsed.root||!parsed.head||!parsed.body)throw new Error('Frontend shell requires html, head and body elements.');document.documentElement=parsed.root;document.head=parsed.head;document.body=parsed.body;for(const [id,node]of parsed.nodes)nodes.set(id,node);document.title=parsed.head.querySelector('title')?.textContent||'';}else document.head=new Node('head');
  document.querySelector=selector=>selector==='meta[name="aidiary-mode"]'&&demo?{content:'demo'}:null;
  if(!strictDom){
    const statusNode=document.getElementById('status'),syncNode=document.getElementById('sync'),statusContent=document.getElementById('status-content');
    syncNode.tagName='BUTTON';statusNode.append(syncNode,statusContent);syncNode.append(document.getElementById('status-label'));statusContent.append(document.getElementById('status-detail'),document.getElementById('retry'));
  }
  const fetch = async (url, options = {}) => {
    calls.push(url);
    transports.push({ url, options });
    if(url==='/api/demo/session'){demoLocale=JSON.parse(options.body).locale;const reply=await demoSessionResponse(demoLocale);return {ok:reply.status<400,status:reply.status,json:async()=>reply.value};}
    if(url==='/api/demo/session/close')return {ok:true,status:200,json:async()=>({closed:true})};
    if(url === '/api/extensions'){const reply=await extensionDiscoveryResponse({extensions:browserFeatures.map(feature=>({...feature.browser,enabledSetting:feature.enabledSetting||null}))});return {ok:reply.status<400,status:reply.status,json:async()=>reply.value};}
    if(url === '/api/preferences'){const reply=await preferencesResponse({uiLanguage:demoLocale||uiLanguage,...preferences});return {ok:reply.status<400,status:reply.status,json:async()=>reply.value};}
    const contributed=await extensionResponse(url,options);
    if(contributed)return {ok:contributed.status<400,status:contributed.status,json:async()=>contributed.value};
    if(['/api/project-colors','/api/project-appearance'].includes(url))return {ok:true,status:200,json:async()=>({revision:'colors-fixture',icon_revision:'icons-fixture',projects:[],document:{schema_version:1,assignments:[],seed:null},viewOnly:Boolean(status.view_only)})};
    if(url === '/api/status'){const reply=await statusResponse(status);return {ok:reply.status<400,status:reply.status,json:async()=>reply.value};}
    if(url === '/api/diagnostics'){const reply=await diagnosticResponse(url,options);return {ok:reply.status<400,status:reply.status,json:async()=>reply.value};}
    if(url === '/api/health')return { ok: true, json: async()=>({ autoUpdateOnOpen: false }) };
    if(url === '/api/frontend-actions/consume'){const reply=await frontendResponse(url,options);return {ok:reply.status<400,status:reply.status,json:async()=>reply.value};}
    if(['/api/refresh','/api/sync'].includes(url)&&options.method==='POST'){const reply=await syncResponse(url,options);return {ok:reply.status<400,status:reply.status,json:async()=>reply.value};}
    const {revision,epoch}=publication;
    const httpStatus=readStatus(url,{revision,epoch});
    if(httpStatus!==200)return {ok:false,status:httpStatus};
    const read=()=>{let value;if(url.startsWith('/api/timeline')){const params=new URL(url,'http://fixture').searchParams;value=fixtureResponse(params.get('from')||undefined,params.get('to')||undefined,null,revision,epoch);}else{const id=/\/projects\/([^/]+)\/history/.exec(url)?.[1];if(id)value=fixtureResponse('2026-09-11','2026-10-11',id,revision,epoch);else{const date=/\/days\/([\d-]+)/.exec(url)?.[1];if(date)value={...fixtureResponse(date,date,null,revision,epoch).days[0],data_revision:revision,source_epoch:epoch};else throw new Error(`Unexpected fixture URL ${url}`);}}return responseTransform(value,url);};
    if(delayed)return new Promise(resolve=>waits.push({ url, startedAt:clock,resolve:()=>resolve({ok:true,status:200,json:async()=>read()}),fail:()=>resolve({ok:false,status:503}) }));
    return { ok: true, status:200, json: async()=>read() };
  };
  class ClockDate extends Date {constructor(...args){super(...(args.length?args:[clock]));}static now(){return clock;}}
  const browserIntl=Object.create(Intl);
  browserIntl.DateTimeFormat=function(locales,options={}){return new Intl.DateTimeFormat(locales,{timeZone:browserTimeZone,...options});};
  browserIntl.DateTimeFormat.supportedLocalesOf=Intl.DateTimeFormat.supportedLocalesOf;
  const setTimer=(fn,delay=0)=>{const id=++timerId;timers.set(id,fn);timerDelays.set(id,delay);return id;},clearTimer=id=>{timers.delete(id);timerDelays.delete(id);};
  const location={hash:frontendHash,pathname:'/',search,reload(){reloads++;}};
  const windowListeners=new Map(),window={FontFace:class {async load(){if(!chineseFontAvailable)throw new Error('No local Chinese font');return this;}},location,history:{replaceState(){location.hash='';}},innerWidth:windowWidth,innerHeight:viewportHeight,fetch,setTimeout:setTimer,clearTimeout:clearTimer,sessionStorage:{getItem:key=>storage.get(key)??null,setItem:(key,value)=>storage.set(key,String(value))},addEventListener(name,fn){if(!windowListeners.has(name))windowListeners.set(name,[]);windowListeners.get(name).push(fn);}};
  const scroll=document.getElementById('timeline-scroll');scroll.clientWidth=viewportWidth;scroll.clientHeight=viewportHeight;
  document.getElementById('date-rail').clientWidth=windowWidth<=700?56:94;
  const context=vm.createContext({ ...model,...store,...i18n,...diarySourceLabels,diaryItems,installTimelinePan,installScrollActivity,createBubbleActions,createEditHistory,createProjectColors,projectIcon,createSidebar,createDiaryRuntime,demoLabels,createVisualSchemes,AbortController,createFrontendAction:options=>createFrontendAction({view:window,request:fetch,...options}),createExtensionHost:host=>createExtensionHost(host,{importModule:async url=>{const asset=browserAssets.get(url);if(!asset)throw new Error('Missing fixture browser asset: '+url);return import(asset.file.href);}}),navigator:{languages:systemLanguages},document,window,fetch,URL,Date:ClockDate,Intl:browserIntl,Map,Set,Math,Number,Promise,requestAnimationFrame:fn=>{if(manualFrames)frames.push(fn);else setImmediate(fn);return 1;},setTimeout:setTimer,clearTimeout:clearTimer,setInterval(fn){const id=++timerId;intervals.set(id,fn);return id;} });
  // Most interaction tests wait for both independent lanes; startup tests can
  // drive the real status-only poll and frame boundary without that convenience.
  await vm.runInContext('(async()=>{'+source+'\nglobalThis.session={editHistory,projectColors,setInterfaceLanguage,discover,startDiary,pollStatus:poll,async poll(...args){await poll(...args);await featuresRead;},onScroll,showProject,showAll,loadWindow,refreshCurrent,extendEdge,toggleBubble,closeBubble,jumpTo,navigateMiniDate,readingAnchor,renderMini,cache,requests,get today(){return today},get featuresRead(){return featuresRead},get overview(){return overview},set overview(value){overview=value},get timeline(){return timeline},get detail(){return detail},get expanded(){return expanded},get geometry(){return geometry},get snake(){return snake},get loadedSpan(){return loadedSpan},get selectedProject(){return selectedProject}};\n})()',context);
  if(autoStart){await context.session.startDiary();await context.session.featuresRead;}
  const turn=()=>new Promise(resolve=>setImmediate(resolve));
  async function setVisibility(value) {
    document.visibilityState = value;
    for (const fn of documentListeners.get('visibilitychange') || []) await fn();
  }
  return { session:context.session,document,nodes,calls,transports,waits,turn,storage,setVisibility,get reloads(){return reloads;},async tickIntervals(){await Promise.all([...intervals.values()].map(fn=>fn()));await turn();},async flushFrames(){for(const fn of frames.splice(0))fn();await turn();},async documentEvent(name,event){for(const fn of documentListeners.get(name)||[])await fn(event);},get activeElement(){return document.activeElement;},pagehide(){for(const fn of windowListeners.get('pagehide')||[])fn();},advance(ms){clock+=ms;},resize(width,nextViewportWidth,nextViewportHeight=scroll.clientHeight){window.innerWidth=width;window.innerHeight=nextViewportHeight;scroll.clientWidth=nextViewportWidth;scroll.clientHeight=nextViewportHeight;for(const fn of windowListeners.get('resize')||[])fn();},async flushTimers(){const callbacks=[...timers.values()];timers.clear();timerDelays.clear();for(const fn of callbacks)await fn();},async flushRequestTimeouts(){const callbacks=[...timers].filter(([id])=>timerDelays.get(id)>=5000);for(const [id,fn] of callbacks){clearTimer(id);await fn();}},set delayed(value){delayed=value;},get language(){return document.documentElement.lang;},get title(){return document.title;},set uiLanguage(value){uiLanguage=value;},set preferences(value){preferences=value;},set status(value){status=value;},set publication(value){publication=value;} };
}
