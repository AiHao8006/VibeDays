import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { acquireLock } from '../core/common.mjs';
const scriptsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
test('concurrent recovery of an abandoned lock permits exactly one new owner', async t => {
  const root = path.join(scriptsRoot, '.local', 'tests', 'lock-' + crypto.randomUUID());
  await fs.mkdir(root, {recursive:true});
  t.after(() => fs.rm(root, {recursive:true,force:true}));
  const config = {workspaceRoot:path.dirname(scriptsRoot)};
  const file = path.join(root, 'writer.lock');
  await fs.writeFile(file, JSON.stringify({pid:2147483647,instanceId:'dead'}));
  const results = await Promise.allSettled([acquireLock(config,file), acquireLock(config,file)]);
  const winners = results.filter(result => result.status === 'fulfilled');
  assert.equal(winners.length, 1);
  const owner = JSON.parse(await fs.readFile(file,'utf8'));
  assert.equal(owner.instanceId, winners[0].value.instanceId);
  await winners[0].value.release();
  await assert.rejects(fs.access(file));
});

test('abandoned recovery guards and truncated metadata cannot block a fresh OS lease', async t => {
  const root = path.join(scriptsRoot, '.local', 'tests', 'lock-' + crypto.randomUUID());
  await fs.mkdir(root, { recursive: true });
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = { workspaceRoot: path.dirname(scriptsRoot) }, file = path.join(root, 'writer.lock');
  await fs.writeFile(file, JSON.stringify({ pid: 2147483647, instanceId: 'dead-writer' }));
  await fs.writeFile(file + '.recovery', JSON.stringify({ pid: 2147483647, instanceId: 'dead-recovery' }));
  const owner = await acquireLock(config, file); await owner.release();
  await fs.writeFile(file, '{');
  const next = await acquireLock(config, file); await next.release();
  assert.equal(JSON.parse(await fs.readFile(file + '.recovery', 'utf8')).instanceId, 'dead-recovery');
});
