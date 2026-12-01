import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { scriptsRoot } from '../shared/paths.mjs';

const execute = promisify(execFile);

test('canonical Windows launchers have ASCII names and legacy entrypoints forward to them', async () => {
  for (const [legacy, canonical] of [['打开日记.cmd', 'open-diary.cmd'], ['打开Cursor日记.cmd', 'open-cursor-diary.cmd'], ['打开演示.cmd', 'open-demo.cmd']]) {
    const source = await fs.readFile(path.join(scriptsRoot, 'scripts', canonical), 'utf8');
    assert.doesNotMatch(source, /\p{Script=Han}/u);
    assert.match(await fs.readFile(path.join(scriptsRoot, 'scripts', legacy), 'utf8'), new RegExp('%~dp0' + canonical.replaceAll('.', '\\.')));
  }
});

test('a missing Windows native launcher reports the recovery path in English', { skip: process.platform !== 'win32' }, async t => {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const directory = await fs.mkdtemp(path.join(parent, 'launcher-language-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const scripts = path.join(directory, 'scripts');
  await fs.mkdir(scripts);
  const script = path.join(scripts, 'start.ps1');
  await fs.copyFile(path.join(scriptsRoot, 'scripts', 'start.ps1'), script);
  await assert.rejects(execute('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], { windowsHide: true }), error => {
    assert.match(error.stderr, /VibeDays\.exe is missing/);
    assert.match(error.stderr, /Invoke the VibeDays Skill/);
    return true;
  });
});

test('a missing Linux runtime reports an English installation instruction', { skip: process.platform === 'win32' }, async t => {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const directory = await fs.mkdtemp(path.join(parent, 'launcher-language-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const scripts = path.join(directory, 'installation', 'scripts');
  await fs.mkdir(scripts, { recursive: true });
  const script = path.join(scripts, 'linux.sh'), unavailable = path.join(directory, 'unavailable-node');
  await fs.copyFile(path.join(scriptsRoot, 'scripts', 'linux.sh'), script);
  await fs.writeFile(unavailable, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await assert.rejects(execute('/bin/bash', [script], { env: { ...process.env, AIDIARY_NODE: unavailable } }), error => {
    assert.match(error.stderr, /Node\.js 24\+ is required/);
    assert.doesNotMatch(error.stderr, /\p{Script=Han}/u);
    return true;
  });
});
