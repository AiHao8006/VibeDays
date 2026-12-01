import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot } from '../shared/paths.mjs';
import { discoverFrontendTests } from '../scripts/test-discovery.mjs';
import { createFrontendFixture, isVisible } from './helpers/frontend.mjs';

for (const width of [1280, 390]) for (const locale of ['en', 'zh']) {
  test(`browser-free ${width}px ${locale} shell supports reading, keyboard search and project navigation`, async t => {
    const page = await createFrontendFixture({ windowWidth: width, viewportWidth: width === 390 ? 292 : 800, uiLanguage: locale });
    t.after(() => page.close());
    assert.equal(page.language, locale === 'zh' ? 'zh-CN' : 'en');
    assert.ok(page.screen.queryAll('.bubble').length);
    assert.equal(page.screen.getById('loading').hidden, true);
    const toggle = page.screen.getById('sidebar-toggle');
    if (width === 390) await page.user.click(toggle);
    const search = page.screen.getByRole('searchbox');
    await page.user.key('/'); assert.equal(page.activeElement, search);
    const before = page.calls.length;
    await page.user.type(search, 'b');
    assert.equal(page.calls.length, before, 'typing searches current data without another API read');
    const project = page.screen.getById('projects').children.find(node => node.dataset.projectId === 'b');
    await page.user.click(project);
    assert.equal(page.session.selectedProject, 'b');
    page.api.assertCount('/api/projects/b/history', 1);
    if (width === 390) assert.equal(toggle.attributes['aria-expanded'], 'false');
    const snapshot = page.snapshot(page.screen.getById('journal'));
    assert.equal(snapshot.id, 'journal'); assert.ok(JSON.stringify(snapshot).includes('bubble'));
    page.api.assertNoWrites();
    assert.throws(() => page.screen.getById('misspelled-control'), /Missing frontend element/);
  });
}

test('strict frontend fixtures fail when an application root is missing from the actual HTML shell', async () => {
  const html = await fs.readFile(new URL('../web/index.html', import.meta.url), 'utf8');
  await assert.rejects(createFrontendFixture({ shellHtml: html.replace('id="sync"', 'id="broken-sync"') }), /null|sync/i);
  await assert.rejects(createFrontendFixture({ shellHtml: html.replace('id="sync"', 'id="status"') }), /Duplicate shell id/);
});

test('strict frontend fixtures preserve shell tags and nested parents instead of repairing invalid controls', async t => {
  const html = await fs.readFile(new URL('../web/index.html', import.meta.url), 'utf8');
  const modified = html
    .replace(/<button(\s+id="sync"[\s\S]*?)<\/button>/, '<div$1</div>')
    .replace('<span id="status-label">Connecting</span>', '<span id="shell-status-wrapper"><span id="status-label">Connecting</span></span>');
  const page = await createFrontendFixture({ shellHtml: modified });
  t.after(() => page.close());
  assert.equal(page.screen.getById('sync').tagName, 'DIV');
  assert.equal(page.screen.getById('sync').parent.id, 'status');
  assert.equal(page.screen.getById('status-label').parent.id, 'shell-status-wrapper');
  assert.throws(() => page.screen.getByRole('button', { name: 'Sync diary' }), /found 0/);
});

for (const scenario of [
  { system: 'en-US', font: true, preference: 'auto', expected: 'en' },
  { system: 'en-US', font: true, preference: 'zh', expected: 'zh-CN' },
  { system: 'zh-CN', font: true, preference: 'auto', expected: 'zh-CN' },
  { system: 'zh-CN', font: false, preference: 'auto', expected: 'en' },
  { system: 'zh-CN', font: false, preference: 'zh', expected: 'en' },
  { system: 'en-US', font: false, preference: 'zh', expected: 'en' },
]) {
  test(`browser-free locale ${scenario.system}, Chinese font ${scenario.font}, preference ${scenario.preference} resolves to ${scenario.expected}`, async t => {
    const page = await createFrontendFixture({ systemLanguages: [scenario.system], chineseFontAvailable: scenario.font, uiLanguage: scenario.preference });
    t.after(() => page.close());
    assert.equal(page.language, scenario.expected);
    if (scenario.expected === 'en') assert.doesNotMatch(page.document.body.textContent, /\p{Unified_Ideograph}/u);
  });
}

test('browser-free fault injection recovers the initial read and dispatches the ordinary sync control once', async t => {
  let unavailable = true;
  const page = await createFrontendFixture({ readStatus: url => unavailable && url.startsWith('/api/timeline') ? 503 : 200 });
  t.after(() => page.close());
  assert.equal(page.session.timeline, null);
  await page.user.hover(page.screen.getById('status'));
  const retry = page.screen.getByRole('button', { name: /Retry reading/ });
  assert.ok(page.screen.getByText('Retry reading') === retry);
  assert.ok(isVisible(retry));
  unavailable = false; await page.user.click(retry);
  assert.ok(page.session.timeline);
  await page.user.click(page.screen.getById('sync'));
  page.api.assertCount('/api/refresh', 1, 'POST');
  assert.equal(page.screen.getById('sync').attributes['aria-busy'], 'true');
});

test('browser-free demo uses its page session and cannot trigger collection, model or Git actions', async t => {
  const page = await createFrontendFixture({ demo: true });
  t.after(() => page.close());
  page.api.assertCount('/api/demo/session', 1, 'POST');
  assert.equal(page.language, 'en');
  assert.ok(isVisible(page.screen.getById('demo-banner')));
  await page.user.click(page.screen.getById('sync'));
  for (const route of ['/api/refresh', '/api/sync', '/api/push', '/api/frontend-actions/consume']) page.api.assertCount(route, 0);
  for (const { url, options } of page.transports.filter(call => call.url !== '/api/demo/session')) assert.equal(options.headers.get('x-aidiary-demo-session'), 'demo-fixture-token', url);
});

test('frontend discovery includes feature-owned helper graphs and excludes native test/build entrypoints', async () => {
  const files = (await discoverFrontendTests()).map(file => path.relative(scriptsRoot, file).replaceAll('\\', '/'));
  assert.ok(files.includes('tests/frontend-framework.test.mjs'));
  assert.ok(files.includes('features/todo/tests/app.test.mjs'));
  assert.ok(files.includes('features/companion/tests/app-lifecycle.test.mjs'));
  assert.ok(files.includes('tests/demo-web.test.mjs'));
  assert.equal(files.some(file => /desktop-(?:native|package|migrate|controller)\.test\.mjs$/.test(file)), false);
});
