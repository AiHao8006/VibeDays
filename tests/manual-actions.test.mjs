import test from 'node:test';
import assert from 'node:assert/strict';
import { harness } from './helpers/web-app.mjs';
import { undoShortcutLabel } from '../web/bubble-actions.js';

const menu = f => f.nodes.get('journal').querySelector('.bubble-context-menu');
const editor = f => f.nodes.get('journal').querySelector('.bubble-editor');
const backdrop = f => f.nodes.get('journal').querySelector('.bubble-dialog-backdrop');
const writes = f => f.transports.filter(call => call.url === '/api/manual-records' && call.options.method === 'POST');
const event = (target, extra = {}) => ({ target, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {}, ...extra });
const projectButton = (f, id = 'a') => f.nodes.get('projects').children.find(node => node.dataset.projectId === id);
const allButton = f => f.nodes.get('projects').children.find(node => !node.dataset.projectId);
async function open(f, target, extra = {}) {
  await target.dispatch('contextmenu', event(target, { clientX: 1198, clientY: 398, ...extra }));
  return menu(f);
}
async function choose(f, action) {
  const item = menu(f)?.children.find(node => node.dataset.action === action);
  assert.ok(item, `the current menu offers ${action}`);
  await item.click();
}
async function cancel(f) { await editor(f).querySelector('.bubble-editor-buttons').children[0].click(); }
async function outside(f) { const target = backdrop(f); await target.dispatch('pointerdown', event(target)); }
const manualState = { revision: 'manual-seven', projects: [{ id: 'a', name: 'a' }, { id: 'b', name: 'b' }], viewOnly: false };
async function fixture(options = {}) {
  const { manualRead = manualState, manualWrite = async body => ({ status: 200, value: { ...body, revision: 'manual-eight' } }), extensionResponse = async () => null, ...rest } = options;
  return harness({ ...rest, extensionResponse: async (url, request) => {
    if (url !== '/api/manual-records') return extensionResponse(url, request);
    return request.method === 'POST' ? manualWrite(JSON.parse(request.body)) : { status: 200, value: typeof manualRead === 'function' ? await manualRead() : manualRead };
  } });
}

test('navigation and journal blank areas offer the correct creation scope', async () => {
  const f = await fixture();
  await open(f, allButton(f));
  assert.deepEqual(menu(f).children.map(node => node.dataset.action), ['create-diary', 'rename-project', 'project-colors']);
  await open(f, projectButton(f));
  assert.deepEqual(menu(f).children.map(node => node.dataset.action), ['create-diary', 'rename-project', 'merge-project', 'project-colors', 'delete-project']);
  await choose(f, 'create-diary');
  assert.equal(editor(f).querySelector('.manual-diary-project').value, 'a');
  await cancel(f);
  await f.session.showProject('a');
  const blank = f.nodes.get('journal');
  await open(f, blank);
  assert.deepEqual(menu(f).children.map(node => node.dataset.action), ['create-diary', 'rename-project', 'project-colors'], 'blank journal space remains global in a project history');
  assert.equal(writes(f).length, 0);
});

test('menu dividers separate project, appearance, diary and delete actions without reordering them', async () => {
  const f = await fixture({ uiLanguage: 'en' });
  const starts = () => menu(f).children.filter(node => node.className.split(' ').includes('context-group-start')).map(node => node.dataset.action);
  await open(f, projectButton(f));
  assert.deepEqual(menu(f).children.map(node => node.dataset.action), ['create-diary', 'rename-project', 'merge-project', 'project-colors', 'delete-project']);
  assert.deepEqual(starts(), ['delete-project']);
  await open(f, allButton(f));
  assert.deepEqual(starts(), [], 'a single kind of action needs no divider');
  const bubble = f.nodes.get('bubbles').querySelectorAll('.bubble').find(node => node.dataset.projectId === 'a');
  await open(f, bubble);
  const actions = menu(f).children.map(node => node.dataset.action);
  assert.deepEqual(actions.slice(0, 4), ['create-diary', 'rename-project', 'merge-project', 'project-colors']);
  assert.deepEqual(starts(), ['copy-index', 'delete-diary']);
  assert.ok(menu(f).children.find(node => node.dataset.action === 'delete-diary').className.split(' ').includes('context-delete'));
  await open(f, f.nodes.get('journal'));
  assert.deepEqual(menu(f).children.map(node => node.dataset.action), ['create-diary', 'rename-project', 'project-colors', 'visual-scheme', 'interface-language']);
  assert.deepEqual(starts(), ['visual-scheme']);
  assert.equal(writes(f).length, 0);
});

test('merge leads from its sentence to the destination choice, then names the undo key', async () => {
  for (const uiLanguage of ['en', 'zh']) {
    const f = await fixture({ uiLanguage }); await open(f, projectButton(f)); await choose(f, 'merge-project');
    const panel = editor(f), classes = panel.children.map(node => node.className.split(' ')[0]);
    const source = classes.indexOf('manual-merge-source');
    assert.deepEqual(classes.slice(source, source + 3), ['manual-merge-source', 'project-picker', 'manual-merge-help']);
    const undo = undoShortcutLabel(globalThis.navigator);
    assert.equal(panel.querySelector('.manual-merge-help').textContent, uiLanguage === 'en' ? `Move all diary days into the destination project and keep only its name. ${undo} undoes the merge.` : `将所有日期的日记归入目标项目，仅保留目标项目名称。可通过 ${undo} 撤销。`);
    await cancel(f); assert.equal(writes(f).length, 0);
  }
  assert.equal(undoShortcutLabel({ platform: 'MacIntel' }), '⌘Z');
  assert.equal(undoShortcutLabel({ userAgentData: { platform: 'macOS' } }), '⌘Z');
  assert.equal(undoShortcutLabel({ platform: 'iPad' }), '⌘Z');
  assert.equal(undoShortcutLabel({ platform: 'Win32' }), 'Ctrl+Z');
  assert.equal(undoShortcutLabel({ platform: 'Linux x86_64' }), 'Ctrl+Z');
  assert.equal(undoShortcutLabel(undefined), 'Ctrl+Z');
});

test('a notice from an earlier action never stays over a newly opened dialog', async () => {
  const f = await fixture({ uiLanguage: 'en' });
  await open(f, projectButton(f)); await choose(f, 'rename-project');
  editor(f).querySelector('.manual-project-name').value = 'Renamed';
  await editor(f).querySelector('.bubble-save').click(); await f.turn();
  const toast = f.nodes.get('journal').querySelector('.edit-toast');
  assert.ok(toast); assert.equal(toast.hidden, false); assert.equal(toast.textContent, 'Project renamed');
  await open(f, projectButton(f)); await choose(f, 'merge-project');
  assert.equal(toast.hidden, true, 'opening a dialog clears the earlier notice');
  await cancel(f);
});

test('homonym suffixes render in project navigation and the merge picker while rename edits the base name', async () => {
  const projects = [{ id: 'a', name: 'Lab' }, { id: 'b', name: 'Lab (2)', base_name: 'Lab' }];
  const byId = new Map(projects.map(project => [project.id, project]));
  const f = await fixture({
    manualRead: { ...manualState, projects },
    responseTransform(value) {
      return { ...value, projects: value.projects?.map(project => ({ ...project, ...byId.get(project.id) })), days: value.days?.map(day => ({ ...day, projects: day.projects.map(project => ({ ...project, project_name: byId.get(project.project_id).name })) })) };
    },
  });
  const first = projectButton(f, 'a'), second = projectButton(f, 'b');
  assert.equal(first.title, 'Lab');
  assert.equal(second.title, 'Lab (2)');
  await open(f, first); await choose(f, 'merge-project');
  const picker = editor(f).querySelector('.manual-diary-project');
  assert.deepEqual(picker.options.map(option => [option.value, option.attributes['aria-label']]), [['b', 'Lab (2)']]);
  await cancel(f);
  await open(f, second); await choose(f, 'rename-project');
  assert.equal(editor(f).querySelector('.manual-diary-project').title, 'Lab (2)');
  assert.equal(editor(f).querySelector('.manual-project-name').value, 'Lab');
  await editor(f).querySelector('.bubble-save').click();
  assert.equal(writes(f).length, 1);
  assert.equal(JSON.parse(writes(f)[0].options.body).name, 'Lab', 'saving the prefilled rename never promotes its display number into the business name');
});

test('warm project choices and diary colors are usable before the revision request returns, with New project first', async () => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const f = await fixture({ manualRead: async () => { started.resolve(); await gate.promise; return manualState; }, extensionResponse: async url => url === '/api/project-appearance' ? { status: 200, value: { revision: 'colors-one', projects: [{ id: 'a', name: 'a', color: '#b03d56', manual: true }, { id: 'b', name: 'b', color: '#227766', manual: true }], viewOnly: false } } : null });
  await open(f, allButton(f)); const opening = choose(f, 'create-diary'); await started.promise;
  const panel = editor(f), control = panel.querySelector('.manual-diary-project');
  const firstOption = control.options[0];
  assert.deepEqual(control.options.map(option => option.value), ['__aidiary_new_project__', 'a', 'b']);
  assert.equal(control.value, ''); assert.equal(panel.querySelector('.bubble-save').disabled, true);
  for (const id of ['a', 'b']) assert.equal(control.options.find(option => option.value === id).querySelector('.project-picker-swatch').style.backgroundColor, projectButton(f, id).style['--project-color']);
  await control.click(); assert.equal(control.attributes['aria-expanded'], 'true');
  await control.options[0].click(); panel.querySelector('.manual-project-name').value = 'Typed during loading'; panel.querySelector('.manual-diary-summary').value = 'A retained draft';
  gate.resolve(); await opening;
  assert.equal(control.options[0], firstOption, 'an unchanged catalog does not rebuild every project option');
  assert.equal(control.options[0].textContent, '新建项目'); assert.equal(control.value, '__aidiary_new_project__');
  assert.equal(panel.querySelector('.manual-project-name').value, 'Typed during loading'); assert.equal(panel.querySelector('.manual-diary-summary').value, 'A retained draft');
});

