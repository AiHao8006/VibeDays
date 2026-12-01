import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mount, clampPosition } from '../web/index.js';
import { companionErrorKey, companionText } from '../web/i18n.js';

const ids = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const assistant = text => ({ id: ids(50), role: 'assistant', text, created_at: '2026-11-07T05:00:00Z', emotion: 'happy', references: [{ id: 'fact-1', label: 'A published result' }] });
const thread = (text = 'We solved that together.') => ({ id: ids(20), project_id: 'project-a', project_name: 'Project A', updated_at: '2026-11-07T05:00:00Z', messages: [assistant(text)] });
const turn = () => new Promise(resolve => setImmediate(resolve));
async function drain() { await turn(); await turn(); }
function fixture({ locale = 'en', width = 850, height = 650, writable = true, storage = new Map(), handler = null, timeOrigin = undefined, initialConfiguration } = {}) {
  let serial = 0, timerId = 0, focus = true;
  const timers = new Map(), calls = [], events = new Map(), observers = [];
  const document = { visibilityState: 'visible', activeElement: null, hasFocus: () => focus };
  class Node {
    constructor(tag) { this.tagName = tag.toUpperCase(); this.children = []; this.dataset = {}; this.style = { setProperty(name,value) { this[name]=String(value); }, removeProperty(name) { delete this[name]; } }; this.attributes = {}; this.events = new Map(); this.value = ''; this.hidden=false;this.clientWidth = width; this.clientHeight = height; this.scrollHeight = 60; }
    append(...children) { for (const child of children) { if(child.parent)child.parent.children=child.parent.children.filter(node=>node!==child);child.parent = this; this.children.push(child); } }
    appendChild(child) { this.append(child); return child; }
    insertBefore(child,next) { if(child===next)return;if(child.parent)child.parent.children=child.parent.children.filter(node=>node!==child);const at=this.children.indexOf(next);child.parent=this;this.children.splice(at<0?this.children.length:at,0,child);return child; }
    replaceChildren(...children) { this.children.forEach(child => { child.parent = null; }); this.children = []; this._text = ''; this.append(...children); }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(node => node !== this); this.parent = null; }
    set textContent(text) { this.textWrites=(this.textWrites||0)+1;this.children.forEach(child => { child.parent = null; }); this.children = []; this._text = text == null ? '' : String(text); }
    get textContent() { return (this._text || '') + this.children.map(node => node.textContent).join(''); }
    get firstChild() { return this.children[0] || null; }
    get lastChild() { return this.children.at(-1) || null; }
    get nextSibling() { return this.parent?.children[this.parent.children.indexOf(this)+1] || null; }
    get parentElement() { return this.parent || null; }
    get offsetWidth() { return this.getBoundingClientRect().width; }
    get offsetHeight() { return this.hidden ? 0 : this.getBoundingClientRect().height; }
    get classList() { const node=this; return { contains: value => node.className?.split(/\s+/).includes(value), add(...values) { node.className=[...new Set([...(node.className || '').split(/\s+/).filter(Boolean),...values])].join(' '); }, remove(...values) { node.className=(node.className || '').split(/\s+/).filter(value=>!values.includes(value)).join(' '); }, toggle(value, enabled) { const current=this.contains(value),next=enabled??!current; next?this.add(value):this.remove(value);return next; } }; }
    setAttribute(key, value) { this.attributes[key] = String(value); }
    getAttribute(key) { return this.attributes[key]; }
    removeAttribute(key) { delete this.attributes[key]; }
    addEventListener(name, fn) { if (!this.events.has(name)) this.events.set(name, new Set()); this.events.get(name).add(fn); }
    removeEventListener(name, fn) { this.events.get(name)?.delete(fn); }
    async event(name, input = {}) {
      const event = { type: name, target: this, preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; }, ...input };
      const dispatch=async node=>{for(const fn of node.events.get(name)||[])await fn(event);if(['click','keydown','contextmenu','wheel'].includes(name)&&!event.stopped&&node.parent)await dispatch(node.parent);};
      await dispatch(this);
      return event;
    }
    click() { return this.event('click'); }
    focus() { document.activeElement = this; }
    contains(target) { return target === this || this.children.some(node => node.contains(target)); }
    closest(selector) {
      const matches=selector.split(',').some(value=>value.startsWith('.')?this.classList.contains(value.slice(1)):value==='[contenteditable]'?this.attributes.contenteditable!==undefined:this.tagName===value.toUpperCase());
      return matches?this:this.parent?.closest(selector)||null;
    }
    getBoundingClientRect() {
      const rect = (left, top, w, h) => ({ left, top, right: left + w, bottom: top + h, width: w, height: h });
      if (this.classList.contains('companion-pet') || this.classList.contains('companion-anchor')) {
        const anchor = this.classList.contains('companion-pet') ? this.parent : this;
        return rect(Number.parseFloat(anchor.style.left) || 0, Number.parseFloat(anchor.style.top) || 0, Number.parseFloat(anchor.style.width) || (width <= 600 ? 90 : 112), Number.parseFloat(anchor.style.height) || (width <= 600 ? 104 : 128));
      }
      if (this.classList.contains('companion-bubbles') || this.classList.contains('companion-frost')) return rect(Number.parseFloat(this.style.left) || 0, Number.parseFloat(this.style.top) || 0, Number.parseFloat(this.style.width) || 280, this.hidden ? 0 : Math.min(Number.parseFloat(this.style.height) || 120, Number.parseFloat(this.style.maxHeight) || Infinity));
      const journal=this.classList.contains('journal');
      return { left: 0, top: 0, right: journal?width:280, bottom: journal?height:120, width: journal ? width : 280, height: journal ? height : 120 };
    }
    setPointerCapture(id) { this.capture = id; }
    releasePointerCapture() { this.capture = null; }
  }
  const eventTarget = map => ({ addEventListener(name, fn) { if (!map.has(name)) map.set(name, new Set()); map.get(name).add(fn); }, removeEventListener(name, fn) { map.get(name)?.delete(fn); }, async event(name, event = {}) { for (const fn of map.get(name) || []) await fn(event); } });
  Object.assign(document, eventTarget(events), { createElement: tag => new Node(tag) });
  const windowEvents = new Map();
  const view = { ...eventTarget(windowEvents), innerWidth: width, innerHeight: height, performance: { timeOrigin }, crypto: { randomUUID: () => ids(++serial) }, setTimeout: (fn, delay) => { const id = ++timerId; timers.set(id, Object.assign(fn, { delay })); return id; }, clearTimeout: id => timers.delete(id), requestAnimationFrame: fn => { fn(); return ++timerId; }, cancelAnimationFrame() {} };
  view.MutationObserver = class { constructor(callback) { this.callback=callback;observers.push(this); } observe() { this.active=true; } disconnect() { this.active=false; } };
  const journal = new Node('main'); journal.className = 'journal';
  const host = { document, view, journal, initialConfiguration, scroll: new Node('div'), locale: () => locale, writable: () => writable, selection: () => ({ projectId: 'project-a', projectName: 'Project A' }), localStorage: { getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, value) }, fetch: async (path, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null; calls.push({ path, body, options });
    const answer = await handler?.(path, body, options);
    const result = answer || { status: 200, value: path.startsWith('/api/companion/history') ? { threads: [], availability: { ready: true } } : { owner: true, pending_event_id: null } };
    return { ok: result.status < 400, status: result.status, json: async () => { if(result.jsonError)throw result.jsonError; return result.value; } };
  }, diagnostic() {} };
  const api = mount(host);
  const all = () => { const result=[]; const visit=node=>{result.push(node);for(const child of node.children)visit(child);};visit(journal);return result; };
  const find = cls => {
    const matches=all().filter(node=>node.classList.contains(cls));
    if(cls==='companion-speech'){const error=matches.find(node=>node.classList.contains('companion-error'));return error&&!error.hidden?error:matches.filter(node=>!node.classList.contains('companion-error')).at(-1);}
    if(cls==='companion-speech-text')return find('companion-speech')?.children.find(node=>node.classList.contains(cls));
    return cls==='companion-user-bubble'?matches.at(-1):matches[0];
  };
  const messages = () => all().filter(node=>node.classList.contains('companion-message'));
  const menuItem = text => all().find(node=>node.getAttribute('role')?.startsWith('menuitem') && node.textContent.includes(text));
  const settleResize = async () => { for(const [id,callback] of timers)if(callback.delay===200){timers.delete(id);callback();}await drain(); };
  return { api, host, find, all, messages, menuItem, calls, storage, timers, document, view, observers, settleResize, mutate(target) { for(const observer of observers)if(observer.active)observer.callback([{target}]); }, async enable() { api.configure({ companionEnabled: true }); await drain(); }, async open() { await find('companion-pet').click(); await drain(); }, async menu() { await find('companion-root').event('contextmenu',{target:find('companion-pet'),clientX:50,clientY:150}); await drain(); }, set focus(value) { focus=value; }, set locale(value) { locale=value; }, async resize(nextWidth,nextHeight,{settle=true}={}) { width=nextWidth;height=nextHeight;view.innerWidth=width;view.innerHeight=height;await view.event('resize');if(settle)await settleResize(); }, listeners:()=>[...events.values(),...windowEvents.values()].reduce((n,set)=>n+set.size,0) };
}

function assertNoPanelChrome(f) {
  for (const cls of ['companion-chat','companion-chat-header','companion-threads','companion-older','companion-boundary','companion-status','companion-speech-hint','companion-message-name','companion-references']) assert.equal(f.find(cls),undefined,cls+' must not exist');
  assert.equal(f.all().some(node=>['SELECT','TIME','SMALL'].includes(node.tagName)),false);
  assert.equal(f.all().some(node=>node.getAttribute('role')==='dialog'),false);
  assert.equal(f.all().some(node=>node.title || node.getAttribute('title')),false,'no native hover tooltip');
}

test('outside native and keyboard context-menu requests dismiss the companion menu without consuming the request',async()=>{
  const f=fixture();await f.enable();
  for(const [name,fields] of [['contextmenu',{}],['keydown',{key:'ContextMenu'}],['keydown',{key:'F10',shiftKey:true}]]){
    await f.menu();assert.ok(f.find('companion-menu'));const event={target:f.host.journal,...fields,preventDefault(){this.defaultPrevented=true;}};
    await f.document.event(name,event);assert.equal(f.find('companion-menu'),undefined,name);assert.equal(event.defaultPrevented,undefined);
  }
  f.api.dispose();
});

test('visible companion claims newly published diary events without waiting for host extension polling', async () => {
  let published = false, claimed = false;
  const f = fixture({ handler: path => path.endsWith('/presence') ? { status: 200, value: { owner: true, pending_event_id: published && !claimed ? 'early-publication' : null, pending_event_state: 'published' } }
    : path.endsWith('/proactive') ? (claimed = true, { status: 200, value: { thread: thread('New diary evidence is available while upload continues.') } }) : null });
  await f.enable();
  published = true;
  const tick = [...f.timers.values()].find(callback => callback.delay === 2500);
  assert.ok(tick, 'the companion owns a heartbeat independent of slow diary and extension reads');
  tick(); await drain();
  assert.equal(claimed, true);
  assert.match(f.find('companion-speech').textContent, /while upload continues/);
  f.api.backgroundContextActions({ surface: 'journal' })[0].run(); await drain();
  assert.equal([...f.timers.values()].some(callback => callback.delay === 2500), false, 'hiding stops the independent heartbeat');
  f.api.backgroundContextActions({ surface: 'journal' })[0].run(); await drain();
  assert.equal([...f.timers.values()].filter(callback => callback.delay === 2500).length, 1, 'showing restarts exactly one heartbeat');
  f.document.visibilityState = 'hidden'; await f.document.event('visibilitychange'); await drain();
  assert.equal([...f.timers.values()].some(callback => callback.delay === 2500), false, 'backgrounding stops new claims');
  f.document.visibilityState = 'visible'; await f.document.event('visibilitychange'); await drain();
  assert.equal([...f.timers.values()].filter(callback => callback.delay === 2500).length, 1);
  f.api.dispose(); assert.equal(f.timers.size, 0);
});

test('early publication acknowledgements and model failures never claim the upload has completed', async t => {
  for (const fails of [false, true]) await t.test(String(fails), async () => {
    const f = fixture({ locale: 'zh', handler: path => path.endsWith('/presence') ? { status: 200, value: { owner: true, pending_event_id: 'publication', pending_event_state: 'published' } }
      : path.endsWith('/proactive') ? (fails ? { status: 503, value: { error: 'CODEX_TIMEOUT' } } : { status: 200, value: { thread: null, diary_updated: true } }) : null });
    await f.enable();
    assert.equal(f.find('companion-sync-status').textContent, '日记更新了。');
    assert.doesNotMatch(f.find('companion-bubbles').textContent, /同步好了/);
    f.api.dispose();
  });
});

test('missing switch is dormant; hide is local and a new page displays the enabled pet',async()=>{
  const storage=new Map(),f=fixture({storage});
  f.api.configure({});await f.api.poll();assert.equal(f.calls.length,0);assert.equal(f.find('companion-root').hidden,true);
  await f.enable();assert.equal(f.find('companion-root').hidden,false);assert.deepEqual(f.api.backgroundContextActions({surface:'sidebar'}),[]);
  f.api.backgroundContextActions({surface:'journal'})[0].run();await drain();assert.equal(f.find('companion-root').hidden,true);assert.equal(storage.size,0);assert.equal(f.calls.at(-1).body.visible,false);
  const g=fixture({storage});await g.enable();assert.equal(g.find('companion-root').hidden,false);f.api.dispose();g.api.dispose();
});

