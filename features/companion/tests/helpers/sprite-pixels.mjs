import fs from 'node:fs/promises';
import { inflateSync } from 'node:zlib';

const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const crcTable = Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ value >>> 1 : value >>> 1;
  return value >>> 0;
});
const invalid = message => Object.assign(new Error(message), { code: 'COMPANION_SPRITE_PNG_INVALID' });
function crc32(bytes) {
  let value = 0xffffffff;
  for (const byte of bytes) value = crcTable[(value ^ byte) & 255] ^ value >>> 8;
  return (value ^ 0xffffffff) >>> 0;
}
function paeth(left, above, upperLeft) {
  const estimate = left + above - upperLeft;
  const a = Math.abs(estimate - left), b = Math.abs(estimate - above), c = Math.abs(estimate - upperLeft);
  return a <= b && a <= c ? left : b <= c ? above : upperLeft;
}

/** Test/authoring helper for the installed non-interlaced, 8-bit RGBA sheets. */
export function decodeSpritePixels(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 45 || bytes.length > 32 * 1024 * 1024 || !bytes.subarray(0, 8).equals(signature)) throw invalid('Expected an ordinary PNG sprite sheet.');
  const compressed = [];
  let offset = 8, width, height, ended = false;
  while (offset < bytes.length) {
    if (offset + 12 > bytes.length) throw invalid('Truncated PNG chunk.');
    const length = bytes.readUInt32BE(offset), end = offset + 12 + length;
    if (end > bytes.length) throw invalid('Truncated PNG chunk data.');
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    const data = bytes.subarray(offset + 8, end - 4);
    if (crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) throw invalid('PNG checksum mismatch.');
    if (type === 'IHDR') {
      if (offset !== 8 || length !== 13 || width !== undefined) throw invalid('Expected one initial PNG header.');
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      if (!width || !height || width > 4096 || height > 4096 || data[8] !== 8 || data[9] !== 6 || data[10] !== 0 || data[11] !== 0 || data[12] !== 0) throw invalid('Framing measurement requires non-interlaced 8-bit RGBA PNG artwork.');
    } else if (type === 'IDAT') {
      if (width === undefined) throw invalid('PNG data precedes its header.');
      compressed.push(data);
    } else if (type === 'IEND') {
      if (length || !compressed.length || end !== bytes.length) throw invalid('Invalid PNG ending.');
      ended = true; break;
    } else if (!/^[A-Za-z]{4}$/.test(type) || type[0] === type[0].toUpperCase() && type !== 'PLTE') throw invalid('Unsupported critical PNG chunk.');
    offset = end;
  }
  if (!ended) throw invalid('PNG ending is missing.');
  const stride = width * 4, expected = (stride + 1) * height;
  let filtered;
  try { filtered = inflateSync(Buffer.concat(compressed), { maxOutputLength: expected }); }
  catch { throw invalid('PNG image data could not be inflated.'); }
  if (filtered.length !== expected) throw invalid('Unexpected PNG image-data size.');
  const data = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const source = y * (stride + 1), target = y * stride, filter = filtered[source];
    if (filter > 4) throw invalid('Unknown PNG scanline filter.');
    for (let x = 0; x < stride; x++) {
      const left = x >= 4 ? data[target + x - 4] : 0;
      const above = y ? data[target + x - stride] : 0;
      const upperLeft = y && x >= 4 ? data[target + x - stride - 4] : 0;
      const predictor = filter === 0 ? 0 : filter === 1 ? left : filter === 2 ? above : filter === 3 ? Math.floor((left + above) / 2) : paeth(left, above, upperLeft);
      data[target + x] = (filtered[source + 1 + x] + predictor) & 255;
    }
  }
  return { width, height, data };
}

export async function readSpritePixels(file) {
  return decodeSpritePixels(await fs.readFile(file));
}

/** Bounds ignore nearly transparent noise; centering includes antialiased edges. */
export function measureSpriteFraming({ width, height, data }, { alphaThreshold = 16 } = {}) {
  if (!Number.isInteger(width) || width < 2 || width !== height || width % 2 || data?.length !== width * height * 4 || !Number.isInteger(alphaThreshold) || alphaThreshold < 1 || alphaThreshold > 255) throw invalid('Expected a square, evenly divided 2x2 RGBA sprite sheet.');
  const cellSize = width / 2, frames = [];
  for (let row = 0; row < 2; row++) for (let column = 0; column < 2; column++) {
    let left = cellSize, top = cellSize, right = 0, bottom = 0, mass = 0, horizontal = 0;
    for (let y = 0; y < cellSize; y++) for (let x = 0; x < cellSize; x++) {
      const alpha = data[((row * cellSize + y) * width + column * cellSize + x) * 4 + 3];
      mass += alpha; horizontal += (x + 0.5) * alpha;
      if (alpha < alphaThreshold) continue;
      left = Math.min(left, x); top = Math.min(top, y); right = Math.max(right, x + 1); bottom = Math.max(bottom, y + 1);
    }
    if (!mass || right <= left || bottom <= top) throw invalid('Each sprite cell must contain visible artwork.');
    frames.push({ bounds: [left, top, right, bottom], centerX: Math.round(horizontal / mass * 1000) / 1000 });
  }
  return { cellSize, frames };
}
