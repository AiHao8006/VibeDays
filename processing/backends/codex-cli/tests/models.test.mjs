import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { LATEST_LUNA_MODEL, isLunaModel, selectLatestLuna } from '../../../luna-policy.mjs';
import { modelSettings } from '../../../config.mjs';
import { listCodexModels, resolveLunaModel } from '../models.mjs';
import { buildCodexArgs, invokeCodex, DISABLED_SUMMARY_FEATURES } from '../index.mjs';
import { validateReceipt } from '../../../receipt.mjs';

const scriptsRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const model = id => ({ id, model: id, supportedReasoningEfforts: [{ reasoningEffort: 'high' }, { reasoningEffort: 'low' }] });
async function fixture(t) {
  const directory = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(directory, { recursive: true });
  const runtimeRoot = await fs.mkdtemp(path.join(directory, 'luna-models-'));
  t.after(() => fs.rm(runtimeRoot, { recursive: true, force: true }));
  const codexHome = path.join(runtimeRoot, 'source-codex'), isolatedCodexHome = path.join(runtimeRoot, 'codex-home');
  await fs.mkdir(codexHome);
  await fs.writeFile(path.join(codexHome, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'private-synthetic-token' } }));
  return { workspaceRoot: path.dirname(scriptsRoot), runtimeRoot, codexHome, isolatedCodexHome, codexExe: process.execPath, sourceId: 'synthetic-luna', sourceKind: 'codex', processing: { backend: 'codex-cli', model: LATEST_LUNA_MODEL, reasoning: 'high' } };
}

test('automatic policy accepts only Luna and orders numeric releases before stable snapshots', () => {
  assert.equal(selectLatestLuna([model('gpt-6-luna'), model('gpt-6.9-luna'), model('gpt-6.10-luna'), model('gpt-7-astra'), model('gpt-7-luna-preview'), model('gpt-6.10-luna-2026-12-01')]), 'gpt-6.10-luna');
  assert.equal(selectLatestLuna([model('gpt-6-luna'), { ...model('gpt-9-luna'), hidden: true }]), 'gpt-6-luna');
  assert.throws(() => selectLatestLuna([model('gpt-9-sol')]), { code: 'LUNA_MODEL_UNAVAILABLE' });
  assert.throws(() => selectLatestLuna([model('gpt-6-luna'), { ...model('gpt-7-luna'), supportedReasoningEfforts: [{ reasoningEffort: 'low' }] }]), { code: 'LUNA_REASONING_UNAVAILABLE' });
  assert.equal(isLunaModel('gpt-7-luna-extra'), false);
  assert.throws(() => buildCodexArgs(undefined, null, { model: 'gpt-7-sol' }), { code: 'CODEX_LUNA_MODEL_REQUIRED' });
  assert.deepEqual(modelSettings({ processing: { backend: 'codex-cli', model: 'luna-latest', reasoning: 'high' }, resolvedLunaModel: 'gpt-6.10-luna' }), { model: 'gpt-6.10-luna', reasoning: 'high', provider: 'codex' });
});

test('catalog discovery paginates official RPC without creating model work or exposing source credentials', async t => {
  const config = await fixture(t), requests = [];
  let options, killed = false;
  t.mock.method(childProcess, 'spawn', (_exe, args, settings) => {
    options = settings; assert.deepEqual(args, ['-a', 'never', 'app-server']);
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
    child.kill = () => { killed = true; };
    child.stdin.on('data', bytes => {
      const request = JSON.parse(String(bytes)); requests.push(request);
      const respond = result => queueMicrotask(() => child.stdout.write(JSON.stringify({ id: request.id, result }) + '\n'));
      if (request.method === 'initialize') respond({ userAgent: 'synthetic' });
      if (request.method === 'model/list') respond(request.params.cursor ? { data: [model('gpt-6.1-luna')], nextCursor: null } : { data: [model('gpt-6-luna')], nextCursor: 'next-page' });
    });
    return child;
  });
  syncBuiltinESMExports(); t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  assert.equal((await listCodexModels(config)).length, 2);
  assert.deepEqual(requests.map(request => request.method), ['initialize', 'initialized', 'model/list', 'model/list']);
  assert.equal(options.env.CODEX_HOME, config.isolatedCodexHome); assert.equal(options.shell, false); assert.equal(options.windowsHide, true);
  assert.equal(killed, true);
});

