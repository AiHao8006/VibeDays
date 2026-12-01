import test from 'node:test';
import assert from 'node:assert/strict';
import { createTodoDocument } from '../web/todos.js';
import { createTranslator } from '../web/i18n.js';
import { referenceId, resolveProjectReference } from '../web/project-reference.js';

const day='2026-10-14';
const original={id:'one',project_id:'a',project_name:'Alpha',text:'Finish export',completed:false};
const copy=value=>structuredClone(value);
const selected=input=>input.getAttribute('data-text-editing')==='false';
const child=(node,className)=>node.children.find(value=>value.className.split(' ').includes(className));
const project=row=>child(child(row,'todo-project-field'),'todo-project'),measure=row=>child(child(row,'todo-project-field'),'todo-project-measure'),text=row=>child(row,'todo-text'),remove=row=>child(row,'todo-remove'),move=row=>child(row,'todo-drag-handle');
function fixture({initial=[original],handler=null,storage=new Map(),viewOnly=false,projects=[{id:'a',name:'Alpha'},{id:'b',name:'Beta'}],aliases={},referenceProjects=[],locale='en',color=id=>id==='a'?'#ad4772':id==='b'?'#32754d':null}={}) {
  class Node {
    constructor(tag){this.tagName=tag;this.children=[];this.className='';this.attributes={};this.dataset={};this.value='';this.style={setProperty(key,value){this[key]=value;}};this.events=new Map();}
    append(...nodes){for(const node of nodes){node.parent=this;this.children.push(node);}}
    insertBefore(node,next){if(node===next)return;if(node.parent)node.remove();const index=this.children.indexOf(next);node.parent=this;this.children.splice(index<0?this.children.length:index,0,node);}
    get nextSibling(){return this.parent?.children[this.parent.children.indexOf(this)+1]||null;}
    remove(){if(this.parent)this.parent.children=this.parent.children.filter(node=>node!==this);this.parent=null;}
    setAttribute(key,value){this.attributes[key]=String(value);}
    getAttribute(key){return this.attributes[key]??null;}
    removeAttribute(key){delete this.attributes[key];}
    contains(node){return node===this||this.children.some(child=>child.contains(node));}
    getBoundingClientRect(){return this.rect||(this.className==='todo-editor'?{left:80,right:700,width:620,top:60,bottom:600,height:540}:{left:100,right:200,width:100,top:100,bottom:125,height:25});}
    addEventListener(key,fn){if(!this.events.has(key))this.events.set(key,[]);this.events.get(key).push(fn);}
    async dispatch(key,event={}){event.target??=this;event.preventDefault??=()=>{event.defaultPrevented=true;};event.stopPropagation??=()=>{event.propagationStopped=true;};for(const fn of this.events.get(key)||[])await fn(event);if(['click','pointerdown','contextmenu','keydown'].includes(key)&&!event.propagationStopped&&this.parent)await this.parent.dispatch(key,event);return event;}
    focus(){document.activeElement=this;}
    setSelectionRange(start,end){this.selectionStart=start;this.selectionEnd=end;}
  }
  const documentEvents=new Map();
  const document={activeElement:null,createElement:tag=>new Node(tag),addEventListener(key,fn){if(!documentEvents.has(key))documentEvents.set(key,[]);documentEvents.get(key).push(fn);}},timers=new Map(),events=new Map(),calls=[],undo=[];document.body=new Node('body');
  let revision=9,entries=copy(initial),serial=0;
  const view={innerWidth:1024,innerHeight:768,clearTimeout:id=>timers.delete(id),setTimeout:fn=>{const id=++serial;timers.set(id,fn);return id;},addEventListener(key,fn){if(!events.has(key))events.set(key,[]);events.get(key).push(fn);},sessionStorage:{getItem:key=>storage.get(key)||null,setItem:(key,value)=>storage.set(key,value)}};
  const response=(value,status=200)=>({ok:status<400,status,json:async()=>copy(value)});
  const doc=date=>({schema_version:1,date,revision,entries:copy(entries),viewOnly});
  const fetch=async(url,options={})=>{
    calls.push({url,options});
    if(handler){const custom=await handler({url,options,response,doc,setEntries:value=>{entries=copy(value);},setRevision:value=>{revision=value;}});if(custom)return custom;}
    if(options.method==='POST'){
      const body=JSON.parse(options.body);assert.equal(body.revision,revision);
      if(body.operations.some(operation=>operation.type==='remove'&&!entries.some(entry=>entry.id===operation.id)))return response({error:'TODO_NOT_FOUND'},404);
      for(const operation of body.operations){
        if(operation.type==='remove')entries=entries.filter(entry=>entry.id!==operation.id);
        else if(operation.type==='reorder'){
          assert.deepEqual([...operation.ids].sort(),entries.map(entry=>entry.id).sort());assert.ok(entries.some(entry=>entry.id===operation.id));
          assert.deepEqual(operation.ids.filter(id=>id!==operation.id),entries.map(entry=>entry.id).filter(id=>id!==operation.id));
          const byId=new Map(entries.map(entry=>[entry.id,entry]));entries=operation.ids.map(id=>byId.get(id));
        }
        else{const entry={...operation.entry,completed:false},index=entries.findIndex(value=>value.id===entry.id);if(entry.project_ref){const project=resolveProjectReference(entry.project_ref,{projects,aliases});entry.project_id=project?.id||referenceId(entry.project_ref);entry.project_name=project?.name||referenceId(entry.project_ref);}if(index<0)entries.push(entry);else entries[index]=entry;}
      }
      revision=revision===9?2:revision+1;return response({...doc(body.date),undo_token:`todo-${revision}`});
    }
    return response(doc(new URL(url,'http://fixture').searchParams.get('date')));
  };
  const controller=createTodoDocument({document,view,fetch,translate:createTranslator(locale),projects:()=>projects,projectAliases:()=>aliases,projectReferences:()=>referenceProjects,color,recordUndo:receipt=>undo.push(receipt)});
  const editor=()=>child(controller.section,'todo-editor'),rows=()=>editor().children.filter(node=>node.className.split(' ').includes('todo-row'));
  return {controller,calls,undo,document,storage,rows,editor,response,doc,view,menu:()=>child(document.body,'todo-context-menu'),options:()=>child(document.body,'todo-project-options'),async documentEvent(key,event={}){event.preventDefault??=()=>{event.defaultPrevented=true;};for(const fn of documentEvents.get(key)||[])await fn(event);return event;},async viewEvent(key,event={}){for(const fn of events.get(key)||[])await fn(event);},set entries(value){entries=copy(value);},get entries(){return entries;},set revision(value){revision=value;},get revision(){return revision;},async timers(){const all=[...timers.values()];timers.clear();for(const fn of all)await fn();},pagehide(){for(const fn of events.get('pagehide')||[])fn();}};
}

test('disabled todos do not read or write; enabled document preserves row, focus, text and inner scroll across polling',async()=>{
  const f=fixture();await f.controller.configure(false,day);assert.equal(f.calls.length,0);assert.equal(f.controller.section.hidden,true);
  await f.controller.configure(true,day);const row=f.rows()[0],input=text(row),editor=f.editor();
  input.focus();input.value='Finish export and preview';await input.dispatch('input');editor.scrollTop=27;await f.controller.load();
  assert.equal(f.rows()[0],row);assert.equal(f.document.activeElement,input);assert.equal(input.value,'Finish export and preview');assert.equal(editor.scrollTop,27);
  await f.timers();assert.equal(f.entries[0].text,input.value);assert.equal(f.calls.filter(call=>call.options.method==='POST').length,1);
});

test('wrapping task fields preserve long text, normalize pasted line breaks and keep Enter as confirmation',async()=>{
  const f=fixture();await f.controller.configure(true,day);const row=f.rows()[0],input=text(row);
  await input.dispatch('pointerdown');input.focus();
  const first='Long task with 中文内容 and an_unbroken_identifier_'.repeat(12),raw=first+'\r\nNext\nstep';
  input.value=raw;input.setSelectionRange(raw.length,raw.length);await input.dispatch('input');
  assert.equal(input.value,first+' Next step');assert.equal(input.selectionStart,input.value.length);
  const event=await input.dispatch('keydown',{key:'Enter'});assert.equal(event.defaultPrevented,true);assert.equal(selected(input),true);
  await f.controller.flushEdits();assert.equal(f.entries[0].text,first+' Next step');assert.equal(f.rows().length,1);assert.equal(f.rows()[0],row);assert.equal(f.document.activeElement,input);
});

test('manual project names resolve existing identities, preserve project colors, and allow repeated entries',async()=>{
  const f=fixture({initial:[]});await f.controller.configure(true,day);
  f.controller.appendProject();let row=f.rows()[0];project(row).value='Alpha';await project(row).dispatch('input');text(row).value='One';await text(row).dispatch('input');
  assert.equal(row.style['--project-color'],'#ad4772');await f.timers();assert.equal(f.entries[0].project_id,'a');
  f.controller.appendProject({id:'a',name:'Alpha'});row=f.rows()[1];text(row).value='Two';await text(row).dispatch('input');await f.timers();
  assert.equal(f.entries.length,2);assert.ok(f.entries.every(entry=>entry.project_id==='a'));
  f.controller.appendProject();row=f.rows()[2];project(row).value='New topic';await project(row).dispatch('input');text(row).value='Three';await text(row).dispatch('input');await f.timers();
  assert.equal(f.entries[2].project_id,'manual:New%20topic');
});

test('project fields retain full names and synchronize their glyph measure without replacing the active control',async()=>{
  const fullName='HealthyUse 健康使用应用 / 跨端日记系统',f=fixture({initial:[{...original,project_name:fullName}],projects:[]});await f.controller.configure(true,day);
  const row=f.rows()[0],input=project(row),mirror=measure(row);assert.equal(input.tagName,'textarea');assert.equal(input.rows,1);assert.equal(input.value,fullName);assert.equal(mirror.textContent,fullName+'\u200b');assert.equal(mirror.getAttribute('aria-hidden'),'true');
  input.focus();input.value='Go';input.setSelectionRange(1,1);await input.dispatch('input');assert.equal(mirror.textContent,'Go\u200b');await f.controller.load();
  assert.equal(f.rows()[0],row);assert.equal(project(row),input);assert.equal(f.document.activeElement,input);assert.equal(input.selectionStart,1);assert.equal(input.value,'Go');assert.equal(mirror.textContent,'Go\u200b');
  await f.controller.flush();f.document.activeElement=null;f.entries=[{...f.entries[0],project_name:'跨端日记系统 — 同步与导出'}];f.revision=19;await f.controller.load();
  assert.equal(project(f.rows()[0]),input);assert.equal(input.value,'跨端日记系统 — 同步与导出');assert.equal(mirror.textContent,input.value+'\u200b');
  input.value='';await input.dispatch('input');assert.equal(mirror.textContent,input.placeholder+'\u200b');
});

test('project renames follow stable IDs across polling without writes or changing completion and order',async()=>{
  const catalog=[{id:'a',name:'Alpha renamed'},{id:'b',name:'Beta'}],completed={...original,completed:true,completion:{reason:'Existing verified result'},position:{rank:'1/1'}};
  const f=fixture({initial:[completed,{...original,id:'two',project_id:'b',project_name:'Beta'}],projects:catalog});await f.controller.configure(true,day);
  const row=f.rows()[0],input=project(row);assert.equal(input.value,'Alpha renamed');assert.equal(measure(row).textContent,'Alpha renamed\u200b');assert.match(row.className,/completed/);
  input.focus();assert.equal(selected(input),true);catalog[0].name='Alpha latest';await f.controller.load();
  assert.equal(project(row),input);assert.equal(f.document.activeElement,input);assert.equal(input.value,'Alpha latest');assert.match(row.className,/completed/);
  assert.deepEqual(f.entries,[completed,{...original,id:'two',project_id:'b',project_name:'Beta'}]);assert.deepEqual(f.rows().map(node=>node.dataset.todoId),['one','two']);
  assert.equal(f.calls.filter(call=>call.options.method==='POST').length,0);
});

test('text edits after a rename keep the project ID even when an old name belongs to another project',async()=>{
  const catalog=[{id:'a',name:'Alpha'},{id:'b',name:'Beta'}],f=fixture({projects:catalog});await f.controller.configure(true,day);
  // The text input can receive an edit before the next render of a new catalog.
  catalog[0].name='Alpha renamed';catalog[1].name='Alpha';const row=f.rows()[0];text(row).value='Finish export and preview';await text(row).dispatch('input');await f.controller.flush();
  assert.equal(f.entries[0].project_id,'a');assert.equal(f.entries[0].project_name,'Alpha renamed');assert.equal(f.entries[0].text,'Finish export and preview');assert.equal(project(row).value,'Alpha renamed');
  const restored=fixture({initial:f.entries,projects:catalog});await restored.controller.configure(true,day);assert.equal(project(restored.rows()[0]).value,'Alpha renamed');
});

test('project renames preserve active project edits and fall back for manual or unavailable identities',async()=>{
  const catalog=[{id:'a',name:'Alpha'}],f=fixture({projects:catalog});await f.controller.configure(true,day);const input=project(f.rows()[0]);
  input.focus();await input.dispatch('keydown',{key:'F2'});input.value='Unconfirmed IME input';input.setSelectionRange(3,3);catalog[0].name='Alpha renamed';await f.controller.load();
  assert.equal(input.value,'Unconfirmed IME input');assert.equal(input.selectionStart,3);assert.equal(selected(input),false);
  input.value='My own heading';await input.dispatch('input');await f.controller.flush();assert.equal(f.entries[0].project_id,'manual:My%20own%20heading');
  catalog[0].name='My own heading';f.document.activeElement=null;await f.controller.load();assert.equal(input.value,'My own heading');
  f.entries=[{...original,project_id:'missing',project_name:'Saved heading'}];f.revision=20;await f.controller.load();assert.equal(input.value,'Saved heading');
});

test('linked rows retain their original reference through catalog regrouping, polling and task edits',async()=>{
  const catalog=[{id:'a',name:'Current project'}],aliases={'old-group':'a'},linked={...original,project_ref:'old-group',project_id:'a',project_name:'Current project',content_hash:'unchanged-storage'};
  const f=fixture({initial:[linked],projects:catalog,aliases});await f.controller.configure(true,day);const row=f.rows()[0],input=text(row);
  input.focus();input.value='Unsaved linked task';await input.dispatch('input');
  catalog[0]={id:'canonical',name:'Regrouped project'};aliases['old-group']='canonical';f.entries=[{...linked,project_id:'canonical',project_name:'Regrouped project'}];f.revision=21;await f.controller.load();
  assert.equal(f.rows()[0],row);assert.equal(project(row).value,'Regrouped project');assert.equal(input.value,'Unsaved linked task');assert.equal(f.controller.value.conflicts.size,0);
  await f.controller.flush();const request=JSON.parse(f.calls.find(call=>call.options.method==='POST').options.body);
  assert.deepEqual(request.operations,[{type:'upsert',entry:{id:'one',project_ref:'old-group',text:'Unsaved linked task'}}]);assert.equal(f.entries[0].project_ref,'old-group');assert.equal(f.entries[0].project_id,'canonical');
});

test('linked drafts and pending writes persist references without catalog names and recover with the latest name',async()=>{
  const storage=new Map(),catalog=[{id:'a',name:'Current project'}],aliases={'old-group':'a'},linked={...original,project_ref:'old-group',project_name:'Current project'};
  const f=fixture({initial:[linked],projects:catalog,aliases,storage,handler:async({options,response})=>options.method==='POST'?response({error:'offline'},503):null});await f.controller.configure(true,day);
  text(f.rows()[0]).value='Recover this draft';await text(f.rows()[0]).dispatch('input');await f.controller.flush();
  const saved=JSON.parse(storage.get('aidiary-todo-drafts-v1'))[0];assert.deepEqual(saved.pending[0].entry,{id:'one',project_ref:'old-group',text:'Recover this draft'});
  for(const entry of [...saved.drafts,...saved.bases.map(([,entry])=>entry),...saved.attempted.map(([,entry])=>entry)]){assert.equal(entry.project_ref,'old-group');assert.equal(Object.hasOwn(entry,'project_name'),false);assert.equal(Object.hasOwn(entry,'project_id'),false);}
  catalog[0].name='Latest recovered project';const g=fixture({initial:[{...linked,project_name:catalog[0].name}],projects:catalog,aliases,storage});await g.controller.configure(true,day);
  assert.equal(project(g.rows()[0]).value,'Latest recovered project');assert.equal(text(g.rows()[0]).value,'Recover this draft');assert.equal(g.controller.value.conflicts.size,0);await g.timers();assert.equal(g.entries[0].project_ref,'old-group');assert.equal(g.entries[0].text,'Recover this draft');
});

