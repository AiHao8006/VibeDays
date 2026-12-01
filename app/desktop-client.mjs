import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { atomicJson, readJson } from '../core/common.mjs';
import { assertCollectorPath } from '../core/engine.mjs';

export function desktopExecutable(root, platform = process.platform) {
  return platform === 'win32' ? path.join(root, 'VibeDays.exe') : platform === 'darwin' ? path.join(root, 'VibeDays.app', 'Contents', 'MacOS', 'VibeDays') : null;
}

export async function launchDesktop(config, { openBrowser = true, openBrowserOnStart = false, frontendAction = null, expectedScope = null, timeoutMs = 30000, platform = process.platform, spawnProcess = spawn } = {}) {
  if (typeof openBrowser !== 'boolean' || typeof openBrowserOnStart !== 'boolean' || frontendAction != null && !['refresh', 'sync', 'none'].includes(frontendAction)) throw Object.assign(new Error('Invalid desktop action.'), { code: 'DESKTOP_REQUEST_INVALID' });
  const executable = desktopExecutable(config.scriptsRoot, platform);
  if (!executable) throw Object.assign(new Error('No native desktop entrypoint for this platform.'), { code: 'DESKTOP_PLATFORM_UNSUPPORTED' });
  await fs.access(executable).catch(() => { throw Object.assign(new Error('VibeDays desktop application is missing. Invoke the Skill to build or install the platform package.'), { code: 'DESKTOP_LAUNCHER_MISSING' }); });
  const directory = await assertCollectorPath(config, path.join(config.runtimeRoot, 'desktop-requests'));
  await fs.mkdir(directory, { recursive: true });
  const id = crypto.randomUUID(), requestFile = path.join(directory, id + '.request.json'), responseFile = path.join(directory, id + '.response.json');
  await atomicJson(requestFile, { version: 1, node: process.execPath, controller: path.join(config.scriptsRoot, 'app', 'desktop-controller.mjs'), sourceId: config.sourceId, runtimeRoot: config.runtimeRoot, openBrowser, ...(openBrowserOnStart ? { openBrowserOnStart } : {}), ...(openBrowser && frontendAction ? { frontendAction } : {}), ...(expectedScope ? { expectedScope } : {}), responseFile });
  let childError, exited = null, consumed = false, failed = false;
  try {
    const child = spawnProcess(executable, ['--request', requestFile], { cwd: config.scriptsRoot, detached: true, windowsHide: true, stdio: 'ignore' });
    child.once('error', error => { childError = error; });
    child.once('exit', (code, signal) => { exited = { code, signal, at: Date.now() }; });
    child.unref();
    const deadline = Date.now() + timeoutMs;
    do {
      if (childError) { failed = true; throw childError; }
      const receipt = await readJson(responseFile);
      if (receipt) { consumed = true; if (receipt.ready !== true) throw Object.assign(new Error(receipt.error || 'Invoke the VibeDays Skill to inspect startup.'), { code: receipt.code || 'DESKTOP_START_FAILED' }); return { ...receipt, desktop: { application: platform === 'win32' ? 'exe' : 'app', tray_requested: true } }; }
      if (exited && Date.now() - exited.at >= 150) throw Object.assign(new Error('The native tray application exited before confirming startup. Invoke the VibeDays Skill to inspect the launch error.'), { code: 'DESKTOP_NATIVE_EXITED' });
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    throw Object.assign(new Error('Tray startup did not confirm readiness. Invoke the VibeDays Skill to inspect it; no process was stopped.'), { code: 'DESKTOP_START_TIMEOUT' });
  } catch (error) { if (error.code !== 'DESKTOP_START_TIMEOUT') failed = true; throw error; }
  finally { await fs.rm(responseFile, { force: true }); if (consumed || failed) await fs.rm(requestFile, { force: true }); }
}
