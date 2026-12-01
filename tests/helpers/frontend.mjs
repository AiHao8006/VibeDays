import assert from 'node:assert/strict';
import { harness } from './web-app.mjs';

const normalize = value => String(value ?? '').replace(/\s+/g, ' ').trim();
const matches = (value, expected) => expected instanceof RegExp ? (expected.lastIndex = 0, expected.test(value)) : value === normalize(expected);
export function isVisible(node) {
  for (let current = node; current; current = current.parent) if (current.hidden || current.inert || current.attributes?.['aria-hidden'] === 'true') return false;
  return Boolean(node);
}
function role(node) {
  if (node.attributes.role) return node.attributes.role;
  if (node.tagName === 'BUTTON') return 'button';
  if (node.tagName === 'INPUT') return node.type === 'search' ? 'searchbox' : 'textbox';
  return ({ TEXTAREA: 'textbox', SELECT: 'combobox', NAV: 'navigation', MAIN: 'main', ASIDE: 'complementary', H1: 'heading', H2: 'heading' })[node.tagName] || '';
}
const name = node => normalize(node.attributes['aria-label'] || node.textContent || node.title || '');
function descendants(root) {
  return [root, ...root.children.flatMap(descendants)];
}
function unique(nodes, description) {
  assert.equal(nodes.length, 1, `Expected one ${description}, found ${nodes.length}.`);
  return nodes[0];
}

/** Browser-free driver over the real application and checked-in HTML shell. */
export async function createFrontendFixture(options = {}) {
  const fixture = await harness({ systemLanguages: ['en-US'], ...options, strictDom: true });
  const root = fixture.document.body;
  const find = (predicate, { hidden = false } = {}) => descendants(root).filter(node => (hidden || isVisible(node)) && predicate(node));
  const screen = {
    getById(id) { const node = fixture.document.getElementById(id); assert.ok(node, `Missing frontend element #${id}.`); return node; },
    queryAll(selector, options) { return find(node => node.matches(selector), options); },
    getByRole(expectedRole, { name: expectedName, hidden = false } = {}) {
      return unique(find(node => role(node) === expectedRole && (expectedName === undefined || matches(name(node), expectedName)), { hidden }), `${expectedRole}${expectedName === undefined ? '' : ` named ${expectedName}`}`);
    },
    getByText(expected, options) {
      return unique(find(node => node.tagName !== '#TEXT' && matches(normalize(node.textContent), expected) && !node.children.some(child => child.tagName !== '#TEXT' && matches(normalize(child.textContent), expected)), options), `element with text ${expected}`);
    },
  };
  const event = (target, fields = {}) => ({ target, currentTarget: target, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...fields });
  async function flush() { await fixture.turn(); await fixture.flushFrames(); await fixture.flushFrames(); }
  const user = {
    async click(node) { assert.ok(isVisible(node) && !node.disabled, 'Cannot click a hidden or disabled element.'); await node.dispatch('click', event(node)); await flush(); },
    async hover(node) { assert.ok(isVisible(node), 'Cannot hover a hidden element.'); await node.dispatch('pointerenter', event(node)); await flush(); },
    async type(node, value) { assert.ok(isVisible(node) && !node.disabled, 'Cannot type into a hidden or disabled element.'); node.focus(); node.value = value; await node.dispatch('input', event(node)); await flush(); },
    async key(key, fields = {}) { await fixture.documentEvent('keydown', event(fixture.activeElement || root, { key, ...fields })); await flush(); },
    async contextMenu(node, fields = {}) { await node.dispatch('contextmenu', event(node, { clientX: 100, clientY: 100, ...fields })); await flush(); },
  };
  function snapshot(node = root, { hidden = false, maxText = 200 } = {}) {
    if (!hidden && !isVisible(node)) return null;
    const result = { tag: node.tagName.toLowerCase() };
    if (node.id) result.id = node.id;
    if (role(node)) result.role = role(node);
    if (node.attributes['aria-label']) result.name = node.attributes['aria-label'];
    const states = Object.fromEntries(Object.entries(node.attributes).filter(([key]) => key.startsWith('aria-') && key !== 'aria-label'));
    if (Object.keys(states).length) result.aria = states;
    if (node.className) result.class = node.className;
    if (node.hidden) result.hidden = true;
    if (node.disabled) result.disabled = true;
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(node.tagName)) result.value = node.value;
    const text = normalize(node._textContent);
    if (text) result.text = text.slice(0, maxText);
    const children = node.children.map(child => snapshot(child, { hidden, maxText })).filter(Boolean);
    if (children.length) result.children = children;
    return result;
  }
  const api = {
    calls(route, method) { return fixture.transports.filter(call => (!route || (route instanceof RegExp ? matches(call.url, route) : call.url === route)) && (!method || (call.options.method || 'GET') === method)); },
    assertCount(route, count, method) { assert.equal(this.calls(route, method).length, count, `${method || 'Any'} ${route} call count`); },
    assertNoWrites({ except = [] } = {}) { assert.deepEqual(fixture.transports.filter(call => !['GET', 'HEAD'].includes(call.options.method || 'GET') && !except.includes(call.url)).map(call => call.url), [], 'Unexpected frontend API writes.'); },
  };
  return Object.assign(fixture, {
    screen, user, api, snapshot, flush,
    async close() { fixture.pagehide(); await fixture.turn(); },
  });
}
