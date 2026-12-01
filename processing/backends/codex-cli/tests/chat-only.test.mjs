import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createHash } from 'node:crypto';
import { buildCodexArgs, buildCodexEnvironment, CHAT_ONLY_REQUIRED_FEATURES, DISABLED_CHAT_FEATURES, invokeCodex } from '../index.mjs';
import { validateReceipt } from '../../../receipt.mjs';
import { runWithCancellation } from '../../../../core/cancellation.mjs';
import { acquireLock } from '../../../../core/common.mjs';
import { generateCompanionReply } from '../../../../features/companion/backend/luna.mjs';

const scriptsRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const schemaPath = fileURLToPath(new URL('../../../../features/companion/schemas/response.schema.json', import.meta.url));
const features = [...new Set([...DISABLED_CHAT_FEATURES, 'unrelated_safe_feature'])];
const capabilities = { noDaemon: true, features };
const reply = { text: 'We can work through this together.', emotion: 'idle', references: [], handoff_to_codex: false };

async function fixture(t) {
  const base = path.join(scriptsRoot, '.local');
  await fs.mkdir(base, { recursive: true });
  const runtimeRoot = await fs.mkdtemp(path.join(base, 'chat-only-test-'));
  t.after(() => fs.rm(runtimeRoot, { recursive: true, force: true }));
  const isolatedCodexHome = path.join(runtimeRoot, 'codex-home');
  await fs.mkdir(isolatedCodexHome);
  await fs.writeFile(path.join(isolatedCodexHome, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'private-synthetic-token' } }));
  return { workspaceRoot: path.dirname(scriptsRoot), runtimeRoot, isolatedCodexHome, codexExe: process.execPath, sourceId: 'synthetic-companion', sourceKind: 'cursor', processing: { backend: 'codex-cli', model: 'gpt-6-luna', reasoning: 'high' } };
}

