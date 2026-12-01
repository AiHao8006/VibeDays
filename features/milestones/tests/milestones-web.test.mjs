import test from 'node:test';
import assert from 'node:assert/strict';
import { createMedal, mount } from '../web/index.js';

function fixture(width = 1200) {
  class Node {
    constructor(tag) { this.tagName = tag; this.children = []; this.attributes = {}; this.dataset = {}; this.style = {}; this.events = new Map(); }
    setAttribute(key, value) { this.attributes[key] = value; }
    getAttribute(key) { return this.attributes[key] ?? null; }
    removeAttribute(key) { delete this.attributes[key]; }
    append(...children) { for (const child of children) { child.parent = this; this.children.push(child); } }
    prepend(child) { child.parent = this; this.children.unshift(child); }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); this.parent = null; }
    addEventListener(type, handler) { this.events.set(type, handler); }
    removeEventListener(type, handler) { if (this.events.get(type) === handler) this.events.delete(type); }
    event(type, event = {}) { this.events.get(type)?.(event); }
    getBoundingClientRect() { return { left: 20, right: 36, top: 80, bottom: 96, width: this.className === 'milestone-tooltip' ? 280 : 16, height: this.className === 'milestone-tooltip' ? 70 : 16 }; }
  }
  const document = { activeElement: null, createElement: tag => new Node(tag), createElementNS: (_, tag) => new Node(tag), body: new Node('body') }, calls = [];
  let data = { enabled: true, revision: 'one', state: 'completed', marks: [{ date: '2026-10-01', project_id: 'project-one', title: 'First verified export', reason: 'The fixture published a working export verified with local tests.' }] }, layouts = 0;
  const host = { document, view: { innerWidth: width, innerHeight: 800 }, api: async route => { calls.push(route); return structuredClone(data); }, relayout: () => { layouts++; }, locale: () => 'en' };
  return { document, host, calls, module: mount(host), node: tag => new Node(tag), get data() { return data; }, set data(value) { data = value; }, get layouts() { return layouts; } };
}

test('disabled browser feature reads no API and adds no decoration', async () => {
  const f = fixture(), title = f.node('span'); await f.module.configure({}); await f.module.poll();
  assert.equal(f.calls.length, 0); assert.equal(f.module.decorateBubble({ date: '2026-10-01', project: { project_id: 'project-one' }, title }), undefined); assert.equal(title.children.length, 0);
});

test('SVG medals use unique local gradients and contain ribbon/star shapes', () => {
  const f = fixture(), first = createMedal(f.document), second = createMedal(f.document);
  assert.equal(first.attributes.viewBox, '0 0 24 24'); assert.equal(first.attributes['aria-hidden'], 'true');
  assert.notEqual(first.children[0].children[0].attributes.id, second.children[0].children[0].attributes.id);
  assert.equal(first.children.filter(node => node.tagName === 'path').length, 2);
});

for (const width of [1200, 390]) for (const locale of ['en', 'zh']) for (const source of ['model', 'manual']) {
  test(`${width}px ${locale} ${source} medal stays visible without explanations after pointer, click or keyboard interaction`, async () => {
    const f = fixture(width), title = f.node('span'), name = f.node('span'), button = f.node('button'); title.append(name);
    f.host.locale = () => locale; f.data.marks[0].source = source;
    assert.equal(await f.module.configure({ milestonesEnabled: true }), true);
    const cleanup = f.module.decorateBubble({ date: '2026-10-01', project: { project_id: 'project-one' }, title, button });
    const medal = title.children[0];
    assert.equal(title.children[1], name); assert.equal(medal.children[0].tagName, 'svg');
    assert.equal(medal.tabIndex, undefined); assert.equal(medal.attributes.role, 'img');
    assert.equal(medal.attributes['aria-label'], locale === 'zh' ? '奖章' : 'Medal');
    assert.equal(medal.attributes.title, undefined); assert.equal(medal.attributes['aria-describedby'], undefined);
    assert.equal(button.attributes['aria-describedby'], undefined);
    for (const target of [medal, button]) for (const [type, event] of [['pointerenter', {}], ['focus', {}], ['click', {}], ['keydown', { key: 'Enter' }], ['keydown', { key: ' ' }], ['pointerleave', {}], ['blur', {}]]) {
      f.document.activeElement = type === 'focus' ? target : null; target.event(type, event);
      assert.equal(f.document.body.children.length, 0, `${type} must not create an explanation`);
      assert.equal(title.children[0], medal, 'the medal remains visible');
    }
    cleanup(); assert.equal(title.children.length, 1); assert.equal(f.document.body.children.length, 0);
  });
}

