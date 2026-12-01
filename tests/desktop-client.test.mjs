import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { atomicJson, scriptsRoot } from '../core/common.mjs';
import { desktopExecutable, launchDesktop } from '../app/desktop-client.mjs';

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'desktop-client-'));
  const config = { workspaceRoot: root, scriptsRoot: root, runtimeRoot: path.join(root, '.local'), sourceId: 'codex-desktop-client' };
  await fs.writeFile(path.join(root, 'VibeDays.exe'), 'synthetic executable; never run');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, config };
}
const child = () => Object.assign(new EventEmitter(), { unref() {} });

test('native entrypoint selection uses Windows exe and macOS app executable', () => {
  assert.equal(desktopExecutable('/install', 'win32'), path.join('/install', 'VibeDays.exe'));
  assert.equal(desktopExecutable('/install', 'darwin'), path.join('/install', 'VibeDays.app', 'Contents', 'MacOS', 'VibeDays'));
  assert.equal(desktopExecutable('/install', 'linux'), null);
});

test('agent dispatches the native application and consumes its verified receipt without exposing logs', async t => {
  const f = await fixture(t); let written;
  const result = await launchDesktop(f.config, { platform: 'win32', openBrowser: false, frontendAction: 'refresh', expectedScope: 'a'.repeat(64), spawnProcess: (command, args, options) => {
    assert.equal(command, path.join(f.root, 'VibeDays.exe')); assert.equal(args[0], '--request'); assert.equal(options.stdio, 'ignore'); assert.equal(options.detached, true);
    written = (async () => { const request = JSON.parse(await fs.readFile(args[1], 'utf8')); assert.equal(request.openBrowser, false); assert.equal(request.frontendAction, undefined); assert.equal(request.sourceId, f.config.sourceId); assert.equal(request.expectedScope, 'a'.repeat(64)); await atomicJson(request.responseFile, { ready: true, url: 'http://127.0.0.1:4318/', browser_requested: false }); })();
    return child();
  } });
  await written; assert.equal(result.desktop.tray_requested, true);
  assert.deepEqual(await fs.readdir(path.join(f.config.runtimeRoot, 'desktop-requests')), []);
});

test('known startup failures return their code promptly and clean request files', async t => {
  const f = await fixture(t); let written;
  await assert.rejects(launchDesktop(f.config, { platform: 'win32', spawnProcess: (_command, args) => { written = (async () => { const request = JSON.parse(await fs.readFile(args[1], 'utf8')); await atomicJson(request.responseFile, { ready: false, code: 'DESKTOP_SETTINGS_BUSY', error: 'Ask the Agent to finish current work.' }); })(); return child(); } }), { code: 'DESKTOP_SETTINGS_BUSY' });
  await written; assert.deepEqual(await fs.readdir(path.join(f.config.runtimeRoot, 'desktop-requests')), []);
});

test('an exited native process does not become a full startup timeout', async t => {
  const f = await fixture(t), started = Date.now();
  await assert.rejects(launchDesktop(f.config, { platform: 'win32', timeoutMs: 3000, spawnProcess: () => { const process = child(); queueMicrotask(() => process.emit('exit', 1, null)); return process; } }), { code: 'DESKTOP_NATIVE_EXITED' });
  assert.ok(Date.now() - started < 2000); assert.deepEqual(await fs.readdir(path.join(f.config.runtimeRoot, 'desktop-requests')), []);
});

test('invalid requests, unavailable launchers and synchronous spawn errors never start a service fallback', async t => {
  const f = await fixture(t);
  for (const options of [{ openBrowser: 'yes' }, { openBrowserOnStart: null }, { frontendAction: 'unknown' }]) await assert.rejects(launchDesktop(f.config, { platform: 'win32', ...options }), { code: 'DESKTOP_REQUEST_INVALID' });
  await assert.rejects(launchDesktop(f.config, { platform: 'win32', spawnProcess: () => { throw Object.assign(new Error('Synthetic unavailable native application'), { code: 'ENOENT' }); } }), { code: 'ENOENT' });
  assert.deepEqual(await fs.readdir(path.join(f.config.runtimeRoot, 'desktop-requests')), []);
  await fs.rm(path.join(f.root, 'VibeDays.exe'));
  await assert.rejects(launchDesktop(f.config, { platform: 'win32' }), { code: 'DESKTOP_LAUNCHER_MISSING' });
});
