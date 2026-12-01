// Development-only acceptance on the production browser app and frozen demo.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { startDemoServer } from '../app/demo/service.mjs';
import { scriptsRoot } from '../shared/paths.mjs';
import { DEFAULT_VISUAL_SCHEME, discoverVisualSchemes } from '../shared/visual-schemes.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.AIDIARY_PLAYWRIGHT_MODULE || 'playwright');
const writePreviews = process.argv.includes('--write-previews');
const sharp = writePreviews ? require(process.env.AIDIARY_SHARP_MODULE || 'sharp') : null;
const output = path.join(scriptsRoot, '.local', 'visual-schemes-qa');
await fs.mkdir(output, { recursive: true });
const service = await startDemoServer({ runtimeRoot: path.join(output, 'demo') });
// The chooser lists the installed catalogue in this order. The last optional scheme
// drives the stateful checks; every other optional scheme gets the switch and preview checks.
const schemes = (await discoverVisualSchemes(scriptsRoot)).map(scheme => scheme.id);
const optional = schemes.filter(id => id !== DEFAULT_VISUAL_SCHEME);
assert.ok(optional.length, 'Install at least one optional visual scheme to compare with Classic');
const primary = optional.at(-1);
const choiceIndex = id => schemes.indexOf(id);

const timelineElements = '.bubble, .bubble-toggle, .bubble-brief, .bubble-detail, .endpoint, #lines path, #lines line, #date-rail time, .todo-row, .todo-divider';
const snapshot = (page, timeline = timelineElements) => page.evaluate(timeline => {
  const metrics = selector => [...document.querySelectorAll(selector)].map(node => {
    const { x, y, width, height } = node.getBoundingClientRect();
    const { fontFamily, fontSize, fontWeight, lineHeight } = getComputedStyle(node);
    return [x, y, width, height, node.textContent, fontFamily, fontSize, fontWeight, lineHeight, node.getAttribute('d')];
  });
  return {
    timeline: metrics(timeline),
    sidebar: metrics('#sidebar button'),
    scroll: ['scrollTop', 'scrollLeft'].map(key => document.querySelector('#timeline-scroll')[key]),
  };
}, timeline);

async function open(page, locale) {
  await page.goto(service.url + '/?lang=' + locale);
  await page.waitForSelector('.bubble');
  await page.waitForSelector('.todo-row');
  await page.evaluate(() => document.fonts.ready);
  await page.waitForFunction(() => document.querySelector('#journal').getAttribute('aria-busy') === 'false');
}

async function openChooser(page, label, keyboard = true) {
  const timeline = page.locator('#timeline-scroll');
  if (keyboard) {
    await timeline.focus();
    await timeline.press('Shift+F10');
  } else {
    const point = await timeline.evaluate(node => {
      const { left, top, right, bottom } = node.getBoundingClientRect();
      for (let y = top + 16; y < bottom; y += 24) {
        for (let x = left + 16; x < right; x += 24) {
          const target = document.elementFromPoint(x, y);
          if (node.contains(target) && !target.closest('button, .bubble, .endpoint, [data-project-id]')) return { x, y };
        }
      }
      throw new Error('No timeline background hit target');
    });
    await page.mouse.click(point.x, point.y, { button: 'right' });
  }
  await page.getByRole('menuitem', { name: label, exact: true }).click();
  const dialog = page.locator('.visual-scheme-dialog');
  await dialog.locator('.visual-scheme-preview').first().waitFor();
  await page.waitForFunction(() => [...document.querySelectorAll('.visual-scheme-preview')].every(image => image.complete && image.naturalWidth === 960 && image.naturalHeight === 600));
  assert.equal(await dialog.locator('.visual-scheme-preview').count(), schemes.length);
  return dialog;
}

