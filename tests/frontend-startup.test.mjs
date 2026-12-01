import test from 'node:test';
import assert from 'node:assert/strict';
import { createFrontendAction } from '../web/frontend-action.js';
import { harness } from './helpers/web-app.mjs';

const token = character => character.repeat(64);
const fragment = character => '#aidiary-action=' + token(character);
const launchView = character => {
  const view = { location: { hash: fragment(character), pathname: '/', search: '' } };
  view.history = { replaceState() { view.location.hash = ''; } };
  return view;
};

for (const delayed of [false, true]) {
  test(`a launch intent waits for diary content but not held animation frames${delayed ? ' with a delayed first read' : ''}`, async () => {
    const f = await harness({ autoStart: false, manualFrames: true, frontendHash: fragment('a') });
    f.delayed = delayed;
    const opening = f.session.startDiary();
    try {
      await f.turn(); await f.turn();
      if (delayed) {
        assert.equal(f.session.timeline, null);
        assert.equal(f.calls.includes('/api/refresh'), false, 'existing content must load before synchronization');
        assert.equal(f.calls.includes('/api/frontend-actions/consume'), false);
        f.delayed = false;
        for (const read of f.waits) read.resolve();
        await f.turn(); await f.turn();
      }
      assert.ok(f.session.timeline);
      assert.equal(f.calls.filter(url => url === '/api/status').length, 1, 'startup status does not wait for animation frames');
      assert.equal(f.calls.filter(url => url === '/api/frontend-actions/consume').length, 1);
      assert.equal(f.calls.filter(url => url === '/api/refresh').length, 1, 'the ordinary sync handler receives the launch request without a paint callback');
      assert.equal(f.nodes.get('sync').attributes['aria-busy'], 'true');
      assert.equal(f.nodes.get('status-content').hidden, true, 'a launch intent must not open the status panel');
      assert.equal(f.nodes.get('sync').attributes['aria-expanded'], 'false');
    } finally {
      f.delayed = false;
      for (const read of f.waits) read.resolve();
      await f.turn();
      await f.flushFrames(); await f.flushFrames();
      await opening; await f.session.featuresRead;
    }
  });
}

test('one loaded frontend accepts each new launch token and never dispatches the same token twice', async () => {
  const view = launchView('b'), consumed = [], dispatched = [];
  const launch = createFrontendAction({
    view,
    request: async (_, options) => {
      consumed.push(JSON.parse(options.body).token);
      return { ok: true, status: 200, json: async () => ({ action: consumed.length === 1 ? 'refresh' : 'sync' }) };
    },
    synchronize: async action => dispatched.push(action),
  });
  await launch({ state: 'idle' });
  view.location.hash = fragment('c');
  await launch({ state: 'idle' });
  assert.deepEqual(consumed, [token('b'), token('c')]);
  assert.deepEqual(dispatched, ['refresh', 'sync']);
  view.location.hash = fragment('b');
  await launch({ state: 'idle' });
  view.location.hash = fragment('c');
  await launch({ state: 'idle' });
  assert.deepEqual(consumed, [token('b'), token('c')], 'already handled tokens remain one-shot when a browser reapplies an old fragment');
  assert.equal(dispatched.length, 2);
});

const autoStatus = extra => ({ state: 'idle', timeline_revision: 'one', source_epoch: 'four', auto_refresh_on_open: true, ...extra });

test('pending publication verification cannot roll a current view back to cached status metadata',async()=>{
  const f=await harness();
  const before=f.calls.filter(url=>url.startsWith('/api/timeline')).length;
  f.publication={revision:'two',epoch:'four'};
  f.status={state:'completed',data_action:{state:'completed',action:'refresh',action_id:'synthetic-finished'},timeline_revision:'old-cached-revision',source_epoch:'old-cached-epoch',publication_read:{state:'running',changed:true}};
  await f.session.poll(true);
  assert.equal(f.session.timeline.data_revision,'one');
  assert.equal(f.calls.filter(url=>url.startsWith('/api/timeline')).length,before);
  assert.equal(f.nodes.get('sync').attributes['aria-busy'],'true','a completed transfer cannot claim that its unverified view is current');
  f.status={state:'completed',timeline_revision:'two',source_epoch:'four',publication_read:{state:'completed'}};
  await f.session.poll(true);
  assert.equal(f.session.timeline.data_revision,'two');
});

