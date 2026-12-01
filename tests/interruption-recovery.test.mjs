import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { scriptsRoot, acquireLock, lockIsActive } from '../core/common.mjs';
import { beginTaskAttempt, recoverTaskAttempts } from '../core/task-attempts.mjs';
import { runGitProcess } from '../core/sync.mjs';

async function fixture(t) {
  const runtimeRoot = await fs.mkdtemp(path.join(scriptsRoot, '.local', 'recovery-test-'));
  t.after(() => fs.rm(runtimeRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return { workspaceRoot: path.dirname(scriptsRoot), runtimeRoot };
}
const waitFor = async predicate => {
  for (let i = 0; i < 200; i++) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 10)); }
  throw new Error('Fixture did not reach its checkpoint');
};

test('a killed lease owner never requires deleting JSON or recovery guards', async t => {
  const config = await fixture(t), file = path.join(config.runtimeRoot, 'writer.lock');
  const module = pathToFileURL(path.join(scriptsRoot, 'core/common.mjs')).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `import {acquireLock} from ${JSON.stringify(module)};await acquireLock(${JSON.stringify(config)},${JSON.stringify(file)});process.stdout.write('ready');setInterval(()=>{},1000)`], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  await once(child.stdout, 'data');
  await assert.rejects(acquireLock(config, file), { code: 'LOCKED' });
  assert.equal(await lockIsActive(config, file, JSON.parse(await fs.readFile(file))), true);
  const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited;
  const stale = JSON.parse(await fs.readFile(file)); stale.pid = process.pid;
  assert.equal(await lockIsActive(config, file, stale), false, 'an unrelated reused PID cannot keep an abandoned action running');
  await fs.writeFile(file + '.recovery', '{');
  const next = await acquireLock(config, file); await next.release();
});

test('startup removes only abandoned attempt scratch, preserves committed output and live attempts', async t => {
  const config = await fixture(t), first = await beginTaskAttempt(config, 'summary-map', { input: 'old' });
  const output = path.join(config.runtimeRoot, 'summaries', 'completed.json'); await fs.mkdir(path.dirname(output)); await fs.writeFile(output, 'valid completed output');
  const metadata = JSON.parse(await fs.readFile(path.join(first.root, 'attempt.json'))); metadata.pid = 2147483647;
  await fs.writeFile(path.join(first.root, 'attempt.json'), JSON.stringify(metadata)); await fs.writeFile(path.join(first.root, 'partial'), 'incomplete');
  const live = await beginTaskAttempt(config, 'summary-map', { input: 'current' });
  await recoverTaskAttempts(config); await assert.rejects(fs.access(first.root)); await fs.access(live.root); assert.equal(await fs.readFile(output, 'utf8'), 'valid completed output');
});

test('cancelling a real subprocess is immediate and does not wait for its long timeout', async t => {
  const config = await fixture(t), marker = path.join(config.runtimeRoot, 'started'), controller = new AbortController();
  const task = runGitProcess(process.execPath, ['--input-type=module', '-e', `import fs from 'node:fs';fs.writeFileSync(${JSON.stringify(marker)},'ready');setInterval(()=>{},1000)`], { cwd: config.runtimeRoot, signal: controller.signal, timeoutMs: 60000 });
  const rejected = assert.rejects(task, { code: 'TASK_INTERRUPTED' }); await waitFor(() => fs.stat(marker).then(() => true).catch(() => false));
  const began = performance.now(); controller.abort(); await rejected; assert.ok(performance.now() - began < 500);
});
