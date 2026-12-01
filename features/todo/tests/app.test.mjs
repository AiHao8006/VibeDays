import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {harness} from './helpers/web-app.mjs';

test('automatic first-read recovery restores todo project labels without changing saved task references',async()=>{
  for(const windowWidth of [1200,390]){
    let unavailable=true;
    const f=await harness({todoEnabled:true,windowWidth,viewportWidth:windowWidth===390?292:800,
      todoEntries:[{id:'retained',project_ref:{id:'a',members:[]},text:'Retain task',completed:false}],
      readStatus:url=>unavailable&&url.startsWith('/api/timeline')?503:200});
    const heading=()=>f.session.todos.section.querySelector('.todo-project').value;
    assert.equal(heading(),'项目暂不可用');
    unavailable=false;f.advance(2500);await f.tickIntervals();
    assert.ok(f.session.timeline);assert.equal(heading(),'a');
    assert.equal(f.transports.some(call=>call.options.method==='POST'&&call.url!=='/api/diagnostics'),false);
  }
});

test('a slow initial todo configuration leaves the first diary and subsequent status reads available',async()=>{
  const gate=Promise.withResolvers(),requested=Promise.withResolvers();
  const f=await harness({autoStart:false,todoEnabled:true,todoResponse:value=>{requested.resolve();return gate.promise.then(()=>({status:200,value}));}});
  await f.session.startDiary();await requested.promise;
  assert.ok(f.session.timeline);assert.ok(f.nodes.get('bubbles').querySelectorAll('.bubble').length>0);
  assert.ok(f.calls.findIndex(url=>url.startsWith('/api/timeline'))<f.calls.findIndex(url=>url.startsWith('/api/todos')));
  f.status={state:'running',timeline_revision:'one',source_epoch:'four',data_action:{state:'running',action:'refresh',phase:'uploading'}};
  await f.session.pollStatus(true);assert.equal(f.nodes.get('status-label').textContent,'上传');
  gate.resolve();await f.session.featuresRead;assert.equal(f.session.todos.enabled,true);
  assert.equal(f.transports.some(call=>call.options.method==='POST'),false);
});

test('deferred todo anchors survive reload in both timeline layouts and yield to a new user navigation',async()=>{
  for(const windowWidth of [1200,390])for(const project of [null,'a'])for(const navigate of [false,true]){
    const options={todoEnabled:true,windowWidth,viewportWidth:windowWidth===390?292:800,viewportHeight:800};
    const first=await harness({...options,storage:new Map([['aidiary-todo-height-v1','600']])});
    if(project)await first.session.showProject(project);
    const firstScroll=first.nodes.get('timeline-scroll');firstScroll.scrollTop=Number.parseFloat(first.nodes.get('stage').style.height);firstScroll.scrollLeft=30;
    first.session.onScroll();await first.turn();first.pagehide();
    const saved=first.session.readingAnchor();assert.equal(saved.extension,'todo');
    const serialized=first.storage.get('aidiary-reading-v1'),gate=Promise.withResolvers(),requested=Promise.withResolvers();
    const reopened=await harness({...options,autoStart:false,storage:first.storage,todoResponse:value=>{requested.resolve();return gate.promise.then(()=>({status:200,value}));}});
    await reopened.session.startDiary();await requested.promise;
    assert.equal(reopened.storage.get('aidiary-reading-v1'),serialized,'a pending feature anchor is not replaced by the temporary diary position');
    let userAnchor=null;
    if(navigate){await reopened.session.showProject('b');userAnchor=reopened.session.readingAnchor();}
    gate.resolve();await reopened.session.featuresRead;
    const restored=reopened.session.readingAnchor();
    assert.equal(reopened.session.selectedProject,navigate?'b':project);
    assert.equal(restored.extension,navigate?userAnchor.extension:saved.extension);
    assert.equal(restored.date,navigate?userAnchor.date:saved.date);
    assert.ok(Math.abs(restored.fraction-(navigate?userAnchor.fraction:saved.fraction))<.001);
    assert.equal(restored.scrollLeft,navigate?userAnchor.scrollLeft:saved.scrollLeft);
  }
});

