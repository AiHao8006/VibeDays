import test from 'node:test';
import assert from 'node:assert/strict';
import { harness } from './helpers/web-app.mjs';
import { PROJECT_COLOR_PRESETS, SINGLE_DAY_PROJECT_COLOR, allocateProjectColors } from '../shared/project-color-model.js';
import { createProjectColors } from '../web/project-colors.js';

const event = (target, extra = {}) => ({ target, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...extra });
function initialState() {
  const document = { schema_version: 1, assignments: [{ project_id: 'a', color: PROJECT_COLOR_PRESETS[0] }], seed: null };
  const projects = [{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }, { id: 'c', name: 'Gamma' }];
  const colors = allocateProjectColors(projects, document);
  return { revision: 'r0', icon_revision:'i0', aliases: { former: 'b' }, document, projects: projects.map(project => ({ ...project, color: colors.get(project.id), manual: project.id === 'a', icon:'folder', iconManual:false })), viewOnly: false };
}
async function fixture(options = {}) {
  let state = { ...initialState(), ...options.state }, fail = 0, reads = 0;
  const writes = [];
  const h = await harness({ autoStart: false, extensionResponse: async (url, request) => {
    if (url !== '/api/project-appearance') return null;
    if (request.method === 'POST') {
      const input = JSON.parse(request.body); writes.push(input); await options.write?.(input);
      if (fail) return { status: fail, value: { error: fail === 409 ? 'PROJECT_COLORS_CONFLICT' : 'SAVE_FAILED' } };
      assert.equal(input.action, 'apply');
      const pins = new Map(state.projects.map(project => [project.id, project.manual ? project.color : null]));
      for (const change of input.changes) pins.set(change.project_id, change.color);
      const document = { schema_version: 1, assignments: [...pins].map(([project_id, color]) => ({ project_id, color })), seed: { value: input.seed } };
      const colors = allocateProjectColors(state.projects, document, state.aliases);
      const iconChanges = new Map((input.icon_changes || []).map(change=>[change.project_id,change.icon]));
      state = { ...state, revision: `r${writes.length}`, undo_token: 'f'.repeat(64), document, projects: state.projects.map(project => ({ ...project, manual: Boolean(pins.get(project.id)), color: colors.get(project.id), ...(iconChanges.has(project.id)?{icon:iconChanges.get(project.id)||project.icon,iconManual:iconChanges.get(project.id)!==null}:{}) })) };
    } else { reads++; await options.read?.(reads); }
    return { status: 200, value: structuredClone(state) };
  } });
  const ui = h.session.projectColors, panel = () => h.nodes.get('journal').querySelector('.project-colors-panel');
  const row = id => panel()?.querySelectorAll('.project-color-row').find(node => node.dataset.projectId === id);
  const backdrop = () => h.nodes.get('journal').querySelector('.project-colors-backdrop');
  const outside = () => backdrop().dispatch('pointerdown', event(backdrop()));
  async function preset(id, index) { await row(id).querySelector('.project-color-swatch').click(); await panel().querySelectorAll('.project-color-preset')[index].click(); await h.turn(); }
  async function automatic(id){await row(id).querySelector('.project-color-swatch').click();await panel().querySelector('.project-color-automatic').click();await h.turn();}
  async function keep(id){await row(id).querySelector('.project-color-swatch').click();await panel().querySelector('.project-colors-advanced').click();const custom=panel().querySelector('.project-color-custom');custom.value=row(id).querySelector('.project-color-swatch').value;await custom.dispatch('change');await h.turn();}
  return { h, ui, writes, panel, row, outside, preset, automatic, keep, get reads() { return reads; }, get state() { return state; }, set state(value) { state = value; }, set fail(value) { fail = value; } };
}

