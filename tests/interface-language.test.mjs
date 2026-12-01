import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { harness } from './helpers/web-app.mjs';
import { startDemoServer } from '../app/demo/service.mjs';
import { scriptsRoot } from '../core/common.mjs';
import { saveInterfaceLanguage } from '../app/interface-language.mjs';

const menu = f => f.nodes.get('journal').querySelector('.bubble-context-menu');
const dialog = f => f.nodes.get('journal').querySelector('.interface-language-dialog');
async function chooser(f) {
  const target = f.nodes.get('journal');
  await target.dispatch('contextmenu', { target, clientX: 100, clientY: 100, preventDefault() {}, stopPropagation() {} });
  const item = menu(f)?.children.find(node => node.dataset.action === 'interface-language');
  assert.ok(item); await item.click(); return dialog(f);
}

for (const language of ['en', 'zh']) test(`frontend language chooser switches immediately, retains diary content and can follow system (${language})`, async () => {
  let preference = language;
  const f = await harness({ uiLanguage: language, systemLanguages: ['en-US'], extensionResponse: async (url, options) => url === '/api/interface-language' ? { status: 200, value: { uiLanguage: preference = JSON.parse(options.body).uiLanguage } } : null });
  const before = JSON.stringify(f.session.timeline);
  const panel = await chooser(f), select = panel.querySelector('.interface-language-control');
  assert.equal(select.value, language); assert.deepEqual(select.options.map(node => node.value), ['auto', 'zh', 'en']);
  select.value = language === 'en' ? 'zh' : 'en';
  await panel.querySelector('.bubble-save').click();
  assert.equal(f.language, language === 'en' ? 'zh-CN' : 'en');
  assert.equal(dialog(f), null); assert.equal(JSON.stringify(f.session.timeline), before);
  const next = await chooser(f); next.querySelector('.interface-language-control').value = 'auto'; await next.querySelector('.bubble-save').click();
  assert.equal(f.language, 'en'); assert.equal(preference, 'auto');
});

test('failed language writes keep the chosen value and original interface for retry; cancel never writes', async () => {
  let fail = true, writes = 0;
  const f = await harness({ uiLanguage: 'en', extensionResponse: async (url, options) => {
    if (url !== '/api/interface-language') return null;
    writes++; return fail ? { status: 503, value: {} } : { status: 200, value: JSON.parse(options.body) };
  } });
  let panel = await chooser(f); panel.querySelector('.interface-language-control').value = 'zh';
  await panel.querySelector('.bubble-save').click();
  assert.equal(f.language, 'en'); assert.equal(panel.querySelector('.interface-language-control').value, 'zh');
  assert.equal(panel.querySelector('.bubble-editor-state').hidden, false);
  fail = false; await panel.querySelector('.bubble-save').click(); assert.equal(f.language, 'zh-CN');
  panel = await chooser(f); panel.querySelector('.interface-language-control').value = 'en'; await panel.querySelector('.bubble-editor-buttons').children[0].click();
  assert.equal(writes, 2); assert.equal(f.language, 'zh-CN');
});

test('an older preference poll cannot undo a saved local language choice', async () => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers(); let reads = 0, preference = 'en';
  const f = await harness({ uiLanguage: 'en', preferencesResponse: async value => {
    const snapshot = { ...value, uiLanguage: preference };
    if (++reads === 2) { started.resolve(); await gate.promise; }
    return { status: 200, value: snapshot };
  }, extensionResponse: async (url, options) => url === '/api/interface-language' ? { status: 200, value: { uiLanguage: preference = JSON.parse(options.body).uiLanguage } } : null });
  const polling = f.session.poll(true); await started.promise;
  const panel = await chooser(f); panel.querySelector('.interface-language-control').value = 'zh'; await panel.querySelector('.bubble-save').click();
  assert.equal(f.language, 'zh-CN'); gate.resolve(); await polling;
  assert.equal(f.language, 'zh-CN');
});

test('view-only pages omit the language action and absent Chinese fonts disable the Chinese choice', async () => {
  const readonly = await harness({ initialStatus: { state: 'idle', view_only: true } });
  const target = readonly.nodes.get('journal');
  await target.dispatch('contextmenu', { target, preventDefault() {}, stopPropagation() {} });
  assert.equal(menu(readonly), null);
  const f = await harness({ chineseFontAvailable: false });
  const panel = await chooser(f);
  assert.equal(panel.querySelector('.interface-language-control').options.find(node => node.value === 'zh').disabled, true);
});

