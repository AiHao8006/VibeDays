import test from 'node:test';
import assert from 'node:assert/strict';
import { installTimelinePan } from '../web/timeline-pan.js';

class FakeEventTarget {
  listeners = new Map();
  addEventListener(type, listener, options = {}) {
    const capture = options === true || Boolean(options?.capture);
    const list = this.listeners.get(type) || [];
    list.push({ listener, capture });
    this.listeners.set(type, list);
  }
  removeEventListener(type, listener, options = {}) {
    const capture = options === true || Boolean(options?.capture);
    this.listeners.set(type, (this.listeners.get(type) || []).filter(item => item.listener !== listener || item.capture !== capture));
  }
  notify(event, capture) {
    for (const item of this.listeners.get(event.type) || []) {
      if (item.capture !== capture) continue;
      item.listener(event);
      if (event.immediatePropagationStopped) break;
    }
  }
  dispatch(type, values = {}) {
    const event = {
      type, target: this, defaultPrevented: false, propagationStopped: false, immediatePropagationStopped: false,
      ...(type.startsWith('pointer') ? { pointerId: 7, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1, clientX: 300, clientY: 300 } : {}),
      ...(type === 'click' ? { detail: 1, pointerId: 7 } : {}),
      ...values,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.propagationStopped = true; },
      stopImmediatePropagation() { this.propagationStopped = true; this.immediatePropagationStopped = true; },
    };
    this.notify(event, true);
    if (!event.propagationStopped && event.target !== this) {
      event.target.notify?.(event, true);
      if (!event.immediatePropagationStopped) event.target.notify?.(event, false);
    }
    if (!event.propagationStopped) this.notify(event, false);
    return event;
  }
}

class FakeNode extends FakeEventTarget {
  constructor(tag = 'div', classes = [], parent = null, attributes = []) {
    super();
    this.tagName = tag.toUpperCase();
    this.classes = new Set(classes);
    this.parent = parent;
    this.attributes = new Set(attributes);
  }
  matches(selector) {
    if (selector.startsWith('.')) return this.classes.has(selector.slice(1));
    if (selector.startsWith('[')) return this.attributes.has(selector.slice(1, -1));
    const excludedClass = /^([a-z]+):not\(\.([\w-]+)\)$/.exec(selector);
    if (excludedClass) return this.tagName.toLowerCase() === excludedClass[1] && !this.classes.has(excludedClass[2]);
    return this.tagName.toLowerCase() === selector;
  }
  closest(selectors) {
    const choices = selectors.split(',').map(selector => selector.trim());
    for (let node = this; node; node = node.parent) if (choices.some(selector => node.matches(selector))) return node;
    return null;
  }
  contains(target) {
    for (let node = target; node; node = node.parent) if (node === this) return true;
    return false;
  }
}

class FakeScroll extends FakeNode {
  dataset = {};
  clientLeft = 2;
  clientTop = 2;
  clientWidth = 800;
  clientHeight = 400;
  scrollWidth = 1800;
  scrollHeight = 2400;
  _left = 350;
  _top = 900;
  captures = new Set();
  captureRequests = [];
  releaseRequests = [];
  get scrollLeft() { return this._left; }
  set scrollLeft(value) { this._left = Math.max(0, Math.min(value, this.scrollWidth - this.clientWidth)); }
  get scrollTop() { return this._top; }
  set scrollTop(value) { this._top = Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight)); }
  getBoundingClientRect() { return { left: 100, top: 100, right: 918, bottom: 518, width: 818, height: 418 }; }
  setPointerCapture(pointerId) { this.captureRequests.push(pointerId); this.captures.add(pointerId); }
  hasPointerCapture(pointerId) { return this.captures.has(pointerId); }
  releasePointerCapture(pointerId) { this.releaseRequests.push(pointerId); this.captures.delete(pointerId); }
}

