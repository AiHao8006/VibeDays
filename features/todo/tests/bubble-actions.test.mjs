import test from 'node:test';
import assert from 'node:assert/strict';
import { harness } from '../../../tests/helpers/web-app.mjs';
import todo from '../index.mjs';
import { mount } from '../web/index.js';

const event = extra => ({ preventDefault() {}, stopPropagation() {}, ...extra });
const menu = f => f.nodes.get('journal').querySelector('.bubble-context-menu');
async function open(f) {
  const card = f.nodes.get('bubbles').querySelector('.bubble');
  await card.dispatch('contextmenu', event({ clientX: 1198, clientY: 398 }));
  return card;
}

test('legacy project menus suppress native right-click and keyboard menus inside their own items', async () => {
  const f = await harness({ strictDom: true }), { document, nodes } = f;
  const api = mount({
    document, view: { innerWidth: 1200, innerHeight: 800, addEventListener() {}, setTimeout, clearTimeout },
    scroll: nodes.get('timeline-scroll'), stage: nodes.get('stage'), journal: nodes.get('journal'),
    locale: () => 'en', projects: () => [], color: () => '#888',
    read: async () => ({ response: { ok: true, status: 200 }, result: { schema_version: 1, date: '2026-10-11', revision: 1, entries: [], viewOnly: false } }),
    diagnostic() {}, relayout() {},
  });
  await api.configure({ todoEnabled: true }, '2026-10-11');
  const target = document.createElement('div'); nodes.get('journal').append(target); api.projectContext(target, 'a', 'Alpha');
  await target.dispatch('contextmenu', { clientX: 150, clientY: 180, preventDefault() {} });
  const current = nodes.get('journal').querySelector('.todo-context-menu'), item = current.children[0];
  for (const fields of [{ clientX: 150, clientY: 180 }, { key: 'ContextMenu' }, { key: 'F10', shiftKey: true }]) {
    if (fields.key) await f.documentEvent('keydown', { target: item, ...fields });
    const request = { target: item, ...fields, preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; } };
    await f.documentEvent('contextmenu', request); await current.dispatch('contextmenu', request);
    assert.equal(nodes.get('journal').querySelector('.todo-context-menu'), current); assert.equal(request.defaultPrevented, true); assert.equal(request.stopped, true);
  }
  api.dismiss(); assert.equal(nodes.get('journal').querySelector('.todo-context-menu'), null);
  assert.equal(f.transports.some(call => call.options.method === 'POST'), false);
});

test('Todo bubble entry exists only after the optional feature is selected and disappears on disable', async () => {
  for (const enabled of [undefined, false, true]) {
    const f = await harness({ extensions: [todo], preferences: { todoEnabled: enabled }, extensionResponse: async url => url.startsWith('/api/todos') ? { status: 200, value: { date: '2026-10-11', revision: 1, entries: [], enabled: true, viewOnly: false } } : null });
    await open(f);
    assert.equal(menu(f).children.some(node => node.dataset.action === 'todo-add'), enabled === true);
    if (enabled) {
      f.preferences = { todoEnabled: false }; await f.session.poll(true); assert.equal(menu(f), null); await open(f);
      assert.equal(menu(f).children.some(node => node.dataset.action === 'todo-add'), false);
    }
  }
});

test('adding a bubble to Todo retains the new editable text input focus', async () => {
  const f = await harness({ extensions: [todo], preferences: { todoEnabled: true }, extensionResponse: async url => url.startsWith('/api/todos') ? { status: 200, value: { date: '2026-10-11', revision: 1, entries: [], enabled: true, viewOnly: false } } : null });
  // This harness models the root nodes independently; join the same journal
  // and stage hierarchy as the page so connected-focus checks are realistic.
  f.nodes.get('journal').append(f.nodes.get('stage'));
  await open(f);
  await menu(f).children.find(node => node.dataset.action === 'todo-add').click();
  const input = f.nodes.get('journal').querySelector('.todo-text');
  assert.equal(menu(f), null);
  assert.ok(input, 'the action appends a Todo row');
  assert.equal(input.readOnly, false);
  assert.equal(f.activeElement, input, 'typing continues in the text field focused by the action');
});
