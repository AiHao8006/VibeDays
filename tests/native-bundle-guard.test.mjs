import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { assertNativeDesktopBundle } from '../app/native-bundle-guard.mjs';
import { scriptsRoot } from '../shared/paths.mjs';
import { copyRuntimeInstall } from './helpers/install.mjs';

const sources = ['desktop/macos/VibeDays.m', 'desktop/macos/BundledNode.m', 'desktop/macos/BundledNode.h', 'desktop/macos/Info.plist', 'desktop/assets/tray-template.png'];
const natives = ['VibeDays.app/Contents/Info.plist', 'VibeDays.app/Contents/MacOS/VibeDays', 'VibeDays.app/Contents/Resources/tray-template.png', 'VibeDays.app/Contents/_CodeSignature/CodeResources'];
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const code = { code: 'DESKTOP_NATIVE_BUILD_REQUIRED' };
async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const workspace = await fs.mkdtemp(path.join(parent, 'native-freshness-')), root = path.join(workspace, 'Scripts');
  t.after(() => fs.rm(workspace, { recursive: true, force: true }));
  const entries = [];
  for (const [index, relative] of [...sources, ...natives].entries()) {
    const bytes = relative.endsWith('.png') ? Buffer.from([0, 255, 1, 13, 10, 128, index]) : Buffer.from('Synthetic public native file ' + index + '\n');
    const file = path.join(root, ...relative.split('/')); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, bytes);
    entries.push({ path: relative, bytes: bytes.length, sha256: sha(bytes) });
  }
  const manifest = { schema_version: 1, platforms: { win32: { preserve: 'independent Windows manifest' }, darwin: { sources: entries.slice(0, sources.length), files: entries.slice(sources.length) } } };
  const file = path.join(root, 'desktop', 'prebuilt-manifest.json');
  const save = () => fs.writeFile(file, JSON.stringify(manifest)); await save();
  return { workspace, root, file, manifest, save, verify: () => assertNativeDesktopBundle({ scriptsRoot: root, platform: 'darwin' }) };
}

test('fresh Mac fingerprints accept normalized source line endings while preserving binary bytes and Windows metadata', async t => {
  const f = await fixture(t), before = await fs.readFile(f.file);
  const file = path.join(f.root, 'desktop', 'macos', 'VibeDays.m');
  await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replaceAll('\n', '\r\n'));
  assert.deepEqual(await f.verify(), { checked: true, platform: 'darwin', checked_files: 9 });
  assert.deepEqual(await fs.readFile(f.file), before, 'freshness verification never rewrites either platform manifest');
});

for (const relative of ['desktop/macos/VibeDays.m', 'VibeDays.app/Contents/MacOS/VibeDays']) test('stale native input is rejected before startup: ' + relative, async t => {
  const f = await fixture(t); await fs.appendFile(path.join(f.root, ...relative.split('/')), 'Changed public bytes.');
  await assert.rejects(f.verify(), code);
});

test('Mac freshness rejects escaped, missing and duplicated manifest paths without exposing outside contents', async t => {
  const f = await fixture(t), original = structuredClone(f.manifest.platforms.darwin.sources);
  await fs.writeFile(path.join(f.workspace, 'outside.txt'), 'Private outside marker must never reach an error.');
  for (const entries of [[{ ...original[0], path: '../outside.txt' }, ...original.slice(1)], original.slice(1), [original[0], original[0], ...original.slice(2)]]) {
    f.manifest.platforms.darwin.sources = entries; await f.save();
    await assert.rejects(f.verify(), error => error.code === code.code && error.message.includes('MAC_RECORDS_V2_HANDOFF.md') && !error.message.includes('Private outside marker'));
  }
});

test('Mac freshness rejects a source directory link even when its target bytes match', async t => {
  const f = await fixture(t), original = path.join(f.root, 'desktop', 'macos'), moved = path.join(f.root, 'desktop', 'macos-real');
  for (const target of [original, moved]) assert.ok(!path.relative(f.root, target).startsWith('..') && path.resolve(target) !== path.resolve(f.root));
  await fs.rename(original, moved); await fs.symlink(moved, original, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(f.verify(), code);
});

test('Windows and Linux paths do not inspect a Mac manifest', async () => {
  for (const platform of ['win32', 'linux']) assert.deepEqual(await assertNativeDesktopBundle({ platform }), { checked: false, platform });
});

test('the actual Mac worker entry rejects stale native files before reading private requests/configuration or creating a service', async t => {
  const f = await fixture(t);
  await copyRuntimeInstall(f.root);
  await fs.mkdir(path.join(f.root, '.local'), { recursive: true });
  const invalidPrivateConfig = path.join(f.root, '.local', 'config.json'); await fs.writeFile(invalidPrivateConfig, '{preserve this malformed private configuration');
  await fs.appendFile(path.join(f.root, 'desktop', 'macos', 'VibeDays.m'), 'Stale source.');
  const preload = path.join(f.workspace, 'darwin-preload.mjs'); await fs.writeFile(preload, "Object.defineProperty(process, 'platform', { value: 'darwin' });\n");
  const request = path.join(f.root, '.local', 'must-not-read.request.json'); await fs.writeFile(request, '{invalid private request');
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, path.join(f.root, 'app', 'desktop-controller.mjs'), '--request', request], { cwd: f.root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = ''; child.stdout.on('data', bytes => stdout += bytes); child.stderr.on('data', bytes => stderr += bytes);
    const timer = setTimeout(() => { child.kill(); reject(new Error('Synthetic Mac startup guard did not exit.')); }, 10000);
    child.once('error', error => { clearTimeout(timer); reject(error); }); child.once('close', exitCode => { clearTimeout(timer); resolve({ exitCode, stdout, stderr }); });
  });
  assert.equal(result.exitCode, 1, result.stderr);
  assert.ok(result.stdout.trim(), 'The worker must report its classified startup failure: ' + result.stderr);
  const events = result.stdout.trim().split('\n').map(JSON.parse);
  assert.equal(events[0].code, code.code); assert.match(events[0].message, /MAC_RECORDS_V2_HANDOFF\.md/);
  assert.deepEqual(events.map(event => event.type), ['status', 'exit']);
  assert.deepEqual((await fs.readdir(path.join(f.root, '.local'))).sort(), ['config.json', 'must-not-read.request.json']);
  assert.equal(await fs.readFile(invalidPrivateConfig, 'utf8'), '{preserve this malformed private configuration');
});
