import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import companion from '../index.mjs';
import { discoverCharacters, readCharacters, saveCharacter } from '../backend/characters.mjs';
import { scriptsRoot, workspaceRoot } from '../../../shared/paths.mjs';
import { atomicJson } from '../../../core/common.mjs';
import { mergePreferencesDocuments, preferencesFile, readPreferencesDocument, validatePreferenceValue, withUserDataLock } from '../../../core/preferences.mjs';
import { startServer } from '../../../app/server.mjs';
import { startDemoServer } from '../../../app/demo/service.mjs';

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'companion-characters-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const installed = path.join(root, 'Scripts'), modules = path.join(installed, 'features', 'companion', 'characters');
  const add = async (id, name = { en: 'Example character', zh: '示例形象' }) => {
    const directory = path.join(modules, id); await fs.mkdir(directory, { recursive: true });
    await atomicJson(path.join(directory, 'manifest.json'), { name });
    const png = Buffer.alloc(33); Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png); png.writeUInt32BE(13, 8); png.write('IHDR', 12); png.writeUInt32BE(1024, 16); png.writeUInt32BE(1024, 20); png[24] = 8; png[25] = 6;
    await fs.writeFile(path.join(directory, 'character.png'), png);
    return directory;
  };
  await add('gpt', { en: 'GPT dragon girl', zh: 'GPT 白发龙少女' }); await add('deepseek'); await add('claude');
  const localRoot = path.join(installed, '.local'), dataRoot = path.join(root, 'Data'); await fs.mkdir(dataRoot);
  const config = { workspaceRoot, scriptsRoot: installed, localRoot, runtimeRoot: localRoot, dataRoot, sourceId: 'codex-characters', sourceKind: 'codex', port: 0, syncIntervalMs: 0, featureModules: [companion] };
  await atomicJson(preferencesFile(config), { schema_version: 1, companionEnabled: true, unknownOwnerChoice: 'preserved' });
  return { config, modules, add };
}

const route = '/api/companion/characters';
const get = (url, target = route, token) => fetch(url + target, { headers: token ? { 'x-aidiary-demo-session': token } : {} });
const post = (url, body, { origin = url, target = route, token } = {}) => fetch(url + target, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...(token ? { 'x-aidiary-demo-session': token } : {}) }, body: JSON.stringify(body) });

test('installed character display names use the requested neutral labels while stable identities remain unchanged', async () => {
  const characters = await discoverCharacters(scriptsRoot, { strict: true });
  assert.deepEqual(characters.map(({ id, name }) => ({ id, name })), [
    { id: 'gpt', name: { en: 'Dragon girl', zh: '龙族少女' } },
    { id: 'claude', name: { en: 'Aloof noble lady', zh: '高冷大小姐' } },
    { id: 'deepseek', name: { en: 'Blue flying fish', zh: '蓝色大飞鱼' } },
  ]);
  for (const character of characters) for (const name of Object.values(character.name)) assert.doesNotMatch(name, /gpt|chatgpt|openai|claude|anthropic|deepseek/i);
});

test('each bundled character declares four frame bounds with its PNG-derived cell size', async () => {
  const characters = await discoverCharacters(scriptsRoot, { strict: true });
  assert.equal(characters.length, 3);
  for (const character of characters) {
    const manifest = JSON.parse(await fs.readFile(path.join(scriptsRoot, 'features', 'companion', 'characters', character.id, 'manifest.json'), 'utf8'));
    const png = await fs.readFile(path.join(scriptsRoot, 'features', 'companion', 'characters', character.id, 'character.png'));
    assert.equal(character.framing?.cellSize, png.readUInt32BE(16) / 2);
    assert.equal(character.framing.frames.length, 4);
    assert.deepEqual(character.framing.frames, manifest.framing.frames);
    assert.equal(Object.hasOwn(manifest.framing, 'cellSize'), false, 'cell size comes from the PNG rather than duplicated metadata');
  }
});

test('optional framing preserves name-only modules and precise centers in catalogue responses', async t => {
  const f = await fixture(t);
  assert.ok((await discoverCharacters(f.config.scriptsRoot, { strict: true })).every(character => !Object.hasOwn(character, 'framing')));
  const file = path.join(f.modules, 'gpt', 'manifest.json'), manifest = JSON.parse(await fs.readFile(file, 'utf8'));
  const framing = { frames: Array.from({ length: 4 }, (_, at) => ({ bounds: [12 + at, 8, 488, 500], centerX: 250.125 + at / 8 })) };
  await atomicJson(file, { ...manifest, framing });
  const expected = { cellSize: 512, frames: framing.frames };
  assert.deepEqual((await discoverCharacters(f.config.scriptsRoot, { strict: true }))[0].framing, expected);
  assert.deepEqual((await readCharacters(f.config)).characters[0].framing, expected);
});