async function capture(page, filename, scheme) {
  await page.evaluate(() => document.activeElement?.blur());
  await page.locator('.edit-toast').waitFor({ state: 'hidden' });
  const image = await page.screenshot({ path: path.join(output, filename) });
  if (writePreviews && scheme) {
    await sharp(image).resize(960, 600).webp({ quality: 90 })
      .toFile(path.join(scriptsRoot, 'visual-schemes', scheme, 'preview.webp'));
  }
}

async function setFromOutsidePage(context, page, token, id) {
  assert.ok(token, 'The demo session must be initialized');
  const result = await context.request.post(service.url + '/api/visual-schemes', {
    headers: { Origin: service.url, 'x-aidiary-demo-session': token },
    data: { id },
  });
  assert.equal(result.status(), 200);
  await page.waitForSelector('html[data-visual-scheme="' + id + '"]');
}

let browser;
const errors = [];
try {
  browser = await chromium.launch({ channel: process.env.AIDIARY_BROWSER_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chromium'), headless: true });
  for (const locale of ['en', 'zh']) for (const width of [1280, 390]) {
    const context = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 800 }, locale: locale === 'zh' ? 'zh-CN' : 'en-US' });
    const names = locale === 'zh'
      ? { menu: '更改视觉方案', apply: '应用', saveFailed: '无法应用视觉方案，请重试。' }
      : { menu: 'Change visual scheme', apply: 'Apply', saveFailed: 'The visual scheme could not be applied. Try again.' };
    let writes = 0;
    const tokens = new Map();
    await context.route('**/*', route => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin !== service.url || /^\/api\/(sync|refresh|push|update|frontend-actions)(\/|$)/.test(url.pathname)) {
        errors.push(url.pathname);
        return route.abort();
      }
      if (url.pathname === '/api/visual-schemes' && request.method() === 'POST') writes++;
      const token = request.headers()['x-aidiary-demo-session'];
      if (token) tokens.set(request.frame().page(), token);
      return route.continue();
    });
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await open(page, locale);
    await page.mouse.move(0, 799);
    const id = () => page.locator('html').getAttribute('data-visual-scheme');
    const tag = locale + '-' + width;
    assert.equal(await id(), 'classic');
    const initial = await snapshot(page);
    const preview = width === 1280 && locale === 'en';
    await capture(page, tag + '-classic.png', preview ? 'classic' : null);
    let dialog = await openChooser(page, names.menu);
    const choices = dialog.locator('.visual-scheme-option');
    assert.equal(await choices.first().getAttribute('aria-pressed'), 'true');
    await choices.last().click();
    assert.equal(await id(), 'classic');
    assert.equal(writes, 0);
    await page.keyboard.press('Escape');
    assert.equal(await dialog.count(), 0);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'timeline-scroll');
    dialog = await openChooser(page, names.menu, false);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    await page.screenshot({ path: path.join(output, tag + '-chooser.png') });
    await choices.last().click();
    let releaseStaleRead;
    if (preview) {
      // A missing stylesheet must leave the stored preference and visible scheme alone.
      const failStyle = route => route.abort();
      await page.route(`**/visual-schemes/${primary}/style.css`, failStyle);
      await dialog.getByRole('button', { name: names.apply, exact: true }).click();
      await dialog.getByRole('alert').filter({ hasText: names.saveFailed }).waitFor();
      assert.equal(await id(), 'classic');
      assert.equal(writes, 0);
      await page.unroute(`**/visual-schemes/${primary}/style.css`, failStyle);
      const held = Promise.withResolvers();
      await page.route('**/api/preferences', async route => {
        const stale = await route.fetch();
        assert.equal((await stale.json()).visualScheme, 'classic');
        await new Promise(resolve => held.resolve(resolve));
        await route.fulfill({ response: stale });
      }, { times: 1 });
      releaseStaleRead = await held.promise;
    }
    await dialog.getByRole('button', { name: names.apply, exact: true }).click();
    await page.waitForSelector(`html[data-visual-scheme="${primary}"]`);
    assert.equal(await dialog.count(), 0);
    assert.equal(writes, 1);
    if (releaseStaleRead) {
      const stale = page.waitForResponse(response => new URL(response.url()).pathname === '/api/preferences');
      releaseStaleRead();
      await stale;
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await id(), primary, 'a stale poll must not revert a successful Apply');
    }
    assert.deepEqual(await snapshot(page), initial, tag + ' scheme switch must preserve positions, dimensions and content');
    await page.mouse.move(0, 799);
    await capture(page, `${tag}-${primary}.png`, preview ? primary : null);
    for (const other of optional.filter(scheme => scheme !== primary)) {
      dialog = await openChooser(page, names.menu);
      await choices.nth(choiceIndex(other)).click();
      await dialog.getByRole('button', { name: names.apply, exact: true }).click();
      await page.waitForSelector(`html[data-visual-scheme="${other}"]`);
      assert.equal(await dialog.count(), 0);
      await page.mouse.move(0, 799);
      assert.deepEqual(await snapshot(page), initial, `${tag} ${other} must preserve positions, dimensions and content`);
      await capture(page, `${tag}-${other}.png`, preview ? other : null);
    }
    const card = page.locator('.bubble').filter({ visible: true });
    await card.first().dispatchEvent('contextmenu', { clientX: 330, clientY: 160, bubbles: true });
    assert.equal(await page.getByRole('menuitem', { name: names.menu, exact: true }).count(), 0);
    await page.screenshot({ path: path.join(output, tag + '-menu.png') });
    await page.locator('[data-action="edit"]').click();
    await page.locator('.bubble-content-editor[aria-busy="false"]').waitFor();
    await page.screenshot({ path: path.join(output, tag + '-editor.png') });
    await page.keyboard.press('Escape');

    dialog = await openChooser(page, names.menu);
    await choices.first().click();
    await dialog.getByRole('button', { name: names.apply, exact: true }).click();
    await page.waitForSelector('html[data-visual-scheme="classic"]');
    dialog = await openChooser(page, names.menu);
    await choices.last().click();
    await dialog.getByRole('button', { name: names.apply, exact: true }).click();
    await page.waitForSelector(`html[data-visual-scheme="${primary}"]`);
    const other = await context.newPage();
    await open(other, locale);
    assert.equal(await other.locator('html').getAttribute('data-visual-scheme'), 'classic');
    await open(page, locale);
    assert.equal(await id(), 'classic');
    if (preview && writePreviews) {
      await openChooser(page, names.menu);
      await page.screenshot({ path: path.join(output, tag + '-chooser.png') });
      await page.keyboard.press('Escape');
    }
    if (preview) {
      await page.locator('.todo-row').first().scrollIntoViewIfNeeded();
      await page.waitForLoadState('networkidle');
      const todoElements = '.todo-row, .todo-divider';
      const todo = await snapshot(page, todoElements);
      await setFromOutsidePage(context, page, tokens.get(page), primary);
      assert.deepEqual(await snapshot(page, todoElements), todo, 'preference polling preserves the visible Todo section');
      await capture(page, `${tag}-todo-${primary}.png`);
      await page.locator('#projects button[data-project-id]').first().click();
      await page.waitForSelector('#stage[data-view="project"]');
      await page.locator('.bubble-toggle').first().click();
      await page.locator('.bubble.expanded .bubble-detail .bubble-meta').first().waitFor({ state: 'attached' });
      await page.waitForLoadState('networkidle');
      const project = await snapshot(page);
      await capture(page, `${tag}-project-${primary}.png`);
      await setFromOutsidePage(context, page, tokens.get(page), 'classic');
      assert.deepEqual(await snapshot(page), project, 'preference polling preserves the project timeline and expanded diary');
      await capture(page, tag + '-project-classic.png');
    }
    await context.close();
    console.log('Passed ' + tag);
  }
  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  await service.close();
}