test('legacy todo anchors normalize after the module mounts without losing the saved main or project position',async()=>{
  for(const project of [null,'a']){
    const options={todoEnabled:true,viewportHeight:800},storage=new Map([['aidiary-todo-height-v1','600']]);
    const first=await harness({...options,storage});if(project)await first.session.showProject(project);
    const scroll=first.nodes.get('timeline-scroll');scroll.scrollTop=Number.parseFloat(first.nodes.get('stage').style.height);scroll.scrollLeft=47;first.pagehide();
    const anchor=first.session.readingAnchor();assert.equal(anchor.extension,'todo');
    const legacy=JSON.parse(storage.get('aidiary-reading-v1'));
    legacy.anchor.todo=true;delete legacy.anchor.extension;
    if(legacy.main?.anchor?.extension==='todo'){legacy.main.anchor.todo=true;delete legacy.main.anchor.extension;}
    storage.set('aidiary-reading-v1',JSON.stringify(legacy));
    const gate=Promise.withResolvers(),requested=Promise.withResolvers();
    const reopened=await harness({...options,storage,autoStart:false,todoResponse:value=>{requested.resolve();return gate.promise.then(()=>({status:200,value}));}});
    await reopened.session.startDiary();await requested.promise;
    assert.equal(JSON.parse(storage.get('aidiary-reading-v1')).anchor.todo,true,'the legacy marker remains available during module loading');
    gate.resolve();await reopened.session.featuresRead;
    const restored=reopened.session.readingAnchor();
    assert.equal(restored.extension,'todo');assert.equal(restored.snake,anchor.snake);
    assert.ok(Math.abs(restored.fraction-anchor.fraction)<.001);assert.equal(restored.scrollLeft,anchor.scrollLeft);
    const saved=JSON.parse(storage.get('aidiary-reading-v1'));assert.equal(saved.anchor.extension,'todo');assert.equal(Object.hasOwn(saved,'rawAnchors'),false);
  }
});

test('navigation during a saved span read cannot rebind the old todo anchor to the newer main view',async()=>{
  const storage=new Map([['aidiary-todo-height-v1','600'],['aidiary-reading-v1',JSON.stringify({version:1,projectId:null,anchor:{date:'2026-10-11',type:'day',extension:'todo',fraction:.7,scrollLeft:47},span:{from:'2026-08-12',to:'2026-10-11'},main:{anchor:null,span:null}})]]);
  const gate=Promise.withResolvers(),requested=Promise.withResolvers();
  const f=await harness({todoEnabled:true,viewportHeight:800,storage,autoStart:false,responseTransform:(value,url)=>{if(url.includes('from=2026-08-12')){requested.resolve();return gate.promise.then(()=>value);}return value;}});
  const opening=f.session.startDiary();await requested.promise;
  await f.session.loadWindow('2026-06-15',{locate:true});const anchor=f.session.readingAnchor();
  gate.resolve();await opening;await f.session.featuresRead;
  const after=f.session.readingAnchor();
  assert.equal(f.session.selectedProject,null);assert.equal(after.date,anchor.date);assert.ok(Math.abs(after.fraction-anchor.fraction)<.001);assert.equal(after.scrollLeft,anchor.scrollLeft);
  assert.equal(JSON.parse(storage.get('aidiary-reading-v1')).anchor.date,anchor.date);
});