test('gray automatic topics support manual preview, release and live growth to a second diary day', async () => {
  const initial = initialState();
  initial.projects = initial.projects.map(project => project.id === 'b' ? { ...project, kind: 'external', user_created: false, activity_day_count: 1, first_active_day: '2026-10-24', last_active_day: '2026-10-24' } : project);
  const colors = allocateProjectColors(initial.projects, initial.document);
  initial.projects = initial.projects.map(project => ({ ...project, color: colors.get(project.id) }));
  const f = await fixture({ state: initial }); await f.ui.open('b');
  const swatch = () => f.row('b').querySelector('.project-color-swatch').value;
  assert.equal(swatch(), SINGLE_DAY_PROJECT_COLOR);
  await f.panel().querySelector('.project-colors-reassign').click(); await f.h.turn();
  assert.equal(swatch(), SINGLE_DAY_PROJECT_COLOR);
  await f.preset('b', 3); await f.h.turn();
  assert.equal(swatch(), PROJECT_COLOR_PRESETS[3]);
  await f.ui.save(); assert.equal(f.state.projects.find(project => project.id === 'b').manual, true);
  await f.ui.open('b'); await f.automatic('b');
  assert.equal(swatch(), SINGLE_DAY_PROJECT_COLOR); await f.ui.save();
  const grown = f.state.projects.map(project => project.id === 'b' ? { ...project, activity_day_count: 2, last_active_day: '2026-10-25' } : project);
  const grownColors = allocateProjectColors(grown, f.state.document);
  f.state = { ...f.state, revision: 'grown', projects: grown.map(project => ({ ...project, color: grownColors.get(project.id) })) };
  await f.ui.open('b');
  assert.notEqual(swatch(), SINGLE_DAY_PROJECT_COLOR);
  assert.equal(f.ui.snapshot().revision, 'grown'); assert.equal(f.ui.isDirty(), false);
});

test('palette and assignment gestures preview locally, retain rows, and save one atomic draft', async () => {
  const f = await fixture(); await f.ui.open('former');
  assert.deepEqual(f.panel().querySelectorAll('.project-color-name').map(node => node.textContent), ['Alpha', 'Beta', 'Gamma']);
  const before = f.ui.snapshot(), row = f.row('a'), list = f.panel().querySelector('.project-colors-list'); list.scrollTop = 60;
  const replacements = f.h.nodes.get('journal').replacements;
  await f.preset('a', 2); assert.equal(f.panel().querySelectorAll('.project-color-preset').length, 16);
  assert.equal(f.panel().querySelector('.project-colors-custom-row').hidden, true, 'advanced color input starts collapsed');
  const pinnedB = f.row('b').querySelector('.project-color-swatch').value;
  await f.keep('b');
  assert.equal(f.writes.length, 0); assert.equal(f.ui.snapshot(), before); assert.equal(f.row('a'), row); assert.equal(list.scrollTop, 60);
  assert.equal(f.h.nodes.get('journal').replacements, replacements, 'local colors do not replace the journal');
  assert.equal(f.ui.isDirty(), true); await f.ui.save();
  assert.equal(f.writes.length, 1); assert.deepEqual(f.writes[0], { action: 'apply', revision: 'r0', changes: [{ project_id: 'a', color: PROJECT_COLOR_PRESETS[2] }, { project_id: 'b', color: pinnedB }], seed: 0, icon_revision:'i0', icon_changes:[] });
  assert.equal(f.ui.isOpen(), false); assert.equal(f.h.session.editHistory.size, 1);
});

test('cancel discards the complete draft and reopening shows the saved colors', async () => {
  const f = await fixture(); await f.ui.open('c');
  assert.deepEqual(f.panel().querySelectorAll('.project-color-name').map(node => node.textContent), ['Alpha', 'Gamma', 'Beta']);
  await f.preset('a', 1); await f.panel().querySelector('.project-colors-reassign').click(); await f.h.turn();
  await f.panel().querySelector('.project-colors-cancel').click(); assert.equal(f.writes.length, 0); assert.equal(f.ui.isOpen(), false);
  await f.ui.open(); assert.equal(f.row('a').querySelector('.project-color-swatch').value, PROJECT_COLOR_PRESETS[0]); assert.equal(f.ui.isDirty(), false);
});

test('outside clicks and Escape dismiss the top layer before a clean dialog; returning to baseline unlocks dismissal', async () => {
  const f = await fixture(); await f.ui.open(); await f.row('a').querySelector('.project-color-swatch').click();
  await f.outside(); assert.equal(f.ui.isOpen(), true); assert.equal(f.panel().querySelector('.project-colors-popover'), null);
  await f.outside(); assert.equal(f.ui.isOpen(), false);
  await f.ui.open(); await f.preset('a', 1); await f.outside(); await f.outside(); assert.equal(f.ui.isOpen(), true, 'dirty draft survives repeated outside clicks');
  await f.preset('a', 0); assert.equal(f.ui.isDirty(), false);
  const modal = f.h.nodes.get('journal').querySelector('.project-colors-backdrop');
  await modal.dispatch('keydown', event(f.row('a'), { key: 'Escape' })); assert.equal(f.ui.isOpen(), true); assert.equal(f.panel().querySelector('.project-colors-popover'), null);
  await modal.dispatch('keydown', event(f.row('a'), { key: 'Escape' })); assert.equal(f.ui.isOpen(), false);
});