function harness() {
  const scroll = new FakeScroll(), view = new FakeEventTarget(), timers = new Map();
  let timerId = 0, panCalls = 0;
  view.setTimeout = (callback, delay) => { const id = ++timerId; timers.set(id, { callback, delay }); return id; };
  view.clearTimeout = id => timers.delete(id);
  const toggle = new FakeNode('button', ['bubble-toggle'], scroll);
  const brief = new FakeNode('span', ['bubble-brief'], toggle);
  installTimelinePan(scroll, () => { ++panCalls; }, view);
  return {
    scroll, view, toggle, brief,
    get panCalls() { return panCalls; },
    flushTimers() { const queued = [...timers.values()]; timers.clear(); for (const timer of queued) { assert.equal(timer.delay, 0); timer.callback(); } },
  };
}

function assertIdle(scroll) {
  assert.notEqual(scroll.dataset.panning, 'true');
  assert.equal(scroll.captures.size, 0);
}

test('mouse drag follows both axes at the 5px threshold and reports each applied move', () => {
  const f = harness(), { scroll } = f;
  const down = scroll.dispatch('pointerdown');
  assert.equal(down.defaultPrevented, false);
  scroll.dispatch('pointermove', { clientX: 303, clientY: 303 });
  assert.equal(scroll.scrollLeft, 350); assert.equal(scroll.scrollTop, 900);
  assert.equal(f.panCalls, 0); assertIdle(scroll);
  const move = scroll.dispatch('pointermove', { clientX: 303, clientY: 304 });
  assert.equal(scroll.scrollLeft, 347); assert.equal(scroll.scrollTop, 896);
  assert.equal(scroll.dataset.panning, 'true'); assert.deepEqual(scroll.captureRequests, [7]);
  assert.equal(move.defaultPrevented, true); assert.equal(f.panCalls, 1);
  scroll.dispatch('pointermove', { clientX: 344, clientY: 280 });
  assert.equal(scroll.scrollLeft, 306); assert.equal(scroll.scrollTop, 920); assert.equal(f.panCalls, 2);
  scroll.dispatch('pointerup', { buttons: 0 });
  assertIdle(scroll); assert.deepEqual(scroll.releaseRequests, [7]);
});

test('short bubble clicks with small movement still reach target and outer click handlers', () => {
  const f = harness(); let bubbleClicks = 0, outerClicks = 0;
  f.brief.addEventListener('click', () => ++bubbleClicks);
  f.scroll.addEventListener('click', () => ++outerClicks);
  f.scroll.dispatch('pointerdown', { target: f.brief });
  f.scroll.dispatch('pointermove', { target: f.brief, clientX: 302, clientY: 303 });
  f.scroll.dispatch('pointerup', { target: f.brief, buttons: 0 });
  const click = f.scroll.dispatch('click', { target: f.brief });
  assert.equal(click.defaultPrevented, false); assert.equal(bubbleClicks, 1); assert.equal(outerClicks, 1);
  assert.equal(f.panCalls, 0); assertIdle(f.scroll);
});

test('bubble and empty-space drags intercept their release click before any target or outer handler', () => {
  for (const bubble of [true, false]) {
    const f = harness(), target = bubble ? f.brief : f.scroll;
    let targetClicks = 0, outerClicks = 0;
    if (bubble) target.addEventListener('click', () => ++targetClicks);
    f.scroll.addEventListener('click', () => ++outerClicks);
    f.scroll.dispatch('pointerdown', { target });
    f.scroll.dispatch('pointermove', { target, clientX: 325, clientY: 320 });
    f.scroll.dispatch('pointerup', { target, buttons: 0 });
    const click = f.scroll.dispatch('click', { target });
    assert.equal(click.defaultPrevented, true); assert.equal(click.immediatePropagationStopped, true);
    assert.equal(targetClicks, 0); assert.equal(outerClicks, 0); assertIdle(f.scroll);
    const laterClick = f.scroll.dispatch('click', { target });
    assert.equal(laterClick.defaultPrevented, false); assert.equal(outerClicks, 1);
  }
});