test('invalid framing metadata is omitted in ordinary discovery and rejected in strict discovery', async t => {
  const f = await fixture(t), directory = await f.add('framed'), file = path.join(directory, 'manifest.json');
  const name = { en: 'Framed', zh: '边界示例' };
  const validFrame = () => ({ bounds: [12, 8, 488, 500], centerX: 250.125 });
  const withFrame = frame => ({ frames: [frame, validFrame(), validFrame(), validFrame()] });
  const invalid = [
    null, [], {}, { frames: [] }, { frames: [validFrame()] }, { frames: Array.from({ length: 5 }, validFrame) },
    { frames: [validFrame(), validFrame(), validFrame(), null] },
    { frames: [validFrame(), validFrame(), validFrame(), []] },
    { frames: Array.from({ length: 4 }, validFrame), cellSize: 512 },
    withFrame({ bounds: [12, 8, 488, 500] }), withFrame({ ...validFrame(), unknown: true }),
    ...[[12, 8, 488], [12, 8, 488, 500, 0], [-1, 8, 488, 500], [12, -1, 488, 500], [12, 8, 513, 500], [12, 8, 488, 513], [12, 8, 12, 500], [12, 8, 488, 8], [12.5, 8, 488, 500], [12, 8, '488', 500], [12, 8, null, 500]].map(bounds => withFrame({ ...validFrame(), bounds })),
    ...[null, '250.125', 11, 489].map(centerX => withFrame({ ...validFrame(), centerX })),
  ];
  for (const framing of invalid) {
    await atomicJson(file, { name, framing });
    assert.equal((await discoverCharacters(f.config.scriptsRoot)).some(character => character.id === 'framed'), false, JSON.stringify(framing));
    await assert.rejects(discoverCharacters(f.config.scriptsRoot, { strict: true }), { code: 'COMPANION_CHARACTER_MODULE_INVALID' });
  }
  await atomicJson(file, { name, framing: withFrame(validFrame()), unexpected: true });
  await assert.rejects(discoverCharacters(f.config.scriptsRoot, { strict: true }), { code: 'COMPANION_CHARACTER_MODULE_INVALID' });
});

test('character modules discover in default-first order and reject malformed assets and names', async t => {
  const f = await fixture(t);
  assert.deepEqual((await discoverCharacters(f.config.scriptsRoot, { strict: true })).map(character => character.id), ['gpt', 'claude', 'deepseek']);
  const invalid = await f.add('bad-name', { en: 'Bad\nname', zh: '无效' });
  await f.add('Bad-ID');
  const broken = await f.add('broken'); await fs.writeFile(path.join(broken, 'character.png'), 'not a PNG');
  const rectangle = await f.add('rectangle'); const bytes = await fs.readFile(path.join(rectangle, 'character.png')); bytes.writeUInt32BE(512, 20); await fs.writeFile(path.join(rectangle, 'character.png'), bytes);
  assert.equal((await discoverCharacters(f.config.scriptsRoot)).length, 3);
  await assert.rejects(discoverCharacters(f.config.scriptsRoot, { strict: true }), { code: 'COMPANION_CHARACTER_MODULE_INVALID' });
  await fs.rm(invalid, { recursive: true });
  const file = path.join(f.modules, 'claude', 'manifest.json'); await fs.writeFile(file, '{');
  assert.deepEqual((await discoverCharacters(f.config.scriptsRoot)).map(character => character.id), ['gpt', 'deepseek']);
});

test('shared character preference defaults, stamps and missing installation fallback retain user choices', async t => {
  const f = await fixture(t);
  assert.equal((await readCharacters(f.config)).selected, 'gpt');
  for (const invalid of ['../gpt', '', 2, null, 'GPT', 'a'.repeat(65)]) assert.throws(() => validatePreferenceValue('companionCharacter', invalid), { code: 'SETTINGS_INVALID' });
  const saved = await saveCharacter(f.config, { id: 'deepseek' }); assert.equal(saved.selected, 'deepseek');
  const document = await readPreferencesDocument(f.config);
  assert.equal(document.companionCharacter, 'deepseek'); assert.equal(document.unknownOwnerChoice, 'preserved');
  assert.equal(document.field_versions.companionCharacter.updated_by, f.config.sourceId);
  await saveCharacter(f.config, { id: 'deepseek' }); assert.deepEqual(await readPreferencesDocument(f.config), document);
  assert.equal(mergePreferencesDocuments({ schema_version: 1, companionCharacter: 'gpt' }, document).companionCharacter, 'deepseek');
  await fs.rm(path.join(f.modules, 'deepseek'), { recursive: true });
  assert.equal((await readCharacters(f.config)).selected, 'gpt');
  assert.deepEqual(await readPreferencesDocument(f.config), document, 'a missing local image never erases a synchronized choice');
});

