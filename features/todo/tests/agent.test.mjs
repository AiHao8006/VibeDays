import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { agentMenu, resolveMenuChoice } from '../../../app/agent.mjs';
import { copyRuntimeInstall } from '../../../tests/helpers/install.mjs';
import { fixture, privateConfig } from '../../../tests/helpers/settings.mjs';

test('todo menu number, aliases and saved state expose the matching agent action', () => {
  const fonts = { chineseFontAvailable: true };
  assert.equal(resolveMenuChoice('8'), 'todo-enable');
  assert.equal(resolveMenuChoice('Enable todo list'), 'todo-enable');
  assert.equal(resolveMenuChoice('关闭 todo list'), 'todo-disable');
  assert.equal(agentMenu('zh', ['zh'], { todoEnabled: false }, {}, fonts).capabilities.find(row => row.number === 8).action, 'todo-enable');
  assert.equal(agentMenu('en', ['en'], { todoEnabled: true }, {}, fonts).capabilities.find(row => row.number === 8).action, 'todo-disable');
  const chinese = agentMenu('zh', ['en-US'], { todoEnabled: true }, {}, fonts);
  const english = agentMenu('en', ['zh-CN'], { todoEnabled: true }, {}, fonts);
  assert.equal(chinese.ui_language, 'zh');
  assert.equal(english.ui_language, 'en');
  assert.match(chinese.menu_text, /8\. 关闭 todo list/);
  assert.match(english.menu_text, /8\. Disable todo list/);
});

test('public skill actions toggle the shared todo flag without modifying source identity', async t => {
  const f = await fixture(t);
  await copyRuntimeInstall(f.config.scriptsRoot);
  await fs.writeFile(path.join(f.config.localRoot, 'config.json'), JSON.stringify(f.saved));
  const run = args => {
    const result = spawnSync(process.execPath, [path.join('.agents', 'skills', 'vibedays', 'scripts', 'diary.mjs'), ...args], { cwd: f.config.scriptsRoot, encoding: 'utf8', windowsHide: true, env: { ...process.env, TMP: f.config.runtimeRoot, TEMP: f.config.runtimeRoot, TMPDIR: f.config.runtimeRoot } });
    assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout);
  };
  assert.equal(run(['8']).settings.todoEnabled, true);
  assert.equal(run(['menu']).capabilities.find(row => row.number === 8).action, 'todo-disable');
  assert.equal(run(['8']).settings.todoEnabled, false);
  assert.equal(run(['todo-enable']).verified, true);
  assert.equal(run(['todo-disable']).settings.todoEnabled, false);
  assert.deepEqual(await privateConfig(f), f.saved);
});
