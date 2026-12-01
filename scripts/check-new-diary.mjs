// Real-browser acceptance with the isolated demo; requires an installed Playwright.
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { scriptsRoot } from '../shared/paths.mjs';
import { startDemoServer } from '../app/demo/service.mjs';

const { chromium } = createRequire(import.meta.url)(process.env.AIDIARY_PLAYWRIGHT_MODULE || 'playwright');
const output = path.join(scriptsRoot, 'docs/history/2026-11-25-new-diary');
const runtime = path.join(scriptsRoot, '.local/tasks/new-diary/browser');
await fs.mkdir(output, { recursive: true });
const service = await startDemoServer({ runtimeRoot: runtime, openBrowser: false });
const report = { checks: [], errors: [], forbidden: [] };
let browser, activePage;
try {
  browser = await chromium.launch({ channel: process.env.AIDIARY_BROWSER_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chromium'), headless: true });
  for (const locale of ['zh', 'en']) for (const width of [1280, 390]) {
    const tag = `${locale}-${width}`, context = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 800 } });
    let token;
    await context.route('**/*', route => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin !== service.url || /^\/api\/(?:refresh|sync|push|update|frontend-actions)(?:\/|$)/.test(url.pathname)) {
        report.forbidden.push({ method: request.method(), path: url.pathname }); return route.abort();
      }
      token ||= request.headers()['x-aidiary-demo-session'];
      return route.continue();
    });
    const page = activePage = await context.newPage(); page.setDefaultTimeout(15000);
    page.on('pageerror', error => report.errors.push({ tag, message: error.message }));
    await page.addInitScript(() => { localStorage.setItem('new-diary-sentinel', 'preserve'); });
    await page.goto(`${service.url}/?lang=${locale}`, { waitUntil: 'networkidle' });
    await page.locator('.bubble').first().waitFor(); await page.evaluate(() => document.fonts.ready);
    const card = page.locator('.bubble').first();
    await card.dispatchEvent('contextmenu', { clientX: 170, clientY: 200, bubbles: true });
    await page.locator('[data-action="create-diary"]').click();
    const panel = page.locator('.manual-editor'); await page.locator('.manual-editor[aria-busy="false"]').waitFor();
    assert.ok(await panel.locator('.bubble-editor-items-heading').isVisible());
    assert.equal(await panel.locator('.bubble-edit-summary').getAttribute('aria-label'), locale === 'zh' ? '总概括' : 'Summary');
    await panel.locator('.project-picker-control').click(); await page.locator('.project-picker-option').first().click();
    await panel.locator('.manual-project-name').fill(locale === 'zh' ? '手动研究日记' : 'Manual research diary');
    await panel.locator('.manual-diary-date').fill('2026-10-20');
    const summary = locale === 'zh' ? '完成新建日记格式统一，验证保存与逐条编辑。' : 'Unified diary creation and verified saving and item editing.';
    const texts = locale === 'zh' ? ['新建日记使用总概括和有序分条目。', '保存后保留每个条目的用户来源和独立标识。'] : ['New diaries use a summary and an ordered detail list.', 'Saving preserves user attribution and independent item identities.'];
    await panel.locator('.bubble-edit-summary').fill(summary); await panel.locator('.bubble-edit-item').fill(texts[0]);
    await panel.locator('.bubble-add-item').click(); await panel.locator('.bubble-edit-item').nth(1).fill('Discard this detail');
    await panel.locator('.bubble-add-item').click(); await panel.locator('.bubble-edit-item').nth(2).fill(texts[1]);
    await panel.locator('.bubble-remove-item').nth(1).click();
    assert.deepEqual(await panel.locator('.bubble-edit-item').evaluateAll(nodes => nodes.map(node => node.value)), texts);
    assert.deepEqual(await panel.locator('.bubble-editor-item-number').allTextContents(), locale === 'zh' ? ['条目 1', '条目 2'] : ['Item 1', 'Item 2']);
    await page.keyboard.press('Escape'); assert.equal(await panel.count(), 1, 'Escape preserves the draft');
    await panel.locator('.bubble-editor-content').evaluate(node => { node.scrollTop = 0; });
    const box = await panel.boundingBox(), saveBox = await panel.locator('.bubble-save').boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= width + 1); assert.ok(saveBox.y + saveBox.height <= (width === 390 ? 844 : 800));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    await page.screenshot({ path: path.join(output, `${tag}-create.jpg`), type: 'jpeg', quality: 86 });
    for (let index = 0; index < 8; index++) { await panel.locator('.bubble-add-item').click(); await panel.locator('.bubble-edit-item').last().fill(`Extra detail ${index}`); }
    const footerBefore = await panel.locator('.bubble-save').boundingBox();
    await panel.locator('.bubble-editor-content').evaluate(node => { node.scrollTop = node.scrollHeight; });
    assert.deepEqual(await panel.locator('.bubble-save').boundingBox(), footerBefore, 'long content scrolls without moving Save');
    for (let index = 0; index < 8; index++) await panel.locator('.bubble-remove-item').last().click();
    const createdResponse = page.waitForResponse(response => response.url().endsWith('/api/manual-records') && response.request().method() === 'POST');
    await panel.locator('.bubble-edit-item').last().focus(); await page.keyboard.press('Control+Enter');
    const response = await createdResponse; assert.equal(response.status(), 200); const created = await response.json();
    await panel.waitFor({ state: 'detached' }); await page.waitForLoadState('networkidle');
    const get = async route => { const response = await context.request.get(service.url + route, { headers: { 'x-aidiary-demo-session': token } }); assert.equal(response.status(), 200); return response.json(); };
    const route = `/api/bubble-edit?project=${created.project_id}&date=2026-10-20`, original = await get(route);
    assert.equal(original.summary, summary); assert.deepEqual(original.items.map(item => item.text), texts);
    assert.ok(original.items.every(item => /^user-/.test(item.id) && item.user_modified && !item.source_members.length));
    await page.locator(`#projects button.selected[data-project-id="${created.project_id}"]`).waitFor({ state: 'attached' });
    await page.waitForLoadState('networkidle');
    const newCard = page.locator(`.bubble[data-project-id="${created.project_id}"]`); await newCard.waitFor();
    if (await newCard.locator('.bubble-toggle').getAttribute('aria-expanded') !== 'true') await newCard.locator('.bubble-toggle').press('Enter');
    await newCard.locator('.diary-item').first().waitFor();
    assert.deepEqual(await newCard.locator('.diary-item').allTextContents(), texts.map(text => `${text} (${locale === 'zh' ? '用户' : 'user'})`));
    await page.waitForLoadState('networkidle');
    await newCard.dispatchEvent('contextmenu', { clientX: 170, clientY: 200, bubbles: true }); await page.locator('[data-action="edit"]').dispatchEvent('click');
    const edit = page.locator('.bubble-content-editor'); await page.locator('.bubble-content-editor[aria-busy="false"]').waitFor();
    const corrected = texts[0] + (locale === 'zh' ? '（已校正）' : ' (corrected)'); await edit.locator('.bubble-edit-item').first().fill(corrected);
    const editedResponse = page.waitForResponse(response => response.url().endsWith('/api/bubble-edit') && response.request().method() === 'POST');
    await edit.locator('.bubble-save').click(); assert.equal((await editedResponse).status(), 200); await edit.waitFor({ state: 'detached' });
    const after = await get(route); assert.equal(after.items[0].id, original.items[0].id); assert.equal(after.items[0].text, corrected); assert.equal(after.summary, summary);
    if (await page.locator('#sidebar-toggle').getAttribute('aria-expanded') === 'false') await page.locator('#sidebar-toggle').click();
    await page.locator('#search').focus(); await page.locator('#search').fill(corrected); assert.equal(await newCard.count(), 1);
    await page.locator('#search').fill('');
    assert.equal(await page.evaluate(() => localStorage.getItem('new-diary-sentinel')), 'preserve');
    await page.reload({ waitUntil: 'networkidle' }); await page.locator('.bubble').first().waitFor();
    assert.equal(await page.locator(`.bubble[data-project-id="${created.project_id}"]`).count(), 0, 'demo reload resets created data');
    report.checks.push({ locale, width, creation: true, orderedDetails: true, longFormFooter: true, keyboardSave: true, display: true, editIdentity: true, search: true, demoReset: true });
    process.stdout.write(`Passed ${tag}\n`); activePage = null; await context.close();
  }
  assert.deepEqual(report.errors, []); assert.deepEqual(report.forbidden, []);
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
} catch (error) {
  if (activePage) {
    await activePage.screenshot({ path: path.join(runtime, '..', 'browser-failure.png') }).catch(() => {});
    report.failure = await activePage.locator('.bubble').evaluateAll(nodes => nodes.map(node => ({ project: node.dataset.projectId, expanded: node.classList.contains('expanded'), text: node.textContent })));
  }
  throw error;
} finally {
  await browser?.close(); await service.close();
  await fs.writeFile(path.join(runtime, '..', 'browser-report.json'), JSON.stringify(report, null, 2) + '\n');
}