const keyEvent = (target, key) => ({ target, key, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, stopImmediatePropagation() {} });

test('language chooser uses the shared floating picker and skips unavailable options with the keyboard', async () => {
  const f = await harness({ uiLanguage: 'auto', chineseFontAvailable: false });
  const panel = await chooser(f), control = panel.querySelector('.interface-language-control'), list = panel.querySelector('.project-picker-options');
  assert.equal(panel.querySelector('select'), null);
  assert.equal(control.getAttribute('role'), 'combobox');
  assert.equal(list.getAttribute('role'), 'listbox');
  assert.equal(control.getAttribute('aria-controls'), list.id);
  assert.ok(control.querySelector('.project-picker-arrow'));
  await control.click();
  assert.equal(list.hidden, false); assert.equal(control.getAttribute('aria-expanded'), 'true');
  const chinese = control.options.find(option => option.value === 'zh');
  assert.equal(chinese.hidden, false); assert.equal(chinese.getAttribute('aria-disabled'), 'true');
  await chinese.click(); assert.equal(control.value, 'auto');
  await control.dispatch('keydown', keyEvent(control, 'ArrowDown'));
  assert.equal(control.getAttribute('aria-activedescendant'), control.options.find(option => option.value === 'en').id);
  await control.dispatch('keydown', keyEvent(control, 'Enter'));
  assert.equal(control.value, 'en'); assert.equal(list.hidden, true); assert.equal(f.activeElement, control);
  await panel.querySelector('.bubble-save').click(); assert.equal(f.language, 'en');
});

test('Escape and outside gestures dismiss the language list before the unchanged dialog', async () => {
  const f = await harness({ uiLanguage: 'en' });
  const panel = await chooser(f), control = panel.querySelector('.interface-language-control');
  await control.click();
  await f.documentEvent('keydown', keyEvent(control, 'Escape'));
  assert.equal(control.getAttribute('aria-expanded'), 'false'); assert.equal(dialog(f), panel);
  await control.click();
  const backdrop = f.nodes.get('journal').querySelector('.bubble-dialog-backdrop');
  await backdrop.dispatch('pointerdown', { target: backdrop, preventDefault() {} });
  assert.equal(control.getAttribute('aria-expanded'), 'false'); assert.equal(dialog(f), panel);
  await f.documentEvent('keydown', keyEvent(control, 'Escape')); assert.equal(dialog(f), null);
  assert.equal(f.transports.some(call => call.url === '/api/interface-language'), false);
});

test('language API persists only the preference, validates origin and remains isolated across demo pages', async t => {
  const root = await fs.mkdtemp(path.join(scriptsRoot, '.local', 'language-api-'));
  const service = await startDemoServer({ runtimeRoot: root });
  t.after(async () => { await service.close(); await fs.rm(root, { recursive: true, force: true }); });
  const base = service.url.replace(/\/$/, '');
  const post = (route, body, token, origin = base) => fetch(base + route, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...(token ? { 'x-aidiary-demo-session': token } : {}) }, body: JSON.stringify(body) });
  const token = async () => (await (await post('/api/demo/session', { locale: 'en' })).json()).token;
  const first = await token(), second = await token();
  const preferences = async key => (await (await fetch(base + '/api/preferences', { headers: { 'x-aidiary-demo-session': key } })).json()).uiLanguage;
  assert.equal((await post('/api/interface-language', { uiLanguage: 'zh' }, first, 'http://other.invalid')).status, 403);
  for (const body of [{ uiLanguage: 'fr' }, { uiLanguage: 'en', port: 90 }, [], null]) assert.equal((await post('/api/interface-language', body, first)).status, 400);
  assert.equal((await post('/api/interface-language', { uiLanguage: 'zh' }, first)).status, 200);
  assert.equal(await preferences(first), 'zh'); assert.equal(await preferences(second), 'en'); assert.equal(await preferences(await token()), 'en');
  await assert.rejects(saveInterfaceLanguage({ viewer: true }, { uiLanguage: 'en' }), { code: 'VIEW_ONLY' });
});