test('manual exact names bind only unique projects while explicit suggestions disambiguate identical names',async()=>{
  const f=fixture({initial:[],projects:[{id:'a',name:'Same name'},{id:'b',name:'Same name'}]});await f.controller.configure(true,day);f.controller.appendProject();const input=project(f.rows()[0]);
  input.value='Same name';await input.dispatch('input');assert.equal(f.controller.value.entries[0].project_id,'manual:Same%20name');assert.equal(f.controller.value.entries[0].project_ref,undefined);
  await f.options().children[1].dispatch('click');await f.controller.flush();const request=JSON.parse(f.calls.find(call=>call.options.method==='POST').options.body);
  assert.deepEqual(request.operations[0].entry,{id:f.entries[0].id,project_ref:{id:'b',members:[]},text:''});assert.equal(f.entries[0].project_id,'b');
});

test('legacy aliases bind their saved identity while unavailable and manual headings retain strings',async()=>{
  const f=fixture({initial:[{...original,project_id:'old-group',project_name:'Earlier name'},{...original,id:'missing',project_id:'unavailable',project_name:'Saved heading'},{...original,id:'manual',project_id:'manual:Current%20project',project_name:'Current project'}],projects:[{id:'a',name:'Current project'}],aliases:{'old-group':'a'}});await f.controller.configure(true,day);
  assert.equal(project(f.rows()[0]).value,'Current project');for(const row of f.rows()){text(row).value+=' edited';await text(row).dispatch('input');}await f.controller.flush();
  const entries=JSON.parse(f.calls.find(call=>call.options.method==='POST').options.body).operations.map(operation=>operation.entry);
  assert.deepEqual(entries[0],{id:'one',project_ref:{id:'old-group',members:[]},text:'Finish export edited'});assert.equal(entries[1].project_ref,undefined);assert.equal(entries[1].project_name,'Saved heading');assert.equal(entries[2].project_ref,undefined);assert.equal(entries[2].project_name,'Current project');
});

test('server-projected linked names work without a loaded catalog and never become saved todo strings',async()=>{
  const f=fixture({initial:[{...original,project_ref:'source/project',project_id:'current-group',project_name:'Server project name'}],projects:[]});await f.controller.configure(true,day);const row=f.rows()[0];assert.equal(project(row).value,'Server project name');
  text(row).value='Linked task';await text(row).dispatch('input');assert.equal(project(row).value,'Server project name');assert.deepEqual(f.controller.value.pending.get('one').entry,{id:'one',project_ref:'source/project',text:'Linked task'});await f.controller.flush();
  assert.deepEqual(JSON.parse(f.calls.find(call=>call.options.method==='POST').options.body).operations[0].entry,{id:'one',project_ref:'source/project',text:'Linked task'});
});

test('a changed authoritative content hash still conflicts while derived names and IDs do not',async()=>{
  const linked={...original,project_ref:'a',content_hash:'first-version'},f=fixture({initial:[linked]});await f.controller.configure(true,day);text(f.rows()[0]).value='Local draft';await text(f.rows()[0]).dispatch('input');
  f.entries=[{...linked,content_hash:'remote-version'}];f.revision=24;await f.controller.load();assert.equal(f.controller.value.conflicts.has('one'),true);assert.equal(text(f.rows()[0]).value,'Local draft');await f.controller.flush();assert.equal(f.calls.filter(call=>call.options.method==='POST').length,0);
});

test('anchored references survive corrected raw project IDs and preserve every member across edits',async()=>{
  const reference={id:'old-hash',members:['source/native-project']},catalog=[{id:'a',name:'Before correction',sources:[{source_id:'source',project_id:'native-project'}]}],aliases={'old-hash':'a'},linked={...original,project_ref:reference,project_name:'Before correction',content_hash:'stored-version'};
  const f=fixture({initial:[linked],projects:catalog,aliases});await f.controller.configure(true,day);const row=f.rows()[0];
  catalog[0]={id:'corrected-hash',name:'After correction',members:['source/native-project']};f.entries=[{...linked,project_id:'corrected-hash',project_name:'After correction'}];await f.controller.load();assert.equal(project(row).value,'After correction');
  text(row).value='Keep the anchored project';await text(row).dispatch('input');await f.controller.flush();assert.deepEqual(JSON.parse(f.calls.find(call=>call.options.method==='POST').options.body).operations[0].entry,{id:'one',project_ref:reference,text:'Keep the anchored project'});assert.deepEqual(f.entries[0].project_ref,reference);assert.equal(f.entries[0].project_id,'corrected-hash');
});

test('split anchored groups never follow an old alias to one of several current projects',async()=>{
  const reference={id:'former-group',members:['source/first','source/second']},catalog=[{id:'a',name:'First current project',members:['source/first']},{id:'b',name:'Second current project',members:['source/second']}],linked={...original,project_ref:reference,project_id:'former-group',project_name:'Unavailable former group'};
  const f=fixture({initial:[linked],projects:catalog,aliases:{'former-group':'a'}});await f.controller.configure(true,day);const row=f.rows()[0];assert.equal(project(row).value,'Unavailable former group');assert.equal(row.style['--project-color'],'#8c8d87');
  text(row).value='Do not guess the split';await text(row).dispatch('input');await f.controller.flush();assert.deepEqual(JSON.parse(f.calls.find(call=>call.options.method==='POST').options.body).operations[0].entry,{id:'one',project_ref:reference,text:'Do not guess the split'});
});

test('a same-name split keeps a readable heading and timeline color without rebinding the original three-member reference',async()=>{
  const reference={id:'project-c62f7339067fb4c1fbf39d39',members:['first/native','second/native','third/native']},catalog=[{id:'a',name:'AIdiary',members:['first/native','second/native']},{id:'b',name:'AIdiary',members:['third/native']}],linked={...original,project_ref:reference,project_id:reference.id,project_name:reference.id};
  const f=fixture({initial:[linked],projects:catalog});await f.controller.configure(true,day);const row=f.rows()[0];assert.equal(project(row).value,'AIdiary');assert.equal(row.style['--project-color'],'#ad4772');assert.equal(resolveProjectReference(reference,{projects:catalog}),null);assert.equal(f.calls.some(call=>call.options.method==='POST'),false);
  text(row).value='Keep the original whole project';await text(row).dispatch('input');await f.controller.flush();assert.deepEqual(JSON.parse(f.calls.find(call=>call.options.method==='POST').options.body).operations[0].entry,{id:'one',project_ref:reference,text:'Keep the original whole project'});
});

test('reference-only reads reuse the host catalog and never require duplicated project names or IDs',async()=>{
  const reference={id:'former-group',members:['first/native','second/native','third/native']},catalog=[{id:'a',name:'AIdiary',members:['first/native','second/native']},{id:'b',name:'AIdiary',members:['third/native']}],raw={id:'one',project_ref:reference,text:'Keep this raw linked task',completed:false,content_hash:'stored-content'};
  const f=fixture({initial:[raw],projects:catalog,handler:async({options,response,doc})=>{if(!options.method)return response({...doc(day),entries:doc(day).entries.map(entry=>{const {project_id,project_name,project_color_id,...raw}=entry;return entry.project_ref?raw:entry;})});}});await f.controller.configure(true,day);const row=f.rows()[0];assert.equal(project(row).value,'AIdiary');assert.equal(row.style['--project-color'],'#ad4772');assert.equal(text(row).value,raw.text);assert.deepEqual(f.entries,[raw]);
  text(row).value='Edited through reference-only reads';await text(row).dispatch('input');await f.controller.flush();await f.controller.load();assert.equal(project(row).value,'AIdiary');assert.equal(text(row).value,'Edited through reference-only reads');assert.equal(f.controller.value.conflicts.size,0);assert.ok(f.calls.filter(call=>!call.options.method).every(call=>new URL(call.url,'http://fixture').searchParams.get('representation')==='references'));assert.deepEqual(JSON.parse(f.calls.find(call=>call.options.method==='POST').options.body).operations[0].entry,{id:'one',project_ref:reference,text:'Edited through reference-only reads'});
});

test('fresh readers retain an exact historical heading across later integrations with divergent split names',async()=>{
  const reference={id:'former-group',members:['first/native','second/native','third/native']},linked={...original,project_ref:reference,project_id:reference.id,project_name:''},catalog=[{id:'a',name:'AIdiary frontend',members:['first/native','second/native']},{id:'b',name:'AIdiary processing',members:['third/native']}],referenceProjects=[{id:reference.id,name:'AIdiary',members:reference.members}];
  for(let generation=0;generation<2;generation++){
    catalog[0].name='AIdiary frontend '+generation;const f=fixture({initial:[linked],projects:catalog,referenceProjects});await f.controller.configure(true,day);const row=f.rows()[0];assert.equal(project(row).value,'AIdiary');assert.equal(row.style['--project-color'],'#8c8d87');await f.controller.load();assert.equal(project(row).value,'AIdiary');assert.deepEqual(f.entries,[linked]);assert.equal(f.calls.some(call=>call.options.method==='POST'),false);
  }
});

test('unavailable linked headings are translated and never expose internal reference IDs',async()=>{
  const reference={id:'project-c62f7339067fb4c1fbf39d39',members:['missing/native']};
  for(const [locale,expected] of [['en','Unavailable project'],['zh','项目暂不可用']]){
    const f=fixture({initial:[{...original,project_ref:reference,project_id:reference.id,project_name:reference.id}],projects:[],locale});await f.controller.configure(true,day);const row=f.rows()[0];assert.equal(project(row).value,expected);assert.equal(measure(row).textContent,expected+'\u200b');assert.equal(row.style['--project-color'],'#8c8d87');assert.equal(f.calls.some(call=>call.options.method==='POST'),false);
  }
  const named=fixture({initial:[{...original,project_ref:'custom-project',project_name:'custom-project'}],projects:[]});await named.controller.configure(true,day);assert.equal(project(named.rows()[0]).value,'custom-project');
});

test('derived project colors never conflict with unsaved text or enter durable drafts',async()=>{
  const reference={id:'former-group',members:['missing/native']},linked={...original,project_ref:reference,project_id:reference.id,project_name:'Server heading',project_color_id:'a',content_hash:'same-stored-version'},f=fixture({initial:[linked],projects:[]});await f.controller.configure(true,day);const row=f.rows()[0];assert.equal(row.style['--project-color'],'#ad4772');text(row).value='Preserve this draft';await text(row).dispatch('input');
  f.entries=[{...linked,project_color_id:'b'}];f.revision=28;await f.controller.load();assert.equal(f.controller.value.conflicts.size,0);assert.equal(text(row).value,'Preserve this draft');const saved=JSON.parse(f.storage.get('aidiary-todo-drafts-v1'))[0];assert.equal(Object.hasOwn(saved.drafts[0],'project_color_id'),false);assert.equal(Object.hasOwn(saved.bases[0][1],'project_color_id'),false);await f.controller.flush();assert.deepEqual(JSON.parse(f.calls.find(call=>call.options.method==='POST').options.body).operations[0].entry,{id:'one',project_ref:reference,text:'Preserve this draft'});
});

test('a cached presentation label never crosses distinct member sets that reuse the same internal ID',async()=>{
  const reference={id:'a',members:['first/native']},f=fixture({initial:[{...original,project_ref:reference,project_name:'Earlier readable project',project_color_id:'a'}],projects:[]});await f.controller.configure(true,day);assert.equal(project(f.rows()[0]).value,'Earlier readable project');assert.equal(f.rows()[0].style['--project-color'],'#ad4772');
  for(const changed of [{id:'a',members:['other/native']},{id:'b',members:['first/native']}]){f.entries=[{...original,project_ref:changed,project_name:''}];await f.controller.load();assert.equal(project(f.rows()[0]).value,'Unavailable project');assert.equal(f.rows()[0].style['--project-color'],'#8c8d87');}
});

test('a historical heading keeps an API-projected color instead of masking it with its readable name',async()=>{
  const reference={id:'former-group',members:['first/native','second/native']},catalog=[{id:'a',name:'Current interface',members:['first/native']},{id:'b',name:'Current processing',members:['second/native']}],referenceProjects=[{id:reference.id,name:'AIdiary',members:reference.members}],f=fixture({initial:[{id:'one',project_ref:reference,project_color_id:'a',text:'Keep this task',completed:false}],projects:catalog,referenceProjects});await f.controller.configure(true,day);const row=f.rows()[0];assert.equal(project(row).value,'AIdiary');assert.equal(row.style['--project-color'],'#ad4772');
  text(row).value='Edited historical task';await text(row).dispatch('input');assert.equal(row.style['--project-color'],'#ad4772');assert.deepEqual(f.controller.value.pending.get('one').entry,{id:'one',project_ref:reference,text:'Edited historical task'});const saved=JSON.parse(f.storage.get('aidiary-todo-drafts-v1'))[0];assert.equal(Object.hasOwn(saved.drafts[0],'project_color_id'),false);
});

test('reference-only polling keeps the last verified color while member metadata is temporarily unavailable',async()=>{
  const reference={id:'former-group',members:['first/native','second/native']},catalog=[{id:'a',name:'AIdiary',members:[...reference.members]}],raw={id:'one',project_ref:reference,text:'Keep the raw reference',completed:false},referenceProjects=[{id:reference.id,name:'AIdiary',members:reference.members}],f=fixture({initial:[raw],projects:catalog,referenceProjects});await f.controller.configure(true,day);const row=f.rows()[0];assert.equal(row.style['--project-color'],'#ad4772');
  catalog.splice(0,catalog.length,{id:'b',name:'Current processing',members:['second/native']});await f.controller.load();assert.equal(project(row).value,'AIdiary');assert.equal(row.style['--project-color'],'#ad4772');assert.deepEqual(f.entries,[raw]);assert.equal(f.calls.some(call=>call.options.method==='POST'),false);
});

test('historical headings do not borrow a former ID color without verified presentation evidence',async()=>{
  const reference={id:'a',members:['missing/native']},f=fixture({initial:[{id:'one',project_ref:reference,text:'Existing original identity',completed:false}],projects:[{id:'a',name:'Different project',members:['different/native']}],referenceProjects:[{id:'a',name:'AIdiary',members:reference.members}]});await f.controller.configure(true,day);assert.equal(project(f.rows()[0]).value,'AIdiary');assert.equal(f.rows()[0].style['--project-color'],'#8c8d87');
});

test('fresh anchored and memberless historical headings use only a uniquely associated same-name branch color',async()=>{
  const reference={id:'a',members:['first/native','second/native']},unrelated={id:'a',name:'AIdiary',members:['other/native']},associated={id:'b',name:'AIdiary',members:['second/native']},history=[{id:reference.id,name:'AIdiary',members:reference.members}];
  for(const saved of [reference,reference.id]){
    const raw={id:'one',project_ref:saved,text:'Keep original whole project',completed:false},f=fixture({initial:[raw],projects:[unrelated,associated],referenceProjects:history});await f.controller.configure(true,day);assert.equal(project(f.rows()[0]).value,'AIdiary');assert.equal(f.rows()[0].style['--project-color'],'#32754d');assert.deepEqual(f.entries,[raw]);assert.equal(resolveProjectReference(reference,{projects:[unrelated,associated]}),null);assert.equal(f.calls.some(call=>call.options.method==='POST'),false);
    const unavailable=fixture({initial:[raw],projects:[unrelated],referenceProjects:history});await unavailable.controller.configure(true,day);assert.equal(project(unavailable.rows()[0]).value,'AIdiary');assert.equal(unavailable.rows()[0].style['--project-color'],'#8c8d87');
  }
});

test('remembered presentation keeps its displayed color if the old color ID is later reused or removed',async()=>{
  const reference={id:'former-group',members:['first/native','second/native']},history=[{id:reference.id,name:'AIdiary',members:reference.members}];
  for(const saved of [reference,reference.id,{id:reference.id,members:[]}]){
    const catalog=[{id:'a',name:'AIdiary',members:[...reference.members]}],colors=new Map([['a','#ad4772']]),raw={id:'one',project_ref:saved,project_color_id:'a',text:'Preserve actual displayed color',completed:false},f=fixture({initial:[raw],projects:catalog,referenceProjects:history,color:id=>colors.get(id)});await f.controller.configure(true,day);const row=f.rows()[0];assert.equal(row.style['--project-color'],'#ad4772');
    catalog.splice(0,catalog.length,{id:'a',name:'Unrelated reused identity',members:['other/native']});colors.set('a','#32754d');await f.controller.load();assert.equal(project(row).value,'AIdiary');assert.equal(row.style['--project-color'],'#ad4772');const fresh=fixture({initial:[raw],projects:catalog,referenceProjects:history,color:id=>colors.get(id)});await fresh.controller.configure(true,day);assert.equal(fresh.rows()[0].style['--project-color'],'#8c8d87');colors.delete('a');await f.controller.load();assert.equal(row.style['--project-color'],'#ad4772');assert.deepEqual(f.entries,[raw]);assert.equal(f.calls.some(call=>call.options.method==='POST'),false);
  }
});