test('detail text, links, form fields, editable content and ordinary buttons keep native interactions', () => {
  const fixtures = [
    new FakeNode('div', ['bubble-detail']), new FakeNode('a'), new FakeNode('input'),
    new FakeNode('textarea'), new FakeNode('select'), new FakeNode('div', [], null, ['contenteditable']),
    new FakeNode('button', ['endpoint']), new FakeNode('button'),
  ];
  for (const excluded of fixtures) {
    const f = harness(); excluded.parent = f.scroll;
    const target = new FakeNode('span', [], excluded);
    const down = f.scroll.dispatch('pointerdown', { target });
    const move = f.scroll.dispatch('pointermove', { target, clientX: 340, clientY: 360 });
    const up = f.scroll.dispatch('pointerup', { target, buttons: 0 });
    const click = f.scroll.dispatch('click', { target });
    assert.equal(f.scroll.scrollLeft, 350); assert.equal(f.scroll.scrollTop, 900); assert.equal(f.panCalls, 0);
    assert.equal(down.defaultPrevented, false); assert.equal(move.defaultPrevented, false);
    assert.equal(up.defaultPrevented, false); assert.equal(click.defaultPrevented, false); assertIdle(f.scroll);
  }
});

test('drag starts only within the content viewport, leaving borders and native scrollbars available', () => {
  for (const [clientX, clientY] of [[101, 300], [300, 101], [902, 300], [300, 502], [918, 518]]) {
    const f = harness();
    const down = f.scroll.dispatch('pointerdown', { clientX, clientY });
    f.scroll.dispatch('pointermove', { clientX: clientX - 40, clientY: clientY - 40 });
    assert.equal(f.panCalls, 0); assert.equal(down.defaultPrevented, false); assertIdle(f.scroll);
  }
  const f = harness();
  f.scroll.dispatch('pointerdown', { clientX: 102, clientY: 102 });
  f.scroll.dispatch('pointermove', { clientX: 110, clientY: 110 });
  assert.equal(f.panCalls, 1); assert.equal(f.scroll.dataset.panning, 'true');
});

test('non-primary, non-mouse, non-left-button and modified presses never pan', () => {
  for (const press of [
    { isPrimary: false }, { pointerType: 'touch' }, { pointerType: 'pen' }, { pointerType: undefined },
    { button: 1 }, { button: 2 }, { altKey: true }, { ctrlKey: true }, { metaKey: true }, { shiftKey: true },
  ]) {
    const f = harness();
    f.scroll.dispatch('pointerdown', press);
    f.scroll.dispatch('pointermove', { clientX: 360, clientY: 340 });
    assert.equal(f.panCalls, 0); assert.equal(f.scroll.scrollLeft, 350); assert.equal(f.scroll.scrollTop, 900); assertIdle(f.scroll);
  }
});

test('only the active pointer can move, release or cancel a drag', () => {
  const f = harness(), { scroll } = f;
  scroll.dispatch('pointerdown');
  scroll.dispatch('pointermove', { pointerId: 8, clientX: 380, clientY: 380 });
  assert.equal(f.panCalls, 0);
  scroll.dispatch('pointermove', { clientX: 320, clientY: 310 });
  scroll.dispatch('pointerup', { pointerId: 8, buttons: 0 });
  scroll.dispatch('pointercancel', { pointerId: 8 });
  scroll.dispatch('lostpointercapture', { pointerId: 8 });
  assert.equal(scroll.dataset.panning, 'true'); assert.equal(scroll.hasPointerCapture(7), true);
  scroll.dispatch('pointermove', { clientX: 330, clientY: 305 });
  assert.equal(scroll.scrollLeft, 320); assert.equal(scroll.scrollTop, 895); assert.equal(f.panCalls, 2);
  scroll.dispatch('pointercancel'); assertIdle(scroll);
});

