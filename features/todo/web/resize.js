const DEFAULT_HEIGHT=132,MIN_HEIGHT=72,STORAGE_KEY='aidiary-todo-height-v1';

// The todo document remains part of the timeline. Its bottom stays in place
// while moving the top divider changes the space available to its editor.
export function installTodoResize({document,view,section,storage=view.localStorage||view.sessionStorage,translate,viewportHeight,onChange}) {
  const divider=document.createElement('div');divider.className='todo-divider';divider.tabIndex=0;
  divider.setAttribute('role','separator');divider.setAttribute('aria-orientation','horizontal');
  section.append(divider);
  let preferred=DEFAULT_HEIGHT,height=DEFAULT_HEIGHT,gesture=null;
  try {const saved=Number(storage?.getItem(STORAGE_KEY));if(Number.isFinite(saved)&&saved>=MIN_HEIGHT&&saved<=720)preferred=saved;} catch {}
  const maximum=()=>Math.max(MIN_HEIGHT,Math.min(720,(viewportHeight()||800)-160));
  function label() {
    divider.setAttribute('aria-label',translate('todoResize'));divider.title=translate('todoResize');
    divider.setAttribute('aria-valuemin',String(MIN_HEIGHT));divider.setAttribute('aria-valuemax',String(maximum()));divider.setAttribute('aria-valuenow',String(height));
  }
  function change(value,interactive=false) {
    const next=Math.round(Math.max(MIN_HEIGHT,Math.min(maximum(),value))),previous=height;
    height=next;section.style.height=`${height}px`;label();
    if(next!==previous)onChange(next,previous,interactive);
  }
  function remember() {preferred=height;try {storage?.setItem(STORAGE_KEY,String(preferred));} catch {}}
  function finish(cancel=false) {
    if(!gesture)return;
    const previous=gesture;gesture=null;divider.removeAttribute('data-resizing');
    if(cancel)change(previous.height,true);else remember();
    try {divider.releasePointerCapture?.(previous.id);} catch {}
  }
  divider.addEventListener('pointerdown',event=>{
    if(section.hidden||event.button!==0||event.isPrimary===false||gesture||!Number.isFinite(event.clientY))return;
    event.preventDefault();event.stopPropagation();
    gesture={id:event.pointerId,y:event.clientY,height};divider.setAttribute('data-resizing','');divider.focus({preventScroll:true});
    try {divider.setPointerCapture?.(event.pointerId);} catch {}
  });
  view.addEventListener('pointermove',event=>{
    if(!gesture||event.pointerId!==gesture.id)return;
    if(section.hidden||event.buttons===0){finish(true);return;}
    if(!Number.isFinite(event.clientY))return;
    event.preventDefault();change(gesture.height+gesture.y-event.clientY,true);
  });
  view.addEventListener('pointerup',event=>{if(gesture?.id===event.pointerId)finish();});
  view.addEventListener('pointercancel',event=>{if(gesture?.id===event.pointerId)finish(true);});
  divider.addEventListener('lostpointercapture',()=>finish(true));
  view.addEventListener('blur',()=>finish(true));
  view.addEventListener('pagehide',()=>finish(true));
  document.addEventListener('keydown',event=>{if(event.key==='Escape'&&gesture){event.preventDefault();finish(true);}});
  divider.addEventListener('keydown',event=>{
    if(event.defaultPrevented||event.altKey||event.ctrlKey||event.metaKey||section.hidden)return;
    const step=event.shiftKey?40:16;
    const next=event.key==='ArrowUp'?height+step:event.key==='ArrowDown'?height-step:event.key==='Home'?MIN_HEIGHT:event.key==='End'?maximum():null;
    if(next===null)return;event.preventDefault();event.stopPropagation();change(next,true);remember();
  });
  // Initial geometry reads this value before the first timeline is rendered.
  height=Math.round(Math.max(MIN_HEIGHT,Math.min(maximum(),preferred)));section.style.height=`${height}px`;label();
  return {divider,get height(){return height;},label,refresh(){if(section.hidden)finish(true);change(preferred);}};
}