function mockCli(t, events, advertised = features, intercept) {
  const calls = [];
  t.mock.method(childProcess, 'spawn', (_executable, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
    const call = { args, options, killed: false, prompt: '' }; calls.push(call);
    child.stdin.on('data', data => { call.prompt += data; });
    child.kill = () => { call.killed = true; };
    if (intercept?.(call, child)) return child;
    queueMicrotask(() => {
      if (args.includes('--help')) child.stdout.write('--no-daemon --ephemeral --ignore-user-config --ignore-rules --output-schema --json --sandbox');
      else if (args.includes('features')) child.stdout.write(advertised.map(feature => `${feature} stable true`).join('\n') + '\n');
      else child.stdout.write(events.map(event => JSON.stringify(event)).join('\n') + '\n');
      child.emit('close', 0);
    });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  return calls;
}

test('chat profile disables execution and inheritance while leaving summary arguments unchanged', () => {
  const summary = buildCodexArgs(schemaPath, capabilities);
  const args = buildCodexArgs(schemaPath, capabilities, { executionProfile: 'chat-only' });
  const disabled = args.filter((value, index) => args[index - 1] === '--disable');
  for (const required of CHAT_ONLY_REQUIRED_FEATURES) assert.ok(disabled.includes(required), required);
  for (const required of ['--no-daemon', '--ephemeral', '--ignore-user-config', '--ignore-rules']) assert.ok(args.includes(required));
  assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
  assert.equal(args[args.indexOf('-a') + 1], 'never');
  for (const setting of ['web_search="disabled"', 'mcp_servers={}', 'tools.update_plan.enabled=false', 'tools.experimental_request_user_input.enabled=false', 'skills.include_instructions=false', 'skills.bundled.enabled=false', 'memories.use_memories=false', 'project_doc_max_bytes=0']) assert.ok(args.includes(setting));
  assert.ok(!summary.includes('mcp_servers={}'));
  assert.ok(!summary.includes('project_doc_max_bytes=0'));
  assert.ok(summary.includes('model_reasoning_effort="high"'));
  const lowArgs = buildCodexArgs(schemaPath, capabilities, { executionProfile: 'chat-only', reasoningEffort: 'low' });
  assert.ok(lowArgs.includes('model_reasoning_effort="low"'));
  assert.ok(!lowArgs.includes('model_reasoning_effort="high"'));
  assert.equal(lowArgs[lowArgs.indexOf('--sandbox') + 1], 'read-only');
  assert.throws(() => buildCodexArgs(schemaPath, capabilities, { reasoningEffort: 'low' }), { code: 'CODEX_REASONING_PROFILE_INVALID' });
  assert.throws(() => buildCodexArgs(schemaPath, capabilities, { executionProfile: 'chat-only', reasoningEffort: 'medium' }), { code: 'CODEX_REASONING_PROFILE_INVALID' });
  assert.deepEqual(buildCodexArgs(schemaPath, capabilities), summary);
  assert.throws(() => buildCodexArgs(schemaPath, null, { executionProfile: 'chat-only' }), { code: 'CODEX_CHAT_ONLY_UNAVAILABLE' });
  assert.throws(() => buildCodexArgs(schemaPath, { ...capabilities, noDaemon: false }, { executionProfile: 'chat-only' }), { code: 'CODEX_CHAT_ONLY_UNAVAILABLE' });
  assert.throws(() => buildCodexArgs(schemaPath, { ...capabilities, features: features.filter(feature => feature !== 'hooks') }, { executionProfile: 'chat-only' }), { code: 'CODEX_CHAT_ONLY_UNAVAILABLE' });
});

test('instruction-file argv is chat-only, absolute, TOML escaped and independent of summary defaults', () => {
  const file = path.resolve('synthetic directory', 'a "quoted" persona.txt');
  const args = buildCodexArgs(schemaPath, capabilities, { executionProfile: 'chat-only', reasoningEffort: 'low', modelInstructionsFile: file });
  const setting = args.find(value => value.startsWith('model_instructions_file='));
  assert.equal(setting, `model_instructions_file=${JSON.stringify(file)}`);
  assert.equal(JSON.parse(setting.slice(setting.indexOf('=') + 1)), file);
  assert.ok(args.includes('model_reasoning_effort="low"'));
  for (const required of CHAT_ONLY_REQUIRED_FEATURES) assert.ok(args.some((value, at) => value === '--disable' && args[at + 1] === required));
  assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
  assert.equal(args[args.indexOf('-a') + 1], 'never');
  assert.throws(() => buildCodexArgs(schemaPath, capabilities, { modelInstructionsFile: file }), { code: 'CODEX_MODEL_INSTRUCTIONS_INVALID' });
  for (const candidate of ['', 'relative.txt', file + '\n']) assert.throws(() => buildCodexArgs(schemaPath, capabilities,
    { executionProfile: 'chat-only', modelInstructionsFile: candidate }), { code: 'CODEX_MODEL_INSTRUCTIONS_INVALID' });
  assert.ok(!buildCodexArgs(schemaPath, capabilities).some(value => value.startsWith('model_instructions_file=')));
});

test('chat instruction files reach argv separately from stdin and receipts bind both byte streams without paths', async t => {
  const config = await fixture(t), modelInstructionsFile = path.join(config.runtimeRoot, 'persona instructions.txt');
  const instructions = 'A synthetic warm persona.\n称呼可自然省略 🫶', prompt = '{"latest_user_message":"Synthetic question."}';
  await fs.writeFile(modelInstructionsFile, instructions);
  const calls = mockCli(t, [{ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(reply) } }]);
  const response = await invokeCodex(config, prompt, { schemaPath, executionProfile: 'chat-only', modelInstructionsFile });
  const execution = calls.find(call => call.args.includes('exec') && !call.args.includes('--help'));
  assert.equal(execution.prompt, prompt);
  assert.ok(!execution.prompt.includes(instructions));
  assert.ok(execution.args.includes(`model_instructions_file=${JSON.stringify(modelInstructionsFile)}`));
  assert.ok(execution.args.includes('project_doc_max_bytes=0'));
  assert.equal(execution.options.shell, false);
  const receiptText = await fs.readFile(response.receipt, 'utf8'), receipt = JSON.parse(receiptText), hash = value => createHash('sha256').update(value).digest('hex');
  assert.equal(receipt.prompt_sha256, hash(prompt)); assert.equal(receipt.prompt_bytes, Buffer.byteLength(prompt));
  assert.equal(receipt.model_instructions_sha256, hash(instructions));
  assert.equal(receipt.model_instructions_bytes, Buffer.byteLength(instructions));
  assert.equal(receipt.total_prompt_bytes, Buffer.byteLength(prompt) + Buffer.byteLength(instructions));
  assert.equal(receipt.schema_version, 1); assert.equal(receipt.model, 'gpt-6-luna'); assert.equal(receipt.reasoning_effort, 'high');
  assert.ok(!receiptText.includes(modelInstructionsFile) && !receiptText.includes(instructions));
  assert.equal(validateReceipt(config, receipt, { model_instructions_sha256: hash(instructions) }), receipt);
  assert.throws(() => validateReceipt(config, receipt, { model_instructions_sha256: 'mismatch' }), { code: 'PROCESSING_RECEIPT_INVALID' });
});

test('instruction and stdin bytes share the existing budget before any CLI or catalog process starts', async t => {
  const config = { ...await fixture(t), maxPromptBytes: 2048 }, modelInstructionsFile = path.join(config.runtimeRoot, 'persona.txt');
  const instructions = '暖'.repeat(400), prompt = 'q'.repeat(848);
  await fs.writeFile(modelInstructionsFile, instructions);
  const calls = mockCli(t, [{ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(reply) } }]);
  const response = await invokeCodex(config, prompt, { schemaPath, executionProfile: 'chat-only', reasoningEffort: 'low', modelInstructionsFile });
  assert.equal(JSON.parse(await fs.readFile(response.receipt, 'utf8')).total_prompt_bytes, 2048);
  const count = calls.length;
  await assert.rejects(invokeCodex(config, prompt + 'x', { schemaPath, executionProfile: 'chat-only', modelInstructionsFile }), { code: 'PROMPT_EXCEEDS_BUDGET' });
  assert.equal(calls.length, count);
  await fs.writeFile(modelInstructionsFile, 'x'.repeat(2049));
  await assert.rejects(invokeCodex(config, '', { schemaPath, executionProfile: 'chat-only', modelInstructionsFile }), { code: 'PROMPT_EXCEEDS_BUDGET' });
  assert.equal(calls.length, count);
});

