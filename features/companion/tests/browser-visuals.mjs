// Explicit rendered acceptance; excluded from the automatic *.test.mjs suite.
// Tiny demo-only wrappers expose the real mounted feature/sprite controllers
// for lifecycle and expression assertions. Implementations and APIs stay real.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { randomUUID, createHash } from 'node:crypto';
import { startDemoServer } from '../../../app/demo/service.mjs';
import { getFeatures } from '../../../core/extensions.mjs';
import { scriptsRoot } from '../../../shared/paths.mjs';
import companion from '../index.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.AIDIARY_PLAYWRIGHT_MODULE || 'playwright');
const output = path.join(scriptsRoot, 'features', 'companion', 'history', '2026-11-23', 'character-polish');
await fs.mkdir(output, { recursive: true });
const temporary = path.join(scriptsRoot, '.local', 'companion-redesign', 'browser-temp');
await fs.mkdir(temporary, { recursive: true });
process.env.TEMP = temporary; process.env.TMP = temporary; process.env.TMPDIR = temporary;
const report = { checks: [], events: [], errors: [], forbidden: [], screenshots: [], scope: 'Real Edge rendering, frozen bilingual demo, optical sprite geometry, short windows, high DPI and 125% zoom-equivalent CSS viewport/DPR, synthetic placement blockers, no model/synchronization/personal data' };
report.spriteSha256 = Object.fromEntries(await Promise.all(['gpt', 'deepseek', 'claude'].map(async id => [id, createHash('sha256').update(await fs.readFile(new URL('../characters/' + id + '/character.png', import.meta.url))).digest('hex')])));
const feature = { ...companion, demo: { defaultEnabled: true, async initialize() { return { state: 'completed', simulated: true }; } } };
const service = await startDemoServer({ runtimeRoot: path.join(scriptsRoot, '.local', 'companion-redesign', 'visual-acceptance-' + randomUUID()), featureModules: getFeatures().map(value => value.id === companion.id ? feature : value) });
let browser, page, scenario;
const rootSelector = '.companion-root';
const labels = locale => locale === 'zh' ? { characters: '桌宠形象切换', apply: '应用', close: '关闭' } : { characters: 'Switch companion character', apply: 'Apply', close: 'Close' };
const profiles = [
  ...['en', 'zh'].flatMap(locale => [1280, 390].map(width => ({ id: `${locale}-${width}`, locale, width, height: width === 390 ? 844 : 800, deviceScaleFactor: 1, standard: true }))),
  { id: 'zh-320-short-dpr2', locale: 'zh', width: 320, height: 480, deviceScaleFactor: 2 },
  { id: 'en-1024-short', locale: 'en', width: 1024, height: 320, deviceScaleFactor: 1 },
  { id: 'zh-1280-dpr2', locale: 'zh', width: 1280, height: 800, deviceScaleFactor: 2 },
  { id: 'en-1024-125pct-equivalent', locale: 'en', width: 1024, height: 640, deviceScaleFactor: 1.25, zoomEquivalent: 1.25 },
];
const settle = async () => { await page.clock.runFor(50); await page.waitForTimeout(30); };
const snapshot = () => page.locator('.companion-frost').evaluate(node => { const r = node.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; });
const overlap = (first, second) => Math.max(0, Math.min(first.x + first.width, second.x + second.width) - Math.max(first.x, second.x)) * Math.max(0, Math.min(first.y + first.height, second.y + second.height) - Math.max(first.y, second.y));
const petFocus = async () => assert.equal(await page.evaluate(() => document.activeElement === document.querySelector('.companion-pet')), true, 'closing the character chooser restores pet keyboard focus');
async function bounded(selector, outer = null, margin = 0) {
  const result = await page.locator(selector).evaluate((node, { outer, margin }) => {
    const b = node.getBoundingClientRect(), parent = outer ? document.querySelector(outer).getBoundingClientRect() : { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
    return { left: b.left, top: b.top, right: b.right, bottom: b.bottom, bounds: parent.toJSON?.() || parent, inside: b.left >= parent.left + margin - 1 && b.top >= parent.top + margin - 1 && b.right <= parent.right - margin + 1 && b.bottom <= parent.bottom - margin + 1, overflow: node.scrollWidth > node.clientWidth + 1 };
  }, { outer, margin });
  assert.ok(result.inside, selector + ' stays in bounds: ' + JSON.stringify(result));
  assert.equal(result.overflow, false, selector + ' has no horizontal overflow');
  return result;
}
async function horizontalFit(selector, outer) {
  const result = await page.locator(selector).evaluate((node, outer) => {
    const b = node.getBoundingClientRect(), frame = document.querySelector(outer).getBoundingClientRect();
    return { inside: b.left >= frame.left - 1 && b.right <= frame.right + 1, overflow: node.scrollWidth > node.clientWidth + 1 };
  }, outer);
  assert.ok(result.inside && !result.overflow, selector + ' fits horizontally within its scrollable dialog');
}
async function measureSvg(locator) {
  return locator.evaluate(async node => {
    if (node.tagName.toLowerCase() !== 'svg') throw new Error('Expected the shared SVG character renderer');
    const frame = node.querySelector('.companion-sprite-frame'), picture = frame?.querySelector('image');
    if (!frame || !picture) throw new Error('The renderer must expose its actual clipped atlas frame');
    const values = frame.getAttribute('viewBox').trim().split(/\s+/).map(Number);
    const [column, row, viewWidth, viewHeight] = values;
    const image = new Image(); image.src = picture.getAttribute('href') || picture.getAttributeNS('http://www.w3.org/1999/xlink', 'href'); await image.decode();
    const cell = image.naturalWidth / 2, canvas = document.createElement('canvas'); canvas.width = canvas.height = cell;
    canvas.getContext('2d').drawImage(image, column * cell, row * cell, cell, cell, 0, 0, cell, cell);
    const rgba = canvas.getContext('2d').getImageData(0, 0, cell, cell).data;
    let left = cell, top = cell, right = 0, bottom = 0, mass = 0, sumX = 0;
    // Independent decoding of the source PNG, rather than trusting framing
    // metadata or repeating the renderer's geometry helper.
    for (let y = 0; y < cell; y++) for (let x = 0; x < cell; x++) {
      const alpha = rgba[(y * cell + x) * 4 + 3]; mass += alpha; sumX += (x + 0.5) * alpha; if (alpha < 16) continue;
      left = Math.min(left, x); top = Math.min(top, y); right = Math.max(right, x + 1); bottom = Math.max(bottom, y + 1);
    }
    if (!mass) throw new Error('The rendered expression contains no visible pixels');
    const matrix = frame.getScreenCTM(), outerMatrix = node.getScreenCTM(), outer = node.getBoundingClientRect();
    const point = (m, x, y) => ({ x: m.a * x + m.c * y + m.e, y: m.b * x + m.d * y + m.f });
    const l = point(matrix, column + left / cell, row + top / cell), r = point(matrix, column + right / cell, row + bottom / cell);
    const center = point(matrix, column + sumX / mass / cell, row + top / cell);
    const expectedCenter = point(outerMatrix, 56, 0), expectedBaseline = point(outerMatrix, 0, 122);
    return { frame: values, sourceSize: image.naturalWidth, preserveAspectRatio: node.getAttribute('preserveAspectRatio'), viewBox: node.getAttribute('viewBox'),
      innerWidth: Number(frame.getAttribute('width')), innerHeight: Number(frame.getAttribute('height')),
      scaleX: Math.hypot(matrix.a, matrix.b), scaleY: Math.hypot(matrix.c, matrix.d),
      outer: { x: outer.x, y: outer.y, width: outer.width, height: outer.height },
      visible: { left: l.x, top: l.y, right: r.x, bottom: r.y, centerX: center.x, width: r.x - l.x, height: r.y - l.y },
      expectedCenterX: expectedCenter.x, expectedBaseline: expectedBaseline.y,
      centerError: center.x - expectedCenter.x, baselineError: r.y - expectedBaseline.y,
      normalized: { centerX: (center.x - outer.x) / outer.width, bottom: (r.y - outer.y) / outer.height, height: (r.y - l.y) / outer.height }, viewWidth, viewHeight,
    };
  });
}
function assertSvg(measured, label) {
  assert.equal(measured.viewBox, '0 0 112 128', label + ' shares the character coordinate space');
  assert.equal(measured.preserveAspectRatio, 'xMidYMid meet', label + ' preserves its proportions');
  assert.equal(measured.viewWidth, 1); assert.equal(measured.viewHeight, 1);
  assert.ok(Math.abs(measured.innerWidth - measured.innerHeight) < 0.001, label + ' draws a square atlas cell');
  assert.ok(Math.abs(measured.scaleX / measured.scaleY - 1) < 0.001, label + ' has no geometric stretching');
  assert.ok(Math.abs(measured.centerError) <= 1.5, label + ' centers visible alpha mass: ' + measured.centerError);
  assert.ok(Math.abs(measured.baselineError) <= 1.5, label + ' aligns the visible feet: ' + measured.baselineError);
  const { visible, outer } = measured;
  assert.ok(visible.left >= outer.x - 0.5 && visible.top >= outer.y - 0.5 && visible.right <= outer.x + outer.width + 0.5 && visible.bottom <= outer.y + outer.height + 0.5, label + ' does not clip opaque pixels');
}
async function expressionGeometry(id) {
  const expressions = [];
  for (const [index, emotion] of ['idle', 'happy', 'concerned', 'thinking'].entries()) {
    await page.evaluate(emotion => globalThis.__companionVisualSprite.setEmotion(emotion), emotion);
    const measured = await measureSvg(page.locator('.companion-pet .companion-sprite'));
    assert.deepEqual(measured.frame.slice(0, 2), [index % 2, Math.floor(index / 2)], id + ' selects the intended expression');
    assertSvg(measured, id + '/' + emotion); expressions.push({ emotion, ...measured });
  }
  const baselines = expressions.map(expression => expression.visible.bottom), centers = expressions.map(expression => expression.visible.centerX);
  assert.ok(Math.max(...baselines) - Math.min(...baselines) <= 1.5, id + ' does not jump vertically between expressions');
  assert.ok(Math.max(...centers) - Math.min(...centers) <= 1.5, id + ' does not jump horizontally between expressions');
  const scales = expressions.map(expression => expression.scaleX);
  assert.ok(Math.max(...scales) - Math.min(...scales) <= 0.001, id + ' retains one scale between expressions');
  await page.evaluate(() => globalThis.__companionVisualSprite.setEmotion(document.querySelector('.companion-root').dataset.emotion));
  return expressions;
}
async function capture(filename) {
  await page.evaluate(() => { if (!document.querySelector('.companion-character-dialog')) document.activeElement?.blur(); });
  await settle();
  const frame = await snapshot(), viewport = page.viewportSize();
  const clip = /-(?:deepseek|claude)\.png$/.test(filename) ? { x: Math.max(0, frame.x - 50), y: Math.max(0, frame.y - 50), width: Math.min(viewport.width - Math.max(0, frame.x - 50), frame.width + 100), height: Math.min(viewport.height - Math.max(0, frame.y - 50), frame.height + 100) } : undefined;
  await page.screenshot({ path: path.join(output, filename), animations: 'disabled', ...(clip ? { clip } : {}) });
  report.screenshots.push(filename);
}
async function openChooser(source = 'pet') {
  if (source === 'background') {
    await page.locator('#timeline-scroll').focus(); await page.keyboard.press('Shift+F10');
    await page.getByRole('menuitem', { name: labels(scenario.locale).characters, exact: true }).click();
  } else {
    await page.locator('.companion-pet').click({ button: 'right' });
    await page.locator('.companion-menu').getByRole('menuitem', { name: labels(scenario.locale).characters, exact: true }).click();
  }
  await page.locator('.companion-character-option').nth(2).waitFor();
  assert.equal(await page.locator('.companion-character-option').count(), 3);
  await bounded('.companion-character-dialog');
  await horizontalFit('.companion-character-options', '.companion-character-dialog');
  const names = await page.locator('.companion-character-option').evaluateAll(nodes => Object.fromEntries(nodes.map(node => [node.dataset.character, node.querySelector('.companion-character-name').textContent.trim()])));
  assert.equal(Object.values(names).some(name => /GPT|Claude|DeepSeek/i.test(name)), false, 'display names contain no model brands');
  if (scenario.locale === 'zh') assert.deepEqual(names, { gpt: '龙族少女', claude: '高冷大小姐', deepseek: '蓝色大飞鱼' });
}
async function selectCharacter(id) {
  await page.locator(`.companion-character-option[data-character="${id}"]`).click();
  const saved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/companion/characters' && response.request().method() === 'POST');
  await page.getByRole('button', { name: labels(scenario.locale).apply, exact: true }).click();
  const response = await saved; assert.equal(response.status(), 200); assert.equal((await response.json()).selected, id);
  await page.locator('.companion-character-overlay').waitFor({ state: 'detached' });
  await petFocus();
  assert.equal(await page.locator(rootSelector).getAttribute('data-character'), id);
  const persisted = await page.evaluate(async () => {
    const { api, host } = globalThis.__companionVisualTest;
    const saved = await host.api('/api/companion/characters'), preferences = await host.api('/api/preferences');
    await api.configure(preferences); await api.poll();
    return { selected: saved.selected, preference: preferences.companionCharacter, current: document.querySelector('.companion-root').dataset.character };
  });
  assert.deepEqual(persisted, { selected: id, preference: id, current: id });
  return persisted;
}
async function actualMotion(id) {
  const changePreference = async reduced => {
    await page.evaluate(() => { globalThis.__visualMediaChanged = false; const query = matchMedia('(prefers-reduced-motion: reduce)'); query.addEventListener('change', () => { globalThis.__visualMediaChanged = true; }, { once: true }); });
    await page.emulateMedia({ reducedMotion: reduced ? 'reduce' : 'no-preference' });
    await page.waitForFunction(() => globalThis.__visualMediaChanged, undefined, { polling: 20, timeout: 5000 });
    await settle();
  };
  await changePreference(false);
  await page.clock.fastForward(6600); await settle();
  const state = await page.locator(rootSelector).evaluate(node => ({ motion: node.dataset.motion, animation: getComputedStyle(node.querySelector('.companion-pet')).animationName, activeAnimations: node.querySelector('.companion-pet').getAnimations().map(animation => animation.animationName) }));
  assert.ok(state.motion, id + ' starts its scheduled gesture');
  assert.equal(state.animation, 'companion-' + state.motion);
  assert.ok(state.activeAnimations.includes(state.animation), id + ' renders an actual CSS animation');
  await changePreference(true);
  await page.waitForFunction(() => !document.querySelector('.companion-root').dataset.motion, undefined, { polling: 20, timeout: 3000 });
  const reduced = await page.locator(rootSelector).evaluate(node => ({ motion: node.dataset.motion || null, pet: getComputedStyle(node.querySelector('.companion-pet')).animationName, sprite: getComputedStyle(node.querySelector('.companion-sprite')).animationName }));
  assert.deepEqual(reduced, { motion: null, pet: 'none', sprite: 'none' });
  await page.clock.fastForward(17000); await settle(); assert.equal(await page.locator(rootSelector).getAttribute('data-motion'), null);
  return state;
}
async function injectBlocker() {
  return page.evaluate(() => {
    document.querySelector('#visual-placement-blocker')?.remove();
    const frame = document.querySelector('.companion-frost').getBoundingClientRect(), j = document.querySelector('#journal'), b = j.getBoundingClientRect();
    const article = document.createElement('article'); article.id = 'visual-placement-blocker'; article.textContent = 'Synthetic placement obstacle';
    Object.assign(article.style, { position: 'absolute', left: frame.x - b.x + 'px', top: frame.y - b.y + 'px', width: frame.width + 'px', height: frame.height + 'px', margin: '0', background: '#d8e1ed', pointerEvents: 'none' });
    j.append(article); return { x: frame.x, y: frame.y, width: frame.width, height: frame.height };
  });
}

try {
  browser = await chromium.launch({ channel: process.env.AIDIARY_BROWSER_CHANNEL || 'msedge', headless: true });
  report.browserVersion = browser.version();
  for (const profile of profiles) {
    scenario = { ...profile };
    const { locale, width } = profile;
    const context = await browser.newContext({ viewport: { width, height: profile.height }, deviceScaleFactor: profile.deviceScaleFactor, locale: locale === 'zh' ? 'zh-CN' : 'en-US', reducedMotion: 'reduce' });
    context.setDefaultTimeout(20000);
    await context.addInitScript(() => { Math.random = () => 0; });
    await context.route('**/*', async route => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin !== service.url || /^\/api\/(?:refresh|sync|push|update|frontend-actions)(?:\/|$)/.test(url.pathname) || /^\/api\/companion\/(?:say|chat|proactive)$/.test(url.pathname)) {
        report.forbidden.push({ scenario: { ...scenario }, method: request.method(), path: url.pathname }); return route.abort();
      }
      if (url.pathname === '/api/extensions') {
        const response = await route.fetch(), value = await response.json();
        return route.fulfill({ response, json: { ...value, extensions: value.extensions.map(extension => extension.id === 'companion' ? { ...extension, module: '/extensions/companion/visual-test-hook.js' } : extension) } });
      }
      if (url.pathname === '/extensions/companion/visual-test-hook.js') return route.fulfill({ contentType: 'text/javascript', body: `import {mount as realMount} from '/extensions/companion/index.js'; export function mount(host) { const api=realMount(host);globalThis.__companionVisualTest={api,host};return api; }` });
      if (url.pathname === '/extensions/companion/sprite.js' && !url.searchParams.has('original')) return route.fulfill({ contentType: 'text/javascript', body: `export * from '/extensions/companion/sprite.js?original=1'; import {createCompanionSprite as realCreate} from '/extensions/companion/sprite.js?original=1'; export function createCompanionSprite(...args) { const api=realCreate(...args);if(api.node.classList.contains('companion-sprite'))globalThis.__companionVisualSprite=api;return api; }` });
      return route.continue();
    });
    page = await context.newPage(); await page.clock.install();
    page.on('pageerror', error => report.errors.push({ scenario: { ...scenario }, message: error.message }));
    page.on('console', message => { if (message.type() === 'error') report.errors.push({ scenario: { ...scenario }, message: message.text() }); });
    page.on('response', response => { if (response.status() >= 400) report.errors.push({ scenario: { ...scenario }, status: response.status(), path: new URL(response.url()).pathname }); });
    await page.goto(service.url + '/?lang=' + locale); await page.locator('.companion-pet').waitFor(); await page.locator('.bubble').first().waitFor();
    await page.waitForFunction(() => document.querySelector('#journal').getAttribute('aria-busy') === 'false');
    await page.evaluate(() => document.fonts.ready); await settle();
    assert.equal(await page.locator(rootSelector).getAttribute('data-character'), 'gpt'); await bounded('.companion-frost', '#journal', 23);
    const pngs = await page.evaluate(async () => {
      const catalogue = await globalThis.__companionVisualTest.host.api('/api/companion/characters');
      return Promise.all(catalogue.characters.map(character => new Promise(resolve => { const image = new Image(); image.onload = () => resolve({ id: character.id, width: image.naturalWidth, height: image.naturalHeight }); image.onerror = () => resolve({ id: character.id, width: 0, height: 0 }); image.src = character.sprite; })));
    });
    assert.equal(pngs.length, 3); for (const png of pngs) assert.ok(png.width >= 128 && png.width === png.height, JSON.stringify(png));

    await openChooser('background');
    const previews = [];
    for (const id of ['gpt', 'deepseek', 'claude']) { const measured = await measureSvg(page.locator(`.companion-character-option[data-character="${id}"] .companion-character-preview`)); assertSvg(measured, id + '/preview'); previews.push({ id, ...measured }); }
    const dialog = page.locator('.companion-character-dialog');
    await page.getByRole('button', { name: labels(locale).close, exact: true }).focus(); await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.closest('.companion-character-dialog') !== null), true, 'Tab stays inside the modal');
    await page.keyboard.press('Escape'); await dialog.waitFor({ state: 'detached' }); await petFocus();
    await openChooser('pet'); await selectCharacter('claude');
    const characters = [];
    for (const id of ['gpt', 'deepseek', 'claude']) {
      await openChooser('pet'); await selectCharacter(id);
      await bounded('.companion-frost', '#journal');
      const expressions = await expressionGeometry(id);
      if (profile.standard || id === 'deepseek') await capture(`${profile.id}-${id}.png`);
      const motion = await actualMotion(id); characters.push({ id, persisted: true, motion, expressions });
    }
    await openChooser('background'); await capture(`${profile.id}-chooser.png`); await page.keyboard.press('Escape'); await page.locator('.companion-character-dialog').waitFor({ state: 'detached' }); await petFocus();

    const beforeDrag = await snapshot(), pet = await page.locator('.companion-pet').boundingBox(), journal = await page.locator('#journal').boundingBox();
    const dx = beforeDrag.x - journal.x > 100 ? -55 : 55, dy = beforeDrag.y - journal.y > 110 ? -65 : 65;
    await page.mouse.move(pet.x + pet.width / 2, pet.y + pet.height / 2); await page.mouse.down(); await page.mouse.move(pet.x + pet.width / 2 + dx, pet.y + pet.height / 2 + dy, { steps: 8 }); await page.mouse.up(); await settle();
    const dragged = await snapshot(); report.events.push({ scenario: { ...scenario }, step: 'drag', beforeDrag, dragged, pet, journal, dx, dy }); assert.ok(Math.hypot(dragged.x - beforeDrag.x, dragged.y - beforeDrag.y) >= 25, 'pointer dragging moves the frame: ' + JSON.stringify({ beforeDrag, dragged }));
    assert.equal(await page.locator('.companion-compose').evaluate(node => node.hidden), true, 'dragging does not open a chat');
    await page.evaluate(async () => { const { api, host } = globalThis.__companionVisualTest; await api.poll(); await api.configure(await host.api('/api/preferences')); }); await settle();
    assert.deepEqual(await snapshot(), dragged, 'ordinary polling and configure preserve the manual position');

    // Synthetic isolation makes the zero-occlusion expectation unambiguous.
    await page.evaluate(() => { for (const node of document.querySelectorAll('#timeline-scroll,.timeline-overview')) node.style.setProperty('visibility', 'hidden', 'important'); });
    const refreshBlocker = await injectBlocker();
    await page.evaluate(() => globalThis.__companionVisualTest.api.refresh()); await settle();
    const refreshed = await snapshot(); assert.equal(overlap(refreshed, refreshBlocker), 0, 'feature refresh avoids a newly occupied place'); await bounded('.companion-frost', '#journal', 23);
    const resizeBlocker = await injectBlocker();
    await page.setViewportSize({ width: width - 10, height: scenario.height - 30 }); await page.clock.runFor(200); await settle();
    const resized = await snapshot(); assert.equal(overlap(resized, resizeBlocker), 0, 'window resize searches again'); await bounded('.companion-frost', '#journal', 23);

    // A full demo reload deliberately gets a new, reset session. The new page
    // also starts with a blocker before the real feature mount is invoked.
    await page.addInitScript(() => { document.addEventListener('DOMContentLoaded', () => {
      const journal = document.querySelector('#journal'); if (!journal) return;
      for (const node of document.querySelectorAll('#timeline-scroll,.timeline-overview')) node.style.setProperty('visibility', 'hidden', 'important');
      const article = document.createElement('article'); article.id = 'reload-placement-blocker'; article.textContent = 'Synthetic reload obstacle';
      Object.assign(article.style, { position: 'absolute', right: '24px', bottom: '24px', width: '148px', height: '164px', margin: '0', background: '#d8e1ed' }); journal.append(article);
    }); });
    await page.reload(); await page.locator('.companion-pet').waitFor(); await page.locator('.bubble').first().waitFor({ state: 'attached' }); await page.waitForFunction(() => document.querySelector('#journal').getAttribute('aria-busy') === 'false'); await settle();
    assert.equal(await page.locator(rootSelector).getAttribute('data-character'), 'gpt', 'new demo page resets its isolated preference');
    const reloadBlocker = await page.locator('#reload-placement-blocker').boundingBox(); assert.equal(overlap(await snapshot(), reloadBlocker), 0, 'reload performs automatic placement around new content');
    assert.equal(await page.evaluate(() => localStorage.length), 0, 'the demo never writes personal browser storage');
    report.checks.push({ ...scenario, pngs, previews, characters, backgroundAndPetMenu: true, tabAndEscape: true, noOverflow: true, dragPreservedOnPoll: true, refreshRepositions: true, resizeRepositions: true, reloadRepositionsAndDemoResets: true, demoStorageIsolated: true });
    process.stdout.write(JSON.stringify({ scenario, passed: true }) + '\n');
    await context.close();
  }
  assert.deepEqual(report.errors, []); assert.deepEqual(report.forbidden, []);
  await fs.rm(path.join(output, 'failure.png'), { force: true });
} catch (error) {
  report.errors.push({ scenario, message: error.message, stack: error.stack });
  await page?.screenshot({ path: path.join(output, 'failure.png') }).catch(() => {}); throw error;
} finally {
  await browser?.close(); await service.close();
  await fs.writeFile(path.join(output, 'browser-checks.json'), JSON.stringify(report, null, 2) + '\n');
}
process.stdout.write(JSON.stringify({ checks: report.checks.length, errors: report.errors, forbidden: report.forbidden, output }, null, 2) + '\n');
