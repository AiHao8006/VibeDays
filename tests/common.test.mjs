import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { atomicJson, diaryDate, findCodexExecutable, prepareCodexHome } from '../core/common.mjs';

const scriptsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
test('Shanghai diary dates change at 04:00 through month and year boundaries', () => {
  assert.equal(diaryDate(new Date('2026-10-10T19:59:59.999Z')), '2026-10-10');
  assert.equal(diaryDate(new Date('2026-10-10T20:00:00.000Z')), '2026-10-11');
  assert.equal(diaryDate(new Date('2026-12-31T19:59:59.999Z')), '2026-12-31');
  assert.equal(diaryDate(new Date('2026-12-31T20:00:00.000Z')), '2027-01-01');
  assert.equal(diaryDate(new Date('2026-02-28T18:00:00.000Z')), '2026-02-28');
});
async function fixture(t) {
  const root = path.join(scriptsRoot, '.local', 'tests', 'atomic-' + crypto.randomUUID());
  await fs.mkdir(root, { recursive: true });
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, file: path.join(root, 'status.json') };
}

test('Windows atomic replacement retries a temporary sharing error then succeeds', async t => {
  const { file, root } = await fixture(t);
  await fs.writeFile(file, '{"previous":true}');
  let calls = 0; const waits = [];
  await atomicJson(file, { next: true }, {
    platform: 'win32', wait: async delay => waits.push(delay),
    rename: async (...args) => { if (++calls < 3) throw Object.assign(new Error('sharing violation'), { code: 'EACCES' }); return fs.rename(...args); },
  });
  assert.equal(calls, 3); assert.deepEqual(waits, [30, 60]);
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), { next: true });
  assert.deepEqual(await fs.readdir(root), ['status.json']);
});

test('persistent Windows permission error stops after five attempts and preserves the old file', async t => {
  const { file, root } = await fixture(t);
  await fs.writeFile(file, '{"previous":true}');
  let calls = 0; const waits = [], error = Object.assign(new Error('denied'), { code: 'EPERM' });
  await assert.rejects(atomicJson(file, { next: true }, { platform: 'win32', wait: async delay => waits.push(delay), rename: async () => { calls++; throw error; } }), failure => failure === error);
  assert.equal(calls, 5); assert.deepEqual(waits, [30, 60, 120, 240]);
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), { previous: true });
  assert.deepEqual(await fs.readdir(root), ['status.json']);
});

test('other rename failures and non-Windows permissions are not retried', async t => {
  const { file } = await fixture(t);
  for (const [platform, code] of [['win32', 'EIO'], ['linux', 'EACCES']]) {
    let calls = 0, waits = 0;
    await assert.rejects(atomicJson(file, {}, { platform, wait: async () => waits++, rename: async () => { calls++; throw Object.assign(new Error('denied'), { code }); } }));
    assert.equal(calls, 1); assert.equal(waits, 0);
  }
});

test('Linux discovers a newer existing VS Code CLI without requiring a global install or PATH edit', async t => {
  const { root } = await fixture(t), userRoot = path.join(root, 'user');
  const older = path.join(userRoot, '.local', 'bin', 'codex');
  const newer = path.join(userRoot, '.vscode-server', 'extensions', 'openai.chatgpt-fixture', 'bin', 'linux-x86_64', 'codex');
  const wrongArch = path.join(userRoot, '.vscode-server', 'extensions', 'openai.chatgpt-fixture', 'bin', 'linux-aarch64', 'codex');
  for (const file of [older, newer, wrongArch]) { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, '#!/bin/sh\nexit 0\n', { mode: 0o700 }); }
  await fs.utimes(older, new Date('2025-01-01'), new Date('2025-01-01'));
  await fs.utimes(newer, new Date('2026-01-01'), new Date('2026-01-01'));
  assert.equal(await findCodexExecutable(path.join(userRoot, '.codex'), 'linux', { pathEnv: path.dirname(older), arch: 'x64' }), newer);
});

test('changed read-only source login repairs the isolated copy but unchanged login preserves child refreshes', async t => {
  const { root } = await fixture(t), codexHome = path.join(root, 'original'), runtimeRoot = path.join(root, 'runtime');
  await fs.mkdir(codexHome);
  const source = path.join(codexHome, 'auth.json'), copied = path.join(runtimeRoot, 'codex-home', 'auth.json');
  const config = { workspaceRoot: root, codexHome, runtimeRoot, isolatedCodexHome: path.dirname(copied) };
  const initial = JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'fixture-initial' } });
  await fs.writeFile(source, initial, { mode: 0o400 });
  await prepareCodexHome(config);
  assert.equal(JSON.parse(await fs.readFile(copied)).tokens.access_token, 'fixture-initial');
  const refreshed = { auth_mode: 'chatgpt', tokens: { access_token: 'fixture-child-refresh' } };
  await atomicJson(copied, refreshed);
  await prepareCodexHome(config);
  assert.deepEqual(JSON.parse(await fs.readFile(copied)), refreshed);
  assert.equal(await fs.readFile(source, 'utf8'), initial);
  await fs.chmod(source, 0o600);
  await fs.writeFile(source, JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'fixture-new-login' } }));
  await fs.chmod(source, 0o400);
  await prepareCodexHome(config);
  assert.equal(JSON.parse(await fs.readFile(copied)).tokens.access_token, 'fixture-new-login');
  if (process.platform !== 'win32') assert.equal((await fs.stat(copied)).mode & 0o777, 0o600);
  if (process.platform === 'win32') await fs.chmod(source, 0o600);
  await fs.rm(source);
  await prepareCodexHome(config);
  assert.equal(JSON.parse(await fs.readFile(copied)).tokens.access_token, 'fixture-new-login');
});

test('model runtime rejects original-history paths and project-external symlink destinations', async t => {
  const { root } = await fixture(t);
  await assert.rejects(prepareCodexHome({ workspaceRoot: root, codexHome: root, runtimeRoot: root, isolatedCodexHome: path.join(root, 'copy') }), /original.*history/);
  const link = path.join(root, 'linked');
  await fs.symlink(path.dirname(root), link, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(prepareCodexHome({ workspaceRoot: root, codexHome: path.join(root, 'source'), runtimeRoot: link, isolatedCodexHome: path.join(link, 'copy') }), /link outside the project/);
});