test('plain page openings and reloads synchronize once after content loads, without a launch token', async () => {
  for (const windowWidth of [1200, 390]) {
    const storage = new Map();
    for (let opening = 0; opening < 2; opening++) {
      const f = await harness({ storage, windowWidth, initialStatus: autoStatus() });
      assert.ok(f.session.timeline);
      assert.equal(f.calls.filter(url => url === '/api/refresh').length, 1);
      assert.equal(f.calls.includes('/api/frontend-actions/consume'), false);
      assert.equal(f.nodes.get('sync').attributes['aria-busy'], 'true');
      assert.equal(f.nodes.get('status-content').hidden, true, 'automatic startup keeps the log collapsed');
      assert.equal(f.nodes.get('sync').attributes['aria-expanded'], 'false');
      await f.session.poll(true); await f.session.showProject('a'); await f.session.showAll(); await f.session.poll(true);
      assert.equal(f.calls.filter(url => url === '/api/refresh').length, 1, 'polling and navigation cannot restart synchronization');
      f.pagehide();
    }
  }
});

test('automatic sync progress stays collapsed until hover and closes again when the pointer leaves', async () => {
  for (const windowWidth of [1200, 390]) {
    const action = { action: 'refresh', action_id: 'automatic-refresh', state: 'running', phase: 'collecting' };
    const f = await harness({ windowWidth, initialStatus: autoStatus(), syncResponse: async () => ({ status: 202, value: { accepted: true, action: 'refresh', action_id: action.action_id } }) });
    f.status = autoStatus({ state: 'running', data_action: action });
    await f.session.poll(true);
    const panel = f.nodes.get('status-content'), sync = f.nodes.get('sync'), status = f.nodes.get('status');
    assert.equal(sync.attributes['aria-busy'], 'true');
    assert.equal(panel.hidden, true, 'confirmed progress does not open the log');
    await status.dispatch('pointerenter');
    assert.equal(panel.hidden, false);
    assert.equal(sync.attributes['aria-expanded'], 'true');
    await f.session.poll(true);
    assert.equal(panel.hidden, false, 'progress remains readable while hovered');
    await status.dispatch('pointerleave'); await f.flushTimers();
    assert.equal(panel.hidden, true, 'automatic sync must not pin the hovered panel');
    f.status = autoStatus({ state: 'completed', data_action: { ...action, state: 'completed', phase: 'done' }, sync: { state: 'synced', pending: false } });
    await f.session.poll(true);
    assert.equal(sync.attributes['aria-busy'], 'false');
    assert.equal(panel.hidden, true, 'completion does not reopen the log');
    assert.equal(f.calls.filter(url => url === '/api/refresh').length, 1);
  }
});

test('plain page startup waits for a delayed diary, then synchronizes with frames and extensions suspended', async () => {
  const extensionGate = Promise.withResolvers();
  const f = await harness({ autoStart: false, manualFrames: true, initialStatus: autoStatus(), extensionDiscoveryResponse: value => extensionGate.promise.then(() => ({ status: 200, value })) });
  f.delayed = true;
  const opening = f.session.startDiary();
  try {
    await f.turn(); await f.session.pollStatus(true, { statusOnly: true });
    assert.equal(f.calls.includes('/api/refresh'), false);
    f.delayed = false; for (const read of f.waits) read.resolve();
    await f.turn(); await f.turn();
    assert.ok(f.nodes.get('bubbles').querySelectorAll('.bubble').length);
    assert.equal(f.calls.filter(url => url === '/api/refresh').length, 1);
    assert.equal(f.nodes.get('sync').attributes['aria-busy'], 'true');
  } finally {
    extensionGate.resolve(); await f.flushFrames(); await f.flushFrames(); await opening; await f.session.featuresRead;
  }
});

test('failed diary reads defer automatic refresh until a successful retry', async () => {
  let failed = true;
  const f = await harness({ initialStatus: autoStatus(), readStatus: url => failed && url.startsWith('/api/timeline') ? 503 : 200 });
  assert.equal(f.session.timeline, null);
  assert.equal(f.calls.includes('/api/refresh'), false);
  failed = false; await f.nodes.get('retry').click(); await f.session.poll(true);
  assert.ok(f.session.timeline);
  assert.equal(f.calls.filter(url => url === '/api/refresh').length, 1);
});