test('cancellation, lost capture, loss of left button and blur clear state and allow a new drag', () => {
  for (const finish of ['pointercancel', 'lostpointercapture', 'buttons', 'blur']) {
    const f = harness(), { scroll } = f;
    scroll.dispatch('pointerdown'); scroll.dispatch('pointermove', { clientX: 330, clientY: 330 });
    if (finish === 'blur') f.view.dispatch('blur');
    else if (finish === 'buttons') scroll.dispatch('pointermove', { buttons: 0, clientX: 350, clientY: 350 });
    else {
      if (finish === 'lostpointercapture') scroll.captures.delete(7);
      scroll.dispatch(finish);
    }
    assertIdle(scroll);
    const left = scroll.scrollLeft, top = scroll.scrollTop, calls = f.panCalls;
    scroll.dispatch('pointermove', { clientX: 390, clientY: 390 });
    assert.equal(scroll.scrollLeft, left); assert.equal(scroll.scrollTop, top); assert.equal(f.panCalls, calls);
    scroll.dispatch('pointerdown', { pointerId: 9 });
    scroll.dispatch('pointermove', { pointerId: 9, clientX: 310, clientY: 290 });
    assert.equal(scroll.scrollLeft, left - 10); assert.equal(scroll.scrollTop, top + 10);
    scroll.dispatch('pointerup', { pointerId: 9, buttons: 0 }); assertIdle(scroll);
  }
});

test('pointer capture keeps movement working after the pointer leaves the viewport', () => {
  const f = harness(), { scroll } = f;
  scroll.dispatch('pointerdown'); scroll.dispatch('pointermove', { clientX: 310, clientY: 290 });
  scroll.dispatch('pointermove', { clientX: 40, clientY: 600 });
  assert.equal(scroll.scrollLeft, 610); assert.equal(scroll.scrollTop, 600); assert.equal(f.panCalls, 2);
  scroll.dispatch('pointerup', { clientX: 40, clientY: 600, buttons: 0 }); assertIdle(scroll);
});

test('a pending press activates when its first threshold-crossing movement is outside the viewport', () => {
  const f = harness(), { scroll, view } = f, outside = new FakeNode('div');
  scroll.dispatch('pointerdown', { clientX: 900, clientY: 300 });
  scroll.dispatch('pointermove', { clientX: 901, clientY: 301 });
  assert.equal(f.panCalls, 0); assertIdle(scroll);
  const move = view.dispatch('pointermove', { target: outside, clientX: 920, clientY: 320 });
  assert.equal(move.defaultPrevented, true);
  assert.equal(scroll.dataset.panning, 'true'); assert.deepEqual(scroll.captureRequests, [7]);
  assert.equal(scroll.scrollLeft, 330); assert.equal(scroll.scrollTop, 880); assert.equal(f.panCalls, 1);
  view.dispatch('pointermove', { target: outside, clientX: 950, clientY: 340 });
  assert.equal(scroll.scrollLeft, 300); assert.equal(scroll.scrollTop, 860); assert.equal(f.panCalls, 2);
  // The same event bubbling to window from a descendant must not be handled twice.
  view.dispatch('pointermove', { target: f.brief, clientX: 980, clientY: 360 });
  assert.equal(scroll.scrollLeft, 300); assert.equal(scroll.scrollTop, 860); assert.equal(f.panCalls, 2);
  view.dispatch('pointerup', { target: outside, buttons: 0 }); assertIdle(scroll);
  const left = scroll.scrollLeft, top = scroll.scrollTop;
  view.dispatch('pointermove', { target: outside, clientX: 990, clientY: 390 });
  assert.equal(scroll.scrollLeft, left); assert.equal(scroll.scrollTop, top); assert.equal(f.panCalls, 2);
});

test('releasing outside before the threshold clears the pending press and preserves the next drag', () => {
  for (const finish of ['pointerup', 'pointercancel']) {
    const f = harness(), { scroll, view } = f, outside = new FakeNode('div');
    scroll.dispatch('pointerdown', { clientX: 900, clientY: 300 });
    view.dispatch('pointermove', { target: outside, clientX: 903, clientY: 301 });
    assert.equal(f.panCalls, 0); assertIdle(scroll);
    view.dispatch(finish, { target: outside, buttons: 0 });
    assert.equal(scroll.dispatch('click', { target: f.brief }).defaultPrevented, false);
    scroll.dispatch('pointerdown');
    scroll.dispatch('pointermove', { clientX: 310, clientY: 290 });
    assert.equal(scroll.scrollLeft, 340); assert.equal(scroll.scrollTop, 910); assert.equal(f.panCalls, 1);
    scroll.dispatch('pointerup', { buttons: 0 }); assertIdle(scroll);
  }
});

