import test from 'node:test';
import assert from 'node:assert/strict';
import { installScrollActivity } from '../web/scroll-activity.js';

class EventTarget {
  listeners = new Map();
  addEventListener(type, callback, options) {
    const listeners = this.listeners.get(type) || [];
    listeners.push({ callback, capture: options === true || Boolean(options?.capture), options });
    this.listeners.set(type, listeners);
  }
  removeEventListener(type, callback, options) {
    const capture = options === true || Boolean(options?.capture);
    this.listeners.set(type, (this.listeners.get(type) || []).filter(item => item.callback !== callback || item.capture !== capture));
  }
  dispatch(type, values = {}) {
    for (const { callback } of this.listeners.get(type) || []) callback({ type, target: this, ...values });
  }
}

function harness(options) {
  const document = new EventTarget(), view = new EventTarget();
  const root = { dataset: {} }, timers = new Map();
  let time = 0, nextTimer = 0;
  document.documentElement = root;
  document.scrollingElement = root;
  document.defaultView = view;
  document.hidden = false;
  view.setTimeout = (callback, delay) => {
    const id = ++nextTimer;
    timers.set(id, { at: time + delay, callback });
    return id;
  };
  view.clearTimeout = id => timers.delete(id);
  const dispose = installScrollActivity(document, view, options);
  return {
    document, view, root, timers, dispose,
    scroll(target) { document.dispatch('scroll', { target }); },
    advance(ms) {
      time += ms;
      for (const [id, timer] of [...timers]) if (timer.at <= time) {
        timers.delete(id);
        timer.callback();
      }
    },
  };
}

test('new scroll containers remain idle until actual scroll, independently of hover or focus', () => {
  const f = harness(), dialog = { dataset: {} }, textarea = { dataset: {} };
  assert.deepEqual(f.root.dataset, {});
  f.document.dispatch('pointerover', { target: dialog });
  f.document.dispatch('focusin', { target: textarea });
  assert.deepEqual(dialog.dataset, {});
  assert.deepEqual(textarea.dataset, {});
  assert.equal(f.timers.size, 0);
  f.scroll(textarea);
  assert.equal(textarea.dataset.scrolling, 'true');
  assert.deepEqual(dialog.dataset, {});
  assert.deepEqual(f.root.dataset, {});
  f.advance(649);
  assert.equal(textarea.dataset.scrolling, 'true');
  f.advance(1);
  assert.equal(textarea.dataset.scrolling, undefined);
  assert.equal(f.timers.size, 0);
  assert.equal(f.document.listeners.get('scroll')[0].options.capture, true);
  assert.equal(f.document.listeners.get('scroll')[0].options.passive, true);
});

test('continued scrolling extends only that container while nested and outer timers stay independent', () => {
  const f = harness({ idleMs: 500 }), outer = { dataset: {} }, nested = { dataset: {} };
  f.scroll(outer);
  f.scroll(nested);
  f.advance(400);
  f.scroll(nested);
  assert.equal(f.timers.size, 2);
  f.advance(100);
  assert.equal(outer.dataset.scrolling, undefined);
  assert.equal(nested.dataset.scrolling, 'true');
  f.advance(399);
  assert.equal(nested.dataset.scrolling, 'true');
  f.advance(1);
  assert.equal(nested.dataset.scrolling, undefined);
});

test('document scroll marks the viewport scroller and falls back to documentElement', () => {
  const f = harness();
  f.scroll(f.document);
  assert.equal(f.root.dataset.scrolling, 'true');
  f.advance(650);
  f.document.scrollingElement = null;
  f.scroll(f.document);
  assert.equal(f.root.dataset.scrolling, 'true');
  f.advance(650);
  assert.equal(f.root.dataset.scrolling, undefined);
});

test('a detached scroller loses its transient state and cannot retain a timer after expiry', () => {
  const f = harness(), scroller = { dataset: {}, isConnected: true };
  f.scroll(scroller);
  scroller.isConnected = false;
  f.advance(650);
  assert.deepEqual(scroller.dataset, {});
  assert.equal(f.timers.size, 0);
  f.scroll(null);
  f.scroll({});
  assert.equal(f.timers.size, 0);
});

test('hidden pages clear activity and ignore scrolls, then resume on becoming visible', () => {
  const f = harness(), scroller = { dataset: {} };
  f.scroll(scroller);
  f.scroll(f.document);
  f.document.hidden = true;
  f.document.dispatch('visibilitychange');
  assert.deepEqual(scroller.dataset, {});
  assert.deepEqual(f.root.dataset, {});
  assert.equal(f.timers.size, 0);
  f.scroll(scroller);
  assert.equal(scroller.dataset.scrolling, undefined);
  f.document.hidden = false;
  f.document.dispatch('visibilitychange');
  f.scroll(scroller);
  assert.equal(scroller.dataset.scrolling, 'true');
});

test('pagehide resets activity without disabling restored-page scrolling', () => {
  const f = harness(), scroller = { dataset: {} };
  f.scroll(scroller);
  f.view.dispatch('pagehide', { persisted: true });
  assert.deepEqual(scroller.dataset, {});
  assert.equal(f.timers.size, 0);
  f.scroll(scroller);
  assert.equal(scroller.dataset.scrolling, 'true');
});

test('dispose removes listeners and all pending state, and can be called twice safely', () => {
  const f = harness(), scroller = { dataset: {} };
  f.scroll(scroller);
  f.scroll(f.document);
  f.dispose();
  f.dispose();
  assert.deepEqual(scroller.dataset, {});
  assert.deepEqual(f.root.dataset, {});
  assert.equal(f.timers.size, 0);
  f.scroll(scroller);
  assert.equal(scroller.dataset.scrolling, undefined);
  assert.equal(f.document.listeners.get('scroll').length, 0);
  assert.equal(f.document.listeners.get('visibilitychange').length, 0);
  assert.equal(f.view.listeners.get('pagehide').length, 0);
});