test('custom colors are behind advanced disclosure and remain a local undoable draft', async () => {
  const f = await fixture(); await f.ui.open(); await f.row('a').querySelector('.project-color-swatch').click();
  await f.panel().querySelector('.project-colors-advanced').click(); const custom = f.panel().querySelector('.project-color-custom');
  assert.equal(f.panel().querySelector('.project-colors-custom-row').hidden, false);
  custom.value = '#fedcba'; await custom.dispatch('change'); await f.h.turn();
  assert.equal(f.row('a').querySelector('.project-color-swatch').value, '#fedcba'); assert.equal(f.writes.length, 0);
  assert.equal(f.ui.undoDraft(), true); await f.h.turn(); assert.equal(f.ui.isDirty(), false); assert.equal(f.ui.undoDraft(), false);
  assert.equal(f.h.session.editHistory.size, 0);
});

test('the two regions follow manual ownership while a color-only release preserves icon ownership', async () => {
  const f=await fixture(); await f.ui.open();
  const names=group=>f.panel().querySelector('.project-colors-'+group).querySelectorAll('.project-color-name').map(node=>node.textContent);
  assert.deepEqual(names('manual'),['Alpha']); assert.deepEqual(names('automatic'),['Beta','Gamma']);
  await f.automatic('a'); assert.deepEqual(names('manual'),[]); assert.deepEqual(names('automatic'),['Alpha','Beta','Gamma']);
  assert.equal(f.panel().querySelector('.project-colors-manual').querySelector('.project-colors-section-empty').hidden,false);
  assert.equal(f.panel().querySelectorAll('.project-color-move').length,3);
  await f.ui.save(); assert.deepEqual(f.writes[0].changes,[{project_id:'a',color:null}]); assert.deepEqual(f.writes[0].icon_changes,[]);
});

test('row buttons fix or release both properties with stable rows, local undo and one atomic save', async () => {
  const f = await fixture(); await f.ui.open();
  const row = f.row('b'), list = f.panel().querySelector('.project-colors-list'), move = row.querySelector('.project-color-move');
  list.scrollTop = 60; move.focus();
  const color = row.querySelector('.project-color-swatch').value;
  await move.click(); await f.h.turn();
  assert.equal(f.row('b'),row); assert.equal(f.h.activeElement,move); assert.equal(list.scrollTop,60);
  assert.ok(f.panel().querySelector('.project-colors-manual').contains(row));
  assert.equal(row.querySelector('.project-color-status').textContent,'颜色和图标已固定');
  assert.equal(f.writes.length,0); assert.equal(f.ui.undoDraft(),true); await f.h.turn();
  assert.ok(f.panel().querySelector('.project-colors-automatic').contains(row)); assert.equal(f.ui.isDirty(),false);
  await move.click(); await f.h.turn(); await f.ui.save();
  assert.deepEqual(f.writes[0].changes,[{project_id:'b',color}]); assert.deepEqual(f.writes[0].icon_changes,[{project_id:'b',icon:'folder'}]);
  await f.ui.open(); await f.row('b').querySelector('.project-color-move').click(); await f.h.turn();
  assert.ok(f.panel().querySelector('.project-colors-automatic').contains(f.row('b')));
  await f.ui.save(); assert.deepEqual(f.writes[1].changes,[{project_id:'b',color:null}]); assert.deepEqual(f.writes[1].icon_changes,[{project_id:'b',icon:null}]);
  assert.equal(f.state.projects.find(project=>project.id==='b').icon,'folder'); assert.equal(f.state.projects.find(project=>project.id==='b').iconManual,false);
});

test('an icon-only pin appears in the fixed region and returning the project to automatic releases it', async () => {
  const state = initialState(); state.projects = state.projects.map(project=>project.id==='b'?{...project,icon:'code',iconManual:true}:project);
  const f = await fixture({state}); await f.ui.open();
  assert.ok(f.panel().querySelector('.project-colors-manual').contains(f.row('b')));
  assert.equal(f.row('b').querySelector('.project-color-status').textContent,'图标已固定');
  const color = f.row('b').querySelector('.project-color-swatch').value;
  await f.row('b').querySelector('.project-color-move').click(); await f.h.turn();
  assert.equal(f.row('b').querySelector('.project-color-swatch').value,color);
  await f.ui.save(); assert.deepEqual(f.writes[0].changes,[]); assert.deepEqual(f.writes[0].icon_changes,[{project_id:'b',icon:null}]);
  assert.equal(f.state.projects.find(project=>project.id==='b').icon,'code');
});