test('latest resolution pins concrete model per operation and retries after the cache expires', async t => {
  const config = await fixture(t), now = Date.now(); let calls = 0;
  const listModels = async () => { calls++; return [model('gpt-6-luna'), model(calls > 1 ? 'gpt-6.2-luna' : 'gpt-6.1-luna'), model('gpt-9-sol')]; };
  assert.equal(await resolveLunaModel(config, { listModels, now }), 'gpt-6.1-luna');
  assert.equal(modelSettings(config).model, 'gpt-6.1-luna');
  const operation = { ...config, lunaOperationPinned: true };
  assert.equal(await resolveLunaModel(operation, { listModels, now: now + 7200000 }), 'gpt-6.1-luna');
  assert.equal(await resolveLunaModel(config, { listModels, now: now + 7200000 }), 'gpt-6.2-luna');
  assert.equal(calls, 2);
  assert.equal(config.processing.model, 'luna-latest');
  const original = await fs.readFile(path.join(config.codexHome, 'auth.json'), 'utf8');
  assert.ok(original.includes('private-synthetic-token'));
  assert.ok(!(await fs.readFile(path.join(config.runtimeRoot, 'luna-model-catalog.json'), 'utf8')).includes('private-synthetic-token'));
});

test('offline failures retain the last official cached Luna, while missing Luna and cancellation fail closed', async t => {
  const config = await fixture(t), now = Date.now();
  await resolveLunaModel(config, { now, listModels: async () => [model('gpt-6.1-luna')] });
  await resolveLunaModel(config, { now: now + 7200000, refresh: true, listModels: async () => { throw new Error('offline'); } });
  assert.equal(config.model, 'gpt-6.1-luna'); assert.equal(config.lunaModelResolution.source, 'offline_cached_catalog');
  await assert.rejects(resolveLunaModel(config, { now: now + 7200000, refresh: true, listModels: async () => [model('gpt-9-sol')] }), { code: 'LUNA_MODEL_UNAVAILABLE' });
  const controller = new AbortController(); controller.abort(); config.signal = controller.signal;
  await assert.rejects(resolveLunaModel(config, { refresh: true }), { code: 'TASK_INTERRUPTED' });
});

test('account changes invalidate cached model availability instead of carrying another account forward', async t => {
  const config = await fixture(t), now = Date.now();
  await resolveLunaModel(config, { now, listModels: async () => [model('gpt-7-luna')] });
  await fs.writeFile(path.join(config.codexHome, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: 'different-synthetic-account', access_token: 'another-private-token' } }));
  let calls = 0;
  assert.equal(await resolveLunaModel(config, { refresh: true, now: now + 1000, listModels: async () => { calls++; return [model('gpt-6-luna')]; } }), 'gpt-6-luna');
  assert.equal(calls, 1);
});

test('cancelling an in-flight model listing closes the child before any model work can start', async t => {
  const config = await fixture(t), controller = new AbortController(); config.signal = controller.signal;
  let killed = false;
  t.mock.method(childProcess, 'spawn', (_exe, _args, options) => {
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough(); child.kill = () => { killed = true; };
    options.signal.addEventListener('abort', () => child.emit('error', new Error('synthetic abort')), { once: true });
    queueMicrotask(() => controller.abort());
    return child;
  });
  syncBuiltinESMExports(); t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  await assert.rejects(listCodexModels(config), { code: 'TASK_INTERRUPTED' });
  assert.equal(killed, true);
});

test('concrete latest model reaches CLI args, return metadata and receipt without alias claims', async t => {
  const config = await fixture(t);
  await resolveLunaModel(config, { listModels: async () => [model('gpt-6.1-luna')] });
  const calls = [];
  t.mock.method(childProcess, 'spawn', (_exe, args) => {
    calls.push(args); const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough(); child.kill = () => {};
    queueMicrotask(() => {
      if (args.includes('--help')) child.stdout.write('--no-daemon --ephemeral --ignore-user-config --ignore-rules --output-schema --json --sandbox');
      else if (args.includes('features')) child.stdout.write(DISABLED_SUMMARY_FEATURES.map(feature => `${feature} stable true`).join('\n'));
      else child.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '{"projects":[]}' } }) + '\n');
      child.emit('close', 0);
    }); return child;
  });
  syncBuiltinESMExports(); t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const result = await invokeCodex(config, 'Only synthetic facts.');
  assert.equal(result.metadata.model, 'gpt-6.1-luna');
  const args = calls.find(args => args.includes('exec') && !args.includes('--help'));
  assert.equal(args[args.indexOf('-m') + 1], 'gpt-6.1-luna');
  const receipt = JSON.parse(await fs.readFile(result.receipt, 'utf8'));
  assert.equal(receipt.model, 'gpt-6.1-luna'); assert.equal(receipt.reasoning_effort, 'high');
  assert.equal(validateReceipt(config, receipt), receipt);
  assert.throws(() => validateReceipt(config, { ...receipt, model: 'gpt-7-astra' }), { code: 'PROCESSING_RECEIPT_INVALID' });
});
