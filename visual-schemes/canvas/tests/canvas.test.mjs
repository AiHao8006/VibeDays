import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createFrontendFixture } from '../../../tests/helpers/frontend.mjs';
import { scriptsRoot } from '../../../shared/paths.mjs';
import { discoverVisualSchemes } from '../../../shared/visual-schemes.mjs';

const id = 'canvas';
const read = file => fs.readFile(new URL(file, import.meta.url));
const scope = `:root[data-visual-scheme="${id}"]`;

// Presentation-only properties: none of these changes box geometry, text metrics or reading order.
const presentation = new Set([
  'background', 'background-color', 'background-image', 'background-clip', '-webkit-background-clip', '-webkit-text-fill-color',
  'color', 'caret-color', 'border-color', 'border-top-color', 'box-shadow', 'outline', 'outline-offset',
  'backdrop-filter', '-webkit-backdrop-filter',
]);

function splitTopLevel(text) {
  const parts = [];
  let depth = 0, start = 0;
  for (let index = 0; index < text.length; index++) {
    if (text[index] === '(') depth++;
    else if (text[index] === ')') depth--;
    else if (text[index] === ',' && depth === 0) { parts.push(text.slice(start, index).trim()); start = index + 1; }
  }
  return [...parts, text.slice(start).trim()];
}