test('outside gestures and Escape return through the picker before closing an unchanged dialog', async () => {
  for (const action of ['create-diary', 'rename-project']) {
    const f = await fixture(); await open(f, allButton(f)); await choose(f, action);
    const panel = editor(f), control = panel.querySelector('.manual-diary-project');
    await control.click(); assert.equal(control.attributes['aria-expanded'], 'true');
    await outside(f); assert.equal(editor(f), panel); assert.equal(control.attributes['aria-expanded'], 'false');
    await control.click(); await control.options.find(option => option.value === 'b').click();
    await outside(f); assert.equal(editor(f), null, 'selecting an existing project alone does not change content');
    await open(f, allButton(f)); await choose(f, action);
    const next = editor(f), picker = next.querySelector('.manual-diary-project');
    await picker.click(); await f.documentEvent('keydown', event(picker, { key: 'Escape' }));
    assert.equal(editor(f), next); assert.equal(picker.attributes['aria-expanded'], 'false');
    await f.documentEvent('keydown', event(picker, { key: 'Escape' })); assert.equal(editor(f), null);
    assert.equal(writes(f).length, 0);
  }
});

test('substantive diary changes protect the draft until every current value is restored', async () => {
  const f = await fixture(); await open(f, allButton(f)); await choose(f, 'create-diary');
  const panel = editor(f), control = panel.querySelector('.manual-diary-project'), date = panel.querySelector('.manual-diary-date'), summary = panel.querySelector('.manual-diary-summary'), name = panel.querySelector('.manual-project-name');
  summary.value = 'A draft'; await outside(f); assert.equal(editor(f), panel);
  await f.documentEvent('keydown', event(summary, { key: 'Escape' })); assert.equal(editor(f), panel);
  await control.click(); await outside(f); assert.equal(control.attributes['aria-expanded'], 'false'); assert.equal(editor(f), panel);
  summary.value = ''; date.value = '2026-10-10'; await outside(f); assert.equal(editor(f), panel);
  date.value = '2026-10-11'; control.value = control.options[0].value; await control.dispatch('change'); name.value = 'New project';
  await outside(f); assert.equal(editor(f), panel);
  name.value = '  '; await outside(f); assert.equal(editor(f), null, 'whitespace alone is not a valid new project name');
  assert.equal(writes(f).length, 0);
});

test('diary and project deletion confirmations return outside before a delayed read without deleting', async () => {
  for (const action of ['delete-diary', 'delete-project']) {
    const gate = Promise.withResolvers(), started = Promise.withResolvers();
    const f = await fixture({ manualRead: async () => { started.resolve(); await gate.promise; return manualState; } });
    await open(f, action === 'delete-diary' ? f.nodes.get('bubbles').querySelector('.bubble') : projectButton(f));
    const opening = choose(f, action); await started.promise;
    const panel = editor(f), confirm = panel.querySelector('.bubble-delete');
    assert.equal(confirm.textContent, '载入中…'); assert.equal(panel.classList.contains('settings-dialog'), true);
    await outside(f); assert.equal(editor(f), null); const focus = f.activeElement;
    gate.resolve(); await opening;
    assert.equal(editor(f), null); assert.equal(f.activeElement, focus); assert.equal(writes(f).length, 0);
    await open(f, action === 'delete-diary' ? f.nodes.get('bubbles').querySelector('.bubble') : projectButton(f)); await choose(f, action);
    await f.documentEvent('keydown', event(editor(f), { key: 'Escape' })); assert.equal(editor(f), null); assert.equal(writes(f).length, 0);
  }
});

test('rename dirty tracking uses the selected project name and explicit Cancel discards changes', async () => {
  const f = await fixture(); await open(f, projectButton(f)); await choose(f, 'rename-project');
  const panel = editor(f), name = panel.querySelector('.manual-project-name'), control = panel.querySelector('.manual-diary-project');
  name.value = 'Changed a'; await outside(f); assert.equal(editor(f), panel);
  name.value = ' a '; await outside(f); assert.equal(editor(f), null);
  await open(f, projectButton(f)); await choose(f, 'rename-project');
  const next = editor(f), nextControl = next.querySelector('.manual-diary-project'), nextName = next.querySelector('.manual-project-name');
  nextControl.value = 'b'; await nextControl.dispatch('change'); nextName.value = 'Changed b';
  await f.documentEvent('keydown', event(nextName, { key: 'Escape' })); assert.equal(editor(f), next);
  await cancel(f); assert.equal(editor(f), null); assert.equal(writes(f).length, 0);
});

test('creation and rename share a pending catalog request across canceled dialogs', async () => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers(); let reads = 0;
  const f = await fixture({ manualRead: async () => { reads++; started.resolve(); await gate.promise; return manualState; } });
  await open(f, allButton(f)); const first = choose(f, 'create-diary'); await started.promise; await cancel(f);
  await open(f, projectButton(f)); const second = choose(f, 'rename-project'); await f.turn();
  const panel = editor(f); assert.equal(reads, 1); panel.querySelector('.manual-project-name').value = 'Draft during shared load';
  gate.resolve(); await Promise.all([first, second]);
  assert.equal(reads, 1); assert.equal(editor(f), panel); assert.equal(panel.querySelector('.manual-project-name').value, 'Draft during shared load');
});

test('successful snapshots make subsequent dialogs immediately saveable while validation preserves the draft', async () => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers(); let reads = 0;
  const f = await fixture({ manualRead: async () => { if (++reads === 2) { started.resolve(); await gate.promise; } return { ...manualState, projects: [{ id: 'a', name: reads === 1 ? 'a' : 'Remote a' }, { id: 'b', name: 'b' }] }; } });
  await open(f, allButton(f)); await choose(f, 'create-diary'); await cancel(f);
  await open(f, projectButton(f)); const opening = choose(f, 'rename-project'); await started.promise;
  const panel = editor(f), name = panel.querySelector('.manual-project-name'), save = panel.querySelector('.bubble-save');
  assert.equal(save.disabled, false); assert.equal(save.textContent, '保存'); name.value = 'Keep my current draft';
  gate.resolve(); await opening;
  assert.equal(name.value, 'Keep my current draft'); assert.equal(save.disabled, false);
  await save.click(); assert.equal(writes(f).length, 1); assert.equal(editor(f), null);
});

test('cached revisions may be submitted before background validation completes without duplicate reads', async () => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers(); let reads = 0;
  const f = await fixture({ manualRead: async () => { if (++reads === 2) { started.resolve(); await gate.promise; } return manualState; } });
  await open(f, allButton(f)); await choose(f, 'create-diary'); await cancel(f);
  await open(f, projectButton(f)); const opening = choose(f, 'rename-project'); await started.promise;
  const panel = editor(f); panel.querySelector('.manual-project-name').value = 'Save before slow validation';
  await panel.querySelector('.bubble-save').click(); assert.equal(editor(f), null); assert.equal(writes(f).length, 1);
  gate.resolve(); await opening; assert.equal(reads, 2, 'a closed dialog never re-fetches after its obsolete read finishes');
});

test('timeline revisions invalidate manual snapshots and replace an obsolete in-flight catalog', async () => {
  const firstGate = Promise.withResolvers(), secondGate = Promise.withResolvers(), firstStarted = Promise.withResolvers(), secondStarted = Promise.withResolvers(); let reads = 0;
  const f = await fixture({ manualRead: async () => {
    reads++;
    if (reads === 1) { firstStarted.resolve(); await firstGate.promise; return manualState; }
    secondStarted.resolve(); await secondGate.promise;
    return { ...manualState, revision: 'manual-current', projects: [{ id: 'a', name: 'Current a' }, { id: 'c', name: 'Current c' }] };
  } });
  await open(f, projectButton(f)); const opening = choose(f, 'rename-project'); await firstStarted.promise;
  const panel = editor(f), name = panel.querySelector('.manual-project-name'); name.value = 'A retained draft';
  f.status = { state: 'idle', timeline_revision: 'two', source_epoch: 'four' }; f.publication = { revision: 'two', epoch: 'four' };
  await f.session.poll(true); firstGate.resolve(); await secondStarted.promise;
  assert.equal(panel.querySelector('.bubble-save').disabled, true, 'an obsolete revision cannot unlock the first save');
  secondGate.resolve(); await opening;
  assert.equal(reads, 2); assert.equal(name.value, 'A retained draft');
  assert.deepEqual(panel.querySelector('.manual-diary-project').options.map(option => option.value), ['a', 'c']);
  await panel.querySelector('.bubble-save').click(); assert.equal(JSON.parse(writes(f)[0].options.body).revision, 'manual-current');
});

test('both rename entry paths use the same colored picker and a scoped rename can switch its target', async () => {
  const f = await fixture(); await open(f, projectButton(f, 'a')); await choose(f, 'rename-project');
  const panel = editor(f), picker = panel.querySelector('.manual-diary-project');
  assert.equal(picker.attributes.role, 'combobox'); assert.equal(picker.value, 'a');
  assert.deepEqual(picker.options.map(option => option.value), ['a', 'b']);
  await picker.click(); await picker.dispatch('keydown', event(picker, { key: 'End' })); await picker.dispatch('keydown', event(picker, { key: 'Enter' }));
  assert.equal(picker.value, 'b'); assert.equal(panel.querySelector('.manual-project-name').value, 'b');
  panel.querySelector('.manual-project-name').value = 'Changed b from an a entry'; await panel.querySelector('.bubble-save').click();
  assert.equal(JSON.parse(writes(f)[0].options.body).project_id, 'b');
  await open(f, allButton(f)); await choose(f, 'rename-project');
  const global = editor(f).querySelector('.manual-diary-project'); assert.equal(global.value, ''); assert.equal(editor(f).querySelector('.manual-project-name').value, '');
  await global.click(); await global.dispatch('keydown', event(global, { key: 'Escape' }));
  assert.equal(global.attributes['aria-expanded'], 'false'); assert.ok(editor(f), 'Escape closes the chooser before the dialog');
});

test('a background catalog refill preserves the project currently highlighted by the keyboard', async () => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const f = await fixture({ manualRead: async () => { started.resolve(); await gate.promise; return { ...manualState, projects: [{ id: 'b', name: 'Renamed b' }, { id: 'a', name: 'a' }, { id: 'c', name: 'c' }] }; } });
  await open(f, projectButton(f)); const opening = choose(f, 'create-diary'); await started.promise;
  const control = editor(f).querySelector('.manual-diary-project'); await control.click();
  await control.dispatch('keydown', event(control, { key: 'End' }));
  gate.resolve(); await opening;
  assert.equal(control.options.find(option => option.id === control.attributes['aria-activedescendant']).value, 'b');
  await control.dispatch('keydown', event(control, { key: 'Enter' })); assert.equal(control.value, 'b');
  assert.equal(control.querySelector('.project-picker-name').textContent, 'Renamed b');
});