test('API color source associations accept topic redirects and a temporarily absent catalog entry',async()=>{
  const reference={id:'former-group',members:['first/old']},raw={id:'one',project_ref:reference,project_color_id:'a',project_name:'Server heading',text:'Preserve projected read',completed:false};
  for(const projects of [[],[{id:'a',name:'Current native',members:['first/new'],identity_members:['first/old']}]]){const f=fixture({initial:[raw],projects});await f.controller.configure(true,day);assert.equal(f.rows()[0].style['--project-color'],'#ad4772');}
  const unrelated=fixture({initial:[raw],projects:[{id:'a',name:'Server heading',members:['unrelated/native']}]});await unrelated.controller.configure(true,day);assert.equal(unrelated.rows()[0].style['--project-color'],'#8c8d87');
});

test('a lost save response can remove a linked row after the server enriches its reference anchors',async()=>{
  let first=true;const f=fixture({initial:[],handler:async({options,response,setEntries,setRevision})=>{
    if(options.method==='POST'&&first){first=false;const entry=JSON.parse(options.body).operations[0].entry;setEntries([{...entry,project_ref:{id:'a',members:['source/native']},project_id:'a',project_name:'Renamed remotely',completed:false}]);setRevision(13);return response({error:'lost-response'},503);}
  }});await f.controller.configure(true,day);f.controller.appendProject({id:'a',name:'Alpha'});const row=f.rows()[0];await f.controller.flush();await remove(row).dispatch('click');await remove(row).dispatch('click');await f.controller.flush();assert.equal(f.entries.length,0);assert.equal(f.controller.value.conflicts.size,0);assert.deepEqual(JSON.parse(f.calls.filter(call=>call.options.method==='POST').at(-1).options.body).operations,[{type:'remove',id:row.dataset.todoId}]);
});

test('pasted project names remain one logical title and preserve the caret after newline normalization',async()=>{
  const f=fixture({initial:[]});await f.controller.configure(true,day);f.controller.appendProject();const row=f.rows()[0],input=project(row);
  input.value='跨端\r\n日记\n系统';input.setSelectionRange(8,8);await input.dispatch('input');
  assert.equal(input.value,'跨端 日记 系统');assert.equal(input.selectionStart,7);assert.equal(input.selectionEnd,7);assert.equal(measure(row).textContent,input.value+'\u200b');
  await f.controller.flush();assert.equal(f.entries[0].project_name,'跨端 日记 系统');assert.doesNotMatch(f.entries[0].project_name,/[\r\n]/);
});

test('completed rows reopen on their first typed change before confirmation and retain ordinary removal behavior',async()=>{
  const f=fixture({initial:[{...original,completed:true}]});await f.controller.configure(true,day);
  let row=f.rows()[0];assert.match(row.className,/completed/);assert.equal(row.children[0],remove(row));assert.equal(remove(row).textContent,'×');assert.equal(row.getAttribute('data-removal-ready'),'');
  text(row).value='Finish another export';await text(row).dispatch('input');assert.doesNotMatch(row.className,/completed/);assert.equal(remove(row).textContent,'−');assert.equal(row.getAttribute('data-removal-ready'),null);assert.equal(f.calls.some(call=>call.options.method==='POST'),false);
  await f.timers();assert.equal(f.entries[0].completed,false);assert.equal(f.entries[0].text,'Finish another export');assert.equal(f.undo.length,1);assert.equal(JSON.parse(f.calls.find(call=>call.options.method==='POST').options.body).operations[0].reopen,true);
  await text(row).dispatch('keydown',{key:'Enter'});await f.controller.flush();assert.equal(f.calls.filter(call=>call.options.method==='POST').length,1);
  await remove(row).dispatch('click');assert.equal(remove(row).textContent,'×');assert.equal(row.getAttribute('data-removal-ready'),'');assert.equal(f.entries[0].completed,false);assert.equal(f.entries.length,1);assert.equal(f.calls.filter(call=>call.options.method==='POST').length,1);
  await remove(row).dispatch('click');await f.controller.flush();assert.equal(f.entries.length,0);assert.equal(f.rows().length,0);
  f.controller.appendProject({id:'a',name:'Alpha'});await f.controller.flush();f.entries=[{...f.entries[0],completed:true}];f.revision=11;await f.controller.load();row=f.rows()[0];assert.equal(remove(row).textContent,'×');await remove(row).dispatch('click');assert.equal(f.rows().length,0);await f.controller.flush();assert.equal(f.entries.length,0);
});

test('row clicks, outside clicks and blur preserve both manual and AI strike-through without writes',async()=>{
  for(const completed of [false,true])for(const target of [row=>row,move,project,text,row=>child(row,'todo-project-field'),measure])for(const event of ['pointerdown','click']){
    const saved={...original,project_ref:{id:'a',members:[]},completed,...(completed?{completion:{reason:'Reviewed evidence'}}:{})};
    const f=fixture({initial:[saved]});await f.controller.configure(true,day);const row=f.rows()[0];
    if(!completed)await remove(row).dispatch('click');
    assert.equal(row.getAttribute('data-removal-ready'),'');
    await target(row).dispatch(event);await f.documentEvent('pointerdown',{target:f.document.body});await project(row).dispatch('blur');await text(row).dispatch('blur');await f.timers();assert.equal(row.getAttribute('data-removal-ready'),'');assert.equal(remove(row).textContent,'×');
    assert.equal(project(row).value,original.project_name);assert.equal(text(row).value,original.text);
    await f.controller.flush();await f.controller.load();assert.equal(f.entries[0].completed,completed);assert.deepEqual(f.entries[0].completion,saved.completion);assert.equal(remove(row).textContent,'×');assert.equal(f.calls.some(call=>call.options.method==='POST'),false);
  }
});

test('the first IME input reopens either column while an unfinished project name keeps its original association',async()=>{
  for(const completed of [false,true])for(const column of [project,text]){
    const reference={id:'a',members:[]},f=fixture({initial:[{...original,project_ref:reference,completed}]});await f.controller.configure(true,day);const row=f.rows()[0],input=column(row);
    if(!completed)await remove(row).dispatch('click');await input.dispatch('pointerdown');input.focus();await input.dispatch('compositionstart');assert.equal(remove(row).textContent,'×');
    input.value+='文';await input.dispatch('input',{isComposing:true});assert.equal(remove(row).textContent,'−');assert.doesNotMatch(row.className,/completed/);assert.deepEqual(f.controller.value.pending.get('one').entry.project_ref,reference);assert.equal(f.controller.value.pending.get('one').reopen,true);assert.equal(f.calls.some(call=>call.options.method==='POST'),false);
    input.value+='字';await input.dispatch('compositionend');await f.controller.flush();assert.equal(f.entries[0].completed,false);assert.equal(column===project?f.entries[0].project_name:f.entries[0].text,input.value);assert.equal(f.undo.length,1);
  }
});

test('a typed reopen and its text recover after an offline save without another confirmation',async()=>{
  const reference={id:'a',members:['source/project']},initial=[{...original,project_ref:reference,completed:true,completion:{reason:'Verified'}}],storage=new Map();
  const f=fixture({initial,storage,handler:async({options,response})=>options.method==='POST'?response({error:'offline'},503):null});await f.controller.configure(true,day);const row=f.rows()[0],input=text(row);await input.dispatch('pointerdown');input.focus();input.value+='!';await input.dispatch('input');
  assert.equal(remove(row).textContent,'−');await f.controller.flush();assert.equal(f.entries[0].completed,true);assert.equal(remove(row).textContent,'−');assert.equal(f.controller.value.pending.get('one').reopen,true);
  const recovered=fixture({initial,storage});await recovered.controller.configure(true,day);assert.equal(remove(recovered.rows()[0]).textContent,'−');await recovered.controller.flush();assert.equal(recovered.entries[0].completed,false);assert.equal(recovered.entries[0].text,original.text+'!');assert.deepEqual(recovered.entries[0].project_ref,reference);assert.equal(recovered.undo.length,1);
});

test('Enter and explicit save reopen only the edited row, from either column and either strike-through origin',async()=>{
  for(const completed of [false,true])for(const column of [project,text])for(const confirm of ['Enter','save']){
    const saved={...original,project_ref:{id:'a',members:[]},completed},f=fixture({initial:[saved,{...saved,id:'two'}]});await f.controller.configure(true,day);const [row,other]=f.rows();
    if(!completed){await remove(row).dispatch('click');await remove(other).dispatch('click');}
    const input=column(row);await input.dispatch('pointerdown');input.focus();assert.equal(selected(input),false);assert.equal(remove(row).textContent,'×');
    if(confirm==='Enter')await input.dispatch('keydown',{key:'Enter'});else await f.controller.flushEdits();
    await f.controller.flush();await f.controller.load();assert.equal(remove(row).textContent,'−');assert.equal(remove(other).textContent,'×');assert.equal(f.entries[0].completed,false);assert.equal(f.entries[1].completed,completed);assert.equal(f.entries[0].text,original.text);
    assert.deepEqual(JSON.parse(f.calls.find(call=>call.options.method==='POST').options.body).operations,[{type:'upsert',entry:{id:'one',project_ref:saved.project_ref,text:original.text},reopen:true}]);
  }
});

test('the cross deletes either strike-through state without reopening, while read-only and secondary clicks preserve completion',async()=>{
  for(const completed of [false,true]){
    const f=fixture({initial:[{...original,completed}]});await f.controller.configure(true,day);const row=f.rows()[0];
    if(!completed)await remove(row).dispatch('click');
    await remove(row).dispatch('pointerdown');await remove(row).dispatch('click');await f.controller.flush();assert.equal(f.entries.length,0);
    assert.deepEqual(JSON.parse(f.calls.find(call=>call.options.method==='POST').options.body).operations,[{type:'remove',id:'one'}]);
  }
  for(const viewOnly of [false,true]){
    const f=fixture({initial:[{...original,completed:true}],viewOnly});await f.controller.configure(true,day);const row=f.rows()[0];
    if(viewOnly){for(const target of [move,project,text]){await target(row).dispatch('pointerdown');await target(row).dispatch('click');}}
    else{await text(row).dispatch('pointerdown',{button:2});await row.dispatch('pointerdown',{isPrimary:false});}
    await f.controller.flush();assert.equal(f.entries[0].completed,true);assert.equal(f.calls.some(call=>call.options.method==='POST'),false);
  }
});

test('reopening survives an unchanged input event, offline recovery and a newer remote conflict',async()=>{
  const initial=[{...original,completed:true}],storage=new Map();
  const f=fixture({initial,storage,handler:async({options,response})=>options.method==='POST'?response({error:'offline'},503):null});await f.controller.configure(true,day);
  const input=text(f.rows()[0]);await input.dispatch('pointerdown');input.focus();await input.dispatch('input');await assert.rejects(f.controller.flushEdits(),{code:'TODO_SAVE_FAILED'});assert.equal(f.controller.value.pending.get('one').reopen,true);
  const recovered=fixture({initial,storage});await recovered.controller.configure(true,day);await recovered.controller.flush();assert.equal(recovered.entries[0].completed,false);assert.equal(recovered.entries[0].text,original.text);
  const g=fixture({initial});await g.controller.configure(true,day);await text(g.rows()[0]).dispatch('input');g.entries=[{...original,text:'New remote task',completed:true}];g.revision=21;await g.controller.load();await g.controller.flush();
  assert.equal(g.controller.value.conflicts.has('one'),true);assert.equal(g.entries[0].text,'New remote task');assert.equal(g.entries[0].completed,true);assert.equal(g.calls.some(call=>call.options.method==='POST'),false);
});

test('typing either column reopens either strike-through origin immediately and saves through blur and polling',async()=>{
  for(const completed of [false,true])for(const column of [project,text]){
    const initial=[{...original,completed}],f=fixture({initial});await f.controller.configure(true,day);let row=f.rows()[0];if(!completed)await remove(row).dispatch('click');
    const input=column(row);await input.dispatch('pointerdown');input.focus();assert.equal(remove(row).textContent,'×');input.value=column===project?'New manual project':'Edited task';await input.dispatch('input');
    assert.equal(remove(row).textContent,'−');assert.equal(row.getAttribute('data-removal-ready'),null);assert.equal(f.controller.value.unconfirmed.size,0);assert.equal(f.controller.value.removals.size,0);assert.equal(f.entries[0].completed,completed);
    await input.dispatch('blur');await f.documentEvent('pointerdown',{target:f.document.body});await f.documentEvent('keydown',{key:'Escape'});await f.timers();await f.controller.load();
    assert.equal(remove(row).textContent,'−');assert.equal(f.entries[0].completed,false);assert.equal(column===project?f.entries[0].project_name:f.entries[0].text,input.value);assert.equal(f.undo.length,1);
    const recovered=fixture({initial:f.entries,storage:f.storage});await recovered.controller.configure(true,day);await recovered.controller.configure(true,'2026-10-15');row=recovered.rows()[0];assert.equal(remove(row).textContent,'−');assert.equal(column(row).value,input.value);await recovered.controller.flushEdits();assert.equal(recovered.calls.some(call=>call.options.method==='POST'),false);
  }
});

test('confirming another row, navigating, undo preparation and invalid Enter presses never reopen an untouched row',async()=>{
  for(const completed of [false,true]){
    const f=fixture({initial:[{...original,completed},{...original,id:'two'}]});await f.controller.configure(true,day);const [row,other]=f.rows(),input=text(row);if(!completed)await remove(row).dispatch('click');
    await input.dispatch('pointerdown');input.focus();await f.controller.flushEdits({forUndo:true});assert.equal(remove(row).textContent,'×');
    for(const extra of [{repeat:true},{shiftKey:true},{ctrlKey:true},{altKey:true},{metaKey:true},{isComposing:true},{keyCode:229}])await input.dispatch('keydown',{key:'Enter',...extra});
    await input.dispatch('blur');await text(other).dispatch('pointerdown');text(other).focus();await text(other).dispatch('keydown',{key:'Enter'});await f.controller.flushEdits();assert.equal(remove(row).textContent,'×');assert.equal(f.entries[0].completed,completed);assert.equal(f.calls.some(call=>call.options.method==='POST'),false);
    await move(row).dispatch('click');await f.controller.flushEdits();assert.equal(remove(row).textContent,'×');
  }
});

test('a stale edit confirmation preserves a remote change, even when no text was typed before polling',async()=>{
  for(const typed of [false,true]){
    const f=fixture({initial:[{...original,completed:true}]});await f.controller.configure(true,day);const input=text(f.rows()[0]);await input.dispatch('pointerdown');input.focus();if(typed){input.value='Local draft';await input.dispatch('input');}
    f.entries=[{...original,text:'Remote task',completed:true}];f.revision=23;await f.controller.load();await assert.rejects(f.controller.flushEdits(),{code:'TODO_CONFLICT'});assert.equal(f.entries[0].text,'Remote task');assert.equal(f.entries[0].completed,true);assert.equal(remove(f.rows()[0]).textContent,typed?'−':'×');assert.equal(f.calls.some(call=>call.options.method==='POST'),false);
  }
});

test('deleting after a typed reopen requires the ordinary second removal click and drops unsaved edits',async()=>{
  for(const completed of [false,true]){
    const f=fixture({initial:[{...original,completed}]});await f.controller.configure(true,day);const row=f.rows()[0];if(!completed)await remove(row).dispatch('click');text(row).value='New text';await text(row).dispatch('input');assert.equal(remove(row).textContent,'−');await remove(row).dispatch('click');assert.equal(remove(row).textContent,'×');await remove(row).dispatch('click');await f.controller.flush();assert.equal(f.entries.length,0);assert.equal(f.controller.value.unconfirmed.size,0);assert.deepEqual(JSON.parse(f.calls.find(call=>call.options.method==='POST').options.body).operations,[{type:'remove',id:'one'}]);
  }
});

test('typing during an in-flight save queues another write without losing the newer draft',async()=>{
  let resolve,first=true;
  const f=fixture({handler:async({options})=>{if(options.method==='POST'&&first){first=false;await new Promise(done=>{resolve=done;});}}});await f.controller.configure(true,day);
  const input=text(f.rows()[0]);input.value='First';await input.dispatch('input');const save=f.controller.flush();await Promise.resolve();
  input.value='Second';await input.dispatch('input');resolve();await save;assert.equal(input.value,'Second');await f.timers();assert.equal(f.entries[0].text,'Second');
  assert.equal(f.calls.filter(call=>call.options.method==='POST').length,2);await f.controller.load();assert.equal(f.controller.value.conflicts.size,0);
});

test('a stale read cannot replace a successful write, including lower nonmonotonic fingerprint revisions',async()=>{
  let hold=false,release;
  const f=fixture({handler:async({url,options,response,doc})=>{if(!options.method&&hold){hold=false;const old=doc(day);await new Promise(resolve=>{release=resolve;});return response(old);}}});await f.controller.configure(true,day);
  hold=true;const read=f.controller.load();await Promise.resolve();const input=text(f.rows()[0]);input.value='Saved';await input.dispatch('input');await f.controller.flush();
  assert.equal(f.revision,2);release();await read;assert.equal(f.controller.value.revision,2);assert.equal(f.controller.value.entries[0].text,'Saved');
});