test('read-only panels preserve dismissal and never change a draft', async () => {
  const f = await fixture({ state: { viewOnly: true } }); await f.ui.open();
  assert.equal(f.panel().querySelector('.project-colors-close').disabled, false); assert.equal(f.panel().querySelector('.project-colors-cancel').disabled, false);
  assert.equal(f.panel().querySelector('.project-colors-save').disabled, true);
  assert.ok(f.panel().querySelectorAll('.project-color-move').every(button=>button.disabled));
  await f.row('b').querySelector('.project-color-swatch').click(); assert.equal(f.ui.isDirty(), false); assert.equal(f.writes.length, 0); assert.equal(f.ui.close(), true);
});

test('conflicts retain the draft without retry and explicit reload discards it', async () => {
  const f = await fixture(); await f.ui.open(); await f.preset('a', 3); f.fail = 409;
  assert.equal(await f.ui.save(), false); assert.equal(f.ui.isOpen(), true); assert.equal(f.ui.isDirty(), true); assert.equal(f.writes.length, 1); assert.equal(f.reads, 1);
  assert.equal(f.row('a').querySelector('.project-color-swatch').value, PROJECT_COLOR_PRESETS[3]);
  assert.equal(f.panel().querySelector('.project-colors-reload').hidden, false); assert.equal(await f.ui.save(), false); assert.equal(f.writes.length, 1);
  f.state = { ...f.state, revision: 'external', projects: f.state.projects.map(project => project.id === 'a' ? { ...project, color: PROJECT_COLOR_PRESETS[4] } : project) };
  await f.panel().querySelector('.project-colors-reload').click(); assert.equal(f.ui.isDirty(), false); assert.equal(f.row('a').querySelector('.project-color-swatch').value, PROJECT_COLOR_PRESETS[4]); assert.equal(f.writes.length, 1);
});

test('failed writes keep the same draft retryable and a saving request blocks dismissal and duplicate writes', async () => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers(); let block = false;
  const f = await fixture({ write: async () => { if (block) { started.resolve(); await gate.promise; } } }); await f.ui.open(); await f.preset('a', 1);
  f.fail = 503; assert.equal(await f.ui.save(), false); assert.equal(f.ui.isDirty(), true);
  f.fail = 0; block = true; const saving = f.ui.save(); await started.promise;
  const duplicate = f.ui.save(); assert.equal(f.ui.close(), false); await f.outside(); assert.equal(f.ui.isOpen(), true);
  assert.equal(f.panel().querySelector('.project-colors-save').textContent, '保存中…'); assert.equal(f.panel().querySelector('.project-colors-cancel').disabled, true);
  gate.resolve(); assert.equal(await saving, true); assert.equal(await duplicate, true); assert.equal(f.writes.length, 2); assert.equal(f.h.session.editHistory.size, 1);
});

test('cached colors render immediately, deduplicate reads, and preserve edits made during background reads', async () => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers(); let block = false;
  const f = await fixture({ read: async () => { if (block) { started.resolve(); await gate.promise; } } }); await f.ui.refresh();
  block = true; const opening = f.ui.open(); await started.promise; assert.ok(f.row('a'));
  const refreshing = f.ui.refresh(); await f.preset('a', 2); const row = f.row('a');
  f.state = { ...f.state, revision: 'external', projects: f.state.projects.map(project => project.id === 'a' ? { ...project, color: PROJECT_COLOR_PRESETS[4] } : project) };
  gate.resolve(); await Promise.all([opening, refreshing]);
  assert.equal(f.reads, 2, 'opening and explicit refresh share one GET'); assert.equal(f.row('a'), row); assert.equal(f.row('a').querySelector('.project-color-swatch').value, PROJECT_COLOR_PRESETS[2]); assert.equal(f.ui.isDirty(), true);
  assert.equal(f.panel().querySelector('.project-colors-reload').hidden, false); assert.equal(f.panel().querySelector('.project-colors-save').disabled, true);
});

