import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { harness } from '../../../tests/helpers/web-app.mjs';
import { scriptsRoot } from '../../../shared/paths.mjs';
import companion from '../index.mjs';
import todo from '../../todo/index.mjs';
import { companionText } from '../web/i18n.js';
import { diaryDate } from '../../../core/common.mjs';
import { createCompanionService } from '../backend/service.mjs';

const ids = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const conversation = (id, text) => ({
  id: ids(id), project_id: 'a', project_name: 'Synthetic project', updated_at: '2026-11-07T05:00:00Z',
  messages: [{ id: ids(id + 10), role: 'assistant', text, emotion: 'idle', created_at: '2026-11-07T05:00:00Z' }],
});

async function historyFixture() {
  const preferences = { companionEnabled: true, todoEnabled: false }, nextPage = Promise.withResolvers();
  const recent = conversation(20, 'A recent simulated conversation.'), older = conversation(21, 'An older simulated conversation.');
  const f = await harness({
    uiLanguage: 'en', extensions: [companion, todo], preferences,
    extensionResponse: async (url, request) => {
      if (url === '/api/companion/presence') return { status: 200, value: { owner: true, pending_event_id: null } };
      if (url.startsWith('/api/companion/history')) {
        if (new URL(url, 'http://fixture').searchParams.has('before')) return nextPage.promise;
        return { status: 200, value: { threads: [recent], has_more: true, before: 'synthetic-cursor', availability: { ready: true } } };
      }
      if (url.startsWith('/api/todos')) return { status: 200, value: { schema_version: 1, date: new URL(url, 'http://fixture').searchParams.get('date'), revision: 1, entries: [], enabled: preferences.todoEnabled, viewOnly: false } };
      assert.equal(request.method, undefined, 'the synthetic lifecycle check never sends chat or generation requests');
      return null;
    },
  });
  const root = () => f.nodes.get('journal').querySelector('.companion-root');
  const menu = () => root()?.querySelector('.companion-menu');
  const item = label => menu()?.children.find(node => node.textContent.includes(label));
  async function openHistory() {
    await root().dispatch('contextmenu', { type: 'contextmenu', target: root().querySelector('.companion-pet'), clientX: 120, clientY: 180, preventDefault() {}, stopPropagation() {} });
    await item(companionText('en').history).click();
    await f.turn();
  }
  return { f, preferences, nextPage, recent, older, root, menu, item, openHistory };
}

test('a real preferences poll can change another feature without closing companion history pagination', async () => {
  const { f, preferences, nextPage, older, root, menu, item, openHistory } = await historyFixture();
  await openHistory();
  const historyMenu = menu(), paging = item(companionText('en').older).click();
  await f.turn();
  assert.ok(f.calls.some(url => url.includes('before=synthetic-cursor')));

  // The real Todo configure changes both its enable state and timeline layout.
  preferences.todoEnabled = true;
  await f.session.poll(true);
  assert.equal(f.nodes.get('stage').querySelector('.todo-document').hidden, false);
  assert.equal(menu(), historyMenu, 'an unrelated configure result must not dismiss the live history menu');
  assert.equal(root().hidden, false);

  nextPage.resolve({ status: 200, value: { threads: [older], has_more: false } });
  await paging;await f.turn();
  assert.equal(menu(), historyMenu);
  assert.ok(item(older.messages[0].text), 'the pending page still renders into the same menu after the poll');

  preferences.todoEnabled = false;
  await f.session.poll(true);
  assert.equal(f.nodes.get('stage').querySelector('.todo-document').hidden, true);
  assert.equal(menu(), historyMenu, 'disabling an unrelated owner dismisses only its own UI');
  assert.equal(f.calls.some(url => /\/api\/companion\/(?:say|chat|proactive)$/.test(url)), false);
});

test('disabling the companion through the real app poll dismisses its menu and rejects a late history page', async () => {
  const { f, preferences, nextPage, older, root, menu, item, openHistory } = await historyFixture();
  await openHistory();
  const paging = item(companionText('en').older).click();
  await f.turn();
  const page = f.transports.find(call => call.url.includes('before=synthetic-cursor'));
  assert.equal(page.options.signal.aborted, false);

  preferences.companionEnabled = false;
  await f.session.poll(true);
  assert.equal(root().hidden, true);
  assert.equal(menu(), null, 'the disabled extension still dismisses its own menu');
  assert.equal(page.options.signal.aborted, true);

  nextPage.resolve({ status: 200, value: { threads: [older], has_more: false } });
  await paging;await f.turn();
  assert.equal(menu(), null);
  assert.equal(root().hidden, true);
  assert.doesNotMatch(root().textContent, /An older simulated conversation/);
});