test('conversation consists of nearby bubbles and one send button without explanatory chrome',async()=>{
  const f=fixture();await f.enable();await f.open();assertNoPanelChrome(f);
  assert.equal(f.find('companion-compose').hidden,false);assert.ok(f.find('companion-bubbles').contains(f.find('companion-compose')));
  const composeButtons=f.all().filter(node=>node.tagName==='BUTTON' && f.find('companion-compose').contains(node));
  assert.deepEqual(composeButtons,[f.find('companion-send')]);
  assert.doesNotMatch(f.find('companion-root').textContent,/Codex companion|Click to talk|Drag to move|Context:|Reply|We can think/);
  f.api.dispose();
});

test('outside input dismisses an empty reply without stealing focus or removing its conversation',async()=>{
  const f=fixture({handler:path=>path.startsWith('/api/companion/history')?{status:200,value:{threads:[thread()]}}:null});await f.enable();
  await f.menu();await f.menuItem(companionText('en').history).click();await drain();await f.menuItem('We solved that together.').click();await drain();
  const messages=f.messages(),outside=f.document.createElement('button');outside.focus();
  const event={target:outside,preventDefault(){this.prevented=true;},stopPropagation(){this.stopped=true;}};
  await f.document.event('pointerdown',event);
  assert.equal(f.find('companion-compose').hidden,true);assert.equal(f.document.activeElement,outside);
  assert.deepEqual(f.messages(),messages);assert.equal(event.prevented,undefined);assert.equal(event.stopped,undefined);
  assert.equal(f.calls.filter(call=>call.path.endsWith('/chat')).length,0);
  await f.open();assert.equal(f.find('companion-compose').hidden,false);assert.deepEqual(f.messages(),messages);f.api.dispose();
});

test('outside input retains a draft and companion controls do not dismiss an empty editor',async()=>{
  const f=fixture();await f.enable();await f.open();const input=f.find('companion-input'),outside=f.document.createElement('main');
  for(const target of [input,f.find('companion-send'),f.find('companion-pet'),f.find('companion-transcript')]){
    await f.document.event('pointerdown',{target});assert.equal(f.find('companion-compose').hidden,false);
  }
  input.value='还没写完的草稿';await input.event('input');await f.document.event('pointerdown',{target:outside});
  assert.equal(f.find('companion-compose').hidden,false);assert.equal(input.value,'还没写完的草稿');
  input.value=' \n ';await input.event('input');await f.document.event('pointerdown',{target:outside});assert.equal(f.find('companion-compose').hidden,true);f.api.dispose();
});

test('a late history read cannot reopen an empty editor dismissed by outside input',async()=>{
  const pending=Promise.withResolvers(),f=fixture({handler:path=>path.startsWith('/api/companion/history')?pending.promise:null});await f.enable();
  const opening=f.find('companion-pet').click();await drain();const outside=f.document.createElement('button');outside.focus();await f.document.event('pointerdown',{target:outside});
  pending.resolve({status:200,value:{threads:[],availability:{ready:true}}});await opening;await drain();
  assert.equal(f.find('companion-compose').hidden,true);assert.equal(f.document.activeElement,outside);f.api.dispose();
});

test('presence retains the fixed page-opening time across focus and hide',async()=>{
  const openedAt='2026-11-07T05:00:00.000Z',f=fixture({timeOrigin:Date.parse(openedAt)});await f.enable();await f.view.event('focus');await drain();f.api.backgroundContextActions({surface:'journal'})[0].run();await drain();
  const calls=f.calls.filter(call=>call.path.endsWith('/presence'));assert.equal(calls.length,3);assert.ok(calls.every(call=>call.body.opened_at===openedAt));assert.equal(calls.at(-1).body.visible,false);f.api.dispose();
});

test('starting a drag dismisses the pet menu before movement and keeps the pet reachable',async()=>{
  const f=fixture();await f.enable();await f.menu();assert.ok(f.find('companion-menu'));
  const pet=f.find('companion-pet'),down=await pet.event('pointerdown',{pointerId:1,clientX:20,clientY:30,button:0});assert.equal(down.stopped,true);assert.equal(f.find('companion-menu'),undefined,'menu closes on drag admission');
  await pet.event('pointermove',{pointerId:1,clientX:-2000,clientY:3000});await pet.event('pointerup',{pointerId:1});await pet.click();assert.equal(f.find('companion-compose').hidden,true);
  const position=JSON.parse([...f.storage.values()][0]);assert.ok(position.x>=0 && position.y>=0 && position.y<=650-100);
  await f.resize(390,300);assert.ok(Number.parseFloat(f.find('companion-anchor').style.top)<=200);
  const clamped=clampPosition({x:-100,y:Infinity},390,300);assert.ok(Number.isFinite(clamped.x)&&Number.isFinite(clamped.y)&&clamped.x>=0&&clamped.y>=0);f.api.dispose();
});

test('glass blank dragging captures the frame, persists placement and consumes only its own pointer click',async()=>{
  const storage=new Map(),f=fixture({storage});await f.enable();await f.menu();const root=f.find('companion-root'),glass=f.find('companion-frost'),anchor=f.find('companion-anchor');
  const before={left:anchor.style.left,top:anchor.style.top};
  const down=await root.event('pointerdown',{target:glass,pointerId:11,button:0,clientX:400,clientY:400});
  assert.equal(down.stopped,true);assert.equal(down.defaultPrevented,true);assert.equal(root.capture,11);assert.equal(f.find('companion-menu'),undefined);
  await root.event('pointermove',{pointerId:11,clientX:370,clientY:375});assert.equal(root.dataset.dragging,'true');
  await root.event('pointerup',{pointerId:11});assert.equal(root.capture,null);assert.equal(root.dataset.dragging,undefined);assert.notDeepEqual({left:anchor.style.left,top:anchor.style.top},before);assert.equal(storage.size,1);
  const click=await root.event('click',{pointerId:11,detail:1});assert.equal(click.defaultPrevented,true);assert.equal(f.find('companion-compose').hidden,true);
  const restored=fixture({storage});await restored.enable();assert.deepEqual({left:restored.find('companion-anchor').style.left,top:restored.find('companion-anchor').style.top},before,'a new opening recomputes boundary clearance instead of forcing the old drag point');assert.equal(storage.size,1);
  await f.find('companion-pet').event('click',{detail:1,pointerId:12});await drain();assert.equal(f.find('companion-compose').hidden,false,'a subsequent click still opens the editor');f.api.dispose();restored.api.dispose();
});

test('message text and controls retain native pointer defaults while blank areas admit dragging',async()=>{
  const saved={...thread(),messages:[{id:ids(60),role:'user',text:'Selectable user words'},assistant('Selectable assistant words')]};
  const f=fixture({handler:path=>path.startsWith('/api/companion/history')?{status:200,value:{threads:[saved]}}:null});await f.enable();await f.menu();await f.menuItem(companionText('en').history).click();await drain();await f.menuItem('Selectable user words').click();await drain();
  const root=f.find('companion-root'),anchor=f.find('companion-anchor'),before={left:anchor.style.left,top:anchor.style.top};
  const user=f.find('companion-user-bubble').children[0],speech=f.find('companion-speech-text');assert.equal(user.tagName,'SPAN');assert.equal(speech.tagName,'SPAN');
  for(const target of [user,speech,f.find('companion-input'),f.find('companion-send')]){
    const event=await root.event('pointerdown',{target,pointerId:15,button:0,clientX:100,clientY:100});
    assert.equal(event.stopped,true);assert.equal(event.defaultPrevented,undefined);assert.equal(root.capture,undefined);
    await root.event('pointermove',{pointerId:15,clientX:150,clientY:150});await root.event('pointerup',{pointerId:15});assert.deepEqual({left:anchor.style.left,top:anchor.style.top},before);
  }
  await root.event('keydown',{key:'Escape'});f.view.getSelection=()=>({isCollapsed:false,anchorNode:speech});await speech.click();await drain();assert.equal(f.find('companion-compose').hidden,true,'selecting assistant words does not open a reply');
  f.view.getSelection=()=>({isCollapsed:true});await speech.click();await drain();assert.equal(f.find('companion-compose').hidden,false,'a text click still opens the reply');f.api.dispose();
});

test('pointer speech clicks allow word selection and native copy menus before opening the editor',async()=>{
  const f=fixture({handler:path=>path.endsWith('/presence')?{status:200,value:{owner:true,pending_event_id:'click-seed'}}:path.endsWith('/proactive')?{status:200,value:{thread:thread('Select a word before replying.')}}:null});await f.enable();
  const speech=f.find('companion-speech-text');await speech.event('click',{detail:1});assert.equal(f.find('companion-compose').hidden,true);
  await speech.event('click',{detail:2});assert.equal([...f.timers.values()].some(callback=>callback.delay===350),false,'second click cancels deferred opening');
  f.view.getSelection=()=>({isCollapsed:false,anchorNode:speech});const copy=await speech.event('contextmenu');assert.equal(copy.defaultPrevented,undefined);assert.equal(f.find('companion-menu'),undefined);
  f.view.getSelection=()=>({isCollapsed:true});await speech.event('click',{detail:1});const timer=[...f.timers.values()].find(callback=>callback.delay===350);timer();await drain();assert.equal(f.find('companion-compose').hidden,false,'a single click still opens after its selection window');f.api.dispose();
});

test('outside input and hiding cancel deferred reply opening',async()=>{
  for(const action of ['outside','hide']){
    const f=fixture({handler:path=>path.endsWith('/presence')?{status:200,value:{owner:true,pending_event_id:'cancel-seed'}}:path.endsWith('/proactive')?{status:200,value:{thread:thread()}}:null});await f.enable();await f.find('companion-speech-text').event('click',{detail:1});
    if(action==='outside')await f.document.event('pointerdown',{target:f.host.journal});else f.api.backgroundContextActions({surface:'journal'})[0].run();
    assert.equal([...f.timers.values()].some(callback=>callback.delay===350),false,action);assert.equal(f.find('companion-compose').hidden,true);f.api.dispose();
  }
});

test('blank-column wheels scroll chat in pixel, line and page units without passing to the diary',async()=>{
  const f=fixture();await f.enable();await f.open();const root=f.find('companion-root'),glass=f.find('companion-frost'),column=f.find('companion-bubbles'),input=f.find('companion-input');
  column.getBoundingClientRect=()=>({left:100,right:300,top:100,bottom:228});column.scrollTop=40;column.clientHeight=128;
  f.view.getComputedStyle=()=>({lineHeight:'23px'});input.focus();
  for(const [mode,delta,expected]of [[0,30,70],[1,2,116],[2,1,244]]){
    const event=await root.event('wheel',{target:glass,clientX:110,clientY:110,deltaMode:mode,deltaY:delta});assert.equal(column.scrollTop,expected);assert.equal(event.defaultPrevented,true);assert.equal(event.stopped,true);
  }
  assert.equal(f.document.activeElement,column,'reading clears native editor handles');
  const zoom=await root.event('wheel',{target:glass,clientX:110,clientY:110,deltaY:30,ctrlKey:true});assert.equal(zoom.defaultPrevented,undefined);assert.equal(column.scrollTop,244,'browser zoom is not converted to chat scrolling');
  const outside=await root.event('wheel',{target:glass,clientX:50,clientY:50,deltaY:80});assert.equal(column.scrollTop,244);assert.equal(outside.defaultPrevented,true);f.api.dispose();
});

test('active frame capture is released on cancellation, hide, disable, blur and disposal',async()=>{
  for(const action of ['cancel','hide','disable','blur','dispose']){
    const f=fixture();await f.enable();const root=f.find('companion-root');
    await root.event('pointerdown',{target:f.find('companion-frost'),pointerId:19,button:0,clientX:300,clientY:300});await root.event('pointermove',{pointerId:19,clientX:270,clientY:270});
    if(action==='cancel')await root.event('pointercancel',{pointerId:19});else if(action==='hide')f.api.backgroundContextActions({surface:'journal'})[0].run();else if(action==='disable')f.api.configure({companionEnabled:false});else if(action==='blur'){f.focus=false;await f.view.event('blur');}else f.api.dispose();
    assert.equal(root.capture,null,action);assert.equal(root.dataset.dragging,undefined,action);f.api.dispose();
  }
});

test('menu dismisses on pointer cancellation, outside input, resize and hiding',async()=>{
  const f=fixture();await f.enable();await f.menu();await f.find('companion-pet').event('pointercancel',{pointerId:1});assert.equal(Boolean(f.find('companion-menu')),false,'pointer cancellation closes the menu even without a captured drag');
  await f.menu();await f.document.event('pointerdown',{target:f.host.journal});assert.equal(f.find('companion-menu'),undefined);
  await f.menu();await f.resize(500,400);assert.equal(f.find('companion-menu'),undefined);
  await f.menu();f.api.backgroundContextActions({surface:'journal'})[0].run();assert.equal(f.find('companion-menu'),undefined);f.api.dispose();
});

test('one sync event yields plain assistant text and clicking the pet adds a reply bubble',async()=>{
  const literal='<img src=x onerror=alert(1)> A finished result',f=fixture({handler:path=>path.endsWith('/presence')?{status:200,value:{owner:true,pending_event_id:'sync-event'}}:path.endsWith('/proactive')?{status:200,value:{thread:thread(literal)}}:path.includes('thread_id=')?{status:200,value:{threads:[thread(literal)]}}:null});
  await f.enable();await f.api.poll();assert.equal(f.calls.filter(call=>call.path.endsWith('/proactive')).length,1);assert.equal(f.find('companion-speech').textContent,literal);assert.equal(f.find('companion-root').dataset.emotion,'happy');assertNoPanelChrome(f);
  await f.open();assert.equal(f.find('companion-compose').hidden,false);assert.equal(f.find('companion-speech').textContent,literal);assert.equal(f.all().some(node=>node.tagName==='IMG'),false);f.api.dispose();
});