test('instruction files reject summary use, relative paths, workspace escape, links and non-files before a child starts', async t => {
  const config = await fixture(t), file = path.join(config.runtimeRoot, 'persona.txt');
  await fs.writeFile(file, 'Synthetic instructions.');
  const calls = mockCli(t, []);
  await assert.rejects(invokeCodex(config, 'Synthetic.', { schemaPath, modelInstructionsFile: file }), { code: 'CODEX_MODEL_INSTRUCTIONS_INVALID' });
  await assert.rejects(invokeCodex(config, 'Synthetic.', { schemaPath, executionProfile: 'chat-only', modelInstructionsFile: 'relative.txt' }), { code: 'CODEX_MODEL_INSTRUCTIONS_INVALID' });
  await assert.rejects(invokeCodex(config, 'Synthetic.', { schemaPath, executionProfile: 'chat-only', modelInstructionsFile: path.join(path.dirname(config.workspaceRoot), 'outside.txt') }), { code: 'PATH_OUTSIDE_WORKSPACE' });
  for (const candidate of [config.runtimeRoot, path.join(config.runtimeRoot, 'missing.txt')]) await assert.rejects(invokeCodex(config, 'Synthetic.',
    { schemaPath, executionProfile: 'chat-only', modelInstructionsFile: candidate }), { code: 'CODEX_MODEL_INSTRUCTIONS_INVALID' });
  const actual = path.join(config.runtimeRoot, 'instruction-directory'), linked = path.join(config.runtimeRoot, 'linked-directory');
  await fs.mkdir(actual); await fs.writeFile(path.join(actual, 'persona.txt'), 'Synthetic linked instructions.');
  try { await fs.symlink(actual, linked, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) {
    if (!['EPERM', 'EACCES'].includes(error.code)) throw error;
    // Restricted Windows runners may forbid creating links. Exercise the same
    // ancestor guard with a link stat while retaining the real file/path checks.
    const lstat = fs.lstat.bind(fs);
    t.mock.method(fs, 'lstat', (target, ...args) => target === linked ? Promise.resolve({ isSymbolicLink: () => true }) : lstat(target, ...args));
  }
  await assert.rejects(invokeCodex(config, 'Synthetic.', { schemaPath, executionProfile: 'chat-only', modelInstructionsFile: path.join(linked, 'persona.txt') }), { code: 'CODEX_MODEL_INSTRUCTIONS_INVALID' });
  assert.equal(calls.length, 0);
});

test('an instruction change during capability discovery fails before inference with a failed receipt', async t => {
  const config = await fixture(t), modelInstructionsFile = path.join(config.runtimeRoot, 'persona.txt');
  await fs.writeFile(modelInstructionsFile, 'Original synthetic instructions.');
  let changed = false;
  const calls = mockCli(t, [], features, (call, child) => {
    if (changed || !call.args.includes('features')) return false;
    changed = true;
    void fs.writeFile(modelInstructionsFile, 'Changed synthetic instructions.').then(() => {
      child.stdout.write(features.map(feature => `${feature} stable true`).join('\n') + '\n'); child.emit('close', 0);
    });
    return true;
  });
  await assert.rejects(invokeCodex(config, 'Synthetic.', { schemaPath, executionProfile: 'chat-only', modelInstructionsFile }), { code: 'CODEX_MODEL_INSTRUCTIONS_INVALID' });
  assert.equal(calls.filter(call => call.args.includes('exec') && !call.args.includes('--help')).length, 0);
  const receipts = await fs.readdir(path.join(config.runtimeRoot, 'receipts'));
  const receipt = JSON.parse(await fs.readFile(path.join(config.runtimeRoot, 'receipts', receipts[0]), 'utf8'));
  assert.equal(receipt.success, false); assert.equal(receipt.authentication_verified, false);
});

test('failed chat diagnostics do not disclose the supplied instruction-file path', async t => {
  const config = await fixture(t), modelInstructionsFile = path.join(config.runtimeRoot, 'private-persona-location.txt');
  await fs.writeFile(modelInstructionsFile, 'Synthetic instructions.');
  mockCli(t, [], features, (call, child) => {
    if (!call.args.includes('exec') || call.args.includes('--help')) return false;
    queueMicrotask(() => {
      child.stderr.write(`Synthetic failure reading ${modelInstructionsFile}; escaped ${JSON.stringify(modelInstructionsFile)}.`);
      child.emit('close', 1);
    });
    return true;
  });
  await assert.rejects(invokeCodex(config, 'Synthetic.', { schemaPath, executionProfile: 'chat-only', modelInstructionsFile }), { code: 'CODEX_EXEC_FAILED' });
  const receipts = await fs.readdir(path.join(config.runtimeRoot, 'receipts'));
  const receipt = JSON.parse(await fs.readFile(path.join(config.runtimeRoot, 'receipts', receipts[0]), 'utf8'));
  assert.equal(receipt.success, false);
  assert.ok(receipt.private_diagnostic.stderr_tail.includes('[model-instructions]'));
  assert.ok(!receipt.private_diagnostic.stderr_tail.includes(modelInstructionsFile));
  assert.ok(!receipt.private_diagnostic.stderr_tail.includes(JSON.stringify(modelInstructionsFile).slice(1, -1)));
});

test('summary calls retain their own argv and receipt shape without optional instructions', async t => {
  const config = await fixture(t);
  const calls = mockCli(t, [{ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(reply) } }]);
  const response = await invokeCodex(config, 'Synthetic summary.', { schemaPath });
  const execution = calls.find(call => call.args.includes('exec') && !call.args.includes('--help'));
  assert.deepEqual(execution.args, buildCodexArgs(schemaPath, capabilities));
  assert.ok(!execution.args.includes('project_doc_max_bytes=0'));
  const receipt = JSON.parse(await fs.readFile(response.receipt, 'utf8'));
  for (const field of ['model_instructions_sha256', 'model_instructions_bytes', 'total_prompt_bytes', 'execution_profile']) assert.equal(Object.hasOwn(receipt, field), false);
});

