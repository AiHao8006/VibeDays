import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot } from '../shared/paths.mjs';
import { getFeatures } from '../core/extensions.mjs';
import { startDemoServer } from '../app/demo/service.mjs';
import { createFrontendFixture, isVisible } from './helpers/frontend.mjs';

const containsChinese = value => /\p{Script=Han}/u.test(typeof value === 'string' ? value : JSON.stringify(value));

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const runtimeRoot = await fs.mkdtemp(path.join(parent, 'demo-localization-'));
  const service = await startDemoServer({ runtimeRoot, openBrowser: false });
  t.after(async () => {
    await service.close();
    await fs.rm(runtimeRoot, { recursive: true, force: true });
  });
  async function request(route, options = {}, token) {
    const headers = new Headers(options.headers);
    headers.set('Origin', service.url);
    if (token) headers.set('x-aidiary-demo-session', token);
    const response = await fetch(service.url + route, { ...options, headers });
    const value = await response.json();
    return { status: response.status, value };
  }
  async function create(locale) {
    const result = await request('/api/demo/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ locale }) });
    assert.equal(result.status, 201);
    assert.equal(result.value.locale, locale);
    return result.value;
  }
  return { request, create };
}

test('real materialized English demo APIs keep source facts, task text and medals in English across both corpus windows', async t => {
  const f = await fixture(t);
  const en = await f.create('en'), zh = await f.create('zh');
  const routes = [
    '/api/preferences', '/api/status', '/api/manual-records', '/api/project-colors', '/api/project-icons',
    '/api/milestones', '/api/todos?date=2026-10-25', '/api/heartbeat?date=2026-10-25',
    '/api/timeline?from=2026-08-27&to=2026-09-26', '/api/timeline?from=2026-09-27&to=2026-10-25',
  ];
  for (const route of routes) {
    const { status, value } = await f.request(route, {}, en.token);
    assert.equal(status, 200, route);
    assert.equal(containsChinese(value), false, `English demo API leaked Chinese at ${route}`);
  }
  const chineseTimeline = await f.request('/api/timeline?from=2026-09-27&to=2026-10-25', {}, zh.token);
  assert.equal(chineseTimeline.status, 200);
  assert.equal(containsChinese(chineseTimeline.value.projects), true, 'explicit Chinese sessions retain their translated corpus');
  assert.equal(containsChinese((await f.request('/api/todos?date=2026-10-25', {}, zh.token)).value), true);
});

function assertEnglishRendered(page, context) {
  const inspect = node => {
    if (!isVisible(node)) return;
    for (const value of [node._textContent, node.value, node.title, node.placeholder, node.attributes?.['aria-label']]) {
      assert.equal(containsChinese(value || ''), false, `${context}: Chinese rendered in ${node.tagName}#${node.id || ''}`);
    }
    for (const child of node.children || []) inspect(child);
  };
  inspect(page.document.body);
}

for (const width of [1280, 390]) {
  test(`real English demo corpus and enabled feature APIs render English projects and original-source details at ${width}px`, async t => {
    const f = await fixture(t), session = await f.create('en');
    const preferences = (await f.request('/api/preferences', {}, session.token)).value;
    const responses = new Map();
    const page = await createFrontendFixture({
      // Exercise both the implicit English default and explicit English even
      // when a browser reports Chinese and can render Chinese fonts.
      demo: true, search: width === 1280 ? '' : '?lang=en', systemLanguages: ['zh-CN'], windowWidth: width,
      viewportWidth: width === 390 ? 292 : 800, viewportHeight: 800,
      extensions: getFeatures(), preferences,
      demoSessionResponse: async locale => {
        assert.equal(locale, 'en');
        return { status: 201, value: session };
      },
      extensionResponse: async (route, options) => {
        const result = await f.request(route, options, session.token);
        responses.set(route, result.value);
        return result;
      },
    });
    t.after(() => page.close());
    assert.equal(page.language, 'en');
    assert.equal(page.session.timeline.project_catalog.length, 32);
    assert.ok(page.screen.queryAll('.todo-document').length, 'the real Todo browser module is mounted');
    assertEnglishRendered(page, 'all projects');
    const projects = [...page.session.timeline.project_catalog];
    for (const project of projects) {
      await page.session.showProject(project.id);
      const history = responses.get(`/api/projects/${encodeURIComponent(project.id)}/history`);
      assert.ok(history?.days.length, project.name);
      const day = history.days.at(-1), row = day.projects.find(row => row.project_id === project.id);
      assert.ok(row, project.name);
      await page.session.toggleBubble(day.date, row);
      assert.ok(page.screen.queryAll('.bubble-detail').length, `source detail opened for ${project.name}`);
      assertEnglishRendered(page, project.name);
      page.session.closeBubble();
    }
    await page.session.showAll();
    await page.user.click(page.screen.getById('sync'));
    assertEnglishRendered(page, 'frozen sync explanation');
    for (const route of ['/api/push', '/api/refresh', '/api/sync', '/api/frontend-actions/consume']) page.api.assertCount(route, 0);
  });
}
