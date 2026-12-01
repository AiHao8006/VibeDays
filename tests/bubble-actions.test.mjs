import test from 'node:test';
import assert from 'node:assert/strict';
import { harness } from './helpers/web-app.mjs';
import { diaryItems } from '../shared/diary-items.js';

const event = extra => ({ preventDefault() {}, stopPropagation() {}, ...extra });
const menu = f => f.nodes.get('journal').querySelector('.bubble-context-menu');
const editor = f => f.nodes.get('journal').querySelector('.bubble-editor');
const backdrop = f => f.nodes.get('journal').querySelector('.bubble-dialog-backdrop');
async function outside(f) { const target = backdrop(f); await target.dispatch('pointerdown', event({ target })); }
async function open(f) {
  const card = f.nodes.get('bubbles').querySelector('.bubble');
  await card.dispatch('contextmenu', event({ clientX: 1198, clientY: 398 }));
  return card;
}

test('outside native and keyboard context-menu requests close the diary menu without blocking the new request', async () => {
  const f = await harness(), target = f.nodes.get('sidebar');
  for (const [type, fields] of [['pointerdown', { button: 2 }], ['contextmenu', {}], ['keydown', { key: 'ContextMenu' }], ['keydown', { key: 'F10', shiftKey: true }]]) {
    await open(f); assert.ok(menu(f));
    const request = { target, ...fields, preventDefault() { this.defaultPrevented = true; } };
    await f.documentEvent(type, request);
    assert.equal(menu(f), null, type); assert.equal(request.defaultPrevented, undefined);
  }
});

test('right-click and keyboard context-menu requests inside the diary menu keep one menu and suppress the native menu', async () => {
  const f = await harness(); await open(f); const current = menu(f), target = current.children[0];
  for (const fields of [{ clientX: 150, clientY: 180 }, { key: 'ContextMenu' }, { key: 'F10', shiftKey: true }]) {
    if (fields.key) await f.documentEvent('keydown', { target, ...fields });
    const request = { target, ...fields, preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; } };
    await f.documentEvent('contextmenu', request); await current.dispatch('contextmenu', request);
    assert.equal(menu(f), current); assert.equal(request.defaultPrevented, true); assert.equal(request.stopped, true);
  }
});
const draft = { project_id: 'a', project_name: 'a', date: '2026-10-10', revision: 'original', viewOnly: false, summary: 'Old summary', work: ['Original work'], results: [], blockers: [], next_steps: [] };
function actionFixture(run) {
  const path = '/test-bubble-action.js';
  const source = `export function mount(host) { return { contextActions() { return [{ id: 'test-action', label: 'Test action', async run() { ${run} } }]; } }; }`;
  return { id: 'focus-test', browser: { id: 'focus-test', module: path }, assets: [{ path, file: new URL(`data:text/javascript,${encodeURIComponent(source)}`) }] };
}

function backgroundFixture() {
  const path = '/test-background-action.js';
  const source = `export function mount(host) { return { backgroundContextActions(context) { return context.surface === 'journal' ? [{ id: 'visibility', label: 'Show companion', run() { const selection = host.selection(); host.journal.dataset.selectedProject = selection.projectId || 'all'; host.journal.dataset.selectedName = selection.projectName || ''; } }] : []; } }; }`;
  return { id: 'background-test', enabledSetting: 'backgroundEnabled', browser: { id: 'background-test', module: path }, assets: [{ path, file: new URL('data:text/javascript,' + encodeURIComponent(source)) }] };
}

test('enabled local background actions work in a read-only journal without exposing mutations or sidebar actions', async () => {
  for (const enabled of [false, true]) {
    const f = await harness({ extensions: [backgroundFixture()], preferences: { backgroundEnabled: enabled }, initialStatus: { state: 'idle', view_only: true, timeline_revision: 'one', source_epoch: 'four' } });
    const journal = f.nodes.get('journal');
    await journal.dispatch('contextmenu', event({ target: journal, clientX: 100, clientY: 150 }));
    if (!enabled) { assert.equal(menu(f), null); continue; }
    assert.deepEqual(menu(f).children.map(node => node.dataset.action), ['visibility']);
    await menu(f).children[0].click(); assert.equal(journal.dataset.selectedProject, 'all');
    const sidebar = f.nodes.get('sidebar'); await sidebar.dispatch('contextmenu', event({ target: sidebar })); assert.equal(menu(f), null);
    await f.session.showProject('b');
    await journal.dispatch('contextmenu', event({ target: journal })); await menu(f).children[0].click();
    assert.equal(journal.dataset.selectedProject, 'b'); assert.equal(journal.dataset.selectedName, 'b');
    assert.equal(f.transports.some(call => call.options.method === 'POST' && !call.url.includes('/diagnostics')), false);
  }
});

