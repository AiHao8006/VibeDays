import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { measureSpriteFraming, readSpritePixels } from './helpers/sprite-pixels.mjs';

const installedRoot = fileURLToPath(new URL('../characters/', import.meta.url));

/** --write changes only framing metadata; source PNG bytes are always read-only. */
export async function measureInstalledFraming({ charactersRoot = installedRoot, write = false } = {}) {
  const reports = [], stale = [];
  for (const entry of await fs.readdir(charactersRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(entry.name)) continue;
    const directory = path.join(charactersRoot, entry.name), manifestFile = path.join(directory, 'manifest.json');
    const manifest = JSON.parse(await fs.readFile(manifestFile, 'utf8'));
    const measured = measureSpriteFraming(await readSpritePixels(path.join(directory, 'character.png')));
    const framing = { frames: measured.frames }, changed = !isDeepStrictEqual(manifest.framing, framing);
    if (changed && write) await fs.writeFile(manifestFile, JSON.stringify({ ...manifest, framing }, null, 2) + '\n');
    else if (changed) stale.push(entry.name);
    reports.push({ id: entry.name, cellSize: measured.cellSize, framing, changed });
  }
  if (!reports.length) throw new Error('No installed companion character modules were found.');
  if (stale.length) throw Object.assign(new Error(`Sprite framing metadata is stale: ${stale.join(', ')}. Review the artwork, then run node features/companion/tests/measure-framing.mjs --write.`), { code: 'COMPANION_SPRITE_FRAMING_STALE' });
  return reports;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  try {
    if (args.some(arg => !['--check', '--write'].includes(arg)) || args.includes('--check') && args.includes('--write')) throw new Error('Use --check (default) or --write.');
    const reports = await measureInstalledFraming({ write: args.includes('--write') });
    for (const report of reports) process.stdout.write(`${report.id}: ${report.cellSize}px cells; centers ${report.framing.frames.map(frame => frame.centerX).join(', ')}; framing ${report.changed ? 'updated' : 'verified'}\n`);
  } catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
}
