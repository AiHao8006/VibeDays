import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateCompanionReply } from '../backend/luna.mjs';
import { applyCompanionSettings } from '../backend/settings.mjs';
import { prepareCodexHome } from '../../../processing/backends/codex-cli/runtime.mjs';
import { resolveLunaModel } from '../../../processing/backends/codex-cli/models.mjs';

const scriptsRoot = fileURLToPath(new URL('../../../', import.meta.url));
const input = { mode: 'chat', text: 'A synthetic isolation check.', context: null };
const reply = { text: 'Synthetic reply.', emotion: 'idle', references: [], handoff_to_codex: false };
const auth = account => JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: account, access_token: 'synthetic-private-token-' + account } });
async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const workspaceRoot = await fs.mkdtemp(path.join(parent, 'companion-isolation-'));
  t.after(() => fs.rm(workspaceRoot, { recursive: true, force: true }));
  const localRoot = path.join(workspaceRoot, 'Scripts', '.local');
  const homeA = path.join(workspaceRoot, 'auth-a'), homeB = path.join(workspaceRoot, 'auth-b');
  for (const [home, account] of [[homeA, 'a'], [homeB, 'b']]) { await fs.mkdir(home); await fs.writeFile(path.join(home, 'auth.json'), auth(account)); }
  const config = { workspaceRoot, scriptsRoot: path.join(workspaceRoot, 'Scripts'), localRoot, runtimeRoot: path.join(localRoot, 'profiles', 'source-a'), sourceId: 'source-a', companionCodexHome: homeA, companionCodexExe: process.execPath };
  return { config, homeA, homeB };
}

for (const scenario of ['different sources and logins', 'same source changing login path', 'same source and configuration', 'same path changing account']) {
  test(`concurrent ${scenario} retain separate immutable authentication homes`, async t => {
    const { config, homeA, homeB } = await fixture(t), entered = Promise.withResolvers(), release = Promise.withResolvers();
    let first, second, originalCopy;
    const initial = generateCompanionReply(config, input, { invoke: async derived => {
      first = derived; await prepareCodexHome(derived);
      originalCopy = await fs.readFile(path.join(derived.isolatedCodexHome, 'auth.json'), 'utf8');
      assert.deepEqual(JSON.parse(originalCopy), JSON.parse(auth('a')));
      entered.resolve(); await release.promise;
      // Repreparing a running invocation must still use its original snapshot.
      await prepareCodexHome(derived);
      assert.equal(await fs.readFile(path.join(derived.isolatedCodexHome, 'auth.json'), 'utf8'), originalCopy);
      assert.equal(await fs.readFile(path.join(derived.codexHome, 'auth.json'), 'utf8'), auth('a'));
      return { result: reply };
    } });
    void initial.catch(error => entered.reject(error));
    await entered.promise;
    let next = config, expected = 'a';
    if (scenario === 'different sources and logins') {
      next = { ...config, sourceId: 'source-b', runtimeRoot: path.join(config.localRoot, 'profiles', 'source-b'), companionCodexHome: homeB }; expected = 'b';
    } else if (scenario === 'same source changing login path') {
      await applyCompanionSettings(config, { codexHome: homeB }); expected = 'b';
    } else if (scenario === 'same path changing account') {
      await fs.writeFile(path.join(homeA, 'auth.json'), auth('b')); expected = 'b';
    }
    try {
      await generateCompanionReply(next, input, { invoke: async derived => {
        second = derived; await prepareCodexHome(derived);
        assert.deepEqual(JSON.parse(await fs.readFile(path.join(derived.isolatedCodexHome, 'auth.json'), 'utf8')), JSON.parse(auth(expected)));
        assert.equal(await fs.readFile(path.join(first.isolatedCodexHome, 'auth.json'), 'utf8'), originalCopy);
        assert.notEqual(derived.isolatedCodexHome, first.isolatedCodexHome);
        assert.notEqual(derived.taskScratchRoot, first.taskScratchRoot);
        if (scenario === 'same source and configuration') assert.equal(derived.runtimeRoot, first.runtimeRoot);
        else assert.notEqual(derived.runtimeRoot, first.runtimeRoot);
        return { result: reply };
      } });
    } finally { release.resolve(); await initial; }
    for (const derived of [first, second]) await assert.rejects(fs.stat(derived.taskScratchRoot), { code: 'ENOENT' });
    assert.equal(await fs.readFile(path.join(homeA, 'auth.json'), 'utf8'), auth(scenario === 'same path changing account' ? 'b' : 'a'));
    assert.equal(await fs.readFile(path.join(homeB, 'auth.json'), 'utf8'), auth('b'));
  });
}

test('catalog cache survives invocation cleanup and effort changes within one source/login identity', async t => {
  const { config } = await fixture(t); let listings = 0; const roots = [], homes = [];
  const invoke = async (derived, _prompt, options) => {
    await prepareCodexHome(derived); derived.processing.model = 'luna-latest';
    await resolveLunaModel(derived, { reasoning: options.reasoningEffort, listModels: async () => { listings++; return [{ model: 'gpt-6-luna', supportedReasoningEfforts: ['low', 'high'] }]; } });
    roots.push(derived.runtimeRoot); homes.push(derived.taskScratchRoot);
    return { result: reply, metadata: { model: 'gpt-6-luna', reasoning_effort: options.reasoningEffort } };
  };
  await generateCompanionReply(config, input, { invoke });
  await applyCompanionSettings(config, { reasoning: 'high' });
  await generateCompanionReply(config, input, { invoke });
  assert.equal(listings, 1); assert.equal(roots[0], roots[1]); assert.notEqual(homes[0], homes[1]);
  assert.ok((await fs.stat(path.join(roots[0], 'luna-model-catalog.json'))).isFile());
  for (const home of homes) await assert.rejects(fs.stat(home), { code: 'ENOENT' });
});

test('failure and cancellation remove only their own private invocation state', async t => {
  const { config } = await fixture(t), controller = new AbortController(); const homes = [];
  await assert.rejects(generateCompanionReply(config, input, { invoke: async derived => { homes.push(derived.taskScratchRoot); await prepareCodexHome(derived); throw Object.assign(new Error('Synthetic failure'), { code: 'SYNTHETIC_FAILURE' }); } }), { code: 'SYNTHETIC_FAILURE' });
  await assert.rejects(generateCompanionReply(config, { ...input, signal: controller.signal }, { invoke: async derived => { homes.push(derived.taskScratchRoot); await prepareCodexHome(derived); controller.abort(); return { result: reply }; } }), { code: 'TASK_INTERRUPTED' });
  for (const home of homes) await assert.rejects(fs.stat(home), { code: 'ENOENT' });
});