test('unchanged observed revisions skip reads, while failed revision reads remain retryable', async () => {
  let failRead = false;
  const f = await fixture({ read: async () => { if (failRead) throw new Error('offline'); } });
  await f.ui.refresh({ revision: 'one' }); await f.ui.refresh({ revision: 'one' }); assert.equal(f.reads, 1);
  failRead = true; await f.ui.refresh({ revision: 'two' }); failRead = false; await f.ui.refresh({ revision: 'two' }); assert.equal(f.reads, 3);
  assert.equal(await f.ui.save(), true, 'Ctrl S outside a color dialog remains successful');
});

test('a newer observation sharing an older GET remains eligible for a fresh read', async () => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers(); let block = true;
  const f = await fixture({ read: async () => { if (block) { started.resolve(); await gate.promise; } } });
  const first = f.ui.refresh({ revision: 'one' }); await started.promise; const second = f.ui.refresh({ revision: 'two' });
  gate.resolve(); await Promise.all([first, second]); assert.equal(f.reads, 1);
  block = false; await f.ui.refresh({ revision: 'two' }); assert.equal(f.reads, 2);
});

test('closing an initial loading panel prevents a late response from reopening it', async () => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const f = await fixture({ read: async () => { started.resolve(); await gate.promise; } }); const opening = f.ui.open(); await started.promise;
  const footer = f.panel().querySelector('.project-colors-actions'); assert.equal(footer.children[0].textContent, '取消'); assert.equal(footer.children[1].textContent, '载入中…');
  assert.equal(f.ui.close(), true); gate.resolve(); await opening; assert.equal(f.ui.isOpen(), false); assert.equal(f.panel(), null); assert.equal(f.writes.length, 0);
});

test('a denied save turns the panel read-only while preserving cancel and the draft', async () => {
  const f = await fixture(); await f.ui.open(); await f.preset('a', 1); f.fail = 403;
  assert.equal(await f.ui.save(), false); assert.equal(f.ui.isDirty(), true);
  assert.equal(f.panel().querySelector('.project-colors-save').disabled, true); assert.equal(f.row('a').querySelector('.project-color-swatch').disabled, true);
  assert.equal(f.panel().querySelector('.project-colors-cancel').disabled, false); assert.equal(await f.ui.save(), false); assert.equal(f.writes.length, 1);
  assert.equal(f.ui.close(), true);
});

test('a failed view-refresh hook cannot turn a committed save into failure or suppress its undo receipt', async () => {
  const h = await harness({ autoStart: false }), container = h.nodes.get('journal'), Node = container.constructor;
  const document = { documentElement:{lang:'en'}, createElementNS: (_,tag) => new Node(tag), createElement: tag => new Node(tag), get activeElement() { return h.activeElement; } }, saved = [], announcements = [];
  const baseline = initialState(); let calls = 0;
  const ui = createProjectColors({ document, container, t: key => key, announce: value => announcements.push(value),
    request: async (_url, options = {}) => {
      if (options.method !== 'POST') return baseline;
      const input = JSON.parse(options.body); calls++;
      return { ...baseline, revision: 'saved', undo_token: 'e'.repeat(64), projects: baseline.projects.map(project => project.id === 'a' ? { ...project, color: input.changes[0].color } : project) };
    },
    onSaved: async (_state, mutation) => saved.push(mutation), onColorsChanged: async () => { throw new Error('view unavailable'); },
  });
  await ui.open(); const panel = container.querySelector('.project-colors-panel'); await panel.querySelector('.project-color-swatch').click();
  await panel.querySelectorAll('.project-color-preset')[1].click(); await h.turn();
  assert.equal(await ui.save(), true); assert.equal(calls, 1); assert.equal(saved[0].undo_token, 'e'.repeat(64)); assert.equal(ui.isOpen(), false);
  assert.ok(announcements.includes('bubbleEditReadFailed')); assert.equal(ui.snapshot().revision, 'saved');
});

