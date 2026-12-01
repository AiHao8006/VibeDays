import test from 'node:test';
import assert from 'node:assert/strict';
import { BACKGROUND_REFRESH_INTERVAL_MS as hour, backgroundRefreshEnabled, createBackgroundRefresh } from '../app/background-refresh.mjs';

const configured = patch => ({
  desktopProcessing: { configured: true, autonomous: true, canManualRefresh: true, canAutoRefresh: true },
  desktopGitReady: true,
  dataRemote: 'https://github.com/synthetic-test/diary.git',
  ...patch,
});

function clock() {
  let time = Date.parse('2026-11-09T00:00:00Z');
  const timers = new Map();
  const options = {
    now: () => time,
    schedule(callback, delay) { const timer = { unref() {} }; timers.set(timer, { callback, at: time + delay }); return timer; },
    cancel: timer => timers.delete(timer),
  };
  async function advance(ms) {
    time += ms;
    for (;;) {
      const entry = [...timers].find(([, value]) => value.at <= time);
      if (!entry) break;
      timers.delete(entry[0]);
      await entry[1].callback();
    }
  }
  return { options, advance, now: options.now, size: () => timers.size };
}

test('hourly full refresh requires an autonomous processor, a valid destination and an ordinary writable service', () => {
  assert.equal(hour, 3600000);
  assert.equal(backgroundRefreshEnabled(configured()), true);
  assert.equal(backgroundRefreshEnabled(configured({ desktopGitReady: undefined })), true);
  for (const patch of [
    { viewer: true }, { readOnly: true }, { localOnly: true }, { demoMode: true }, { setupRequired: true },
    { desktopGitReady: false }, { desktopGitReady: undefined, dataRemote: null },
    { desktopProcessing: undefined },
    { desktopProcessing: { configured: false, autonomous: true, canManualRefresh: true } },
    { desktopProcessing: { configured: true, autonomous: false, canManualRefresh: true } },
    { desktopProcessing: { configured: true, autonomous: true, canManualRefresh: false } },
  ]) {
    const c = clock();
    const scheduler = createBackgroundRefresh(configured(patch), () => assert.fail('An ineligible service cannot start processing.'), c.options);
    assert.equal(backgroundRefreshEnabled(configured(patch)), false, JSON.stringify(patch));
    assert.equal(scheduler.snapshot().enabled, false);
    assert.equal(scheduler.snapshot().next_run_at, null);
    assert.equal(c.size(), 0);
  }
});

test('the service starts one full refresh each hour independently of the opening preference and published-data timer', async () => {
  const c = clock(), requests = [];
  const scheduler = createBackgroundRefresh(configured({ syncIntervalMs: 0, desktopProcessing: { configured: true, autonomous: true, canManualRefresh: true, canAutoRefresh: false } }), () => {
    requests.push(c.now());
    return { accepted: true, action_id: 'hourly-' + requests.length };
  }, c.options);
  assert.equal(c.size(), 1);
  const initial = scheduler.snapshot();
  assert.equal(initial.next_run_at, new Date(c.now() + hour).toISOString());
  initial.enabled = false;
  assert.equal(scheduler.snapshot().enabled, true, 'Status snapshots cannot mutate scheduling policy.');
  await c.advance(hour - 1);
  assert.equal(requests.length, 0);
  await c.advance(1);
  assert.deepEqual(requests, [c.now()]);
  assert.equal(scheduler.snapshot().last_started_at, new Date(c.now()).toISOString());
  assert.equal(scheduler.snapshot().last_action_id, 'hourly-1');
  assert.equal(scheduler.snapshot().next_run_at, new Date(c.now() + hour).toISOString());
  await c.advance(hour);
  assert.equal(requests.length, 2);
  assert.equal(c.size(), 1);
  scheduler.stop();
  await c.advance(hour * 5);
  assert.equal(requests.length, 2);
  assert.equal(c.size(), 0);
});