test('bubble index uses project/date and provides a selectable clipboard fallback', async () => {
  const f = await harness(); const card = await open(f);
  assert.equal(menu(f).attributes.role, 'menu');
  assert.ok(Number.parseFloat(menu(f).style.left) <= 1200 - 8);
  await menu(f).children.find(node => node.dataset.action === 'copy-index').click();
  const value = editor(f).querySelector('.bubble-copy-value');
  assert.equal(value.value, `${card.dataset.projectId}-${card.dataset.date}`);
  assert.equal(value.readOnly, true); assert.equal(f.activeElement, value);
  assert.equal(f.transports.some(call => call.options.method === 'POST'), false);
});

test('keyboard menu navigation and view-only access retain copy without edit', async () => {
  const f = await harness({ initialStatus: { state: 'idle', view_only: true, timeline_revision: 'one', source_epoch: 'four' } });
  const card = f.nodes.get('bubbles').querySelector('.bubble');
  await card.dispatch('keydown', event({ key: 'F10', shiftKey: true }));
  assert.deepEqual(menu(f).children.map(node => node.dataset.action), ['copy-index']);
  await menu(f).dispatch('keydown', event({ key: 'End' })); assert.equal(f.activeElement, menu(f).children[0]);
  await f.documentEvent('keydown', event({ key: 'Escape' })); assert.equal(menu(f), null);
});

test('direct editor saves one summary and independently editable items with the loaded revision', async () => {
  let saved;
  const f = await harness({ extensionResponse: async (url, options) => {
    if (!url.startsWith('/api/bubble-edit')) return null;
    if (options.method === 'POST') { saved = JSON.parse(options.body); return { status: 200, value: { ...draft, ...saved } }; }
    return { status: 200, value: draft };
  } });
  await open(f); await menu(f).children.find(node => node.dataset.action === 'edit').click();
  editor(f).querySelector('.bubble-edit-summary').value = 'Changed summary';
  editor(f).querySelector('.bubble-edit-item').value = 'One\nTwo';
  await editor(f).querySelector('.bubble-add-item').click();
  editor(f).querySelectorAll('.bubble-edit-item')[1].value = 'Another detail';
  await editor(f).querySelector('.bubble-save').click();
  assert.equal(saved.summary, 'Changed summary'); assert.deepEqual(saved.items.map(item=>item.text), ['One\nTwo', 'Another detail']); assert.equal(saved.revision, 'original');
  assert.deepEqual(saved.items[1], { id: null, text: 'Another detail', source_members: [] });
  assert.equal('work' in saved, false); assert.equal('user_modified' in saved.items[0], false);
  assert.equal(editor(f), null);
  await open(f); await menu(f).children.find(node => node.dataset.action === 'edit').click();
  const writes = f.transports.filter(call => call.options.method === 'POST').length;
  await editor(f).querySelector('.bubble-editor-buttons').children[0].click();
  assert.equal(editor(f), null); assert.equal(f.transports.filter(call => call.options.method === 'POST').length, writes);
});

test('edit conflicts and connection failures keep the unsaved draft available', async () => {
  for (const status of [409, 500]) {
    const f = await harness({ extensionResponse: async (url, options) => url.startsWith('/api/bubble-edit') ? { status: options.method === 'POST' ? status : 200, value: options.method === 'POST' ? { error: 'CONFLICT' } : draft } : null });
    await open(f); await menu(f).children.find(node => node.dataset.action === 'edit').click();
    const input = editor(f).querySelector('.bubble-edit-summary'); input.value = 'My unsaved draft';
    await editor(f).querySelector('.bubble-save').click();
    assert.equal(input.value, 'My unsaved draft'); assert.equal(input.disabled, false);
    assert.match(editor(f).querySelector('.bubble-editor-state').textContent, status === 409 ? /其他地方更新/ : /草稿已保留/);
  }
});