async function automaticRefreshFixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'companion-startup-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const localRoot = path.join(root, '.local');
  const config = { workspaceRoot: root, scriptsRoot: root, localRoot, runtimeRoot: localRoot, dataRoot: path.join(root, 'data') };
  // The real browser module records its opening time. Keep the service clock
  // later than that time and its simulated twelve-minute interval away from
  // the 04:00 diary boundary, regardless of when this suite is run.
  const calendar = new Date();
  let now = Date.UTC(calendar.getUTCFullYear(), calendar.getUTCMonth(), calendar.getUTCDate() + 1, 12);
  const service = createCompanionService({
    clock: () => now,
    enabled: async () => true,
    snapshot: async () => ({ projects: new Map(), fingerprint: 'empty', history: { metadata: { today: '2026-11-13' } } }),
    generate: async () => assert.fail('An empty diary needs no project remark.'),
  });
  const action = { action: 'refresh', action_id: ids(40), state: 'running', started_at: new Date(now).toISOString() };
  const status = { state: 'idle', timeline_revision: 'one', source_epoch: 'four', auto_refresh_on_open: true };
  const requests = [];
  const delivered = Promise.withResolvers();
  const f = await harness({
    uiLanguage: 'zh', extensions: [companion], preferences: { companionEnabled: true }, initialStatus: status,
    syncResponse: async () => ({ status: 202, value: { accepted: true, action: action.action, action_id: action.action_id } }),
    async extensionResponse(url, request) {
      if (url === '/api/companion/history') return { status: 200, value: { threads: [], availability: { ready: true } } };
      if (url === '/api/companion/presence' || url === '/api/companion/proactive') {
        const method = url.split('/').at(-1), body = JSON.parse(request.body);
        const value = await service[method](config, body);
        requests.push({ method, body, value });
        if (method === 'proactive') delivered.resolve();
        return { status: 200, value };
      }
      return null;
    },
  });
  const pet = f.nodes.get('journal').querySelector('.companion-root');
  assert.equal(pet.hidden, false);
  assert.equal(f.calls.filter(url => url === '/api/refresh').length, 1);
  assert.equal(f.calls.includes('/api/frontend-actions/consume'), false);
  const registered = requests.find(request => request.method === 'presence' && request.body.visible);
  assert.ok(registered, 'the reloaded page registered its companion');
  f.status = { ...status, state: 'running', data_action: action };
  return { f, pet, action, requests, delivered: delivered.promise, advance(ms) { now += ms; }, async completeSync(id) {
    await service.synchronized(config, { id, kind: 'sync', origin: 'background', completedAt: new Date(now).toISOString() });
  }, async complete() {
    const finishedAt = new Date(now).toISOString();
    await service.synchronized(config, { id: action.action_id, kind: action.action, origin: 'foreground', publishedAt: finishedAt, changedDiaryDates: [diaryDate(new Date(now))], changedDiaryIds: ['a@' + diaryDate(new Date(now))] });
    f.status = { ...status, state: 'completed', data_action: { ...action, state: 'completed', finished_at: finishedAt }, sync: { state: 'synced', pending: false } };
    await f.session.poll(true);
  } };
}

// This lifecycle fixture persists/reads real private event files; its budget
// includes concurrent-suite filesystem latency, not the simulated speech age.
test('a reloaded diary reports its recent automatic refresh after tab resume without replaying expired syncs', { timeout: 15000 }, async t => {
  const { f, pet, action, requests, delivered, advance, complete, completeSync } = await automaticRefreshFixture(t);
  await completeSync(ids(41));
  await f.setVisibility('hidden');
  await f.turn();

  advance(60_000);
  await completeSync(ids(42));
  advance(8 * 60_000);
  await complete();
  assert.equal(requests.filter(request => request.method === 'proactive').length, 0, 'a hidden tab does not claim the remark');

  advance(3 * 60_000);
  await f.setVisibility('visible');
  await f.session.poll(true);
  await delivered;
  await f.turn();
  const claimed = requests.filter(request => request.method === 'proactive');
  assert.deepEqual(claimed.map(request => request.body.event_id), [action.action_id]);
  assert.equal(pet.querySelector('.companion-sync-status').hidden, false);
  assert.equal(pet.querySelector('.companion-sync-status').textContent, companionText('zh').diaryUpdated);
  assert.equal(f.calls.filter(url => url === '/api/refresh').length, 1, 'returning to the tab does not start a second refresh');
});

test('explicitly hiding the companion suppresses the automatic refresh remark after showing it again', async t => {
  const { f, pet, requests, advance, complete } = await automaticRefreshFixture(t);
  const contextEvent = target => ({ type: 'contextmenu', target, clientX: 120, clientY: 180, preventDefault() {}, stopPropagation() {} });
  const character = pet.querySelector('.companion-pet');
  await pet.dispatch('contextmenu', contextEvent(character));
  const hide = pet.querySelector('.companion-menu').children.find(node => node.textContent === companionText('zh').hide);
  await hide.click();
  assert.equal(pet.hidden, true);
  await f.turn();

  advance(1);
  await complete();
  advance(1);
  const journal = f.nodes.get('journal');
  await journal.dispatch('contextmenu', contextEvent(journal));
  const show = journal.querySelector('.bubble-context-menu').children.find(node => node.textContent === companionText('zh').show);
  await show.click();
  await f.session.poll(true);
  assert.equal(pet.hidden, false);
  assert.equal(requests.filter(request => request.method === 'proactive').length, 0);
  assert.equal(pet.querySelector('.companion-sync-status').hidden, true);
});