test('both scroll boundaries respond immediately when the drag reverses', () => {
  for (const atEnd of [false, true]) {
    const f = harness(), { scroll } = f;
    scroll.scrollLeft = atEnd ? scroll.scrollWidth - scroll.clientWidth - 5 : 5;
    scroll.scrollTop = atEnd ? scroll.scrollHeight - scroll.clientHeight - 10 : 10;
    const sign = atEnd ? -1 : 1;
    scroll.dispatch('pointerdown');
    scroll.dispatch('pointermove', { clientX: 300 + 60 * sign, clientY: 300 + 70 * sign });
    const left = scroll.scrollLeft, top = scroll.scrollTop;
    assert.equal(left, atEnd ? scroll.scrollWidth - scroll.clientWidth : 0);
    assert.equal(top, atEnd ? scroll.scrollHeight - scroll.clientHeight : 0);
    scroll.dispatch('pointermove', { clientX: 300 + 50 * sign, clientY: 300 + 60 * sign });
    assert.equal(scroll.scrollLeft, left + 10 * sign); assert.equal(scroll.scrollTop, top + 10 * sign);
  }
});

test('continued drag uses current offsets after older rows are prepended and reading position is restored', () => {
  const f = harness(), { scroll } = f;
  scroll.dispatch('pointerdown'); scroll.dispatch('pointermove', { clientX: 280, clientY: 340 });
  assert.equal(scroll.scrollLeft, 370); assert.equal(scroll.scrollTop, 860);
  scroll.scrollHeight += 31 * 132;
  scroll.scrollTop += 31 * 132;
  const restoredTop = scroll.scrollTop;
  // A virtual render replaces descendants without replacing the scroll container.
  const replacementBubble = new FakeNode('button', ['bubble-toggle'], scroll);
  scroll.dispatch('pointermove', { target: replacementBubble, clientX: 275, clientY: 350 });
  assert.equal(scroll.scrollLeft, 375); assert.equal(scroll.scrollTop, restoredTop - 10);
  assert.equal(f.panCalls, 2); assert.equal(scroll.hasPointerCapture(7), true);
});

test('release-click suppression respects pointer identity and preserves keyboard activation', () => {
  const f = harness(), { scroll } = f;
  scroll.dispatch('pointerdown'); scroll.dispatch('pointermove', { clientX: 320 }); scroll.dispatch('pointerup', { buttons: 0 });
  const keyboardClick = scroll.dispatch('click', { target: f.brief, detail: 0, pointerId: -1 });
  const otherPointer = scroll.dispatch('click', { target: f.brief, pointerId: 8 });
  assert.equal(keyboardClick.defaultPrevented, false); assert.equal(otherPointer.defaultPrevented, false);
  assert.equal(scroll.dispatch('click', { target: f.brief }).defaultPrevented, true);
  assert.equal(scroll.dispatch('click', { target: f.brief }).defaultPrevented, false);
  scroll.dispatch('pointerdown'); scroll.dispatch('pointermove', { clientX: 320 }); scroll.dispatch('pointerup', { buttons: 0 });
  assert.equal(scroll.dispatch('click', { pointerId: undefined }).defaultPrevented, true);
});

test('expired suppression and a subsequent pointerdown do not consume a later click', () => {
  for (const clear of ['timer', 'pointerdown']) {
    const f = harness(), { scroll } = f;
    scroll.dispatch('pointerdown'); scroll.dispatch('pointermove', { clientX: 320 }); scroll.dispatch('pointerup', { buttons: 0 });
    if (clear === 'timer') f.flushTimers();
    else { scroll.dispatch('pointerdown'); scroll.dispatch('pointerup', { buttons: 0 }); }
    assert.equal(scroll.dispatch('click', { target: f.brief }).defaultPrevented, false);
    assertIdle(scroll);
  }
});