test('bubble and project-list merge dialogs keep their source fixed and exclude it from the colored target picker in both layouts and languages', async () => {
  for (const uiLanguage of ['en', 'zh']) for (const windowWidth of [1200, 390]) for (const surface of ['bubble', 'project']) {
    const f = await fixture({ uiLanguage, windowWidth, viewportWidth: windowWidth === 390 ? 292 : 800 });
    const source = surface === 'bubble' ? f.nodes.get('bubbles').querySelectorAll('.bubble').find(node => node.dataset.projectId === 'a') : projectButton(f, 'a');
    await open(f, source);
    const merge = menu(f).children.find(node => node.dataset.action === 'merge-project');
    assert.equal(merge.textContent, uiLanguage === 'en' ? 'Merge project' : '合并项目');
    await choose(f, 'merge-project');
    const panel = editor(f), picker = panel.querySelector('.manual-diary-project');
    assert.equal(panel.attributes['aria-label'], uiLanguage === 'en' ? 'Merge project' : '合并项目');
    assert.equal(panel.querySelector('.manual-merge-source').textContent, uiLanguage === 'en' ? 'Merge “a” into:' : '将“a”合并到：');
    assert.equal(panel.querySelector('.manual-project-name'), null, 'the right-clicked source cannot be changed through an editable name');
    assert.equal(picker.value, ''); assert.deepEqual(picker.options.map(option => option.value), ['b']);
    assert.equal(picker.options[0].querySelector('.project-picker-swatch').style.backgroundColor, projectButton(f, 'b').style['--project-color']);
    assert.equal(panel.querySelector('.bubble-save').textContent, uiLanguage === 'en' ? 'Merge' : '确认合并');
    await picker.click(); await picker.dispatch('keydown', event(picker, { key: 'End' })); await picker.dispatch('keydown', event(picker, { key: 'Enter' }));
    assert.equal(picker.value, 'b'); assert.equal(panel.querySelector('.manual-merge-source').textContent, uiLanguage === 'en' ? 'Merge “a” into:' : '将“a”合并到：');
    await cancel(f); assert.equal(editor(f), null); assert.equal(writes(f).length, 0);
  }
});

test('merge outside gestures and Escape dismiss the chooser before the dialog without writing', async () => {
  for (const gesture of ['outside', 'Escape']) {
    const f = await fixture(); await open(f, projectButton(f)); await choose(f, 'merge-project');
    const panel = editor(f), picker = panel.querySelector('.manual-diary-project');
    await picker.click(); assert.equal(picker.attributes['aria-expanded'], 'true');
    const back = () => gesture === 'outside' ? outside(f) : f.documentEvent('keydown', event(picker, { key: 'Escape' }));
    await back(); assert.equal(editor(f), panel); assert.equal(picker.attributes['aria-expanded'], 'false');
    await back(); assert.equal(editor(f), null); assert.equal(writes(f).length, 0);
  }
});

test('merge target search is localized and limited to the merge chooser', async () => {
  for (const uiLanguage of ['en', 'zh']) for (const windowWidth of [1200, 390]) {
    const f = await fixture({ uiLanguage, windowWidth, viewportWidth: windowWidth === 390 ? 292 : 800 });
    for (const action of ['create-diary', 'rename-project']) {
      await open(f, projectButton(f)); await choose(f, action);
      assert.equal(editor(f).querySelector('.project-picker-search'), null); await cancel(f);
    }
    await open(f, projectButton(f)); await choose(f, 'merge-project');
    const panel = editor(f), picker = panel.querySelector('.manual-diary-project'), search = panel.querySelector('.project-picker-search');
    assert.equal(search.placeholder, uiLanguage === 'en' ? 'Search projects' : '搜索项目');
    assert.equal(search.attributes['aria-label'], search.placeholder); assert.equal(search.hidden, true);
    await picker.click(); assert.equal(search.hidden, false); assert.equal(f.activeElement, search);
    search.value = ' no such project '; await search.dispatch('input', event(search));
    assert.equal(picker.options.filter(option => !option.hidden).length, 0);
    assert.equal(panel.querySelector('.project-picker-empty').hidden, false);
    assert.equal(panel.querySelector('.project-picker-empty').textContent, uiLanguage === 'en' ? 'No matching projects' : '没有匹配的项目');
    await search.dispatch('keydown', event(search, { key: 'Enter' })); assert.equal(picker.value, ''); assert.equal(writes(f).length, 0);
    await search.dispatch('keydown', event(search, { key: 'Escape' })); assert.equal(picker.attributes['aria-expanded'], 'false'); assert.equal(f.activeElement, picker); assert.equal(editor(f), panel);
    await f.documentEvent('keydown', event(picker, { key: 'Escape' })); assert.equal(editor(f), null); assert.equal(writes(f).length, 0);
  }
});

test('search finds a distant project by trimmed case-insensitive substring without losing the selected destination', async () => {
  const projects = [{ id: 'a', name: 'Source project' }, ...Array.from({ length: 250 }, (_, index) => ({ id: 'choice-' + index, name: index === 249 ? 'Archive — Deep TARGET 项目' : 'Ordinary project ' + index }))];
  const f = await fixture({ manualRead: { ...manualState, projects } });
  await open(f, projectButton(f)); await choose(f, 'merge-project');
  const panel = editor(f), picker = panel.querySelector('.manual-diary-project'), search = panel.querySelector('.project-picker-search');
  assert.equal(picker.options.length, 250); assert.equal(picker.options.some(option => option.value === 'a'), false);
  await picker.click(); search.value = '  deep target  '; await search.dispatch('input', event(search));
  assert.deepEqual(picker.options.filter(option => !option.hidden).map(option => option.value), ['choice-249']);
  await search.dispatch('keydown', event(search, { key: 'Enter' })); assert.equal(picker.value, 'choice-249'); assert.equal(writes(f).length, 0);
  await picker.click(); assert.equal(search.value, ''); assert.equal(picker.value, 'choice-249');
  search.value = 'no match'; await search.dispatch('input', event(search)); assert.equal(picker.value, 'choice-249'); assert.equal(panel.querySelector('.project-picker-empty').hidden, false);
  search.value = '项目'; await search.dispatch('input', event(search)); assert.deepEqual(picker.options.filter(option => !option.hidden).map(option => option.value), ['choice-249']);
  await search.dispatch('keydown', event(search, { key: 'Escape' })); await panel.querySelector('.bubble-save').click();
  assert.deepEqual(JSON.parse(writes(f)[0].options.body), { action: 'merge-project', revision: 'manual-seven', project_id: 'a', target_id: 'choice-249' });
});

test('merge search keeps IME and native text shortcuts while arrows and Enter choose only filtered projects', async () => {
  const f = await fixture({ manualRead: { ...manualState, projects: [{ id: 'a', name: 'Source' }, { id: 'b', name: '研究 Beta' }, { id: 'c', name: '研究 Gamma' }, { id: 'd', name: 'Other project' }] } });
  await open(f, projectButton(f)); await choose(f, 'merge-project');
  const panel = editor(f), picker = panel.querySelector('.manual-diary-project'), search = panel.querySelector('.project-picker-search');
  await picker.click(); await search.dispatch('compositionstart'); search.value = '研究'; await search.dispatch('input', event(search, { isComposing: true }));
  await search.dispatch('keydown', event(search, { key: 'Enter' })); assert.equal(picker.value, ''); assert.equal(picker.attributes['aria-expanded'], 'true');
  await search.dispatch('compositionend'); assert.deepEqual(picker.options.filter(option => !option.hidden).map(option => option.value), ['b', 'c']);
  for (const extra of [{ key: 'Home' }, { key: 'End' }, { key: 'ArrowLeft' }, { key: 'ArrowRight' }, { key: 'a', ctrlKey: true }, { key: 'z', ctrlKey: true }, { key: 'ArrowDown', shiftKey: true }]) {
    let prevented = false; await search.dispatch('keydown', event(search, { ...extra, preventDefault() { prevented = true; } })); assert.equal(prevented, false);
  }
  await search.dispatch('keydown', event(search, { key: 'ArrowDown' })); assert.equal(picker.options.find(option => option.id === search.attributes['aria-activedescendant']).value, 'c');
  await search.dispatch('keydown', event(search, { key: 'ArrowUp' })); assert.equal(picker.options.find(option => option.id === search.attributes['aria-activedescendant']).value, 'b');
  await search.dispatch('keydown', event(search, { key: 'Enter' })); assert.equal(picker.value, 'b'); assert.equal(f.activeElement, picker); assert.equal(writes(f).length, 0);
  await cancel(f);
});

test('a background merge catalog refill keeps the native search field, query and filtered keyboard choice', async () => {
  const started = Promise.withResolvers(), gate = Promise.withResolvers();
  const f = await fixture({ manualRead: async () => { started.resolve(); await gate.promise; return { ...manualState, projects: [{ id: 'a', name: 'a' }, { id: 'c', name: 'Other project' }, { id: 'b', name: 'Beta latest' }] }; } });
  await open(f, projectButton(f)); const opening = choose(f, 'merge-project'); await started.promise;
  const panel = editor(f), picker = panel.querySelector('.manual-diary-project'), search = panel.querySelector('.project-picker-search');
  await picker.click(); search.value = 'b'; await search.dispatch('input', event(search));
  gate.resolve(); await opening;
  assert.equal(panel.querySelector('.project-picker-search'), search); assert.equal(f.activeElement, search); assert.equal(search.value, 'b');
  assert.deepEqual(picker.options.filter(option => !option.hidden).map(option => option.value), ['b']);
  await search.dispatch('keydown', event(search, { key: 'Enter' })); assert.equal(picker.value, 'b'); assert.equal(picker.querySelector('.project-picker-name').textContent, 'Beta latest');
  await cancel(f); assert.equal(writes(f).length, 0);
});

test('merge confirmation requires a destination, writes the fixed source and selected target once, and supports Ctrl Z', async () => {
  const f = await fixture({
    manualWrite: async body => ({ status: 200, value: { ...body, revision: 'manual-eight', undo_token: 'merge-undo-capability' } }),
    extensionResponse: async (url, request) => url === '/api/undo' ? { status: 200, value: { type: 'manual-records', operation: 'merge-project', project_id: 'a' } } : null,
  });
  await open(f, projectButton(f)); await choose(f, 'merge-project');
  const panel = editor(f), picker = panel.querySelector('.manual-diary-project'), save = panel.querySelector('.bubble-save');
  await save.click(); assert.equal(writes(f).length, 0); assert.equal(editor(f), panel); assert.equal(f.activeElement, picker);
  assert.match(panel.querySelector('.bubble-editor-state').textContent, /目标项目/);
  await picker.click(); await picker.options.find(option => option.value === 'b').click();
  await save.click(); assert.equal(editor(f), null); assert.equal(writes(f).length, 1);
  assert.deepEqual(JSON.parse(writes(f)[0].options.body), { action: 'merge-project', revision: 'manual-seven', project_id: 'a', target_id: 'b' });
  assert.equal(f.nodes.get('announcement').textContent, '项目已合并'); assert.equal(f.session.editHistory.size, 1);
  await f.documentEvent('keydown', event(projectButton(f, 'b'), { key: 'z', ctrlKey: true }));
  const undo = f.transports.filter(call => call.url === '/api/undo');
  assert.equal(undo.length, 1); assert.deepEqual(JSON.parse(undo[0].options.body), { token: 'merge-undo-capability' });
  assert.equal(f.session.editHistory.size, 0); assert.equal(f.nodes.get('announcement').textContent, '已撤销');
});

