import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Development-only regeneration. Ordinary native builds and installed apps use
// the checked-in resources and require neither ImageMagick nor an SVG renderer.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const assets = path.join(root, 'desktop', 'assets');
const temporaryRoot = path.join(root, '.local', 'tray-icon-render');
const sizes = [16, 20, 24, 28, 32, 36, 40, 44, 48, 52, 56, 60, 64];
await fs.mkdir(temporaryRoot, { recursive: true });
const temporary = await fs.mkdtemp(path.join(temporaryRoot, 'render-'));
async function render(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('magick', args, { cwd: root, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', bytes => { output += bytes; }); child.stderr.on('data', bytes => { output += bytes; });
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error(output.trim() || `ImageMagick exited ${code}`)));
  });
}
try {
  for (const theme of ['light', 'dark']) {
    const source = path.join(assets, `tray-${theme}.svg`), frames = [];
    for (const size of sizes) {
      const frame = path.join(temporary, `${theme}-${size}.png`); frames.push(frame);
      await render(['-background', 'none', '-density', '768', source, '-resize', `${size}x${size}`, '-strip', frame]);
    }
    await render([...frames, path.join(assets, `tray-${theme}.ico`)]);
  }
  const source = await fs.readFile(path.join(assets, 'tray-light.svg'), 'utf8');
  const template = source.replace(/(id="activity-area"\s+fill=")[^"]+(")/, '$1#000000$2 fill-opacity="0.55"')
    .replace('stroke="#242424"', 'stroke="#000000"');
  // Keep the area in alpha rather than RGB: AppKit tints template-image alpha.
  const templateFile = path.join(temporary, 'tray-template.svg');
  await fs.writeFile(templateFile, template);
  await render(['-background', 'none', '-density', '768', templateFile, '-resize', '72x72', '-strip', path.join(assets, 'tray-template.png')]);
  process.stdout.write('Regenerated light/dark multi-size ICOs and the AppKit template PNG.\n');
} finally {
  const relative = path.relative(temporaryRoot, temporary);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Invalid rendering scratch path.');
  await fs.rm(temporary, { recursive: true, force: true });
}