test('a visible companion can claim synchronization speech without window focus', async t => {
  const pending = Promise.withResolvers();
  let modelSignal;
  const f = fixture({ handler(path, body, options) {
    if (path.endsWith('/presence')) return { status: 200, value: { owner: true, pending_event_id: 'visible-sync' } };
    if (path.endsWith('/proactive')) { modelSignal = options.signal; return pending.promise; }
  } });
  t.after(() => f.api.dispose());
  f.focus = false;
  await f.enable();
  assert.ok(modelSignal, 'a visible page claims speech even when another window has focus');

  f.focus = true;
  await f.view.event('focus');
  f.focus = false;
  await f.view.event('blur');
  assert.equal(modelSignal.aborted, false);
  assert.equal(f.calls.some(call => call.path.endsWith('/presence') && !call.body.visible), false);

  pending.resolve({ status: 200, value: { thread: thread('Synchronization finished while another window had focus.') } });
  await drain();
  assert.equal(f.calls.filter(call => call.path.endsWith('/proactive')).length, 1);
  assert.equal(f.find('companion-speech').textContent, 'Synchronization finished while another window had focus.');
});

test('a completed sync still displays a confirmation when the project remark is unavailable', async t => {
  const f = fixture({ locale: 'zh', handler: path => {
    if (path.endsWith('/presence')) return { status: 200, value: { owner: true, pending_event_id: 'empty-diary-sync' } };
    if (path.endsWith('/proactive')) return { status: 200, value: { thread: null, sync_completed: true } };
    if (path.endsWith('/history')) return { status: 200, value: { threads: [], availability: { ready: false } } };
    return null;
  } });
  t.after(() => f.api.dispose());
  await f.enable();
  assert.equal(f.find('companion-sync-status').hidden, false);
  assert.equal(f.find('companion-sync-status').textContent, '日记同步好了。');
  assert.equal(f.calls.filter(call => call.path.endsWith('/proactive')).length, 1);
});

test('a backgrounded document pauses new claims and preserves in-flight synchronization speech for return', async t => {
  const pending = Promise.withResolvers();
  let modelSignal;
  const f = fixture({ handler(path, body, options) {
    if (path.endsWith('/presence')) return { status: 200, value: { owner: true, pending_event_id: 'sync-before-hidden' } };
    if (path.endsWith('/proactive')) { modelSignal = options.signal; return pending.promise; }
  } });
  t.after(() => f.api.dispose());
  await f.enable();
  assert.ok(modelSignal);

  f.document.visibilityState = 'hidden';
  await f.document.event('visibilitychange');
  assert.equal(modelSignal.aborted, false);
  const paused = f.calls.filter(call => call.path.endsWith('/presence')).at(-1).body;
  assert.equal(paused.visible, false);
  assert.equal(paused.paused, true);
  pending.resolve({ status: 200, value: { thread: thread('Speech that arrived after hiding.') } });
  await f.api.poll();
  await drain();
  assert.equal(f.calls.filter(call => call.path.endsWith('/proactive')).length, 1);
  assert.equal(f.find('companion-speech').textContent, 'Speech that arrived after hiding.');
});

test('an empty reply editor does not suppress a later sync remark; another owner still cannot claim it',async()=>{
  for(const owner of [true,false]){
    let synced=false;
    const f=fixture({handler:path=>path.endsWith('/presence')?{status:200,value:{owner,pending_event_id:synced?'later-sync':null}}:path.endsWith('/proactive')?{status:200,value:{thread:thread('A remark after synchronization.')}}:null});
    await f.enable();await f.open();synced=true;await f.view.event('focus');await drain();
    assert.equal(f.calls.filter(call=>call.path.endsWith('/presence')).at(-1).body.chatting,false);
    assert.equal(f.calls.filter(call=>call.path.endsWith('/proactive')).length,owner?1:0);
    if(owner)assert.equal(f.find('companion-speech').textContent,'A remark after synchronization.');
    assert.equal(f.find('companion-compose').hidden,false);f.api.dispose();
  }
});

test('clicking the pet during proactive generation keeps its answer and the empty editor',async()=>{
  const pending=Promise.withResolvers();let signal,claimed=false;
  const f=fixture({handler:(path,body,options)=>{
    if(path.endsWith('/presence'))return {status:200,value:{owner:true,pending_event_id:claimed?null:'in-flight-sync'}};
    if(path.endsWith('/proactive')){claimed=true;signal=options.signal;return pending.promise;}
    return null;
  }});
  await f.enable();assert.ok(signal);await f.open();assert.equal(signal.aborted,false);
  assert.equal(f.find('companion-thinking').hidden,false);assert.equal(f.find('companion-compose').hidden,false);
  assert.equal(f.calls.filter(call=>call.path.endsWith('/presence')).at(-1).body.chatting,false);
  pending.resolve({status:200,value:{thread:thread('The completed proactive answer.')}});await drain();
  assert.equal(f.find('companion-speech').textContent,'The completed proactive answer.');
  assert.equal(f.calls.filter(call=>call.path.endsWith('/proactive')).length,1);f.api.dispose();
});

test('opening the menu defers new sync remarks without cancelling one already in progress', async t => {
  const pending = Promise.withResolvers();
  let eventId = 'first-sync';
  const f = fixture({ handler(path, body) {
    if (path.endsWith('/presence')) {
      if (body.cancel_proactive ?? body.chatting) pending.resolve({ status: 409, value: { error: 'TASK_INTERRUPTED' } });
      return { status: 200, value: { owner: true, pending_event_id: eventId } };
    }
    if (path.endsWith('/proactive')) return pending.promise;
  } });
  t.after(() => f.api.dispose());
  await f.enable();
  assert.equal(f.find('companion-thinking').hidden, false);

  eventId = 'second-sync';
  await f.menu();
  const presence = f.calls.filter(call => call.path.endsWith('/presence')).at(-1).body;
  assert.equal(presence.chatting, true);
  assert.equal(presence.cancel_proactive, false);
  assert.equal(f.find('companion-thinking').hidden, false);
  assert.equal(f.menuItem(companionText('en').say).disabled, true);

  pending.resolve({ status: 200, value: { thread: thread('The active remark finished.') } });
  await drain();
  await f.view.event('focus');
  await drain();
  assert.equal(f.calls.filter(call => call.path.endsWith('/proactive')).length, 1);
  assert.equal(f.find('companion-speech').textContent, 'The active remark finished.');
  assert.equal(f.menuItem(companionText('en').say).disabled, false);
});

test('blank glass clicks close only an empty editor while dragging and drafts remain intact',async()=>{
  const f=fixture();await f.enable();const root=f.find('companion-root'),glass=f.find('companion-frost');
  await f.open();await root.event('click',{target:glass,detail:1,pointerId:20});assert.equal(f.find('companion-compose').hidden,true);
  await f.open();await root.event('pointerdown',{target:glass,pointerId:21,button:0,clientX:100,clientY:100});
  await root.event('pointermove',{pointerId:21,clientX:130,clientY:125});await root.event('pointerup',{pointerId:21});
  await root.event('click',{target:root,pointerId:21,detail:1});assert.equal(f.find('companion-compose').hidden,false);
  const input=f.find('companion-input');input.value='Keep this draft';await input.event('input');
  await root.event('click',{target:glass,detail:1,pointerId:22});assert.equal(f.find('companion-compose').hidden,false);assert.equal(input.value,'Keep this draft');f.api.dispose();
});

test('typing while presence is in flight sends the latest draft state after that heartbeat',async()=>{
  const pending=Promise.withResolvers();let delay=false;
  const f=fixture({handler:path=>path.endsWith('/presence')&&delay?pending.promise:null});await f.enable();await f.open();
  delay=true;const polling=f.view.event('focus');await drain();
  const input=f.find('companion-input');input.value='A draft in progress';await input.event('input');
  delay=false;pending.resolve({status:200,value:{owner:true,pending_event_id:'deferred-sync'}});await polling;await drain();
  assert.equal(f.calls.filter(call=>call.path.endsWith('/presence')).at(-1).body.chatting,true);
  assert.equal(f.calls.filter(call=>call.path.endsWith('/presence')).at(-1).body.cancel_proactive,true);
  assert.equal(f.calls.filter(call=>call.path.endsWith('/proactive')).length,0);
  input.value='';await input.event('input');await drain();
  assert.equal(f.calls.filter(call=>call.path.endsWith('/presence')).at(-1).body.chatting,false);f.api.dispose();
});

test('a draft cancels in-flight automatic speech without displaying its late answer',async()=>{
  const pending=Promise.withResolvers();let signal,claimed=false;
  const f=fixture({handler:(path,body,options)=>{
    if(path.endsWith('/presence'))return {status:200,value:{owner:true,pending_event_id:claimed?null:'draft-sync'}};
    if(path.endsWith('/proactive')){claimed=true;signal=options.signal;return pending.promise;}
    return null;
  }});await f.enable();await f.open();
  const input=f.find('companion-input');input.value='My own question';await input.event('input');await drain();assert.equal(signal.aborted,true);
  pending.resolve({status:200,value:{thread:thread('Discard this late answer.')}});await drain();
  assert.equal(input.value,'My own question');assert.equal(f.find('companion-speech'),undefined);
  assert.equal(f.calls.filter(call=>call.path.endsWith('/presence')).at(-1).body.chatting,true);f.api.dispose();
});

test('sending retains earlier conversational bubbles alongside the new user and assistant turn',async()=>{
  let finish,signal;const waiting=new Promise(resolve=>{finish=resolve;});
  const f=fixture({handler:(path,body,options)=>{if(path.endsWith('/chat')){signal=options.signal;return waiting;}return null;}});await f.enable();await f.open();const input=f.find('companion-input');input.value='I am stuck';await input.event('input');const pending=f.find('companion-send').click();await drain();
  assert.equal(signal.aborted,false);assert.equal(f.find('companion-thinking').hidden,false);assert.match(f.find('companion-user-bubble').textContent,/I am stuck/);assert.equal(f.find('companion-user-bubble').hidden,false);assert.equal(f.find('companion-compose').hidden,true,'pending text is shown once in the outgoing bubble');
  const send=f.calls.find(call=>call.path.endsWith('/chat'));finish({status:200,value:{thread:{...thread(),id:send.body.thread_id,messages:[{...assistant('An old turn'),id:ids(54)},{id:send.body.request_id,role:'user',text:'I am stuck'}, {...assistant('We can work through it together.'),id:ids(56),reply_to:send.body.request_id}]}}});await pending;await drain();
  assert.equal(input.value,'');assert.equal(f.find('companion-speech').textContent,'We can work through it together.');assert.match(f.find('companion-bubbles').textContent,/An old turn/);assert.doesNotMatch(f.find('companion-bubbles').textContent,/A published result/);assertNoPanelChrome(f);f.api.dispose();
});