test('a conflicting merge retains its selected destination until explicit reload and then uses the fresh revision', async () => {
  let reads = 0, attempts = 0;
  const f = await fixture({ manualRead: () => ({ ...manualState, revision: ++reads === 1 ? 'manual-seven' : 'manual-current' }), manualWrite: async body => ++attempts === 1 ? { status: 409, value: { error: 'MANUAL_RECORDS_CONFLICT' } } : { status: 200, value: { ...body, revision: 'manual-next', undo_token: 'merge-after-conflict' } } });
  await open(f, projectButton(f)); await choose(f, 'merge-project');
  const panel = editor(f), picker = panel.querySelector('.manual-diary-project'), save = panel.querySelector('.bubble-save');
  await picker.click(); await picker.options.find(option => option.value === 'b').click(); await save.click();
  assert.equal(editor(f), panel); assert.equal(picker.value, 'b'); assert.equal(save.disabled, true); assert.equal(f.session.editHistory.size, 0);
  await panel.querySelector('.manual-reload').click(); assert.equal(picker.value, ''); assert.equal(save.disabled, false);
  assert.deepEqual(picker.options.map(option => option.value), ['b']);
  await picker.click(); await picker.options.find(option => option.value === 'b').click(); await save.click();
  assert.equal(editor(f), null); assert.equal(writes(f).length, 2); assert.equal(f.session.editHistory.size, 1);
  assert.deepEqual(JSON.parse(writes(f)[1].options.body), { action: 'merge-project', revision: 'manual-current', project_id: 'a', target_id: 'b' });
});

const originalProjects = [
  { source_id: 'codex-dev', project_id: 'native-a', name: 'Lab-Windows' },
  { source_id: 'codex-dev', project_id: 'native-b', name: 'Lab-Windows-2' },
];
const sourceCatalog = { ...manualState, projects: [{ id: 'a', name: 'Lab', original_projects: originalProjects }, { id: 'b', name: 'Other' }] };
const withOriginalProjects = value => ({
  ...value, projects: value.projects?.map(project => project.id === 'a' ? { ...project, ...sourceCatalog.projects[0] } : project),
});

test('project source inspector removes only the selected source member and records the undo token', async () => {
  const f = await fixture({
    responseTransform: withOriginalProjects,
    manualRead: sourceCatalog,
    manualWrite: async () => ({ status: 200, value: { project_id: 'a', detached_project_id: 'b', undo_token: 'detach-source-token' } }),
    extensionResponse: async url => url === '/api/undo' ? { status: 200, value: { type: 'manual-records', project_id: 'a' } } : null,
  });
  await open(f, projectButton(f, 'b'));
  assert.ok(!menu(f).children.some(item => item.dataset.action === 'view-project-sources'));
  await open(f, projectButton(f, 'a')); await choose(f, 'view-project-sources');
  const panel = editor(f), rows = panel.querySelectorAll('.project-source-row');
  assert.equal(panel.attributes['aria-label'], '查看来源');
  assert.deepEqual(rows.map(row => row.querySelector('.project-source-name').textContent), ['Lab-Windows', 'Lab-Windows-2']);
  const selected = rows[1].querySelector('.project-source-remove');
  assert.equal(selected.attributes['aria-label'], '将 Lab-Windows-2 移出此项目');
  await selected.click();
  assert.equal(editor(f), null);
  assert.deepEqual(JSON.parse(writes(f)[0].options.body), { action: 'detach-project-source', revision: 'manual-seven', project_id: 'a', source_id: 'codex-dev', source_project_id: 'native-b' });
  assert.equal(f.nodes.get('announcement').textContent, '已移出来源');
  await f.documentEvent('keydown', event(projectButton(f, 'a'), { key: 'z', ctrlKey: true }));
  const undo = f.transports.filter(call => call.url === '/api/undo');
  assert.deepEqual(undo.map(call => JSON.parse(call.options.body)), [{ token: 'detach-source-token' }]);
});

test('original project source hints stay separate from names and the detach identity payload', async () => {
  const originals = originalProjects.map((source,index) => ({...source,name:'Lab',...(index ? {display_name:'Lab (2)'} : {}),source_label:`win-codex-${index+1}`}));
  const catalog = {...sourceCatalog,projects:[{...sourceCatalog.projects[0],original_projects:originals},sourceCatalog.projects[1]]};
  const f=await fixture({manualRead:catalog,responseTransform:value=>({...value,projects:value.projects?.map(project=>project.id==='a'?{...project,...catalog.projects[0]}:project)})});
  await open(f,projectButton(f,'a'));await choose(f,'view-project-sources');
  const rows=editor(f).querySelectorAll('.project-source-row');
  assert.deepEqual(rows.map(row=>row.querySelector('.project-source-name').textContent),['Lab','Lab (2)']);
  assert.deepEqual(rows.map(row=>row.querySelector('.project-source-origin').textContent),['win-codex-1','win-codex-2']);
  const remove=rows[1].querySelector('.project-source-remove');
  assert.equal(remove.attributes['aria-label'],'将 Lab (2)（win-codex-2） 移出此项目');
  await remove.click();
  assert.deepEqual(JSON.parse(writes(f)[0].options.body),{action:'detach-project-source',revision:'manual-seven',project_id:'a',source_id:'codex-dev',source_project_id:'native-b'});
  assert.deepEqual(originals.map(source=>source.name),['Lab','Lab']);
});

test('English source rows use English punctuation in their removal labels', async () => {
  const originals = originalProjects.map((source,index) => ({...source,name:'Lab',...(index ? {display_name:'Lab (2)'} : {}),source_label:`win-codex-${index+1}`}));
  const catalog = {...sourceCatalog,projects:[{...sourceCatalog.projects[0],original_projects:originals},sourceCatalog.projects[1]]};
  const f=await fixture({uiLanguage:'en',manualRead:catalog,responseTransform:value=>({...value,projects:value.projects?.map(project=>project.id==='a'?{...project,...catalog.projects[0]}:project)})});
  await open(f,projectButton(f,'a'));await choose(f,'view-project-sources');
  const rows=editor(f).querySelectorAll('.project-source-row');
  assert.deepEqual(rows.map(row=>row.querySelector('.project-source-name').textContent),['Lab','Lab (2)']);
  assert.equal(rows[1].querySelector('.project-source-remove').attributes['aria-label'],'Remove Lab (2) (win-codex-2) from this project');
  assert.ok(rows.every(row=>!row.textContent.includes('（')),'no full-width punctuation in the English interface');
});

test('a viewer can inspect a merged project without any source write controls', async () => {
  const f = await fixture({ responseTransform: withOriginalProjects, initialStatus: { state: 'idle', view_only: true, timeline_revision: 'one', source_epoch: 'four' } });
  await open(f, projectButton(f, 'a'));
  assert.deepEqual(menu(f).children.map(item => item.dataset.action), ['view-project-sources']);
  await choose(f, 'view-project-sources');
  assert.equal(editor(f).attributes['aria-label'], '查看来源');
  assert.equal(editor(f).querySelectorAll('.project-source-row').length, 2);
  assert.equal(editor(f).querySelector('.project-source-remove'), null);
  assert.equal(f.transports.filter(call => call.url === '/api/manual-records').length, 0);
});

test('a conflicted source removal requires a fresh list before retry', async () => {
  let reads = 0, attempts = 0;
  const f = await fixture({
    responseTransform: withOriginalProjects,
    manualRead: () => ({ ...sourceCatalog, revision: ++reads === 1 ? 'manual-seven' : 'manual-new' }),
    manualWrite: async () => ++attempts === 1 ? { status: 409, value: { error: 'MANUAL_RECORDS_CONFLICT' } } : { status: 200, value: { project_id: 'a', detached_project_id: 'b' } },
  });
  await open(f, projectButton(f, 'a')); await choose(f, 'view-project-sources');
  const panel = editor(f);
  await panel.querySelector('.project-source-remove').click();
  assert.equal(panel.querySelector('.project-source-remove').disabled, true);
  assert.match(panel.querySelector('.bubble-editor-state').textContent, /来源列表已更新/);
  assert.equal(f.activeElement, panel.querySelector('.manual-reload'));
  await panel.querySelector('.manual-reload').click();
  assert.equal(panel.querySelector('.project-source-remove').disabled, false);
  await panel.querySelector('.project-source-remove').click();
  assert.equal(editor(f), null);
  assert.deepEqual(writes(f).map(write => JSON.parse(write.options.body).revision), ['manual-seven', 'manual-new']);
});

test('a merge dialog cancelled during its initial read cannot reappear or submit a late catalog', async () => {
  const started = Promise.withResolvers(), gate = Promise.withResolvers();
  const f = await fixture({ manualRead: async () => { started.resolve(); await gate.promise; return manualState; } });
  await open(f, projectButton(f)); const opening = choose(f, 'merge-project'); await started.promise;
  const panel = editor(f); assert.equal(panel.querySelector('.bubble-save').disabled, true);
  await cancel(f); assert.equal(editor(f), null); gate.resolve(); await opening;
  assert.equal(editor(f), null); assert.equal(writes(f).length, 0);
});

