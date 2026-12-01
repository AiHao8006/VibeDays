import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const sourcePaths = ['desktop/macos/VibeDays.m', 'desktop/macos/BundledNode.m', 'desktop/macos/BundledNode.h', 'desktop/macos/Info.plist', 'desktop/assets/tray-template.png'];
const nativePaths = ['VibeDays.app/Contents/Info.plist', 'VibeDays.app/Contents/MacOS/VibeDays', 'VibeDays.app/Contents/Resources/tray-template.png', 'VibeDays.app/Contents/_CodeSignature/CodeResources'];
const required = () => Object.assign(new Error('Rebuild the VibeDays Mac native application from the current sources before opening it. See docs/MAC_RECORDS_V2_HANDOFF.md.'), { code: 'DESKTOP_NATIVE_BUILD_REQUIRED' });

async function ordinary(root, relative, maximumBytes) {
  let current = path.parse(root).root;
  const parts = [...path.relative(current, root).split(path.sep).filter(Boolean), ...relative.split('/')];
  for (const part of parts) {
    current = path.join(current, part);
    if ((await fs.lstat(current)).isSymbolicLink()) throw required();
  }
  const info = await fs.stat(current);
  if (!info.isFile() || info.size >= maximumBytes) throw required();
  const bytes = await fs.readFile(current);
  if (bytes.length !== info.size) throw required();
  return bytes;
}

function completeEntries(entries, expected) {
  if (!Array.isArray(entries) || entries.length !== expected.length || new Set(entries.map(entry => entry?.path)).size !== expected.length) throw required();
  for (const entry of entries) if (!entry || !expected.includes(entry.path) || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0 || !/^[a-f0-9]{64}$/.test(entry.sha256 || '')) throw required();
  return entries;
}

/** Freshness only: real macOS signing, architecture and runtime acceptance
 * remain separate checks. This guard never reads personal configuration. */
export async function assertNativeDesktopBundle({ scriptsRoot, platform = process.platform } = {}) {
  if (platform !== 'darwin') return { checked: false, platform };
  try {
    if (typeof scriptsRoot !== 'string' || !path.isAbsolute(scriptsRoot)) throw required();
    const root = path.resolve(scriptsRoot);
    const manifest = JSON.parse((await ordinary(root, 'desktop/prebuilt-manifest.json', 1024 * 1024)).toString('utf8'));
    if (manifest?.schema_version !== 1) throw required();
    const selected = manifest.platforms?.darwin;
    const sources = completeEntries(selected?.sources, sourcePaths), natives = completeEntries(selected?.files, nativePaths);
    for (const [entries, source] of [[sources, true], [natives, false]]) for (const entry of entries) {
      let bytes = await ordinary(root, entry.path, 100 * 1024 * 1024);
      if (source && /\.(?:cs|manifest|m|h|plist)$/.test(entry.path)) bytes = Buffer.from(bytes.toString('utf8').replaceAll('\r\n', '\n'));
      if (bytes.length !== entry.bytes || crypto.createHash('sha256').update(bytes).digest('hex') !== entry.sha256) throw required();
    }
    return { checked: true, platform, checked_files: sources.length + natives.length };
  } catch { throw required(); }
}