test('polling changed data asks host to rerender; disabling removes saved UI state without API mutation', async () => {
  const f = fixture(); await f.module.configure({ milestonesEnabled: true }); await f.module.poll(); assert.equal(f.layouts, 0);
  f.data = { enabled: true, revision: 'two', state: 'partial', marks: [] }; await f.module.poll(); assert.equal(f.layouts, 1);
  assert.equal(await f.module.configure({ milestonesEnabled: false }), true); const count = f.calls.length; await f.module.poll(); assert.equal(f.calls.length, count);
  assert.ok(f.calls.every(route => route === '/api/milestones'));
});

test('medal decoration preserves the bubble description and click handler and adds no standalone tab stop', async () => {
  const f = fixture(), title = f.node('span'), button = f.node('button');
  let clicks = 0; button.addEventListener('click', () => clicks++); button.setAttribute('aria-describedby', 'existing-description');
  await f.module.configure({ milestonesEnabled: true });
  const cleanup = f.module.decorateBubble({ date: '2026-10-01', project: { project_id: 'project-one' }, title, button });
  assert.equal(title.children[0].tabIndex, undefined);
  button.event('click'); assert.equal(clicks, 1); assert.equal(f.document.body.children.length, 0);
  assert.equal(button.attributes['aria-describedby'], 'existing-description');
  cleanup(); assert.equal(button.events.size, 1); assert.equal(button.attributes['aria-describedby'], 'existing-description');
  const standalone = f.module.decorateBubble({ date: '2026-10-01', project: { project_id: 'project-one' }, title });
  assert.equal(title.children[0].tabIndex, undefined); standalone();
});

test('context actions require opt-in and writable service and switch add/remove after save', async () => {
  const f = fixture(), context = { date: '2026-10-02', project: { id: 'project-one', name: 'Synthetic diary' } }, requests = [];
  assert.deepEqual(f.module.contextActions(context), []);
  f.host.locale = () => 'zh'; f.host.writable = () => true;
  f.host.view.fetch = async (route, options) => {
    const body = JSON.parse(options.body); requests.push({ route, method: options.method, body });
    f.data = { enabled: true, viewOnly: false, revision: 'saved-' + requests.length, marks: body.awarded ? [{ date: body.date, project_id: body.project_id, title: body.title, reason: body.reason, source: 'manual' }] : [] };
    return { ok: true, json: async () => f.data };
  };
  await f.module.configure({ milestonesEnabled: true });
  const add = f.module.contextActions(context)[0]; assert.equal(add.label, '添加奖章'); await add.run();
  assert.equal(requests[0].method, 'POST'); assert.equal(requests[0].route, '/api/milestones');
  assert.deepEqual(requests[0].body, { date: context.date, project_id: context.project.id, revision: 'one', awarded: true, title: '手动奖章', reason: '由你手动添加。' });
  const title = f.node('span'); const cleanup = f.module.decorateBubble({ ...context, title }); assert.equal(title.children.length, 1); cleanup();
  const remove = f.module.contextActions(context)[0]; assert.equal(remove.label, '移除奖章'); await remove.run();
  assert.equal(requests[1].body.awarded, false); assert.equal(requests[1].body.revision, 'saved-1'); assert.equal(f.layouts, 2);
  f.host.writable = () => false; assert.deepEqual(f.module.contextActions(context), []);
  f.host.writable = () => true; f.data = { ...f.data, viewOnly: true }; await f.module.poll(); assert.deepEqual(f.module.contextActions(context), []);
  await f.module.configure({ milestonesEnabled: false }); assert.deepEqual(f.module.contextActions(context), []);
});

test('context action captures displayed revision and refreshes after server conflict without hiding failure', async () => {
  const f = fixture(), context = { date: '2026-10-01', project: { project_id: 'project-one' } };
  await f.module.configure({ milestonesEnabled: true }); const action = f.module.contextActions(context)[0];
  f.data = { enabled: true, revision: 'two', viewOnly: false, marks: [] }; await f.module.poll();
  let sent;
  f.host.view.fetch = async (_, options) => { sent = JSON.parse(options.body); return { ok: false, json: async () => ({ error: 'MILESTONES_CONFLICT' }) }; };
  await assert.rejects(action.run(), /Medals changed/); assert.equal(sent.revision, 'one'); assert.equal(sent.awarded, false);
  assert.equal(f.module.contextActions(context)[0].label, 'Add medal');
});