test('an empty but successfully loaded diary also starts automatic refresh', async () => {
  const f = await harness({ initialStatus: autoStatus(), responseTransform: value => ({ ...value, days: [], projects: [], segments: [] }) });
  assert.equal(f.nodes.get('empty').hidden, false);
  assert.equal(f.calls.filter(url => url === '/api/refresh').length, 1);
});

test('automatic refresh survives a transient status failure without duplicating the request', async () => {
  let failed = true;
  const f = await harness({ initialStatus: autoStatus(), statusResponse: async value => ({ status: failed ? 503 : 200, value }) });
  assert.equal(f.calls.includes('/api/refresh'), false);
  failed = false; await f.session.poll(true); await f.session.poll(true);
  assert.equal(f.calls.filter(url => url === '/api/refresh').length, 1);
});

test('read-only pages and pages observing running actions never enqueue a later automatic refresh', async () => {
  for (const extra of [{ view_only: true }, { local_only: true }, { auto_refresh_on_open: false }, { state: 'running' }, { state: 'scanning' }, { data_action: { state: 'running' } }, { published_sync: { state: 'running' } }]) {
    const f = await harness({ initialStatus: autoStatus(extra) });
    assert.equal(f.calls.includes('/api/refresh'), false);
    f.status = autoStatus({ auto_refresh_on_open: extra.auto_refresh_on_open === false ? false : true });
    await f.session.poll(true);
    assert.equal(f.calls.includes('/api/refresh'), false);
  }
});

test('an explicit model-free launch suppresses the default full refresh for that page', async () => {
  const f = await harness({ initialStatus: autoStatus(), frontendHash: fragment('a'), frontendResponse: async () => ({ status: 200, value: { action: 'sync' } }) });
  await f.session.poll(true);
  assert.equal(f.calls.filter(url => url === '/api/sync').length, 1);
  assert.equal(f.calls.includes('/api/refresh'), false);
});

test('a foreground-command opening reads the diary without starting another synchronization', async () => {
  const f = await harness({ initialStatus: autoStatus(), frontendHash: fragment('a'), frontendResponse: async () => ({ status: 200, value: { action: 'none' } }) });
  await f.session.poll(true);
  await f.session.poll(true);
  assert.equal(f.calls.filter(url => url === '/api/frontend-actions/consume').length, 1);
  for (const route of ['/api/refresh', '/api/sync', '/api/push']) assert.equal(f.calls.includes(route), false);
});

for (const failure of ['network', 'unavailable']) {
  test(`a transient ${failure} consume failure keeps the launch intent for a later successful status poll`, async () => {
    let attempts = 0;
    const f = await harness({
      autoStart: false, manualFrames: true,
      frontendHash: fragment('d'),
      frontendResponse: async () => {
        attempts++;
        if (attempts === 1) {
          if (failure === 'network') throw new TypeError('Temporary connection failure');
          return { status: 503, value: { error: 'SERVICE_UNAVAILABLE' } };
        }
        return { status: 200, value: { action: 'refresh' } };
      },
    });
    const opening = f.session.startDiary();
    try {
      await f.turn(); await f.turn();
      assert.equal(attempts, 1);
      assert.equal(f.calls.includes('/api/refresh'), false);
      await f.session.poll(true);
      assert.equal(attempts, 2, 'the next successful status read retries consumption');
      assert.equal(f.calls.filter(url => url === '/api/refresh').length, 1);
      await f.session.poll(true);
      assert.equal(attempts, 2);
      assert.equal(f.calls.filter(url => url === '/api/refresh').length, 1);
    } finally {
      await f.flushFrames(); await f.flushFrames();
      await opening; await f.session.featuresRead;
    }
  });
}

test('overlapping status observations consume a pending launch token only once', async () => {
  const view = launchView('e'), gate = Promise.withResolvers(), actions = [];
  let consumed = 0;
  const launch = createFrontendAction({
    view,
    request: async () => { consumed++; await gate.promise; return { ok: true, status: 200, json: async () => ({ action: 'refresh' }) }; },
    synchronize: async action => actions.push(action),
  });
  const first = launch({ state: 'idle' });
  const second = launch({ state: 'idle' });
  gate.resolve();
  await Promise.all([first, second]);
  assert.equal(consumed, 1);
  assert.deepEqual(actions, ['refresh']);
});