test('a completed action restores its originating bubble when no connected new focus target remains', async () => {
  for (const run of ['', "const input = host.document.createElement('input'); host.journal.append(input); input.focus(); input.remove();"]) {
    const f = await harness({ extensions: [actionFixture(run)] });
    const card = await open(f);
    await menu(f).children.find(node => node.dataset.action === 'test-action').click();
    assert.equal(menu(f), null);
    assert.equal(f.activeElement, card.querySelector('.bubble-toggle'));
  }
});

test('summary-only correction preserves original list boundaries and whitespace', async () => {
  let saved;
  const original = { ...draft, work: ['  Preserve spaces  ', 'One item\nwith a second line'], results: ['Result'] };
  const f = await harness({ extensionResponse: async (url, options) => {
    if (!url.startsWith('/api/bubble-edit')) return null;
    if (options.method === 'POST') { saved = JSON.parse(options.body); return { status: 200, value: saved }; }
    return { status: 200, value: original };
  } });
  await open(f); await menu(f).children.find(node => node.dataset.action === 'edit').click();
  editor(f).querySelector('.bubble-edit-summary').value = 'Only summary changed';
  await editor(f).querySelector('.bubble-save').click();
  assert.deepEqual(saved.items.map(item=>item.text), [...original.work,...original.results]);
});

test('item add and remove controls preserve surviving identities, provenance and literal multiline text', async () => {
  let saved;
  const original = { ...draft, items: [
    { id: 'first', text: 'Keep\nthese lines', source_members: ['win/a'], source_labels: ['win-codex'], user_modified: false },
    { id: 'second', text: 'Remove this item', source_members: ['linux/a'], source_labels: ['linux-codex'], user_modified: true },
  ] };
  const f = await harness({ extensionResponse: async (url, options) => {
    if (!url.startsWith('/api/bubble-edit')) return null;
    if (options.method === 'POST') { saved = JSON.parse(options.body); return { status: 200, value: saved }; }
    return { status: 200, value: original };
  } });
  await open(f); await menu(f).children.find(node => node.dataset.action === 'edit').click();
  const panel = editor(f), inputs = panel.querySelectorAll('.bubble-edit-item');
  assert.equal(panel.querySelectorAll('textarea').length, 3);
  assert.deepEqual(panel.querySelectorAll('.bubble-editor-item-source').map(node=>node.textContent), ['(win-codex)','(linux-codex)']);
  await panel.querySelectorAll('.bubble-remove-item')[1].click();
  assert.equal(f.activeElement, inputs[0]);
  await panel.querySelector('.bubble-add-item').click();
  const added = panel.querySelectorAll('.bubble-edit-item')[1]; assert.equal(f.activeElement, added);
  added.value = '<script>literal</script>\nAdditional detail';
  assert.deepEqual(panel.querySelectorAll('.bubble-editor-item-number').map(node=>node.textContent), ['条目 1','条目 2']);
  assert.equal(panel.querySelectorAll('.bubble-editor-item-source')[1].textContent, '(用户)');
  await panel.querySelector('.bubble-save').click();
  assert.deepEqual(saved.items[0], { id: 'first', text: 'Keep\nthese lines', source_members: ['win/a'] });
  assert.deepEqual(saved.items[1], { id: null, text: '<script>literal</script>\nAdditional detail', source_members: [] });
  assert.deepEqual(diaryItems(original).map(item=>item.id), ['first','second']);
});

test('all detail rows can be removed while keeping the summary', async () => {
  let saved;
  const f = await harness({ extensionResponse: async (url, options) => {
    if (!url.startsWith('/api/bubble-edit')) return null;
    if (options.method === 'POST') { saved = JSON.parse(options.body); return { status: 200, value: saved }; }
    return { status: 200, value: draft };
  } });
  await open(f); await menu(f).children.find(node=>node.dataset.action==='edit').click();
  const panel=editor(f); await panel.querySelector('.bubble-remove-item').click();
  assert.equal(panel.querySelectorAll('textarea').length,1); assert.equal(f.activeElement,panel.querySelector('.bubble-add-item'));
  await outside(f); assert.equal(editor(f),panel,'removing an item is an unsaved change');
  await panel.querySelector('.bubble-save').click(); assert.deepEqual(saved.items,[]); assert.equal(saved.summary,draft.summary);
});