test('circle, triangle and square markers create a diary in their own project', async () => {
  const f = await fixture({ responseTransform(value) {
    if (!value.days) return value;
    value.segments = [
      { id: 'a:first', project_id: 'a', start: '2026-10-01', end: '2026-10-07', open: false, start_kind: 'start', end_kind: 'pause', next: { date: '2026-10-10', project_id: 'a' } },
      { id: 'a:second', project_id: 'a', start: '2026-10-10', end: '2026-10-11', open: false, start_kind: 'resume', end_kind: 'stop', previous: { date: '2026-10-07', project_id: 'a' } },
    ];
    for (const day of value.days) {
      day.projects = day.projects.filter(project => project.project_id === 'a' && day.date >= '2026-10-01' && (day.date <= '2026-10-07' || day.date >= '2026-10-10'));
      for (const project of day.projects) project.segment_id = day.date <= '2026-10-07' ? 'a:first' : 'a:second';
    }
    return value;
  } });
  const markers = f.nodes.get('bubbles').querySelectorAll('.endpoint');
  for (const kind of ['pause', 'resume', 'stop']) {
    const marker = markers.find(node => node.dataset.kind === kind);
    assert.ok(marker, `${kind} is visible in the synthetic diary`);
    assert.notEqual(marker.disabled, true, 'a core context action makes non-jumping endpoints operable');
    await open(f, marker);
    assert.deepEqual(menu(f).children.map(node => node.dataset.action), ['create-diary', 'rename-project', 'merge-project', 'project-colors']);
    await choose(f, 'create-diary');
    assert.equal(editor(f).querySelector('.manual-diary-project').value, 'a');
    await cancel(f);
  }
});

test('diary actions retain copy and edit and use diary wording', async () => {
  const f = await fixture(), card = f.nodes.get('bubbles').querySelector('.bubble');
  await open(f, card);
  const ids = menu(f).children.map(node => node.dataset.action);
  for (const id of ['copy-index', 'edit', 'create-diary', 'rename-project', 'merge-project', 'delete-diary']) assert.ok(ids.includes(id));
  assert.equal(ids.includes('create-project'), false);
  assert.doesNotMatch(menu(f).textContent, /气泡/);
});

test('the journal title defaults new diaries to the displayed project and remains global in all-projects view', async () => {
  const f = await fixture(), title = f.nodes.get('view-title');
  await open(f, title);
  assert.deepEqual(menu(f).children.map(node => node.dataset.action), ['create-diary', 'rename-project', 'project-colors']);
  await f.session.showProject('b');
  await open(f, title);
  assert.deepEqual(menu(f).children.map(node => node.dataset.action), ['create-diary', 'rename-project', 'merge-project', 'project-colors']);
  await choose(f, 'create-diary');
  const select = editor(f).querySelector('.manual-diary-project');
  assert.equal(select.value, 'b'); assert.notEqual(select.disabled, true);
  assert.equal(writes(f).length, 0);
});

test('expanded manual-only diaries expose the complete summary as text in desktop and narrow layouts', async () => {
  const summary = 'First paragraph with every saved detail.\n\n第二段保留换行和中文。\n<script>Keep this as literal diary text</script>\n' + 'A long observation that must remain readable after expansion. '.repeat(20);
  for (const windowWidth of [1200, 390]) {
    const f = await fixture({ windowWidth, viewportWidth: windowWidth === 390 ? 292 : 800, responseTransform(value) {
      for (const day of value.days || [value]) for (const project of day.projects || []) if (project.project_id === 'a') {
        Object.assign(project, { manual: true, brief: summary, work: [], results: [], blockers: [], next_steps: [], sourceEntries: [], source_refs: [] });
      }
      return value;
    } });
    const card = f.nodes.get('bubbles').querySelectorAll('.bubble').find(node => node.dataset.projectId === 'a');
    await card.querySelector('.bubble-toggle').click();
    const body = f.nodes.get('bubbles').querySelector('.bubble.expanded .bubble-detail');
    assert.ok(body); assert.equal(body.querySelectorAll('.manual-diary-text').length, 1);
    assert.equal(body.querySelector('.manual-diary-text').textContent, summary);
    assert.equal(body.querySelectorAll('script').length, 0, 'manual text never becomes executable markup');
    assert.equal(writes(f).length, 0);
  }
});

test('renaming a project submits the loaded revision and cancels without writing', async () => {
  const f = await fixture();
  await open(f, allButton(f)); await choose(f, 'rename-project');
  editor(f).querySelector('.manual-project-name').value = 'Cancelled project';
  await cancel(f); assert.equal(editor(f), null); assert.equal(writes(f).length, 0);
  await open(f, allButton(f)); await choose(f, 'rename-project');
  editor(f).querySelector('.manual-diary-project').value = 'b';
  editor(f).querySelector('.manual-project-name').value = '  Research notes  ';
  await editor(f).querySelector('.bubble-save').click();
  const body = JSON.parse(writes(f)[0].options.body);
  assert.deepEqual(body, { action: 'rename-project', revision: 'manual-seven', project_id: 'b', name: 'Research notes' });
  assert.equal(editor(f), null);
});

test('new project and first diary are submitted atomically from the single diary form', async () => {
  const f = await fixture({ manualWrite: async body => ({ status: 200, value: { ...body, project_id: 'manual-research', project: { id: 'manual-research', name: body.project_name }, revision: 'manual-eight' } }) });
  await open(f, allButton(f)); await choose(f, 'create-diary');
  const panel = editor(f), select = panel.querySelector('.manual-diary-project'), name = panel.querySelector('.manual-project-name');
  assert.equal(name.hidden, true); assert.equal(name.disabled, true);
  select.value = select.options[0].value; await select.dispatch('change');
  assert.equal(name.hidden, false); assert.equal(name.disabled, false); assert.equal(f.activeElement, name);
  name.value = '  Research notes  ';
  panel.querySelector('.manual-diary-date').value = '2026-10-09';
  await panel.querySelector('.bubble-save').click(); assert.equal(writes(f).length, 0, 'a project cannot be saved without a diary');
  panel.querySelector('.manual-diary-summary').value = 'The first actual diary';
  await panel.querySelector('.bubble-save').click();
  assert.equal(writes(f).length, 1);
  assert.deepEqual(JSON.parse(writes(f)[0].options.body), { action: 'create-diary', revision: 'manual-seven', project_name: 'Research notes', date: '2026-10-09', summary: 'The first actual diary', items: [] });
  assert.equal(editor(f), null); assert.equal(f.session.selectedProject, 'manual-research');
  await f.session.showAll(); assert.equal(f.session.selectedProject, null, 'normal navigation remains available after creation');
});

test('a scoped diary can switch to another project or a new project without losing its draft', async () => {
  const f = await fixture(); await open(f, projectButton(f)); await choose(f, 'create-diary');
  const panel = editor(f), select = panel.querySelector('.manual-diary-project'), name = panel.querySelector('.manual-project-name'), summary = panel.querySelector('.manual-diary-summary');
  assert.equal(select.value, 'a'); assert.notEqual(select.disabled, true);
  assert.deepEqual(select.options.filter(item => ['a', 'b'].includes(item.value)).map(item => item.value), ['a', 'b']);
  summary.value = 'Keep this draft'; select.value = select.options[0].value; await select.dispatch('change'); name.value = 'Another project';
  select.value = 'b'; await select.dispatch('change');
  assert.equal(name.hidden, true); assert.equal(name.disabled, true); assert.equal(summary.value, 'Keep this draft');
  await panel.querySelector('.bubble-save').click();
  assert.equal(JSON.parse(writes(f)[0].options.body).project_id, 'b');
  assert.equal('project_name' in JSON.parse(writes(f)[0].options.body), false);
});

test('an empty installation keeps the global form unselected and places New project first', async () => {
  const f = await fixture({ manualRead: { ...manualState, projects: [] } });
  await open(f, allButton(f)); await choose(f, 'create-diary');
  const panel = editor(f), name = panel.querySelector('.manual-project-name');
  assert.equal(name.hidden, true); assert.equal(name.disabled, true);
  assert.equal(panel.querySelector('.manual-diary-project').value, '');
  assert.equal(panel.querySelector('.manual-diary-project').options[0].textContent, '新建项目');
  assert.equal(writes(f).length, 0);
});

test('project-specific rename starts with the current name and global rename chooses a project first', async () => {
  const f = await fixture(); await open(f, projectButton(f, 'b')); await choose(f, 'rename-project');
  let panel = editor(f); assert.equal(panel.querySelector('.manual-diary-project').value, 'b'); assert.equal(panel.querySelector('.manual-project-name').value, 'b');
  panel.querySelector('.manual-project-name').value = 'Renamed current project'; await panel.querySelector('.bubble-save').click();
  assert.deepEqual(JSON.parse(writes(f)[0].options.body), { action: 'rename-project', revision: 'manual-seven', project_id: 'b', name: 'Renamed current project' });
  await open(f, allButton(f)); await choose(f, 'rename-project'); panel = editor(f);
  const select = panel.querySelector('.manual-diary-project'), name = panel.querySelector('.manual-project-name');
  assert.equal(select.value, ''); assert.equal(name.value, '');
  await panel.querySelector('.bubble-save').click(); assert.equal(writes(f).length, 1, 'a global rename requires a selected identity');
  select.value = 'a'; await select.dispatch('change'); assert.equal(name.value, 'a'); assert.equal(f.activeElement, name);
});

test('revision conflicts preserve diary drafts until an explicit reload discards them', async () => {
  let reads = 0, attempts = 0;
  const f = await fixture({ manualRead: () => ({ ...manualState, revision: ++reads === 1 ? 'manual-seven' : 'manual-current' }), manualWrite: async body => ++attempts === 1 ? { status: 409, value: { error: 'MANUAL_RECORDS_CONFLICT' } } : { status: 200, value: { ...body, revision: 'manual-next' } } });
  await open(f, projectButton(f)); await choose(f, 'create-diary');
  const panel = editor(f); panel.querySelector('.manual-diary-date').value = '2026-10-09'; panel.querySelector('.manual-diary-summary').value = 'Preserve every word';
  await panel.querySelector('.bubble-save').click();
  assert.equal(editor(f), panel); assert.equal(panel.querySelector('.manual-diary-summary').value, 'Preserve every word'); assert.equal(reads, 1);
  assert.equal(panel.querySelector('.bubble-save').disabled, true);
  await panel.querySelector('.bubble-save').click(); assert.equal(writes(f).length, 1, 'a conflict never automatically overwrites the newer revision');
  await panel.querySelector('.manual-reload').click(); assert.equal(reads, 2);
  assert.equal(panel.querySelector('.manual-diary-summary').value, ''); assert.equal(panel.querySelector('.manual-diary-date').value, '2026-10-11');
  panel.querySelector('.manual-diary-summary').value = 'A reviewed new draft';
  await panel.querySelector('.bubble-save').click();
  assert.equal(writes(f).length, 2); assert.equal(JSON.parse(writes(f)[1].options.body).revision, 'manual-current'); assert.equal(editor(f), null);
});