test('an unrelated optimistic conflict rebases once while a changed target preserves its draft without overwriting',async()=>{
  let first=true;
  const f=fixture({handler:async({options,response,doc,setEntries,setRevision})=>{if(options.method==='POST'&&first){first=false;setEntries([original,{id:'remote',project_id:'b',project_name:'Beta',text:'Remote',completed:false}]);setRevision(13);return response({error:'TODO_CONFLICT',current:doc(day)},409);}}});
  await f.controller.configure(true,day);const input=text(f.rows()[0]);input.value='Local';await input.dispatch('input');await f.controller.flush();assert.equal(f.entries.length,2);assert.equal(f.entries[0].text,'Local');assert.equal(f.calls.filter(call=>call.options.method==='POST').length,2);
  let conflict=true;
  const g=fixture({handler:async({options,response,doc,setEntries,setRevision})=>{if(options.method==='POST'&&conflict){conflict=false;setEntries([{...original,text:'Changed remotely'}]);setRevision(17);return response({error:'TODO_CONFLICT',current:doc(day)},409);}}});
  await g.controller.configure(true,day);const draft=text(g.rows()[0]);draft.value='My draft';await draft.dispatch('input');await g.controller.flush();
  assert.equal(g.entries[0].text,'Changed remotely');assert.equal(draft.value,'My draft');assert.match(g.rows()[0].className,/conflict/);assert.equal(g.calls.filter(call=>call.options.method==='POST').length,1);
  await g.timers();assert.equal(g.calls.filter(call=>call.options.method==='POST').length,1);
});

test('a tombstone conflict keeps recovery text without automatically resurrecting the remote entry',async()=>{
  const f=fixture({handler:async({options,response,doc,setEntries,setRevision})=>{if(options.method==='POST'){setEntries([]);setRevision(27);return response({error:'TODO_CONFLICT',current:{...doc(day),tombstones:[{id:'one'}]}},409);}}});
  await f.controller.configure(true,day);const input=text(f.rows()[0]);input.value='Unsaved work';await input.dispatch('input');await f.controller.flush();await f.timers();
  assert.equal(f.entries.length,0);assert.equal(input.value,'Unsaved work');assert.equal(f.calls.filter(call=>call.options.method==='POST').length,1);assert.equal(f.controller.value.conflicts.has('one'),true);
});

test('network failures keep drafts across reload and retry; restored stale drafts require a fresh edit',async()=>{
  let fail=true;const storage=new Map(),handler=async({options,response})=>options.method==='POST'&&fail?response({error:'offline'},503):null;
  const f=fixture({storage,handler});await f.controller.configure(true,day);const input=text(f.rows()[0]);input.value='Offline draft';await input.dispatch('input');await f.controller.flush();assert.match(child(child(f.controller.section,'todo-header'),'todo-status').textContent,/kept/);
  const staleStorage=new Map(storage),g=fixture({storage,handler});await g.controller.configure(true,day);assert.equal(text(g.rows()[0]).value,'Offline draft');fail=false;await g.timers();assert.equal(g.entries[0].text,'Offline draft');
  const stale=fixture({storage:staleStorage,initial:[{...original,text:'Remote changes'}]});await stale.controller.configure(true,day);await stale.timers();assert.equal(stale.calls.filter(call=>call.options.method==='POST').length,0);assert.match(stale.rows()[0].className,/conflict/);
});

test('04:00 rollover retains unsaved text and previous published tasks in the current-day board',async()=>{
  const f=fixture();await f.controller.configure(true,day);f.controller.appendProject({id:'b',name:'Beta'});const oldRow=f.rows()[1];
  await f.controller.configure(true,'2026-10-15');assert.equal(f.controller.date,'2026-10-15');assert.equal(f.rows().length,2);assert.equal(text(f.rows()[0]).value,'Finish export');
  // A detached row cannot edit the new day via a global current-state lookup.
  text(oldRow).value='Detached event';await text(oldRow).dispatch('input');assert.equal(text(f.rows()[1]).value,'');
});

test('view-only todo documents expose the list but cannot create, edit, or remove records',async()=>{
  const f=fixture({viewOnly:true,initial:[{...original,completed:true}]});await f.controller.configure(true,day);f.controller.appendProject({id:'b',name:'Beta'});
  assert.equal(f.rows().length,1);assert.equal(project(f.rows()[0]).disabled,true);assert.equal(remove(f.rows()[0]).disabled,true);await remove(f.rows()[0]).dispatch('click');await f.controller.flush();assert.equal(f.calls.filter(call=>call.options.method==='POST').length,0);
});

test('large offline drafts save in bounded UTF-8 request batches instead of exceeding server limits',async()=>{
  const f=fixture({initial:[]});await f.controller.configure(true,day);
  for(let index=0;index<12;index++){
    f.controller.appendProject({id:'a',name:'Alpha'});const row=f.rows().at(-1);text(row).value='文'.repeat(10000);await text(row).dispatch('input');
  }
  await f.controller.flush();assert.ok(f.entries.length<12);await f.timers();assert.equal(f.entries.length,12);
  for(const call of f.calls.filter(call=>call.options.method==='POST'))assert.ok(Buffer.byteLength(call.options.body)<256*1024);
});

test('clearing todo text saves the empty line while a named contextual project is durable before typing',async()=>{
  const f=fixture();await f.controller.configure(true,day);const input=text(f.rows()[0]);input.value='';await input.dispatch('input');await f.controller.flush();assert.equal(f.entries[0].text,'');
  f.controller.appendProject({id:'b',name:'Beta'});await f.controller.flush();assert.equal(f.entries.length,2);assert.equal(f.entries[1].text,'');
});

for(const key of ['Enter','Tab'])test(`project autocomplete finds a Chinese keyword and ${key} selects its identity without inserting a row`,async()=>{
  const f=fixture({initial:[],projects:[{id:'a',name:'跨端日记系统'},{id:'b',name:'跨端同步服务'},{id:'c',name:'Other'}]});await f.controller.configure(true,day);f.controller.appendProject();
  const row=f.rows()[0],input=project(row);input.value='跨';await input.dispatch('input');
  assert.equal(input.tagName,'textarea');assert.equal(input.getAttribute('role'),null);assert.equal(input.getAttribute('aria-expanded'),null);assert.equal(input.getAttribute('aria-autocomplete'),'list');assert.equal(input.getAttribute('aria-controls'),f.options().id);assert.equal(input.getAttribute('aria-activedescendant'),f.options().children[0].id);
  assert.equal(f.options().parent,f.document.body);assert.equal(f.options().getAttribute('role'),'listbox');assert.equal(f.options().children.length,2);assert.ok(f.options().children.every(option=>option.textContent.includes('跨')));
  await input.dispatch('keydown',{key:'ArrowDown'});
  const chosen=f.options().children[1].textContent,event=await input.dispatch('keydown',{key});assert.equal(event.defaultPrevented,true);
  assert.equal(input.value,chosen);assert.equal(measure(row).textContent,chosen+'\u200b');assert.equal(f.rows().length,1);assert.equal(f.options(),undefined);assert.equal(input.getAttribute('aria-expanded'),null);assert.equal(input.getAttribute('aria-controls'),null);assert.equal(input.getAttribute('aria-activedescendant'),null);
  await f.controller.flush();const expected=f.entries[0].project_name==='跨端日记系统'?'a':'b';assert.equal(f.entries[0].project_id,expected);assert.equal(row.style['--project-color'],expected==='a'?'#ad4772':'#32754d');
});

test('Tab without candidates and modified Tab preserve focus navigation without choosing a project',async()=>{
  const f=fixture({initial:[],projects:[{id:'a',name:'Alpha'},{id:'b',name:'Alpine'}]});await f.controller.configure(true,day);f.controller.appendProject();const input=project(f.rows()[0]);
  input.focus();const plain=await input.dispatch('keydown',{key:'Tab'});assert.equal(plain.defaultPrevented,undefined);
  input.value='Al';await input.dispatch('input');const popup=f.options();
  for(const extra of [{shiftKey:true},{ctrlKey:true},{altKey:true},{metaKey:true},{isComposing:true},{keyCode:229}]){
    const event=await input.dispatch('keydown',{key:'Tab',...extra});assert.equal(event.defaultPrevented,undefined);assert.equal(f.options(),popup);assert.equal(input.value,'Al');assert.equal(selected(input),false);
  }
  const repeat=await input.dispatch('keydown',{key:'Tab',repeat:true});assert.equal(repeat.defaultPrevented,true);assert.equal(input.value,'Al');
  await input.dispatch('keydown',{key:'Tab'});assert.equal(selected(input),true);assert.equal(f.document.activeElement,input);assert.equal(f.options(),undefined);assert.equal(f.rows().length,1);
});

test('autocomplete supports fuzzy matching, keyboard navigation and pointer selection of duplicate project names',async()=>{
  const f=fixture({initial:[],projects:[{id:'a',name:'Cross Diary'},{id:'b',name:'Cross Diary'},{id:'c',name:'Unrelated'}]});await f.controller.configure(true,day);f.controller.appendProject();const row=f.rows()[0],input=project(row);
  input.value='cdy';await input.dispatch('input');assert.equal(f.options().children.length,2);
  await input.dispatch('keydown',{key:'ArrowDown'});assert.equal(f.options().children[1].getAttribute('aria-selected'),'true');
  await input.dispatch('keydown',{key:'ArrowUp'});assert.equal(f.options().children[0].getAttribute('aria-selected'),'true');
  const option=f.options().children[1],down=await option.dispatch('pointerdown');assert.equal(down.defaultPrevented,true);await option.dispatch('click');
  await f.controller.flush();assert.equal(f.entries[0].project_id,'b');assert.equal(row.style['--project-color'],'#32754d');
  input.value='unmatched';await input.dispatch('input');assert.equal(f.options(),undefined);assert.equal(f.controller.value.entries[0].project_id,'manual:unmatched');
});

test('IME composition cannot select a project or add a row before the committed value',async()=>{
  const f=fixture({initial:[],projects:[{id:'a',name:'跨端日记系统'}]});await f.controller.configure(true,day);f.controller.appendProject();const input=project(f.rows()[0]);
  await input.dispatch('compositionstart');input.value='kua';await input.dispatch('input',{isComposing:true});
  assert.equal(measure(f.rows()[0]).textContent,'kua\u200b');
  const event=await input.dispatch('keydown',{key:'Enter',isComposing:true,keyCode:229});assert.equal(event.defaultPrevented,undefined);assert.equal(f.rows().length,1);assert.equal(f.options(),undefined);assert.equal(f.controller.value.pending.size,0);
  input.value='跨';await input.dispatch('compositionend');assert.equal(measure(f.rows()[0]).textContent,'跨\u200b');assert.equal(f.options().children[0].textContent,'跨端日记系统');
  await input.dispatch('keydown',{key:'Escape'});assert.equal(f.options(),undefined);assert.equal(f.rows().length,1);
});

test('a project popup keeps its anchor, focus and draft across polling and closes when its row scrolls away',async()=>{
  const f=fixture({initial:[],projects:[{id:'a',name:'跨端日记系统'}]});await f.controller.configure(true,day);f.controller.appendProject();const input=project(f.rows()[0]);input.focus();input.value='跨';await input.dispatch('input');
  const popup=f.options();assert.equal(popup.style.left,'100px');assert.equal(popup.style.top,'128px');f.editor().scrollTop=17;await f.controller.load();assert.equal(f.options(),popup);assert.equal(f.document.activeElement,input);assert.equal(input.value,'跨');assert.equal(f.editor().scrollTop,17);
  input.rect={left:150,right:250,width:100,top:120,bottom:145,height:25};await f.viewEvent('scroll');assert.equal(popup.style.left,'150px');assert.equal(popup.style.top,'148px');
  input.rect={left:170,right:270,width:100,top:120,bottom:145,height:25};await f.viewEvent('resize');assert.equal(popup.style.left,'170px');
  input.rect={left:170,right:270,width:100,top:20,bottom:45,height:25};await f.viewEvent('scroll');assert.equal(f.options(),undefined);
  input.rect={left:100,right:200,width:100,top:100,bottom:125,height:25};await input.dispatch('input');await f.documentEvent('pointerdown',{target:f.document.body});assert.equal(f.options(),undefined);
});

test('manual strike-throughs are independent and persist through outside clicks, Escape, timers and reload',async()=>{
  const f=fixture({initial:[original,{...original,id:'two',project_id:'b',project_name:'Beta'}]});await f.controller.configure(true,day);const first=remove(f.rows()[0]),second=remove(f.rows()[1]);
  await first.dispatch('click');assert.equal(first.textContent,'×');assert.equal(f.rows()[0].getAttribute('data-removal-ready'),'');await f.controller.load();assert.equal(first.textContent,'×');assert.equal(f.rows()[0].getAttribute('data-removal-ready'),'');
  await second.dispatch('click');assert.equal(first.textContent,'×');assert.equal(second.textContent,'×');
  await f.documentEvent('pointerdown',{target:f.document.body});await f.documentEvent('keydown',{key:'Escape'});await f.timers();assert.equal(first.textContent,'×');assert.equal(second.textContent,'×');assert.equal(f.entries.length,2);assert.equal(f.calls.filter(call=>call.options.method==='POST').length,0);
  const recovered=fixture({initial:f.entries,storage:f.storage});await recovered.controller.configure(true,day);assert.ok(recovered.rows().every(row=>remove(row).textContent==='×'));
});

test('polling retains a manual strike-through when its saved content or completion changes',async()=>{
  const f=fixture();await f.controller.configure(true,day);const button=remove(f.rows()[0]);await button.dispatch('click');
  f.entries=[{...original,completed:true}];f.revision=12;await f.controller.load();assert.equal(button.textContent,'×');
  f.entries=[{...original,text:'A newer shared task',completed:false}];f.revision=13;await f.controller.load();assert.equal(button.textContent,'×');assert.equal(text(f.rows()[0]).value,'A newer shared task');assert.equal(f.calls.filter(call=>call.options.method==='POST').length,0);
  await button.dispatch('click');await f.controller.flush();assert.equal(f.entries.length,0);assert.deepEqual(JSON.parse(f.calls.find(call=>call.options.method==='POST').options.body).operations,[{type:'remove',id:'one'}]);
});

test('add stays on the first blank line within the scrolling editor and blank drafts delete locally',async()=>{
  const f=fixture({initial:[]});await f.controller.configure(true,day);const editor=f.editor(),addRow=child(editor,'todo-add-row'),add=child(addRow,'todo-add');assert.equal(editor.children.at(-1),addRow);assert.equal(addRow.children[0],add);
  await add.dispatch('click');const row=f.rows()[0];assert.equal(editor.children.at(-1),addRow);assert.equal(editor.children[0],row);assert.equal(row.children[0],remove(row));
  await remove(row).dispatch('click');await remove(row).dispatch('click');assert.equal(f.rows().length,0);await f.controller.flush();assert.equal(f.calls.filter(call=>call.options.method==='POST').length,0);assert.equal(f.controller.value.drafts.size,0);
  assert.equal(child(f.controller.section,'todo-title'),undefined);assert.equal(child(f.controller.section,'todo-header').hidden,true);
});

test('blank add-row space, its hint and its plus button each create exactly one focused draft',async()=>{
  for(const target of ['row','hint','button']){
    const f=fixture({initial:[]});await f.controller.configure(true,day);const addRow=child(f.editor(),'todo-add-row'),node=target==='row'?addRow:child(addRow,target==='hint'?'todo-empty-hint':'todo-add');
    await node.dispatch('click');assert.equal(f.rows().length,1,`${target} adds one row`);assert.equal(f.document.activeElement,project(f.rows()[0]));assert.equal(f.editor().children.at(-1),addRow);
    await f.controller.flush();assert.equal(f.calls.filter(call=>call.options.method==='POST').length,0,'an empty draft remains local');
  }
});

test('clicking the add-row blank area respects disabled, loading and view-only states',async()=>{
  const disabled=fixture({initial:[]});await disabled.controller.configure(false,day);await child(disabled.editor(),'todo-add-row').dispatch('click');assert.equal(disabled.rows().length,0);assert.equal(disabled.calls.length,0);
  let release;const loading=fixture({initial:[],handler:async({options})=>{if(!options.method)await new Promise(resolve=>{release=resolve;});}}),configured=loading.controller.configure(true,day);
  await Promise.resolve();await child(loading.editor(),'todo-add-row').dispatch('click');assert.equal(loading.rows().length,0);release();await configured;
  await child(loading.editor(),'todo-add-row').dispatch('click');assert.equal(loading.rows().length,1);
  const viewer=fixture({viewOnly:true,initial:[]});await viewer.controller.configure(true,day);await child(viewer.editor(),'todo-add-row').dispatch('click');assert.equal(viewer.rows().length,0);assert.equal(viewer.calls.filter(call=>call.options.method==='POST').length,0);
});

