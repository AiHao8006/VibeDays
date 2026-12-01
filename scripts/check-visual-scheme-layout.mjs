// Development-only rendered regression checks on the real app and frozen demo.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { startDemoServer } from '../app/demo/service.mjs';
import { scriptsRoot } from '../shared/paths.mjs';
import { discoverVisualSchemes } from '../shared/visual-schemes.mjs';

const { chromium } = createRequire(import.meta.url)(process.env.AIDIARY_PLAYWRIGHT_MODULE || 'playwright');
const output = path.join(scriptsRoot, '.local', 'visual-scheme-layout-qa');
await fs.mkdir(output, { recursive: true });
const service = await startDemoServer({ runtimeRoot: path.join(output, 'demo') });
const installed = await discoverVisualSchemes(scriptsRoot);
const report = { checks: [], errors: [], screenshots: [] };
let browser, activePage;
try {
  assert.ok(installed.some(scheme => scheme.id !== 'classic'), 'Install an optional visual scheme to verify Apply with the real preference write.');
  browser = await chromium.launch({ channel: process.env.AIDIARY_BROWSER_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chromium'), headless: true });
  for (const locale of ['en', 'zh']) {
    const context = await browser.newContext({ locale: locale === 'zh' ? 'zh-CN' : 'en-US' });
    let catalogue;
    await context.route('**/*', async route => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin !== service.url || /^\/api\/(refresh|sync|push|update|frontend-actions)(\/|$)/.test(url.pathname)) {
        report.errors.push(url.href);
        return route.abort();
      }
      if (url.pathname === '/api/visual-schemes' && request.method() === 'GET') {
        const response = await route.fetch(), value = await response.json();
        return route.fulfill({ response, json: { ...value, schemes: catalogue } });
      }
      return route.continue();
    });
    const page = activePage = await context.newPage();
    page.setDefaultTimeout(60000);
    page.on('pageerror', error => report.errors.push(error.message));
    for (const [width, height] of [[1280, 800], [390, 844], [320, 640], [1024, 420]]) {
      await page.setViewportSize({ width, height });
      for (const count of [1, 2, 3, 4, 7, 12]) {
        const selected = installed.at(-1);
        // Extra test catalogue entries reuse genuine previews. The last entry is
        // installed, so Apply still exercises real validation and persistence.
        catalogue = Array.from({ length: count }, (_, index) => index === count - 1 ? selected : {
          ...installed[index % installed.length], id: `layout-sample-${index}`,
          name: { en: 'A long visual scheme name that wraps onto another line ' + index, zh: '用于检查自动换行及卡片排列的较长视觉方案名称 ' + index },
        });
        await page.goto(service.url + '/?lang=' + locale);
        await page.locator('.bubble').first().waitFor();
        const timeline = page.locator('#timeline-scroll');
        await timeline.focus();
        await timeline.press('Shift+F10');
        await page.locator('[data-action="visual-scheme"]').click();
        const dialog = page.locator('.visual-scheme-dialog'), options = dialog.locator('.visual-scheme-option');
        await options.nth(count - 1).waitFor();
        await page.waitForFunction(() => [...document.querySelectorAll('.visual-scheme-preview')].every(image => image.complete && image.naturalWidth > 0));
        await page.evaluate(() => document.fonts.ready);
        assert.equal(await options.count(), count);
        const inspect = () => dialog.evaluate(panel => {
          const rect = node => { const { left, top, right, bottom, width, height } = node.getBoundingClientRect(); return { left, top, right, bottom, width, height }; };
          const list = panel.querySelector('.visual-scheme-options');
          return {
            panel: rect(panel), heading: rect(panel.querySelector('h2')), footer: rect(panel.querySelector('.bubble-editor-buttons')),
            list: { ...rect(list), clientHeight: list.clientHeight, scrollHeight: list.scrollHeight, scrollTop: list.scrollTop },
            choices: [...list.children].map(rect), images: [...list.querySelectorAll('img')].map(rect),
            overflowX: document.documentElement.scrollWidth > innerWidth, panelScroll: panel.scrollTop,
          };
        });
        const tag = `${locale}-${width}x${height}-${count}`;
        const before = await inspect();
        assert.ok(!before.overflowX && before.panel.left >= 0 && before.panel.right <= width && before.panel.top >= 0 && before.panel.bottom <= height, tag + ' stays inside viewport');
        assert.ok(before.heading.bottom <= before.list.top + 1 && before.list.bottom <= before.footer.top + 1 && before.footer.bottom <= before.panel.bottom, tag + ' list stays between heading and actions');
        for (let index = 0; index < count; index++) {
          const item = before.choices[index], image = before.images[index];
          assert.ok(Math.abs(image.width / image.height - 1.6) < .01, tag + ' preview ratio');
          assert.ok(image.left >= item.left && image.right <= item.right && image.top >= item.top && image.bottom <= item.bottom, tag + ' preview stays in its card');
          if (index) {
            const previous = before.choices[index - 1];
            assert.ok(item.top >= previous.bottom - 1 || item.left >= previous.right - 1, tag + ' cards never overlap');
          }
        }
        await options.last().focus();
        const after = await inspect();
        assert.deepEqual(after.heading, before.heading, tag + ' keyboard scrolling preserves heading');
        assert.deepEqual(after.footer, before.footer, tag + ' keyboard scrolling preserves actions');
        assert.equal(after.panelScroll, 0, tag + ' only the option list scrolls');
        assert.ok(after.choices.at(-1).bottom > after.list.top && after.choices.at(-1).top < after.list.bottom, tag + ' keyboard focus reveals the last option');
        await page.keyboard.press('Enter');
        assert.equal(await options.last().getAttribute('aria-pressed'), 'true');
        await dialog.locator('.visual-scheme-options').evaluate(list => { list.scrollTop = list.scrollHeight; });
        const end = await inspect();
        assert.ok(end.choices.at(-1).bottom <= end.list.bottom + 1, tag + ' the last caption is reachable by scrolling');
        if (count === 7) {
          const screenshot = path.join(output, tag + '.png');
          await page.screenshot({ path: screenshot });
          report.screenshots.push(screenshot);
        }
        await dialog.locator('.bubble-save').click();
        await page.waitForSelector(`html[data-visual-scheme="${selected.id}"]`);
        await dialog.waitFor({ state: 'detached' });
        report.checks.push(tag);
      }
      console.log(`Passed ${locale} ${width}x${height}: 1, 2, 3, 4, 7 and 12 options.`);
    }
    await context.close();
  }
  assert.deepEqual(report.errors, []);
  console.log(`Passed ${report.checks.length} rendered catalogue/layout scenarios; no page errors or external/model/Git requests.`);
} catch (error) {
  report.failure = error.message;
  if (activePage && !activePage.isClosed()) {
    await activePage.screenshot({ path: path.join(output, 'failure.png') }).catch(() => {});
    report.pageText = await activePage.locator('body').innerText().catch(() => '');
  }
  throw error;
} finally {
  await fs.writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  await browser?.close();
  await service.close();
}