test('summary and dynamic item controls stay localized in both languages and viewport widths', async () => {
  for(const uiLanguage of ['en','zh'])for(const windowWidth of [1200,390]){
    let saved;
    const current={...draft,items:[{id:'one',text:'Source fact',source_members:['win/a'],user_modified:false}],source_labels:{'win/a':'win-codex'}};
    const f=await harness({uiLanguage,windowWidth,viewportWidth:windowWidth===390?348:800,extensionResponse:async(url,options)=>{
      if(!url.startsWith('/api/bubble-edit'))return null;
      if(options.method==='POST'){saved=JSON.parse(options.body);return {status:200,value:saved};}
      return {status:200,value:current};
    }});
    await open(f);await menu(f).children.find(node=>node.dataset.action==='edit').click();
    const panel=editor(f);assert.equal(panel.querySelectorAll('textarea').length,2);
    assert.equal(panel.querySelector('.bubble-editor-field').children[0].textContent,uiLanguage==='zh'?'总概括':'Summary');
    assert.equal(panel.querySelector('.bubble-editor-item-source').textContent,'(win-codex)');
    assert.equal(panel.querySelector('.bubble-add-item').textContent,uiLanguage==='zh'?'添加条目':'Add item');
    await panel.querySelector('.bubble-add-item').click();
    assert.equal(panel.querySelectorAll('.bubble-editor-item-source')[1].textContent,uiLanguage==='zh'?'(用户)':'(user)');
    panel.querySelectorAll('.bubble-edit-item')[1].value='Human detail';await panel.querySelector('.bubble-save').click();
    assert.deepEqual(saved.items,[{id:'one',text:'Source fact',source_members:['win/a']},{id:null,text:'Human detail',source_members:[]}]);
  }
});

test('saving during an older status poll queues a fresh version read instead of leaving the saved bubble stale', async () => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  let block = false, statusReads = 0;
  const f = await harness({ statusResponse: async value => {
    statusReads++;
    if (block) { block = false; started.resolve(); await gate.promise; }
    return { status: 200, value };
  }, extensionResponse: async (url, options) => url.startsWith('/api/bubble-edit') ? { status: 200, value: options.method === 'POST' ? JSON.parse(options.body) : draft } : null });
  await open(f); await menu(f).children.find(node => node.dataset.action === 'edit').click();
  block = true; const pending = f.session.pollStatus(true); await started.promise;
  const before = statusReads;
  await editor(f).querySelector('.bubble-save').click();
  assert.equal(statusReads, before);
  gate.resolve(); await pending;
  assert.equal(statusReads, before + 1);
});

test('a completed editor refresh cannot clear the busy state of a newer diary editor', async () => {
  const statusGate = Promise.withResolvers(), statusStarted = Promise.withResolvers(), writeGate = Promise.withResolvers(), writeStarted = Promise.withResolvers();
  let blockStatus = false, writes = 0;
  const f = await harness({ statusResponse: async value => {
    if (blockStatus) { blockStatus = false; statusStarted.resolve(); await statusGate.promise; }
    return { status: 200, value };
  }, extensionResponse: async (url, options) => {
    if (!url.startsWith('/api/bubble-edit')) return null;
    if (options.method === 'POST' && ++writes === 2) { writeStarted.resolve(); await writeGate.promise; }
    return { status: 200, value: options.method === 'POST' ? JSON.parse(options.body) : draft };
  } });
  await open(f); await menu(f).children.find(node => node.dataset.action === 'edit').click();
  editor(f).querySelector('.bubble-edit-summary').value = 'First correction';
  blockStatus = true; const first = editor(f).querySelector('.bubble-save').click(); await statusStarted.promise;
  assert.equal(editor(f), null);
  await open(f); await menu(f).children.find(node => node.dataset.action === 'edit').click();
  const panel = editor(f), summary = panel.querySelector('.bubble-edit-summary'), save = panel.querySelector('.bubble-save'); summary.value = 'Second correction';
  const second = save.click(); await writeStarted.promise;
  assert.equal(save.textContent, '保存中…'); assert.equal(panel.querySelector('.bubble-editor-state').hidden, true);
  statusGate.resolve(); await first;
  assert.equal(editor(f), panel); assert.equal(save.disabled, true); assert.equal(summary.disabled, true);
  await f.documentEvent('keydown', event({ key: 'Escape' })); assert.equal(editor(f), panel);
  await save.click(); assert.equal(writes, 2);
  writeGate.resolve(); await second; assert.equal(editor(f), null);
});

