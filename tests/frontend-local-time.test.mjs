import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { diaryDate, formatLocalTimestamp } from '../web/timeline-model.js';
import { harness } from './helpers/web-app.mjs';

test('default display-day calculation follows the local timezone in isolated processes', () => {
  const moduleUrl = new URL('../web/timeline-model.js', import.meta.url).href;
  for (const [zone, expected] of [['America/Los_Angeles', '2026-10-10'], ['Europe/Berlin', '2026-10-11'], ['Asia/Taipei', '2026-10-11']]) {
    const code = `import {diaryDate} from ${JSON.stringify(moduleUrl)}; process.stdout.write(diaryDate('2026-10-11T02:00:00Z'));`;
    assert.equal(execFileSync(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, TZ: zone }, encoding: 'utf8', windowsHide: true }), expected, zone);
  }
});

test('local display days retain the 04:00 wall-clock rule across DST changes', () => {
  for (const [instant, expected] of [
    ['2026-03-29T01:59:59Z', '2026-03-28'], ['2026-03-29T02:00:00Z', '2026-03-29'],
    ['2026-10-25T01:30:00Z', '2026-10-24'], ['2026-10-25T03:00:00Z', '2026-10-25'],
  ]) assert.equal(diaryDate(instant, 'Europe/Berlin'), expected);
  assert.match(formatLocalTimestamp('2026-03-29T00:30:00Z', 'en', 'Europe/Berlin'), /29 Mar.*01:30.*(?:GMT\+1|CET)/);
  assert.match(formatLocalTimestamp('2026-03-29T01:30:00Z', 'en', 'Europe/Berlin'), /29 Mar.*03:30.*(?:GMT\+2|CEST)/);
  assert.equal(formatLocalTimestamp('invalid', 'en', 'Europe/Berlin'), null);
});

for (const [browserTimeZone, expectedDay, timePattern] of [
  ['America/Los_Angeles', '2026-10-10', /10 Oct.*19:00.*(?:GMT-7|PDT)/],
  ['Asia/Taipei', '2026-10-11', /11 Oct.*10:00.*(?:GMT\+8|CST)/],
]) {
  test(`real frontend uses ${browserTimeZone} for Today, first read and status while archive dates stay intact`, async t => {
    let response;
    const f = await harness({ uiLanguage: 'en', browserTimeZone, initialTime: '2026-10-11T02:00:00Z',
      initialStatus: { state: 'completed', timeline_revision: 'one', source_epoch: 'four', data_action: { state: 'completed', action: 'refresh', started_at: '2026-10-11T02:00:00Z' } },
      responseTransform(value, url) {
        if (!url.startsWith('/api/timeline')) return value;
        value.timezone = 'Asia/Shanghai'; value.day_boundary_hour = 4;
        response = structuredClone(value);
        return value;
      },
    });
    t.after(() => f.pagehide());
    assert.equal(f.session.today, expectedDay);
    assert.equal(f.session.timeline.today, expectedDay);
    assert.match(f.calls.find(url => url.startsWith('/api/timeline')), new RegExp(`to=${expectedDay}`));
    assert.match(f.nodes.get('status-detail').textContent, timePattern);
    assert.doesNotMatch(f.nodes.get('status-detail').textContent + f.nodes.get('boundary-label').textContent, /Beijing|北京时间/);
    assert.deepEqual(f.session.timeline.days, response.days, 'display time cannot rebucket, rewrite, or replace published day bodies');
    assert.equal(f.session.timeline.timezone, 'Asia/Shanghai', 'published timezone remains archive metadata');
    assert.equal(f.session.timeline.day_boundary_hour, 4);
    assert.equal(f.transports.some(call => call.options.method === 'POST'), false);
  });
}

test('local 04:00 rollover advances Today before a new source publication without changing retained facts', async t => {
  const f = await harness({ uiLanguage: 'en', browserTimeZone: 'America/Los_Angeles', initialTime: '2026-10-11T10:59:59Z' });
  t.after(() => f.pagehide());
  assert.equal(f.session.today, '2026-10-10');
  const days = structuredClone(f.session.timeline.days);
  f.advance(1000); await f.session.poll(true);
  assert.equal(f.session.today, '2026-10-11');
  assert.equal(f.session.timeline.today, '2026-10-11');
  assert.equal(f.nodes.get('latest').hidden, false);
  assert.deepEqual(f.session.timeline.days, days);
  assert.equal(f.transports.some(call => call.options.method === 'POST'), false);
});

test('the demo retains its frozen date across viewer zones and local clock changes', async t => {
  const f = await harness({ demo: true, search: '?lang=en', uiLanguage: 'en', browserTimeZone: 'America/Los_Angeles', initialTime: '2026-03-29T01:59:59Z' });
  t.after(() => f.pagehide());
  assert.equal(f.session.today, '2026-10-25');
  f.advance(32 * 86400000); await f.session.poll(true);
  assert.equal(f.session.today, '2026-10-25');
  assert.equal(f.session.timeline.today, '2026-10-25');
  assert.doesNotMatch(f.nodes.get('boundary-label').textContent, /Beijing|北京时间/);
});