test('an icon choice pins only the icon, shares the color draft, and undo restores both before saving', async () => {
  const f = await fixture(); await f.ui.open('b');
  await f.row('b').querySelector('.project-color-swatch').click();
  const tabs = f.panel().querySelectorAll('.appearance-tab'); await tabs[1].click();
  const option = f.panel().querySelectorAll('.appearance-icon-option').find(node=>node.value==='code');
  await option.click(); await f.h.turn();
  assert.equal(f.ui.isDirty(), true); assert.equal(f.writes.length, 0);
  assert.equal(f.state.projects.find(project=>project.id==='b').manual,false,'an icon choice keeps color allocation unchanged');
  await tabs[0].click(); await f.panel().querySelectorAll('.project-color-preset')[3].click(); await f.h.turn();
  f.ui.undoDraft(); await f.h.turn();
  assert.equal(f.row('b').querySelector('.project-color-swatch').value, f.state.projects.find(project=>project.id==='b').color);
  await f.ui.save();
  assert.deepEqual(f.writes[0].icon_changes, [{project_id:'b',icon:'code'}]); assert.deepEqual(f.writes[0].changes, []);
  assert.equal(f.state.projects.find(project=>project.id==='b').iconManual, true);
});

test('the searchable icon grid has one tab stop and arrow navigation without selecting or persisting', async () => {
  const f = await fixture(); await f.ui.open(); await f.row('a').querySelector('.project-color-swatch').click();
  await f.panel().querySelectorAll('.appearance-tab')[1].click();
  const input = f.panel().querySelector('.appearance-icon-search'), options = f.panel().querySelectorAll('.appearance-icon-option');
  assert.ok(options.length >= 48); assert.equal(options.filter(node=>node.tabIndex===0).length, 1);
  input.value = '代码'; await input.dispatch('input');
  assert.deepEqual(options.filter(node=>!node.hidden).map(node=>node.value), ['code']);
  await options.find(node=>node.value==='code').click(); await f.h.turn(); f.ui.undoDraft(); await f.h.turn();
  assert.equal(options.filter(node=>!node.hidden&&node.tabIndex===0).length,1,'draft undo retains a visible tab entry under filtering');
  const textUndo = event(input,{key:'z',ctrlKey:true});
  await f.h.nodes.get('journal').querySelector('.project-colors-backdrop').dispatch('keydown',textUndo);
  assert.equal(Boolean(textUndo.defaultPrevented),false,'search text retains native undo');
  const tabs = f.panel().querySelectorAll('.appearance-tab');
  await tabs[1].dispatch('keydown',event(tabs[1],{key:'Home'})); assert.equal(tabs[0].attributes['aria-selected'],'true');
  await tabs[0].dispatch('keydown',event(tabs[0],{key:'End'})); assert.equal(tabs[1].attributes['aria-selected'],'true');
  const grid = f.panel().querySelector('.appearance-icon-grid');
  await grid.dispatch('keydown', event(options.find(node=>node.value==='code'), {key:'End'}));
  assert.equal(f.ui.isDirty(), false); assert.equal(f.writes.length, 0);
  input.value = 'no-such-icon'; await input.dispatch('input');
  assert.equal(f.panel().querySelector('.appearance-icon-empty').hidden, false);
});


test('a concurrent icon-only change protects the complete draft before a save is attempted', async () => {
  const f=await fixture(); await f.ui.open();await f.preset('a',2);
  f.state={...f.state,icon_revision:'new-icons',projects:f.state.projects.map(project=>project.id==='b'?{...project,icon:'code'}:project)};
  await f.ui.refresh({force:true});
  assert.equal(f.panel().querySelector('.project-colors-reload').hidden,false);
  assert.equal(f.panel().querySelector('.project-colors-save').disabled,true);
  assert.equal(f.row('a').querySelector('.project-color-swatch').value,PROJECT_COLOR_PRESETS[2]);assert.equal(f.writes.length,0);
});


test('the same project icon toggles the chooser even when pointerdown targets its SVG path', async () => {
  const f=await fixture();await f.ui.open();const trigger=f.row('a').querySelector('.project-color-swatch');
  await trigger.click();
  await f.h.nodes.get('journal').querySelector('.project-colors-backdrop').dispatch('pointerdown',event(trigger.querySelector('path')));
  await trigger.click();assert.equal(f.panel().querySelector('.project-colors-popover'),null);
});


test('scrolling a project out of view keeps its chooser within the viewport', async () => {
  const f=await fixture();await f.ui.open();const trigger=f.row('a').querySelector('.project-color-swatch');
  trigger.getBoundingClientRect=()=>({left:740,top:990,bottom:1030,width:40,height:40});
  await trigger.click();
  const popover=f.panel().querySelector('.project-colors-popover');assert.ok(parseFloat(popover.style.top)<=148);
});