test('direct editing shows usable fields immediately and a late read preserves typed fields and focus', async () => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const latest = { ...draft, revision: 'latest', results: ['Loaded result'], next_steps: ['Loaded next step'] };
  let saved;
  const f = await harness({ extensionResponse: async (url, options) => {
    if (!url.startsWith('/api/bubble-edit')) return null;
    if (options.method === 'POST') { saved = JSON.parse(options.body); return { status: 200, value: saved }; }
    started.resolve(); await gate.promise; return { status: 200, value: latest };
  } });
  await open(f); const opening = menu(f).children.find(node => node.dataset.action === 'edit').click(); await started.promise;
  const panel = editor(f), summary = panel.querySelector('.bubble-edit-summary'), work = panel.querySelector('.bubble-edit-item'), save = panel.querySelector('.bubble-save');
  assert.equal(panel.querySelectorAll('textarea').length, 2); assert.match(summary.value, /2026-10-/);
  assert.equal(summary.disabled, false); assert.equal(save.disabled, true); assert.equal(save.textContent, '载入中…');
  summary.value = 'Typed before the read'; work.value = 'New work'; work.focus();
  await save.click(); assert.equal(saved, undefined, 'a preview cannot be saved without an authoritative revision');
  gate.resolve(); await opening;
  assert.equal(summary.value, 'Typed before the read'); assert.equal(work.value, 'New work'); assert.equal(f.activeElement, work);
  assert.deepEqual(panel.querySelectorAll('.bubble-edit-item').slice(1).map(input=>input.value), ['Original work','Loaded result','Loaded next step']);
  assert.equal(save.disabled, false); assert.equal(save.textContent, '保存');
  await save.click(); assert.equal(saved.revision, 'latest'); assert.equal(saved.summary, 'Typed before the read');
  assert.deepEqual(saved.items.map(item=>item.text), ['New work',...latest.work,...latest.results,...latest.next_steps]);
  assert.equal(saved.items[0].id,null,'a correction to a retired preview cannot claim the new server item');
});

test('a new fact at a retired preview position keeps its own identity beside a pending human draft', async () => {
  const gate=Promise.withResolvers(),started=Promise.withResolvers(); let saved;
  const before={id:'old-item',text:'Old preview fact',source_members:['win/a'],user_modified:false};
  const after={id:'new-item',text:'New authoritative fact',source_members:['linux/a'],user_modified:false};
  const f=await harness({responseTransform:value=>{for(const day of value.days||[value])for(const project of day.projects||[])project.items=[before];return value;},extensionResponse:async(url,options)=>{
    if(!url.startsWith('/api/bubble-edit'))return null;
    if(options.method==='POST'){saved=JSON.parse(options.body);return {status:200,value:saved};}
    started.resolve();await gate.promise;return {status:200,value:{...draft,items:[after]}};
  }});
  await open(f); const opening=menu(f).children.find(node=>node.dataset.action==='edit').click();await started.promise;
  const panel=editor(f),input=panel.querySelector('.bubble-edit-item');input.value='Human draft for the old fact';input.focus();
  gate.resolve();await opening;
  assert.equal(f.activeElement,input);assert.deepEqual(panel.querySelectorAll('.bubble-edit-item').map(node=>node.value),['Human draft for the old fact','New authoritative fact']);
  await panel.querySelector('.bubble-save').click();
  assert.deepEqual(saved.items,[{id:null,text:'Human draft for the old fact',source_members:[]},{id:'new-item',text:'New authoritative fact',source_members:['linux/a']}]);
});

