import test from 'node:test';
import assert from 'node:assert/strict';
import { createDiaryRuntime } from '../web/runtime.js';
import { harness } from './helpers/web-app.mjs';

test('demo runtime creates one page session before real API reads and preserves mutation options', async () => {
  const calls = [], request = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, json: async () => ({ token: 'page-token', today: '2026-10-25' }) };
  };
  const view = { location: { search: '?lang=zh' }, setTimeout, clearTimeout };
  Object.defineProperties(view, { localStorage: { get() { throw new Error('Persistent local storage was read'); } }, sessionStorage: { get() { throw new Error('Persistent session storage was read'); } } });
  const runtime = createDiaryRuntime({ document: { querySelector: () => ({ content: 'demo' }) }, view, fetch: request, locale: () => 'zh', languageOptions: { chineseFontAvailable: true } });
  await Promise.all([runtime.fetch('/api/timeline'), runtime.fetch('/api/probe')]);
  const controller = new AbortController();
  await runtime.fetch('/api/bubble-edit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"brief":"Changed"}', signal: controller.signal, keepalive: true });
  assert.equal(calls.filter(call => call.url === '/api/demo/session').length, 1);
  assert.deepEqual(JSON.parse(calls[0].options.body), { locale: 'zh' });
  for (const call of calls.slice(1)) assert.equal(call.options.headers.get('x-aidiary-demo-session'), 'page-token');
  const write = calls.at(-1).options;
  assert.equal(write.headers.get('Content-Type'), 'application/json');
  assert.equal(write.body, '{"brief":"Changed"}'); assert.equal(write.signal, controller.signal); assert.equal(write.keepalive, true);
  runtime.sessionStorage.setItem('draft', 'one'); runtime.localStorage.setItem('height', '200');
  const second = createDiaryRuntime({ document: { querySelector: () => ({ content: 'demo' }) }, view, fetch: request });
  assert.equal(second.sessionStorage.getItem('draft'), null); assert.equal(second.localStorage.getItem('height'), null);
  assert.equal(runtime.diaryToday('2099-01-01'), '2026-10-25');
});

test('a Chinese demo URL without Chinese fonts uses English for both shell and seeded content', async () => {
  const page = await harness({ demo: true, search: '?lang=zh', systemLanguages: ['zh-CN'], chineseFontAvailable: false });
  try {
    assert.equal(page.language, 'en');
    const bootstrap = page.transports.find(call => call.url === '/api/demo/session');
    assert.equal(JSON.parse(bootstrap.options.body).locale, 'en');
  } finally { page.pagehide(); }
});

test('ordinary runtime retains transport and browser storage without demo bootstrap or URL language override', async () => {
  const calls = [], options = { method: 'POST', body: '{}' }, sessionStorage = {}, localStorage = {};
  const runtime = createDiaryRuntime({ document: {}, view: { location: { search: '?lang=zh' }, sessionStorage, localStorage }, fetch: async (...args) => calls.push(args) });
  await runtime.initialize(); await runtime.fetch('/api/probe', options); await runtime.close();
  assert.equal(runtime.interfaceLanguage, undefined); assert.equal(runtime.sessionStorage, sessionStorage); assert.equal(runtime.localStorage, localStorage);
  assert.deepEqual(calls, [['/api/probe', options]]); assert.equal(runtime.diaryToday('2027-01-01'), '2027-01-01');
});

test('demo close retires only an existing session, uses native keepalive and is idempotent', async () => {
  const calls = [], view = { setTimeout, clearTimeout }, runtime = createDiaryRuntime({ document: { querySelector: () => ({ content: 'demo' }) }, view, fetch: async (url, options) => { calls.push({url,options});return {ok:true,json:async()=>({token:'page-token',today:'2026-10-25'})}; } });
  await runtime.close(); assert.equal(calls.length, 0);
  await runtime.initialize(); await Promise.all([runtime.close(), runtime.close()]);
  assert.equal(calls.length, 2); const close = calls[1];
  assert.equal(close.url, '/api/demo/session/close'); assert.equal(close.options.method, 'POST'); assert.equal(close.options.body, '{}'); assert.equal(close.options.keepalive, true);
  assert.equal(close.options.headers.get('x-aidiary-demo-session'), 'page-token');
});

test('page exit retires the demo session once without a reset control', async () => {
  const f = await harness({ demo: true });
  assert.equal(f.nodes.has('demo-reset'), false); assert.equal(f.nodes.has('demo-note'), false);
  f.pagehide(); assert.equal(f.calls.filter(url => url === '/api/demo/session/close').length, 1);
  f.pagehide(); assert.equal(f.calls.filter(url => url === '/api/demo/session/close').length, 1);
});