test('character catalogues never traverse linked module directories or roots', async t => {
  const f = await fixture(t), linked = path.join(f.modules, 'linked');
  await fs.symlink(path.join(f.modules, 'claude'), linked, process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual((await discoverCharacters(f.config.scriptsRoot)).map(character => character.id), ['gpt', 'claude', 'deepseek']);
  await assert.rejects(discoverCharacters(f.config.scriptsRoot, { strict: true }), { code: 'COMPANION_CHARACTER_MODULE_INVALID' });
  await fs.unlink(linked);
  const original = f.modules + '-original'; await fs.rename(f.modules, original);
  await fs.symlink(original, f.modules, process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual(await discoverCharacters(f.config.scriptsRoot), []);
  await assert.rejects(discoverCharacters(f.config.scriptsRoot, { strict: true }), { code: 'COMPANION_CHARACTER_MODULE_INVALID' });
  await fs.unlink(f.modules);
});

test('HTTP character selection serves discovered images, enforces gates and preserves conversation and model settings', async t => {
  const f = await fixture(t);
  const manifestFile = path.join(f.modules, 'gpt', 'manifest.json'), manifest = JSON.parse(await fs.readFile(manifestFile, 'utf8'));
  const framing = { frames: Array.from({ length: 4 }, () => ({ bounds: [12, 8, 488, 500], centerX: 250.125 })) };
  await atomicJson(manifestFile, { ...manifest, framing });
  const service = await startServer(f.config, { openBrowser: false, update: false, api: { getStatus: async () => ({ state: 'idle' }) } });
  try {
    const { url } = service, initial = await (await get(url)).json();
    assert.equal(initial.selected, 'gpt'); assert.equal(initial.writable, true); assert.equal(initial.characters.length, 3);
    assert.deepEqual(initial.characters[0].framing, { cellSize: 512, frames: framing.frames });
    for (const character of initial.characters) {
      const response = await get(url, character.sprite); assert.equal(response.status, 200); assert.equal(response.headers.get('content-type'), 'image/png');
      assert.equal((await response.arrayBuffer()).byteLength, 33);
    }
    const canonical = await get(url, '/extensions/companion/characters/gpt/character.png');
    const legacy = await get(url, '/extensions/companion/character.png');
    assert.equal(legacy.status, 200); assert.equal(legacy.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await legacy.arrayBuffer()), Buffer.from(await canonical.arrayBuffer()), 'the historical URL serves the canonical GPT sprite');
    for (const sprite of ['/extensions/companion/character.png', '/extensions/companion/characters/gpt/character.png']) {
      const head = await fetch(url + sprite, { method: 'HEAD' });
      assert.equal(head.status, 200); assert.equal(head.headers.get('content-type'), 'image/png'); assert.equal((await head.arrayBuffer()).byteLength, 0);
    }
    for (const name of ['manifest.json', 'prompt.txt', '../manifest.json', 'missing.png']) assert.equal((await get(url, '/extensions/companion/characters/gpt/' + name)).status, 404);
    for (const body of [{ id: '../gpt' }, { id: 'absent' }, { id: 'claude', extra: true }, null, ['gpt']]) assert.equal((await post(url, body)).status, 400);
    assert.equal((await post(url, { id: 'claude' }, { origin: 'https://example.test' })).status, 403);
    await withUserDataLock(f.config, async () => { assert.equal((await post(url, { id: 'claude' })).status, 409); });
    assert.equal((await (await post(url, { id: 'claude' })).json()).selected, 'claude');
    await atomicJson(preferencesFile(f.config), { schema_version: 1, companionEnabled: false, companionCharacter: 'claude' });
    assert.deepEqual(await (await get(url)).json(), { enabled: false, viewOnly: false });
    assert.equal((await post(url, { id: 'gpt' })).status, 403);
    assert.equal((await readPreferencesDocument(f.config)).companionCharacter, 'claude');
    await assert.rejects(fs.stat(path.join(f.config.dataRoot, 'features', 'companion', 'conversations')), { code: 'ENOENT' });
    await assert.rejects(fs.stat(path.join(f.config.runtimeRoot, 'features', 'companion', 'settings.json')), { code: 'ENOENT' });
  } finally { await service.close(); }
});

test('viewer and restricted configurations deny character writes', async t => {
  const f = await fixture(t);
  for (const patch of [{ viewer: true }, { readOnly: true }, { localOnly: true }, { setupRequired: true }]) {
    const config = { ...f.config, ...patch };
    assert.equal((await readCharacters(config)).writable, false);
    await assert.rejects(saveCharacter(config, { id: 'claude' }), { code: 'VIEW_ONLY' });
  }
});

test('character switching uses real demo session storage and resets for a new page', async t => {
  const f = await fixture(t);
  const service = await startDemoServer({ ...f.config, runtimeRoot: path.join(f.config.localRoot, 'demo'), materialize: config => atomicJson(preferencesFile(config), { schema_version: 1, uiLanguage: config.demoLocale, companionEnabled: true }) });
  try {
    const { url } = service;
    const token = async locale => { const response = await post(url, { locale }, { target: '/api/demo/session' }); assert.equal(response.status, 201); return (await response.json()).token; };
    const one = await token('en'), two = await token('zh');
    assert.equal((await get(url)).status, 410);
    assert.equal((await (await post(url, { id: 'deepseek' }, { token: one })).json()).selected, 'deepseek');
    assert.equal((await (await get(url, route, one)).json()).selected, 'deepseek');
    assert.equal((await (await get(url, route, two)).json()).selected, 'gpt');
    assert.equal((await (await get(url, route, await token('en'))).json()).selected, 'gpt');
    assert.equal((await readPreferencesDocument(f.config)).companionCharacter, undefined);
  } finally { await service.close(); }
});