test('removing a loading preview does not resurrect it or hide a new fact at the same index', async () => {
  for(const sameIdentity of [true,false]){
    const gate=Promise.withResolvers(),started=Promise.withResolvers();let saved;
    const before={id:'old-item',text:'Old preview fact',source_members:['win/a']};
    const after=sameIdentity?before:{id:'new-item',text:'New authoritative fact',source_members:['linux/a']};
    const f=await harness({responseTransform:value=>{for(const day of value.days||[value])for(const project of day.projects||[])project.items=[before];return value;},extensionResponse:async(url,options)=>{
      if(!url.startsWith('/api/bubble-edit'))return null;
      if(options.method==='POST'){saved=JSON.parse(options.body);return {status:200,value:saved};}
      started.resolve();await gate.promise;return {status:200,value:{...draft,items:[after]}};
    }});
    await open(f);const opening=menu(f).children.find(node=>node.dataset.action==='edit').click();await started.promise;
    const panel=editor(f);await panel.querySelector('.bubble-remove-item').click();gate.resolve();await opening;
    assert.deepEqual(panel.querySelectorAll('.bubble-edit-item').map(node=>node.value),sameIdentity?[]:['New authoritative fact']);
    await panel.querySelector('.bubble-save').click();assert.deepEqual(saved.items,sameIdentity?[]:[{id:'new-item',text:'New authoritative fact',source_members:['linux/a']}]);
  }
});

test('direct-editor outside and Escape preserve changes until all fields return to their loaded values', async () => {
  const f = await harness({ extensionResponse: async url => url.startsWith('/api/bubble-edit') ? { status: 200, value: draft } : null });
  await open(f); await menu(f).children.find(node => node.dataset.action === 'edit').click();
  const panel = editor(f), summary = panel.querySelector('.bubble-edit-summary'), work = panel.querySelector('.bubble-edit-item');
  for (const extra of [{ isComposing: true }, { keyCode: 229 }, { defaultPrevented: true }]) {
    await f.documentEvent('keydown', event({ key: 'Escape', ...extra })); assert.equal(editor(f), panel, 'composition and already-handled Escape do not close a clean editor');
  }
  summary.value = 'Unsaved summary'; await outside(f); assert.equal(editor(f), panel);
  await f.documentEvent('keydown', event({ key: 'Escape' })); assert.equal(editor(f), panel);
  summary.value = draft.summary; work.value = 'Unsaved work'; await outside(f); assert.equal(editor(f), panel);
  work.value = draft.work.join('\n'); await outside(f); assert.equal(editor(f), null);
  assert.equal(f.transports.some(call => call.options.method === 'POST'), false);
  await open(f); await menu(f).children.find(node => node.dataset.action === 'edit').click();
  editor(f).querySelector('.bubble-edit-summary').value = 'Discarded explicitly';
  await editor(f).querySelector('.bubble-editor-buttons').children[0].click(); assert.equal(editor(f), null);
});

test('closing a loading direct editor cannot let its late read alter a new editor or keyboard focus', async () => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers(); let reads = 0;
  const f = await harness({ extensionResponse: async url => {
    if (!url.startsWith('/api/bubble-edit')) return null;
    if (++reads === 1) { started.resolve(); await gate.promise; }
    return { status: 200, value: { ...draft, summary: reads === 1 ? 'Old read' : 'Current editor' } };
  } });
  await open(f); const first = menu(f).children.find(node => node.dataset.action === 'edit').click(); await started.promise;
  const oldPanel = editor(f), oldInput = oldPanel.querySelector('.bubble-edit-summary'), originalPreview = oldInput.value;
  await outside(f); assert.equal(editor(f), null);
  await open(f); await menu(f).children.find(node => node.dataset.action === 'edit').click();
  const current = editor(f), currentInput = current.querySelector('.bubble-edit-item'); currentInput.value = 'Current draft'; currentInput.focus();
  gate.resolve(); await first;
  assert.equal(editor(f), current); assert.equal(oldInput.value, originalPreview); assert.equal(currentInput.value, 'Current draft'); assert.equal(f.activeElement, currentInput);
});