test('failed questions remain visible and retry preserves request and thread identity',async()=>{
  let attempts=0,failedThread,failedRequest;const f=fixture({handler:(path,body)=>{if(path.endsWith('/chat')){failedThread=body.thread_id;failedRequest=body.request_id;if(++attempts===1)return {status:503,value:{error:'MODEL_UNAVAILABLE',category:'model_unavailable',thread_id:body.thread_id}};return {status:200,value:{thread:{...thread('We can face this together.'),id:body.thread_id,messages:[{id:body.request_id,request_id:body.request_id,role:'user',text:body.text},assistant('We can face this together.')]}}};}if(path.includes('thread_id='))return {status:200,value:{threads:[{...thread(),id:failedThread,messages:[{id:failedRequest,request_id:failedRequest,role:'user',text:'I am stuck'}]}]}};return null;}});
  await f.enable();await f.open();const input=f.find('companion-input');input.value='I am stuck';await input.event('input');await f.find('companion-send').click();assert.equal(f.messages().filter(node=>node.dataset.messageId===failedRequest).length,1,'the saved pending question is not duplicated on failure');assert.equal(f.find('companion-compose').hidden,false);assert.match(f.find('companion-speech').textContent,new RegExp(companionText('en').modelUnavailable.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')));assert.equal(input.value,'I am stuck');
  await f.find('companion-send').click();const sends=f.calls.filter(call=>call.path.endsWith('/chat'));assert.equal(sends.length,2);assert.equal(sends[0].body.thread_id,sends[0].body.request_id);assert.equal(sends[0].body.request_id,sends[1].body.request_id);assert.equal(sends[0].body.thread_id,sends[1].body.thread_id);assert.equal(input.value,'');assert.match(f.find('companion-speech').textContent,/face this together/);f.api.dispose();
});

test('history pagination, switching and new conversations live entirely in the pet menu',async()=>{
  const current=thread(),earlier={...thread('Earlier result'),id:ids(21),project_name:'Earlier project'};
  const f=fixture({handler:(path,body)=>{if(path.startsWith('/api/companion/history'))return {status:200,value:{threads:[path.includes('before=') || path.includes(earlier.id)?earlier:current],has_more:!path.includes('before=')&&!path.includes('thread_id='),before:'cursor-1'}};if(path.endsWith('/chat'))return {status:200,value:{thread:{...earlier,id:body.thread_id},handoff_to_codex:true}};return null;}});
  await f.enable();await f.menu();assert.ok(f.menuItem(companionText('en').talk));assert.ok(f.menuItem(companionText('en').newChat));await f.menuItem(companionText('en').history).click();await drain();assert.ok(f.menuItem(current.messages[0].text));assert.ok(f.menuItem(companionText('en').back));assert.ok(f.menuItem(companionText('en').older));await f.menuItem(companionText('en').older).click();await drain();assert.ok(f.calls.some(call=>call.path.includes('before=cursor-1')));await f.menuItem(earlier.messages[0].text).click();await drain();
  assert.equal(f.find('companion-menu'),undefined);assert.equal(f.find('companion-compose').hidden,false);assert.equal(f.find('companion-speech').textContent,'Earlier result');assertNoPanelChrome(f);
  const input=f.find('companion-input');input.value='Please write the code';await input.event('input');await f.find('companion-send').click();assert.equal(f.calls.find(call=>call.path.endsWith('/chat')).body.thread_id,earlier.id);
  await f.menu();await f.menuItem(companionText('en').newChat).click();await drain();assert.equal(f.find('companion-compose').hidden,false);assert.equal(input.value,'');assert.doesNotMatch(f.find('companion-bubbles').textContent,/Earlier result/);f.api.dispose();
});

test('Escape dismisses the menu before closing the reply bubble',async()=>{
  const f=fixture();await f.enable();await f.open();await f.menu();await f.find('companion-root').event('keydown',{key:'Escape'});assert.equal(f.find('companion-menu'),undefined);assert.equal(f.find('companion-compose').hidden,false);await f.find('companion-root').event('keydown',{key:'Escape'});assert.equal(f.find('companion-compose').hidden,true);f.api.dispose();
});

test('history opens all turns in one continuous transcript without previous or next reply controls',async()=>{
  const history={...thread(),messages:[{id:ids(60),role:'user',text:'First question'},{...assistant('First answer'),id:ids(61),reply_to:ids(60)},{id:ids(62),role:'user',text:'Latest question'},{...assistant('Latest answer'),id:ids(63),reply_to:ids(62)}]};
  const f=fixture({handler:path=>path.startsWith('/api/companion/history')?{status:200,value:{threads:[history]}}:null});await f.enable();await f.menu();await f.menuItem(companionText('en').history).click();await drain();await f.menuItem('First question').click();await drain();assert.equal(f.find('companion-speech').textContent,'Latest answer');assert.equal(f.find('companion-user-bubble').textContent,'Latest question');
  assert.equal(f.find('companion-transcript').getAttribute('role'),'log');assert.deepEqual(f.messages().map(node=>node.textContent),history.messages.map(message=>message.text));
  assert.deepEqual(f.messages().map(node=>node.dataset.messageId),history.messages.map(message=>message.id));assert.deepEqual(f.messages().map(node=>node.dataset.role),history.messages.map(message=>message.role));
  await f.menu();assert.equal(f.menuItem('Previous reply'),undefined);assert.equal(f.menuItem('Next reply'),undefined);assert.equal(f.find('companion-compose').hidden,false);assertNoPanelChrome(f);f.api.dispose();
});

test('three continued replies retain every keyed message through polling and scrolling back',async()=>{
  let saved={...thread(),messages:[{id:ids(100),role:'user',text:'Original question'},{...assistant('Original answer'),id:ids(101),reply_to:ids(100)}]},replies=0;
  const f=fixture({handler:(path,body)=>{
    if(path.startsWith('/api/companion/history'))return {status:200,value:{threads:[saved],availability:{ready:true}}};
    if(path.endsWith('/chat')){
      const replyId=ids(110+(++replies));saved={...saved,updated_at:`2026-11-07T05:0${replies}:00Z`,messages:[...saved.messages,{id:body.request_id,request_id:body.request_id,role:'user',text:body.text,reply_to:saved.messages.at(-1).id},{...assistant(`Continued answer ${replies}`),id:replyId,reply_to:body.request_id,request_id:body.request_id}]};
      return {status:200,value:{thread:saved}};
    }
    return null;
  }});
  await f.enable();await f.menu();await f.menuItem(companionText('en').history).click();await drain();await f.menuItem('Original question').click();await drain();
  const stable=new Map(f.messages().map(node=>[node.dataset.messageId,node]));
  for(let step=1;step<=3;step++){
    const input=f.find('companion-input');input.value=`Continued question ${step}`;await input.event('input');await f.find('companion-send').click();await drain();
    assert.equal(f.messages().length,2+step*2);assert.deepEqual(f.messages().map(node=>node.textContent),saved.messages.map(message=>message.text));
    for(const node of f.messages()){if(stable.has(node.dataset.messageId))assert.equal(node,stable.get(node.dataset.messageId),'appending a reply preserves earlier DOM nodes');stable.set(node.dataset.messageId,node);}
  }
  const column=f.find('companion-bubbles');column.scrollHeight=1500;column.clientHeight=f.find('companion-pet').getBoundingClientRect().height;column.scrollTop=0;
  const wheel=await column.event('wheel',{deltaY:-120});assert.equal(wheel.stopped,true);assert.equal(wheel.defaultPrevented,undefined);
  await f.view.event('focus');await drain();f.api.refresh();await drain();
  assert.equal(column.scrollTop,0,'polling does not drag a reader away from earlier turns');assert.equal(f.messages().length,8);
  assert.deepEqual(f.messages().map(node=>node.dataset.messageId),saved.messages.map(message=>message.id));for(const node of f.messages())assert.equal(node,stable.get(node.dataset.messageId));
  assert.equal(new Set(f.calls.filter(call=>call.path.endsWith('/chat')).map(call=>call.body.thread_id)).size,1);assertNoPanelChrome(f);f.api.dispose();
});

test('failed continuation and explicit retry append state without losing history or duplicating the user message',async()=>{
  const baseMessages=Array.from({length:3},(_,index)=>[{id:ids(200+index*2),role:'user',text:`Saved question ${index+1}`},{...assistant(`Saved answer ${index+1}`),id:ids(201+index*2),reply_to:ids(200+index*2)}]).flat();
  let saved={...thread(),messages:baseMessages},attempts=0;const first=Promise.withResolvers(),second=Promise.withResolvers();
  const f=fixture({handler:(path,body)=>{
    if(path.startsWith('/api/companion/history'))return {status:200,value:{threads:[saved],availability:{ready:true}}};
    if(path.endsWith('/chat')){
      attempts++;if(!saved.messages.some(message=>message.id===body.request_id))saved={...saved,messages:[...saved.messages,{id:body.request_id,request_id:body.request_id,role:'user',text:body.text,reply_to:saved.messages.at(-1).id}]};
      return attempts===1?first.promise:second.promise;
    }
    return null;
  }});
  await f.enable();await f.menu();await f.menuItem(companionText('en').history).click();await drain();await f.menuItem('Saved question 1').click();await drain();
  const stable=new Map(f.messages().map(node=>[node.dataset.messageId,node])),input=f.find('companion-input');input.value='A fourth question';await input.event('input');
  const pending=f.find('companion-send').click();await drain();const initial=f.calls.find(call=>call.path.endsWith('/chat')),pendingNode=f.messages().find(node=>node.dataset.messageId===initial.body.request_id);
  assert.ok(pendingNode);assert.equal(f.messages().length,7);assert.equal(f.find('companion-thinking').hidden,false);assert.equal(f.find('companion-compose').hidden,true);
  for(const [id,node]of stable)assert.equal(f.messages().find(value=>value.dataset.messageId===id),node);
  first.resolve({status:503,value:{error:'CODEX_TIMEOUT',category:'transient',thread_id:saved.id}});await pending;await drain();
  assert.equal(input.value,'A fourth question');assert.equal(f.find('companion-compose').hidden,false);assert.equal(f.find('companion-error').hidden,false);assert.equal(f.find('companion-error').textContent,companionText('en').timeout);
  assert.equal(f.messages().length,7);assert.equal(f.messages().find(node=>node.dataset.messageId===initial.body.request_id),pendingNode,'saving the pending user promotes its existing node');
  assert.deepEqual(f.messages().slice(0,6).map(node=>node.textContent),baseMessages.map(message=>message.text));
  const retrying=f.find('companion-send').click();await drain();const sends=f.calls.filter(call=>call.path.endsWith('/chat'));assert.equal(sends.length,2);assert.deepEqual(sends[0].body,sends[1].body);
  assert.equal(f.messages().length,7);assert.equal(f.messages().filter(node=>node.dataset.messageId===initial.body.request_id).length,1);assert.equal(f.find('companion-thinking').hidden,false);assert.equal(f.find('companion-error').hidden,true);
  saved={...saved,messages:[...saved.messages,{...assistant('Recovered fourth answer'),id:ids(206),request_id:initial.body.request_id,reply_to:initial.body.request_id}]};second.resolve({status:200,value:{thread:saved}});await retrying;await drain();
  assert.equal(input.value,'');assert.equal(f.messages().length,8);assert.equal(new Set(f.messages().map(node=>node.dataset.messageId)).size,8);assert.equal(f.messages().find(node=>node.dataset.messageId===initial.body.request_id),pendingNode);
  for(const [id,node]of stable)assert.equal(f.messages().find(value=>value.dataset.messageId===id),node);assert.equal(f.find('companion-error').hidden,true);assertNoPanelChrome(f);f.api.dispose();
});

test('keyboard context menus retain focus navigation without adding visible controls',async()=>{
  const f=fixture();await f.enable();await f.find('companion-pet').event('keydown',{key:'F10',shiftKey:true});
  const menu=f.find('companion-menu');assert.ok(menu);const items=f.all().filter(node=>node.getAttribute('role')?.startsWith('menuitem'));assert.ok(items.length>=4);assert.equal(f.document.activeElement,items[0]);
  await menu.event('keydown',{key:'ArrowDown'});assert.equal(f.document.activeElement,items[1]);await menu.event('keydown',{key:'Escape'});assert.equal(f.find('companion-menu'),undefined);assert.equal(f.document.activeElement,f.find('companion-pet'));assertNoPanelChrome(f);f.api.dispose();
});

test('hiding aborts and discards late model output and disposal removes listeners',async()=>{
  let complete,modelSignal;const pending=new Promise(resolve=>{complete=resolve;});const f=fixture({handler:async(path,body,options)=>{if(path.endsWith('/presence'))return {status:200,value:{owner:true,pending_event_id:'sync-event'}};if(path.endsWith('/proactive')){modelSignal=options.signal;return pending;}return null;}});
  await f.enable();assert.ok(modelSignal);await f.view.event('focus');await drain();assert.equal(f.calls.filter(call=>call.path.endsWith('/presence')).length,2);assert.equal(f.calls.filter(call=>call.path.endsWith('/proactive')).length,1);
  f.api.backgroundContextActions({surface:'journal'})[0].run();assert.equal(modelSignal.aborted,true);complete({status:200,value:{thread:thread('Late response')}});await drain();assert.equal(f.find('companion-root').hidden,true);assert.doesNotMatch(f.find('companion-bubbles').textContent,/Late response/);assert.ok(f.listeners()>0);f.api.dispose();assert.equal(f.listeners(),0);assert.equal(f.find('companion-root'),undefined);assert.equal(f.timers.size,0);
});

test('read-only pages retain local visibility actions and never send mutations',async()=>{
  const f=fixture({writable:false});await f.enable();await f.open();assert.equal(f.find('companion-send').disabled,true);assert.equal(f.api.backgroundContextActions({surface:'journal'}).length,2);assert.equal(f.calls.some(call=>call.options.method==='POST'),false);assertNoPanelChrome(f);f.api.dispose();
});

const characterCatalogue = selected => ({ selected, writable: true, characters: ['gpt','deepseek','claude'].map(id => ({ id, name:{en:id,zh:id},sprite:`/extensions/companion/characters/${id}/character.png` })) });

test('both companion context menus offer character previews and Apply saves without losing a draft', async()=>{
  let saved='gpt';
  const f=fixture({handler:(path,body)=>path.endsWith('/characters')?{status:200,value:characterCatalogue(body ? saved=body.id : saved)}:null});
  await f.enable(); await f.open(); f.find('companion-input').value='Keep this draft'; await f.find('companion-input').event('input');
  assert.ok(f.api.backgroundContextActions({surface:'journal'}).some(item=>item.label===companionText('en').characters));
  await f.menu(); await f.menuItem(companionText('en').characters).click(); await drain();
  assert.equal(f.find('companion-menu'),undefined); assert.equal(f.find('companion-character-dialog').getAttribute('aria-modal'),'true');
  const options=f.all().filter(node=>node.classList.contains('companion-character-option')); assert.equal(options.length,3);
  await options.find(node=>node.dataset.character==='deepseek').click(); assert.equal(saved,'gpt','preview choice is not persisted until Apply');
  await f.find('companion-character-apply').click(); await drain();
  assert.equal(saved,'deepseek');assert.equal(f.find('companion-root').dataset.character,'deepseek');assert.equal(f.find('companion-character-dialog'),undefined);
  assert.equal(f.find('companion-input').value,'Keep this draft');
  f.api.configure({companionEnabled:true,companionCharacter:'gpt'});assert.equal(f.find('companion-root').dataset.character,'deepseek','unchanged stale host preferences cannot undo a successful selection');
  assert.equal(f.calls.filter(call=>call.path.endsWith('/characters')&&call.body).length,1);f.api.dispose();
});

test('a failed character save keeps the current sprite and offers retry, while Escape cancels a preview',async()=>{
  let attempts=0;
  const f=fixture({handler:(path,body)=>path.endsWith('/characters')?body&&++attempts===1?{status:503,value:{error:'COMPANION_UNAVAILABLE'}}:{status:200,value:characterCatalogue(body?.id||'gpt')}:null});
  await f.enable();await f.menu();await f.menuItem(companionText('en').characters).click();await drain();
  await f.all().find(node=>node.classList.contains('companion-character-option')&&node.dataset.character==='claude').click();
  await f.find('companion-character-apply').click();await drain();assert.equal(f.find('companion-root').dataset.character,'gpt');assert.equal(f.find('companion-character-status').textContent,companionText('en').characterSaveFailed);
  await f.find('companion-character-apply').click();await drain();assert.equal(f.find('companion-root').dataset.character,'claude');
  await f.menu();await f.menuItem(companionText('en').characters).click();await drain();
  await f.all().find(node=>node.classList.contains('companion-character-option')&&node.dataset.character==='gpt').click();
  await f.find('companion-character-overlay').event('keydown',{key:'Escape'});assert.equal(f.find('companion-character-dialog'),undefined);assert.equal(f.find('companion-root').dataset.character,'claude');f.api.dispose();
});

test('saved character changes follow host preferences and read-only previews never mutate settings',async()=>{
  const f=fixture({writable:false,handler:path=>path.endsWith('/characters')?{status:200,value:{...characterCatalogue('claude'),writable:false}}:null});
  f.api.configure({companionEnabled:true,companionCharacter:'claude'});await drain();assert.equal(f.find('companion-root').dataset.character,'claude');
  f.api.configure({companionEnabled:true,companionCharacter:'deepseek'});await drain();assert.equal(f.find('companion-root').dataset.character,'deepseek');
  await f.menu();await f.menuItem(companionText('en').characters).click();await drain();
  assert.equal(f.find('companion-character-apply').hidden,true);assert.equal(f.all().filter(node=>node.classList.contains('companion-character-option')).every(node=>node.disabled),true);
  assert.equal(f.calls.some(call=>call.options.method==='POST'),false);f.api.dispose();assert.equal(f.timers.size,0);
});

test('a saved but uninstalled character highlights the effective fallback without rewriting its preference',async()=>{
  const f=fixture({handler:path=>path.endsWith('/characters')?{status:200,value:characterCatalogue('gpt')}:null});
  f.api.configure({companionEnabled:true,companionCharacter:'not-installed'});await drain();
  assert.equal(f.find('companion-root').dataset.character,'gpt');
  await f.menu();await f.menuItem(companionText('en').characters).click();await drain();
  const choices=f.all().filter(node=>node.classList.contains('companion-character-option'));
  assert.deepEqual(choices.filter(node=>node.getAttribute('aria-pressed')==='true').map(node=>node.dataset.character),['gpt']);
  assert.equal(f.find('companion-character-apply').disabled,true);
  await f.find('companion-character-cancel').click();assert.equal(f.calls.filter(call=>call.path.endsWith('/characters')&&call.body).length,0);f.api.dispose();
});

test('a disabled catalogue or empty installation response stays retryable after re-enabling',async()=>{
  for(const unavailable of [{enabled:false},{characters:[],selected:'gpt',writable:true}]){
    let reads=0;
    const f=fixture({handler:path=>path.endsWith('/characters')?{status:200,value:++reads===1?unavailable:characterCatalogue('claude')}:null});
    f.api.configure({companionEnabled:true,companionCharacter:'claude'});await drain();assert.equal(f.find('companion-root').dataset.character,'gpt');
    f.api.configure({companionEnabled:false,companionCharacter:'claude'});await drain();
    f.api.configure({companionEnabled:true,companionCharacter:'claude'});await drain();
    assert.equal(reads,2);assert.equal(f.find('companion-root').dataset.character,'claude');
    await f.menu();await f.menuItem(companionText('en').characters).click();await drain();assert.equal(f.all().filter(node=>node.classList.contains('companion-character-option')).length,3);f.api.dispose();
  }
});

test('refresh and scrolling preserve manual placement while a viewport resize recalculates it',async()=>{
  const f=fixture();await f.enable();const pet=f.find('companion-pet'),anchor=f.find('companion-anchor');
  await pet.event('pointerdown',{pointerId:71,button:0,clientX:600,clientY:400});await pet.event('pointermove',{pointerId:71,clientX:350,clientY:210});await pet.event('pointerup',{pointerId:71});
  const dragged={left:anchor.style.left,top:anchor.style.top};await f.api.poll();assert.deepEqual({left:anchor.style.left,top:anchor.style.top},dragged);
  const original=anchor.getBoundingClientRect();
  f.host.journal.querySelectorAll=()=>[{getBoundingClientRect:()=>original,matches:()=>false,closest:()=>null,parentElement:f.host.journal}];
  f.api.refresh();await drain();await f.host.scroll.event('scroll');assert.deepEqual({left:anchor.style.left,top:anchor.style.top},dragged,'ordinary diary refresh and scrolling do not relocate the pet');
  await f.resize(1200,700);assert.notDeepEqual({left:anchor.style.left,top:anchor.style.top},dragged,'an actual viewport size change performs a fresh search');
  await f.resize(390,400);await f.open();const box=f.find('companion-frost').getBoundingClientRect();assert.ok(box.left>=6&&box.top>=24&&box.right<=390-6&&box.bottom<=400-24,'narrow journals reduce the side margin to fit the reserved conversation');f.api.dispose();
});

test('silent placement reserves the conversation in the largest region and opening it keeps content clear in both languages and widths',async()=>{
  for(const locale of ['en','zh'])for(const width of [1200,390]){
    const storage=new Map([['vibedays-companion-position-v1',JSON.stringify({x:42,y:42})]]),f=fixture({locale,width,storage});
    const obstacle={left:0,top:210,right:width,bottom:230,width,height:20};
    f.host.journal.querySelectorAll=()=>[{getBoundingClientRect:()=>obstacle,matches:()=>false,closest:()=>null,parentElement:f.host.journal}];
    await f.enable();const anchor=f.find('companion-anchor'),silent={left:anchor.style.left,top:anchor.style.top};
    assert.ok(Number.parseFloat(anchor.style.top)-18>=230,'the larger lower region wins over the clear saved upper position');
    assert.equal(f.find('companion-bubbles').hidden,true);
    await f.open();const expanded=f.find('companion-frost').getBoundingClientRect();
    assert.deepEqual({left:anchor.style.left,top:anchor.style.top},silent,'opening the reserved conversation does not shift the character');
    assert.ok(expanded.top>=obstacle.bottom&&expanded.left>=0&&expanded.right<=width&&expanded.bottom<=650);
    f.api.dispose();
  }
});

test('a silent character rejects a pet-only pocket beside content and keeps automatic speech clear',async()=>{
  let speak=false;
  const f=fixture({width:1200,storage:new Map([['vibedays-companion-position-v1',JSON.stringify({x:1000,y:480})]]),handler:path=>path.endsWith('/presence')?{status:200,value:{owner:true,pending_event_id:speak?'reserved-speech':null}}:path.endsWith('/proactive')?{status:200,value:{thread:thread()}}:null});
  const obstacle={left:650,top:0,right:950,bottom:650,width:300,height:650};
  f.host.journal.querySelectorAll=()=>[{getBoundingClientRect:()=>obstacle,matches:()=>false,closest:()=>null,parentElement:f.host.journal}];
  await f.enable();const anchor=f.find('companion-anchor'),silent={left:anchor.style.left,top:anchor.style.top};
  assert.ok(Number.parseFloat(anchor.style.left)+112+300+18<=650,'the reserved conversation fits to the left rather than the pet-only right pocket');
  speak=true;await f.view.event('focus');await drain();
  assert.equal(f.find('companion-speech').textContent,'We solved that together.');
  assert.deepEqual({left:anchor.style.left,top:anchor.style.top},silent);
  assert.ok(f.find('companion-frost').getBoundingClientRect().right<=650);f.api.dispose();
});

test('diary changes, wheel/pan scrolling and companion mutations leave the reserved frame stable',async()=>{
  for(const trigger of ['layout','scroll']){
    const f=fixture();await f.enable();const anchor=f.find('companion-anchor'),before={left:anchor.style.left,top:anchor.style.top};
    const obstacle=anchor.getBoundingClientRect();
    f.host.journal.querySelectorAll=()=>[{getBoundingClientRect:()=>obstacle,matches:()=>false,closest:()=>null,parentElement:f.host.journal}];
    f.mutate(f.find('companion-input'));assert.deepEqual({left:anchor.style.left,top:anchor.style.top},before,'typing and companion rendering cannot cause a placement loop');
    if(trigger==='layout')f.mutate(f.host.journal);else await f.host.scroll.event('scroll');
    for(let at=0;at<10;at++){await f.host.scroll.event('wheel');await f.host.scroll.event('pointermove');await f.host.scroll.event('scroll');f.api.refresh();}await drain();
    assert.deepEqual({left:anchor.style.left,top:anchor.style.top},before,trigger);
    assert.equal(f.observers.length,0,'no content observer can turn a diary mutation into movement');f.api.dispose();
  }
});

test('diary layout notifications do not interrupt an active manual drag',async()=>{
  const f=fixture();await f.enable();const pet=f.find('companion-pet'),anchor=f.find('companion-anchor');
  let pendingFrame;f.view.requestAnimationFrame=callback=>{pendingFrame=callback;return 999;};
  await f.resize(1100,700);
  await pet.event('pointerdown',{pointerId:93,button:0,clientX:500,clientY:400});
  await pet.event('pointermove',{pointerId:93,clientX:300,clientY:300});
  const dragged={left:anchor.style.left,top:anchor.style.top},obstacle=anchor.getBoundingClientRect();
  f.host.journal.querySelectorAll=()=>[{getBoundingClientRect:()=>obstacle,matches:()=>false,closest:()=>null,parentElement:f.host.journal}];
  pendingFrame();f.mutate(f.host.journal);await f.host.scroll.event('scroll');await pet.event('pointerup',{pointerId:93});await f.api.poll();
  assert.deepEqual({left:anchor.style.left,top:anchor.style.top},dragged);f.api.dispose();
});

test('a resize burst searches once after settling, duplicate sizes do nothing and disposal cancels the timer',async()=>{
  const f=fixture();await f.enable();let searches=0;
  f.host.journal.querySelectorAll=()=>{searches++;return [];};
  await f.resize(950,680,{settle:false});await f.resize(1050,720,{settle:false});await f.resize(1150,760,{settle:false});
  assert.equal(searches,0);assert.equal([...f.timers.values()].filter(callback=>callback.delay===200).length,1);
  await f.settleResize();assert.equal(searches,1);
  await f.resize(1150,760);f.api.refresh();await f.api.poll();assert.equal(searches,1);
  await f.resize(1200,800,{settle:false});f.api.dispose();assert.equal([...f.timers.values()].some(callback=>callback.delay===200),false);
});

test('initial placement waits for all enabled sections and then remains stable across later refreshes',async()=>{
  const ready=Promise.withResolvers(),f=fixture({width:1200,initialConfiguration:ready.promise});let searches=0;
  await f.enable();
  const section={left:0,top:0,right:1200,bottom:360,width:1200,height:360};
  f.host.journal.querySelectorAll=()=>{searches++;return [{getBoundingClientRect:()=>section,matches:()=>false,closest:()=>null,parentElement:f.host.journal}];};
  f.api.refresh();await drain();assert.equal(searches,0,'initial sections can finish loading before geometry is sampled');
  ready.resolve();await drain();assert.equal(searches,1);
  await f.open();const glass=f.find('companion-frost').getBoundingClientRect();assert.ok(glass.top>=section.bottom+62.5&&650-glass.bottom>=62.5,'the nearest content and border gaps are balanced');
  f.api.refresh();await drain();assert.equal(searches,1);f.api.dispose();
});

test('an interrupted initial catalogue can retry the same saved character and a language change cannot unlock a pending save',async()=>{
  let reads=0,finish;
  const f=fixture({handler:(path,body)=>{
    if(!path.endsWith('/characters'))return null;
    if(body)return new Promise(resolve=>{finish=()=>resolve({status:200,value:characterCatalogue(body.id)});});
    return ++reads===1?{status:503,value:{error:'COMPANION_UNAVAILABLE'}}:{status:200,value:characterCatalogue('claude')};
  }});
  f.api.configure({companionEnabled:true,companionCharacter:'claude'});await drain();assert.equal(f.find('companion-root').dataset.character,'gpt');
  f.api.configure({companionEnabled:true,companionCharacter:'claude'});await drain();assert.equal(f.find('companion-root').dataset.character,'claude');
  await f.menu();await f.menuItem(companionText('en').characters).click();await drain();
  await f.all().find(node=>node.classList.contains('companion-character-option')&&node.dataset.character==='deepseek').click();
  const apply=f.find('companion-character-apply'),pending=apply.click();await drain();assert.equal(apply.disabled,true);
  f.locale='zh';f.api.languageChanged();assert.equal(f.find('companion-character-apply'),apply);assert.equal(apply.disabled,true);
  const tab=await f.find('companion-character-overlay').event('keydown',{key:'Tab'});assert.equal(tab.defaultPrevented,true);
  finish();await pending;await drain();assert.equal(f.find('companion-root').dataset.character,'deepseek');assert.equal(f.find('companion-character-dialog'),undefined);f.api.dispose();
});

test('sanitized failures retain bilingual recovery wording without raw diagnostics',()=>{
  const samples=[[{reason:'codex_login_required'},'login'],[{category:'authentication',code:'CODEX_EXIT_NONZERO'},'login'],[{category:'usage_limit'},'quota'],[{category:'rate_limit'},'rateLimit'],[{code:'CODEX_CHAT_ONLY_UNAVAILABLE',category:'configuration'},'isolation'],[{code:'CODEX_TIMEOUT'},'timeout'],[{category:'transient'},'timeout'],[{name:'TypeError'},'timeout'],[{code:'COMPANION_BUSY'},'busy'],[{category:'model_unavailable'},'modelUnavailable'],[{reason:'runtime_unavailable'},'unavailable'],[{code:'TASK_INTERRUPTED',category:'cancelled'},'cancelled'],[{category:'validation'},'failed']];
  for(const [error,key]of samples){assert.equal(companionErrorKey(error),key);assert.ok(companionText('en')[key]);assert.ok(companionText('zh')[key]);}
});

test('proactive errors use a plain speech bubble without a status caption',async()=>{
  const f=fixture({handler:path=>path.endsWith('/presence')?{status:200,value:{owner:true,pending_event_id:'failed-sync'}}:path.endsWith('/proactive')?{status:503,value:{error:'CODEX_EXIT_NONZERO',category:'usage_limit'}}:null});await f.enable();assert.equal(f.find('companion-speech').hidden,false);assert.equal(f.find('companion-speech').textContent,companionText('en').quota);assertNoPanelChrome(f);await f.open();assert.equal(f.find('companion-speech').textContent,companionText('en').quota);f.locale='zh';f.api.languageChanged();assert.equal(f.find('companion-speech').textContent,companionText('zh').quota);f.api.dispose();
});

test('interrupted sync remarks clear thinking without displaying speech or an error', async t => {
  for (const value of [{ error: 'TASK_INTERRUPTED' }, { error: 'COMPANION_UNAVAILABLE', category: 'cancelled' }]) {
    const pending = Promise.withResolvers();
    const f = fixture({ handler(path) {
      if (path.endsWith('/presence')) return { status: 200, value: { owner: true, pending_event_id: 'interrupted-sync' } };
      if (path.endsWith('/proactive')) return pending.promise;
    } });
    t.after(() => f.api.dispose());
    await f.enable();
    assert.equal(f.find('companion-thinking').hidden, false);

    pending.resolve({ status: 409, value });
    await drain();
    assert.equal(f.find('companion-thinking').hidden, true);
    assert.equal(f.find('companion-root').dataset.emotion, 'idle');
    assert.equal(f.find('companion-error').hidden, true);
    assert.equal(f.find('companion-sync-status').hidden, true);
    assert.equal(f.find('companion-speech'), undefined);
  }
});

test('a completed reply can display its text without retaining the thinking sprite', async t => {
  const saved = thread('The reply is complete.');
  saved.messages[0].emotion = 'thinking';
  const f = fixture({ handler: path => path.endsWith('/say') ? { status: 200, value: { thread: saved } } : null });
  t.after(() => f.api.dispose());
  await f.enable();
  await f.menu();
  await f.menuItem(companionText('en').say).click();
  await drain();

  assert.equal(f.find('companion-speech').textContent, 'The reply is complete.');
  assert.equal(f.find('companion-thinking').hidden, true);
  assert.equal(f.find('companion-root').dataset.emotion, 'idle');
});

test('availability prevents sending and failed chats display concise recovery text as speech',async()=>{
  const f=fixture({handler:path=>path.startsWith('/api/companion/history')?{status:200,value:{threads:[],availability:{ready:false,reason:'codex_login_required'}}}:null});await f.enable();await f.open();assert.equal(f.find('companion-send').disabled,true);assert.equal(f.find('companion-speech').textContent,companionText('en').login);f.api.dispose();
  const g=fixture({handler:path=>path.endsWith('/chat')?{status:503,value:{error:'CODEX_CHAT_ONLY_UNAVAILABLE',category:'configuration'}}:null});await g.enable();await g.open();const input=g.find('companion-input');input.value='Hello';await input.event('input');await g.find('companion-send').click();assert.equal(g.find('companion-speech').textContent,companionText('en').isolation);assert.equal(input.value,'Hello');g.api.dispose();
});

test('request timeouts become speech errors rather than silent cancellation',async()=>{
  const f=fixture({handler:async(path,body,options)=>{if(path.endsWith('/presence'))return {status:200,value:{owner:true,pending_event_id:'timed-out-sync'}};if(path.endsWith('/proactive'))return new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>reject(Object.assign(new Error('aborted'),{name:'AbortError'}))));return null;}});await f.enable();for(const callback of [...f.timers.values()].filter(callback=>callback.delay===120000))callback();await drain();assert.equal(f.find('companion-speech').textContent,companionText('en').timeout);f.api.dispose();
});