test('conflicting deletion can retry and rename requires an explicit reload', async () => {
  for (const action of ['delete-project', 'rename-project']) {
    let reads = 0, attempts = 0;
    const f = await fixture({ manualRead: () => ({ ...manualState, revision: ++reads === 1 ? 'old' : 'latest' }), manualWrite: async body => ++attempts === 1 ? { status: 409, value: { error: 'MANUAL_RECORDS_CONFLICT' } } : { status: 200, value: { ...body, revision: 'saved' } } });
    await open(f, projectButton(f)); await choose(f, action); const panel = editor(f);
    if (action === 'rename-project') panel.querySelector('.manual-project-name').value = 'Typed name';
    const save = panel.querySelector(action === 'rename-project' ? '.bubble-save' : '.bubble-delete');
    await save.click(); assert.equal(editor(f), panel); assert.equal(reads, action === 'rename-project' ? 1 : 2);
    if (action === 'rename-project') {
      assert.equal(panel.querySelector('.manual-project-name').value, 'Typed name'); assert.equal(save.disabled, true);
      await panel.querySelector('.manual-reload').click(); assert.equal(panel.querySelector('.manual-project-name').value, 'a');
      panel.querySelector('.manual-project-name').value = 'A reviewed rename';
    }
    await save.click(); assert.equal(JSON.parse(writes(f)[1].options.body).revision, 'latest'); assert.equal(editor(f), null);
  }
});

test('new diary creation requires content and submits the selected project and date', async () => {
  const f = await fixture();
  await open(f, allButton(f)); await choose(f, 'create-diary');
  const panel = editor(f), project = panel.querySelector('.manual-diary-project'), date = panel.querySelector('.manual-diary-date'), summary = panel.querySelector('.manual-diary-summary');
  project.value = 'b'; date.value = '2026-10-09'; summary.value = '   ';
  await panel.querySelector('.bubble-save').click();
  assert.equal(writes(f).length, 0, 'empty diaries do not reach the write route');
  assert.ok(panel.querySelector('.bubble-editor-state').textContent);
  summary.value = 'A manually recorded observation';
  await panel.querySelector('.bubble-save').click();
  assert.deepEqual(JSON.parse(writes(f)[0].options.body), {
    action: 'create-diary', revision: 'manual-seven', project_id: 'b', date: '2026-10-09', summary: 'A manually recorded observation', items: [],
  });
  assert.equal(editor(f), null);
});

test('new diary shares localized summary and numbered detail fields with user sources', async () => {
  for (const uiLanguage of ['zh', 'en']) {
    const f = await fixture({ uiLanguage }); await open(f, projectButton(f)); await choose(f, 'create-diary');
    const panel = editor(f), summary = panel.querySelector('.bubble-edit-summary'), add = panel.querySelector('.bubble-add-item');
    assert.equal(summary, panel.querySelector('.manual-diary-summary'));
    assert.equal(summary.attributes['aria-label'], uiLanguage === 'zh' ? '总概括' : 'Summary');
    assert.equal(panel.querySelector('.bubble-editor-items-heading').textContent, uiLanguage === 'zh' ? '分条目' : 'Details');
    summary.value = '总概括\nA summary';
    panel.querySelector('.bubble-edit-item').value = '  第一条\nExact spacing  ';
    await add.click(); assert.equal(f.activeElement, panel.querySelectorAll('.bubble-edit-item')[1]);
    panel.querySelectorAll('.bubble-edit-item')[1].value = 'Remove this';
    await add.click(); panel.querySelectorAll('.bubble-edit-item')[2].value = '<script>Plain text</script>';
    await panel.querySelectorAll('.bubble-remove-item')[1].click();
    assert.equal(f.activeElement, panel.querySelectorAll('.bubble-edit-item')[1]);
    assert.deepEqual(panel.querySelectorAll('.bubble-editor-item-number').map(node => node.textContent), uiLanguage === 'zh' ? ['条目 1', '条目 2'] : ['Item 1', 'Item 2']);
    assert.ok(panel.querySelectorAll('.bubble-editor-item-source').every(node => node.textContent === (uiLanguage === 'zh' ? '(用户)' : '(user)')));
    await add.click(); panel.querySelectorAll('.bubble-edit-item')[2].value = '   ';
    await panel.querySelector('.bubble-save').click();
    const body = JSON.parse(writes(f)[0].options.body);
    assert.deepEqual(body.items, [{ id: null, text: '  第一条\nExact spacing  ', source_members: [] }, { id: null, text: '<script>Plain text</script>', source_members: [] }]);
    assert.equal(body.summary, '总概括\nA summary'); assert.equal('work' in body, false);
  }
});

test('detail-only drafts survive outside, Escape, project switches and delayed catalog reads', async () => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const f = await fixture({ manualRead: async () => { started.resolve(); await gate.promise; return manualState; } });
  await open(f, projectButton(f)); const opening = choose(f, 'create-diary'); await started.promise;
  const panel = editor(f), item = panel.querySelector('.bubble-edit-item'), project = panel.querySelector('.manual-diary-project');
  item.value = 'Only the detail has changed';
  await outside(f); await f.documentEvent('keydown', event(item, { key: 'Escape' })); assert.equal(editor(f), panel);
  project.value = project.options[0].value; await project.dispatch('change');
  project.value = 'b'; await project.dispatch('change');
  gate.resolve(); await opening; assert.equal(item.value, 'Only the detail has changed');
  await panel.querySelector('.bubble-save').click(); assert.equal(writes(f).length, 0, 'creation still requires a summary');
  assert.equal(f.activeElement, panel.querySelector('.manual-diary-summary'));
  await panel.querySelector('.bubble-remove-item').click(); await outside(f); assert.equal(editor(f), null);
});

test('creation keeps all detail drafts on failures and conflicts and reload resets the list', async () => {
  for (const status of [500, 409]) {
    const f = await fixture({ manualWrite: async () => ({ status, value: { error: status === 409 ? 'MANUAL_RECORDS_CONFLICT' : 'WRITE_FAILED' } }) });
    await open(f, projectButton(f)); await choose(f, 'create-diary');
    const panel = editor(f); panel.querySelector('.manual-diary-summary').value = 'Keep summary';
    panel.querySelector('.bubble-edit-item').value = 'Keep item one'; await panel.querySelector('.bubble-add-item').click();
    panel.querySelectorAll('.bubble-edit-item')[1].value = 'Keep item two';
    await panel.querySelector('.bubble-save').click();
    assert.deepEqual(panel.querySelectorAll('.bubble-edit-item').map(node => node.value), ['Keep item one', 'Keep item two']);
    assert.ok(panel.querySelectorAll('.bubble-edit-item').every(node => !node.disabled));
    if (status === 409) {
      await panel.querySelector('.manual-reload').click();
      assert.equal(panel.querySelector('.manual-diary-summary').value, '');
      assert.deepEqual(panel.querySelectorAll('.bubble-edit-item').map(node => node.value), ['']);
    } else {
      await panel.querySelector('.bubble-save').click(); assert.deepEqual(JSON.parse(writes(f)[1].options.body).items, JSON.parse(writes(f)[0].options.body).items);
    }
    await cancel(f);
  }
});

test('detail keyboard save respects IME and locks dynamic controls against duplicate writes', async () => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const f = await fixture({ manualWrite: async body => { started.resolve(); await gate.promise; return { status: 200, value: { ...body } }; } });
  await open(f, projectButton(f)); await choose(f, 'create-diary');
  const panel = editor(f), item = panel.querySelector('.bubble-edit-item'); panel.querySelector('.manual-diary-summary').value = 'Summary'; item.value = 'Detail';
  for (const extra of [{ isComposing: true }, { keyCode: 229 }]) await panel.dispatch('keydown', event(item, { key: 'Enter', ctrlKey: true, ...extra }));
  assert.equal(writes(f).length, 0);
  const saving = panel.dispatch('keydown', event(item, { key: 'Enter', metaKey: true })); await started.promise;
  for (const node of [item, panel.querySelector('.bubble-add-item'), panel.querySelector('.bubble-remove-item')]) assert.equal(node.disabled, true);
  await panel.querySelector('.bubble-add-item').click(); await panel.querySelector('.bubble-remove-item').click(); await panel.querySelector('.bubble-save').click();
  assert.equal(panel.querySelectorAll('.bubble-edit-item').length, 1); assert.equal(writes(f).length, 1);
  gate.resolve(); await saving; assert.equal(editor(f), null);
});

test('required project names and invalid diary dates keep the form open without writes', async () => {
  const f = await fixture();
  await open(f, allButton(f)); await choose(f, 'rename-project');
  editor(f).querySelector('.manual-project-name').value = '  ';
  await editor(f).querySelector('.bubble-save').click();
  assert.equal(writes(f).length, 0); assert.ok(editor(f)); await cancel(f);
  await open(f, allButton(f)); await choose(f, 'create-diary');
  editor(f).querySelector('.manual-diary-project').value = 'a';
  editor(f).querySelector('.manual-diary-date').value = '';
  editor(f).querySelector('.manual-diary-summary').value = 'Keep my draft';
  await editor(f).querySelector('.bubble-save').click();
  assert.equal(writes(f).length, 0); assert.equal(editor(f).querySelector('.manual-diary-summary').value, 'Keep my draft');
});

test('duplicate records and transport failures preserve the entered draft for recovery', async () => {
  for (const status of [409, 500]) {
    const f = await fixture({ manualWrite: async () => ({ status, value: { error: status === 409 ? 'DIARY_EXISTS' : 'WRITE_FAILED' } }) });
    await open(f, projectButton(f)); await choose(f, 'create-diary');
    const panel = editor(f), input = panel.querySelector('.manual-diary-summary');
    panel.querySelector('.manual-diary-date').value = '2026-10-09'; input.value = 'Unsaved diary content';
    await panel.querySelector('.bubble-save').click();
    assert.equal(editor(f), panel); assert.equal(input.value, 'Unsaved diary content'); assert.equal(input.disabled, false);
    assert.equal(panel.querySelector('.bubble-save').disabled, false);
    assert.ok(panel.querySelector('.bubble-editor-state').textContent);
    assert.equal(writes(f).length, 1);
  }
});

test('deleting a diary requires confirmation and preserves the project/date identity', async () => {
  const f = await fixture(), card = f.nodes.get('bubbles').querySelector('.bubble');
  await open(f, card); await choose(f, 'delete-diary');
  assert.equal(writes(f).length, 0);
  await cancel(f); assert.equal(writes(f).length, 0);
  await open(f, card); await choose(f, 'delete-diary');
  await editor(f).querySelector('.bubble-delete').click();
  assert.deepEqual(JSON.parse(writes(f)[0].options.body), { action: 'delete-diary', revision: 'manual-seven', project_id: card.dataset.projectId, date: card.dataset.date });
  assert.equal(editor(f), null);
});

