import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { scriptsRoot } from '../shared/paths.mjs';
import { recordNativeBundle, verifyRepositoryBundle } from '../scripts/verify-repository-bundle.mjs';

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'repository-bundle-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const write = async (relative, bytes) => { const file = path.join(root, relative); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, bytes); };
  const pe = Buffer.alloc(80); pe.write('MZ'); pe.writeUInt32LE(64, 0x3c); pe.write('PE\0\0', 64); pe.writeUInt16LE(0x8664, 68);
  await write('VibeDays.exe', pe); await write('runtime/node.exe', pe); await write('runtime/LICENSE', 'Synthetic upstream license\n');
  for (const file of ['desktop/windows/VibeDays.cs', 'desktop/windows/TrayIcons.cs', 'desktop/windows/app.manifest']) await write(file, 'synthetic source\r\nsecond line\r\n');
  for (const file of ['desktop/assets/tray-light.ico', 'desktop/assets/tray-dark.ico']) await write(file, 'synthetic icon');
  const files = await Promise.all(['runtime/node.exe', 'runtime/LICENSE'].map(async relative => { const bytes = await fs.readFile(path.join(root, relative)); return { path: relative, bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') }; }));
  await write('runtime/bundle-manifest.json', JSON.stringify({ node_version: '24.22.2', files }));
  await recordNativeBundle({ root, platform: 'win32', provenance: 'synthetic test fixture; never executed' });
  return { root, write, verify: () => verifyRepositoryBundle({ root, platform: 'win32' }) };
}

test('a Git/ZIP-style LF checkout verifies against native source fingerprints recorded on Windows', async t => {
  const f = await fixture(t);
  await f.write('desktop/windows/VibeDays.cs', 'synthetic source\nsecond line\n');
  assert.equal((await f.verify()).checked_files, 8);
});

test('changed runtime bytes and stale native source cannot be presented as a ready-to-run bundle', async t => {
  const runtime = await fixture(t); await runtime.write('runtime/node.exe', 'tampered runtime');
  await assert.rejects(runtime.verify(), /Bundled runtime changed/);
  const native = await fixture(t); await native.write('desktop/windows/VibeDays.cs', 'a real source change\n');
  await assert.rejects(native.verify(), /Rebuild\/import the native launcher/);
});

test('incomplete manifests cannot silently omit required runtime or native assets', async t => {
  const f = await fixture(t); await f.write('runtime/bundle-manifest.json', '{"files":[]}');
  await assert.rejects(f.verify(), /complete Windows runtime manifest/);
  const native = await fixture(t); await native.write('desktop/prebuilt-manifest.json', '{"platforms":{"win32":{"sources":[],"files":[]}}}');
  await assert.rejects(native.verify(), /complete native source\/file manifest/);
});