test('demo retirement has a bounded wait when the keepalive request cannot complete', async () => {
  let finishTimeout, closed = false, bootstrap = 0;
  const runtime = createDiaryRuntime({ document: { querySelector: () => ({ content: 'demo' }) }, view: { setTimeout: callback => { finishTimeout = callback; return 1; }, clearTimeout() {} }, fetch: async url => {
    if (url === '/api/demo/session') { bootstrap++; return { ok: true, json: async () => ({ token: 'page-token', today: '2026-10-25' }) }; }
    return new Promise(() => {});
  } });
  await runtime.initialize(); const closing = runtime.close().then(() => { closed = true; });
  await Promise.resolve(); assert.equal(closed, false); finishTimeout(); await closing;
  assert.equal(closed, true); assert.equal(bootstrap, 1);
});

for (const width of [1280, 390]) for (const locale of ['en', 'zh']) {
  test(`${width}px ${locale} demo uses a locale-specific page session, freezes the diary day and never dispatches startup/sync intents`, async () => {
    const f = await harness({ demo: true, search: '?lang=' + locale, windowWidth: width, systemLanguages: [locale === 'zh' ? 'zh-CN' : 'en-US'], frontendHash: '#aidiary-action=' + 'a'.repeat(64), initialStatus: { state: 'idle', timeline_revision: 'one', source_epoch: 'four', auto_refresh_on_open: true } });
    assert.equal(f.calls[0], '/api/demo/session');
    assert.equal(JSON.parse(f.transports[0].options.body).locale, locale);
    assert.equal(f.language, locale === 'zh' ? 'zh-CN' : 'en');
    assert.equal(f.nodes.get('demo-banner').hidden, false);
    assert.match(f.nodes.get('demo-name').textContent, locale === 'zh' ? /展示模式/ : /Demo mode/);
    f.advance(60 * 86400000); await f.session.poll(true);
    assert.equal(f.session.today, '2026-10-25');
    await f.nodes.get('sync').click();
    assert.equal(f.calls.some(url => ['/api/refresh', '/api/sync', '/api/frontend-actions/consume'].includes(url)), false);
    assert.match(f.nodes.get('status-detail').textContent, locale === 'zh' ? /不调用模型/ : /does not collect records/);
    for (const call of f.transports.filter(call => call.url.startsWith('/api/') && call.url !== '/api/demo/session')) assert.equal(call.options.headers.get('x-aidiary-demo-session'), 'demo-fixture-token');
    assert.equal(f.nodes.has('demo-reset'), false); assert.equal(f.nodes.has('demo-note'), false);
  });
}

test('demo URL language override selects both the interface and bootstrap corpus', async () => {
  const f = await harness({ demo: true, search: '?lang=en', systemLanguages: ['zh-CN'] });
  assert.equal(f.language, 'en'); assert.equal(JSON.parse(f.transports[0].options.body).locale, 'en');
});

test('a new demo always starts in English without an explicit URL language, including Chinese browsers', async () => {
  for (const systemLanguages of [['en-US'], ['zh-CN'], ['zh-TW', 'en-US']]) {
    const f = await harness({ demo: true, strictDom: true, systemLanguages, chineseFontAvailable: true, uiLanguage: 'zh' });
    try {
      assert.equal(f.language, 'en');
      assert.equal(JSON.parse(f.transports[0].options.body).locale, 'en');
      assert.doesNotMatch(f.document.body.textContent, /\p{Script=Han}/u);
    } finally { f.pagehide(); }
  }
});

test('a failed demo bootstrap stays retryable without starting API reads or collecting a diagnostic session', async () => {
  let unavailable = true;
  const f = await harness({ demo: true, demoSessionResponse: async locale => unavailable ? { status: 429, value: { error: 'DEMO_SESSION_LIMIT' } } : { status: 200, value: { token: 'recovered', today: '2026-10-25', locale } } });
  assert.deepEqual(f.calls, ['/api/demo/session']); assert.equal(f.session.timeline, null);
  assert.equal(f.nodes.get('loading').hidden, true); assert.equal(f.nodes.get('retry').hidden, false);
  unavailable = false; await f.nodes.get('retry').click(); await f.session.featuresRead;
  assert.ok(f.session.timeline); assert.equal(f.calls.filter(url => url === '/api/demo/session').length, 2);
});

test('an expired demo session asks for a page reload and retains the loaded diary without silently replacing the session', async () => {
  let expired = false;
  const f = await harness({ demo: true, systemLanguages: ['en-US'], statusResponse: async value => ({ status: expired ? 410 : 200, value: expired ? { error: 'DEMO_SESSION_EXPIRED' } : value }) });
  const timeline = f.session.timeline; expired = true; await f.session.poll(true);
  assert.equal(f.session.timeline, timeline); assert.match(f.nodes.get('status-detail').textContent, /session has expired.*Reload the page/);
  assert.equal(f.calls.filter(url => url === '/api/demo/session').length, 1);
});
