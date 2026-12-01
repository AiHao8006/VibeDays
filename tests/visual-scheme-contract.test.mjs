import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { scriptsRoot } from '../shared/paths.mjs';
import { discoverVisualSchemes } from '../shared/visual-schemes.mjs';
import { atomicJson } from '../core/common.mjs';
import { preferencesFile, readPreferencesDocument, withUserDataLock } from '../core/preferences.mjs';
import { startServer } from '../app/server.mjs';
import { startDemoServer } from '../app/demo/service.mjs';
import { copyRuntimeInstall } from './helpers/install.mjs';

async function fixture(t, { copy = false } = {}) {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const workspaceRoot = await fs.mkdtemp(path.join(parent, 'visual-scheme-contract-'));
  t.after(() => fs.rm(workspaceRoot, { recursive: true, force: true }));
  const installed = path.join(workspaceRoot, 'AIdiaryScripts');
  if (copy) await copyRuntimeInstall(installed);
  const modules = path.join(installed, 'visual-schemes');
  const add = async (id, name = { en: 'Sample scheme', zh: '示例方案' }) => {
    const directory = path.join(modules, id);
    await fs.mkdir(directory, { recursive: true });
    await atomicJson(path.join(directory, 'manifest.json'), { name });
    await fs.writeFile(path.join(directory, 'style.css'), ':root { --sample-style: #fff; }');
    await fs.writeFile(path.join(directory, 'preview.webp'), 'sample-preview');
    return directory;
  };
  await add('classic', { en: 'Classic', zh: '经典' });
  await add('another-style');
  const dataRoot = path.join(workspaceRoot, 'AIdiaryData'), localRoot = path.join(installed, '.local');
  await fs.mkdir(dataRoot);
  const config = { workspaceRoot, scriptsRoot: installed, dataRoot, localRoot, runtimeRoot: localRoot, sourceId: 'codex-test', sourceKind: 'codex', syncIntervalMs: 0, port: 0, featureModules: [] };
  return { config, add, modules };
}

const route = '/api/visual-schemes';
const get = (url, target = route, token) => fetch(url + target, { headers: token ? { 'x-aidiary-demo-session': token } : {} });
const post = (url, fields, { target = route, origin = url, token } = {}) => fetch(url + target, {
  method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...(token ? { 'x-aidiary-demo-session': token } : {}) }, body: JSON.stringify(fields),
});

test('directory-only schemes are discovered and selectable with a safe HTTP asset allowlist and versioned preference', async t => {
  const f = await fixture(t);
  const incomplete = await f.add('incomplete');
  await fs.unlink(path.join(incomplete, 'preview.webp'));
  await f.add('invalid-name', { en: 'Wrong locale list', zh: '错误', xx: 'Extra' });
  const extra = path.join(f.modules, 'classic', 'extra.css');
  await fs.writeFile(extra, 'local-development-only');
  assert.deepEqual((await discoverVisualSchemes(f.config.scriptsRoot)).map(scheme => scheme.id), ['classic', 'another-style']);
  await assert.rejects(discoverVisualSchemes(f.config.scriptsRoot, { strict: true }), { code: 'VISUAL_SCHEME_MODULE_INVALID' });
  const previouslyInstalled = { schema_version: 1, visualScheme: 'removed-scheme', uiLanguage: 'zh', unknownOwnerChoice: 'preserved' };
  await atomicJson(preferencesFile(f.config), previouslyInstalled);
  const service = await startServer(f.config, { openBrowser: false, update: false, api: {} });
  try {
    const { url } = service;
    const before = await (await get(url)).json();
    assert.equal(before.selected, 'classic');
    assert.equal(before.writable, true);
    assert.deepEqual(before.schemes.map(scheme => scheme.id), ['classic', 'another-style']);
    assert.deepEqual(await readPreferencesDocument(f.config), previouslyInstalled, 'fallback does not overwrite absent scheme IDs');
    assert.equal((await (await get(url, '/api/preferences')).json()).visualScheme, 'removed-scheme');
    for (const scheme of before.schemes) {
      const style = await get(url, scheme.stylesheet), image = await get(url, scheme.preview);
      assert.match(style.headers.get('content-type'), /^text\/css/);
      assert.match(await style.text(), /--sample-style/);
      assert.equal(image.headers.get('content-type'), 'image/webp');
      assert.equal(await image.text(), 'sample-preview');
      assert.equal((await fetch(url + scheme.preview, { method: 'HEAD' })).status, 200);
    }
    for (const target of ['manifest.json', 'extra.css', '%2E%2E/incomplete/style.css', '../incomplete/style.css']) assert.equal((await get(url, '/visual-schemes/classic/' + target)).status, 404);
    assert.equal((await post(url, { id: 'another-style' }, { origin: 'https://example.test' })).status, 403);
    for (const fields of [{ id: '../another-style' }, { id: 'incomplete' }, { id: 'unknown' }, { id: 'classic', extra: true }, ['classic'], null]) assert.equal((await post(url, fields)).status, 400);
    assert.equal((await post(url, { id: 'x'.repeat(1100) })).status, 413);
    await withUserDataLock(f.config, async () => {
      const busy = await post(url, { id: 'another-style' });
      assert.equal(busy.status, 409);
      assert.equal((await busy.json()).error, 'USER_DATA_BUSY');
    });
    const saved = await post(url, { id: 'another-style' });
    assert.equal(saved.status, 200);
    assert.equal((await saved.json()).selected, 'another-style');
    assert.equal((await (await get(url, '/api/preferences')).json()).visualScheme, 'another-style');
    const document = await readPreferencesDocument(f.config);
    assert.equal(document.visualScheme, 'another-style');
    assert.equal(document.unknownOwnerChoice, 'preserved');
    assert.equal(document.field_versions.visualScheme.updated_by, f.config.sourceId);
    assert.equal((await post(url, { id: 'another-style' })).status, 200);
    assert.deepEqual(await readPreferencesDocument(f.config), document);
    assert.equal((await fs.readdir(f.config.dataRoot)).includes('preferences'), false, 'visual changes touch only shared preferences');
  } finally { await service.close(); }
});