test('sidebar Latest and cached minimap navigation take precedence over a pending todo reload anchor',async()=>{
  for(const action of ['latest','minimap'])for(const project of [null,'a']){
    const options={todoEnabled:true,viewportHeight:800},storage=new Map([['aidiary-todo-height-v1','600']]);
    const first=await harness({...options,storage});if(project)await first.session.showProject(project);
    first.nodes.get('timeline-scroll').scrollTop=Number.parseFloat(first.nodes.get('stage').style.height);first.pagehide();
    const saved=JSON.parse(storage.get('aidiary-reading-v1'));assert.equal(saved.anchor.extension,'todo');saved.anchor.fraction=.05;storage.set('aidiary-reading-v1',JSON.stringify(saved));
    const gate=Promise.withResolvers(),requested=Promise.withResolvers();
    const reopened=await harness({...options,storage,autoStart:false,todoResponse:value=>{requested.resolve();return gate.promise.then(()=>({status:200,value}));}});
    await reopened.session.startDiary();await requested.promise;
    if(action==='latest')await reopened.nodes.get('latest').dispatch('click');else reopened.session.navigateMiniDate('2026-10-01');
    await reopened.turn();const anchor=reopened.session.readingAnchor();
    gate.resolve();await reopened.session.featuresRead;
    const after=reopened.session.readingAnchor();assert.equal(after.date,anchor.date,`${action}, ${project||'main'}`);assert.equal(after.extension,anchor.extension);assert.ok(Math.abs(after.fraction-anchor.fraction)<.001);assert.equal(after.scrollLeft,anchor.scrollLeft);
  }
});

test('a fresh todo reader receives verified historical labels from the host without retaining them across unrelated publications',async()=>{
  let history=[{id:'old-whole',name:'Original reviewed project',members:['source/one','source/two']}];
  const f=await harness({todoEnabled:true,todoEntries:[{id:'retired',project_ref:{id:'old-whole',members:['source/one','source/two']},project_id:'old-whole',project_name:'',text:'Preserve task',completed:false}],responseTransform:value=>({...value,reference_projects:history})});
  const heading=()=>f.session.todos.section.querySelector('.todo-project').value;
  assert.equal(heading(),'Original reviewed project');
  history=[];f.publication={revision:'two',epoch:'new-unrelated-epoch'};f.status={state:'completed',timeline_revision:'two',source_epoch:'new-unrelated-epoch'};
  await f.session.poll(true);
  assert.equal(heading(),'项目暂不可用');
  assert.equal(f.transports.some(call=>call.options.method==='POST'&&call.url.startsWith('/api/todos')),false);
});

test('todo references use the timeline alias catalog and discard retired mappings on a new publication',async()=>{
  let aliases={'old-group':'a'};
  const f=await harness({todoEnabled:true,todoEntries:[{id:'linked',project_ref:'old-group',project_id:'old-group',project_name:'Legacy heading',text:'Keep this task',completed:false}],responseTransform:value=>({...value,aliases,projects:value.projects?.map(project=>({...project,name:project.id==='a'?'Current A':'Current B'}))})});
  const heading=()=>f.session.todos.section.querySelector('.todo-project').value;
  assert.equal(heading(),'Current A');
  aliases={'old-group':'b'};f.publication={revision:'two',epoch:'five'};f.status={state:'completed',timeline_revision:'two',source_epoch:'five'};
  await f.session.poll(true);assert.equal(heading(),'Current B');
  aliases={};f.publication={revision:'three',epoch:'six'};f.status={state:'completed',timeline_revision:'three',source_epoch:'six'};
  await f.session.poll(true);assert.equal(heading(),'Legacy heading');
  assert.equal(f.transports.some(call=>call.options.method==='POST'&&call.url.startsWith('/api/todos')),false);
});