test('chat children receive system necessities and isolated homes without ambient secrets or Codex overrides', async t => {
  const config = await fixture(t);
  for (const name of ['CODEX_CONFIG_PATH', 'OPENAI_API_KEY', 'UNRELATED_PRIVATE_TOKEN']) {
    const previous = process.env[name]; process.env[name] = 'synthetic-private-value';
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
  const env = buildCodexEnvironment(config, { executionProfile: 'chat-only' });
  for (const name of ['CODEX_CONFIG_PATH', 'OPENAI_API_KEY', 'UNRELATED_PRIVATE_TOKEN']) assert.equal(env[name], undefined);
  assert.equal(env.CODEX_HOME, config.isolatedCodexHome);
  assert.equal(env.HOME, config.isolatedCodexHome);
  assert.ok(Object.keys(env).some(name => name.toUpperCase() === 'PATH'));
  assert.equal(process.env.UNRELATED_PRIVATE_TOKEN, 'synthetic-private-value');
});

test('successful strict invocation records its profile and sends only the supplied prompt', async t => {
  const config = await fixture(t);
  const calls = mockCli(t, [{ type: 'item.completed', item: { type: 'error', message: 'Code Mode is unavailable because code-mode host is disabled. Code mode will fail closed.' } }, { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(reply) } }, { type: 'turn.completed', usage: { input_tokens: 7, output_tokens: 8 } }]);
  const response = await invokeCodex(config, 'Only the synthetic published context.', { schemaPath, executionProfile: 'chat-only', receiptMetadata: { prompt_version: 'companion-reply-v1', strategy_version: 'companion-published-context-v1' } });
  assert.deepEqual(response.result, reply);
  const execution = calls.find(call => call.args.includes('exec') && !call.args.includes('--help'));
  assert.equal(execution.prompt, 'Only the synthetic published context.');
  assert.equal(execution.options.shell, false); assert.equal(execution.options.windowsHide, true);
  const receipt = JSON.parse(await fs.readFile(response.receipt, 'utf8'));
  assert.equal(receipt.execution_profile, 'chat-only'); assert.equal(receipt.success, true);
  assert.equal(receipt.model, 'gpt-6-luna'); assert.equal(receipt.reasoning_effort, 'high');
  assert.equal(receipt.private_diagnostic, undefined);
});