test('history refresh removes expired private speech without replacing it with panel chrome',async()=>{
  const expired={...thread('Old transient remark'),created_at:new Date(Date.now()-8*86400000).toISOString()};const f=fixture({handler:path=>path.endsWith('/presence')?{status:200,value:{owner:true,pending_event_id:'old-sync'}}:path.endsWith('/proactive')?{status:200,value:{thread:expired}}:path.startsWith('/api/companion/history')?{status:200,value:{threads:[]}}:null});await f.enable();assert.match(f.find('companion-speech').textContent,/Old transient remark/);await f.open();assert.doesNotMatch(f.find('companion-bubbles').textContent,/Old transient remark/);assertNoPanelChrome(f);f.api.dispose();
});

test('an aged private-speech revalidation cannot erase a joined conversation or a newer current thread',async()=>{
  for(const mode of ['joined','successor']){
    const revalidation=Promise.withResolvers(),aged={...thread('An aged cached remark'),created_at:new Date(Date.now()-8*86400000).toISOString()},successor={...thread('A newer current remark'),id:ids(23),messages:[{...assistant('A newer current remark'),id:ids(53)}]};
    let seed=true,replacement=false,exactReads=0,current=aged;
    const f=fixture({handler:(path,body)=>{
      if(path.endsWith('/presence')){const event=seed?'seed-aged':replacement?'replacement-sync':null;seed=false;replacement=false;return {status:200,value:{owner:true,pending_event_id:event}};}
      if(path.endsWith('/proactive')){if(body.event_id==='replacement-sync')current=successor;return {status:200,value:{thread:current}};}
      if(path.includes('thread_id=')){if(++exactReads===1)return revalidation.promise;return {status:200,value:{threads:[current]}};}
      if(path.startsWith('/api/companion/history'))return {status:200,value:{threads:[],availability:{ready:true}}};
      if(path.endsWith('/chat')){current={...current,messages:[...current.messages,{id:body.request_id,request_id:body.request_id,role:'user',text:body.text},{...assistant('A saved answer after joining'),id:ids(72),reply_to:body.request_id}]};return {status:200,value:{thread:current}};}
      return null;
    }});
    await f.enable();assert.equal(f.find('companion-speech').textContent,'An aged cached remark');f.api.refresh();await drain();assert.equal(exactReads,1,'the global refresh must reach its held expiry revalidation');
    if(mode==='joined'){
      await f.open();const input=f.find('companion-input');input.value='Join this conversation';await input.event('input');await f.find('companion-send').click();assert.equal(f.calls.find(call=>call.path.endsWith('/chat')).body.thread_id,aged.id);
    }else{replacement=true;await f.view.event('focus');await drain();assert.equal(f.find('companion-speech').textContent,'A newer current remark');}
    const nodes=f.messages().slice(),texts=current.messages.map(message=>message.text);
    revalidation.resolve({status:200,value:{threads:[]}});await drain();
    assert.deepEqual(f.messages().map(node=>node.textContent),texts,mode+' must survive the earlier empty expiry result');for(const [index,node]of f.messages().entries())assert.equal(node,nodes[index],'the active transcript nodes are preserved');assertNoPanelChrome(f);f.api.dispose();
  }
});

