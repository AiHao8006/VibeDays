import test from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { capabilities, getCapabilities, agentMenu } from '../app/agent.mjs';
import { runAgentCommand } from '../app/commands-agent.mjs';
import { runHistoryCli } from '../app/history.mjs';
import { getAgents } from '../core/extensions.mjs';
import { modelSettings } from '../processing/config.mjs';
import { demoContent, demoPackets } from '../app/demo/seed.mjs';
import { verifySources } from '../core/verification.mjs';

const noChinese = value => assert.doesNotMatch(typeof value === 'string' ? value : JSON.stringify(value), /\p{Script=Han}/u);

test('exported capabilities and English menus have no Chinese generated descriptions', () => {
  noChinese(capabilities);
  noChinese(getCapabilities());
  for (const tags of [[], ['en-US'], ['ja-JP'], ['de-DE', 'zh-CN'], ['zh-CN']]) {
    const menu = agentMenu('auto', tags, false, {}, { chineseFontAvailable: false });
    assert.equal(menu.ui_language, 'en');
    noChinese(menu.capabilities);
    noChinese(menu.menu_text);
  }
  const chinese = agentMenu('zh', ['en-US'], false, {}, { chineseFontAvailable: true });
  assert.equal(chinese.ui_language, 'zh');
  assert.match(chinese.menu_text, /设置/);
});

test('new source labels and model validation diagnostics default to English', async () => {
  for (const adapter of await getAgents()) noChinese(adapter.defaultLabel || '');
  for (const processing of [{ extra: true }, { backend: 'unknown' }, { backend: 'agent-session', model: 'composer-2.5', reasoning: 'default', fast: true }]) {
    assert.throws(() => modelSettings({ processing }), error => {
      assert.ok(error.code);
      noChinese(error.message);
      return true;
    });
  }
});

test('CLI argument errors and history help are English without loading personal state', async () => {
  for (const args of [['open', '--unknown'], ['open', '--source'], ['start', '--set', '{}']]) {
    await assert.rejects(runAgentCommand(args), error => { noChinese(error.message); return true; });
  }
  let output = '';
  const stream = new Writable({ write(chunk, encoding, done) { output += chunk.toString(); done(); } });
  assert.equal(await runHistoryCli(['--help'], { output: stream, load: () => assert.fail('Help must not read personal data') }), 0);
  assert.match(output, /Reads published local summaries only/);
  noChinese(output);
});

test('demo defaults use the English corpus while retaining explicitly selected Chinese', () => {
  noChinese(demoContent());
  noChinese(demoPackets());
  assert.match(JSON.stringify(demoContent('zh')), /\p{Script=Han}/u);
});

test('public verification configuration errors use English', async () => {
  await assert.rejects(verifySources({ viewer: false }), error => {
    noChinese(error.message);
    assert.match(error.message, /view-only configuration/);
    return true;
  });
});
