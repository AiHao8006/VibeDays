// Development-only browser acceptance and README capture of the actual demo.
// Set AIDIARY_PLAYWRIGHT_MODULE to an installed Playwright module when needed.
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { scriptsRoot } from '../shared/paths.mjs';
import { startDemoServer } from '../app/demo/service.mjs';
import { DEMO_ID, demoContent } from '../app/demo/seed.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.AIDIARY_PLAYWRIGHT_MODULE || 'playwright');
const output = path.join(scriptsRoot, 'docs', 'assets');
const evidence = path.join(scriptsRoot, '.local', 'demo-browser-acceptance');
const readme = await fs.readFile(path.join(scriptsRoot, 'README.md'), 'utf8');
const subtitle = readme.match(/^(\*{1,2})([^*\r\n]+)\1\r?$/m)?.[2];
assert.ok(subtitle, 'the README must declare the product subtitle');
await fs.mkdir(evidence, { recursive: true });
const service = await startDemoServer({ runtimeRoot: path.join(scriptsRoot, '.local', 'demo-capture'), openBrowser: false });
let browser, activePage, activeScenario;
const report = { dataset: DEMO_ID, date: new Date().toISOString(), checks: [], errors: [], forbidden: [], screenshots: [] };
try {
  browser = await chromium.launch({ channel: process.env.AIDIARY_BROWSER_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chromium'), headless: true });
  for (const locale of ['en', 'zh']) for (const width of [1280, 390]) {
    activeScenario = { locale, width };
    const context = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 800 }, locale: locale === 'zh' ? 'zh-CN' : 'en-US' });
    const events = [], pages = [];
    await context.route('**/*', route => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin !== service.url || /^\/api\/(?:refresh|sync|push|update|frontend-actions)(?:\/|$)/.test(url.pathname)) {
        report.forbidden.push({ method: request.method(), url: url.href }); return route.abort();
      }
      events.push({ method: request.method(), path: url.pathname, token: request.headers()['x-aidiary-demo-session'] || null });
      return route.continue();
    });
    context.on('page', page => { pages.push(page); page.on('pageerror', error => report.errors.push({ locale, width, message: error.message })); });
    const page = await context.newPage();
    page.setDefaultNavigationTimeout(120000);
    activePage = page;
    await page.addInitScript(() => {
      localStorage.setItem('aidiary-todo-height-v1', '345');
      sessionStorage.setItem('aidiary-reading-v1', 'formal-reading-sentinel');
      sessionStorage.setItem('aidiary-todo-drafts-v1', 'formal-drafts-sentinel');
    });
    const open = async current => {
      // The demo starts in English; the Chinese variant must be requested explicitly.
      await current.goto(service.url + (locale === 'zh' ? '/?lang=zh' : '/'), { waitUntil: 'networkidle' });
      await current.waitForSelector('.bubble');
      await current.waitForSelector('.todo-row');
      if (await current.locator('#sidebar-toggle').getAttribute('aria-expanded') === 'false') await current.locator('#sidebar-toggle').click();
      await current.evaluate(() => document.fonts.ready);
      assert.equal(await current.title(), 'VibeDays');
      assert.equal((await current.locator('#diary-title').innerText()).trim(), 'VibeDays');
      assert.equal((await current.locator('body').innerText()).includes(subtitle), false, 'the README subtitle must not appear in the interface');
    };
    await open(page);
    const expectedName = demoContent(locale).projects.find(project => project.id === 'paper-notes').name;
    assert.equal(await page.locator('html').getAttribute('lang'), locale === 'zh' ? 'zh-CN' : 'en');
    // The production sidebar discovers projects as date windows are loaded.
    const initiallyDiscovered = await page.locator('#projects button').count();
    assert.ok(initiallyDiscovered > 1 && initiallyDiscovered <= demoContent(locale).projects.length + 1);
    assert.equal(await page.locator('.todo-row.completed').count(), 2);
    assert.ok(await page.locator('.milestone-medal').count() > 0);
    assert.ok(await page.locator('.heartbeat').count() > 0 || await page.locator('[class*="heartbeat"]').count() > 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    assert.ok(await page.locator('#demo-banner').isVisible());
    assert.equal((await page.locator('#demo-banner').innerText()).trim(), locale === 'zh' ? '展示模式' : 'Demo mode');
    assert.equal(await page.locator('#demo-banner button, #demo-banner p').count(), 0);
    assert.deepEqual(await page.evaluate(() => {
      const font = selector => { const style = getComputedStyle(document.querySelector(selector)); return [style.fontFamily, style.fontSize, style.fontWeight]; };
      return font('#demo-name');
    }), await page.evaluate(() => { const style = getComputedStyle(document.querySelector('#search')); return [style.fontFamily, style.fontSize, style.fontWeight]; }));
    const token = events.find(event => event.path === '/api/timeline')?.token;
    assert.ok(token);
    const second = await context.newPage(); await open(second);
    const secondTokens = events.filter(event => event.path === '/api/timeline').map(event => event.token);
    assert.ok(secondTokens.some(value => value !== token));
    await second.close();

    // Exercise real desktop/narrow interaction, then reset before captures.
    if (await page.locator('#sidebar-toggle').getAttribute('aria-expanded') === 'false') await page.locator('#sidebar-toggle').click();
    await page.getByRole('button', { name: expectedName, exact: true }).click();
    await page.waitForFunction(() => document.getElementById('stage').dataset.view === 'project');
    assert.ok(await page.locator('.bubble').count() >= 6); // The real view virtualizes offscreen history.
    await page.locator('.bubble-toggle').first().click();
    await page.waitForSelector('.bubble.expanded .bubble-detail');
    assert.ok((await page.locator('.bubble.expanded .bubble-detail').innerText()).length > 50);
    await page.locator('.bubble.expanded .bubble-toggle').click();
    await page.waitForTimeout(300);
    const bubble = page.locator('.bubble').first();
    const original = await bubble.locator('.bubble-brief').innerText();
    await bubble.locator('.bubble-toggle').scrollIntoViewIfNeeded();
    await page.waitForTimeout(200);
    await bubble.locator('.bubble-toggle').focus(); await page.waitForTimeout(80); await page.keyboard.press('Shift+F10');
    await page.locator('[data-action="edit"]').click();
    await page.waitForFunction(() => {
      const save = document.querySelector('.bubble-save');
      return save && !save.disabled && document.querySelector('.bubble-content-editor')?.getAttribute('aria-busy') === 'false';
    });
    await page.locator('.bubble-edit-summary').fill('Demo edit · 体验修改');
    const detailInputs = page.locator('.bubble-edit-item'), originalItemCount = await detailInputs.count();
    assert.ok(originalItemCount > 0);
    assert.equal(await page.locator('.bubble-content-editor textarea').count(), originalItemCount + 1, 'one summary and one input per item');
    const removedText = originalItemCount > 1 ? await detailInputs.nth(1).inputValue() : null;
    await detailInputs.first().fill('Demo multiline detail\n第二行保留在同一条目');
    await page.locator('.bubble-add-item').click();
    assert.equal(await detailInputs.count(), originalItemCount + 1);
    await detailInputs.last().fill('Demo human addition\n手动新增的第二行');
    if (originalItemCount > 1) await page.locator('.bubble-remove-item').nth(1).click();
    assert.equal(await detailInputs.count(), originalItemCount + (originalItemCount > 1 ? 0 : 1));
    await page.keyboard.press('Control+s');
    await page.waitForSelector('.bubble-dialog-backdrop', { state: 'detached' });
    await page.waitForFunction(() => document.getElementById('bubbles').textContent.includes('Demo edit'));
    const savedBubble = page.locator('.bubble').filter({ hasText: 'Demo edit' }).first();
    if (!(await savedBubble.getAttribute('class')).split(/\s+/).includes('expanded')) await savedBubble.locator('.bubble-toggle').click();
    await page.waitForFunction(() => document.querySelector('.bubble.expanded .diary-items')?.textContent.includes('Demo human addition'));
    const savedItems = await page.locator('.bubble.expanded .diary-item').allTextContents();
    assert.ok(savedItems.some(text => text.includes('Demo multiline detail\n第二行保留在同一条目')));
    assert.ok(savedItems.some(text => text.includes('Demo human addition\n手动新增的第二行') && text.endsWith(locale === 'zh' ? '(用户)' : '(user)')));
    if (removedText) assert.ok(!savedItems.some(text => text.startsWith(removedText + ' (')));
    await page.locator('#timeline-scroll').focus(); await page.keyboard.press('Control+z');
    await page.waitForFunction(text => !document.getElementById('bubbles').textContent.includes(text), 'Demo edit');
    assert.ok((await page.locator('#bubbles').innerText()).includes(original));

    const todo = page.locator('.todo-text').first();
    await todo.click(); await todo.fill('Temporary demo todo'); await page.keyboard.press('Control+s');
    await page.waitForFunction(() => document.querySelector('.todo-text')?.value === 'Temporary demo todo');
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('.bubble'); await page.waitForSelector('.todo-row');
    assert.equal(await page.title(), 'VibeDays');
    assert.equal((await page.locator('#diary-title').innerText()).trim(), 'VibeDays');
    assert.equal((await page.locator('body').innerText()).includes(subtitle), false);
    assert.ok(!(await page.locator('.todo-text').evaluateAll(nodes => nodes.map(node => node.value))).includes('Temporary demo todo'));
    assert.ok(events.filter(event => event.path === '/api/timeline').at(-1).token !== token);
    const storage = await page.evaluate(() => ({ reading: sessionStorage.getItem('aidiary-reading-v1'), drafts: sessionStorage.getItem('aidiary-todo-drafts-v1'), height: localStorage.getItem('aidiary-todo-height-v1') }));
    assert.deepEqual(storage, { reading: 'formal-reading-sentinel', drafts: 'formal-drafts-sentinel', height: '345' });
    await page.locator('#sync').click();
    await page.mouse.move(width > 700 ? 600 : 300, 800);
    await page.locator('#timeline-scroll').focus();
    assert.ok((await page.locator('#status-detail').innerText()).length > 30);
    assert.ok(await page.evaluate(() => {
      const panel = document.getElementById('status-content');
      const detail = document.getElementById('status-detail');
      const handle = document.getElementById('sidebar-toggle').getBoundingClientRect();
      const original = detail.textContent;
      try {
        detail.textContent = `${original}\n`.repeat(40);
        return panel.contains(document.elementFromPoint(handle.x + handle.width / 2, handle.y + handle.height / 2));
      } finally {
        detail.textContent = original;
      }
    }), 'long sync details appear above the sidebar collapse control');
    await page.locator('#sync').click();

    // Load the earlier window through the actual timeline scrolling path.
    for (let index = 0; index < 10; index++) {
      await page.locator('#minimap').focus(); await page.keyboard.press('Home');
      await page.waitForTimeout(500);
      if (await page.locator('#mini-from').getAttribute('datetime') === '2026-08-27') break;
    }
    assert.equal(await page.locator('#mini-from').getAttribute('datetime'), '2026-08-27');
    assert.equal(await page.locator('#projects button').count(), demoContent(locale).projects.length + 1);
    await page.evaluate(() => { const node = document.getElementById('timeline-scroll'); node.scrollTop += 800; });
    await page.waitForTimeout(250);
    await page.mouse.move(width > 700 ? 600 : 300, 800);
    await page.locator('#timeline-scroll').focus();
    await page.waitForSelector('#status-content', { state: 'hidden' });
    assert.ok(await page.locator('.date-range-wave').count() > 0);
    if (await page.locator('#sidebar-toggle').getAttribute('aria-expanded') === 'false') await page.locator('#sidebar-toggle').click();
    await page.locator('#search').fill(locale === 'zh' ? '离线' : 'offline');
    await page.waitForTimeout(250);
    assert.ok(await page.locator('.bubble').count() > 0);
    await page.locator('#search').fill('');
    if (width <= 700) await page.locator('#sidebar-toggle').click();
    await page.waitForTimeout(250);
    await page.evaluate(() => { const node = document.getElementById('timeline-scroll'); node.scrollTop = node.scrollHeight; node.scrollLeft = 0; });
    await page.locator('#timeline-scroll').focus();
    await page.waitForTimeout(250);
    const suffix = locale === 'zh' ? 'zh-CN' : 'en';
    const allPath = path.join(width === 1280 ? output : evidence, `all-projects.${suffix}${width === 1280 ? '' : '.mobile'}.png`);
    await page.evaluate(() => document.activeElement?.blur());
    await page.screenshot({ path: allPath });
    if (await page.locator('#sidebar-toggle').getAttribute('aria-expanded') === 'false') await page.locator('#sidebar-toggle').click();
    await page.getByRole('button', { name: expectedName, exact: true }).click();
    await page.waitForFunction(() => document.getElementById('stage').dataset.view === 'project');
    await page.evaluate(() => { const node = document.getElementById('timeline-scroll'); node.scrollTop = 0; node.scrollLeft = 0; });
    await page.waitForTimeout(250);
    const projectPath = path.join(width === 1280 ? output : evidence, `project.${suffix}${width === 1280 ? '' : '.mobile'}.png`);
    await page.evaluate(() => document.activeElement?.blur());
    await page.screenshot({ path: projectPath });
    report.screenshots.push(allPath, projectPath);
    report.checks.push({ locale, width, checks: ['vibedays-title-and-heading', 'subtitle-readme-only', 'locale-matched-content', 'full-project-catalog', 'features', 'two-page-isolation', 'edit-save-undo', 'todo-save', 'reload-reset', 'demo-label-matches-search', 'formal-storage-unchanged', 'frozen-sync', 'sync-panel-above-sidebar-toggle', 'sixty-day-scroll', 'empty-date-fold', 'search', 'no-page-overflow'] });
    await context.close();
  }
  assert.deepEqual(report.errors, []); assert.deepEqual(report.forbidden, []);
} catch (error) {
  report.failure = { name: error.name, message: error.message };
  if (activePage && !activePage.isClosed()) {
    const screenshot = path.join(evidence, `failure.${activeScenario.locale}.${activeScenario.width}.png`);
    await activePage.screenshot({ path: screenshot }).then(() => { report.failure.screenshot = screenshot; }).catch(() => {});
    report.failure.dialog = await activePage.locator('.bubble-editor').innerText().catch(() => null);
  }
  throw error;
} finally {
  await browser?.close(); await service.close();
  await fs.writeFile(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2));
}
console.log(JSON.stringify({ passed: true, ...report }));