test('unsupported isolation fails before inference without falling back to summary mode', async t => {
  const config = await fixture(t);
  const calls = mockCli(t, [], features.filter(feature => feature !== 'shell_tool'));
  await assert.rejects(invokeCodex(config, 'Synthetic.', { schemaPath, executionProfile: 'chat-only' }), { code: 'CODEX_CHAT_ONLY_UNAVAILABLE' });
  assert.equal(calls.filter(call => call.args.includes('exec') && !call.args.includes('--help')).length, 0);
});

for (const stage of ['capability probe', 'inference']) {
  test(`cancelling a chat ${stage} from another request is reported as an interruption`, { timeout: 5000 }, async t => {
    const config = await fixture(t);
    const generation = new AbortController(), otherRequest = new AbortController();
    const started = Promise.withResolvers();
    mockCli(t, [], features, ({ args, options }, child) => {
      const isInference = args.includes('exec') && !args.includes('--help');
      if (isInference !== (stage === 'inference')) return false;
      options.signal.addEventListener('abort', () => {
        child.emit('error', Object.assign(new Error('Synthetic child cancellation'), { code: 'ABORT_ERR' }));
      }, { once: true });
      started.resolve();
      return true;
    });

    const response = runWithCancellation(generation.signal, () => invokeCodex(config, 'Synthetic.', { schemaPath, executionProfile: 'chat-only' }));
    const check = assert.rejects(response, { code: 'TASK_INTERRUPTED', category: 'cancelled' });
    await started.promise;
    runWithCancellation(otherRequest.signal, () => generation.abort());
    await check;
  });
}

test('a capability probe that cannot spawn still reports a configuration failure', async t => {
  const config = await fixture(t);
  mockCli(t, [], features, (_call, child) => {
    queueMicrotask(() => child.emit('error', Object.assign(new Error('Synthetic spawn failure'), { code: 'ENOENT' })));
    return true;
  });
  await assert.rejects(invokeCodex(config, 'Synthetic.', { schemaPath, executionProfile: 'chat-only' }), { code: 'CODEX_SPAWN_FAILED', category: 'configuration' });
});

test('explicit chat-only LOW effort reaches the CLI and truthful receipt while summary downgrades are rejected', async t => {
  const config = await fixture(t);
  const calls = mockCli(t, [{ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(reply) } }]);
  const response = await invokeCodex(config, 'Synthetic low-effort companion question.', { schemaPath, executionProfile: 'chat-only', reasoningEffort: 'low' });
  const execution = calls.find(call => call.args.includes('exec') && !call.args.includes('--help'));
  assert.ok(execution.args.includes('model_reasoning_effort="low"'));
  assert.equal(response.metadata.reasoning_effort, 'low');
  const receipt = JSON.parse(await fs.readFile(response.receipt, 'utf8'));
  assert.equal(receipt.reasoning_effort, 'low'); assert.equal(receipt.execution_profile, 'chat-only'); assert.equal(receipt.success, true);
  const count = calls.length;
  await assert.rejects(invokeCodex(config, 'A diary summary must remain high.', { schemaPath, reasoningEffort: 'low' }), { code: 'CODEX_REASONING_PROFILE_INVALID' });
  assert.equal(calls.length, count);
  assert.equal(config.processing.reasoning, 'high');
});