test('an initial editor read failure retries from Save without losing the draft or original list boundaries', async () => {
  let reads = 0, saved;
  const original = { ...draft, work: ['  Spaces  ', 'One item\nwith two lines'] };
  const f = await harness({ extensionResponse: async (url, options) => {
    if (!url.startsWith('/api/bubble-edit')) return null;
    if (options.method === 'POST') { saved = JSON.parse(options.body); return { status: 200, value: saved }; }
    if (++reads === 1) throw new Error('Connection temporarily unavailable');
    return { status: 200, value: original };
  } });
  await open(f); await menu(f).children.find(node => node.dataset.action === 'edit').click();
  const panel = editor(f); panel.querySelector('.bubble-edit-summary').value = 'Draft after failed loading';
  assert.equal(panel.querySelector('.bubble-save').disabled, false); assert.match(panel.querySelector('.bubble-editor-state').textContent, /点击保存重试/);
  await panel.querySelector('.bubble-save').click();
  assert.equal(reads, 2); assert.equal(saved.summary, 'Draft after failed loading'); assert.deepEqual(saved.items.map(item=>item.text), original.work); assert.equal(editor(f), null);
});

test('a direct-editor save blocks outside return and duplicate writes while its draft stays visible', async () => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers(); let writes = 0;
  const f = await harness({ extensionResponse: async (url, options) => {
    if (!url.startsWith('/api/bubble-edit')) return null;
    if (options.method === 'POST') { writes++; started.resolve(); await gate.promise; }
    return { status: 200, value: draft };
  } });
  await open(f); await menu(f).children.find(node => node.dataset.action === 'edit').click();
  const panel = editor(f), save = panel.querySelector('.bubble-save'), cancel = panel.querySelector('.bubble-editor-buttons').children[0];
  panel.querySelector('.bubble-edit-summary').value = 'Save once';
  const saving = save.click(); await started.promise;
  assert.equal(save.textContent, '保存中…'); assert.equal(cancel.disabled, true); assert.equal(panel.attributes['aria-busy'], 'true');
  await outside(f); await f.documentEvent('keydown', event({ key: 'Escape' })); await cancel.click(); await save.click();
  assert.equal(editor(f), panel); assert.equal(writes, 1);
  gate.resolve(); await saving; assert.equal(editor(f), null);
});

test('a direct-editor authorization failure preserves the readable form and blocks mutation', async () => {
  for (const response of [{ status: 403, value: { error: 'VIEW_ONLY' } }, { status: 200, value: { ...draft, viewOnly: true } }]) {
    const f = await harness({ extensionResponse: async url => url.startsWith('/api/bubble-edit') ? response : null });
    await open(f); await menu(f).children.find(node => node.dataset.action === 'edit').click();
    const panel = editor(f), input = panel.querySelector('.bubble-edit-summary');
    input.value = 'Readable local draft'; assert.equal(panel.querySelector('.bubble-save').disabled, true);
    await panel.querySelector('.bubble-save').click(); await outside(f); assert.equal(editor(f), panel);
    await panel.querySelector('.bubble-editor-buttons').children[0].click(); assert.equal(editor(f), null);
    assert.equal(f.transports.some(call => call.options.method === 'POST'), false);
  }
});

test('clipboard and action-error fallbacks share outside and Escape return without writes', async () => {
  for (const action of ['copy-index', 'test-action']) {
    const f = await harness({ extensions: action === 'test-action' ? [actionFixture("throw new Error('Expected failure');")] : [] });
    await open(f); await menu(f).children.find(node => node.dataset.action === action).click();
    assert.equal(editor(f).classList.contains('settings-dialog'), true);
    assert.equal(editor(f).querySelector('.bubble-editor-buttons').children.length, 1);
    await outside(f); assert.equal(editor(f), null);
    await open(f); await menu(f).children.find(node => node.dataset.action === action).click();
    await f.documentEvent('keydown', event({ key: 'Escape' })); assert.equal(editor(f), null);
    assert.equal(f.transports.some(call => call.options.method === 'POST'), false);
  }
});