test('an inactive todo project follows the full catalog without changing the visible project sidebar',async()=>{
  let name='Current inactive project';
  const f=await harness({todoEnabled:true,todoEntries:[{id:'inactive-task',project_ref:{id:'old-inactive',members:['source/inactive']},project_id:'old-inactive',project_name:'Saved old heading',text:'Continue later',completed:false}],responseTransform:value=>({...value,project_catalog:[...(value.projects||[]),{id:'inactive',name,members:['source/inactive']}],aliases:{'old-inactive':'inactive'}})});
  const heading=()=>f.session.todos.section.querySelector('.todo-project').value;
  assert.equal(heading(),name);
  const row=f.session.todos.section.querySelector('.todo-row'),initialColor=row.style['--project-color'];
  assert.notEqual(initialColor,'#8c8d87');
  assert.equal(f.nodes.get('projects').querySelectorAll('button').some(node=>node.textContent===name),false);
  name='Renamed inactive project';f.publication={revision:'two',epoch:'five'};f.status={state:'completed',timeline_revision:'two',source_epoch:'five'};
  await f.session.poll(true);assert.equal(heading(),name);
  assert.equal(row.style['--project-color'],initialColor);
  assert.equal(f.transports.some(call=>call.options.method==='POST'&&call.url.startsWith('/api/todos')),false);
});

test('a linked heading keeps its project color when a later catalog needs its verified historical name',async()=>{
  const reference={id:'original-group',members:['first/native','second/native','third/native']};let split=false;
  const f=await harness({todoEnabled:true,todoEntries:[{id:'linked',project_ref:reference,text:'Continue the same task',completed:false}],responseTransform:value=>({...value,project_catalog:split?[{id:'a',name:'AIdiary interface',kind:'codex_project',members:reference.members.slice(0,2)},{id:'b',name:'AIdiary processing',kind:'codex_project',members:reference.members.slice(2)}]:[{id:'a',name:'AIdiary',kind:'codex_project',members:reference.members}],reference_projects:[{id:reference.id,name:'AIdiary',kind:'codex_project',members:reference.members}]})});
  const row=f.session.todos.section.querySelector('.todo-row'),heading=row.querySelector('.todo-project'),originalColor=row.style['--project-color'];assert.equal(heading.value,'AIdiary');assert.notEqual(originalColor,'#8c8d87');
  split=true;f.publication={revision:'two',epoch:'split-epoch'};f.status={state:'completed',timeline_revision:'two',source_epoch:'split-epoch'};await f.session.poll(true);
  assert.equal(heading.value,'AIdiary');assert.equal(row.style['--project-color'],originalColor);assert.equal(f.transports.some(call=>call.options.method==='POST'&&call.url.startsWith('/api/todos')),false);
});

test('a stalled todo read cannot keep status polling busy or lose the existing todo document',async()=>{
  let stalled=false;
  const f=await harness({todoEnabled:true,todoResponse:async value=>({status:200,value:stalled?new Promise(()=>{}):value})});
  stalled=true;const polling=f.session.poll(true);await f.turn();await f.flushRequestTimeouts();await polling;
  assert.equal(f.transports.filter(call=>call.url==='/api/diagnostics').map(call=>JSON.parse(call.options.body)).some(row=>row.code==='TODO_READ_TIMEOUT'),true);
  stalled=false;f.status={state:'running',timeline_revision:'one',source_epoch:'four',data_action:{state:'running',action:'refresh',phase:'uploading'}};await f.session.poll(true);
  assert.equal(f.nodes.get('status-label').textContent,'上传');assert.equal(f.session.todos.enabled,true);
});

test('available preferences configure todos while status is stalled and retain its timeout diagnosis',async()=>{
  let stalled=false;const f=await harness({todoEntries:[{id:'preserved',project_id:'manual:My%20project',project_name:'My project',text:'Keep original text',completed:false}],statusResponse:async value=>({status:200,value:stalled?new Promise(()=>{}):value})});assert.equal(f.session.todos.section,null);
  f.todoEnabled=true;stalled=true;const polling=f.session.poll(true);await f.turn();assert.equal(f.session.todos.enabled,true);const section=f.session.todos.section;assert.equal(section.querySelector('.todo-project').value,'My project');assert.equal(section.querySelector('.todo-text').value,'Keep original text');
  await f.flushRequestTimeouts();await polling;assert.equal(f.nodes.get('status-label').textContent,'状态暂不可用');assert.equal(f.session.todos.enabled,true);assert.equal(f.transports.filter(call=>call.url==='/api/diagnostics').map(call=>JSON.parse(call.options.body)).some(value=>value.code==='STATUS_READ_TIMEOUT'),true);
  stalled=false;await f.session.poll(true);assert.equal(f.nodes.get('status-label').textContent,'本地');assert.equal(f.session.todos.section,section);assert.equal(section.querySelector('.todo-text').value,'Keep original text');assert.equal(f.transports.some(call=>call.options.method==='POST'&&call.url.startsWith('/api/todos')),false);
});