test('removing a new row during its save queues deletion after that save without resurrection',async()=>{
  let release,first=true;
  const f=fixture({initial:[],handler:async({options})=>{if(options.method==='POST'&&first){first=false;await new Promise(done=>{release=done;});}}});await f.controller.configure(true,day);f.controller.appendProject({id:'a',name:'Alpha'});
  const row=f.rows()[0],save=f.controller.flush();await Promise.resolve();await remove(row).dispatch('click');await remove(row).dispatch('click');assert.equal(f.rows().length,0);
  await f.controller.load();assert.equal(f.rows().length,0);assert.equal(f.controller.value.pending.size,1);
  release();await save;assert.equal(f.rows().length,0);await f.timers();assert.equal(f.entries.length,0);assert.equal(f.calls.filter(call=>call.options.method==='POST').length,2);
});

test('a named row removed before its first save never sends a delete for an absent server entry',async()=>{
  const storage=new Map(),f=fixture({initial:[],storage});await f.controller.configure(true,day);f.controller.appendProject({id:'a',name:'Alpha'});
  text(f.rows()[0]).value='Still local';await text(f.rows()[0]).dispatch('input');const restored=new Map(storage),row=f.rows()[0];
  await remove(row).dispatch('click');await remove(row).dispatch('click');await f.controller.flush();await f.timers();assert.equal(f.rows().length,0);assert.equal(f.controller.value.pending.size,0);assert.equal(f.calls.filter(call=>call.options.method==='POST').length,0);
  const g=fixture({initial:[],storage:restored});await g.controller.configure(true,day);const reloaded=g.rows()[0];await remove(reloaded).dispatch('click');await remove(reloaded).dispatch('click');await g.controller.flush();await g.timers();
  assert.equal(g.rows().length,0);assert.equal(g.controller.value.pending.size,0);assert.equal(g.calls.filter(call=>call.options.method==='POST').length,0);
});

test('a failed new-row save is reconciled before removal when the server never received it',async()=>{
  let fail=true;const f=fixture({initial:[],handler:async({options,response})=>options.method==='POST'&&fail?response({error:'offline'},503):null});await f.controller.configure(true,day);f.controller.appendProject({id:'a',name:'Alpha'});await f.controller.flush();
  assert.equal(f.controller.value.attempted.size,1);fail=false;const row=f.rows()[0];await remove(row).dispatch('click');await remove(row).dispatch('click');await f.controller.flush();await f.timers();
  assert.equal(f.rows().length,0);assert.equal(f.controller.value.pending.size,0);assert.equal(f.controller.value.attempted.size,0);assert.equal(f.calls.filter(call=>call.options.method==='POST').length,1);assert.equal(child(f.controller.section,'todo-header').hidden,true);
});

test('a lost save response can still delete the acknowledged remote row after comparing its attempted content',async()=>{
  let first=true;const f=fixture({initial:[],handler:async({options,response,setEntries,setRevision})=>{
    if(options.method==='POST'&&first){first=false;setEntries(JSON.parse(options.body).operations.filter(operation=>operation.type==='upsert').map(operation=>({...operation.entry,completed:false,created_at:'server timestamp'})));setRevision(18);return response({error:'response lost'},503);}
  }});await f.controller.configure(true,day);f.controller.appendProject({id:'a',name:'Alpha'});await f.controller.flush();assert.equal(f.entries.length,1);
  const row=f.rows()[0];await remove(row).dispatch('click');await remove(row).dispatch('click');await f.controller.flush();assert.equal(f.entries.length,0);assert.equal(f.rows().length,0);assert.equal(f.controller.value.pending.size,0);assert.equal(f.calls.filter(call=>call.options.method==='POST').length,2);
});

test('reconciling a lost new-row response preserves remotely changed content instead of deleting it',async()=>{
  let first=true;const f=fixture({initial:[],handler:async({options,response,setEntries,setRevision})=>{
    if(options.method==='POST'&&first){first=false;setEntries(JSON.parse(options.body).operations.filter(operation=>operation.type==='upsert').map(operation=>({...operation.entry,text:'Changed remotely',completed:false})));setRevision(18);return response({error:'response lost'},503);}
  }});await f.controller.configure(true,day);f.controller.appendProject({id:'a',name:'Alpha'});await f.controller.flush();const row=f.rows()[0];
  await remove(row).dispatch('click');await remove(row).dispatch('click');await f.controller.flush();assert.equal(f.entries[0].text,'Changed remotely');assert.equal(text(f.rows()[0]).value,'Changed remotely');assert.match(f.rows()[0].className,/conflict/);assert.equal(f.calls.filter(call=>call.options.method==='POST').length,1);
});

test('arrow navigation moves vertically in the same column without editing entries or opening suggestions',async()=>{
  const longName='HealthyUse 健康使用应用 / 跨端日记系统 — 同步与导出',f=fixture({initial:[{...original,project_name:longName},{...original,id:'two',project_id:'b',project_name:'Beta',text:'Review preview'}],projects:[{id:'a',name:longName},{id:'b',name:'Beta'}]});await f.controller.configure(true,day);
  const [first,second]=f.rows();
  for(const field of [project,text]){
    const source=field(first),target=field(second);source.focus();source.setSelectionRange(2,2);
    const down=await source.dispatch('keydown',{key:'ArrowDown'});assert.equal(down.defaultPrevented,true);assert.equal(f.document.activeElement,target);assert.equal(f.options(),undefined);
    const up=await target.dispatch('keydown',{key:'ArrowUp'});assert.equal(up.defaultPrevented,true);assert.equal(f.document.activeElement,source);assert.equal(f.options(),undefined);
  }
  assert.deepEqual(f.rows(),[first,second]);assert.equal(project(first).value,longName);assert.equal(text(second).value,'Review preview');assert.equal(f.controller.value.pending.size,0);assert.equal(f.calls.filter(call=>call.options.method==='POST').length,0);
});

test('arrow navigation crosses project and content only at their horizontal caret boundaries',async()=>{
  const f=fixture();await f.controller.configure(true,day);const row=f.rows()[0],name=project(row),content=text(row);
  name.focus();name.setSelectionRange(name.value.length,name.value.length);const right=await name.dispatch('keydown',{key:'ArrowRight'});
  assert.equal(right.defaultPrevented,true);assert.equal(f.document.activeElement,content);assert.equal(content.selectionStart,0);assert.equal(content.selectionEnd,0);assert.equal(f.options(),undefined);
  content.setSelectionRange(0,0);const left=await content.dispatch('keydown',{key:'ArrowLeft'});
  assert.equal(left.defaultPrevented,true);assert.equal(f.document.activeElement,name);assert.equal(name.selectionStart,name.value.length);assert.equal(name.selectionEnd,name.value.length);assert.equal(f.options(),undefined);assert.equal(f.controller.value.pending.size,0);
});

test('a newly named row accepts IME composition in its content cell before the first key',async()=>{
  const f=fixture({initial:[],locale:'zh'});await f.controller.configure(true,day);f.controller.appendProject();
  const row=f.rows()[0],name=project(row),content=text(row);
  name.value='中文项目';await name.dispatch('input');name.setSelectionRange(name.value.length,name.value.length);
  await name.dispatch('keydown',{key:'ArrowRight'});
  assert.equal(f.document.activeElement,content);
  assert.equal(content.readOnly,false,'the browser must expose an editable IME target before keydown');
  await content.dispatch('compositionstart');content.value='n';await content.dispatch('input',{isComposing:true});
  const confirm=await content.dispatch('keydown',{key:'Enter',isComposing:true,keyCode:229});
  assert.equal(confirm.defaultPrevented,undefined);assert.equal(f.rows().length,1);
  content.value='你好';await content.dispatch('compositionend');await f.controller.flushEdits();
  assert.equal(f.entries[0].project_name,'中文项目');assert.equal(f.entries[0].text,'你好');
});

test('selected existing cells remain IME-ready after navigation, confirmation and polling',async()=>{
  for(const field of [project,text])for(const processKey of [false,true]){
    const f=fixture({initial:[original,{...original,id:'two'}]});await f.controller.configure(true,day);
    const source=field(f.rows()[0]),target=field(f.rows()[1]);source.focus();source.setSelectionRange(0,0);
    await source.dispatch('keydown',{key:'ArrowDown'});await f.controller.load();
    assert.equal(selected(target),true);assert.equal(target.readOnly,false);
    if(processKey)await target.dispatch('keydown',{key:'Process',keyCode:229});
    await target.dispatch('compositionstart');
    assert.equal(target.selectionStart,0);assert.equal(target.selectionEnd,target.value.length);
    target.value='中文替换';await target.dispatch('input',{isComposing:true});await target.dispatch('compositionend');
    await target.dispatch('keydown',{key:'Enter'});assert.equal(selected(target),true);assert.equal(target.readOnly,false);
    await f.controller.flushEdits();assert.equal(field===project?f.entries[1].project_name:f.entries[1].text,'中文替换');
  }
});

test('arrow navigation preserves interior caret movement, selections, shortcuts and IME composition',async()=>{
  const f=fixture({initial:[original,{...original,id:'two',project_id:'b',project_name:'Beta'}]});await f.controller.configure(true,day);const row=f.rows()[0];
  for(const [field,key,position] of [[project,'ArrowRight',2],[text,'ArrowLeft',3]]){
    const input=field(row);input.focus();input.setSelectionRange(position,position);const event=await input.dispatch('keydown',{key});assert.equal(event.defaultPrevented,undefined);assert.equal(f.document.activeElement,input);
  }
  for(const field of [project,text])for(const extra of [{selection:[0,2]},{shiftKey:true},{ctrlKey:true},{altKey:true},{metaKey:true},{isComposing:true},{keyCode:229}]){
    const input=field(row);input.focus();input.setSelectionRange(...(extra.selection||[0,0]));const event=await input.dispatch('keydown',{key:'ArrowDown',...extra});
    assert.equal(event.defaultPrevented,undefined,JSON.stringify(extra));assert.equal(f.document.activeElement,input);assert.equal(f.rows().length,2);
  }
  const name=project(row);name.focus();name.setSelectionRange(0,0);await name.dispatch('compositionstart');const event=await name.dispatch('keydown',{key:'ArrowDown'});assert.equal(event.defaultPrevented,undefined);assert.equal(f.document.activeElement,name);await name.dispatch('compositionend');
});

test('arrow navigation defers to project suggestions until Escape closes the list',async()=>{
  const f=fixture({initial:[{...original,project_name:'Cross Diary'},{...original,id:'two',project_id:'b',project_name:'Other',text:'Second row'}],projects:[{id:'a',name:'Cross Diary'},{id:'b',name:'Cross Diary'}]});await f.controller.configure(true,day);
  const first=project(f.rows()[0]),second=project(f.rows()[1]);first.focus();await first.dispatch('input');first.setSelectionRange(2,2);const popup=f.options();assert.equal(popup.children.length,2);
  await first.dispatch('keydown',{key:'ArrowDown'});assert.equal(f.document.activeElement,first);assert.equal(f.options(),popup);assert.equal(popup.children[1].getAttribute('aria-selected'),'true');
  await first.dispatch('keydown',{key:'ArrowUp'});assert.equal(f.document.activeElement,first);assert.equal(popup.children[0].getAttribute('aria-selected'),'true');assert.equal(f.rows().length,2);
  await first.dispatch('keydown',{key:'Escape'});assert.equal(f.options(),undefined);
  const down=await first.dispatch('keydown',{key:'ArrowDown'});assert.equal(down.defaultPrevented,true);assert.equal(f.document.activeElement,second);assert.equal(f.options(),undefined);
  await second.dispatch('keydown',{key:'ArrowUp'});assert.equal(f.document.activeElement,first);assert.equal(f.options(),undefined);
});

test('arrow navigation creates one blank row below the last populated content cell without repeated empty rows',async()=>{
  const f=fixture();await f.controller.configure(true,day);const first=f.rows()[0],content=text(first);content.focus();content.setSelectionRange(content.value.length,content.value.length);
  const held=await content.dispatch('keydown',{key:'ArrowDown',repeat:true});assert.equal(held.defaultPrevented,undefined);assert.equal(f.rows().length,1);
  const down=await content.dispatch('keydown',{key:'ArrowDown'});assert.equal(down.defaultPrevented,true);assert.equal(f.rows().length,2);const blank=f.rows()[1];assert.equal(f.document.activeElement,text(blank));assert.equal(project(blank).value,'');assert.equal(text(blank).value,'');assert.equal(f.rows()[0],first);
  await text(blank).dispatch('keydown',{key:'ArrowDown',repeat:true});await text(blank).dispatch('keydown',{key:'ArrowDown'});assert.equal(f.rows().length,2);
  content.focus();await content.dispatch('keydown',{key:'ArrowDown'});assert.equal(f.document.activeElement,text(blank));assert.equal(f.rows().length,2);
  text(blank).value='  ';await text(blank).dispatch('input');await text(blank).dispatch('keydown',{key:'ArrowDown'});assert.equal(f.rows().length,2,'whitespace does not make a populated row');
  assert.equal(f.controller.value.pending.size,0,'navigation does not save blank rows');assert.equal(f.calls.filter(call=>call.options.method==='POST').length,0);
});

test('arrow navigation treats a project-only final row as populated and focuses the new project cell',async()=>{
  const f=fixture({initial:[{...original,text:''}]});await f.controller.configure(true,day);const name=project(f.rows()[0]);name.focus();name.setSelectionRange(0,0);
  await name.dispatch('keydown',{key:'ArrowDown'});assert.equal(f.rows().length,2);assert.equal(f.document.activeElement,project(f.rows()[1]));assert.equal(f.options(),undefined);assert.equal(f.controller.value.pending.size,0);
  const empty=fixture({initial:[]});await empty.controller.configure(true,day);empty.controller.appendProject();const input=project(empty.rows()[0]);input.setSelectionRange(0,0);await input.dispatch('keydown',{key:'ArrowDown'});assert.equal(empty.rows().length,1);assert.equal(empty.document.activeElement,input);
});

test('arrow navigation respects view-only and disabled documents',async()=>{
  for(const viewer of [false,true]){
    const f=fixture({viewOnly:viewer,initial:[original,{...original,id:'two',project_id:'b',project_name:'Beta'}]});await f.controller.configure(true,day);if(!viewer)await f.controller.configure(false,day);
    for(const field of [project,text]){
      const input=field(f.rows()[0]);input.focus();input.setSelectionRange(0,0);const event=await input.dispatch('keydown',{key:'ArrowDown'});assert.equal(event.defaultPrevented,undefined);assert.equal(f.document.activeElement,input);
    }
    const bottom=text(f.rows()[1]);bottom.focus();bottom.setSelectionRange(0,0);await bottom.dispatch('keydown',{key:'ArrowDown'});assert.equal(f.rows().length,2);assert.equal(f.calls.filter(call=>call.options.method==='POST').length,0);
  }
});

test('enter navigation moves to the next existing row in the same column without copying project names',async()=>{
  const f=fixture({initial:[original,{...original,id:'two',project_id:'b',project_name:'Beta',text:'Review preview'}]});await f.controller.configure(true,day);
  const [first,second]=f.rows();
  for(const field of [project,text]){
    const source=field(first),target=field(second);source.focus();source.setSelectionRange(2,2);
    const event=await source.dispatch('keydown',{key:'Enter'});assert.equal(event.defaultPrevented,true);assert.equal(f.document.activeElement,target);assert.equal(target.selectionStart,2);assert.equal(f.options(),undefined);
  }
  assert.deepEqual(f.rows(),[first,second]);assert.equal(project(second).value,'Beta');assert.equal(text(second).value,'Review preview');assert.equal(f.controller.value.pending.size,0);assert.equal(f.calls.filter(call=>call.options.method==='POST').length,0);
});

test('enter navigation creates one final blank row and reuses it from either column',async()=>{
  for(const field of [project,text]){
    const f=fixture();await f.controller.configure(true,day);const first=f.rows()[0],source=field(first);source.focus();source.setSelectionRange(0,0);
    const added=await source.dispatch('keydown',{key:'Enter'});assert.equal(added.defaultPrevented,true);assert.equal(f.rows().length,2);
    const blank=f.rows()[1],target=field(blank);assert.equal(f.document.activeElement,target);assert.equal(project(blank).value,'');assert.equal(text(blank).value,'');
    for(let index=0;index<3;index++){
      const repeated=await target.dispatch('keydown',{key:'Enter'});assert.equal(repeated.defaultPrevented,true,'empty textarea Enter must not insert a newline');assert.equal(f.rows().length,2);assert.equal(f.document.activeElement,target);
    }
    source.focus();await source.dispatch('keydown',{key:'Enter'});assert.equal(f.rows().length,2);assert.equal(f.document.activeElement,target);assert.equal(f.rows()[0],first);assert.equal(f.controller.value.pending.size,0);assert.equal(f.calls.filter(call=>call.options.method==='POST').length,0);
  }
});

