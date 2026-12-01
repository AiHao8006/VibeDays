import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { BROWSER_CHOICES, validateBrowser } from '../shared/browser-choice.js';
import { readDesktopBrowser } from './desktop-settings.mjs';
export { BROWSER_CHOICES, validateBrowser } from '../shared/browser-choice.js';

const fail = (code, message) => Object.assign(new Error(message), { code });

/** Read only the browser at dispatch time; processing retains its startup snapshot. */
export async function browserPreference(config) {
  if (!config.runtimeRoot || config.demoMode) return validateBrowser(config.desktopSettings?.browser ?? 'system');
  return readDesktopBrowser(config);
}

async function registeredBrowser(executable) {
  const execute = promisify(execFile);
  for (const hive of ['HKCU', 'HKLM']) for (const view of ['64', '32']) {
    try {
      const { stdout } = await execute('reg.exe', ['query', `${hive}\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${executable}`, '/ve', '/reg:' + view], { windowsHide: true, timeout: 2000 });
      const match = /REG_SZ\s+(.+)/.exec(stdout);
      if (match) return match[1].trim().replace(/^"|"$/g, '');
    } catch { /* Continue to standard installation locations. */ }
  }
  return null;
}

export async function resolveBrowserLaunch(url, config, { platform = process.platform, env = process.env, exists = file => fs.stat(file).then(info => info.isFile(), () => false), registered = registeredBrowser, preference = browserPreference } = {}) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || parsed.username || parsed.password) throw new Error('The browser can open only the local diary service.');
  const browser = validateBrowser(await preference(config));
  const choice = BROWSER_CHOICES.find(row => row.value === browser);
  if (!choice.platforms.includes(platform)) throw fail('BROWSER_UNSUPPORTED', `${choice.name} is not supported on this platform. Choose another browser in VibeDays settings.`);
  if (browser === 'system') return { browser, command: platform === 'win32' ? 'explorer.exe' : platform === 'darwin' ? 'open' : 'xdg-open', args: [url] };
  if (platform === 'darwin') return { browser, command: 'open', args: ['-a', { chrome: 'Google Chrome', edge: 'Microsoft Edge', firefox: 'Firefox', safari: 'Safari' }[browser], url] };
  if (platform === 'linux') return { browser, command: { chrome: 'google-chrome', edge: 'microsoft-edge', firefox: 'firefox' }[browser], args: [url] };
  const executable = { chrome: 'chrome.exe', edge: 'msedge.exe', firefox: 'firefox.exe' }[browser];
  const relative = { chrome: ['Google', 'Chrome', 'Application', executable], edge: ['Microsoft', 'Edge', 'Application', executable], firefox: ['Mozilla Firefox', executable] }[browser];
  const candidates = [await registered(executable), ...[env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter(Boolean).map(root => path.win32.join(root, ...relative))];
  for (const candidate of candidates) if (candidate && path.win32.isAbsolute(candidate) && path.win32.basename(candidate).toLowerCase() === executable && await exists(candidate)) return { browser, command: candidate, args: [url] };
  throw fail('BROWSER_NOT_FOUND', `${choice.name} is not installed or could not be found. Install it or select another browser in VibeDays settings.`);
}

export async function openConfiguredBrowser(url, config, { platform = process.platform, spawnProcess = spawn, timeoutMs = 10000, ...options } = {}) {
  const launch = await resolveBrowserLaunch(url, config, { platform, ...options });
  const direct = platform === 'win32' || platform === 'linux' && launch.browser !== 'system';
  await new Promise((resolve, reject) => {
    const child = spawnProcess(launch.command, launch.args, { cwd: config.runtimeRoot, detached: true, windowsHide: true, stdio: 'ignore', shell: false });
    let timer;
    const done = error => { clearTimeout(timer); error ? reject(error) : resolve(); };
    child.once('error', () => done(fail('BROWSER_OPEN_FAILED', 'The browser could not start. Check the selected browser; the diary service remains available at the returned address.')));
    child.once('spawn', () => { if (direct) { child.unref(); done(); } });
    if (!direct) {
      timer = setTimeout(() => { child.kill(); done(fail('BROWSER_OPEN_TIMEOUT', 'The browser launch timed out. The diary service remains available at the returned address.')); }, timeoutMs);
      child.once('close', code => done(code === 0 ? null : fail('BROWSER_OPEN_FAILED', 'The browser could not start. Check the selected browser and open the returned address.')));
    }
  });
}