test('deleting a project requires confirmation and leaves cancellation read-only', async () => {
  const f = await fixture();
  await open(f, projectButton(f)); await choose(f, 'delete-project');
  await cancel(f); assert.equal(writes(f).length, 0);
  await open(f, projectButton(f)); await choose(f, 'delete-project');
  await editor(f).querySelector('.bubble-delete').click();
  assert.deepEqual(JSON.parse(writes(f)[0].options.body), { action: 'delete-project', revision: 'manual-seven', project_id: 'a' });
  assert.equal(editor(f), null);
});

test('view-only pages expose no manual mutations from any surface', async () => {
  const f = await fixture({ initialStatus: { state: 'idle', view_only: true, timeline_revision: 'one', source_epoch: 'four' } });
  for (const target of [allButton(f), projectButton(f), f.nodes.get('journal')]) {
    await open(f, target); assert.equal(menu(f), null);
  }
  await open(f, f.nodes.get('bubbles').querySelector('.bubble'));
  assert.deepEqual(menu(f).children.map(node => node.dataset.action), ['copy-index']);
  assert.equal(writes(f).length, 0);
});

test('a service that becomes view-only after the status read cannot save a stale writable dialog', async () => {
  const f = await fixture({ manualRead: { ...manualState, viewOnly: true } });
  await open(f, allButton(f)); await choose(f, 'rename-project');
  const panel = editor(f);
  panel.querySelector('.manual-project-name').value = 'Do not create this';
  assert.equal(panel.querySelector('.bubble-save').disabled, true);
  await panel.querySelector('.bubble-save').click();
  assert.equal(writes(f).length, 0);
  assert.match(panel.querySelector('.bubble-editor-state').textContent, /纯查看|浏览/);
  await cancel(f); assert.equal(editor(f), null);
});

test('the rename Enter shortcut submits once while a save is already pending', async () => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const f = await fixture({ manualWrite: async body => { started.resolve(); await gate.promise; return { status: 200, value: { ...body, revision: 'manual-eight' } }; } });
  await open(f, allButton(f)); await choose(f, 'rename-project');
  const panel = editor(f), input = panel.querySelector('.manual-project-name'); panel.querySelector('.manual-diary-project').value = 'a'; input.value = 'One project';
  const pending = panel.dispatch('keydown', event(input, { key: 'Enter' }));
  await started.promise;
  assert.equal(panel.querySelector('.bubble-save').disabled, true);
  await panel.querySelector('.bubble-save').click();
  assert.equal(writes(f).length, 1, 'a second activation cannot duplicate the pending write');
  gate.resolve(); await pending; assert.equal(editor(f), null);
});

test('Enter on Cancel and an IME composition cannot submit a project rename', async () => {
  const f = await fixture();
  await open(f, allButton(f)); await choose(f, 'rename-project');
  const panel = editor(f), input = panel.querySelector('.manual-project-name'), cancelButton = panel.querySelector('.bubble-editor-buttons').children[0];
  input.value = 'Ready but not submitted';
  for (const keyEvent of [event(cancelButton, { key: 'Enter' }), event(input, { key: 'Enter', isComposing: true }), event(input, { key: 'Enter', keyCode: 229 })]) {
    await panel.dispatch('keydown', keyEvent);
    assert.equal(writes(f).length, 0, 'only a committed text-field shortcut may save');
  }
  assert.equal(editor(f), panel); await cancel(f);
});

test('a delayed project list preserves a user-focused date field and typed diary draft', async () => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const f = await fixture({ manualRead: async () => { started.resolve(); await gate.promise; return manualState; } });
  await open(f, allButton(f)); const pending = choose(f, 'create-diary'); await started.promise;
  const panel = editor(f), date = panel.querySelector('.manual-diary-date'), summary = panel.querySelector('.manual-diary-summary');
  date.value = '2026-10-08'; summary.value = 'I can begin writing while the list loads'; date.focus();
  gate.resolve(); await pending;
  assert.equal(f.activeElement, date, 'the late project catalog must not move keyboard focus');
  assert.equal(date.value, '2026-10-08'); assert.equal(summary.value, 'I can begin writing while the list loads');
});

test('a late project catalog preserves a new-project choice, typed name and diary text', async () => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const f = await fixture({ manualRead: async () => { started.resolve(); await gate.promise; return manualState; } });
  await open(f, allButton(f)); const pending = choose(f, 'create-diary'); await started.promise;
  const panel = editor(f), select = panel.querySelector('.manual-diary-project'), name = panel.querySelector('.manual-project-name'), summary = panel.querySelector('.manual-diary-summary');
  const newValue = select.options[0].value; select.value = newValue; await select.dispatch('change');
  name.value = 'Draft project name'; summary.value = 'Draft first diary'; summary.focus();
  gate.resolve(); await pending;
  assert.equal(select.value, newValue); assert.equal(name.hidden, false); assert.equal(name.value, 'Draft project name'); assert.equal(summary.value, 'Draft first diary'); assert.equal(f.activeElement, summary);
  assert.equal(select.options[0].value, newValue, 'the new-project choice stays before the complete project list');
});

test('a project-scoped delayed catalog preserves a switch to a new project without a missing-project error', async () => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const f = await fixture({ manualRead: async () => { started.resolve(); await gate.promise; return manualState; } });
  await open(f, projectButton(f)); const pending = choose(f, 'create-diary'); await started.promise;
  const panel = editor(f), select = panel.querySelector('.manual-diary-project'), name = panel.querySelector('.manual-project-name');
  const newValue = select.options[0].value; select.value = newValue; await select.dispatch('change'); name.value = 'My new project';
  panel.querySelector('.manual-diary-summary').value = 'A draft written during loading';
  gate.resolve(); await pending;
  assert.equal(select.value, newValue); assert.equal(name.value, 'My new project'); assert.equal(name.hidden, false); assert.equal(name.disabled, false);
  assert.equal(panel.querySelector('.bubble-editor-state').hidden, true); assert.equal(panel.querySelector('.bubble-save').disabled, false);
});

test('initial catalog transport failures can retry directly from Save or Delete without losing entered content', async () => {
  for (const action of ['create-diary', 'rename-project', 'delete-project']) {
    let reads = 0;
    const f = await fixture({ manualRead: () => { if (++reads === 1) throw new Error('Temporary connection loss'); return manualState; } });
    await open(f, projectButton(f)); await choose(f, action); const panel = editor(f);
    if (action === 'create-diary') panel.querySelector('.manual-diary-summary').value = 'Draft survives a failed initial read';
    if (action === 'rename-project') panel.querySelector('.manual-project-name').value = 'Preserved project name';
    const primary = panel.querySelector(action === 'delete-project' ? '.bubble-delete' : '.bubble-save');
    assert.equal(primary.disabled, false); assert.equal(primary.textContent, action === 'delete-project' ? '删除' : '保存');
    await primary.click();
    assert.equal(reads, 2); assert.equal(writes(f).length, 1); assert.equal(editor(f), null);
    const body = JSON.parse(writes(f)[0].options.body); assert.equal(body.revision, 'manual-seven');
    if (action === 'create-diary') assert.equal(body.summary, 'Draft survives a failed initial read');
    if (action === 'rename-project') assert.equal(body.name, 'Preserved project name');
  }
});

test('failed explicit reloads preserve drafts and keep the reload action retryable', async () => {
  for (const action of ['create-diary', 'rename-project', 'delete-project']) {
    let reads = 0, attempts = 0;
    const f = await fixture({ manualRead: () => { if (++reads === 2) throw new Error('Temporary refresh failure'); return { ...manualState, revision: reads === 1 ? 'old' : 'recovered' }; }, manualWrite: async body => ++attempts === 1 ? { status: 409, value: { error: 'MANUAL_RECORDS_CONFLICT' } } : { status: 200, value: { ...body, revision: 'next' } } });
    await open(f, projectButton(f)); await choose(f, action); const panel = editor(f);
    if (action === 'create-diary') panel.querySelector('.manual-diary-summary').value = 'An unchanged draft';
    if (action === 'rename-project') panel.querySelector('.manual-project-name').value = 'An unchanged name';
    const primary = panel.querySelector(action === 'delete-project' ? '.bubble-delete' : '.bubble-save');
    await primary.click(); assert.equal(editor(f), panel);
    if (action !== 'delete-project') {
      assert.equal(reads, 1); assert.equal(primary.disabled, true); await panel.querySelector('.manual-reload').click();
      assert.equal(panel.querySelector(action === 'create-diary' ? '.manual-diary-summary' : '.manual-project-name').value, action === 'create-diary' ? 'An unchanged draft' : 'An unchanged name');
      assert.equal(primary.disabled, true); await panel.querySelector('.manual-reload').click();
      if (action === 'create-diary') panel.querySelector('.manual-diary-summary').value = 'Reviewed after reload';
      if (action === 'rename-project') panel.querySelector('.manual-project-name').value = 'Reviewed after reload';
    } else { assert.equal(reads, 2); assert.equal(primary.disabled, false); }
    assert.equal(panel.querySelector('.bubble-editor-state').hidden, action !== 'delete-project');
    await primary.click(); assert.equal(reads, 3); assert.equal(writes(f).length, 2); assert.equal(JSON.parse(writes(f)[1].options.body).revision, 'recovered'); assert.equal(editor(f), null);
  }
});

test('loading and mutation buttons show their current operation throughout slow reads and writes', async () => {
  for (const action of ['create-diary', 'rename-project', 'delete-project']) {
    const readGate = Promise.withResolvers(), readStarted = Promise.withResolvers(), writeGate = Promise.withResolvers(), writeStarted = Promise.withResolvers();
    const f = await fixture({ manualRead: async () => { readStarted.resolve(); await readGate.promise; return manualState; }, manualWrite: async body => { writeStarted.resolve(); await writeGate.promise; return { status: 200, value: { ...body, revision: 'saved' } }; } });
    await open(f, projectButton(f)); const opening = choose(f, action); await readStarted.promise;
    const panel = editor(f), primary = panel.querySelector(action === 'delete-project' ? '.bubble-delete' : '.bubble-save'), cancel = panel.querySelector('.bubble-editor-buttons').children[0];
    assert.equal(primary.textContent, '载入中…'); assert.equal(primary.disabled, true); assert.equal(cancel.disabled, false); assert.equal(panel.attributes['aria-busy'], 'true');
    readGate.resolve(); await opening;
    if (action === 'create-diary') panel.querySelector('.manual-diary-summary').value = 'Save this diary';
    if (action === 'rename-project') panel.querySelector('.manual-project-name').value = 'Save this name';
    const saving = primary.click(); await writeStarted.promise;
    assert.equal(primary.textContent, action === 'delete-project' ? '正在删除…' : '保存中…'); assert.equal(primary.disabled, true); assert.equal(cancel.disabled, true); assert.equal(panel.attributes['aria-busy'], 'true');
    writeGate.resolve(); await saving; assert.equal(editor(f), null);
  }
});