test('a delayed history read cannot replace a newer completed reply in the current bubbles',async()=>{
  let finishHistory;const waiting=new Promise(resolve=>{finishHistory=resolve;}),old=thread('Older answer');
  const latest=requestId=>({...old,updated_at:'2026-11-07T05:01:00Z',messages:[...old.messages,{id:requestId,request_id:requestId,role:'user',text:'A new question'}, {...assistant('Newest answer'),id:ids(71),reply_to:requestId}]});
  const f=fixture({handler:(path,body)=>path.endsWith('/presence')?{status:200,value:{owner:true,pending_event_id:'existing-thread'}}:path.endsWith('/proactive')?{status:200,value:{thread:old}}:path.includes('thread_id=')?waiting:path.startsWith('/api/companion/history')?{status:200,value:{threads:[old]}}:path.endsWith('/chat')?{status:200,value:{thread:latest(body.request_id)}}:null});
  await f.enable();const oldNode=f.messages()[0],opening=f.find('companion-pet').click();await drain();const input=f.find('companion-input');input.value='A new question';await input.event('input');await f.find('companion-send').click();assert.equal(f.find('companion-speech').textContent,'Newest answer');
  finishHistory({status:200,value:{threads:[old]}});await opening;await drain();assert.equal(f.find('companion-speech').textContent,'Newest answer');assert.equal(f.find('companion-user-bubble').textContent,'A new question');assert.deepEqual(f.messages().map(node=>node.textContent),['Older answer','A new question','Newest answer']);assert.equal(f.messages()[0],oldNode,'the old message remains the same node while a stale GET is ignored');f.api.dispose();
});

test('a late reply and empty older history read preserve someone scrolling through earlier messages',async()=>{
  let seed=true;const history=Promise.withResolvers(),reply=Promise.withResolvers(),saved={...thread(),messages:[{id:ids(300),role:'user',text:'An earlier question'},{...assistant('An earlier answer'),id:ids(301),reply_to:ids(300)}]};
  const f=fixture({handler:path=>{
    if(path.endsWith('/presence')){const event=seed?'seed-reading':null;seed=false;return {status:200,value:{owner:true,pending_event_id:event}};}
    if(path.endsWith('/proactive'))return {status:200,value:{thread:saved}};
    if(path.includes('thread_id='))return history.promise;
    if(path.endsWith('/chat'))return reply.promise;
    return null;
  }});
  await f.enable();const earlier=f.messages().slice(),opening=f.find('companion-pet').click();await drain();const input=f.find('companion-input');input.value='A newer question';await input.event('input');
  const sending=f.find('companion-send').click();await drain();const send=f.calls.find(call=>call.path.endsWith('/chat')),column=f.find('companion-bubbles');column.scrollHeight=1200;column.clientHeight=f.find('companion-pet').getBoundingClientRect().height;column.scrollTop=64;column.focus();await column.event('wheel',{deltaY:-120});
  const latest={...saved,messages:[...saved.messages,{id:send.body.request_id,request_id:send.body.request_id,role:'user',text:send.body.text},{...assistant('A newer answer'),id:ids(302),reply_to:send.body.request_id}]};
  reply.resolve({status:200,value:{thread:latest}});await sending;await drain();assert.equal(column.scrollTop,64,'the answer must not snap a reader away from earlier messages');assert.equal(f.document.activeElement,column);
  history.resolve({status:200,value:{threads:[]}});await opening;await drain();
  assert.deepEqual(f.messages().map(node=>node.textContent),latest.messages.map(message=>message.text),'an older empty read must not forget the completed conversation');assert.equal(f.messages()[0],earlier[0]);assert.equal(f.messages()[1],earlier[1]);
  assert.equal(column.scrollTop,64,'finishing the older open request must not force the composer into view');assert.equal(f.document.activeElement,column);assertNoPanelChrome(f);f.api.dispose();
});

test('completing an earlier open request does not steal focus from the context menu',async()=>{
  let finishHistory;const waiting=new Promise(resolve=>{finishHistory=resolve;}),saved=thread();
  const f=fixture({handler:path=>path.endsWith('/presence')?{status:200,value:{owner:true,pending_event_id:'existing-thread'}}:path.endsWith('/proactive')?{status:200,value:{thread:saved}}:path.includes('thread_id=')?waiting:path.startsWith('/api/companion/history')?{status:200,value:{threads:[saved]}}:null});
  await f.enable();const opening=f.find('companion-pet').click();await drain();await f.menu();const focused=f.document.activeElement;assert.ok(f.find('companion-menu').contains(focused));
  finishHistory({status:200,value:{threads:[saved]}});await opening;await drain();assert.equal(f.document.activeElement,focused);assert.ok(f.find('companion-menu'));f.api.dispose();
});

test('an obsolete thread-read failure cannot overwrite a newly started conversation or draft',async()=>{
  let finishHistory;const waiting=new Promise(resolve=>{finishHistory=resolve;}),saved=thread();
  const f=fixture({handler:path=>path.endsWith('/presence')?{status:200,value:{owner:true,pending_event_id:'existing-thread'}}:path.endsWith('/proactive')?{status:200,value:{thread:saved}}:path.includes('thread_id=')?waiting:path.startsWith('/api/companion/history')?{status:200,value:{threads:[saved]}}:null});
  await f.enable();const opening=f.find('companion-pet').click();await drain();await f.menu();await f.menuItem(companionText('en').newChat).click();const input=f.find('companion-input');input.value='New draft';await input.event('input');
  finishHistory({status:503,value:{error:'CODEX_TIMEOUT',category:'transient'}});await opening;await drain();assert.equal(input.value,'New draft');assert.equal(f.find('companion-speech'),undefined,'a discarded request should not become a message in the new conversation');f.api.dispose();
});

test('an obsolete thread-read failure cannot replace the different conversation selected from history',async()=>{
  let finishHistory;const waiting=new Promise(resolve=>{finishHistory=resolve;}),first=thread('First conversation'),second={...thread('Second conversation'),id:ids(21)};
  const f=fixture({handler:path=>path.endsWith('/presence')?{status:200,value:{owner:true,pending_event_id:'existing-thread'}}:path.endsWith('/proactive')?{status:200,value:{thread:first}}:path.includes(first.id)?waiting:path.includes(second.id)?{status:200,value:{threads:[second]}}:path.startsWith('/api/companion/history')?{status:200,value:{threads:[first,second]}}:null});
  await f.enable();const opening=f.find('companion-pet').click();await drain();await f.menu();await f.menuItem(companionText('en').history).click();await drain();await f.menuItem('Second conversation').click();await drain();assert.equal(f.find('companion-speech').textContent,'Second conversation');
  finishHistory({status:503,value:{error:'CODEX_TIMEOUT',category:'transient'}});await opening;await drain();assert.equal(f.find('companion-speech').textContent,'Second conversation');f.api.dispose();
});

test('explicitly re-enabling a hidden companion makes it reachable in the same page',async()=>{
  const f=fixture();await f.enable();f.api.backgroundContextActions({surface:'journal'})[0].run();assert.equal(f.find('companion-root').hidden,true);f.api.configure({companionEnabled:false});f.api.configure({companionEnabled:true});await drain();assert.equal(f.find('companion-root').hidden,false);f.api.dispose();
});