test('an overdue refresh waits for idle and coalesces hours missed during sleep into one run', async () => {
  const c = clock();
  let busy = true, requests = 0;
  const scheduler = createBackgroundRefresh(configured(), () => {
    requests++;
    return busy ? { accepted: false, reason: 'running' } : { accepted: true, action_id: 'after-idle' };
  }, c.options);
  const due = scheduler.snapshot().next_run_at;
  await c.advance(hour * 4);
  assert.equal(requests, 1, 'Missed hours must not create a burst of requests.');
  assert.equal(scheduler.snapshot().state, 'waiting');
  assert.equal(scheduler.snapshot().next_run_at, due, 'Keep the overdue run until it can be accepted.');
  await c.advance(29999);
  assert.equal(requests, 1);
  busy = false;
  await c.advance(1);
  assert.equal(requests, 2);
  assert.equal(scheduler.snapshot().last_action_id, 'after-idle');
  assert.equal(scheduler.snapshot().next_run_at, new Date(c.now() + hour).toISOString());
  await c.advance(hour - 1);
  assert.equal(requests, 2);
  scheduler.stop();
});

test('no-new-record skips advance the hourly window without pretending a refresh ran', async () => {
  const c = clock(), windows = [];
  const scheduler = createBackgroundRefresh(configured(), window => { windows.push(window); return { skipped: true, reason: 'no_new_local_records' }; }, c.options);
  await c.advance(hour);
  assert.equal(scheduler.snapshot().state, 'scheduled');
  assert.equal(scheduler.snapshot().skip_reason, 'no_new_local_records');
  assert.equal(scheduler.snapshot().last_started_at, null);
  assert.equal(scheduler.snapshot().last_action_id, null);
  await c.advance(hour);
  assert.equal(windows[1].since, windows[0].until);
  assert.equal(Date.parse(windows[1].until) - Date.parse(windows[1].since), hour);
  scheduler.stop();
});

test('a failed dispatch remains visibly failed and retries on the following hour without leaking error text', async () => {
  const c = clock();
  let calls = 0;
  const scheduler = createBackgroundRefresh(configured(), () => {
    if (++calls === 1) throw Object.assign(new Error('private detail'), { code: 'private path/token' });
    return { accepted: true, action_id: 'recovered' };
  }, c.options);
  await c.advance(hour);
  assert.equal(scheduler.snapshot().state, 'failed');
  assert.equal(scheduler.snapshot().last_error, 'BACKGROUND_REFRESH_FAILED');
  assert.equal(scheduler.snapshot().last_started_at, null);
  assert.equal(JSON.stringify(scheduler.snapshot()).includes('private'), false);
  await c.advance(hour - 1);
  assert.equal(calls, 1);
  await c.advance(1);
  assert.equal(calls, 2);
  assert.equal(scheduler.snapshot().last_error, null);
  assert.equal(scheduler.snapshot().last_action_id, 'recovered');
  scheduler.stop();
});

test('stop during a pending dispatch prevents rearming and preserves stopped state', async () => {
  const c = clock(), gate = Promise.withResolvers(), entered = Promise.withResolvers();
  let calls = 0;
  const scheduler = createBackgroundRefresh(configured(), () => { calls++; entered.resolve(); return gate.promise; }, c.options);
  const dispatch = c.advance(hour);
  await entered.promise;
  assert.equal(calls, 1);
  assert.equal(c.size(), 0, 'No second timer is armed while a dispatch is pending.');
  scheduler.stop();
  gate.resolve({ accepted: true, action_id: 'late' });
  await dispatch;
  await scheduler.wait();
  assert.equal(scheduler.snapshot().state, 'stopped');
  assert.equal(scheduler.snapshot().next_run_at, null);
  assert.equal(scheduler.snapshot().last_action_id, null);
  assert.equal(c.size(), 0);
  await c.advance(hour * 3);
  assert.equal(calls, 1);
});

test('pause and resume invalidate a late dispatch and keep only one overdue retry', async () => {
  const c = clock(), entered = Promise.withResolvers(), gate = Promise.withResolvers();
  let calls = 0;
  const scheduler = createBackgroundRefresh(configured(), () => {
    if (++calls === 1) { entered.resolve(); return gate.promise; }
    return { accepted: true, action_id: 'after-resume' };
  }, c.options);
  const first = c.advance(hour);
  await entered.promise;
  scheduler.setPaused(true); scheduler.setPaused(false);
  gate.resolve({ accepted: true, action_id: 'stale' });
  await first;
  assert.equal(calls, 2);
  assert.equal(scheduler.snapshot().last_action_id, 'after-resume');
  assert.equal(c.size(), 1);
  scheduler.stop();
});