test('skill todo preference defaults off and adds one current-day slot that follows vertical timeline navigation',async()=>{
  const f=await harness();assert.equal(f.session.todos.section,null);assert.equal(f.calls.some(url=>url.startsWith('/api/todos')),false);
  f.todoEnabled=true;await f.session.poll(true);
  const section=f.session.todos.section,scroll=f.nodes.get('timeline-scroll');
  assert.equal(section.hidden,false);assert.equal(section.parent.className,'todo-placement');assert.equal(section.parent.parent.id,'stage');assert.equal(section.dataset.date,'2026-10-11');
  assert.equal(Number.parseFloat(section.parent.style.top),31*156);assert.equal(f.session.geometry.totalHeight,31*156+132);
  const before=scroll.scrollTop;scroll.scrollTop-=156;f.session.onScroll();await f.turn();assert.equal(section,f.session.todos.section);assert.equal(scroll.scrollTop,before-156);
  f.todoEnabled=false;await f.session.poll(true);assert.equal(section.hidden,true);assert.equal(f.session.geometry.totalHeight,31*156);
});

test('bubble and project shafts provide the optional todo menu with matching project identity and color',async()=>{
  const f=await harness({todoEnabled:true});const card=f.nodes.get('bubbles').querySelector('.bubble');
  let prevented=false;await card.dispatch('contextmenu',{preventDefault(){prevented=true;},clientX:150,clientY:200});assert.equal(prevented,true);
  const menu=f.nodes.get('journal').querySelector('.bubble-context-menu'),add=menu.children.find(node=>node.dataset.action==='todo-add');assert.equal(add.textContent,'加入 todo list');await add.dispatch('click');
  let row=f.session.todos.section.querySelector('.todo-row');assert.equal(row.querySelector('.todo-project').value,card.dataset.projectId);assert.equal(row.style['--project-color'],card.style['--project-color']);
  const shaft=f.nodes.get('lines').querySelectorAll('line').find(node=>node.attributes['data-project-id']==='b');assert.ok(shaft);await shaft.dispatch('contextmenu',{preventDefault(){},clientX:160,clientY:210});
  const shaftMenu=f.nodes.get('journal').querySelector('.bubble-context-menu');assert.ok(shaftMenu.children.some(node=>node.dataset.action==='create-diary'));
  await shaftMenu.children.find(node=>node.dataset.action==='todo-add').dispatch('click');assert.equal(f.session.todos.section.querySelectorAll('.todo-row').length,2);
  row=f.session.todos.section.querySelectorAll('.todo-row')[1];assert.equal(row.querySelector('.todo-project').value,'b');assert.equal(row.style['--project-color'],shaft.attributes.stroke);
  await f.session.showProject('a');assert.equal(f.session.todos.section.hidden,false);assert.equal(Number.parseFloat(f.session.todos.section.parent.style.top),f.session.snake.totalHeight-132);
  assert.equal(f.transports.some(call=>call.options.method==='POST'),false);
});

