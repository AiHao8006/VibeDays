import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { browserPreference, resolveBrowserLaunch, openConfiguredBrowser } from '../app/browser.mjs';
import { fixture } from './helpers/settings.mjs';
import { updateDesktopSettings, desktopSettingsFile } from '../app/desktop-settings.mjs';

const url = 'http://127.0.0.1:4318/#aidiary-action=abc';
test('Chrome selection survives settings reads and manual edits apply to the next dispatch', async t => {
  const f = await fixture(t), before = await fs.readFile(f.config.configFile, 'utf8');
  assert.equal(await browserPreference(f.config), 'system');
  const changed = await updateDesktopSettings(f.config, { browser: 'chrome' });
  assert.equal(changed.restart_required, false);
  assert.equal(await browserPreference(f.config), 'chrome');
  const saved = JSON.parse(await fs.readFile(desktopSettingsFile(f.config), 'utf8'));
  await fs.writeFile(desktopSettingsFile(f.config), JSON.stringify({ ...saved, browser: 'firefox' }));
  assert.equal(await browserPreference(f.config), 'firefox');
  assert.equal(await fs.readFile(f.config.configFile, 'utf8'), before);
  assert.deepEqual(await fs.readdir(f.config.dataRoot), []);
  for (const browser of [null, '', 'custom.exe', { command: 'anything' }]) {
    await assert.rejects(updateDesktopSettings(f.config, { browser }), { code: 'BROWSER_INVALID' });
    await fs.writeFile(desktopSettingsFile(f.config), JSON.stringify({ ...saved, browser }));
    await assert.rejects(browserPreference(f.config), { code: 'BROWSER_INVALID' });
  }
});

test('Windows installed browser discovery handles custom registry paths, spaces and unavailable choices', async () => {
  const command = 'D:\\Browser Apps\\Chrome\\chrome.exe';
  const options = { platform: 'win32', preference: async () => 'chrome', registered: async exe => { assert.equal(exe, 'chrome.exe'); return command; }, exists: async file => file === command };
  assert.deepEqual(await resolveBrowserLaunch(url, {}, options), { browser: 'chrome', command, args: [url] });
  const standard = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  const launch = await resolveBrowserLaunch(url, {}, { ...options, registered: async () => null, env: { ProgramFiles: 'C:\\Program Files' }, exists: async file => file === standard });
  assert.equal(launch.command, standard);
  await assert.rejects(resolveBrowserLaunch(url, {}, { ...options, exists: async () => false }), { code: 'BROWSER_NOT_FOUND' });
  await assert.rejects(resolveBrowserLaunch(url, {}, { ...options, preference: async () => 'safari' }), { code: 'BROWSER_UNSUPPORTED' });
  await assert.rejects(resolveBrowserLaunch('https://example.com/', {}, options), /local/);
  let observed;
  await openConfiguredBrowser(url, { runtimeRoot: 'C:\\Diary' }, { ...options, spawnProcess(command, args, options) {
    observed = { command, args, options }; const child = new EventEmitter(); child.unref = () => {}; queueMicrotask(() => child.emit('spawn')); return child;
  } });
  assert.equal(observed.command, command); assert.deepEqual(observed.args, [url]); assert.equal(observed.options.shell, false);
});

test('macOS and Linux use named applications and keep startup failures visible', async () => {
  for (const [platform, browser, command, args] of [
    ['darwin', 'chrome', 'open', ['-a', 'Google Chrome', url]], ['darwin', 'safari', 'open', ['-a', 'Safari', url]],
    ['linux', 'firefox', 'firefox', [url]], ['linux', 'edge', 'microsoft-edge', [url]],
  ]) assert.deepEqual(await resolveBrowserLaunch(url, {}, { platform, preference: async () => browser }), { browser, command, args });
  await assert.rejects(openConfiguredBrowser(url, {}, { platform: 'darwin', preference: async () => 'chrome', spawnProcess() {
    const child = new EventEmitter(); queueMicrotask(() => child.emit('close', 1)); return child;
  } }), { code: 'BROWSER_OPEN_FAILED' });
  await openConfiguredBrowser(url, {}, { platform: 'linux', preference: async () => 'firefox', timeoutMs: 1, spawnProcess() {
    const child = new EventEmitter(); child.unref = () => {}; child.kill = () => assert.fail('A named browser must keep running independently.');
    queueMicrotask(() => child.emit('spawn')); return child;
  } });
});