test('enter navigation does not append for a held key or a whitespace-only row',async()=>{
  for(const field of [project,text]){
    const f=fixture();await f.controller.configure(true,day);const source=field(f.rows()[0]);source.focus();source.setSelectionRange(0,0);
    const held=await source.dispatch('keydown',{key:'Enter',repeat:true});assert.equal(held.defaultPrevented,true);assert.equal(f.rows().length,1);assert.equal(f.document.activeElement,source);
    const empty=fixture({initial:[]});await empty.controller.configure(true,day);empty.controller.appendProject();const row=empty.rows()[0];project(row).value='  ';text(row).value='\t ';await text(row).dispatch('input');
    const input=field(row);input.focus();input.setSelectionRange(0,0);const event=await input.dispatch('keydown',{key:'Enter'});assert.equal(event.defaultPrevented,true);assert.equal(empty.rows().length,1);assert.equal(empty.document.activeElement,input);assert.equal(empty.controller.value.pending.size,0);assert.equal(empty.calls.filter(call=>call.options.method==='POST').length,0);
  }
});

test('enter navigation preserves candidate selection, shortcuts, text selections and IME confirmation',async()=>{
  const f=fixture({initial:[original,{...original,id:'two',project_id:'b',project_name:'Beta'}]});await f.controller.configure(true,day);const row=f.rows()[0];
  for(const field of [project,text])for(const extra of [{selection:[0,2]},{shiftKey:true},{ctrlKey:true},{altKey:true},{metaKey:true},{isComposing:true},{keyCode:229}]){
    const input=field(row);input.focus();input.setSelectionRange(...(extra.selection||[0,0]));const event=await input.dispatch('keydown',{key:'Enter',...extra});assert.equal(event.defaultPrevented,extra.isComposing||extra.keyCode===229?undefined:true,JSON.stringify(extra));assert.equal(f.document.activeElement,input);assert.equal(f.rows().length,2);
  }
  const name=project(row);name.focus();name.setSelectionRange(0,0);await name.dispatch('compositionstart');const ime=await name.dispatch('keydown',{key:'Enter'});assert.equal(ime.defaultPrevented,undefined);assert.equal(f.document.activeElement,name);assert.equal(f.rows().length,2);await name.dispatch('compositionend');
  name.value='Al';await name.dispatch('input');assert.ok(f.options());const chosen=await name.dispatch('keydown',{key:'Enter'});assert.equal(chosen.defaultPrevented,true);assert.equal(project(row).value,'Alpha');assert.equal(f.document.activeElement,name);assert.equal(f.rows().length,2);assert.equal(f.options(),undefined);
});

test('edit confirmation keeps the first Enter in either edited column and saves before the next Enter navigates',async()=>{
  for(const field of [project,text]){
    const f=fixture({initial:[original,{...original,id:'two',project_id:'b',project_name:'Beta',text:'Review preview'}]});await f.controller.configure(true,day);
    const [first,second]=f.rows(),source=field(first),target=field(second);assert.equal(selected(source),true);source.focus();source.value=field===project?'Unmatched heading':'Export confirmed';source.setSelectionRange(1,3);await source.dispatch('input');assert.equal(selected(source),false);
    const confirm=await source.dispatch('keydown',{key:'Enter'});assert.equal(confirm.defaultPrevented,true);assert.equal(selected(source),true);assert.equal(source.selectionStart,source.selectionEnd);assert.equal(f.document.activeElement,source);assert.deepEqual(f.rows(),[first,second]);assert.equal(f.options(),undefined);
    await f.controller.flush();assert.equal(field===project?f.entries[0].project_name:f.entries[0].text,source.value);assert.equal(f.calls.filter(call=>call.options.method==='POST').length,1);
    const next=await source.dispatch('keydown',{key:'Enter'});assert.equal(next.defaultPrevented,true);assert.equal(f.document.activeElement,target);assert.equal(selected(target),true);assert.deepEqual(f.rows(),[first,second]);
  }
});

test('edit confirmation requires a second Enter to append and never duplicates the last blank row',async()=>{
  for(const field of [project,text]){
    const f=fixture();await f.controller.configure(true,day);const first=f.rows()[0],source=field(first);source.focus();await source.dispatch('keydown',{key:'F2'});assert.equal(selected(source),false);
    await source.dispatch('keydown',{key:'Enter'});assert.equal(selected(source),true);assert.equal(f.rows().length,1);assert.equal(f.document.activeElement,source);
    const held=await source.dispatch('keydown',{key:'Enter',repeat:true});assert.equal(held.defaultPrevented,true);assert.equal(f.rows().length,1);
    await source.dispatch('keydown',{key:'Enter'});assert.equal(f.rows().length,2);const blank=f.rows()[1],target=field(blank);assert.equal(f.document.activeElement,target);assert.equal(selected(target),true);assert.equal(project(blank).value,'');assert.equal(text(blank).value,'');
    for(let index=0;index<3;index++)await target.dispatch('keydown',{key:'Enter'});assert.equal(f.rows().length,2);assert.equal(f.document.activeElement,target);assert.equal(f.calls.filter(call=>call.options.method==='POST').length,0);
  }
  const f=fixture({initial:[]});await f.controller.configure(true,day);await child(f.editor(),'todo-add-row').dispatch('click');const input=project(f.rows()[0]);assert.equal(selected(input),false);await input.dispatch('keydown',{key:'Enter'});assert.equal(selected(input),true);await input.dispatch('keydown',{key:'Enter'});assert.equal(f.rows().length,1);
});

test('edit confirmation selects a project candidate and exits editing before the next Enter moves',async()=>{
  const f=fixture({initial:[original,{...original,id:'two',project_id:'b',project_name:'Beta',text:'Review preview'}],projects:[{id:'a',name:'跨端日记系统'},{id:'b',name:'跨端同步服务'}]});await f.controller.configure(true,day);
  const [first,second]=f.rows(),input=project(first);input.focus();input.value='跨';await input.dispatch('input');assert.equal(selected(input),false);assert.ok(f.options());await input.dispatch('keydown',{key:'ArrowDown'});const chosen=f.options().children[1].textContent;
  await input.dispatch('keydown',{key:'Enter'});assert.equal(input.value,chosen);assert.equal(selected(input),true);assert.equal(f.options(),undefined);assert.equal(f.document.activeElement,input);assert.deepEqual(f.rows(),[first,second]);await f.controller.flush();assert.equal(f.entries[0].project_name,chosen);
  await input.dispatch('keydown',{key:'Enter',repeat:true});assert.equal(f.document.activeElement,input);await input.dispatch('keydown',{key:'Enter'});assert.equal(f.document.activeElement,project(second));assert.equal(selected(project(second)),true);assert.equal(f.rows().length,2);
});

test('edit confirmation reenters on direct editing actions and preserves IME and held-key confirmation',async()=>{
  for(const field of [project,text])for(const [type,extra] of [['keydown',{key:'F2'}],['keydown',{key:'x'}],['paste',{}],['pointerdown',{}],['dblclick',{}]]){
    const f=fixture();await f.controller.configure(true,day);const input=field(f.rows()[0]);input.focus();assert.equal(selected(input),true);await input.dispatch(type,extra);assert.equal(selected(input),false,`${field===project?'project':'text'} ${type} ${extra.key||''}`);
    const held=await input.dispatch('keydown',{key:'Enter',repeat:true});assert.equal(held.defaultPrevented,true);assert.equal(selected(input),false);assert.equal(f.rows().length,1);
    await input.dispatch('keydown',{key:'Enter'});assert.equal(selected(input),true);assert.equal(f.document.activeElement,input);assert.equal(f.rows().length,1);
  }
  for(const field of [project,text]){
    const f=fixture();await f.controller.configure(true,day);const input=field(f.rows()[0]);input.focus();await input.dispatch('compositionstart');assert.equal(selected(input),false);const ime=await input.dispatch('keydown',{key:'Enter',isComposing:true,keyCode:229});assert.equal(ime.defaultPrevented,undefined);assert.equal(selected(input),false);assert.equal(f.rows().length,1);input.value=field===project?'Committed IME heading':'Committed IME content';await input.dispatch('compositionend');await input.dispatch('keydown',{key:'Enter'});assert.equal(selected(input),true);assert.equal(f.document.activeElement,input);assert.equal(f.rows().length,1);
  }
});

test('empty removal shows a direct cross and removes whitespace drafts or cleared published rows with one click',async()=>{
  const f=fixture({initial:[]});await f.controller.configure(true,day);f.controller.appendProject();const blank=f.rows()[0];assert.equal(remove(blank).textContent,'×');project(blank).value=' \t';text(blank).value='  ';await project(blank).dispatch('input');await text(blank).dispatch('input');assert.equal(remove(blank).textContent,'×');await remove(blank).dispatch('click');assert.equal(f.rows().length,0);await f.controller.flush();assert.equal(f.calls.filter(call=>call.options.method==='POST').length,0);assert.equal(f.controller.value.drafts.size,0);
  const g=fixture();await g.controller.configure(true,day);const published=g.rows()[0];project(published).value=' ';text(published).value='\t';await project(published).dispatch('input');await text(published).dispatch('input');assert.equal(remove(published).textContent,'×');await remove(published).dispatch('click');await g.controller.flush();assert.equal(g.rows().length,0);assert.equal(g.entries.length,0);const writes=g.calls.filter(call=>call.options.method==='POST');assert.equal(writes.length,1);assert.deepEqual(JSON.parse(writes[0].options.body).operations,[{type:'remove',id:original.id}]);
});

test('empty removal handles both delete keys from either column and restores a neighboring cell or the plus button',async()=>{
  const blank={...original,id:'blank',project_id:'manual:',project_name:' ',text:'\t'};
  for(const field of [project,text])for(const key of ['Backspace','Delete'])for(const editing of [false,true]){
    const f=fixture({initial:[original,blank]});await f.controller.configure(true,day);const [first,last]=f.rows(),input=field(last);input.focus();if(editing)await input.dispatch('keydown',{key:'F2'});assert.equal(selected(input),!editing);const event=await input.dispatch('keydown',{key});assert.equal(event.defaultPrevented,true);assert.deepEqual(f.rows(),[first]);assert.equal(f.document.activeElement,field(first));assert.equal(selected(field(first)),true);await f.controller.flush();assert.equal(f.entries.length,1);
  }
  for(const field of [project,text]){
    const f=fixture({initial:[blank,original]});await f.controller.configure(true,day);const next=f.rows()[1],input=field(f.rows()[0]);input.focus();await input.dispatch('keydown',{key:'Delete'});assert.deepEqual(f.rows(),[next]);assert.equal(f.document.activeElement,field(next));assert.equal(selected(field(next)),true);
    const g=fixture({initial:[]});await g.controller.configure(true,day);g.controller.appendProject();const only=field(g.rows()[0]);only.focus();await only.dispatch('keydown',{key:'Backspace'});assert.equal(g.rows().length,0);assert.equal(g.document.activeElement,child(child(g.editor(),'todo-add-row'),'todo-add'));await g.controller.flush();assert.equal(g.calls.filter(call=>call.options.method==='POST').length,0);
  }
});

test('empty removal preserves named-only or content-only entries and ignores IME, modifiers, repeat and unavailable documents',async()=>{
  const blank={...original,id:'blank',project_id:'manual:',project_name:'',text:''},named={...original,text:''},content={...original,id:'content',project_id:'manual:',project_name:' ',text:'Content only'};
  const f=fixture({initial:[named,content]});await f.controller.configure(true,day);
  for(const row of f.rows()){
    assert.equal(remove(row).textContent,'−');for(const field of [project,text])for(const key of ['Backspace','Delete']){const input=field(row);input.focus();await input.dispatch('keydown',{key});assert.equal(f.rows().length,2);}
    await remove(row).dispatch('click');assert.equal(remove(row).textContent,'×');assert.equal(f.rows().length,2);
  }
  assert.equal(f.calls.filter(call=>call.options.method==='POST').length,0);
  for(const field of [project,text])for(const key of ['Backspace','Delete'])for(const extra of [{isComposing:true},{keyCode:229},{shiftKey:true},{ctrlKey:true},{altKey:true},{metaKey:true},{repeat:true}]){
    const g=fixture({initial:[blank]});await g.controller.configure(true,day);const input=field(g.rows()[0]);input.focus();const event=await input.dispatch('keydown',{key,...extra});assert.equal(g.rows().length,1,JSON.stringify({key,...extra}));if(extra.repeat){assert.equal(event.defaultPrevented,true);assert.equal(selected(input),true);}assert.equal(g.calls.filter(call=>call.options.method==='POST').length,0);
  }
  for(const field of [project,text]){
    const g=fixture({initial:[blank]});await g.controller.configure(true,day);const input=field(g.rows()[0]);input.focus();await input.dispatch('compositionstart');await input.dispatch('keydown',{key:'Backspace'});assert.equal(g.rows().length,1);assert.equal(g.calls.filter(call=>call.options.method==='POST').length,0);
  }
  for(const viewOnly of [false,true]){
    const g=fixture({initial:[blank],viewOnly});await g.controller.configure(true,day);if(!viewOnly)await g.controller.configure(false,day);const row=g.rows()[0];for(const field of [project,text]){const input=field(row);input.focus();await input.dispatch('keydown',{key:'Delete'});}await remove(row).dispatch('click');assert.equal(g.rows().length,1);assert.equal(g.calls.filter(call=>call.options.method==='POST').length,0);
  }
});

const orderedTodos=[original,{...original,id:'two',project_id:'b',project_name:'Beta',text:'Review preview'},{...original,id:'three',project_id:'c',project_name:'Gamma',text:'Publish'}];
const rowIds=f=>f.rows().map(row=>row.dataset.todoId);
function dragGeometry(f) {
  f.editor().rect={left:80,right:700,width:620,top:80,bottom:280,height:200};f.editor().clientHeight=200;
  f.rows().forEach((row,index)=>{row.rect={left:80,right:700,width:620,top:100+40*index,bottom:130+40*index,height:30};});
}
async function pointerStart(f,row=f.rows()[0],extra={}) {dragGeometry(f);await move(row).dispatch('pointerdown',{pointerId:7,isPrimary:true,button:0,buttons:1,clientX:110,clientY:row.rect.top+15,...extra});}
async function pointerTo(f,y,extra={}) {await f.documentEvent('pointermove',{pointerId:7,buttons:1,clientX:110,clientY:y,...extra});}
async function pointerDrop(f,y,extra={}) {await f.documentEvent('pointerup',{pointerId:7,clientX:110,clientY:y,...extra});}

test('the row handle selects both columns without editing; a short pointer movement never reorders or writes',async()=>{
  const f=fixture({initial:orderedTodos});await f.controller.configure(true,day);const first=f.rows()[0];
  await move(first).dispatch('click');assert.match(first.className,/selected/);assert.equal(move(first).getAttribute('aria-pressed'),'true');assert.equal(f.document.activeElement,move(first));assert.equal(selected(project(first)),true);assert.equal(selected(text(first)),true);
  await pointerStart(f,first);await pointerTo(f,118);assert.doesNotMatch(first.className,/dragging/);await pointerDrop(f,118);await f.controller.flush();assert.deepEqual(rowIds(f),['one','two','three']);assert.equal(f.calls.filter(call=>call.options.method==='POST').length,0);
  await text(first).dispatch('pointerdown');assert.doesNotMatch(first.className,/selected/);assert.equal(selected(text(first)),false);
});

test('grabbing a completed row preserves completion and saves only its reorder',async()=>{
  const completed={...original,completed:true,completion:{reason:'Existing verified conclusion'}},f=fixture({initial:[completed,...orderedTodos.slice(1)]});await f.controller.configure(true,day);
  const [first,second,third]=f.rows(),name=project(first),content=text(first);await pointerStart(f,first);await pointerTo(f,250);
  assert.match(first.className,/dragging/);assert.match(third.className,/drop-after/);assert.deepEqual(f.rows(),[first,second,third],'preview leaves the edit controls mounted in place');
  await pointerDrop(f,250);assert.deepEqual(f.rows(),[second,third,first]);assert.equal(project(first),name);assert.equal(text(first),content);assert.equal(f.document.activeElement,move(first));assert.doesNotMatch(first.className,/dragging/);
  await f.controller.flush();assert.deepEqual(f.entries.map(entry=>entry.id),['two','three','one']);assert.deepEqual(f.entries[2],completed);assert.equal(remove(first).textContent,'×');assert.deepEqual(JSON.parse(f.calls.find(call=>call.options.method==='POST').options.body).operations,[{type:'reorder',id:'one',ids:['two','three','one']}]);
  await f.controller.load();assert.deepEqual(f.rows(),[second,third,first]);assert.equal(move(first).getAttribute('aria-pressed'),'true');
});