test('viewer and setup services offer readable previews and deny mutations', async t => {
  const f = await fixture(t);
  for (const config of [{ ...f.config, viewer: true }, { ...f.config, setupRequired: true }]) {
    const service = await startServer(config, { openBrowser: false, update: false, api: {} });
    try {
      const current = await (await get(service.url)).json();
      assert.equal(current.writable, false);
      assert.equal(current.selected, 'classic');
      assert.equal((await get(service.url, current.schemes[0].preview)).status, 200);
      assert.equal((await post(service.url, { id: 'another-style' })).status, config.viewer ? 403 : 409);
      assert.equal(await readPreferencesDocument(config), null);
    } finally { await service.close(); }
  }
});

test('the initial Classic stylesheet is still served if its preview is missing', async t => {
  const f = await fixture(t);
  await fs.unlink(path.join(f.modules, 'classic', 'preview.webp'));
  const service = await startServer(f.config, { openBrowser: false, update: false, api: {} });
  try {
    assert.equal((await (await get(service.url)).json()).selected, 'classic');
    assert.equal((await get(service.url, '/visual-schemes/classic/style.css')).status, 200);
    assert.equal((await get(service.url, '/visual-schemes/classic/preview.webp')).status, 404);
  } finally { await service.close(); }
});

test('the real visual scheme route uses isolated demo preferences and resets each page', async t => {
  const f = await fixture(t);
  const service = await startDemoServer({ ...f.config, runtimeRoot: path.join(f.config.localRoot, 'demo'), materialize: config => atomicJson(preferencesFile(config), { schema_version: 1, uiLanguage: config.demoLocale }) });
  try {
    const { url } = service;
    const token = async locale => {
      const response = await post(url, { locale }, { target: '/api/demo/session' });
      assert.equal(response.status, 201);
      return (await response.json()).token;
    };
    const first = await token('en'), second = await token('zh');
    assert.equal((await get(url)).status, 410);
    assert.equal((await (await get(url, route, first)).json()).writable, true);
    assert.equal((await post(url, { id: 'another-style' }, { token: first })).status, 200);
    assert.equal((await (await get(url, route, first)).json()).selected, 'another-style');
    assert.equal((await (await get(url, route, second)).json()).selected, 'classic');
    assert.equal((await (await get(url, route, await token('en'))).json()).selected, 'classic');
    assert.equal(await readPreferencesDocument(f.config), null);
  } finally { await service.close(); }
});

test('agent menu, explicit selection and settings apply share the installed catalogue and saved preference', async t => {
  const f = await fixture(t, { copy: true }), { config } = f;
  const { runAgentCommand } = await import(pathToFileURL(path.join(config.scriptsRoot, 'agent.mjs')).href);
  const initial = await runAgentCommand(['visual-scheme']);
  assert.equal(initial.selected, 'classic');
  assert.equal(initial.writable, false);
  await assert.rejects(runAgentCommand(['visual-scheme', '--set', 'another-style']), { code: 'VIEW_ONLY' });
  await assert.rejects(fs.access(config.localRoot), { code: 'ENOENT' });
  await atomicJson(path.join(config.localRoot, 'config.json'), { sourceId: config.sourceId, writerId: 'test-writer', sourceKind: 'codex', uiLanguage: 'en' });
  const menu = await runAgentCommand(['menu']);
  const action = menu.capabilities.find(row => row.action === 'visual-scheme');
  assert.equal(action.name, 'Change visual scheme');
  assert.equal((await runAgentCommand([String(action.number)])).writable, true);
  assert.equal((await runAgentCommand(['更改视觉方案', '--set', 'another-style'])).selected, 'another-style');
  await assert.rejects(runAgentCommand(['visual-scheme', '--set', 'uninstalled']), { code: 'VISUAL_SCHEME_INVALID' });
  await assert.rejects(runAgentCommand(['settings', '--set', '{"visualScheme":"uninstalled"}']), { code: 'VISUAL_SCHEME_INVALID' });
  const result = await runAgentCommand(['settings', '--set', '{"visualScheme":"classic"}']);
  assert.equal(result.restart_required, false);
  assert.equal((await runAgentCommand(['visual-scheme'])).selected, 'classic');
  const exported = await runAgentCommand(['configuration', '--export']);
  assert.ok(exported.document.catalog.preferences.visualScheme.options.includes('another-style'));
  exported.document.settings.preferences.visualScheme = 'uninstalled';
  await atomicJson(exported.file, exported.document);
  await assert.rejects(runAgentCommand(['configuration', '--check']), { code: 'VISUAL_SCHEME_INVALID' });
});