test('Say generates a plain nearby bubble only after claiming a chatting presence',async()=>{
  const literal='<b>We can take the next step together.</b>';
  const f=fixture({handler:path=>path.endsWith('/say')?{status:200,value:{thread:thread(literal)}}:null});
  await f.enable();await f.menu();await f.menuItem(companionText('en').say).click();await drain();
  const say=f.calls.find(call=>call.path.endsWith('/say'));
  assert.ok(say);assert.equal(say.options.method,'POST');
  assert.deepEqual(Object.keys(say.body).sort(),['request_id','view_id']);
  assert.match(say.body.request_id,/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  const precedingPresence=f.calls.slice(0,f.calls.indexOf(say)).filter(call=>call.path.endsWith('/presence')).at(-1);
  assert.equal(precedingPresence.body.view_id,say.body.view_id);assert.equal(precedingPresence.body.chatting,true);assert.equal(precedingPresence.body.visible,true);
  assert.equal(f.find('companion-speech').textContent,literal);assert.equal(f.find('companion-compose').hidden,true);assert.equal(f.find('companion-menu'),undefined);
  assert.equal(f.find('companion-root').dataset.emotion,'happy');assert.equal(f.all().some(node=>node.tagName==='B'),false);assertNoPanelChrome(f);f.api.dispose();
});

test('manual speech holds automatic sync claims while generating and disables duplicate Say actions',async()=>{
  let finish,pendingSync=false;const waiting=new Promise(resolve=>{finish=resolve;});
  const f=fixture({handler:path=>path.endsWith('/presence')?{status:200,value:{owner:true,pending_event_id:pendingSync?'new-sync':null}}:path.endsWith('/say')?waiting:null});
  await f.enable();await f.menu();pendingSync=true;
  const generating=f.menuItem(companionText('en').say).click();await drain();
  assert.equal(f.find('companion-thinking').hidden,false);assert.equal(f.find('companion-compose').hidden,true);
  await f.view.event('focus');await drain();await f.menu();
  assert.equal(f.menuItem(companionText('en').say).disabled,true);
  assert.equal(f.calls.filter(call=>call.path.endsWith('/say')).length,1);assert.equal(f.calls.some(call=>call.path.endsWith('/proactive')),false);
  assert.ok(f.calls.filter(call=>call.path.endsWith('/presence')).slice(-3).every(call=>call.body.chatting));
  finish({status:200,value:{thread:thread('A simulated manual remark.')}});await generating;await drain();
  assert.equal(f.find('companion-speech').textContent,'A simulated manual remark.');assert.equal(f.find('companion-thinking').hidden,true);assertNoPanelChrome(f);f.api.dispose();
});

test('a timed out Say retries the same request identity and successful speech starts a fresh identity',async()=>{
  let attempts=0,signal;
  const f=fixture({handler:(path,body,options)=>{
    if(!path.endsWith('/say'))return null;
    if(++attempts>1)return {status:200,value:{thread:thread('A simulated retry reply.')}};
    signal=options.signal;return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(Object.assign(new Error('aborted'),{name:'AbortError'}))));
  }});
  await f.enable();await f.menu();const first=f.menuItem(companionText('en').say).click();await drain();
  for(const callback of [...f.timers.values()])callback();await first;await drain();
  assert.equal(signal.aborted,true);assert.equal(f.find('companion-speech').textContent,companionText('en').timeout);
  await f.menu();assert.equal(f.menuItem(companionText('en').say).disabled,false);await f.menuItem(companionText('en').say).click();await drain();
  await f.menu();await f.menuItem(companionText('en').say).click();await drain();
  const says=f.calls.filter(call=>call.path.endsWith('/say'));
  assert.equal(says.length,3);assert.deepEqual(says[0].body,says[1].body);assert.notEqual(says[1].body.request_id,says[2].body.request_id);
  assert.equal(f.find('companion-speech').textContent,'A simulated retry reply.');assertNoPanelChrome(f);f.api.dispose();
});

test('Say is disabled for unavailable or read-only pages and while preserving an unsent draft',async()=>{
  const unavailable=fixture({handler:path=>path.startsWith('/api/companion/history')?{status:200,value:{threads:[],availability:{ready:false,reason:'codex_login_required'}}}:null});
  const readOnly=fixture({writable:false});
  const draft=fixture({locale:'zh'});
  for(const f of [unavailable,readOnly,draft]){
    await f.enable();
    if(f===draft){await f.open();const input=f.find('companion-input');input.value='先保留这段回复';await input.event('input');}
    await f.menu();const action=f.menuItem(companionText(f===draft?'zh':'en').say);
    assert.equal(action.disabled,true);await action.click();assert.equal(f.calls.some(call=>call.path.endsWith('/say')),false);assertNoPanelChrome(f);
    if(f===draft)assert.equal(f.find('companion-input').value,'先保留这段回复');
    f.api.dispose();
  }
});

test('hiding or opening a reply cancels a pending Say and discards its late response',async()=>{
  for(const interruption of ['hide','reply']){
    let finish,signal;const waiting=new Promise(resolve=>{finish=resolve;});
    const f=fixture({handler:(path,body,options)=>{if(path.endsWith('/say')){signal=options.signal;return waiting;}return null;}});
    await f.enable();await f.menu();const generating=f.menuItem(companionText('en').say).click();await drain();assert.equal(signal.aborted,false);
    if(interruption==='hide')f.api.backgroundContextActions({surface:'journal'})[0].run();else await f.open();
    assert.equal(signal.aborted,true);finish({status:200,value:{thread:thread('Obsolete manual remark')}});await generating;await drain();
    assert.doesNotMatch(f.find('companion-bubbles').textContent,/Obsolete manual remark/);
    assert.equal(f.find('companion-root').hidden,interruption==='hide');assert.equal(f.find('companion-compose').hidden,interruption==='hide');assertNoPanelChrome(f);f.api.dispose();
  }
});

test('one glass drag surface encloses pet and chat and stays bounded during drag and resize',async()=>{
  const f=fixture();await f.enable();
  const root=f.find('companion-root'),glass=f.find('companion-frost');
  assert.equal(f.all().filter(node=>node.classList.contains('companion-frost')).length,1);
  assert.equal(f.find('companion-frost-pet'),undefined);assert.equal(f.find('companion-frost-bubbles'),undefined);
  assert.deepEqual(root.children.slice(0,2),[glass,f.find('companion-anchor')]);
  assert.equal(glass.getAttribute('aria-hidden'),'true');assert.equal(glass.events.size,0);assert.equal(glass.children.length,0);assert.equal(glass.getAttribute('tabindex'),undefined);
  const css=readFileSync(new URL('../web/style.css',import.meta.url),'utf8');
  assert.match(css,/\.companion-frost\s*\{[^}]*pointer-events:\s*auto\b/);
  const pet=f.find('companion-pet');
  assert.equal(glass.getBoundingClientRect().height,pet.getBoundingClientRect().height+36);
  const closedWidth=glass.getBoundingClientRect().width;await f.open();assert.ok(glass.getBoundingClientRect().width>closedWidth);
  const bounded=(layer,width,height)=>{const box=layer.getBoundingClientRect();assert.ok(box.left>=0&&box.top>=0&&box.right<=width&&box.bottom<=height,JSON.stringify(box));};
  const originalLeft=glass.style.left;
  await pet.event('pointerdown',{pointerId:7,clientX:500,clientY:500,button:0});await pet.event('pointermove',{pointerId:7,clientX:50,clientY:100});await pet.event('pointerup',{pointerId:7});
  assert.notEqual(glass.style.left,originalLeft);bounded(glass,850,650);
  await pet.event('pointerdown',{pointerId:8,clientX:50,clientY:100,button:0});await pet.event('pointermove',{pointerId:8,clientX:5000,clientY:5000});await pet.event('pointerup',{pointerId:8});bounded(glass,850,650);
  await f.resize(240,300);bounded(glass,240,300);
  const petBox=pet.getBoundingClientRect(),glassBox=glass.getBoundingClientRect(),bubbleBox=f.find('companion-bubbles').getBoundingClientRect();
  assert.equal(petBox.left-glassBox.left,18);assert.equal(petBox.top-glassBox.top,18);assert.equal(glassBox.bottom-petBox.bottom,18);assert.equal(glassBox.right-bubbleBox.right,18);
  assert.equal(glassBox.height,petBox.height+36);assertNoPanelChrome(f);f.api.dispose();
});

test('a temporarily zero-sized journal preserves remembered placement until it becomes visible',async()=>{
  const remembered={x:320,y:210},key='vibedays-companion-position-v1',storage=new Map([[key,JSON.stringify(remembered)]]);
  const f=fixture({width:0,height:0,storage});await f.enable();assert.equal(storage.get(key),JSON.stringify(remembered));
  await f.resize(850,650);const anchor=f.find('companion-anchor');assert.ok(Number.parseFloat(anchor.style.left)>0&&Number.parseFloat(anchor.style.top)>0);
  await f.open();const placement={left:anchor.style.left,top:anchor.style.top};
  await f.resize(0,0);assert.deepEqual({left:anchor.style.left,top:anchor.style.top},placement,'temporary layout collapse must not clamp a valid remembered position to the origin');
  await f.resize(850,650);assert.ok(Number.parseFloat(anchor.style.left)>=24&&Number.parseFloat(anchor.style.top)>=24);assert.equal(storage.get(key),JSON.stringify(remembered));f.api.dispose();
});

test('wide and narrow layouts keep the fixed-height scroll column to the right of the pet',async()=>{
  const f=fixture();await f.enable();await f.open();
  for(const width of [850,390,300,240]){
    await f.resize(width,400);const pet=f.find('companion-pet').getBoundingClientRect(),bubbles=f.find('companion-bubbles').getBoundingClientRect(),glass=f.find('companion-frost').getBoundingClientRect();
    assert.equal(f.find('companion-root').dataset.bubbleSide,'right');assert.equal(bubbles.left-pet.right,8);assert.equal(bubbles.top,pet.top);assert.equal(bubbles.height,pet.height);
    assert.ok(glass.left>=0&&glass.right<=width&&glass.top>=0&&glass.bottom<=400);assert.ok(bubbles.width>0);
  }
  assertNoPanelChrome(f);f.api.dispose();
});

test('long replies and growing drafts do not increase the unified card or scroll-column height',async()=>{
  const long='A simulated longer answer. '.repeat(150),f=fixture({handler:(path,body)=>path.endsWith('/chat')?{status:200,value:{thread:{...thread(long),id:body.thread_id,messages:[{id:body.request_id,request_id:body.request_id,role:'user',text:body.text},assistant(long)]}}}:null});
  await f.enable();await f.open();const input=f.find('companion-input'),glass=f.find('companion-frost'),bubbles=f.find('companion-bubbles');
  const cardHeight=glass.getBoundingClientRect().height,columnHeight=bubbles.getBoundingClientRect().height;
  input.scrollHeight=1200;input.value='A multiline draft\n'.repeat(80);await input.event('input');assert.equal(glass.getBoundingClientRect().height,cardHeight);assert.equal(bubbles.getBoundingClientRect().height,columnHeight);
  await f.find('companion-send').click();await drain();assert.equal(f.find('companion-speech').textContent,long);assert.equal(f.find('companion-compose').hidden,false);assert.equal(f.find('companion-user-bubble').hidden,false);
  assert.equal(glass.getBoundingClientRect().height,cardHeight);assert.equal(bubbles.getBoundingClientRect().height,columnHeight);
  await f.resize(240,300);const pet=f.find('companion-pet').getBoundingClientRect();assert.equal(glass.getBoundingClientRect().height,pet.height+36);assert.equal(bubbles.getBoundingClientRect().height,pet.height);assert.equal(f.find('companion-compose').hidden,false);assert.equal(f.find('companion-user-bubble').hidden,false);assert.equal(f.find('companion-speech').hidden,false);assertNoPanelChrome(f);f.api.dispose();
});

test('Send is an icon with a localized accessible name and no visible label or tooltip',async()=>{
  const f=fixture();await f.enable();await f.open();const send=f.find('companion-send');
  assert.equal(send.textContent,'');assert.equal(send.getAttribute('aria-label'),companionText('en').send);assert.equal(send.getAttribute('title'),undefined);assert.equal(send.title,undefined);
  f.locale='zh';f.api.languageChanged();assert.equal(send.textContent,'');assert.equal(send.getAttribute('aria-label'),companionText('zh').send);assertNoPanelChrome(f);f.api.dispose();
});

test('the shared conversation column scrolls to the requested reply area without resetting manual reading',async()=>{
  const saved={...thread(),messages:[{id:ids(97),role:'user',text:'An earlier question.'},{...assistant('An earlier answer.'),reply_to:ids(97)}]};
  const f=fixture({handler:path=>path.endsWith('/presence')?{status:200,value:{owner:true,pending_event_id:'seed-scroll'}}:path.endsWith('/proactive')?{status:200,value:{thread:saved}}:path.startsWith('/api/companion/history')?{status:200,value:{threads:[saved]}}:null});
  await f.enable();const bubbles=f.find('companion-bubbles');bubbles.scrollHeight=600;bubbles.clientHeight=f.find('companion-pet').getBoundingClientRect().height;f.find('companion-speech').offsetTop=180;
  await f.open();assert.equal(bubbles.scrollTop,600-bubbles.clientHeight,'opening reply reveals the composer in the same column');
  bubbles.scrollTop=40;f.api.configure({companionEnabled:true});f.api.languageChanged();await f.resize(800,600);assert.equal(bubbles.scrollTop,40,'ordinary renders preserve the user reading an older portion');
  await f.find('companion-root').event('keydown',{key:'Escape'});assert.equal(f.find('companion-compose').hidden,true);assert.equal(bubbles.scrollTop,180,'closing reply returns to the assistant bubble');assertNoPanelChrome(f);f.api.dispose();
});

