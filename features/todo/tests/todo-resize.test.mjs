import test from 'node:test';
import assert from 'node:assert/strict';
import { installTodoResize } from '../web/resize.js';

function fixture({stored=null,viewport=800}={}) {
  const events=new Map(),documentEvents=new Map(),changes=[],storage=new Map(stored===null?[]:[['aidiary-todo-height-v1',stored]]);
  const section={hidden:false,style:{},append(node){this.divider=node;}};
  const divider={attributes:{},events:new Map(),setAttribute(key,value){this.attributes[key]=value;},removeAttribute(key){delete this.attributes[key];},focus(){},setPointerCapture(id){this.capture=id;},releasePointerCapture(){this.capture=null;},addEventListener(name,fn){this.events.set(name,fn);}};
  const document={createElement:()=>divider,addEventListener(name,fn){documentEvents.set(name,fn);}};
  const view={localStorage:{getItem:key=>storage.get(key)||null,setItem:(key,value)=>storage.set(key,value)},addEventListener(name,fn){events.set(name,fn);}};
  const controller=installTodoResize({document,view,section,translate:key=>key,viewportHeight:()=>viewport,onChange:(next,previous)=>changes.push({next,previous})});
  const event=(key,value={},source=divider.events)=>{const e={button:0,pointerId:1,buttons:1,preventDefault(){this.defaultPrevented=true;},stopPropagation(){},...value};source.get(key)?.(e);return e;};
  return {controller,divider,section,storage,changes,event,windowEvent:(key,value)=>event(key,value,events),documentEvent:(key,value)=>event(key,value,documentEvents),set viewport(value){viewport=value;}};
}

test('top divider grows upward, clamps both bounds and saves only on release',()=>{
  const f=fixture();assert.equal(f.controller.height,132);assert.equal(f.divider.attributes.role,'separator');
  f.event('pointerdown',{clientY:668});f.windowEvent('pointermove',{clientY:568});assert.equal(f.controller.height,232);assert.equal(f.storage.size,0);
  f.windowEvent('pointermove',{clientY:-2000});assert.equal(f.controller.height,640);
  f.windowEvent('pointermove',{clientY:3000});assert.equal(f.controller.height,72);
  f.windowEvent('pointermove',{clientY:500});f.windowEvent('pointerup');assert.equal(f.controller.height,300);assert.equal(f.storage.get('aidiary-todo-height-v1'),'300');assert.equal(f.divider.capture,null);
});

test('Escape, pointer cancellation, lost capture and blur restore the original height',()=>{
  for(const trigger of ['Escape','pointercancel','lostpointercapture','blur','pagehide','buttons']){
    const f=fixture({stored:'180'});f.event('pointerdown',{clientY:500});f.windowEvent('pointermove',{clientY:450});
    if(trigger==='Escape')f.documentEvent('keydown',{key:'Escape'});
    else if(trigger==='lostpointercapture')f.event(trigger);
    else if(trigger==='buttons')f.windowEvent('pointermove',{clientY:400,buttons:0});
    else f.windowEvent(trigger);
    assert.equal(f.controller.height,180,trigger);assert.equal(f.storage.get('aidiary-todo-height-v1'),'180');
    f.windowEvent('pointermove',{clientY:200});assert.equal(f.controller.height,180);
  }
});

test('unrelated pointers, secondary clicks and hidden documents cannot resize',()=>{
  const f=fixture();f.event('pointerdown',{button:2,clientY:500});f.windowEvent('pointermove',{clientY:100});assert.equal(f.controller.height,132);
  f.event('pointerdown',{clientY:500});f.windowEvent('pointermove',{pointerId:2,clientY:100});assert.equal(f.controller.height,132);
  f.windowEvent('pointerup',{pointerId:2});f.windowEvent('pointermove',{clientY:400});assert.equal(f.controller.height,232);
  f.section.hidden=true;f.windowEvent('pointermove',{clientY:300});assert.equal(f.controller.height,132);
  f.event('pointerdown',{clientY:500});assert.equal(f.divider.attributes['data-resizing'],undefined);
});

test('keyboard resize and persisted viewport limits keep usable diary space',()=>{
  const f=fixture({stored:'400',viewport:844});assert.equal(f.controller.height,400);
  f.event('keydown',{key:'ArrowUp'});assert.equal(f.controller.height,416);
  f.event('keydown',{key:'ArrowDown',shiftKey:true});assert.equal(f.controller.height,376);
  f.event('keydown',{key:'End'});assert.equal(f.controller.height,684);
  f.viewport=400;f.controller.refresh();assert.equal(f.controller.height,240);assert.equal(f.divider.attributes['aria-valuemax'],'240');
  f.viewport=844;f.controller.refresh();assert.equal(f.controller.height,684);
  f.event('keydown',{key:'Home'});assert.equal(f.controller.height,72);
  for(const stored of ['garbage','0','900',null])assert.equal(fixture({stored}).controller.height,132);
});