test('todo row and diary menus replace each other for pointer and keyboard requests and dismiss outside native menus',async()=>{
  const f=await harness({strictDom:true,todoEnabled:true,todoEntries:[{id:'task',project_id:'a',project_name:'a',text:'Keep this task',completed:false}]});
  const row=f.session.todos.section.querySelector('.todo-row'),card=f.nodes.get('bubbles').querySelector('.bubble');
  const rowMenu=()=>f.document.body.querySelector('.todo-context-menu'),diaryMenu=()=>f.nodes.get('journal').querySelector('.bubble-context-menu');
  const event=(target,fields={})=>({target,clientX:150,clientY:200,preventDefault(){this.defaultPrevented=true;},stopPropagation(){this.stopped=true;},...fields});
  for(const [type,fields] of [['contextmenu',{}],['keydown',{key:'ContextMenu'}],['keydown',{key:'F10',shiftKey:true}]]){
    await row.dispatch(type,event(row,fields));assert.ok(rowMenu());
    // The diary opener's existing extension lifecycle must close the row menu
    // even when invoked without a preceding pointer event.
    await card.dispatch(type,event(card,fields));assert.ok(diaryMenu());assert.equal(rowMenu(),null);
    const request=event(row,fields);await f.documentEvent(type,request);await row.dispatch(type,request);
    assert.ok(rowMenu());assert.equal(diaryMenu(),null);
    const native=event(f.nodes.get('sidebar'));await f.documentEvent('contextmenu',native);
    assert.equal(rowMenu(),null);assert.equal(diaryMenu(),null);assert.equal(native.defaultPrevented,undefined);
  }
  assert.equal(f.transports.some(call=>call.options.method==='POST'),false);
});

test('todo text keeps its input and selection context through language, virtual range and publication updates',async()=>{
  const f=await harness({todoEnabled:true,todoEntries:[{id:'task',project_id:'a',project_name:'a',text:'Write a test',completed:true}]});
  const section=f.session.todos.section,row=section.querySelector('.todo-row'),input=row.querySelector('.todo-text');input.focus();section.children[1].scrollTop=22;
  f.uiLanguage='en';await f.session.poll(true);assert.equal(f.activeElement,input);assert.equal(section.children[1].scrollTop,22);assert.equal(row.querySelector('.todo-remove').title,'Confirm removal');
  f.publication={revision:'two',epoch:'four'};f.status={state:'completed',timeline_revision:'two',source_epoch:'four'};await f.session.poll(true);
  assert.equal(section.querySelector('.todo-row'),row);assert.equal(f.activeElement,input);assert.match(row.className,/completed/);
  const css=await fs.readFile(new URL('../web/style.css',import.meta.url),'utf8');assert.match(css,/\.todo-row\[data-removal-ready\] \.todo-text, \.todo-row\[data-removal-ready\] \.todo-project\s*\{[^}]*text-decoration-line:\s*line-through/);
  assert.match(css,/\.todo-editor\s*\{[^}]*overflow-y:\s*auto/);assert.match(css,/\.todo-document\s*\{[^}]*position:\s*sticky/);assert.match(css,/\.todo-placement\s*\{[^}]*position:\s*absolute/);
});

test('todo review progress is translated within the existing sync status control',async()=>{
  const f=await harness({todoEnabled:true});f.status={state:'running',timeline_revision:'one',source_epoch:'four',data_action:{state:'running',action:'refresh',phase:'reviewing_todos'}};await f.session.poll(true);
  assert.equal(f.nodes.get('status-label').textContent,'检查待办完成情况');assert.equal(f.transports.some(call=>call.options.method==='POST'),false);
});

test('the current-day todo board remains visible after rollover before any new diary publication',async()=>{
  const f=await harness({todoEnabled:true,todoEntries:[{id:'older',project_id:'a',project_name:'a',text:'Keep working',completed:false}]});
  f.advance(86400000);await f.session.poll(true);
  assert.equal(f.session.todos.date,'2026-10-12');assert.equal(f.session.todos.section.hidden,false);assert.ok(f.session.geometry.byDate.has('2026-10-12'));
  assert.equal(f.session.todos.section.querySelector('.todo-text').value,'Keep working');assert.equal(f.session.geometry.totalHeight,32*156+132);
  assert.equal(f.transports.some(call=>call.options.method==='POST'),false);
});