test('manual and evidenced strike-through survive pointer and keyboard reorders without content writes',async()=>{
  for(const completed of [false,true]){
    const saved={...original,completed,...(completed?{completion:{reason:'Original evidence'}}:{})},f=fixture({initial:[saved,...orderedTodos.slice(1)]});await f.controller.configure(true,day);const first=f.rows()[0];if(!completed)await remove(first).dispatch('click');
    await text(first).dispatch('pointerdown');await text(first).dispatch('blur');await pointerStart(f,first);await pointerTo(f,250);await pointerDrop(f,250);await f.controller.flush();await f.controller.load();assert.equal(remove(first).textContent,'×');assert.deepEqual(f.entries[2],saved);assert.equal(text(first).value,original.text);
    await move(first).dispatch('keydown',{key:'Home'});await f.controller.flush();assert.equal(remove(first).textContent,'×');assert.deepEqual(f.entries[0],saved);assert.ok(f.calls.filter(call=>call.options.method==='POST').flatMap(call=>JSON.parse(call.options.body).operations).every(operation=>operation.type==='reorder'));
  }
});

test('handle keyboard moves queue valid single-row operations and keep cell navigation and boundaries intact',async()=>{
  const f=fixture({initial:orderedTodos});await f.controller.configure(true,day);const [first,second,third]=f.rows();
  assert.equal(move(first).getAttribute('aria-keyshortcuts'),'ArrowUp ArrowDown Home End');await move(first).dispatch('keydown',{key:'End'});await move(second).dispatch('keydown',{key:'ArrowDown'});assert.deepEqual(f.rows(),[third,second,first]);
  await f.controller.flush();assert.deepEqual(f.entries.map(entry=>entry.id),['three','two','one']);const operations=JSON.parse(f.calls.find(call=>call.options.method==='POST').options.body).operations;assert.deepEqual(operations.map(operation=>operation.id),['one','two']);assert.ok(operations.every(operation=>operation.type==='reorder'));
  await move(third).dispatch('keydown',{key:'Home'});await move(third).dispatch('keydown',{key:'ArrowUp'});for(const extra of [{altKey:true},{ctrlKey:true},{metaKey:true},{shiftKey:true},{isComposing:true},{keyCode:229}])await move(third).dispatch('keydown',{key:'End',...extra});await f.controller.flush();assert.deepEqual(f.rows(),[third,second,first]);assert.equal(f.calls.filter(call=>call.options.method==='POST').length,1);
  const input=text(third);input.focus();input.setSelectionRange(0,0);await input.dispatch('keydown',{key:'ArrowDown'});assert.equal(f.document.activeElement,text(second));assert.equal(f.calls.filter(call=>call.options.method==='POST').length,1);
});

test('Escape, cancellation, lost capture, released buttons, pagehide and outside drops cancel without writes',async()=>{
  for(const cancel of ['Escape','pointercancel','capture','buttons','pagehide','outsideX','outsideAbove','outsideBelow','disable']){
    const f=fixture({initial:orderedTodos});await f.controller.configure(true,day);const first=f.rows()[0];await pointerStart(f,first);await pointerTo(f,250);assert.match(first.className,/dragging/);
    if(cancel==='Escape')await f.documentEvent('keydown',{key:'Escape'});else if(cancel==='pointercancel')await f.documentEvent('pointercancel',{pointerId:7});else if(cancel==='capture')await move(first).dispatch('lostpointercapture',{pointerId:7});else if(cancel==='buttons')await pointerTo(f,250,{buttons:0});else if(cancel==='pagehide')f.pagehide();else if(cancel==='disable')await f.controller.configure(false,day);else await pointerDrop(f,cancel==='outsideAbove'?0:cancel==='outsideBelow'?900:250,cancel==='outsideX'?{clientX:750}:{});
    await pointerDrop(f,250);await f.controller.flush();assert.deepEqual(rowIds(f),['one','two','three'],cancel);assert.doesNotMatch(first.className,/dragging/,cancel);assert.equal(f.calls.filter(call=>call.options.method==='POST').length,0,cancel);
  }
  for(const extra of [{button:2},{isPrimary:false}]){const f=fixture({initial:orderedTodos});await f.controller.configure(true,day);await pointerStart(f,f.rows()[0],extra);await pointerTo(f,250);await pointerDrop(f,250);assert.deepEqual(rowIds(f),['one','two','three']);assert.equal(f.calls.filter(call=>call.options.method==='POST').length,0);}
});

test('drag edge scrolling stays inside the todo editor and stops immediately on cancel',async()=>{
  const f=fixture({initial:orderedTodos});await f.controller.configure(true,day);await pointerStart(f);const editor=f.editor();editor.scrollHeight=800;editor.scrollTop=100;
  await pointerTo(f,270);assert.equal(editor.scrollTop,112);assert.equal(f.document.activeElement,move(f.rows()[0]));await f.documentEvent('keydown',{key:'Escape'});await f.timers();assert.equal(editor.scrollTop,112);assert.equal(f.calls.filter(call=>call.options.method==='POST').length,0);
  await pointerStart(f);editor.scrollTop=0;await pointerTo(f,85);assert.equal(editor.scrollTop,0);await f.documentEvent('pointercancel',{pointerId:7});
});

test('blank local rows retain reordered positions across reload and save in that position after receiving a name',async()=>{
  const storage=new Map(),f=fixture({initial:orderedTodos,storage});await f.controller.configure(true,day);f.controller.appendProject();const blank=f.rows().at(-1),id=blank.dataset.todoId;
  await move(blank).dispatch('keydown',{key:'Home'});await f.controller.flush();assert.deepEqual(rowIds(f),[id,'one','two','three']);assert.equal(f.calls.filter(call=>call.options.method==='POST').length,0);
  const g=fixture({initial:orderedTodos,storage});await g.controller.configure(true,day);assert.deepEqual(rowIds(g),[id,'one','two','three']);const restored=g.rows()[0];project(restored).value='Beta';await project(restored).dispatch('input');text(restored).value='New item';await text(restored).dispatch('input');await g.controller.flush();
  assert.deepEqual(g.entries.map(entry=>entry.id),[id,'one','two','three']);assert.equal(g.entries[0].project_name,'Beta');assert.equal(g.entries[0].text,'New item');const operations=JSON.parse(g.calls.find(call=>call.options.method==='POST').options.body).operations;assert.equal(operations[0].type,'upsert');assert.deepEqual(operations[1],{type:'reorder',id,ids:[id,'one','two','three']});
});

test('a newer drag during a pending save survives the response and queues the next order',async()=>{
  let release,hold=true;const f=fixture({initial:orderedTodos,handler:async({options})=>{if(options.method==='POST'&&hold){hold=false;await new Promise(resolve=>{release=resolve;});}}});await f.controller.configure(true,day);
  const [first,,third]=f.rows();await move(first).dispatch('keydown',{key:'End'});const save=f.controller.flush();await Promise.resolve();await move(third).dispatch('keydown',{key:'Home'});assert.deepEqual(rowIds(f),['three','two','one']);release();await save;
  assert.deepEqual(f.entries.map(entry=>entry.id),['two','three','one']);assert.deepEqual(rowIds(f),['three','two','one']);await f.timers();assert.deepEqual(f.entries.map(entry=>entry.id),['three','two','one']);assert.equal(f.calls.filter(call=>call.options.method==='POST').length,2);assert.equal(f.controller.value.order,null);
});

test('polling before an older order response cannot acknowledge and lose a newer move back to the original order',async()=>{
  for(const applied of [false,true]){
    let release,hold=true;const f=fixture({initial:orderedTodos,handler:async({options,response,doc,setEntries,setRevision})=>{
      if(options.method==='POST'&&hold){hold=false;if(applied){setEntries([orderedTodos[1],orderedTodos[2],original]);setRevision(24);}await new Promise(resolve=>{release=resolve;});if(applied)return response(doc(day));}
    }});await f.controller.configure(true,day);const first=f.rows()[0];await move(first).dispatch('keydown',{key:'End'});const save=f.controller.flush();await Promise.resolve();await move(first).dispatch('keydown',{key:'Home'});
    assert.deepEqual(rowIds(f),['one','two','three']);await f.controller.load();assert.ok(f.controller.value.order,'a GET cannot settle the newer order while the older POST is pending');assert.equal(f.controller.value.orderConflict,false);
    release();await save;assert.deepEqual(rowIds(f),['one','two','three']);assert.deepEqual(f.entries.map(entry=>entry.id),['two','three','one']);await f.timers();assert.deepEqual(f.entries.map(entry=>entry.id),['one','two','three']);assert.equal(f.calls.filter(call=>call.options.method==='POST').length,2);assert.equal(f.controller.value.order,null);
  }
});

test('offline order is recovered after reload while an already acknowledged lost response needs no repeat write',async()=>{
  const storage=new Map(),f=fixture({initial:orderedTodos,storage,handler:async({options,response})=>options.method==='POST'?response({error:'offline'},503):null});await f.controller.configure(true,day);await move(f.rows()[0]).dispatch('keydown',{key:'End'});await f.controller.flush();assert.deepEqual(rowIds(f),['two','three','one']);
  const lostStorage=new Map(storage),g=fixture({initial:orderedTodos,storage});await g.controller.configure(true,day);assert.deepEqual(rowIds(g),['two','three','one']);await g.timers();assert.deepEqual(g.entries.map(entry=>entry.id),['two','three','one']);assert.equal(g.controller.value.order,null);
  const acknowledged=fixture({initial:[orderedTodos[1],orderedTodos[2],original],storage:lostStorage});await acknowledged.controller.configure(true,day);await acknowledged.timers();assert.equal(acknowledged.calls.filter(call=>call.options.method==='POST').length,0);assert.equal(acknowledged.controller.value.order,null);
});

test('an unrelated added row rebases ordering once without losing its content',async()=>{
  let first=true;const remote={...original,id:'remote',project_id:'r',project_name:'Remote',text:'Concurrent addition'};
  const f=fixture({initial:orderedTodos,handler:async({options,response,doc,setEntries,setRevision})=>{if(options.method==='POST'&&first){first=false;setEntries([...orderedTodos,remote]);setRevision(17);return response({error:'TODO_CONFLICT',current:doc(day)},409);}}});await f.controller.configure(true,day);await move(f.rows()[0]).dispatch('keydown',{key:'End'});await f.controller.flush();
  assert.deepEqual(f.entries.map(entry=>entry.id),['two','three','one','remote']);assert.deepEqual(f.entries[3],remote);assert.equal(f.calls.filter(call=>call.options.method==='POST').length,2);assert.equal(f.controller.value.orderConflict,false);
});

test('a concurrent remote reorder keeps the local order for recovery until another explicit move',async()=>{
  let first=true;const f=fixture({initial:orderedTodos,handler:async({options,response,doc,setEntries,setRevision})=>{if(options.method==='POST'&&first){first=false;setEntries([orderedTodos[1],original,orderedTodos[2]]);setRevision(31);return response({error:'TODO_CONFLICT',current:doc(day)},409);}}});await f.controller.configure(true,day);const firstRow=f.rows()[0];await move(firstRow).dispatch('keydown',{key:'End'});await f.controller.flush();await f.timers();
  assert.deepEqual(f.entries.map(entry=>entry.id),['two','one','three']);assert.deepEqual(rowIds(f),['two','three','one']);assert.equal(f.controller.value.orderConflict,true);assert.equal(f.calls.filter(call=>call.options.method==='POST').length,1);
  await move(firstRow).dispatch('keydown',{key:'Home'});await f.controller.flush();assert.deepEqual(f.entries.map(entry=>entry.id),['one','two','three']);assert.equal(f.controller.value.orderConflict,false);
});

test('independent position metadata never causes a content conflict or changes the content version',async()=>{
  let first=true;const positioned=orderedTodos.map((entry,index)=>({...entry,position:{rank:String(index),updated_at:'2026-10-14T00:00:00Z',change_id:'old',updated_by:'remote'}}));
  const f=fixture({initial:positioned,handler:async({options,response,doc,setEntries,setRevision})=>{if(options.method==='POST'&&first){first=false;setEntries(positioned.map(entry=>({...entry,position:{...entry.position,change_id:'new'}})));setRevision(18);return response({error:'TODO_CONFLICT',current:doc(day)},409);}}});await f.controller.configure(true,day);const input=text(f.rows()[0]);input.focus();input.value='New local text';await input.dispatch('input');await f.controller.flush();assert.equal(f.entries[0].text,'New local text');assert.equal(f.controller.value.conflicts.size,0);assert.equal(f.calls.filter(call=>call.options.method==='POST').length,2);
});

test('view-only and disabled documents cannot select a row for movement or reorder it',async()=>{
  for(const viewOnly of [false,true]){const f=fixture({initial:orderedTodos,viewOnly});await f.controller.configure(true,day);if(!viewOnly)await f.controller.configure(false,day);const first=f.rows()[0];await move(first).dispatch('click');await pointerStart(f,first);await pointerTo(f,250);await pointerDrop(f,250);await move(first).dispatch('keydown',{key:'End'});await f.controller.flush();assert.deepEqual(rowIds(f),['one','two','three']);assert.doesNotMatch(first.className,/selected/);assert.equal(move(first).disabled,viewOnly);assert.equal(f.calls.filter(call=>call.options.method==='POST').length,0);}
});

test('order and blank drafts retain their positions through the diary day rollover',async()=>{
  const f=fixture({initial:orderedTodos});await f.controller.configure(true,day);f.controller.appendProject();const blank=f.rows().at(-1),id=blank.dataset.todoId;await move(blank).dispatch('keydown',{key:'Home'});await f.controller.configure(true,'2026-10-15');assert.deepEqual(rowIds(f),[id,'one','two','three']);assert.equal(project(f.rows()[0]).value,'');assert.equal(f.controller.value.orderConflict,false);assert.equal(f.calls.filter(call=>call.options.method==='POST').length,0);
});

test('explicit save commits the focused field without moving focus, confirming a suggestion, or adding a row',async()=>{
  const f=fixture();await f.controller.configure(true,day);const row=f.rows()[0],input=text(row);
  input.focus();await input.dispatch('keydown',{key:'F2'});input.value='The current field value';input.setSelectionRange(7,7);
  await f.controller.flushEdits();assert.equal(f.entries[0].text,input.value);assert.equal(f.document.activeElement,input);assert.equal(selected(input),false);assert.equal(input.selectionStart,7);assert.deepEqual(f.rows(),[row]);assert.equal(f.undo.length,1);assert.equal(f.undo[0].undo_token,'todo-2');
  const name=project(row);name.focus();await name.dispatch('keydown',{key:'F2'});name.value='Be';await name.dispatch('input');assert.ok(f.options());
  await f.controller.flushEdits();assert.equal(f.entries[0].project_name,'Be');assert.equal(f.entries[0].project_id,'manual:Be');assert.ok(f.options());assert.equal(f.document.activeElement,name);
  const undoKey=await name.dispatch('keydown',{key:'z',ctrlKey:true});assert.equal(undoKey.defaultPrevented,undefined,'native text undo remains available');
});

test('explicit save confirms an unchanged edited completed task without rebinding a renamed reference',async()=>{
  const catalog=[{id:'a',name:'Alpha'}],completed={...original,project_ref:'a',completed:true,completion:{reason:'Verified evidence'}},f=fixture({initial:[completed],projects:catalog});await f.controller.configure(true,day);
  const input=project(f.rows()[0]);input.focus();await input.dispatch('keydown',{key:'F2'});catalog[0].name='Alpha renamed';await f.controller.load();await f.controller.flushEdits();
  assert.equal(f.entries[0].completed,false);assert.equal(f.entries[0].project_ref,'a');assert.equal(f.calls.filter(call=>call.options.method==='POST').length,1);assert.equal(f.undo.length,1);
});

test('explicit save drains every bounded UTF-8 batch and waits for edits made during an in-flight request',async()=>{
  let release,hold=true;const f=fixture({initial:[],handler:async({options})=>{if(options.method==='POST'&&hold){hold=false;await new Promise(done=>{release=done;});}}});await f.controller.configure(true,day);
  for(let index=0;index<12;index++){f.controller.appendProject({id:'a',name:'Alpha'});const input=text(f.rows().at(-1));input.value='文'.repeat(10000);await input.dispatch('input');}
  const pending=f.controller.flush();await Promise.resolve();const latest=text(f.rows()[0]);latest.value='Latest edit during save';await latest.dispatch('input');let finished=false;const explicit=f.controller.flushEdits().then(()=>{finished=true;});await Promise.resolve();assert.equal(finished,false);
  release();await pending;await explicit;assert.equal(f.entries.length,12);assert.equal(f.entries[0].text,'Latest edit during save');assert.equal(f.controller.value.pending.size,0);assert.equal(f.controller.value.drafts.size,0);assert.equal(finished,true);
  const writes=f.calls.filter(call=>call.options.method==='POST');assert.ok(writes.length>=2);assert.equal(f.undo.length,writes.length);for(const call of writes)assert.ok(Buffer.byteLength(call.options.body)<256*1024);
});

