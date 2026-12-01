import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readJson } from '../../core/common.mjs';
import { assertUserDataPath } from '../../core/preferences.mjs';
import { openDefaultBrowser, serviceHealth } from '../agent.mjs';
import { serviceLockFile } from '../service-mode.mjs';
import { createDemoConfig } from './service.mjs';
import { DEMO_ID } from './seed.mjs';

export async function probeDemoService(config, { readLock = readJson, probe = serviceHealth } = {}) {
  let owner;
  try { owner = await readLock(serviceLockFile(config)); }
  catch (error) { if (error instanceof SyntaxError) return null; throw error; }
  const value = await probe({ ...config, expectedServiceScope: config.serviceScope }, owner?.port, owner?.instanceId);
  return value?.mode === 'demo' && value.dataset_id === DEMO_ID ? { value, port: owner.port } : null;
}

export async function openDemo({ openBrowser = true, browser = openDefaultBrowser, timeoutMs = 15000 } = {}) {
  const config = createDemoConfig(), lockFile = serviceLockFile(config);
  await assertUserDataPath(config, lockFile);
  await fs.mkdir(config.runtimeRoot, { recursive: true });
  const health = () => probeDemoService(config);
  let current = await health(), log = null;
  const reused = Boolean(current);
  if (!current) {
    const id = randomUUID();
    log = path.join(config.runtimeRoot, 'service-' + id + '.log');
    const errorLog = path.join(config.runtimeRoot, 'service-' + id + '.error.log');
    const temporary = path.join(config.runtimeRoot, 'tmp');
    for (const file of [log, errorLog, temporary]) await assertUserDataPath(config, file);
    await fs.mkdir(temporary, { recursive: true });
    const output = await fs.open(log, 'a'), errors = await fs.open(errorLog, 'a');
    try {
      const child = spawn(process.execPath, [path.join(config.scriptsRoot, 'app', 'demo', 'worker.mjs')], {
        cwd: config.scriptsRoot, detached: true, windowsHide: true, stdio: ['ignore', output.fd, errors.fd],
        env: { ...process.env, TEMP: temporary, TMP: temporary, TMPDIR: temporary },
      });
      await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
      child.unref();
    } finally { await output.close(); await errors.close(); }
    const deadline = Date.now() + timeoutMs;
    do {
      current = await health();
      if (!current) await new Promise(resolve => setTimeout(resolve, 150));
    } while (!current && Date.now() < deadline);
    if (!current) throw new Error('Demo service did not become ready. Check ' + errorLog);
  }
  const url = `http://127.0.0.1:${current.port}/`;
  let browserRequested = false, browserError = null;
  if (openBrowser) {
    try { await browser(url, config); browserRequested = true; }
    catch (error) { browserError = error.message; }
  }
  return { ready: true, mode: 'demo', dataset_id: DEMO_ID, url, reused,
    browser_requested: browserRequested, browser_error: browserError, ...(log ? { log } : {}) };
}

export async function runDemoCommand(args = []) {
  if (args.some(arg => arg !== '--no-open') || new Set(args).size !== args.length) throw new Error('demo supports only --no-open.');
  return openDemo({ openBrowser: !args.includes('--no-open') });
}
