import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { createReadStream } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { NODE_VERSION, NODE_ARCHIVES } from '../shared/node-archives.mjs';
import { scriptsRoot } from '../shared/paths.mjs';

const nativeSources = {
  darwin: ['desktop/macos/VibeDays.m','desktop/macos/BundledNode.m','desktop/macos/BundledNode.h','desktop/macos/Info.plist','desktop/assets/tray-template.png'],
  win32: ['desktop/windows/VibeDays.cs', 'desktop/windows/TrayIcons.cs', 'desktop/windows/app.manifest', 'desktop/assets/tray-light.ico', 'desktop/assets/tray-dark.ico'],
};
const nativeFiles = {
  darwin: ['VibeDays.app/Contents/Info.plist','VibeDays.app/Contents/MacOS/VibeDays','VibeDays.app/Contents/Resources/tray-template.png','VibeDays.app/Contents/_CodeSignature/CodeResources'],
  win32: ['VibeDays.exe'],
};
const fail = message => Object.assign(new Error(message), { code: 'REPOSITORY_BUNDLE_INVALID' });
async function digest(file) { const hash = crypto.createHash('sha256'); for await (const chunk of createReadStream(file)) hash.update(chunk); return hash.digest('hex'); }
async function checkPE(root, relative, requireX64 = false) {
  const file = await fs.open(path.join(root, relative), 'r');
  try {
    const header = Buffer.alloc(64); await file.read(header, 0, 64, 0);
    const offset = header.readUInt32LE(0x3c), signature = Buffer.alloc(6);
    if (offset > 16 * 1024 * 1024 || (await file.read(signature, 0, 6, offset)).bytesRead !== 6 || header.subarray(0, 2).toString() !== 'MZ' || signature.subarray(0, 4).toString() !== 'PE\0\0' || requireX64 && signature.readUInt16LE(4) !== 0x8664) throw fail('A bundled Windows executable has an invalid platform header: ' + relative);
  } finally { await file.close(); }
}
async function entry(root, relative, source = false) {
  if (typeof relative !== 'string' || !relative || relative.includes('\\') || relative.split('/').some(part => ['', '.', '..', '.local', '.git', '.runtime'].includes(part))) throw fail('Invalid repository bundle path.');
  let file = root;
  for (const part of relative.split('/')) { file = path.join(file, part); if ((await fs.lstat(file)).isSymbolicLink()) throw fail('Bundled files cannot pass through links.'); }
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size >= 100 * 1024 * 1024) throw fail('A bundled file is not an ordinary file below 100 MiB: ' + relative);
  if (source && /\.(?:cs|manifest|m|h|plist)$/.test(relative)) {
    const bytes = Buffer.from((await fs.readFile(file, 'utf8')).replaceAll('\r\n', '\n'));
    return { path: relative, bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
  }
  return { path: relative, bytes: stat.size, sha256: await digest(file) };
}
/** Record only reviewed native files after a build or verified CI import. */
export async function recordNativeBundle({ root = scriptsRoot, platform = process.platform, provenance = 'local build' } = {}) {
  if (!nativeFiles[platform]) throw fail('Native bundles support Windows and macOS.');
  root = path.resolve(root);
  const file = path.join(root, 'desktop', 'prebuilt-manifest.json');
  const manifest = await fs.readFile(file, 'utf8').then(JSON.parse).catch(error => { if (error.code === 'ENOENT') return { schema_version: 1, platforms: {} }; throw error; });
  manifest.platforms[platform] = { provenance, sources: await Promise.all(nativeSources[platform].map(relative => entry(root, relative, true))), files: await Promise.all(nativeFiles[platform].map(relative => entry(root, relative))) };
  await fs.writeFile(file, JSON.stringify(manifest, null, 2) + '\n');
  return manifest.platforms[platform];
}
export async function verifyRepositoryBundle({ root = scriptsRoot, platform = process.platform } = {}) {
  root = path.resolve(root);
  if (!nativeFiles[platform]) throw fail('Unsupported repository platform.');
  const targets = [platform];
  const manifest = JSON.parse(await fs.readFile(path.join(root, 'runtime', 'bundle-manifest.json'), 'utf8'));
  const native = JSON.parse(await fs.readFile(path.join(root, 'desktop', 'prebuilt-manifest.json'), 'utf8'));
  const selected = manifest.files?.filter(file => platform === 'win32' ? ['runtime/node.exe','runtime/LICENSE'].includes(file.path) : file.path.startsWith('runtime/archives/') || file.path.startsWith('runtime/LICENSE-darwin-'));
  if (!Array.isArray(selected) || platform === 'win32' && (selected.length !== 2 || !['runtime/node.exe', 'runtime/LICENSE'].every(relative => selected.some(file => file.path === relative)))) throw fail('The complete Windows runtime manifest is required.');
  let checked = 0;
  for (const saved of selected) {
    const actual = await entry(root, saved.path);
    if (actual.bytes !== saved.bytes || actual.sha256 !== saved.sha256) throw fail('Bundled runtime changed: ' + saved.path);
    checked++;
  }
  if (platform === 'win32') { await checkPE(root, 'runtime/node.exe', true); await checkPE(root, 'VibeDays.exe'); }
  else {
    if (manifest.node_version !== NODE_VERSION || selected.length !== 4) throw fail('Both pinned macOS archives and licenses are required.');
    for (const arch of ['arm64','x64']) {
      const key = 'darwin-' + arch, saved = manifest.archives?.[key], pinned = NODE_ARCHIVES[key];
      if (!saved || ['file','sha256','member','license'].some(field => saved[field] !== pinned[field]) || !saved.binary?.sha256 || !saved.license_file?.sha256) throw fail('Invalid pinned macOS runtime metadata.');
      const archive = selected.find(file => file.path === 'runtime/archives/' + pinned.file);
      const license = selected.find(file => file.path === 'runtime/LICENSE-' + key);
      if (!archive || archive.sha256 !== pinned.sha256 || JSON.stringify(saved.archive_file) !== JSON.stringify(archive) || !license || license.sha256 !== saved.license_file.sha256) throw fail('Incomplete pinned macOS runtime archive/license.');
    }
    const binary = await fs.readFile(path.join(root, 'VibeDays.app/Contents/MacOS/VibeDays'));
    const magic = binary.readUInt32BE(0);
    if (magic !== 0xcafebabe || binary.readUInt32BE(4) !== 2 || ![0x01000007,0x0100000c].every(cpu => [binary.readUInt32BE(8),binary.readUInt32BE(28)].includes(cpu))) throw fail('A Universal arm64/x86_64 Mach-O launcher is required.');
    if (!((await fs.stat(path.join(root,'VibeDays.app/Contents/MacOS/VibeDays'))).mode & 0o111)) throw fail('The native launcher must be executable.');
  }
  for (const target of targets) {
    const saved = native.platforms?.[target];
    if (!saved || !Array.isArray(saved.files) || !Array.isArray(saved.sources)) throw fail('A verified native bundle is still required for ' + target + '.');
    if (saved.sources.length !== nativeSources[target].length || !nativeSources[target].every(relative => saved.sources.some(file => file.path === relative)) || saved.files.length !== nativeFiles[target].length || !nativeFiles[target].every(relative => saved.files.some(file => file.path === relative))) throw fail('The complete native source/file manifest is required.');
    for (const file of [...saved.sources, ...saved.files]) {
      const actual = await entry(root, file.path, saved.sources.includes(file));
      if (actual.bytes !== file.bytes || actual.sha256 !== file.sha256) throw fail('Rebuild/import the native launcher after changing ' + file.path + '.');
      checked++;
    }
  }
  return { platform, node_version: manifest.node_version, checked_files: checked };
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    const args = process.argv.slice(2);
    if (args.length && (args.length !== 2 || args[0] !== '--platform')) throw fail('Use --platform win32 or --platform darwin.');
    process.stdout.write(JSON.stringify(await verifyRepositoryBundle({ platform: args[1] || process.platform }), null, 2) + '\n');
  } catch (error) { process.stderr.write(`${error.code || 'REPOSITORY_BUNDLE_FAILED'}: ${error.message}\n`); process.exitCode = 1; }
}