test('unexpected tool events terminate a chat and never create a successful receipt', async t => {
  const config = await fixture(t);
  const calls = mockCli(t, [{ type: 'item.started', item: { type: 'command_execution', command: 'synthetic command never executed by this mock' } }, { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(reply) } }]);
  await assert.rejects(invokeCodex(config, 'Do not use tools.', { schemaPath, executionProfile: 'chat-only' }), { code: 'CODEX_CHAT_TOOL_EVENT' });
  assert.equal(calls.find(call => call.args.includes('exec') && !call.args.includes('--help')).killed, true);
  const files = await fs.readdir(path.join(config.runtimeRoot, 'receipts'));
  const receipt = JSON.parse(await fs.readFile(path.join(config.runtimeRoot, 'receipts', files[0]), 'utf8'));
  assert.equal(receipt.success, false); assert.equal(receipt.execution_profile, 'chat-only');
});

test('diary HIGH and companion LOW invocations overlap with independent runtime homes and no diary-lock wait', { timeout: 5000 }, async t => {
  const base = await fixture(t);
  const diary = { ...base, localRoot: base.runtimeRoot, runtimeRoot: path.join(base.runtimeRoot, 'diary'), isolatedCodexHome: path.join(base.runtimeRoot, 'diary', 'codex-home'), codexTimeoutMs: 2000 };
  const companionHome = path.join(base.runtimeRoot, 'companion', 'luna', 'codex-home');
  for (const home of [diary.isolatedCodexHome, companionHome]) {
    await fs.mkdir(home, { recursive: true });
    await fs.writeFile(path.join(home, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'private-synthetic-overlap-token' } }));
  }
  const locks = [];
  for (const name of ['data-action.lock', 'collector.lock']) locks.push(await acquireLock(diary, path.join(diary.runtimeRoot, name), { kind: 'synthetic-diary-model-in-progress' }));
  const started = { high: Promise.withResolvers(), low: Promise.withResolvers() }, active = new Map();
  const pending = [];
  try {
  t.mock.method(childProcess, 'spawn', (_executable, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
    child.kill = () => { child.emit('close', 1); };
    queueMicrotask(() => {
      if (args.includes('--help')) { child.stdout.write('--no-daemon --ephemeral --ignore-user-config --ignore-rules --output-schema --json --sandbox'); child.emit('close', 0); }
      else if (args.includes('features')) { child.stdout.write(features.map(feature => `${feature} stable true`).join('\n') + '\n'); child.emit('close', 0); }
      else {
        const effort = args.includes('model_reasoning_effort="low"') ? 'low' : 'high';
        const call = { args, options, finish() { active.delete(effort); child.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(reply) } }) + '\n'); child.emit('close', 0); } };
        active.set(effort, call); started[effort].resolve(call);
      }
    });
    return child;
  });
  syncBuiltinESMExports();
  let summaryFinished = false, companionResponse;
  const summary = invokeCodex(diary, 'Synthetic diary summary still running.', { schemaPath }).finally(() => { summaryFinished = true; });
  pending.push(summary);
  void summary.catch(() => {});
  const diaryCall = await started.high.promise;
  const companion = generateCompanionReply(diary, { mode: 'chat', project: { id: 'synthetic-overlap', name: 'Synthetic overlap' }, context: null, messages: [], text: 'A short question while the diary model is running.', locale: 'en' }, { invoke: async (config, prompt, options) => { companionResponse = await invokeCodex(config, prompt, options); return companionResponse; } });
  pending.push(companion);
  void companion.catch(() => {});
  const companionCall = await started.low.promise;
  assert.equal(active.size, 2, 'both model requests are in flight before either result is released');
  assert.notEqual(companionCall.options.cwd, diaryCall.options.cwd);
  assert.notEqual(companionCall.options.env.CODEX_HOME, diaryCall.options.env.CODEX_HOME);
  assert.ok(companionCall.args.includes('--no-daemon')); assert.ok(diaryCall.args.includes('--no-daemon'));
  companionCall.finish();
  const companionResult = await companion;
  assert.equal(companionResult.reasoning_effort, 'low');
  assert.equal(summaryFinished, false, 'the companion completes without waiting for the diary model');
  diaryCall.finish();
  const diaryResult = await summary;
  assert.equal(diaryResult.metadata.reasoning_effort, 'high');
  const receipt = JSON.parse(await fs.readFile(companionResponse.receipt, 'utf8'));
  assert.equal(receipt.execution_profile, 'chat-only'); assert.equal(receipt.reasoning_effort, 'low');
  } finally {
    for (const call of active.values()) call.finish();
    await Promise.allSettled(pending);
    t.mock.restoreAll(); syncBuiltinESMExports();
    for (const lock of locks) await lock.release();
  }
});
