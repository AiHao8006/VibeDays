import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeSpritePixels, measureSpriteFraming, readSpritePixels } from './helpers/sprite-pixels.mjs';
import { measureInstalledFraming } from './measure-framing.mjs';
import { createCompanionSprite, spriteGeometry } from '../web/sprite.js';

const characterRoot = fileURLToPath(new URL('../characters/', import.meta.url));
const scriptsRoot = fileURLToPath(new URL('../../../', import.meta.url));

test('PNG decoding restores all five standard scanline filters, including alpha bytes', () => {
  // Independently encoded 2x5 RGBA fixture; each row uses the next PNG filter.
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAAFCAYAAABvsz2cAAAAMklEQVR4nGPgEpH7r2Fk08Aop6r+X0xKYyqTiCAnAw+vsAizro5iA6eAxksWkMg/oAgAz2YIpIffrtQAAAAASUVORK5CYII=', 'base64');
  const pixels = decodeSpritePixels(bytes);
  assert.equal(pixels.width, 2); assert.equal(pixels.height, 5);
  assert.equal(pixels.data.toString('hex'), '0a141eff28323c801e2527ff343f4f94323630ff404c62a8464739ff4c5975bc5a5842ff586688d0');
  const damaged = Buffer.from(bytes); damaged[45] ^= 1;
  assert.throws(() => decodeSpritePixels(damaged), { code: 'COMPANION_SPRITE_PNG_INVALID' });
  assert.throws(() => decodeSpritePixels(bytes.subarray(0, bytes.length - 1)), { code: 'COMPANION_SPRITE_PNG_INVALID' });
});

test('framing uses visible exclusive bounds and alpha-weighted pixel centers', () => {
  const data = Buffer.alloc(4 * 4 * 4);
  for (let row = 0; row < 2; row++) for (let column = 0; column < 2; column++) {
    const alpha = (x, y, value) => { data[((row * 2 + y) * 4 + column * 2 + x) * 4 + 3] = value; };
    alpha(0, 0, 4); alpha(0, 1, 127); alpha(1, 1, 255);
  }
  assert.deepEqual(measureSpriteFraming({ width: 4, height: 4, data }), {
    cellSize: 2,
    frames: Array.from({ length: 4 }, () => ({ bounds: [0, 1, 2, 2], centerX: 1.161 })),
  });
  assert.throws(() => measureSpriteFraming({ width: 4, height: 4, data: Buffer.alloc(64) }), { code: 'COMPANION_SPRITE_PNG_INVALID' });
});

test('installed framing metadata matches the current RGBA artwork in every expression', async () => {
  const reports = await measureInstalledFraming();
  assert.deepEqual(reports.map(report => report.id), ['claude', 'deepseek', 'gpt']);
  const independentCenters = {
    claude: [316.263, 315.682, 316.24, 316.254],
    deepseek: [342.394, 316.214, 346.325, 317.883],
    gpt: [311.484, 308.12, 313.251, 312.45],
  };
  for (const report of reports) {
    assert.equal(report.changed, false); assert.equal(report.cellSize, 627);
    assert.deepEqual(report.framing.frames.map(frame => frame.centerX), independentCenters[report.id], 'cross-checked with Pillow measurements of the published source sheets');
    for (const { bounds: [left, top, right, bottom], centerX } of report.framing.frames) {
      assert.ok(left >= 0 && top >= 0 && right <= report.cellSize && bottom <= report.cellSize);
      assert.ok(centerX > left && centerX < right);
    }
  }
});

test('replaced artwork fails the metadata check, and explicit write preserves labels and image bytes', async t => {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'companion-framing-'));
  t.after(async () => {
    assert.ok(path.resolve(root).startsWith(path.resolve(parent) + path.sep));
    await fs.rm(root, { recursive: true, force: true });
  });
  const directory = path.join(root, 'example'); await fs.mkdir(directory);
  const manifest = JSON.parse(await fs.readFile(path.join(characterRoot, 'gpt', 'manifest.json'), 'utf8'));
  manifest.futureAuthorNote = 'Preserve module metadata.';
  const file = path.join(directory, 'manifest.json'), sprite = path.join(directory, 'character.png');
  await fs.writeFile(file, JSON.stringify(manifest));
  const replacement = await fs.readFile(path.join(characterRoot, 'deepseek', 'character.png'));
  await fs.writeFile(sprite, replacement);
  await assert.rejects(measureInstalledFraming({ charactersRoot: root }), { code: 'COMPANION_SPRITE_FRAMING_STALE' });
  await measureInstalledFraming({ charactersRoot: root, write: true });
  const saved = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.deepEqual(saved.name, manifest.name); assert.equal(saved.futureAuthorNote, manifest.futureAuthorNote);
  assert.deepEqual(saved.framing, { frames: measureSpriteFraming(await readSpritePixels(sprite)).frames });
  assert.deepEqual(await fs.readFile(sprite), replacement, 'measurement never rewrites the PNG');
  assert.equal((await measureInstalledFraming({ charactersRoot: root }))[0].changed, false);
});

