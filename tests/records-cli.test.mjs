import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { scriptsRoot } from '../core/common.mjs';

test('the upload-only CLI needs no data clone or AI; desktop rejects standalone watch and Linux stops on SIGTERM', { timeout: 45000 }, async t => {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'records-cli-'));
  t.after(async () => { assert.ok(path.resolve(root).startsWith(path.resolve(parent) + path.sep)); await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  const installation = path.join(root, 'Scripts'); await fs.mkdir(installation);
  // Copy public code only. The test never consults this checkout's private
  // settings, source histories, runtime state or configured uploader endpoints.
  for (const name of ['app', 'core', 'agents', 'processing', 'shared', 'schemas', 'features', 'visual-schemes']) await fs.cp(path.join(scriptsRoot, name), path.join(installation, name), { recursive: true, filter: source => !path.relative(path.join(scriptsRoot, name), source).split(path.sep).some(part => ['.local', 'tests', 'history'].includes(part)) });
  for (const name of ['agent.mjs', 'package.json']) await fs.copyFile(path.join(scriptsRoot, name), path.join(installation, name));
  const invoke = args => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['agent.mjs', 'collector', ...args], { cwd: installation, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = ''; child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject); child.on('exit', code => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error('Collector CLI failed: ' + stderr)));
  });
  assert.equal((await invoke(['status'])).state, 'disabled');
  const once = await invoke(['once']); assert.equal(once.state, 'disabled'); assert.equal(once.model_called, false);
  if (['win32', 'darwin'].includes(process.platform)) {
    await assert.rejects(invoke(['watch']), /owned by the VibeDays tray/);
    assert.equal(await fs.stat(path.join(root, 'AIdiaryData')).catch(() => null), null);
    return;
  }
  const child = spawn(process.execPath, ['agent.mjs', 'collector', 'watch'], { cwd: installation, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode == null) child.kill(); });
  let output = '', signalled = false;
  const stopped = new Promise((resolve, reject) => {
    child.on('error', reject); child.on('close', code => resolve(code));
    child.stdout.on('data', chunk => { output += chunk; if (!signalled && output.includes('"state":"disabled"')) { signalled = true; child.kill('SIGTERM'); } });
  });
  const code = await stopped;
  assert.equal(signalled, true);
  // Windows terminates a foreign child directly; POSIX exercises the CLI's
  // SIGTERM handler and graceful cancellation path.
  if (process.platform !== 'win32') { assert.equal(code, 0); assert.match(output, /stopped/); }
  assert.equal(await fs.stat(path.join(root, 'AIdiaryData')).catch(() => null), null);
  assert.equal(await fs.stat(path.join(installation, '.local', 'records')).catch(() => null), null);
});
