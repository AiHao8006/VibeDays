import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { scriptsRoot } from '../shared/paths.mjs';
import { getCapabilities, resolveMenuChoice } from '../app/agent.mjs';
import { getConversationCommands } from '../app/modules.mjs';
import { copyRuntimeInstall } from './helpers/install.mjs';

const command = { options: ['--records', '--no-open'], flags: ['--no-open'], run: async () => ({ state: 'synthetic' }) };

test('agent conversation actions follow installed features and precede management in both menu languages', () => {
  const config = {
    featureModules: [{ id: 'feature', menu: () => [{ number: 19, name: 'Feature', action: 'feature-action', description: 'Synthetic extension' }], commands: { 'feature-action': {} } }],
    agentModules: [{ id: 'probe', conversationCommands: { 'probe-sync': { ...command, aliases: ['更新合成聊天', 'Update synthetic chats'] } }, menu: ({ locale }) => [{ name: locale === 'zh' ? '更新合成聊天' : 'Update synthetic chats', action: 'probe-sync', description: 'Collect only when selected' }] }],
  };
  for (const locale of ['zh', 'en']) {
    const rows = getCapabilities(locale, {}, config);
    assert.deepEqual(rows.slice(0, 7).map(row => [row.number, row.action]), [[1, 'open'], [2, 'read'], [3, 'push'], [4, 'refresh'], [5, 'status'], [6, 'settings'], [7, 'sync']]);
    assert.deepEqual(rows.slice(7).map(row => [row.number, row.action]), [[19, 'feature-action'], [20, 'probe-sync'], [21, 'skill-behavior'], [22, 'update-scripts'], [23, 'visual-scheme'], [24, 'service']]);
    const row = rows.find(item => item.action === 'probe-sync');
    assert.equal(resolveMenuChoice(String(row.number), config), 'probe-sync');
    assert.equal(resolveMenuChoice(row.name, config), 'probe-sync');
    assert.equal(resolveMenuChoice('probe-sync', config), null, 'canonical commands route directly in the public command facade');
  }
});

test('agent and feature command names and aliases cannot capture one another or core actions', () => {
  for (const config of [
    { agentModules: [{ id: 'probe', conversationCommands: { refresh: command } }], featureModules: [] },
    { agentModules: [{ id: 'probe', conversationCommands: { scan: command } }], featureModules: [] },
    { agentModules: [{ id: 'probe', conversationCommands: { 'probe-sync': { ...command, aliases: ['doctor'] } } }], featureModules: [] },
    { agentModules: [{ id: 'probe', conversationCommands: { 'cursor-export': command } }, { id: 'legacy', commands: ['cursor-export'] }], featureModules: [] },
    { agentModules: [{ id: 'probe', conversationCommands: { 'probe-sync': { ...command, aliases: ['cursor-export'] } } }, { id: 'legacy', commands: ['cursor-export'] }], featureModules: [] },
    { agentModules: [{ id: 'probe', conversationCommands: { 'probe-sync': { ...command, aliases: ['同步'] } } }], featureModules: [] },
    { agentModules: [{ id: 'probe', conversationCommands: { 'visual-scheme': command } }], featureModules: [] },
    { agentModules: [{ id: 'probe', conversationCommands: { 'probe-sync': { ...command, aliases: ['3'] } } }], featureModules: [] },
    { agentModules: [{ id: 'probe', conversationCommands: { 'probe-sync': command } }], featureModules: [{ id: 'feature', commands: { 'probe-sync': {} } }] },
    { agentModules: [{ id: 'probe', conversationCommands: { 'probe-sync': { ...command, aliases: ['feature-action'] } } }], featureModules: [{ id: 'feature', commands: { 'feature-action': {} } }] },
    { agentModules: [{ id: 'probe', conversationCommands: { 'probe-sync': command } }], featureModules: [{ id: 'feature', commands: { 'feature-action': { aliases: ['probe-sync'] } } }] },
    { agentModules: [{ id: 'probe', conversationCommands: { 'probe-sync': { ...command, aliases: ['Shared name'] } } }], featureModules: [{ id: 'feature', commands: { 'feature-action': { aliases: ['shared NAME'] } } }] },
  ]) assert.throws(() => getConversationCommands(config), { code: 'MODULE_COMMAND_CONFLICT' });
  assert.throws(() => getConversationCommands({ agentModules: [{ id: 'probe', conversationCommands: { 'probe-sync': { ...command, options: [] } } }], featureModules: [] }), { code: 'MODULE_COMMAND_INVALID' });
  assert.throws(() => getCapabilities('en', {}, { agentModules: [{ id: 'probe', conversationCommands: { 'probe-sync': command }, menu: () => [{ number: 8, name: 'Probe', action: 'probe-sync', description: 'Must be dynamic' }] }], featureModules: [] }), { code: 'MODULE_MENU_CONFLICT' });
  assert.throws(() => getCapabilities('zh', {}, { agentModules: [{ id: 'probe', conversationCommands: { 'probe-sync': command }, menu: () => [{ name: 'Open diary', action: 'probe-sync', description: 'Cannot capture a core name in another language' }] }], featureModules: [] }), { code: 'MODULE_MENU_CONFLICT' });
  assert.throws(() => getCapabilities('en', {}, { agentModules: [{ id: 'probe', conversationCommands: { 'probe-sync': command }, menu: () => [{ name: 'feature-action', action: 'probe-sync', description: 'Cannot capture another command' }] }], featureModules: [{ id: 'feature', commands: { 'feature-action': {} } }] }), { code: 'MODULE_MENU_CONFLICT' });
});