test('explicit save rejects failed writes, conflicts, and incomplete text while preserving recovery drafts',async()=>{
  const failed=fixture({handler:async({options,response})=>options.method==='POST'?response({error:'offline'},503):null});await failed.controller.configure(true,day);text(failed.rows()[0]).value='Keep this draft';await text(failed.rows()[0]).dispatch('input');await assert.rejects(failed.controller.flushEdits(),{code:'TODO_SAVE_FAILED'});assert.equal(text(failed.rows()[0]).value,'Keep this draft');assert.equal(failed.undo.length,0);
  const conflict=fixture({handler:async({options,response,doc,setEntries,setRevision})=>{if(options.method==='POST'){setEntries([{...original,text:'Remote edit'}]);setRevision(31);return response({current:doc(day)},409);}}});await conflict.controller.configure(true,day);text(conflict.rows()[0]).value='My edit';await text(conflict.rows()[0]).dispatch('input');await assert.rejects(conflict.controller.flushEdits(),{code:'TODO_CONFLICT'});assert.equal(text(conflict.rows()[0]).value,'My edit');assert.equal(conflict.entries[0].text,'Remote edit');
  const incomplete=fixture({initial:[]});await incomplete.controller.configure(true,day);incomplete.controller.appendProject();await incomplete.controller.flushEdits();const input=text(incomplete.rows()[0]);input.value='Needs a project';await input.dispatch('input');await assert.rejects(incomplete.controller.flushEdits(),{code:'TODO_PROJECT_REQUIRED'});await incomplete.controller.flushEdits({forUndo:true});assert.equal(incomplete.calls.filter(call=>call.options.method==='POST').length,0);assert.equal(input.value,'Needs a project');
  input.focus();await input.dispatch('compositionstart');await assert.rejects(incomplete.controller.flushEdits(),{code:'TODO_COMPOSING'});
});

test('local deletion undo restores the exact draft and its position without issuing a delete for an unsaved row',async()=>{
  const f=fixture({initial:orderedTodos});await f.controller.configure(true,day);f.controller.appendProject({id:'b',name:'Beta'});const row=f.rows().at(-1),id=row.dataset.todoId;text(row).value='Never saved';await text(row).dispatch('input');await move(row).dispatch('keydown',{key:'Home'});
  await remove(row).dispatch('click');await remove(row).dispatch('click');assert.deepEqual(rowIds(f),['one','two','three']);assert.equal(f.undo.length,1);assert.equal(f.undo[0].local,true);assert.equal(f.document.activeElement,move(f.rows()[0]));
  const result=await f.undo[0].undo(),reads=f.calls.length;await f.controller.afterUndo(result);assert.equal(f.calls.length,reads);assert.deepEqual(rowIds(f),[id,'one','two','three']);assert.equal(text(f.rows()[0]).value,'Never saved');assert.equal(f.document.activeElement,move(f.rows()[0]));
  await f.controller.flushEdits();assert.deepEqual(f.entries.map(entry=>entry.id),[id,'one','two','three']);assert.equal(f.entries[0].text,'Never saved');assert.ok(f.calls.filter(call=>call.options.method==='POST').every(call=>JSON.parse(call.options.body).operations.every(operation=>operation.type!=='remove')));
});

test('deletion during initial save records both acknowledgements and leaves stable focus for immediate global undo',async()=>{
  let release,hold=true;const f=fixture({initial:[],handler:async({options})=>{if(options.method==='POST'&&hold){hold=false;await new Promise(done=>{release=done;});}}});await f.controller.configure(true,day);f.controller.appendProject({id:'a',name:'Alpha'});const row=f.rows()[0],save=f.controller.flush();await Promise.resolve();
  await remove(row).dispatch('click');await remove(row).dispatch('click');assert.equal(f.document.activeElement,child(child(f.editor(),'todo-add-row'),'todo-add'));const explicit=f.controller.flushEdits({forUndo:true});release();await save;await explicit;
  assert.equal(f.entries.length,0);assert.deepEqual(f.undo.map(value=>value.undo_token),['todo-2','todo-3']);assert.ok(f.undo.every(value=>!value.local));assert.equal(f.controller.value.pending.size,0);
});

test('undo refresh waits for stale polling then reads again and updates a selected field without discarding local drafts',async()=>{
  let hold=false,release;const f=fixture({handler:async({options,response,doc})=>{if(!options.method&&hold){hold=false;const old=doc(day);await new Promise(done=>{release=done;});return response(old);}}});await f.controller.configure(true,day);const input=text(f.rows()[0]);input.value='Saved edit';await input.dispatch('input');await f.controller.flushEdits();input.focus();await input.dispatch('keydown',{key:'Enter'});assert.equal(selected(input),true);
  f.controller.appendProject();const blankId=f.rows().at(-1).dataset.todoId;input.focus();hold=true;const poll=f.controller.load();await Promise.resolve();f.entries=[original];f.revision=40;const refresh=f.controller.afterUndo({type:'todos'});release();await poll;await refresh;
  assert.equal(input.value,original.text);assert.equal(f.controller.value.revision,40);assert.ok(rowIds(f).includes(blankId));assert.equal(f.document.activeElement,input);
});

test('undo preparation rejects failed and conflicting saves even when an unnamed draft may be ignored',async()=>{
  for(const conflict of [false,true]){
    const f=fixture({handler:async({options,response,doc,setEntries,setRevision})=>{
      if(options.method!=='POST')return;
      if(!conflict)return response({error:'offline'},503);
      setEntries([{...original,text:'Other device edit'}]);setRevision(30);return response({current:doc(day)},409);
    }});
    await f.controller.configure(true,day);text(f.rows()[0]).value='Preserve my change';await text(f.rows()[0]).dispatch('input');
    f.controller.appendProject();const unfinished=text(f.rows().at(-1));unfinished.value='Unassigned draft';await unfinished.dispatch('input');
    await assert.rejects(f.controller.flushEdits({forUndo:true}),{code:conflict?'TODO_CONFLICT':'TODO_SAVE_FAILED'});
    assert.equal(text(f.rows()[0]).value,'Preserve my change');assert.equal(unfinished.value,'Unassigned draft');assert.equal(f.undo.length,0);
  }
});

test('an undo refresh read failure is reported without erasing unrelated drafts',async()=>{
  let offline=false;const f=fixture({handler:async({options,response})=>offline&&!options.method?response({error:'offline'},503):null});
  await f.controller.configure(true,day);f.controller.appendProject();const draft=f.rows().at(-1),id=draft.dataset.todoId;
  text(draft).value='Keep this unfinished task';await text(draft).dispatch('input');offline=true;
  await assert.rejects(f.controller.afterUndo({type:'todos'}),{code:'TODO_READ_FAILED'});
  assert.ok(rowIds(f).includes(id));assert.equal(text(draft).value,'Keep this unfinished task');
});

test('right-clicking any row part offers four localized actions without entering text editing',async()=>{
  for(const locale of ['en','zh']){
    const f=fixture({locale});await f.controller.configure(true,day);const row=f.rows()[0];
    for(const target of [row,project(row),text(row),move(row),remove(row)]){
      await target.dispatch('pointerdown',{button:2});const event=await target.dispatch('contextmenu',{clientX:120,clientY:180});
      assert.equal(event.defaultPrevented,true);assert.equal(event.propagationStopped,true);
      assert.deepEqual(f.menu().children.map(button=>button.textContent),locale==='zh'?['上一行新建条目','下一行新建条目','添加删除线','删除本条目']:['Insert entry above','Insert entry below','Add strikethrough','Delete this entry']);
      assert.equal(f.menu().getAttribute('role'),'menu');assert.ok(f.menu().children.every(button=>button.getAttribute('role')==='menuitem'));
      assert.equal(f.document.activeElement,f.menu().children[0]);assert.equal(selected(project(row)),true);assert.equal(selected(text(row)),true);
    }
    assert.equal(f.calls.filter(call=>call.options.method==='POST').length,0);
  }
});

test('context insertion retains its position across draft reload and saving, including both edges',async()=>{
  for(const [targetIndex,actionIndex] of [[0,0],[1,0],[1,1],[2,1]]){
    const storage=new Map(),f=fixture({initial:orderedTodos,storage});await f.controller.configure(true,day);
    await f.rows()[targetIndex].dispatch('contextmenu',{clientX:100,clientY:100});await f.menu().children[actionIndex].dispatch('click');
    const index=targetIndex+actionIndex,row=f.rows()[index],id=row.dataset.todoId,expected=['one','two','three'];expected.splice(index,0,id);
    assert.equal(f.menu(),undefined);assert.deepEqual(rowIds(f),expected);assert.equal(project(row).value,'');assert.equal(text(row).value,'');assert.equal(f.document.activeElement,project(row));assert.equal(selected(project(row)),false);
    const g=fixture({initial:orderedTodos,storage});await g.controller.configure(true,day);assert.deepEqual(rowIds(g),expected);
    const restored=g.rows()[index];project(restored).value='Beta';await project(restored).dispatch('input');text(restored).value='Inserted task';await text(restored).dispatch('input');await g.controller.flushEdits();
    assert.deepEqual(g.entries.map(entry=>entry.id),expected);assert.equal(g.entries[index].text,'Inserted task');
  }
});

test('context strikethrough toggles recoverable local state without recording completion or deletion',async()=>{
  const storage=new Map(),f=fixture({storage});await f.controller.configure(true,day);const row=f.rows()[0];
  await row.dispatch('contextmenu',{clientX:100,clientY:100});await f.menu().children[2].dispatch('click');
  assert.equal(row.getAttribute('data-removal-ready'),'');assert.equal(f.controller.value.removals.has('one'),true);assert.equal(f.entries[0].completed,false);
  const g=fixture({storage});await g.controller.configure(true,day);await g.rows()[0].dispatch('contextmenu',{clientX:100,clientY:100});assert.equal(g.menu().children[2].textContent,'Remove strikethrough');await g.menu().children[2].dispatch('click');
  assert.equal(g.rows()[0].getAttribute('data-removal-ready'),null);assert.equal(g.document.activeElement,move(g.rows()[0]));await g.controller.flushEdits();
  assert.equal(g.calls.filter(call=>call.options.method==='POST').length,0);assert.deepEqual(g.entries,[original]);
});

test('removing evidenced strikethrough uses the reopen write and preserves the project reference',async()=>{
  const reference={id:'a',members:['source/project']},completed={...original,project_ref:reference,completed:true,completion:{reason:'Verified'}},f=fixture({initial:[completed]});await f.controller.configure(true,day);
  await text(f.rows()[0]).dispatch('contextmenu',{clientX:100,clientY:100});assert.equal(f.menu().children[2].textContent,'Remove strikethrough');await f.menu().children[2].dispatch('click');await f.controller.flushEdits();
  const body=JSON.parse(f.calls.find(call=>call.options.method==='POST').options.body);assert.equal(body.operations[0].reopen,true);assert.deepEqual(body.operations[0].entry.project_ref,reference);assert.equal(f.entries[0].completed,false);assert.equal(f.entries[0].text,original.text);assert.equal(f.undo.length,1);
});

test('context deletion is immediate and shares the saved and local draft undo paths',async()=>{
  for(const draft of [false,true]){
    const f=fixture();await f.controller.configure(true,day);if(draft)f.controller.appendProject();const row=f.rows().at(-1),id=row.dataset.todoId;
    await row.dispatch('contextmenu',{clientX:100,clientY:100});await f.menu().children[3].dispatch('click');await f.controller.flush();assert.ok(!rowIds(f).includes(id));assert.equal(f.undo.length,1);
    if(draft){assert.equal(f.undo[0].local,true);await f.undo[0].undo();assert.equal(rowIds(f).at(-1),id);assert.equal(f.calls.filter(call=>call.options.method==='POST').length,0);}
    else{assert.deepEqual(f.entries,[]);assert.deepEqual(JSON.parse(f.calls.find(call=>call.options.method==='POST').options.body).operations,[{type:'remove',id}]);assert.ok(f.undo[0].undo_token);}
  }
});

test('the row menu supports keyboard opening, navigation, focus return and viewport edges',async()=>{
  const f=fixture();await f.controller.configure(true,day);const input=text(f.rows()[0]);input.focus();
  await input.dispatch('keydown',{key:'F10',shiftKey:true});let menu=f.menu();assert.equal(menu.style.left,'100px');assert.equal(menu.style.top,'125px');
  await menu.dispatch('keydown',{key:'ArrowUp'});assert.equal(f.document.activeElement,menu.children[3]);await menu.dispatch('keydown',{key:'Home'});assert.equal(f.document.activeElement,menu.children[0]);await menu.dispatch('keydown',{key:'End'});assert.equal(f.document.activeElement,menu.children[3]);await menu.dispatch('keydown',{key:'ArrowDown'});assert.equal(f.document.activeElement,menu.children[0]);
  await menu.dispatch('keydown',{key:'Escape'});assert.equal(f.menu(),undefined);assert.equal(f.document.activeElement,input);
  await input.dispatch('keydown',{key:'ContextMenu'});await f.menu().dispatch('keydown',{key:'Tab'});assert.equal(f.menu(),undefined);assert.equal(f.document.activeElement,input);
  f.view.innerWidth=390;f.view.innerHeight=240;await f.rows()[0].dispatch('contextmenu',{clientX:389,clientY:239});menu=f.menu();assert.ok(parseFloat(menu.style.left)+menu.getBoundingClientRect().width<=384);assert.ok(parseFloat(menu.style.top)+menu.getBoundingClientRect().height<=234);
});

test('menus close on outside clicks and lifecycle changes and reject stale deleted-row actions',async()=>{
  const f=fixture();await f.controller.configure(true,day);const open=()=>f.rows()[0].dispatch('contextmenu',{clientX:100,clientY:100});
  for(const dismiss of [()=>f.documentEvent('pointerdown',{target:f.document.body,button:0}),()=>f.viewEvent('scroll'),()=>f.viewEvent('resize'),()=>f.viewEvent('blur'),()=>f.editor().dispatch('scroll')]){await open();assert.ok(f.menu());await dismiss();assert.equal(f.menu(),undefined);}
  await open();const stale=f.menu().children[3];f.entries=[];f.revision=12;await f.controller.load();assert.equal(f.menu(),undefined);await stale.dispatch('click');assert.equal(f.calls.filter(call=>call.options.method==='POST').length,0);
  f.entries=[original];await f.controller.load();await open();await f.controller.configure(true,'2026-10-15');assert.equal(f.menu(),undefined);await open();await f.controller.configure(false,'2026-10-15');assert.equal(f.menu(),undefined);
});

test('outside right-clicks and keyboard context menus dismiss a row menu without suppressing native menus',async()=>{
  const f=fixture();await f.controller.configure(true,day);const row=f.rows()[0],open=()=>row.dispatch('contextmenu',{clientX:100,clientY:100});
  for(const [type,fields] of [['pointerdown',{button:2}],['contextmenu',{}],['keydown',{key:'ContextMenu'}],['keydown',{key:'F10',shiftKey:true}]]){
    await open();const event=await f.documentEvent(type,{target:f.document.body,...fields});
    assert.equal(f.menu(),undefined,type);assert.equal(row.getAttribute('aria-expanded'),null);assert.equal(event.defaultPrevented,undefined);
  }
  await open();const menu=f.menu();await f.documentEvent('contextmenu',{target:menu.children[0]});assert.equal(f.menu(),menu,'the current menu can keep its own context-menu suppression');
  f.controller.dismiss();assert.equal(f.menu(),undefined);assert.equal(f.calls.filter(call=>call.options.method==='POST').length,0);
});

test('disabled, view-only and composing rows cannot open maintenance menus',async()=>{
  for(const mode of ['disabled','viewOnly','composing']){
    const f=fixture({viewOnly:mode==='viewOnly'});await f.controller.configure(true,day);if(mode==='disabled')await f.controller.configure(false,day);if(mode==='composing')await text(f.rows()[0]).dispatch('compositionstart');
    const event=await f.rows()[0].dispatch('contextmenu',{clientX:100,clientY:100});assert.equal(event.defaultPrevented,undefined);assert.equal(f.menu(),undefined);await move(f.rows()[0]).dispatch('keydown',{key:'F10',shiftKey:true});assert.equal(f.menu(),undefined);assert.equal(f.calls.filter(call=>call.options.method==='POST').length,0);
  }
});

test('an open menu follows completion changes and a conflicting reopen retains the local draft',async()=>{
  let conflict=false;const f=fixture({handler:async({options,response,doc,setEntries,setRevision})=>{if(conflict&&options.method==='POST'){setEntries([{...original,text:'Remote edit',completed:true}]);setRevision(30);return response({current:doc(day)},409);}}});await f.controller.configure(true,day);
  await f.rows()[0].dispatch('contextmenu',{clientX:100,clientY:100});f.entries=[{...original,completed:true}];f.revision=11;await f.controller.load();assert.equal(f.menu().children[2].textContent,'Remove strikethrough');conflict=true;await f.menu().children[2].dispatch('click');await assert.rejects(f.controller.flushEdits(),{code:'TODO_CONFLICT'});assert.equal(f.entries[0].text,'Remote edit');assert.equal(text(f.rows()[0]).value,original.text);assert.equal(f.undo.length,0);
});