/** A small block parser for this stylesheet's plain rules, @media and @supports. */
function parseCss(css) {
  const source = css.replace(/\/\*[\s\S]*?\*\//g, '');
  let index = 0;
  function block(nested) {
    const rules = [];
    for (;;) {
      const open = source.indexOf('{', index), close = source.indexOf('}', index);
      if (close !== -1 && (open === -1 || close < open)) {
        assert.ok(nested, 'Unbalanced closing brace');
        assert.equal(source.slice(index, close).trim(), '', 'Text before a closing brace');
        index = close + 1;
        return rules;
      }
      if (open === -1) {
        assert.ok(!nested, 'Unterminated at-rule');
        assert.equal(source.slice(index).trim(), '', 'Text after the last rule');
        return rules;
      }
      const prelude = source.slice(index, open).trim();
      index = open + 1;
      if (prelude.startsWith('@')) { rules.push({ atRule: prelude, rules: block(true) }); continue; }
      const end = source.indexOf('}', index), body = source.slice(index, end);
      assert.ok(end !== -1 && !body.includes('{'), `Unterminated rule ${prelude}`);
      index = end + 1;
      const declarations = body.split(';').map(item => item.trim()).filter(Boolean).map(item => {
        const separator = item.indexOf(':');
        return [item.slice(0, separator).trim(), item.slice(separator + 1).trim()];
      });
      rules.push({ selectors: splitTopLevel(prelude), declarations });
    }
  }
  return block(false);
}
const flatten = rules => rules.flatMap(rule => rule.rules ? flatten(rule.rules) : [rule]);
const atRules = rules => rules.flatMap(rule => rule.rules ? [rule.atRule, ...atRules(rule.rules)] : []);

/** Read the actual dimensions from a lossy, lossless or extended WebP header. */
function webpSize(bytes) {
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF');
  assert.equal(bytes.toString('ascii', 8, 12), 'WEBP');
  const chunk = bytes.toString('ascii', 12, 16);
  if (chunk === 'VP8 ') return [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff];
  if (chunk === 'VP8L') { const bits = bytes.readUInt32LE(21); return [(bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1]; }
  if (chunk === 'VP8X') return [bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1];
  throw new Error(`Unknown WebP chunk ${chunk}`);
}

test('Canvas is a complete, discoverable scheme with bilingual names and a real-size preview', async () => {
  assert.deepEqual(JSON.parse(await read('../manifest.json')), { name: { en: 'Canvas', zh: '画布' } });
  const scheme = (await discoverVisualSchemes(scriptsRoot, { strict: true })).find(item => item.id === id);
  assert.deepEqual(scheme, { id, name: { en: 'Canvas', zh: '画布' }, stylesheet: `/visual-schemes/${id}/style.css`, preview: `/visual-schemes/${id}/preview.webp` });
  assert.deepEqual(webpSize(await read('../preview.webp')), [960, 600]);
});

test('Canvas styles are scoped, local and presentation-only', async () => {
  const css = String(await read('../style.css'));
  assert.doesNotMatch(css, /url\(|@import|@font-face|!important/i, 'No external resources or forced overrides');
  const rules = parseCss(css), styles = flatten(rules);
  const classic = flatten(parseCss(String(await read('../../classic/style.css'))));
  const tokens = new Set(classic.flatMap(rule => rule.declarations.map(([name]) => name)).filter(name => name.startsWith('--')));
  assert.ok(tokens.has('--paper') && tokens.has('--floating-glass'), 'Classic supplies the shared presentation tokens');
  assert.ok(styles.length > 10);
  for (const at of atRules(rules)) assert.match(at, /^@(?:media|supports)\b/, `Unexpected at-rule ${at}`);
  for (const { selectors, declarations } of styles) {
    for (const selector of selectors) assert.ok(selector === scope || selector.startsWith(scope + ' '), `Unscoped selector: ${selector}`);
    for (const [name, value] of declarations) {
      assert.ok(value, `Empty value for ${name}`);
      if (name.startsWith('--')) assert.ok(tokens.has(name) || name.startsWith('--canvas-'), `${name} is not a shared presentation token`);
      else assert.ok(presentation.has(name), `${name} can change layout or typography`);
    }
  }
});

const layouts = [
  { locale: 'en', width: 1280, viewport: 1040, height: 800 },
  { locale: 'en', width: 390, viewport: 342, height: 844 },
  { locale: 'zh', width: 1280, viewport: 1040, height: 800 },
  { locale: 'zh', width: 390, viewport: 342, height: 844 },
];
const labels = {
  en: { change: 'Change visual scheme', apply: 'Apply', names: ['Classic', 'Canvas', 'Sticky notes'], saved: 'Visual scheme applied: Canvas' },
  zh: { change: '更改视觉方案', apply: '应用', names: ['经典', '画布', '便签'], saved: '已应用视觉方案：画布' },
};

async function page(t, { locale, width, viewport, height }, saved) {
  const schemes = await discoverVisualSchemes(scriptsRoot);
  const writes = [];
  let selected = saved || 'classic';
  const fixture = await createFrontendFixture({
    uiLanguage: locale, systemLanguages: [locale === 'zh' ? 'zh-CN' : 'en-US'], chineseFontAvailable: true,
    windowWidth: width, viewportWidth: viewport, viewportHeight: height,
    preferences: saved ? { visualScheme: saved } : {},
    extensionResponse: async (url, options = {}) => {
      if (url !== '/api/visual-schemes') return null;
      if (options.method === 'POST') { selected = JSON.parse(options.body).id; writes.push(selected); }
      return { status: 200, value: { schemes, selected, writable: true } };
    },
  });
  t.after(() => fixture.close());
  return Object.assign(fixture, { writes });
}
const root = fixture => fixture.document.documentElement;
const links = fixture => fixture.document.head.children.filter(node => node.tagName === 'LINK' && node.href === `/visual-schemes/${id}/style.css`);
async function loadStylesheet(fixture) {
  for (let turn = 0; turn < 20 && !links(fixture).length; turn++) await fixture.flush();
  const [link] = links(fixture);
  assert.ok(link, 'The application stages the Canvas stylesheet');
  assert.equal(link.rel, 'stylesheet');
  await link.dispatch('load');
  await fixture.flush();
  return link;
}

test('the real application renders identical content, controls and states under Canvas in both languages and widths', async t => {
  for (const layout of layouts) {
    const classic = await page(t, layout);
    const canvas = await page(t, layout, id);
    const link = await loadStylesheet(canvas);
    const tag = `${layout.locale}-${layout.width}`;
    assert.equal(root(canvas).dataset.visualScheme, id, tag);
    assert.equal(link.media, 'all', `${tag} activates the staged stylesheet`);
    assert.equal(root(classic).dataset.visualScheme, 'classic', tag);
    assert.ok(root(canvas).lang.startsWith(layout.locale), `${tag} renders the ${layout.locale} interface`);
    assert.equal(root(canvas).lang, root(classic).lang, tag);
    assert.equal(canvas.screen.getById('search').placeholder, layout.locale === 'zh' ? '搜索' : 'Search', `${tag} localized shell`);
    assert.ok(canvas.screen.queryAll('.bubble').length > 0, `${tag} renders diaries`);
    assert.deepEqual(canvas.snapshot(), classic.snapshot(), `${tag} DOM, text and ARIA states match Classic`);
    canvas.api.assertNoWrites();
  }
});

test('the chooser offers Canvas by its localized name and switches both ways without changing the timeline', async t => {
  for (const layout of layouts.filter(item => item.width === 1280)) {
    const f = await page(t, layout), text = labels[layout.locale];
    const before = { stage: f.snapshot(f.screen.getById('stage')), sidebar: f.snapshot(f.screen.getById('sidebar')) };
    async function choose(name) {
      const journal = f.screen.getById('journal');
      await f.user.contextMenu(journal, { target: journal });
      const item = f.screen.getByRole('menuitem', { name: text.change });
      assert.equal(item.dataset.action, 'visual-scheme');
      await f.user.click(item);
      for (let turn = 0; turn < 10 && !f.screen.queryAll('.visual-scheme-option').length; turn++) await f.flush();
      const options = f.screen.queryAll('.visual-scheme-option');
      assert.deepEqual(options.map(option => option.textContent), text.names, `${layout.locale} names in catalogue order`);
      const option = options[text.names.indexOf(name)];
      await f.user.click(option);
      assert.equal(option.getAttribute('aria-pressed'), 'true');
      // Apply waits for the staged stylesheet, so dispatch without awaiting and then load it.
      const applied = f.screen.getByRole('button', { name: text.apply }).dispatch('click', { preventDefault() {}, stopPropagation() {} });
      return { applied, option };
    }
    const first = await choose(text.names[1]);
    const [image] = first.option.children;
    assert.equal(image.src, `/visual-schemes/${id}/preview.webp`);
    assert.equal(image.width, 960);
    assert.equal(image.height, 600);
    const link = await loadStylesheet(f);
    await first.applied;
    await f.flush();
    assert.deepEqual(f.writes, [id]);
    assert.equal(root(f).dataset.visualScheme, id);
    assert.equal(link.media, 'all');
    assert.equal(f.screen.getById('announcement').textContent, text.saved);
    assert.equal(f.screen.queryAll('.visual-scheme-dialog').length, 0, 'Apply closes the chooser');
    assert.deepEqual(f.snapshot(f.screen.getById('stage')), before.stage, `${layout.locale} timeline is unchanged by Canvas`);
    assert.deepEqual(f.snapshot(f.screen.getById('sidebar')), before.sidebar, `${layout.locale} sidebar is unchanged by Canvas`);

    const back = await choose(text.names[0]);
    await back.applied;
    await f.flush();
    assert.deepEqual(f.writes, [id, 'classic']);
    assert.equal(root(f).dataset.visualScheme, 'classic');
    assert.equal(link.media, 'not all', 'Classic disables the Canvas stylesheet');
    assert.deepEqual(f.snapshot(f.screen.getById('stage')), before.stage, `${layout.locale} timeline is unchanged after returning to Classic`);
  }
});