for (const stalled of ['connection', 'response body']) {
  test(`a stalled consume ${stalled} times out, retains its token and allows a later retry`, async () => {
    const view = launchView('a'), pending = Promise.withResolvers(), timers = new Map(), actions = [];
    let attempts = 0, timerId = 0, firstSignal;
    view.setTimeout = callback => { const id = ++timerId; timers.set(id, callback); return id; };
    view.clearTimeout = id => timers.delete(id);
    const launch = createFrontendAction({
      view,
      request: async (_, options) => {
        attempts++;
        if (attempts === 1) {
          firstSignal = options.signal;
          if (stalled === 'connection') return pending.promise;
          return { ok: true, status: 200, json: () => pending.promise };
        }
        return { ok: true, status: 200, json: async () => ({ action: 'refresh' }) };
      },
      synchronize: async action => actions.push(action),
    });
    const first = launch({ state: 'idle' });
    const timedOut = assert.rejects(first, /timed out/i);
    await Promise.resolve();
    assert.equal(timers.size, 1);
    for (const callback of [...timers.values()]) callback();
    await timedOut;
    assert.equal(firstSignal.aborted, true);
    assert.equal(timers.size, 0);
    assert.equal(view.location.hash, fragment('a'), 'a timeout must not lose the unconsumed launch intent');
    assert.deepEqual(actions, []);
    await launch({ state: 'idle' });
    assert.equal(attempts, 2);
    assert.deepEqual(actions, ['refresh']);
    assert.equal(view.location.hash, '');
    pending.resolve(stalled === 'connection' ? { ok: true, status: 200, json: async () => ({ action: 'refresh' }) } : { action: 'refresh' });
    await Promise.resolve(); await Promise.resolve();
    await launch({ state: 'idle' });
    assert.deepEqual(actions, ['refresh'], 'a late response from the timed-out attempt cannot dispatch again');
  });
}

test('a startup intent never adds an action while the observed diary action is running', async () => {
  for (const running of [
    { state: 'running' },
    { state: 'scanning' },
    { state: 'idle', data_action: { state: 'running', action: 'refresh' } },
  ]) {
    const f = await harness({ frontendHash: fragment('f'), initialStatus: { timeline_revision: 'one', source_epoch: 'four', ...running } });
    assert.equal(f.calls.filter(url => url === '/api/frontend-actions/consume').length, 1);
    assert.equal(f.calls.some(url => ['/api/refresh', '/api/sync'].includes(url)), false);
    await f.session.poll(true);
    assert.equal(f.calls.filter(url => url === '/api/frontend-actions/consume').length, 1);
    assert.equal(f.calls.some(url => ['/api/refresh', '/api/sync'].includes(url)), false);
  }
});

test('a launch request survives an interrupted publication read while project navigation is still pending', async () => {
  const f = await harness(), view = launchView('b');
  const status = { state: 'completed', timeline_revision: 'two', source_epoch: 'four' };
  f.delayed = true;
  f.publication = { revision: 'two', epoch: 'four' };
  f.status = status;
  const refreshing = f.session.poll(true);
  await f.turn();
  const navigating = f.session.showProject('a');
  await f.turn();
  try {
    assert.ok(f.waits.some(read => read.url.startsWith('/api/timeline')));
    assert.ok(f.waits.some(read => read.url.startsWith('/api/projects/a/history')));
    for (const read of f.waits.filter(read => read.url.startsWith('/api/timeline'))) read.resolve();
    await refreshing;
    assert.equal(f.session.timeline.data_revision, 'one', 'the interrupted publication read has not replaced the displayed diary');
    const launch = createFrontendAction({
      view,
      request: async () => ({ ok: true, status: 200, json: async () => ({ action: 'refresh' }) }),
      synchronize: () => f.nodes.get('sync').click(),
    });
    await launch(status);
    assert.equal(f.calls.filter(url => url === '/api/refresh').length, 1, 'pending diary reading must not swallow the launch request in the shared sync handler');
    await launch(status);
    assert.equal(f.calls.filter(url => url === '/api/refresh').length, 1);
  } finally {
    f.delayed = false;
    for (const read of f.waits) read.resolve();
    await refreshing; await navigating;
  }
});