test('an explicit conflict reload reconciles project choices and discards typed diary content', async () => {
  let reads = 0;
  const f = await fixture({ manualRead: () => ++reads === 1 ? manualState : { ...manualState, revision: 'changed', projects: [{ id: 'a', name: 'Renamed a' }, { id: 'c', name: 'New c' }] }, manualWrite: async () => ({ status: 409, value: { error: 'MANUAL_RECORDS_CONFLICT' } }) });
  await open(f, allButton(f)); await choose(f, 'create-diary');
  const panel = editor(f), select = panel.querySelector('.manual-diary-project'), name = panel.querySelector('.manual-project-name'), newValue = select.options[0].value;
  select.value = newValue; await select.dispatch('change'); name.value = 'A draft name'; panel.querySelector('.manual-diary-summary').value = 'A draft diary';
  await panel.querySelector('.bubble-save').click();
  assert.deepEqual(select.options.map(option => option.value), [newValue, 'a', 'b']);
  assert.equal(name.value, 'A draft name'); assert.equal(panel.querySelector('.manual-diary-summary').value, 'A draft diary');
  await panel.querySelector('.manual-reload').click();
  assert.deepEqual(select.options.map(option => option.value), [newValue, 'a', 'c']);
  assert.equal(select.options.find(option => option.value === 'a').textContent, 'Renamed a');
  assert.equal(select.value, newValue); assert.equal(name.value, ''); assert.equal(panel.querySelector('.manual-diary-summary').value, '');
});

test('an earlier save finishing its publication refresh cannot unlock or focus a newer saving dialog', async () => {
  const statusGate = Promise.withResolvers(), statusStarted = Promise.withResolvers(), secondGate = Promise.withResolvers(), secondStarted = Promise.withResolvers();
  let blockStatus = false, attempts = 0;
  const f = await fixture({ statusResponse: async value => { if (blockStatus) { blockStatus = false; statusStarted.resolve(); await statusGate.promise; } return { status: 200, value }; }, manualWrite: async body => { if (++attempts === 2) { secondStarted.resolve(); await secondGate.promise; } return { status: 200, value: { ...body, revision: 'saved' } }; } });
  await open(f, projectButton(f)); await choose(f, 'rename-project'); editor(f).querySelector('.manual-project-name').value = 'First rename';
  blockStatus = true; const first = editor(f).querySelector('.bubble-save').click(); await statusStarted.promise;
  assert.equal(editor(f), null);
  await open(f, projectButton(f, 'b')); await choose(f, 'create-diary');
  const panel = editor(f), summary = panel.querySelector('.manual-diary-summary'), save = panel.querySelector('.bubble-save'); summary.value = 'Second operation'; summary.focus();
  const second = save.click(); await secondStarted.promise;
  statusGate.resolve(); await first;
  assert.equal(editor(f), panel); assert.equal(save.disabled, true); assert.equal(save.textContent, '保存中…'); assert.equal(summary.disabled, true); assert.equal(f.activeElement, summary);
  await f.documentEvent('keydown', event(summary, { key: 'Escape' })); assert.equal(editor(f), panel, 'the earlier completion did not clear this dialog busy state');
  await save.click(); assert.equal(writes(f).length, 2);
  secondGate.resolve(); await second; assert.equal(editor(f), null);
});

test('Ctrl Enter creates the first diary once and ignores uncommitted IME input', async () => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const f = await fixture({ manualWrite: async body => { started.resolve(); await gate.promise; return { status: 200, value: { ...body, project_id: 'manual-first', revision: 'saved' } }; } });
  await open(f, allButton(f)); await choose(f, 'create-diary');
  const panel = editor(f), select = panel.querySelector('.manual-diary-project'), summary = panel.querySelector('.manual-diary-summary');
  select.value = select.options[0].value; await select.dispatch('change'); panel.querySelector('.manual-project-name').value = 'First project'; summary.value = 'First diary';
  await panel.dispatch('keydown', event(summary, { key: 'Enter', ctrlKey: true, isComposing: true })); assert.equal(writes(f).length, 0);
  const pending = panel.dispatch('keydown', event(summary, { key: 'Enter', ctrlKey: true })); await started.promise;
  await panel.dispatch('keydown', event(summary, { key: 'Enter', ctrlKey: true })); await panel.querySelector('.bubble-save').click(); assert.equal(writes(f).length, 1);
  await f.documentEvent('keydown', event(summary, { key: 'Escape' })); assert.equal(editor(f), panel, 'an in-flight atomic write cannot be dismissed');
  gate.resolve(); await pending; assert.equal(editor(f), null);
});

test('a canceled dialog is never initialized after its delayed project list resolves', async () => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const f = await fixture({ manualRead: async () => { started.resolve(); await gate.promise; return manualState; } });
  await open(f, allButton(f)); const pending = choose(f, 'create-diary'); await started.promise;
  const panel = editor(f), select = panel.querySelector('.manual-diary-project'), originalOptions = select.options.length;
  await cancel(f); const restored = f.activeElement;
  gate.resolve(); await pending;
  assert.equal(editor(f), null); assert.equal(select.options.length, originalOptions);
  assert.equal(f.activeElement, restored); assert.equal(writes(f).length, 0);
});

test('manual diary creation during an older status poll queues a fresh publication before navigation', async () => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers(); let block = false, statusReads = 0, f;
  f = await fixture({ statusResponse: async value => { statusReads++; if (block) { block = false; started.resolve(); await gate.promise; } return { status: 200, value }; }, manualWrite: async body => {
    f.status = { state: 'idle', timeline_revision: 'two', source_epoch: 'four' }; f.publication = { revision: 'two', epoch: 'four' };
    return { status: 200, value: { project_id: body.project_id, date: body.date, revision: 'manual-eight' } };
  } });
  await open(f, projectButton(f, 'b')); await choose(f, 'create-diary');
  editor(f).querySelector('.manual-diary-date').value = '2026-10-09'; editor(f).querySelector('.manual-diary-summary').value = 'New content';
  block = true; const pending = f.session.pollStatus(true); await started.promise; const before = statusReads;
  await editor(f).querySelector('.bubble-save').click(); assert.equal(statusReads, before);
  gate.resolve(); await pending;
  assert.equal(statusReads, before + 1); assert.equal(f.session.selectedProject, 'b');
  assert.ok(f.session.timeline.days.every(day => day.projects.every(project => project.brief.endsWith('two'))), 'the displayed data comes from the fresh publication');
});

test('manual diary deletion during an older status poll cannot leave the deleted card cached', async () => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers(); let block = false, removed = false, statusReads = 0, target, f;
  f = await fixture({ statusResponse: async value => { statusReads++; if (block) { block = false; started.resolve(); await gate.promise; } return { status: 200, value }; }, responseTransform(value) {
    if (removed && value.days) for (const day of value.days) if (day.date === target.date) day.projects = day.projects.filter(project => project.project_id !== target.project_id);
    return value;
  }, manualWrite: async body => {
    target = body; removed = true; f.status = { state: 'idle', timeline_revision: 'two', source_epoch: 'four' }; f.publication = { revision: 'two', epoch: 'four' };
    return { status: 200, value: { project_id: body.project_id, date: body.date, revision: 'manual-eight' } };
  } });
  const card = f.nodes.get('bubbles').querySelector('.bubble');
  await open(f, card); await choose(f, 'delete-diary');
  block = true; const pending = f.session.pollStatus(true); await started.promise; const before = statusReads;
  await editor(f).querySelector('.bubble-delete').click(); assert.equal(statusReads, before);
  gate.resolve(); await pending;
  assert.equal(statusReads, before + 1);
  assert.equal(f.nodes.get('bubbles').querySelectorAll('.bubble').some(node => node.dataset.projectId === target.project_id && node.dataset.date === target.date), false);
  assert.equal(f.session.timeline.days.some(day => day.date === target.date && day.projects.some(project => project.project_id === target.project_id)), false);
});

test('keyboard menus restore focus and creation dialogs trap input, select and button focus', async () => {
  const f = await fixture(), all = allButton(f);
  await all.dispatch('keydown', event(all, { key: 'F10', shiftKey: true }));
  const buttons = menu(f).children;
  assert.equal(f.activeElement, buttons[0]);
  await menu(f).dispatch('keydown', event(menu(f), { key: 'End' })); assert.equal(f.activeElement, buttons.at(-1));
  await menu(f).dispatch('keydown', event(menu(f), { key: 'ArrowDown' })); assert.equal(f.activeElement, buttons[0]);
  await f.documentEvent('keydown', event(f.activeElement, { key: 'Escape' })); assert.equal(menu(f), null); assert.equal(f.activeElement, all);
  await open(f, all); await choose(f, 'rename-project');
  const input = editor(f).querySelector('.manual-diary-project'), save = editor(f).querySelector('.bubble-save');
  input.focus(); await f.documentEvent('keydown', event(input, { key: 'Tab', shiftKey: true })); assert.equal(f.activeElement, save);
  await f.documentEvent('keydown', event(save, { key: 'Tab' })); assert.equal(f.activeElement, input);
  await f.documentEvent('keydown', event(input, { key: 'Escape' })); assert.equal(editor(f), null); assert.equal(f.activeElement, all);
  await open(f, all); await choose(f, 'create-diary');
  const select = editor(f).querySelector('.manual-diary-project'), diarySave = editor(f).querySelector('.bubble-save');
  select.focus(); await f.documentEvent('keydown', event(select, { key: 'Tab', shiftKey: true })); assert.equal(f.activeElement, diarySave);
  await f.documentEvent('keydown', event(diarySave, { key: 'Tab' })); assert.equal(f.activeElement, select);
  await f.documentEvent('keydown', event(select, { key: 'Escape' }));
  const journal = f.nodes.get('journal'); await open(f, journal);
  await f.documentEvent('keydown', event(f.activeElement, { key: 'Escape' }));
  assert.equal(f.activeElement, f.nodes.get('timeline-scroll'), 'closing a blank-journal menu restores the focusable timeline');
});