test('todo heading occupies the date rail in two lines and follows both timeline layouts',async()=>{
  const f=await harness({todoEnabled:true}),stage=f.nodes.get('stage');
  const rail=stage.querySelector('.todo-label-rail'),label=rail.querySelector('.todo-date-label');
  assert.equal(rail.hidden,false);assert.equal(stage.children[0],rail);
  assert.deepEqual(label.children.map(node=>node.textContent),['todo','list']);
  assert.match(label.className,/date-label/);assert.equal(Number.parseFloat(label.style.top),Number.parseFloat(f.session.todos.section.parent.style.top)+66);
  await f.session.showProject('a');assert.match(label.className,/snake-date/);assert.equal(Number.parseFloat(f.session.todos.section.style.left),66);
  f.todoEnabled=false;await f.session.poll(true);assert.equal(rail.hidden,true);
  f.todoEnabled=true;await f.session.poll(true);assert.equal(rail.hidden,false);assert.match(label.className,/snake-date/);
});

test('resizing the todo divider changes both timeline geometries, keeps its viewport bottom and persists without data writes',async()=>{
  const storage=new Map(),f=await harness({todoEnabled:true,viewportHeight:800,storage});
  const section=f.session.todos.section,scroll=f.nodes.get('timeline-scroll'),divider=section.querySelector('.todo-divider');
  scroll.scrollTop=f.session.geometry.totalHeight-800;
  const before=scroll.scrollTop,dayTop=f.session.geometry.byDate.get('2026-10-11').y;
  await divider.dispatch('keydown',{key:'ArrowUp',preventDefault(){},stopPropagation(){}});
  assert.equal(section.style.height,'148px');assert.equal((f.session.geometry.totalHeight-f.session.geometry.extensionTop),148);assert.equal(scroll.scrollTop,before+16);
  assert.equal(f.session.geometry.byDate.get('2026-10-11').y,dayTop);assert.equal(storage.get('aidiary-todo-height-v1'),'148');
  const label=f.nodes.get('stage').querySelector('.todo-date-label');assert.equal(Number.parseFloat(label.style.top),f.session.geometry.extensionTop+74);
  await f.session.showProject('a');assert.equal(Number.parseFloat(section.parent.style.top),f.session.snake.totalHeight-148);
  await divider.dispatch('keydown',{key:'ArrowUp',shiftKey:true,preventDefault(){},stopPropagation(){}});assert.equal(section.style.height,'188px');
  assert.equal(Number.parseFloat(section.parent.style.top),f.session.snake.totalHeight-188);
  await f.session.showAll();assert.equal((f.session.geometry.totalHeight-f.session.geometry.extensionTop),188);
  f.uiLanguage='en';await f.session.poll(true);assert.match(divider.attributes['aria-label'],/resize/);
  const restored=await harness({todoEnabled:true,viewportHeight:800,storage});assert.equal(restored.session.todos.section.style.height,'188px');assert.equal((restored.session.geometry.totalHeight-restored.session.geometry.extensionTop),188);
  assert.equal(f.transports.some(call=>call.options.method==='POST'),false);
});

test('viewport height clamps preserve a historical reading position when the todo panel is offscreen',async()=>{
  const storage=new Map([['aidiary-todo-height-v1','640']]),f=await harness({todoEnabled:true,viewportHeight:800,storage}),scroll=f.nodes.get('timeline-scroll');
  scroll.scrollTop=2000;f.session.onScroll();await f.turn();
  f.resize(1200,800,400);await f.flushTimers();await f.turn();
  assert.equal(f.session.todos.section.style.height,'240px');assert.equal(scroll.scrollTop,2000);
  assert.equal(storage.get('aidiary-todo-height-v1'),'640','viewport clamping preserves the preferred height');
  assert.equal(f.transports.some(call=>call.options.method==='POST'),false);
});