test('directory-installed conversation commands run before default profile loading and reject unknown commands without refresh', async t => {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'agent-conversation-contract-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const scripts = path.join(root, 'AIdiaryScripts');
  await copyRuntimeInstall(scripts);
  const directory = path.join(scripts, 'agents', 'probe-conversation');
  await fs.mkdir(directory);
  await fs.writeFile(path.join(directory, 'index.mjs'), `let calls=0;export const getCalls=()=>calls;export default {
    id:'probe-conversation',contractVersion:1,
    menu:({locale})=>[{name:locale==='zh'?'更新合成聊天':'Update synthetic chats',action:'probe-sync',description:'Synthetic manual bridge'}],
    conversationCommands:{'probe-sync':{aliases:['更新合成聊天','Update synthetic chats'],options:['--records','--no-open'],flags:['--no-open'],run:async({scriptsRoot,args,options})=>({calls:++calls,root:scriptsRoot,selected:args[0],records:options.get('--records')||null,no_open:options.get('--no-open')===true})}}
  };`);
  const { runAgentCommand } = await import(pathToFileURL(path.join(scripts, 'agent.mjs')).href);
  const { agentMenu } = await import(pathToFileURL(path.join(scripts, 'app', 'agent.mjs')).href);
  const { getCalls } = await import(pathToFileURL(path.join(directory, 'index.mjs')).href);
  const called = [], dependencies = { refresh: async () => called.push('refresh'), push: async () => called.push('push') };
  const startup = await runAgentCommand([], { ...dependencies, skillStart: { inspect: async () => ({ state: 'ready', source_id: 'synthetic-source' }), load: async () => ({ sourceId: 'synthetic-source', writerId: 'synthetic-writer', skillDefaultBehavior: 'menu', uiLanguage: 'en' }) } });
  assert.equal(startup.state, 'completed'); assert.ok(startup.capabilities.some(row => row.action === 'probe-sync'));
  assert.equal(getCalls(), 0, 'ordinary startup discovers the manual action without collecting');
  for (const selection of ['probe-sync', '更新合成聊天', 'Update synthetic chats', String(agentMenu('en').capabilities.find(row => row.action === 'probe-sync').number)]) {
    const result = await runAgentCommand([selection, '--records', 'synthetic.json', '--no-open'], dependencies);
    assert.equal(result.records, 'synthetic.json'); assert.equal(result.no_open, true); assert.equal(result.root, scripts);
  }
  assert.equal(await fs.stat(path.join(scripts, '.local')).catch(() => null), null, 'dispatch creates no default source, runtime or identity');
  const cli = spawnSync(process.execPath, [path.join(scripts, 'cli.mjs'), 'probe-sync', '--records', 'synthetic-cli.json', '--no-open'], { cwd: scripts, encoding: 'utf8', windowsHide: true });
  assert.equal(cli.status, 0, cli.stderr); assert.equal(JSON.parse(cli.stdout).records, 'synthetic-cli.json');
  assert.equal(await fs.stat(path.join(scripts, '.local')).catch(() => null), null, 'the low-level CLI shares pre-configuration dispatch');
  await fs.mkdir(path.join(scripts, '.local'));
  await fs.writeFile(path.join(scripts, '.local', 'config.json'), 'invalid default JSON proves the command does not load it');
  assert.equal((await runAgentCommand(['probe-sync'], dependencies)).records, null);
  for (const args of [['unknown-operation'], ['9999'], ['toString'], ['constructor'], ['__proto__'], ['probe-sync', '--unknown'], ['probe-sync', '--records'], ['probe-sync', '--records', 'one', '--records', 'two']]) await assert.rejects(runAgentCommand(args, dependencies), /Unknown|未知|requires/);
  assert.deepEqual(called, []);
  assert.equal(await fs.readFile(path.join(scripts, '.local', 'config.json'), 'utf8'), 'invalid default JSON proves the command does not load it');
});