test('the shared column owns scrolling while message bubbles retain their natural size and composer styling',()=>{
  const css=readFileSync(new URL('../web/style.css',import.meta.url),'utf8');
  const style=selector=>{
    const declarations={};
    for(const [,selectors,body]of css.matchAll(/([^{}]+)\{([^{}]*)\}/g))if(selectors.split(',').some(value=>value.trim()===selector)){
      for(const declaration of body.split(';')){const separator=declaration.indexOf(':');if(separator>0)declarations[declaration.slice(0,separator).trim()]=declaration.slice(separator+1).trim();}
    }
    return declarations;
  };
  const column=style('.companion-bubbles');assert.equal(column['overflow-y'],'auto');assert.equal(column['scrollbar-width'],'none');assert.equal(column['overscroll-behavior'],'contain');
  for(const selector of ['.companion-speech','.companion-user-bubble','.companion-compose','.companion-thinking']){
    const bubble=style(selector);assert.equal(bubble.flex,'0 0 auto',selector+' preserves its natural height');
    assert.equal(bubble.overflow,undefined,selector+' does not create a nested scroll area');assert.equal(bubble['overflow-y'],undefined);assert.equal(bubble['max-height'],undefined);
  }
  assert.equal(style('.companion-compose').background,style('.companion-user-bubble').background,'the editable reply and sent user reply share the same bubble surface');
});

test('wheel input remains available to the chat column without reaching the diary timeline',async()=>{
  const f=fixture();await f.enable();await f.open();const event=await f.find('companion-bubbles').event('wheel',{deltaY:120});
  assert.equal(event.stopped,true);assert.equal(event.defaultPrevented,undefined,'native scrolling is not cancelled');assert.equal(f.find('companion-compose').hidden,false);f.api.dispose();
});

test('reading scroll releases the native editor caret without losing the draft or input selection',async()=>{
  const f=fixture({handler:path=>path.startsWith('/api/companion/history')?{status:200,value:{threads:[thread()]}}:null});await f.enable();
  await f.menu();await f.menuItem(companionText('en').history).click();await drain();await f.menuItem('We solved that together.').click();await drain();
  const input=f.find('companion-input'),bubbles=f.find('companion-bubbles');
  input.value='A draft that stays here 中文';input.selectionStart=3;input.selectionEnd=8;input.focus();bubbles.scrollTop=45;
  let focusOptions;const focus=bubbles.focus.bind(bubbles);bubbles.focus=options=>{focusOptions=options;focus();};
  const wheel=await f.find('companion-speech').event('wheel',{deltaY:-120});
  assert.equal(f.document.activeElement,bubbles);assert.deepEqual(focusOptions,{preventScroll:true});assert.equal(bubbles.scrollTop,45);
  assert.equal(bubbles.dataset.scrollFocus,'true','pointer reading focus adds no visible outline');
  await bubbles.event('keydown',{key:'ArrowUp'});assert.equal(bubbles.dataset.scrollFocus,undefined,'keyboard reading restores the focus indicator');
  assert.equal(wheel.defaultPrevented,undefined);assert.equal(wheel.stopped,true);
  assert.equal(input.value,'A draft that stays here 中文');assert.deepEqual([input.selectionStart,input.selectionEnd],[3,8]);
  input.focus();const inside=await input.event('wheel',{deltaY:30});await input.event('scroll');
  assert.equal(f.document.activeElement,input,'inner textarea scrolling keeps editing focus');assert.equal(inside.defaultPrevented,undefined);
  input.value+='!';await input.event('input');assert.equal(input.value,'A draft that stays here 中文!');assert.equal(f.find('companion-compose').hidden,false);f.api.dispose();
});

test('outer scrolling releases a clipped editor for either direction while preserving other focus and selections',async()=>{
  const f=fixture();await f.enable();await f.open();const input=f.find('companion-input'),bubbles=f.find('companion-bubbles');
  bubbles.getBoundingClientRect=()=>({top:100,bottom:228,height:128});let editor={top:150,bottom:178};input.getBoundingClientRect=()=>editor;
  input.value='Unsent';input.focus();await bubbles.event('scroll');assert.equal(f.document.activeElement,input,'fully visible editor retains focus');
  for(const rect of [{top:220,bottom:248},{top:80,bottom:108}]){
    editor=rect;input.focus();await bubbles.event('scroll');assert.equal(f.document.activeElement,bubbles,'clipped native caret is dismissed');assert.equal(input.value,'Unsent');
  }
  await bubbles.event('keydown',{key:'Tab'});input.focus();await bubbles.event('scroll');
  assert.equal(f.document.activeElement,input,'keyboard focus may reveal its caret over subsequent scroll frames');
  await input.event('wheel',{deltaY:-120});await bubbles.event('scroll');assert.equal(f.document.activeElement,bubbles,'pointer scrolling resumes normal caret dismissal');
  await bubbles.event('keydown',{key:'Tab'});input.focus();await bubbles.event('pointerdown',{pointerType:'touch'});await bubbles.event('scroll');
  assert.equal(f.document.activeElement,bubbles,'touch reading also ends keyboard reveal protection');
  const selection={isCollapsed:false,anchorNode:bubbles};f.view.getSelection=()=>selection;
  f.find('companion-pet').focus();await bubbles.event('scroll');assert.equal(f.document.activeElement,f.find('companion-pet'));assert.equal(f.view.getSelection(),selection);
  f.api.dispose();
});

test('heartbeat renders preserve selected answer text and selecting it does not open the composer',async()=>{
  let seed=true;const saved={...thread(),messages:[{id:ids(98),role:'user',text:'A preserved question.'},{...assistant('Select part of this preserved answer.'),reply_to:ids(98)}]};
  const f=fixture({handler:path=>{
    if(path.endsWith('/presence')){const event=seed?'seed-selection':null;seed=false;return {status:200,value:{owner:true,pending_event_id:event}};}
    if(path.endsWith('/proactive'))return {status:200,value:{thread:saved}};
    if(path.startsWith('/api/companion/history'))return {status:200,value:{threads:[saved]}};
    return null;
  }});
  await f.enable();const speech=f.find('companion-speech'),text=f.find('companion-speech-text'),user=f.find('companion-user-bubble'),writes=[text.textWrites,user.textWrites];
  const selection={isCollapsed:false,anchorNode:text};f.view.getSelection=()=>selection;
  await f.view.event('focus');await drain();assert.deepEqual([text.textWrites,user.textWrites],writes,'a heartbeat must not replace unchanged text nodes and clear selection');
  const reads=f.calls.filter(call=>call.path.startsWith('/api/companion/history')).length;await speech.click();await drain();
  assert.equal(f.find('companion-compose').hidden,true);assert.equal(f.calls.filter(call=>call.path.startsWith('/api/companion/history')).length,reads);
  selection.isCollapsed=true;await speech.click();await drain();assert.equal(f.find('companion-compose').hidden,false);assertNoPanelChrome(f);f.api.dispose();
});

test('missing Say routes explain the service restart for structured and non-JSON HTTP errors',async()=>{
  for(const locale of ['en','zh'])for(const status of [404,405])for(const nonJson of [false,true]){
    const f=fixture({locale,handler:path=>path.endsWith('/say')?{status,value:{error:status===404?'NOT_FOUND':'METHOD_NOT_ALLOWED'},...(nonJson?{jsonError:new SyntaxError('Unexpected token < in private proxy diagnostics')}:{})}:null});
    await f.enable();await f.menu();await f.menuItem(companionText(locale).say).click();await drain();
    assert.ok(companionText(locale).serviceRestart,'missing-route recovery has a dedicated localized message');
    assert.equal(f.find('companion-speech').textContent,companionText(locale).serviceRestart);
    assert.notEqual(f.find('companion-speech').textContent,companionText(locale).failed);
    assert.doesNotMatch(f.find('companion-bubbles').textContent,/NOT_FOUND|METHOD_NOT_ALLOWED|SyntaxError|private proxy/);
    assert.equal(f.calls.filter(call=>call.path.endsWith('/say')).length,1,'missing routes do not retry generation');assertNoPanelChrome(f);f.api.dispose();
  }
  assert.equal(companionText('zh').serviceRestart,'桌宠服务需要重启，请重启日记应用后再聊。');
  assert.equal(companionErrorKey({code:'COMPANION_THREAD_NOT_FOUND',httpStatus:503}),'failed','a missing conversation is not a missing service route');
});

test('pending Say appends thinking while retaining the complete previous conversation',async()=>{
  let finish,seed=true;const waiting=new Promise(resolve=>{finish=resolve;}),saved={...thread(),messages:[{id:ids(78),role:'user',text:'An earlier user question.'},{...assistant('An earlier assistant remark.'),reply_to:ids(78)}]};
  const f=fixture({handler:path=>{
    if(path.endsWith('/presence')){const event=seed?'seed-event':null;seed=false;return {status:200,value:{owner:true,pending_event_id:event}};}
    if(path.endsWith('/proactive'))return {status:200,value:{thread:saved}};
    if(path.endsWith('/say'))return waiting;
    return null;
  }});
  await f.enable();assert.equal(f.find('companion-speech').textContent,'An earlier assistant remark.');await f.menu();
  const generating=f.menuItem(companionText('en').say).click();await drain();
  assert.equal(f.find('companion-thinking').hidden,false);assert.equal(f.find('companion-speech').hidden,false);
  assert.equal(f.find('companion-user-bubble').hidden,false,'waiting must not erase the earlier question');
  assert.deepEqual(f.messages().map(node=>node.textContent),['An earlier user question.','An earlier assistant remark.']);
  assert.equal(f.find('companion-compose').hidden,true);assert.equal(f.find('companion-root').dataset.emotion,'thinking');
  finish({status:200,value:{thread:{...thread('A new simulated remark.'),id:ids(21)}}});await generating;await drain();
  assert.equal(f.find('companion-speech').textContent,'A new simulated remark.');assert.equal(f.find('companion-thinking').hidden,true);assertNoPanelChrome(f);f.api.dispose();
});

test('a later automatic generation replaces an earlier error with thinking while its reply is pending',async()=>{
  let sync=false,finish;const waiting=new Promise(resolve=>{finish=resolve;});
  const f=fixture({handler:path=>path.endsWith('/presence')?{status:200,value:{owner:true,pending_event_id:sync?'later-sync':null}}:path.endsWith('/say')?{status:503,value:{error:'LOCKED'}}:path.endsWith('/proactive')?waiting:null});
  await f.enable();await f.menu();await f.menuItem(companionText('en').say).click();assert.equal(f.find('companion-speech').textContent,companionText('en').busy);
  sync=true;await f.view.event('focus');await drain();assert.equal(f.calls.filter(call=>call.path.endsWith('/proactive')).length,1);
  assert.equal(f.find('companion-thinking').hidden,false);assert.equal(f.find('companion-speech'),undefined,'the previous failure must not mask progress on the new generation');
  finish({status:200,value:{thread:thread('A later simulated response.')}});await drain();assert.equal(f.find('companion-speech').textContent,'A later simulated response.');assertNoPanelChrome(f);f.api.dispose();
});

test('exhausted contention reports busy without retrying Say or losing its source conversation',async()=>{
  for(const code of ['LOCKED','USER_DATA_BUSY','COMPANION_BUSY']){
    let seed=true;const saved=thread('Keep the original conversation.');
    const f=fixture({handler:(path,body)=>{
      if(path.endsWith('/presence')){const event=seed?'seed-event':null;seed=false;return {status:200,value:{owner:true,pending_event_id:event}};}
      if(path.endsWith('/proactive'))return {status:200,value:{thread:saved}};
      if(path.startsWith('/api/companion/history'))return {status:200,value:{threads:[saved],availability:{ready:true}}};
      if(path.endsWith('/say'))return {status:code==='LOCKED'?503:409,value:{error:code}};
      if(path.endsWith('/chat'))return {status:200,value:{thread:{...saved,messages:[...saved.messages,{id:body.request_id,request_id:body.request_id,role:'user',text:body.text}, {...assistant('A simulated follow-up.'),id:ids(82),reply_to:body.request_id}]}}};
      return null;
    }});
    await f.enable();await f.menu();await f.menuItem(companionText('en').say).click();await drain();
    assert.equal(f.find('companion-speech').textContent,companionText('en').busy,code);
    assert.equal(f.find('companion-thinking').hidden,true);assert.equal(f.calls.filter(call=>call.path.endsWith('/say')).length,1,'the frontend never automatically repeats model generation');
    await f.open();const input=f.find('companion-input');input.value='Continue our original thread';await input.event('input');await f.find('companion-send').click();
    assert.equal(f.calls.find(call=>call.path.endsWith('/chat')).body.thread_id,saved.id);assert.equal(f.find('companion-speech').textContent,'A simulated follow-up.');assertNoPanelChrome(f);f.api.dispose();
  }
});

test('chat contention before saving retains the user draft and request identity for an explicit retry',async()=>{
  for(const code of ['LOCKED','USER_DATA_BUSY']){
    let attempts=0;const f=fixture({handler:(path,body)=>{
      if(!path.endsWith('/chat'))return null;
      if(++attempts===1)return {status:code==='LOCKED'?503:409,value:{error:code}};
      return {status:200,value:{thread:{...thread('A simulated recovery.'),id:body.thread_id,messages:[{id:body.request_id,request_id:body.request_id,role:'user',text:body.text}, {...assistant('A simulated recovery.'),id:ids(92),reply_to:body.request_id}]}}};
    }});
    await f.enable();await f.open();const input=f.find('companion-input');input.value='请保留这条还没保存的消息';await input.event('input');await f.find('companion-send').click();await drain();
    assert.equal(input.value,'请保留这条还没保存的消息');assert.equal(f.find('companion-compose').hidden,false);assert.equal(f.find('companion-speech').textContent,companionText('en').busy);
    assert.equal(f.calls.filter(call=>call.path.endsWith('/chat')).length,1);await f.find('companion-send').click();await drain();
    const sends=f.calls.filter(call=>call.path.endsWith('/chat'));assert.equal(sends.length,2);assert.deepEqual(sends[0].body,sends[1].body,'only the user triggers a retry, reusing the unsaved request identity');
    assert.equal(input.value,'');assert.equal(f.find('companion-user-bubble').textContent,'请保留这条还没保存的消息');assert.equal(f.find('companion-speech').textContent,'A simulated recovery.');assertNoPanelChrome(f);f.api.dispose();
  }
});
