import test from 'node:test';
import assert from 'node:assert/strict';
import { createCompanionMotions } from '../web/motions.js';

function fixture({ character = 'gpt', reducedMotion = false, random = () => 0 } = {}) {
  let serial = 0, allowed = true;
  const timers = new Map(), listeners = new Set(), root = { dataset: { character } };
  const reduced = {
    matches: reducedMotion,
    addEventListener(name, callback) { assert.equal(name, 'change'); listeners.add(callback); },
    removeEventListener(name, callback) { assert.equal(name, 'change'); listeners.delete(callback); },
    change(value) { this.matches = value; for (const callback of listeners) callback({ matches: value }); },
  };
  const view = {
    setTimeout(callback, delay) { const id = ++serial; timers.set(id, { callback, delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
    matchMedia(query) { assert.equal(query, '(prefers-reduced-motion: reduce)'); return reduced; },
  };
  const api = createCompanionMotions({ root, view, canAnimate: () => allowed, random });
  return { api, timers, root, reduced, listeners, set allowed(value) { allowed = value; }, run() {
    assert.equal(timers.size, 1, 'only one delay or gesture completion can be pending');
    const [id, timer] = timers.entries().next().value; timers.delete(id); timer.callback(); return timer.delay;
  } };
}

test('random idle gestures use one bounded timer and do not repeat consecutively', () => {
  const f = fixture();
  for (let at = 0; at < 10; at++) f.api.sync();
  assert.equal(f.timers.size, 1);
  assert.equal(f.run(), 6500);
  assert.equal(f.root.dataset.motion, 'greet');
  assert.equal([...f.timers.values()][0].delay, 1800);
  assert.equal(f.run(), 1800);
  assert.equal(f.root.dataset.motion, undefined);
  f.run(); assert.equal(f.root.dataset.motion, 'hop');
  f.run(); f.run(); assert.equal(f.root.dataset.motion, 'greet');
  f.api.dispose(); assert.equal(f.timers.size, 0);
});

test('each character has its own gestures and an unknown character remains animated', () => {
  for (const [character, expected] of [['gpt', 'greet'], ['deepseek', 'swim'], ['claude', 'poise'], ['future-character', 'greet']]) {
    const f = fixture({ character }); f.api.sync(); f.run(); assert.equal(f.root.dataset.motion, expected); f.api.dispose();
  }
  const highRandom = fixture({ random: () => 0.999999 }); highRandom.api.sync();
  const delay = highRandom.run(); assert.ok(delay >= 6500 && delay < 16000);
  assert.equal(highRandom.root.dataset.motion, 'peek'); highRandom.api.dispose();
});

test('hiding, opening a reply, or beginning a drag immediately clears an active gesture', () => {
  for (const state of ['hidden', 'reply-open', 'dragging']) {
    const f = fixture(); f.api.sync(); f.run(); assert.ok(f.root.dataset.motion, state);
    f.allowed = false; f.api.sync();
    assert.equal(f.root.dataset.motion, undefined, state); assert.equal(f.timers.size, 0, state);
    f.allowed = true; f.api.sync(); assert.equal(f.timers.size, 1, state);
    f.api.dispose();
  }
});

test('a scheduled callback rechecks visibility and cannot start a gesture after eligibility changes', () => {
  const f = fixture(); f.api.sync(); f.allowed = false; f.run();
  assert.equal(f.root.dataset.motion, undefined); assert.equal(f.timers.size, 0);
  f.allowed = true; f.api.sync(); f.run(); f.allowed = false; f.run();
  assert.equal(f.root.dataset.motion, undefined); assert.equal(f.timers.size, 0);
  f.api.dispose();
});

test('reduced motion suppresses scheduling and a live preference change stops and resumes gestures', () => {
  const f = fixture({ reducedMotion: true }); f.api.sync(); assert.equal(f.timers.size, 0);
  f.reduced.change(false); assert.equal(f.timers.size, 1); f.run(); assert.ok(f.root.dataset.motion);
  f.reduced.change(true); assert.equal(f.root.dataset.motion, undefined); assert.equal(f.timers.size, 0);
  f.reduced.change(false); assert.equal(f.timers.size, 1);
  f.api.dispose();
});

test('stop and disposal clear all work, remove preference listeners and prevent future scheduling', () => {
  const f = fixture(); f.api.sync(); f.api.stop(); assert.equal(f.timers.size, 0);
  f.api.sync(); f.run(); assert.equal(f.listeners.size, 1);
  f.api.dispose(); assert.equal(f.root.dataset.motion, undefined); assert.equal(f.timers.size, 0); assert.equal(f.listeners.size, 0);
  f.api.sync(); f.reduced.change(false); assert.equal(f.timers.size, 0);
  f.api.dispose(); assert.equal(f.timers.size, 0);
});

test('minimal hosts without a media query API still support gesture cleanup', () => {
  const timers = new Map(), root = { dataset: {} };
  const api = createCompanionMotions({ root, canAnimate: () => true, random: () => 0, view: {
    setTimeout(callback) { timers.set(1, callback); return 1; }, clearTimeout(id) { timers.delete(id); },
  } });
  api.sync(); assert.equal(timers.size, 1); api.dispose(); assert.equal(timers.size, 0);
});
