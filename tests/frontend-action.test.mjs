import test from 'node:test';
import assert from 'node:assert/strict';
import { createFrontendActions } from '../app/frontend-actions.mjs';
import { createFrontendAction } from '../web/frontend-action.js';

test('server-issued browser intents expire and are consumed exactly once', () => {
  let now = 1000;
  const intents = createFrontendActions({ now: () => now, lifetimeMs: 100 });
  const first = intents.issue('refresh');
  assert.match(first.token, /^[0-9a-f]{64}$/);
  assert.deepEqual(intents.consume(first.token), { action: 'refresh' });
  assert.equal(intents.consume(first.token), null);
  const second = intents.issue('sync');
  now += 101;
  assert.equal(intents.consume(second.token), null);
  const foreground = intents.issue('none');
  assert.deepEqual(intents.consume(foreground.token), { action: 'none' });
  assert.equal(intents.consume(foreground.token), null);
  assert.throws(() => intents.issue('push'), { code: 'INVALID_FRONTEND_ACTION' });
  assert.equal(intents.consume('refresh'), null);
});

test('the frontend waits for status, consumes once and strips its launch fragment before dispatch', async () => {
  const token = 'a'.repeat(64), events = [];
  const view = { location: { hash: '#aidiary-action=' + token, pathname: '/', search: '?view=diary' }, history: { replaceState(_, __, url) { events.push(['strip', url]); view.location.hash = ''; } } };
  const launch = createFrontendAction({ view, request: async (url, options) => { events.push(['consume', url, JSON.parse(options.body).token]); return { ok: true, json: async () => ({ action: 'refresh' }) }; }, synchronize: async action => events.push(['synchronize', action]) });
  await launch(null);
  assert.equal(events.length, 0);
  assert.deepEqual(await launch({ state: 'idle' }), { state: 'requested', action: 'refresh' });
  assert.deepEqual(events.map(row => row[0]), ['consume', 'strip', 'synchronize']);
  assert.equal(events[1][1], '/?view=diary');
  assert.equal(events[0][2], token);
  await launch({ state: 'idle' });
  assert.equal(events.length, 3);
});

test('arbitrary action fragments, expired intents, viewers and running actions never auto-dispatch', async () => {
  for (const scenario of [
    { hash: '#aidiary-action=refresh', status: { state: 'idle' } },
    { hash: '#refresh', status: { state: 'idle' } },
    { status: { state: 'idle' }, expired: true },
    { status: { view_only: true } },
    { status: { state: 'running' } },
    { status: { data_action: { state: 'running' } } },
  ]) {
    const view = { location: { hash: scenario.hash || '#aidiary-action=' + 'b'.repeat(64), pathname: '/', search: '' }, history: { replaceState() {} } };
    const launch = createFrontendAction({ view, request: async () => ({ ok: !scenario.expired, json: async () => scenario.expired ? { error: 'FRONTEND_INTENT_EXPIRED' } : { action: 'refresh' } }), synchronize: () => assert.fail('Must not dispatch') });
    await launch(scenario.status);
  }
});