function projectPixels(pixels, index, geometry) {
  const cellSize = pixels.width / 2, scale = geometry.size / cellSize;
  const column = index % 2, row = Math.floor(index / 2);
  let mass = 0, horizontal = 0, left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (let y = 0; y < cellSize; y++) for (let x = 0; x < cellSize; x++) {
    const alpha = pixels.data[((row * cellSize + y) * pixels.width + column * cellSize + x) * 4 + 3];
    mass += alpha; horizontal += (geometry.left + (x + .5) * scale) * alpha;
    if (alpha < 16) continue;
    left = Math.min(left, geometry.left + x * scale); top = Math.min(top, geometry.top + y * scale);
    right = Math.max(right, geometry.left + (x + 1) * scale); bottom = Math.max(bottom, geometry.top + (y + 1) * scale);
  }
  return { centerX: horizontal / mass, left, top, right, bottom };
}

test('actual pixels of all twelve expressions remain optically centered, contained and on one foot line', async () => {
  const emotions = ['idle', 'happy', 'concerned', 'thinking'];
  for (const id of ['gpt', 'claude', 'deepseek']) {
    const pixels = await readSpritePixels(path.join(characterRoot, id, 'character.png'));
    const manifest = JSON.parse(await fs.readFile(path.join(characterRoot, id, 'manifest.json'), 'utf8'));
    const framing = { ...manifest.framing, cellSize: pixels.width / 2 };
    const geometries = emotions.map(emotion => spriteGeometry(framing, emotion));
    assert.equal(new Set(geometries.map(geometry => geometry.scale)).size, 1, id + ' keeps one scale across emotions');
    for (const [index, geometry] of geometries.entries()) {
      const label = `${id}/${emotions[index]}`, projected = projectPixels(pixels, index, geometry);
      assert.equal(geometry.frame, index, label + ' selects the corresponding source cell');
      assert.equal(geometry.size / framing.cellSize, geometry.scale, label + ' uses one scale in both dimensions');
      assert.ok(Math.abs(projected.centerX - 56) < .001, `${label} optical center is ${projected.centerX}`);
      assert.ok(Math.abs(projected.bottom - 122) < .001, `${label} baseline is ${projected.bottom}`);
      assert.ok(projected.left >= 6 - .001 && projected.right <= 106 + .001 && projected.top >= 6 - .001, `${label} keeps visible pixels within the padded stage: ${JSON.stringify(projected)}`);
      assert.equal(geometry.baseline, 122);
    }
  }
});

test('both SVG viewports preserve proportions and every expression uses a square source-cell window', async () => {
  const document = { createElementNS(_namespace, tagName) {
    return { tagName, dataset: {}, attributes: new Map(), children: [], setAttribute(name, value) { this.attributes.set(name, value); }, append(child) { this.children.push(child); } };
  } };
  const pixels = await readSpritePixels(path.join(characterRoot, 'deepseek', 'character.png'));
  const manifest = JSON.parse(await fs.readFile(path.join(characterRoot, 'deepseek', 'manifest.json'), 'utf8'));
  const sprite = createCompanionSprite(document);
  sprite.setCharacter({ sprite: '/extensions/companion/characters/deepseek/character.png', framing: { ...manifest.framing, cellSize: pixels.width / 2 } });
  const [frame] = sprite.node.children, [image] = frame.children;
  assert.equal(sprite.node.attributes.get('preserveAspectRatio'), 'xMidYMid meet');
  assert.equal(frame.attributes.get('preserveAspectRatio'), 'xMidYMid meet');
  assert.equal(image.attributes.get('width'), image.attributes.get('height'));
  for (const [index, emotion] of ['idle', 'happy', 'concerned', 'thinking'].entries()) {
    sprite.setEmotion(emotion);
    assert.equal(frame.attributes.get('width'), frame.attributes.get('height'), emotion + ' cannot stretch the square cell');
    assert.equal(frame.attributes.get('viewBox'), `${index % 2} ${Math.floor(index / 2)} 1 1`);
  }
});
