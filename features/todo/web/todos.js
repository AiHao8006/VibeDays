// The document stays mounted while the timeline virtualizes its cards.
import { referenceId, projectMembers, createProjectReference, resolveProjectReference, projectReferencePresentation } from './project-reference.js';

export function createTodoDocument({ document, view, fetch, sessionStorage, translate, projects, projectAliases = () => ({}), projectReferences = () => [], color, onAdd, recordUndo }) {
  const make=(tag,className,text)=>{const node=document.createElement(tag);node.className=className||'';if(text!==undefined)node.textContent=text;return node;};
  // Cell selection is separate from native editability: a read-only textarea
  // cannot receive the first IME keystroke, even if keydown makes it writable.
  const isEditing=input=>input.getAttribute('data-text-editing')==='true';
  const setEditing=(input,editing)=>input.setAttribute('data-text-editing',String(editing));
  const section=make('section','todo-document'),header=make('div','todo-header'),status=make('span','todo-status');
  const editor=make('div','todo-editor'),addRow=make('div','todo-add-row'),add=make('button','todo-add','+'),hint=make('span','todo-empty-hint'),retry=make('button','todo-retry');
  section.hidden=true;
  section.setAttribute('data-todo-document','');status.setAttribute('role','status');status.setAttribute('aria-live','polite');
  editor.setAttribute('role','group');add.type='button';retry.type='button';retry.hidden=true;header.append(status,retry);addRow.append(add,hint);editor.append(addRow);section.append(header,editor);
  const documents=new Map(),rowNodes=new Map(),projectPresentations=new Map();let enabled=false,date=null,timer=null,saving=null,loading=null,error=null,sequence=0,inFlight=null;
  let suggestions=null,optionSequence=0,selectedId=null,drag=null,dragTimer=null,contextMenu=null;
  const storageKey='aidiary-todo-drafts-v1';
  function state(target=date) {
    if(!documents.has(target))documents.set(target,{date:target,revision:0,generation:0,entries:[],drafts:new Map(),pending:new Map(),bases:new Map(),attempted:new Map(),conflicts:new Set(),removals:new Set(),unconfirmed:new Set(),order:null,orderVersion:0,orderConflict:false,loaded:false,viewOnly:false});
    return documents.get(target);
  }
  try {
    const saved=JSON.parse((sessionStorage??view.sessionStorage)?.getItem(storageKey)||'null');
    for(const value of Array.isArray(saved)?saved:[]) {
      if(!/^\d{4}-\d{2}-\d{2}$/.test(value?.date)||!Array.isArray(value.drafts)||!Array.isArray(value.pending))continue;
      const current=state(value.date);
      if(Array.isArray(value.order?.ids)&&Array.isArray(value.order?.base)&&[...value.order.ids,...value.order.base].every(id=>typeof id==='string')){
        current.order={ids:[...new Set(value.order.ids)],base:[...new Set(value.order.base)],moves:(value.order.moves||[]).filter(move=>typeof move?.id==='string'&&(move.before===null||typeof move.before==='string')),version:++current.orderVersion};current.orderConflict=Boolean(value.orderConflict);
      }
      for(const entry of value.drafts)if(typeof entry.id==='string'&&typeof entry.text==='string'&&(referenceId(entry.project_ref)||typeof entry.project_name==='string'))current.drafts.set(entry.id,entry);
      for(const id of Array.isArray(value.removals)?value.removals:[])if(typeof id==='string')current.removals.add(id);
      for(const id of Array.isArray(value.unconfirmed)?value.unconfirmed:[])if(current.drafts.has(id))current.unconfirmed.add(id);
      for(const [id,entry] of Array.isArray(value.bases)?value.bases:[])if(typeof id==='string')current.bases.set(id,entry);
      for(const id of Array.isArray(value.conflicts)?value.conflicts:[])if(typeof id==='string')current.conflicts.add(id);
      for(const operation of value.pending) {
        if(operation?.type==='upsert'&&current.drafts.has(operation.entry?.id))current.pending.set(operation.entry.id,operation);
        else if(operation?.type==='remove'&&typeof operation.id==='string')current.pending.set(operation.id,operation);
      }
      // Older saved drafts did not track whether their request reached the server.
      for(const [id,entry] of Array.isArray(value.attempted)?value.attempted:[...current.pending].filter(([,operation])=>operation.type==='upsert').map(([id,operation])=>[id,operation.entry]))if(typeof id==='string'&&entry?.id===id)current.attempted.set(id,entry);
    }
  } catch {}
  function remember() {
    try {(sessionStorage??view.sessionStorage)?.setItem(storageKey,JSON.stringify([...documents.values()].filter(value=>value.drafts.size||value.pending.size||value.removals.size||value.order).map(value=>({date:value.date,drafts:[...value.drafts.values()].map(compactEntry),pending:[...value.pending.values()].map(operation=>operation.type==='upsert'?{...operation,entry:writeEntry(operation.entry)}:operation),bases:[...value.bases].map(([id,entry])=>[id,compactEntry(entry)]),attempted:[...value.attempted].map(([id,entry])=>[id,compactEntry(entry)]),conflicts:[...value.conflicts],removals:[...value.removals],unconfirmed:[...value.unconfirmed],order:value.order,orderConflict:value.orderConflict}))));} catch {}
  }
  function entries(current=state()) {
    const values=new Map(current.entries.map(entry=>[entry.id,{...entry}]));
    for(const [id,entry] of current.drafts)values.set(id,entry);
    for(const [id,operation] of current.pending)if(operation.type==='remove')values.delete(id);
    if(!current.order)return [...values.values()];
    const ordered=[];for(const id of current.order.ids)if(values.has(id)){ordered.push(values.get(id));values.delete(id);}
    return [...ordered,...values.values()];
  }
  const sameOrder=(a,b)=>a.length===b.length&&a.every((id,index)=>id===b[index]);
  // A position update is independent from content and completion edits.
  const sameEntry=(a,b)=>{
    const hashed=a?.content_hash&&b?.content_hash;
    const comparable=value=>{if(!value)return null;const {position,content_hash,...content}=compactEntry(value);if(hashed){delete content.project_ref;delete content.project_id;delete content.project_name;}return content;};
    return (!a?.content_hash||!b?.content_hash||a.content_hash===b.content_hash)&&JSON.stringify(comparable(a))===JSON.stringify(comparable(b));
  };
  function orderWork(current) {
    if(!current.order||current.orderConflict)return false;
    const ids=current.entries.map(entry=>entry.id),known=new Set(ids),desired=current.order.ids.filter(id=>known.has(id));
    return !sameOrder(ids,[...desired,...ids.filter(id=>!desired.includes(id))]);
  }
  function checkOrder(current,remoteEntries) {
    if(!current.order)return;
    const remote=remoteEntries.map(entry=>entry.id),known=new Set(remote),base=new Set(current.order.base),desired=current.order.ids.filter(id=>known.has(id));
    const satisfied=sameOrder(remote,[...desired,...remote.filter(id=>!desired.includes(id))]);
    if(!satisfied&&!sameOrder(current.order.base.filter(id=>known.has(id)),remote.filter(id=>base.has(id))))current.orderConflict=true;
    if(satisfied){current.orderConflict=false;current.order.base=[...remote];}
    if(satisfied&&!current.order.ids.some(id=>current.drafts.has(id)&&!known.has(id))){current.order=null;current.orderConflict=false;}
  }
  function label() {
    section.setAttribute('aria-label',translate('todoTitle'));editor.setAttribute('aria-label',translate('todoEditor'));hint.textContent=translate('todoEmpty');
    add.title=translate('todoAdd');add.setAttribute('aria-label',translate('todoAdd'));retry.textContent=translate('todoRetry');
    const current=date?state():null;
    const key=current?.orderConflict?'todoOrderConflict':error==='conflict'?'todoConflict':error?'todoSaveError':loading?'loading':saving?'todoSaving':current?.viewOnly?'todoViewOnly':current?.pending.size||current?.unconfirmed.size||orderWork(current||{})?'todoUnsaved':'';
    status.textContent=key?translate(key):'';retry.hidden=!error;header.hidden=!key&&!error;add.disabled=!enabled||!current?.loaded||current.viewOnly;
  }
  function resolveProject(name) {
    const normalized=name.trim(),matches=projects().filter(project=>project.name.trim()===normalized),known=matches.length===1?matches[0]:null;
    let encoded=encodeURIComponent(normalized);
    if(encoded.length>480){let digest=2166136261;for(const char of normalized)digest=Math.imul(digest^char.codePointAt(0),16777619);encoded=`${encoded.slice(0,450)}:${(digest>>>0).toString(16)}`;}
    return known?.id||`manual:${encoded}`;
  }
  function knownProject(entry) {
    return resolveProjectReference(entry.project_ref||entry.project_id,{projects:projects(),aliases:projectAliases()||{}});
  }
  function projectReference(entry) {
    if(entry?.project_ref)return entry.project_ref;
    const project=entry?.project_id&&!entry.project_id.startsWith('manual:')&&knownProject(entry);
    return project?createProjectReference(project,entry.project_id):null;
  }
  function compactEntry(entry) {
    if(!entry)return entry;const reference=projectReference(entry);if(!reference)return entry;
    const {project_ref,project_id,project_name,project_color_id,...content}=entry;return {...content,project_ref:reference};
  }
  function writeEntry(entry) {
    const reference=projectReference(entry);
    return reference?{id:entry.id,project_ref:reference,text:entry.text}:{id:entry.id,project_id:entry.project_id,project_name:entry.project_name,text:entry.text};
  }
  function sameWrite(one,two) {
    const first=writeEntry(one),second=writeEntry(two);
    if(first.id!==second.id||first.text!==second.text)return false;
    if(first.project_ref&&second.project_ref){
      if(referenceId(first.project_ref)!==referenceId(second.project_ref))return false;
      const members=reference=>typeof reference==='object'?reference.members||[]:[];
      return !members(first.project_ref).length||!members(second.project_ref).length||JSON.stringify(members(first.project_ref))===JSON.stringify(members(second.project_ref));
    }
    return JSON.stringify(first)===JSON.stringify(second);
  }
  // Linked rows keep an identity reference. Names are a projection of the current
  // project catalog or the latest server response, never independent todo data.
  function projectPresentation(entry) {
    return projectReferencePresentation(entry.project_ref||entry.project_id,{projects:projects(),aliases:projectAliases()||{},reference_projects:projectReferences()||[]});
  }
  function readableProjectName(name) {
    return typeof name==='string'&&name.trim()&&!/^(?:project-[0-9a-f]{12,64}|g-p-[0-9a-f]{32})$/i.test(name.trim())?name:null;
  }
  function projectLabelKey(reference) {
    return JSON.stringify([referenceId(reference),typeof reference==='object'&&Array.isArray(reference.members)?[...reference.members].sort():[]]);
  }
  function projectName(entry) {
    if(!entry.project_ref)return knownProject(entry)?.name||entry.project_name||'';
    return projectPresentation(entry).name||readableProjectName(entry.project_name)||projectPresentations.get(projectLabelKey(entry.project_ref))?.name||translate('todoUnavailableProject');
  }
  function apiProjectColorId(entry) {
    const id=entry.project_color_id;if(!id)return id;let members=projectMembers(entry.project_ref);
    if(!members.length)members=projectMembers((projectReferences()||[]).find(project=>project.id===referenceId(entry.project_ref)));
    if(!members.length)return id;
    const targets=projects().filter(project=>project.id===id),currentMembers=targets.flatMap(project=>[...projectMembers(project),...(project.identity_members||[])]);
    // A projected response can outlive the catalog that produced it. An ID
    // explicitly reused for unrelated source members cannot color this ref.
    return !currentMembers.length||currentMembers.some(member=>members.includes(member))?id:null;
  }
  function closeSuggestions() {
    if(!suggestions)return;
    suggestions.node.project.removeAttribute('aria-activedescendant');suggestions.node.project.removeAttribute('aria-controls');
    suggestions.list.remove();suggestions=null;
  }
  function closeContextMenu(restoreFocus=false) {
    if(!contextMenu)return;
    const {menu,node,origin}=contextMenu;contextMenu=null;menu.remove();
    node.row.removeAttribute('aria-expanded');
    if(restoreFocus&&rowNodes.get(node.row.dataset.todoId)===node)(origin?.focus?origin:node.move).focus({preventScroll:true});
  }
  function positionContextMenu() {
    if(!contextMenu)return;
    const {menu,x,y}=contextMenu,rect=menu.getBoundingClientRect();
    menu.style.left=`${Math.max(6,Math.min(x,(view.innerWidth||1024)-rect.width-6))}px`;
    menu.style.top=`${Math.max(6,Math.min(y,(view.innerHeight||768)-rect.height-6))}px`;
  }
  function showContextMenu(event,node,current,keyboard=false) {
    if(!enabled||date!==current.date||!current.loaded||current.viewOnly||node.composing)return;
    if(!entries(current).some(entry=>entry.id===node.row.dataset.todoId))return;
    event.preventDefault();event.stopPropagation();closeContextMenu();closeSuggestions();cancelDrag();
    const active=document.activeElement;
    if(active===node.project||active===node.text)node.commit(active);
    const origin=node.row.contains(active)?active:node.move;
    selectRow(node.row.dataset.todoId);
    const menu=make('div','todo-context-menu');menu.setAttribute('role','menu');menu.setAttribute('aria-label',translate('todoEntryActions'));
    const rect=node.row.getBoundingClientRect(),useAnchor=keyboard||!event.clientX&&!event.clientY;
    contextMenu={menu,node,origin,current,x:useAnchor?rect.left:event.clientX,y:useAnchor?rect.bottom:event.clientY};
    node.row.setAttribute('aria-expanded','true');
    const action=(key,run,className='')=>{
      const button=make('button',className,translate(key));button.type='button';button.setAttribute('role','menuitem');button.tabIndex=-1;
      button.addEventListener('click',()=>{
        closeContextMenu();
        if(enabled&&date===current.date&&current.loaded&&!current.viewOnly&&rowNodes.get(node.row.dataset.todoId)===node)run();
      });menu.append(button);return button;
    };
    action('todoInsertAbove',()=>appendProject({}, {relativeTo:node.row.dataset.todoId}));
    action('todoInsertBelow',()=>appendProject({}, {relativeTo:node.row.dataset.todoId,after:true}));
    contextMenu.strike=action(node.completed||current.removals.has(node.row.dataset.todoId)?'todoUnstrike':'todoStrike',()=>{node.toggleStrike();node.move.focus({preventScroll:true});});
    action('todoDeleteEntry',()=>node.erase(),'context-delete');
    menu.addEventListener('contextmenu',event=>{event.preventDefault();event.stopPropagation();});
    menu.addEventListener('keydown',event=>{
      if(event.isComposing||event.altKey||event.ctrlKey||event.metaKey)return;
      const buttons=Array.from(menu.children),index=buttons.indexOf(document.activeElement);
      if(['ArrowDown','ArrowUp','Home','End'].includes(event.key)){
        event.preventDefault();event.stopPropagation();
        buttons[event.key==='Home'?0:event.key==='End'?buttons.length-1:(index+(event.key==='ArrowDown'?1:-1)+buttons.length)%buttons.length].focus({preventScroll:true});
      }else if(event.key==='Escape'){event.preventDefault();event.stopPropagation();closeContextMenu(true);}
      else if(event.key==='Tab')closeContextMenu(true);
    });
    document.body.append(menu);positionContextMenu();menu.children[0].focus({preventScroll:true});
  }
  function positionSuggestions() {
    if(!suggestions)return;
    const {node,list}=suggestions;
    if(section.hidden||node.row.isConnected===false){closeSuggestions();return;}
    const rect=node.project.getBoundingClientRect(),bounds=editor.getBoundingClientRect(),viewportWidth=view.innerWidth||1024,viewportHeight=view.innerHeight||768;
    if(rect.bottom<Math.max(0,bounds.top)||rect.top>Math.min(viewportHeight,bounds.bottom)){closeSuggestions();return;}
    const width=Math.min(Math.max(rect.width,220),Math.max(0,viewportWidth-12)),height=Math.min(188,suggestions.options.length*29+8);
    list.style.width=`${width}px`;list.style.left=`${Math.max(6,Math.min(rect.left,viewportWidth-width-6))}px`;
    list.style.top=`${rect.bottom+height+6<=viewportHeight?rect.bottom+3:Math.max(6,rect.top-height-3)}px`;
  }
  function projectMatches(query) {
    const normalized=query.trim().normalize('NFKC').toLocaleLowerCase();if(!normalized)return [];
    const seen=new Set(),matches=[];
    for(const project of projects()) {
      if(!project?.id||typeof project.name!=='string'||!project.name.trim()||seen.has(project.id))continue;seen.add(project.id);
      const name=project.name.normalize('NFKC').toLocaleLowerCase(),index=name.indexOf(normalized);let score=index<0?null:index;
      if(index<0){let cursor=0,gaps=0;for(const char of normalized){const next=name.indexOf(char,cursor);if(next<0){cursor=-1;break;}gaps+=next-cursor;cursor=next+char.length;}if(cursor>=0)score=100+gaps;}
      if(score!==null)matches.push({project,score});
    }
    return matches.sort((a,b)=>a.score-b.score||a.project.name.localeCompare(b.project.name)||a.project.id.localeCompare(b.project.id)).slice(0,8).map(value=>value.project);
  }
  function highlightSuggestion(index) {
    if(!suggestions)return;
    suggestions.index=(index+suggestions.options.length)%suggestions.options.length;
    for(const [position,option] of Array.from(suggestions.list.children).entries())option.setAttribute('aria-selected',position===suggestions.index?'true':'false');
    const option=suggestions.list.children[suggestions.index],list=suggestions.list;suggestions.node.project.setAttribute('aria-activedescendant',option.id);
    // Scroll only this popup, never the page or the timeline beneath it.
    if(Number.isFinite(option.offsetTop)&&list.clientHeight){if(option.offsetTop<list.scrollTop)list.scrollTop=option.offsetTop;else if(option.offsetTop+option.offsetHeight>list.scrollTop+list.clientHeight)list.scrollTop=option.offsetTop+option.offsetHeight-list.clientHeight;}
  }
  function showSuggestions(node,choose) {
    closeSuggestions();if(node.composing||node.project.disabled)return;
    const options=projectMatches(node.project.value);if(!options.length)return;
    const list=make('div','todo-project-options');list.id=`todo-project-options-${++optionSequence}`;list.setAttribute('role','listbox');list.setAttribute('aria-label',translate('todoProjectOptions'));
    suggestions={node,list,options,index:0,choose};node.project.setAttribute('aria-controls',list.id);
    for(const [index,project] of options.entries()) {
      const option=make('div','todo-project-option',project.name);option.id=`${list.id}-${index}`;option.setAttribute('role','option');option.setAttribute('dir','auto');option.style.setProperty('--project-color',color(project.id)||'#8c8d87');
      option.addEventListener('pointerdown',event=>event.preventDefault());option.addEventListener('pointermove',()=>{if(suggestions?.list===list)highlightSuggestion(index);});option.addEventListener('click',()=>{choose(project);closeSuggestions();});
      list.append(option);
    }
    document.body.append(list);highlightSuggestion(0);positionSuggestions();
  }
  function paintRemoval(node) {
    const ready=node.completed||node.current.removals.has(node.row.dataset.todoId);node.remove.textContent=node.empty||ready?'×':'−';
    if(ready)node.row.setAttribute('data-removal-ready','');else node.row.removeAttribute('data-removal-ready');
    const text=translate(ready?'todoConfirmRemove':'todoRemove');node.remove.title=text;node.remove.setAttribute('aria-label',text);node.remove.setAttribute('aria-pressed',String(ready));
  }
  function emptyEntry(entry) {return !projectName(entry).trim()&&!entry.text.trim();}
  function navigateCell(event,node,column,current,key=event.key) {
    if(!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(key)||event.defaultPrevented||event.shiftKey||event.ctrlKey||event.altKey||event.metaKey||event.isComposing||node.composing||event.keyCode===229||!enabled||current.viewOnly||current.date!==date)return false;
    const input=node[column],start=input.selectionStart,end=input.selectionEnd;
    if(start!==end)return false;
    let target=null,offset=start||0;
    if(key==='ArrowRight'&&column==='project'&&end===input.value.length){target=node.text;offset=0;}
    else if(key==='ArrowLeft'&&column==='text'&&start===0){target=node.project;offset=target.value.length;}
    else if(key==='ArrowUp'||key==='ArrowDown'){
      const values=entries(current),index=values.findIndex(entry=>entry.id===node.row.dataset.todoId),next=index+(key==='ArrowDown'?1:-1);
      if(index<0)return false;
      if(next>=0&&next<values.length)target=rowNodes.get(values[next].id)?.[column];
      else if(key==='ArrowDown'&&!event.repeat&&!emptyEntry(values[index])){
        event.preventDefault();appendProject();target=rowNodes.get(entries(current).at(-1)?.id)?.[column];offset=0;
      }
    }
    if(!target)return false;
    event.preventDefault();closeSuggestions();setEditing(input,false);setEditing(target,false);target.focus({preventScroll:true});closeSuggestions();
    offset=Math.min(offset,target.value.length);target.setSelectionRange(offset,offset);
    // Keep navigation inside the document's own scroll area.
    const rect=target.getBoundingClientRect(),bounds=editor.getBoundingClientRect();
    if(rect.top<bounds.top)editor.scrollTop=Math.max(0,(editor.scrollTop||0)+rect.top-bounds.top);
    else if(rect.bottom>bounds.bottom)editor.scrollTop=(editor.scrollTop||0)+Math.min(rect.top-bounds.top,rect.bottom-bounds.bottom);
    return true;
  }
  function selectRow(id) {
    selectedId=id;closeSuggestions();
    const node=rowNodes.get(id);if(node){setEditing(node.project,false);setEditing(node.text,false);node.move.focus({preventScroll:true});}
    render();
  }
  function moveRow(id,index,current=state()) {
    if(!enabled||current.date!==date||!current.loaded||current.viewOnly)return false;
    const ids=entries(current).map(entry=>entry.id),previous=ids.indexOf(id);if(previous<0)return false;
    index=Math.max(0,Math.min(ids.length-1,index));if(index===previous)return false;
    ids.splice(previous,1);ids.splice(index,0,id);
    const base=current.order&&!current.orderConflict?current.order.base:current.entries.map(entry=>entry.id);
    const moves=current.order&&!current.orderConflict?current.order.moves||[]:[];
    current.order={ids,base:[...base],moves:[...moves,{id,before:ids[index+1]||null}],version:++current.orderVersion};current.orderConflict=false;error=current.conflicts.size?'conflict':null;
    remember();render();schedule();return true;
  }
  function paintDrag() {
    if(!date)return;
    const current=state();for(const entry of entries(current)){const node=rowNodes.get(entry.id);if(node)updateRow(node,entry,current);}
  }
  function cancelDrag() {
    view.clearTimeout(dragTimer);dragTimer=null;const previous=drag;drag=null;
    try{previous?.node.move.releasePointerCapture?.(previous.pointerId);}catch{}
    paintDrag();
  }
  function locateDrag() {
    if(!drag?.active)return;
    const candidates=entries(drag.current).filter(entry=>entry.id!==drag.id),position=candidates.findIndex(entry=>{const rect=rowNodes.get(entry.id)?.row.getBoundingClientRect();return rect&&drag.y<rect.top+rect.height/2;});
    drag.index=position<0?candidates.length:position;
    drag.before=candidates[drag.index]?.id||null;drag.after=!drag.before?candidates.at(-1)?.id||null:null;paintDrag();
  }
  function scrollDrag() {
    view.clearTimeout(dragTimer);dragTimer=null;if(!drag?.active)return;
    const bounds=editor.getBoundingClientRect(),edge=Math.min(32,bounds.height/4),delta=drag.y<bounds.top+edge?-12:drag.y>bounds.bottom-edge?12:0;
    if(!delta)return;
    const previous=editor.scrollTop||0,maximum=Math.max(0,(editor.scrollHeight||bounds.height)-(editor.clientHeight||bounds.height));
    editor.scrollTop=Math.max(0,Math.min(maximum,previous+delta));locateDrag();
    if(editor.scrollTop!==previous)dragTimer=view.setTimeout(scrollDrag,24);
  }
  function beginDrag(event,node,current) {
    if(event.isPrimary===false||event.button!==undefined&&event.button!==0||!enabled||current.date!==date||!current.loaded||current.viewOnly||node.composing)return;
    event.preventDefault();cancelDrag();selectRow(node.row.dataset.todoId);
    drag={id:node.row.dataset.todoId,node,current,pointerId:event.pointerId,startY:event.clientY||0,y:event.clientY||0,x:event.clientX||0,active:false,index:0,before:null,after:null};
    try{node.move.setPointerCapture?.(event.pointerId);}catch{}
  }
  function pointerMove(event) {
    if(!drag||event.pointerId!==undefined&&drag.pointerId!==undefined&&event.pointerId!==drag.pointerId)return;
    if(event.buttons===0){cancelDrag();return;}
    drag.y=event.clientY;drag.x=event.clientX;
    if(!drag.active&&Math.abs(drag.y-drag.startY)<5)return;
    if(!enabled||date!==drag.current.date||drag.current.viewOnly){cancelDrag();return;}
    drag.active=true;event.preventDefault();locateDrag();scrollDrag();
  }
  function pointerRelease(event) {
    if(!drag||event.pointerId!==undefined&&drag.pointerId!==undefined&&event.pointerId!==drag.pointerId)return;
    if(drag.active){if(event.clientY!==undefined)drag.y=event.clientY;if(event.clientX!==undefined)drag.x=event.clientX;locateDrag();}
    const previous=drag,bounds=editor.getBoundingClientRect(),inside=(event.clientX===undefined||event.clientX>=bounds.left&&event.clientX<=bounds.right)&&(event.clientY===undefined||event.clientY>=bounds.top&&event.clientY<=bounds.bottom);
    cancelDrag();if(previous.active&&inside){event.preventDefault();moveRow(previous.id,previous.index,previous.current);rowNodes.get(previous.id)?.move.focus({preventScroll:true});}
  }
  function updateRow(node,entry,current) {
    node.current=current;
    node.row.className=`todo-row${entry.completed?' completed':''}${current.conflicts.has(entry.id)?' conflict':''}${selectedId===entry.id?' selected':''}${drag?.active&&drag.id===entry.id?' dragging':''}${drag?.active&&drag.before===entry.id?' drop-before':''}${drag?.active&&drag.after===entry.id?' drop-after':''}`;
    const presentation=projectPresentation(entry),key=entry.project_ref&&projectLabelKey(entry.project_ref),remembered=key&&projectPresentations.get(key);
    const colorId=[presentation.colorId,apiProjectColorId(entry)].find(id=>id&&color(id)),projectColor=colorId?color(colorId):remembered?.color;
    node.row.style.setProperty('--project-color',projectColor||'#8c8d87');
    // Remember the color actually shown for this complete reference. A later
    // catalog can retire or reuse its former color ID without recoloring it.
    if(key&&colorId){const name=readableProjectName(presentation.name)||readableProjectName(entry.project_name)||remembered?.name;projectPresentations.set(key,{name,colorId,color:projectColor});}
    const name=projectName(entry);
    if((document.activeElement!==node.project||!isEditing(node.project))&&node.project.value!==name)node.project.value=name;
    if((document.activeElement!==node.text||!isEditing(node.text))&&node.text.value!==entry.text)node.text.value=entry.text;
    if(document.activeElement!==node.project||!isEditing(node.project))node.committedProject=node.project.value;
    if(document.activeElement!==node.text||!isEditing(node.text))node.committedText=node.text.value;
    node.project.placeholder=translate('todoProject');node.project.setAttribute('aria-label',translate('todoProject'));
    // A mirror in the same grid cell measures real glyphs (including CJK and
    // fallback fonts), and grows the field vertically when a long name wraps.
    node.measure.textContent=(node.project.value||node.project.placeholder)+'\u200b';
    node.text.placeholder=translate('todoText');node.text.setAttribute('aria-label',translate('todoText'));
    // Grow with soft wrapping at the current viewport width. Reset first so a
    // shortened task or a wider viewport also shrinks the row again.
    node.text.style.height='auto';node.text.style.height=Math.max(25,(node.text.scrollHeight||0)+1)+'px';
    node.empty=emptyEntry(entry);node.completed=Boolean(entry.completed);node.project.disabled=node.text.disabled=current.viewOnly;node.remove.disabled=current.viewOnly;node.move.disabled=current.viewOnly;node.move.title=translate('todoSelectMove');node.move.setAttribute('aria-label',translate('todoSelectMove'));node.move.setAttribute('aria-pressed',String(selectedId===entry.id));paintRemoval(node);
  }
  function render() {
    label();if(!date)return;
    const current=state(),values=entries(current),ids=new Set(values.map(entry=>entry.id));
    if(contextMenu&&(contextMenu.current!==current||!enabled||current.viewOnly||!ids.has(contextMenu.node.row.dataset.todoId)))closeContextMenu();
    const focused=document.activeElement,focusState=[...rowNodes.values()].some(node=>node.row.contains(focused))?{editing:isEditing(focused),start:focused.selectionStart,end:focused.selectionEnd,direction:focused.selectionDirection}:null;
    if(drag&&!ids.has(drag.id))cancelDrag();if(selectedId&&!ids.has(selectedId))selectedId=null;
    for(const [id,node] of rowNodes)if(!ids.has(id)){if(suggestions?.node===node)closeSuggestions();current.removals.delete(id);current.unconfirmed.delete(id);node.row.remove();rowNodes.delete(id);}
    for(const [index,entry] of values.entries()) {
      let node=rowNodes.get(entry.id);
      if(!node) {
        const row=make('div','todo-row'),field=make('div','todo-project-field'),measure=make('span','todo-project-measure'),project=make('textarea','todo-project'),text=make('textarea','todo-text'),remove=make('button','todo-remove','−'),move=make('button','todo-drag-handle','⋮⋮');
        row.dataset.todoId=entry.id;row.setAttribute('aria-haspopup','menu');text.rows=project.rows=1;text.wrap=project.wrap='soft';project.setAttribute('dir','auto');measure.setAttribute('dir','auto');measure.setAttribute('aria-hidden','true');text.setAttribute('dir','auto');remove.type='button';
        project.readOnly=text.readOnly=false;setEditing(project,false);setEditing(text,false);
        project.maxLength=300;text.maxLength=10000;project.setAttribute('aria-autocomplete','list');project.setAttribute('aria-haspopup','listbox');project.autocomplete='off';
        move.type='button';move.setAttribute('aria-keyshortcuts','ArrowUp ArrowDown Home End');
        field.append(measure,project);row.append(remove,move,field,text);node={row,project,measure,text,remove,move,composing:false};
        const following=values.slice(index+1).map(value=>rowNodes.get(value.id)?.row).find(Boolean);
        rowNodes.set(entry.id,node);editor.insertBefore(row,following||addRow);
        const rowState=current;
        const canEdit=()=>enabled&&date===rowState.date&&!rowState.viewOnly;
        row.addEventListener('contextmenu',event=>showContextMenu(event,node,rowState));
        row.addEventListener('keydown',event=>{
          if(!event.isComposing&&!node.composing&&(event.key==='ContextMenu'||event.key==='F10'&&event.shiftKey))showContextMenu(event,node,rowState,true);
        });
        move.addEventListener('pointerdown',event=>beginDrag(event,node,rowState));
        move.addEventListener('lostpointercapture',event=>{if(drag?.node===node&&(event.pointerId===undefined||event.pointerId===drag.pointerId))cancelDrag();});
        move.addEventListener('click',()=>{if(canEdit())selectRow(entry.id);});
        move.addEventListener('keydown',event=>{
          if(!canEdit()||event.isComposing||node.composing||event.keyCode===229||event.ctrlKey||event.altKey||event.metaKey||event.shiftKey)return;
          if(['Enter',' '].includes(event.key)){event.preventDefault();selectRow(entry.id);return;}
          if(!['ArrowUp','ArrowDown','Home','End'].includes(event.key))return;
          event.preventDefault();cancelDrag();selectRow(entry.id);const values=entries(rowState),index=values.findIndex(value=>value.id===entry.id);
          moveRow(entry.id,event.key==='Home'?0:event.key==='End'?values.length-1:index+(event.key==='ArrowDown'?1:-1),rowState);
          move.focus({preventScroll:true});const rect=row.getBoundingClientRect(),bounds=editor.getBoundingClientRect();
          if(rect.top<bounds.top)editor.scrollTop=Math.max(0,(editor.scrollTop||0)+rect.top-bounds.top);else if(rect.bottom>bounds.bottom)editor.scrollTop=(editor.scrollTop||0)+rect.bottom-bounds.bottom;
        });
        const beginEdit=(input,replace=false)=>{
          if(!canEdit())return false;
          if(!isEditing(input))node.editBase=rowState.entries.find(value=>value.id===entry.id)||null;
          if(selectedId!==null){const previous=rowNodes.get(selectedId);selectedId=null;if(previous){previous.row.className=previous.row.className.replace(' selected','');previous.move.setAttribute('aria-pressed','false');}}
          setEditing(input,true);if(replace)input.setSelectionRange(0,input.value.length);return true;
        };
        const edit=(selectedProject=null,projectEdited=false,reopen=false)=>{
          const current=rowState,previous=entries(current).find(value=>value.id===entry.id);if(!previous||current.viewOnly)return;
          // Both fields remain one logical row even when visually wrapped.
          // Pasting line breaks must not change Enter's select/add semantics.
          const normalize=value=>value.replace(/[\r\n]+/g,' ');
          for(const input of [project,text]){
            const raw=input.value;if(!/[\r\n]/.test(raw))continue;
            const start=input.selectionStart,end=input.selectionEnd,direction=input.selectionDirection;input.value=normalize(raw);
            if(Number.isInteger(start)&&Number.isInteger(end))input.setSelectionRange(normalize(raw.slice(0,start)).length,normalize(raw.slice(0,end)).length,direction);
          }
          if(!current.bases.has(entry.id)||current.conflicts.has(entry.id))current.bases.set(entry.id,current.conflicts.has(entry.id)?current.entries.find(value=>value.id===entry.id)||null:node.editBase||current.entries.find(value=>value.id===entry.id)||null);
          const identity=projectEdited?{project_id:selectedProject?.id||resolveProject(project.value),project_name:project.value}:previous;
          const {project_ref,project_id,project_name,project_color_id,content_hash,completion,...content}=previous;
          // The first actual text change reopens a struck row immediately.
          // Focus, navigation and unchanged input events keep its prior state.
          reopen ||= (previous.completed||current.removals.has(entry.id)||current.unconfirmed.has(entry.id))&&(project.value!==node.committedProject||text.value!==node.committedText);
          const deferred=!reopen&&(previous.completed||current.removals.has(entry.id)||current.unconfirmed.has(entry.id));
          const draft={...content,...writeEntry({...identity,id:previous.id,text:text.value}),completed:deferred?previous.completed:false,...(deferred&&completion?{completion}:{})};
          current.drafts.set(entry.id,draft);
          if(deferred){current.unconfirmed.add(entry.id);current.pending.delete(entry.id);}
          else if(projectName(draft).trim())current.pending.set(entry.id,{type:'upsert',entry:writeEntry(draft),...(reopen||current.pending.get(entry.id)?.reopen?{reopen:true}:{})});
          else current.pending.delete(entry.id);
          if(reopen){current.unconfirmed.delete(entry.id);current.removals.delete(entry.id);}
          node.committedProject=project.value;node.committedText=text.value;
          current.conflicts.delete(entry.id);error=null;remember();updateRow(node,draft,current);label();schedule();
        };
        node.commit=(input,{confirm=false}={})=>{
          if(!canEdit()||!isEditing(input))return;
          const value=entries(rowState).find(value=>value.id===entry.id);
          const reopen=confirm&&(value?.completed||rowState.removals.has(entry.id)||rowState.unconfirmed.has(entry.id));
          if(reopen&&rowState.conflicts.has(entry.id))return;
          const base=rowState.bases.get(entry.id)||node.editBase;
          if(reopen&&base&&!sameEntry(base,rowState.entries.find(value=>value.id===entry.id))){
            edit(null,input===project&&project.value!==node.committedProject);rowState.conflicts.add(entry.id);error='conflict';remember();label();return;
          }
          if(reopen)edit(null,input===project&&project.value!==node.committedProject,true);
          else if(input===project&&project.value!==node.committedProject)edit(null,true);
          else if(input===text&&text.value!==node.committedText)edit();
        };
        const choose=selected=>{project.value=selected.name;edit(selected,true);};
        const erase=(column=null)=>{
          if(!canEdit())return;
          const current=rowState,values=entries(current),index=values.findIndex(value=>value.id===entry.id);if(index<0)return;
          const neighbor=values[index-1]||values[index+1];
          current.removals.delete(entry.id);current.unconfirmed.delete(entry.id);closeSuggestions();
          const published=current.entries.find(value=>value.id===entry.id),durable=published||current.attempted.has(entry.id)||(inFlight?.current===current&&inFlight.ids.has(entry.id));
          const removed=values[index],pending=current.pending.get(entry.id),base=current.bases.get(entry.id),before=values[index+1]?.id||null;
          current.drafts.delete(entry.id);current.conflicts.delete(entry.id);
          if(durable){current.bases.set(entry.id,published||null);current.pending.set(entry.id,{type:'remove',id:entry.id});}
          else{current.pending.delete(entry.id);current.bases.delete(entry.id);}
          remember();render();
          if(column){
            const target=rowNodes.get(neighbor?.id)?.[column]||add;
            if(target!==add)setEditing(target,false);target.focus({preventScroll:true});if(target!==add)target.setSelectionRange(target.value.length,target.value.length);
          }else(rowNodes.get(neighbor?.id)?.move||add).focus({preventScroll:true});
          if(!durable)recordUndo?.({local:true,undo:async()=>{
            if(!enabled||current.viewOnly)throw Object.assign(new Error(translate('todoViewOnly')),{code:'TODO_READ_ONLY'});
            // Day rollover carries local work forward. Restore this exact draft
            // into the active board without replacing other rows or their order.
            const target=current.date===date?current:state();
            if(entries(target).some(value=>value.id===removed.id))throw Object.assign(new Error(translate('todoConflict')),{code:'TODO_CONFLICT'});
            target.drafts.set(removed.id,removed);
            if(pending){target.pending.set(removed.id,pending);target.bases.set(removed.id,base||null);}
            const ids=entries(target).map(value=>value.id).filter(id=>id!==removed.id),position=before===null?ids.length:ids.indexOf(before);
            ids.splice(position<0?Math.min(index,ids.length):position,0,removed.id);
            target.order={ids,base:[...(target.order?.base||target.entries.map(value=>value.id))],moves:[...(target.order?.moves||[])],version:++target.orderVersion};
            remember();render();(rowNodes.get(removed.id)?.move||add).focus({preventScroll:true});if(pending)schedule();
            return {local:true};
          }});
          if(durable)flush();
        };
        const enter=(event,column)=>{
          if(event.isComposing||node.composing||event.keyCode===229)return;
          const input=node[column];
          // Only a fresh, unmodified press can confirm or move a cell.
          if(event.repeat||event.shiftKey||event.ctrlKey||event.altKey||event.metaKey||!canEdit()){event.preventDefault();return;}
          if(isEditing(input)){
            event.preventDefault();
            if(column==='project'&&suggestions?.node===node)choose(suggestions.options[suggestions.index]);
            node.commit(input,{confirm:true});closeSuggestions();setEditing(input,false);
            const offset=input.selectionEnd??input.value.length;input.setSelectionRange(offset,offset);flush();
          }else{if(input.selectionStart!==input.selectionEnd){event.preventDefault();return;}const offset=input.selectionEnd??0;input.setSelectionRange(offset,offset);navigateCell(event,node,column,rowState,'ArrowDown');event.preventDefault();}
        };
        for(const input of [project,text]){
          input.addEventListener('pointerdown',event=>{if(event.button===undefined||event.button===0)beginEdit(input);});
          input.addEventListener('dblclick',()=>beginEdit(input));
          input.addEventListener('paste',()=>{if(!isEditing(input))beginEdit(input,true);});
          input.addEventListener('keydown',event=>{
            const deletion=event.key==='Backspace'||event.key==='Delete';
            if(deletion&&!event.shiftKey&&!event.ctrlKey&&!event.altKey&&!event.metaKey&&!event.isComposing&&!node.composing&&event.keyCode!==229){
              if(event.repeat&&!isEditing(input)){event.preventDefault();return;}
              const value=entries(rowState).find(value=>value.id===entry.id);
              if(!event.repeat&&canEdit()&&value&&emptyEntry(value)&&!project.value.trim()&&!text.value.trim()){event.preventDefault();erase(input===project?'project':'text');return;}
            }
            if(event.key==='F2'){if(beginEdit(input))event.preventDefault();return;}
            const shortcutPaste=(event.ctrlKey||event.metaKey)&&event.key?.toLowerCase()==='v'&&!event.altKey;
            const typing=!event.ctrlKey&&!event.metaKey&&!event.altKey&&(event.key?.length===1||event.key==='Backspace'||event.key==='Delete'||event.key==='Process'||event.keyCode===229);
            if(!isEditing(input)&&(typing||shortcutPaste))beginEdit(input,true);
          });
          input.addEventListener('blur',()=>{setEditing(input,false);node.editBase=null;if(input===project&&suggestions?.node===node)closeSuggestions();flush();});
        }
        // Suggestions follow committed text; composition input still reopens
        // immediately without rebinding the project to an unfinished IME name.
        // Merely entering a cell leaves arrows available for row navigation.
        project.addEventListener('input',event=>{if(!beginEdit(project))return;node.measure.textContent=(project.value||project.placeholder)+'\u200b';if(!event.isComposing&&!node.composing){edit(null,true);showSuggestions(node,choose);}else if(project.value!==node.committedProject)edit();});text.addEventListener('input',()=>{if(beginEdit(text))edit();});
        project.addEventListener('compositionstart',()=>{beginEdit(project,!isEditing(project));node.composing=true;closeSuggestions();});
        project.addEventListener('compositionend',()=>{node.composing=false;edit(null,true);showSuggestions(node,choose);});
        text.addEventListener('compositionstart',()=>{beginEdit(text,!isEditing(text));node.composing=true;});text.addEventListener('compositionend',()=>{node.composing=false;edit();});
        project.addEventListener('keydown',event=>{
          if(event.defaultPrevented||event.isComposing||node.composing||event.keyCode===229)return;
          if((event.key==='ArrowDown'||event.key==='ArrowUp')&&suggestions?.node===node&&!event.shiftKey&&!event.ctrlKey&&!event.altKey&&!event.metaKey){
            event.preventDefault();highlightSuggestion(suggestions.index+(event.key==='ArrowDown'?1:-1));return;
          }
          if(navigateCell(event,node,'project',rowState))return;
          if(event.key==='Escape'){closeSuggestions();return;}
          if(event.key==='Enter'||event.key==='Tab'&&suggestions?.node===node&&!event.shiftKey&&!event.ctrlKey&&!event.altKey&&!event.metaKey)enter(event,'project');
        });
        text.addEventListener('keydown',event=>{if(event.defaultPrevented)return;if(navigateCell(event,node,'text',rowState))return;if(event.key==='Enter')enter(event,'text');});
        node.erase=erase;
        node.toggleStrike=()=>{
          const value=entries(rowState).find(value=>value.id===entry.id);if(!canEdit()||!value)return;
          if(value.completed||rowState.unconfirmed.has(entry.id))edit(null,false,true);
          else if(rowState.removals.has(entry.id)){rowState.removals.delete(entry.id);remember();paintRemoval(node);}
          else{rowState.removals.add(entry.id);remember();paintRemoval(node);}
        };
        remove.addEventListener('click',()=>{
          const current=rowState,value=entries(current).find(value=>value.id===entry.id);if(!value||!canEdit())return;
          if(emptyEntry(value)&&!project.value.trim()&&!text.value.trim()){erase('project');return;}
          if(!value.completed&&!current.removals.has(entry.id)){closeSuggestions();current.removals.add(entry.id);paintRemoval(node);remember();return;}
          erase();
        });
      }
      updateRow(node,entry,current);
    }
    // Move existing rows only when needed, retaining their inputs and focus.
    for(let index=values.length-1;index>=0;index--){const row=rowNodes.get(values[index].id)?.row,next=index+1<values.length?rowNodes.get(values[index+1].id)?.row:addRow;if(row&&row.nextSibling!==next){if(editor.moveBefore&&row.parentElement===editor){try{editor.moveBefore(row,next);continue;}catch{}}editor.insertBefore(row,next);}}
    if(focusState&&document.activeElement!==focused&&focused.isConnected!==false&&[...rowNodes.values()].some(node=>node.row.contains(focused))){setEditing(focused,focusState.editing);focused.focus({preventScroll:true});if(Number.isInteger(focusState.start))focused.setSelectionRange(focusState.start,focusState.end,focusState.direction);}
    hint.hidden=Boolean(values.length);positionSuggestions();
    if(contextMenu){contextMenu.strike.textContent=translate(contextMenu.node.completed||current.removals.has(contextMenu.node.row.dataset.todoId)?'todoUnstrike':'todoStrike');positionContextMenu();}
  }
  function schedule() {view.clearTimeout(timer);timer=view.setTimeout(()=>flush(),600);}
  function accept(value,current) {
    if(value?.date!==current.date||!Array.isArray(value.entries)||!Number.isSafeInteger(value.revision))throw new Error('Invalid todo document');
    for(const entry of value.entries){const name=entry.project_ref&&readableProjectName(entry.project_name);if(name){const key=projectLabelKey(entry.project_ref);projectPresentations.set(key,{...projectPresentations.get(key),name});}}
    current.entries=value.entries;current.revision=value.revision;current.generation++;current.loaded=true;current.viewOnly=Boolean(value.viewOnly);
  }
  async function load() {
    if(!enabled||!date)return;
    if(loading)return loading;
    const current=state(),loadSequence=++sequence,generation=current.generation;
    loading=(async()=>{
      try {
        const response=await fetch(`/api/todos?date=${current.date}&representation=references`);if(!response.ok)throw new Error(String(response.status));
        // A read begun before a write must never roll its revision backwards.
        const value=await response.json();if(current.generation===generation){
          const remote=new Map(value.entries.map(entry=>[entry.id,entry]));
          for(const [id,base] of current.bases)if(current.pending.has(id)||current.unconfirmed.has(id)){
            if(current.pending.get(id)?.type==='remove'&&!remote.has(id)&&!(inFlight?.current===current&&inFlight.ids.has(id))){current.pending.delete(id);current.bases.delete(id);current.attempted.delete(id);current.conflicts.delete(id);}
            else if(!sameEntry(base,remote.get(id)))current.conflicts.add(id);
          }
          // A read cannot acknowledge a newer desired order while an older
          // order write is pending: that older response may change it again.
          if(!(inFlight?.current===current&&inFlight.order))checkOrder(current,value.entries);
          accept(value,current);
        }
        error=current.conflicts.size||current.orderConflict?'conflict':null;remember();
      } catch {error='read';}
      finally {if(sequence===loadSequence)loading=null;if(date===current.date)render();}
    })();label();return loading;
  }
  async function flush({keepalive=false}={}) {
    view.clearTimeout(timer);timer=null;
    if(saving)return saving;
    const current=[...documents.values()].find(value=>value.loaded&&([...value.pending.keys()].some(id=>!value.conflicts.has(id))||orderWork(value))&&!value.viewOnly);
    if(!enabled||!current)return;
    const batch=new Map(),budget=keepalive?56000:230000;let bytes=128;
    for(const [id,operation] of current.pending){
      if(current.conflicts.has(id))continue;
      const size=new TextEncoder().encode(JSON.stringify(operation)).length+1;
      if(batch.size>=200||batch.size&&bytes+size>budget)break;
      batch.set(id,operation);bytes+=size;
    }
    const base=new Map(current.entries.map(entry=>[entry.id,entry]));error=null;inFlight={current,ids:new Set(batch.keys()),order:Boolean(current.order)};let reschedule=true;
    saving=(async()=>{
      try {
        // An earlier request may have succeeded despite losing its response. Read
        // before deleting such a new row, so an absent row cannot leave a 404 loop.
        const uncertain=[...batch].filter(([id,operation])=>operation.type==='remove'&&!base.has(id));
        if(uncertain.length){
          const response=await fetch(`/api/todos?date=${current.date}&representation=references`);if(!response.ok)throw new Error(String(response.status));
          const value=await response.json(),remote=new Map(value.entries.map(entry=>[entry.id,entry]));accept(value,current);
          let conflict=false;
          for(const [id,operation] of uncertain){
            const entry=remote.get(id),attempted=current.attempted.get(id);
            if(!entry){batch.delete(id);if(current.pending.get(id)===operation){current.pending.delete(id);current.bases.delete(id);current.attempted.delete(id);current.conflicts.delete(id);}}
            else if(attempted&&sameWrite(attempted,entry)){base.set(id,entry);current.bases.set(id,entry);}
            else{conflict=true;current.conflicts.add(id);if(current.pending.get(id)===operation)current.pending.delete(id);}
          }
          for(const [id,operation] of batch)if(!sameEntry(base.get(id),remote.get(id))||(value.tombstones||[]).some(entry=>(entry.id||entry)===id)){
            conflict=true;current.conflicts.add(id);if(operation.type==='remove'&&current.pending.get(id)===operation)current.pending.delete(id);
          }
          checkOrder(current,value.entries);remember();if(conflict||current.orderConflict){error='conflict';return;}if(!batch.size&&!orderWork(current))return;
        }
        let response;
        for(let attempt=0;attempt<2;attempt++) {
          const orderSnapshot=current.order&&!current.orderConflict?{version:current.order.version,ids:[...current.order.ids],moves:[...(current.order.moves||[])],processed:new Set()}:null;
          const operations=[...batch.values()].map(operation=>operation.type==='upsert'?{...operation,entry:writeEntry(operation.entry)}:operation),predicted=current.entries.map(entry=>entry.id);
          for(const operation of operations){const id=operation.type==='remove'?operation.id:operation.entry.id,index=predicted.indexOf(id);if(operation.type==='remove'){if(index>=0)predicted.splice(index,1);}else if(index<0)predicted.push(id);}
          if(orderSnapshot){
            const present=new Set(predicted),desired=orderSnapshot.ids.filter(id=>present.has(id));desired.push(...predicted.filter(id=>!desired.includes(id)));
            let requestBytes=new TextEncoder().encode(JSON.stringify({date:current.date,revision:current.revision,operations})).length;
            const place=(id,before)=>{
              const previous=predicted.indexOf(id);if(previous<0)return true;
              const next=predicted.filter(value=>value!==id),index=before===null?next.length:next.indexOf(before);next.splice(index<0?next.length:index,0,id);
              if(sameOrder(predicted,next))return true;
              const operation={type:'reorder',id,ids:next},size=new TextEncoder().encode(JSON.stringify(operation)).length+1;if(operations.length>=200||requestBytes+size>budget)return false;
              operations.push(operation);requestBytes+=size;predicted.splice(0,predicted.length,...next);return true;
            };
            let bounded=false;
            // Keep the actual dragged identities: a move to the bottom must
            // stamp that row, rather than every row it passes.
            if(!sameOrder(predicted,desired))for(const move of orderSnapshot.moves){
              if(!present.has(move.id))continue;
              let before=move.before;if(before!==null&&!present.has(before)){const index=orderSnapshot.ids.indexOf(before);before=orderSnapshot.ids.slice(index+1).find(id=>present.has(id)&&id!==move.id)||null;}
              if(!place(move.id,before)){bounded=true;break;}orderSnapshot.processed.add(move);
            }
            // Old recovered drafts and missing local anchors still converge to
            // the projected order through valid single-row operations.
            if(!bounded)for(let index=0;index<desired.length;index++){
              if(predicted[index]===desired[index])continue;
              if(!place(desired[index],predicted[index]))break;
            }
          }
          if(!operations.length){reschedule=false;if(!keepalive)error='save';remember();return;}
          for(const [id,operation] of batch)if(operation.type==='upsert')current.attempted.set(id,operation.entry);remember();
          response=await fetch('/api/todos',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({date:current.date,revision:current.revision,operations}),keepalive});
          const value=await response.json();
          if(response.status===409&&value.current&&attempt===0){
            const remote=new Map(value.current.entries.map(entry=>[entry.id,entry]));
            const conflicting=[...batch.keys()].filter(id=>!sameEntry(base.get(id),remote.get(id))||(value.current.tombstones||[]).some(entry=>(entry.id||entry)===id));
            checkOrder(current,value.current.entries);
            accept(value.current,current);
            if(conflicting.length||current.orderConflict){for(const id of conflicting){current.conflicts.add(id);if(batch.get(id).type==='remove')current.pending.delete(id);}error='conflict';return;}
            continue;
          }
          if(!response.ok)throw new Error(String(response.status));
          accept(value,current);
          for(const [id,operation] of batch){
            current.attempted.delete(id);
            if(current.pending.get(id)===operation){current.pending.delete(id);current.drafts.delete(id);current.bases.delete(id);current.conflicts.delete(id);}
            else if(current.pending.has(id)||current.unconfirmed.has(id))current.bases.set(id,current.entries.find(entry=>entry.id===id)||null);
          }
          if(current.order){
            // A newer drag during the request keeps its target but rebases onto
            // the acknowledged order, just as newer text edits retain drafts.
            current.order.base=current.entries.map(entry=>entry.id);
            current.order.moves=(current.order.moves||[]).filter(move=>!orderSnapshot?.processed.has(move));
            if(current.order.version===orderSnapshot?.version)checkOrder(current,current.entries);
          }
          remember();if(value.undo_token)recordUndo?.(value);return;
        }
        throw new Error('Todo write conflict');
      } catch {error='save';remember();}
      finally {saving=null;inFlight=null;render();if(reschedule&&!error&&[...documents.values()].some(value=>[...value.pending.keys()].some(id=>!value.conflicts.has(id))||orderWork(value)))schedule();}
    })();label();return saving;
  }
  async function flushEdits({forUndo=false}={}) {
    if(!enabled)return;
    const active=document.activeElement,node=[...rowNodes.values()].find(value=>value.project===active||value.text===active);
    if(node?.composing)throw Object.assign(new Error(translate('todoCompositionPending')),{code:'TODO_COMPOSING'});
    node?.commit?.(active,{confirm:!forUndo});
    if(loading)await loading;
    const writableWork=()=>[...documents.values()].some(value=>value.loaded&&!value.viewOnly&&([...value.pending.keys()].some(id=>!value.conflicts.has(id))||orderWork(value)));
    // A normal autosave is deliberately bounded. An explicit save must await
    // every batch, including edits made while an earlier request was in flight.
    while(saving||writableWork()){
      await flush();
      if(error==='save'||error==='read')throw Object.assign(new Error(translate('todoSaveError')),{code:'TODO_SAVE_FAILED'});
    }
    view.clearTimeout(timer);timer=null;
    if([...documents.values()].some(value=>value.conflicts.size||value.orderConflict))throw Object.assign(new Error(translate('todoConflict')),{code:'TODO_CONFLICT'});
    if([...documents.values()].some(value=>value.pending.size||orderWork(value)))throw Object.assign(new Error(translate('todoSaveError')),{code:'TODO_SAVE_FAILED'});
    if(!forUndo){
      if([...documents.values()].some(value=>value.unconfirmed.size))throw Object.assign(new Error(translate('todoConfirmEdit')),{code:'TODO_CONFIRM_REQUIRED'});
      const incomplete=[...documents.values()].flatMap(value=>[...value.drafts.values()]).find(entry=>!projectName(entry).trim()&&entry.text.trim());
      if(incomplete)throw Object.assign(new Error(translate('todoProjectRequired')),{code:'TODO_PROJECT_REQUIRED'});
    }
    remember();
  }
  async function afterUndo(result) {
    if(result?.local||!enabled)return;
    // A poll that started before the inverse write cannot satisfy this refresh.
    if(loading)await loading;
    await load();
    if(error==='read')throw Object.assign(new Error(translate('todoSaveError')),{code:'TODO_READ_FAILED'});
  }
  function appendProject(project={}, {relativeTo=null,after=false}={}) {
    if(!enabled||!date||!state().loaded||state().viewOnly)return;
    closeContextMenu();closeSuggestions();
    const id=globalThis.crypto?.randomUUID?.()||`todo-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    const entry={...writeEntry({id,project_id:project.id||resolveProject(project.name||''),project_name:project.name||'',text:''}),completed:false};state().drafts.set(id,entry);remember();render();
    if(relativeTo){const index=entries().findIndex(value=>value.id===relativeTo);if(index>=0)moveRow(id,index+(after?1:0));}
    if(projectName(entry).trim()){state().bases.set(id,null);state().pending.set(id,{type:'upsert',entry:writeEntry(entry)});remember();schedule();}
    const node=rowNodes.get(id),input=projectName(entry)?node.text:node.project;setEditing(input,true);input.focus({preventScroll:true});
    if(relativeTo){const rect=node.row.getBoundingClientRect(),bounds=editor.getBoundingClientRect();if(rect.top<bounds.top)editor.scrollTop=Math.max(0,(editor.scrollTop||0)+rect.top-bounds.top);else if(rect.bottom>bounds.bottom)editor.scrollTop=(editor.scrollTop||0)+rect.bottom-bounds.bottom;}
    else editor.scrollTop=editor.scrollHeight;onAdd?.();
  }
  // Native button activation bubbles here too, so both the + and the entire
  // empty line add exactly one row and share the same editability guard.
  addRow.addEventListener('click',()=>appendProject());retry.addEventListener('click',async()=>{const conflict=error==='conflict';error=null;await load();if(conflict){error='conflict';render();}else await flush();});
  document.addEventListener('pointerdown',event=>{
    if(contextMenu&&!contextMenu.menu.contains(event.target))closeContextMenu();
    if(suggestions&&!suggestions.node.project.contains(event.target)&&!suggestions.list.contains(event.target))closeSuggestions();
    if(selectedId&&!rowNodes.get(selectedId)?.row.contains(event.target)){selectedId=null;paintDrag();}
  },true);
  // Capture before another surface opens its menu and stops propagation.
  document.addEventListener('contextmenu',event=>{if(contextMenu&&!contextMenu.menu.contains(event.target))closeContextMenu();},true);
  document.addEventListener('keydown',event=>{if((event.key==='ContextMenu'||event.key==='F10'&&event.shiftKey)&&contextMenu&&!contextMenu.menu.contains(event.target))closeContextMenu();},true);
  document.addEventListener('pointermove',pointerMove);document.addEventListener('pointerup',pointerRelease);document.addEventListener('pointercancel',event=>{if(drag&&(event.pointerId===undefined||event.pointerId===drag.pointerId))cancelDrag();});
  document.addEventListener('keydown',event=>{if(event.key==='Escape'){if(contextMenu){event.preventDefault();closeContextMenu(true);}if(drag?.active)event.preventDefault();cancelDrag();selectedId=null;paintDrag();closeSuggestions();}});
  view.addEventListener('scroll',()=>{positionSuggestions();closeContextMenu();},true);view.addEventListener('resize',()=>{positionSuggestions();closeContextMenu();});
  editor.addEventListener('scroll',()=>{positionSuggestions();closeContextMenu();locateDrag();});view.addEventListener('blur',()=>{cancelDrag();closeContextMenu();});
  view.addEventListener('pagehide',()=>{closeContextMenu();cancelDrag();remember();flush({keepalive:true});});
  return {
    section,load,flush,flushEdits,afterUndo,appendProject,render,dismiss:closeContextMenu,
    async configure(value,targetDate) {
      const changed=enabled!==Boolean(value)||date!==targetDate;
      if(changed){closeContextMenu();cancelDrag();selectedId=null;closeSuggestions();}
      if(date!==targetDate){
        await flush();for(const node of rowNodes.values())node.row.remove();rowNodes.clear();
        const target=state(targetDate);
        for(const previous of documents.values())if(previous.date<targetDate){
          for(const [id,entry] of previous.drafts)target.drafts.set(id,entry);
          for(const [id,operation] of previous.pending)target.pending.set(id,operation);
          for(const [id,entry] of previous.bases)target.bases.set(id,entry);
          for(const [id,entry] of previous.attempted)target.attempted.set(id,entry);
          for(const id of previous.conflicts)target.conflicts.add(id);
          for(const id of previous.removals)target.removals.add(id);
          for(const id of previous.unconfirmed)target.unconfirmed.add(id);
          if(previous.order){target.order={ids:[...new Set([...previous.order.ids,...(target.order?.ids||[])])],base:[...previous.order.base],moves:[...(previous.order.moves||[]),...(target.order?.moves||[])],version:++target.orderVersion};target.orderConflict||=previous.orderConflict;}
          previous.drafts.clear();previous.pending.clear();previous.bases.clear();previous.attempted.clear();previous.conflicts.clear();
          previous.removals.clear();previous.unconfirmed.clear();
          previous.order=null;previous.orderConflict=false;
        }
        remember();
      }
      enabled=Boolean(value);date=targetDate;section.hidden=!enabled;section.dataset.date=date;render();
      if(enabled&&changed){await load();if(state().pending.size||orderWork(state()))schedule();}
      return changed;
    },
    get enabled(){return enabled;},get date(){return date;},get value(){return date?{date,...state(),entries:entries()}:null;},
  };
}
