import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot } from '../../shared/paths.mjs';

/** A complete isolated install, shared by entrypoint and configuration tests. */
export async function copyRuntimeInstall(destination) {
  await fs.mkdir(destination, { recursive: true });
  const entries = ['app', 'core', 'shared', 'processing', 'agents', 'features', 'visual-schemes', 'web', 'schemas', 'scripts', '.agents', 'agent.mjs', 'cli.mjs', 'history.mjs', 'package.json'];
  for (const entry of entries) await fs.cp(path.join(scriptsRoot, entry), path.join(destination, entry), {
    recursive: true,
    filter: source => !path.relative(path.join(scriptsRoot, entry), source).split(path.sep).some(part => ['tests', 'fixtures', '.local', '.git'].includes(part)),
  });
  await fs.mkdir(path.join(destination, 'desktop', 'assets'), { recursive: true });
  for (const variant of ['light', 'dark']) await fs.copyFile(path.join(scriptsRoot, 'desktop', 'assets', `tray-${variant}.svg`), path.join(destination, 'desktop', 'assets', `tray-${variant}.svg`));
  // Real Darwin worker-entry tests use the same public fingerprint contract as
  // a packaged installation. The caller must first build/verify the Mac App.
  if (process.platform === 'darwin') for (const entry of ['desktop/prebuilt-manifest.json', 'desktop/macos/VibeDays.m', 'desktop/macos/BundledNode.m', 'desktop/macos/BundledNode.h', 'desktop/macos/Info.plist', 'desktop/assets/tray-template.png', 'VibeDays.app/Contents/Info.plist', 'VibeDays.app/Contents/MacOS/VibeDays', 'VibeDays.app/Contents/Resources/tray-template.png', 'VibeDays.app/Contents/_CodeSignature/CodeResources']) {
    const target = path.join(destination, entry); await fs.mkdir(path.dirname(target), { recursive: true }); await fs.copyFile(path.join(scriptsRoot, entry), target);
  }
}
