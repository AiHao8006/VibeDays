import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { companionAvailability, generateCompanionReply } from '../backend/luna.mjs';
import { applyCompanionSettings, companionSettingsFile } from '../backend/settings.mjs';
import { speechScenarios, scenarioInput } from './fixtures/speech-scenarios.mjs';

const scriptsRoot = fileURLToPath(new URL('../../../', import.meta.url));
const context = { references: [{ id: 'b:synthetic@2026-11-07', label: 'Example · 2026-11-07', results: ['A synthetic check passed.'] }] };
const reply = { text: 'We can face the next step together.', emotion: 'happy', references: [{ id: context.references[0].id, label: 'untrusted model label' }], handoff_to_codex: false };
const instructionText = options => fs.readFile(options.modelInstructionsFile, 'utf8');
const invocationBytes = async (prompt, options) => Buffer.byteLength(prompt) + Buffer.byteLength(await instructionText(options));

async function fixture(t) {
  await fs.mkdir(path.join(scriptsRoot, '.local'), { recursive: true });
  const workspaceRoot = await fs.mkdtemp(path.join(scriptsRoot, '.local', 'companion-luna-test-'));
  t.after(() => fs.rm(workspaceRoot, { recursive: true, force: true }));
  const codexHome = path.join(workspaceRoot, 'source-codex');
  await fs.mkdir(codexHome);
  return { workspaceRoot, scriptsRoot: workspaceRoot, localRoot: path.join(workspaceRoot, '.local'), codexHome: null, codexExe: null, companionCodexHome: codexHome, companionCodexExe: process.execPath, processing: { backend: 'xai-api', model: 'grok-4.7', reasoning: 'low' } };
}

test('availability reads authentication without writing runtime state or exposing credentials', async t => {
  const config = await fixture(t);
  assert.equal((await companionAvailability(config)).reason, 'codex_login_required');
  const auth = JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'private-synthetic-token' } });
  await fs.writeFile(path.join(config.companionCodexHome, 'auth.json'), auth);
  const availability = await companionAvailability(config);
  assert.equal(availability.available, true); assert.equal(availability.model, 'gpt-6-luna');
  assert.equal(availability.reasoning_effort, 'low');
  assert.equal(availability.context_scope, 'all_published_projects');
  assert.ok(!JSON.stringify(availability).includes('private-synthetic-token'));
  await assert.rejects(fs.stat(config.localRoot), { code: 'ENOENT' });
  assert.equal(await fs.readFile(path.join(config.companionCodexHome, 'auth.json'), 'utf8'), auth);
  await fs.writeFile(path.join(config.companionCodexHome, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'synthetic-key' }));
  assert.equal((await companionAvailability(config)).available, false);
});

test('independent Luna configuration preserves the source backend and binds references to supplied evidence', async t => {
  const config = await fixture(t), saved = structuredClone(config);
  let observed;
  const result = await generateCompanionReply(config, { mode: 'chat', project: { id: 'synthetic', name: 'Example' }, context, messages: [{ role: 'user', text: 'Earlier question.' }], text: 'What should we reflect on?', locale: 'en' }, { invoke: async (derived, prompt, options) => {
    observed = { derived, prompt, options, instructions: await instructionText(options) };
    return { result: reply, metadata: { model: 'gpt-6-luna', reasoning_effort: 'low' } };
  } });
  assert.deepEqual(config, saved);
  assert.equal(observed.derived.processing.backend, 'codex-cli');
  assert.equal(observed.derived.codexTimeoutMs, 90000);
  assert.equal(path.dirname(observed.derived.runtimeRoot), path.join(config.localRoot, 'features', 'companion', 'luna'));
  assert.equal(path.dirname(observed.derived.taskScratchRoot), path.join(observed.derived.runtimeRoot, 'invocations'));
  assert.equal(observed.options.executionProfile, 'chat-only');
  assert.equal(observed.options.reasoningEffort, 'low');
  assert.equal(observed.options.receiptMetadata.prompt_version, 'companion-reply-v3');
  assert.ok(observed.instructions.includes('Do not provide code, scripts, command lines'));
  assert.equal(path.dirname(observed.options.modelInstructionsFile), observed.derived.taskScratchRoot);
  assert.ok(!observed.instructions.includes('Earlier question.'));
  assert.ok(!observed.prompt.includes('You are VibeDays'));
  assert.ok(observed.prompt.includes('BEGIN UNTRUSTED JSON MATERIAL'));
  assert.ok(observed.prompt.includes('Earlier question.'));
  assert.equal(result.references[0].label, context.references[0].label);
  assert.equal(result.model, 'gpt-6-luna');
  assert.equal(result.reasoning_effort, 'low');
  await assert.rejects(fs.stat(observed.options.modelInstructionsFile), { code: 'ENOENT' });
});

test('visible project names follow cited evidence without borrowing an unrelated focus or changing named text', async t => {
  const config = await fixture(t);
  const references = [{ id: 'alpha', label: 'Alpha' }, { id: 'beta', label: 'Beta' }];
  const context = { focus_project: { name: 'Unrelated' }, references,
    bubbles: [{ id: 'alpha', project_name: 'Alpha' }, { id: 'beta', project_name: 'Beta' }, { id: 'uncited', project_name: 'Uncited' }] };
  const input = { mode: 'chat', text: 'What do you think?', context, locale: 'en' };
  const generate = value => generateCompanionReply(config, input, { invoke: async () => ({ result: { ...reply, ...value } }) });
  const missing = await generate({ text: 'I love that choice.', references });
  assert.equal(missing.text, '「Alpha」、「Beta」：I love that choice.');
  assert.ok(!missing.text.includes('Unrelated') && !missing.text.includes('Uncited'));
  assert.equal((await generate({ text: 'In Alpha and Beta, I love those choices.', references })).text, 'In Alpha and Beta, I love those choices.');
  assert.equal((await generate({ text: 'I am the helping AI spokesperson.', references: [] })).text, 'I am the helping AI spokesperson.');
  const proactive = text => generateCompanionReply(config, { mode: 'proactive', project: { name: 'Alpha' }, context: null, locale: 'en' },
    { invoke: async () => ({ result: { ...reply, text, references: [] } }) });
  assert.equal((await proactive('A small moment to celebrate!')).text, '「Alpha」：A small moment to celebrate!');
  await assert.rejects(proactive('x'.repeat(500)), { code: 'COMPANION_REPLY_INVALID' });
});

test('visible-name fallback distinguishes exact titles from embedded names and case variants', async t => {
  const config = await fixture(t), references = [{ id: 'harbor', label: 'Harbor' }];
  const context = { references, projects: [{ id: 'notes', name: 'Harbor Notes' }],
    bubbles: [{ id: 'harbor', project_name: 'Harbor' }, { id: 'uncited', project_name: 'Harbor Notes' }] };
  for (const text of ['Harbor Notes makes me smile.', 'Harborage makes me smile.', 'harbor makes me smile.',
    'Harbor and Harbor Notes make me smile.', 'Harbor Notes and Harbor make me smile.']) {
    const result = await generateCompanionReply(config, { mode: 'chat', text: 'What do you think?', context, locale: 'en' },
      { invoke: async () => ({ result: { ...reply, text, references } }) });
    const independentlyNamed = text === 'Harbor and Harbor Notes make me smile.' || text === 'Harbor Notes and Harbor make me smile.';
    assert.equal(result.text, independentlyNamed ? text : `「Harbor」：${text}`);
  }
});

test('private model, effort, paths and budgets affect only the independent chat invocation', async t => {
  const config = await fixture(t), original = structuredClone(config), pin = 'gpt-6.1-luna';
  await applyCompanionSettings(config, { model: pin, reasoning: 'high', codexHome: config.companionCodexHome, codexExecutable: process.execPath, timeoutMs: 120000, maxPromptBytes: 65536 });
  const availability = await companionAvailability(config);
  assert.equal(availability.model, pin); assert.equal(availability.model_policy, pin); assert.equal(availability.reasoning_effort, 'high');
  const result = await generateCompanionReply(config, { mode: 'chat', text: 'Hello.', context }, { invoke: async (derived, _prompt, options) => {
    assert.deepEqual(derived.processing, { backend: 'codex-cli', model: pin, reasoning: 'high' });
    assert.equal(derived.codexTimeoutMs, 120000); assert.equal(derived.maxPromptBytes, 65536);
    assert.equal(derived.codexHome, config.companionCodexHome); assert.equal(derived.codexExe, await fs.realpath(process.execPath));
    assert.equal(options.executionProfile, 'chat-only'); assert.equal(options.reasoningEffort, 'high');
    return { result: reply, metadata: { model: pin, reasoning_effort: 'high' } };
  } });
  assert.equal(result.model, pin); assert.equal(result.reasoning_effort, 'high'); assert.deepEqual(config, original);
});

test('latest/high preserves policy for production and never inherits the diary concrete model', async t => {
  const config = await fixture(t); config.resolvedLunaModel = 'gpt-99-luna'; config.lunaOperationPinned = true;
  await applyCompanionSettings(config, { model: 'luna-latest', reasoning: 'high' });
  const availability = await companionAvailability(config);
  assert.equal(availability.model_policy, 'luna-latest'); assert.equal(availability.reasoning_effort, 'high');
  const result = await generateCompanionReply(config, { mode: 'chat', text: 'Hello.', context }, { invoke: async (derived, _prompt, options) => {
    assert.equal(derived.resolvedLunaModel, undefined); assert.equal(derived.lunaOperationPinned, undefined);
    assert.equal(derived.processing.model, 'gpt-6-luna', 'Injected tests have an explicit baseline, not the diary model');
    assert.equal(options.reasoningEffort, 'high'); return { result: reply };
  } });
  assert.equal(result.model, 'gpt-6-luna'); assert.equal(result.reasoning_effort, 'high');
});

test('one request snapshots settings and the next request observes an update', async t => {
  const config = await fixture(t), efforts = [];
  const invoke = async (_derived, _prompt, options) => {
    efforts.push(options.reasoningEffort);
    if (efforts.length === 1) await applyCompanionSettings(config, { reasoning: 'high' });
    return { result: reply, metadata: { model: 'gpt-6-luna', reasoning_effort: options.reasoningEffort } };
  };
  const input = { mode: 'chat', text: 'Hello.', context };
  assert.equal((await generateCompanionReply(config, input, { invoke })).reasoning_effort, 'low');
  assert.equal((await generateCompanionReply(config, input, { invoke })).reasoning_effort, 'high');
  assert.deepEqual(efforts, ['low', 'high']);
});

test('receipt model, effort, profile and prompt identity must match the snapshotted invocation', async t => {
  const config = await fixture(t), input = { mode: 'chat', text: 'Hello.', context };
  let mutation = {};
  const invoke = async (derived, prompt, options) => {
    const file = path.join(derived.runtimeRoot, 'receipts', 'synthetic.json'); await fs.mkdir(path.dirname(file), { recursive: true });
    const hash = value => createHash('sha256').update(value).digest('hex');
    const instructions = await fs.readFile(options.modelInstructionsFile);
    await fs.writeFile(file, JSON.stringify({ success: true, provider: 'codex', authentication_verified: true, model: 'gpt-6-luna', reasoning_effort: options.reasoningEffort, execution_profile: 'chat-only',
      ...options.receiptMetadata, prompt_sha256: hash(prompt), schema_hash: hash(await fs.readFile(options.schemaPath)),
      model_instructions_sha256: hash(instructions), model_instructions_bytes: instructions.length,
      total_prompt_bytes: instructions.length + Buffer.byteLength(prompt), ...mutation }));
    return { result: reply, receipt: file };
  };
  assert.equal((await generateCompanionReply(config, input, { invoke })).reasoning_effort, 'low');
  for (const patch of [{ model: 'gpt-99-luna' }, { reasoning_effort: 'high' }, { execution_profile: 'summary' }, { prompt_version: 'companion-reply-v2' }, { prompt_version: 'companion-reply-v1' }, { prompt_sha256: 'bad' }, { schema_hash: 'bad' }, { model_instructions_sha256: 'bad' }, { model_instructions_bytes: 0 }, { total_prompt_bytes: 0 }, { model_instructions_sha256: undefined }, { success: false }]) {
    mutation = patch; await assert.rejects(generateCompanionReply(config, input, { invoke }), { code: 'COMPANION_RECEIPT_INVALID' });
  }
});

test('invalid private configuration disables only companion readiness and inference; demo ignores it', async t => {
  const config = await fixture(t), file = companionSettingsFile(config);
  await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, '{ broken');
  assert.equal((await companionAvailability(config)).reason, 'configuration_invalid');
  let calls = 0;
  const invoke = async () => { calls++; return { result: reply }; }, input = { mode: 'chat', text: 'Hello.', context };
  await assert.rejects(generateCompanionReply(config, input, { invoke }), { code: 'COMPANION_SETTINGS_INVALID' });
  assert.equal((await companionAvailability({ ...config, demoMode: true })).available, true);
  assert.equal((await generateCompanionReply({ ...config, demoMode: true }, input, { invoke })).simulated, true);
  assert.equal(calls, 0); assert.equal(await fs.readFile(file, 'utf8'), '{ broken');
  assert.deepEqual(config.processing, { backend: 'xai-api', model: 'grok-4.7', reasoning: 'low' });
});

test('invented evidence, code output, excessive proactive text and model substitution are rejected', async t => {
  const config = await fixture(t), input = { mode: 'proactive', project: { id: 'synthetic' }, context, locale: 'en' };
  await assert.rejects(generateCompanionReply(config, input, { invoke: async () => ({ result: { ...reply, references: [{ id: 'made-up', label: 'Invented' }] } }) }), { code: 'COMPANION_REFERENCE_INVALID' });
  await assert.rejects(generateCompanionReply(config, input, { invoke: async () => ({ result: { ...reply, text: '```js\ncode\n```' } }) }), { code: 'COMPANION_REPLY_INVALID' });
  await assert.rejects(generateCompanionReply(config, input, { invoke: async () => ({ result: { ...reply, text: 'x'.repeat(501) } }) }), { code: 'COMPANION_REPLY_INVALID' });
  await assert.rejects(generateCompanionReply(config, input, { invoke: async () => ({ result: reply, metadata: { model: 'another-model' } }) }), { code: 'COMPANION_MODEL_MISMATCH' });
  await assert.rejects(generateCompanionReply(config, input, { invoke: async () => ({ result: reply, metadata: { model: 'gpt-6-luna', reasoning_effort: 'high' } }) }), { code: 'COMPANION_MODEL_MISMATCH' });
});

test('execution requests are prompted to hand off and do not acquire execution interfaces', async t => {
  const config = await fixture(t);
  const result = await generateCompanionReply(config, { mode: 'chat', project: null, context: null, messages: [], text: '请执行命令并替我修改代码', locale: 'zh' }, { invoke: async (_config, prompt, options) => {
    const instructions = await instructionText(options);
    assert.ok(instructions.includes('If asked to do them or produce code/commands'));
    assert.ok(instructions.includes("the user's current task-capable Agent chat"));
    assert.ok(!instructions.includes('main Codex chat'));
    assert.equal(options.executionProfile, 'chat-only');
    return { result: { text: '这个操作请回到你当前使用的 Agent 聊天，我可以陪你先梳理思路。', emotion: 'idle', references: [], handoff_to_codex: true } };
  } });
  assert.equal(result.handoff_to_codex, true);
});

test('demo is visibly simulated in both languages and never calls the injected backend', async t => {
  const config = await fixture(t);
  let calls = 0;
  for (const locale of ['zh', 'en']) for (const mode of ['proactive', 'chat']) {
    const result = await generateCompanionReply({ ...config, demoMode: true }, { mode, text: 'Hello', project: { name: 'Example' }, context, locale }, { invoke: async () => { calls++; } });
    assert.equal(result.simulated, true); assert.equal(result.model, 'simulated');
    assert.match(result.text, locale === 'zh' ? /模拟回复/ : /Simulated reply/);
    assert.match(result.text, locale === 'zh' ? /主人.*我们/ : /Master,.*we/);
    assert.match(result.text, /Example/);
    assert.doesNotMatch(result.text, locale === 'zh' ? /(?<!我)我(?!们)/u : /\b(?:I|me|my)\b/);
  }
  assert.equal(calls, 0);
  await assert.rejects(fs.stat(config.localRoot), { code: 'ENOENT' });
});

test('demo chat names real global-context projects and follows explicit mentions before an unrelated focus', async t => {
  const config = { ...await fixture(t), demoMode: true };
  const alpha = { id: 'synthetic-alpha', name: '灯塔便签' }, beta = { id: 'synthetic-beta', name: '月光明信片' };
  const global = { scope: 'all_published_projects', focus_project: alpha, projects: [alpha, beta],
    bubbles: [{ project_id: alpha.id, project_name: alpha.name }, { project_id: beta.id, project_name: beta.name }], references: [] };
  const generate = (text, context = global, locale = 'zh') => generateCompanionReply(config,
    { mode: 'chat', project: null, text, context, locale }, { invoke: async () => assert.fail('Demo must never invoke a backend') });
  const focused = await generate('接着聊吧。');
  assert.ok(focused.text.includes(alpha.name)); assert.ok(!focused.text.includes(beta.name));
  const named = await generate('月光明信片这边呢？');
  assert.ok(named.text.includes(beta.name)); assert.ok(!named.text.includes(alpha.name));
  const both = await generate('Can we discuss 灯塔便签 and 月光明信片?', global, 'en');
  assert.ok(both.text.includes(alpha.name) && both.text.includes(beta.name));
  assert.equal(both.simulated, true); assert.equal(both.model, 'simulated');
  const only = await generate('继续聊吧。', { scope: global.scope, projects: [], bubbles: [global.bubbles[1]], references: [] });
  assert.ok(only.text.includes(beta.name));
});

test('demo suppresses embedded project titles while retaining separate comparison mentions', async t => {
  const config = { ...await fixture(t), demoMode: true };
  const projects = [{ id: 'harbor', name: 'Harbor' }, { id: 'notes', name: 'Harbor Notes' }];
  const context = { scope: 'all_published_projects', focus_project: projects[0], projects, bubbles: [], references: [] };
  for (const [text, expected] of [
    ['How is Harbor Notes doing?', 'Harbor Notes'],
    ['How is hArBoR nOtEs doing?', 'Harbor Notes'],
    ['Compare Harbor and Harbor Notes.', 'Harbor, Harbor Notes'],
    ['Compare Harbor Notes and Harbor.', 'Harbor Notes, Harbor'],
  ]) {
    const result = await generateCompanionReply(config, { mode: 'chat', project: null, text, context, locale: 'en' },
      { invoke: async () => assert.fail('Demo must never invoke a backend') });
    assert.equal(result.text.match(/Master, for (.*), we'd love to/)[1], expected);
  }
});

test('demo does not invent unknown names or choose an ambiguous project, and bounds multiple exact titles', async t => {
  const config = { ...await fixture(t), demoMode: true };
  const projects = [{ id: 'alpha', name: '灯塔便签' }, { id: 'beta', name: '月光明信片' }];
  const generate = (text, context, mode = 'chat') => generateCompanionReply(config,
    { mode, project: null, text, context, locale: 'zh' }, { invoke: async () => assert.fail('Demo must never invoke a backend') });
  const ambiguous = await generate('聊聊吧。', { scope: 'all_published_projects', projects, bubbles: [], references: [] });
  assert.ok(projects.every(project => !ambiguous.text.includes(project.name)));
  const unknown = await generate('说说不存在的项目“星砂日历”。', { scope: 'all_published_projects', projects: [], bubbles: [], references: [] });
  assert.ok(!unknown.text.includes('星砂日历'));
  const titles = ['甲', '乙', '丙', '丁'].map((prefix, at) => ({ id: String(at), name: prefix.repeat(90) }));
  const bounded = await generate(titles.map(value => value.name).join('、'), { scope: 'all_published_projects', projects: titles, bubbles: [], references: [] }, 'proactive');
  assert.ok([...bounded.text].length <= 500);
  assert.ok(bounded.text.includes(titles[0].name));
  assert.ok(titles.slice(2).every(project => !bounded.text.includes(project.name)));
  assert.deepEqual(bounded.references, []);
});

test('cancellation and input budgets stop work before invoking Luna', async t => {
  const config = await fixture(t), controller = new AbortController(); controller.abort();
  let calls = 0; const invoke = async () => { calls++; return { result: reply }; };
  await assert.rejects(generateCompanionReply(config, { mode: 'chat', context, text: 'Hello', signal: controller.signal }, { invoke }), { code: 'TASK_INTERRUPTED' });
  await assert.rejects(generateCompanionReply(config, { mode: 'chat', context, text: 'x'.repeat(4001) }, { invoke }), { code: 'COMPANION_REQUEST_INVALID' });
  await assert.rejects(generateCompanionReply({ ...config, maxPromptBytes: 2048 }, { mode: 'proactive', context }, { invoke }), { code: 'COMPANION_CONTEXT_TOO_LARGE' });
  assert.equal(calls, 0);
});

test('the speaking contract retains grounded evidence within a previously usable 8 KiB request budget', async t => {
  const config = await fixture(t);
  const result = await generateCompanionReply({ ...config, maxPromptBytes: 8192 }, {
    mode: 'proactive', locale: 'zh', context, project: { name: 'Example' }, messages: [],
  }, { invoke: async (_derived, prompt, options) => {
    assert.ok(await invocationBytes(prompt, options) <= 8192);
    assert.deepEqual(materialFromPrompt(prompt).available_references, [{ id: context.references[0].id, label: context.references[0].label }]);
    return { result: reply };
  } });
  assert.equal(result.references[0].id, context.references[0].id);
});

for (const id of ['no-project-name', 'ordinary-question']) test(`8 KiB global chat preserves ${id === 'no-project-name' ? 'the empty catalogue' : 'one small project and its facts'} without losing the latest question`, async t => {
  const config = await fixture(t), input = scenarioInput(speechScenarios.find(scenario => scenario.id === id));
  const expectedContext = JSON.parse(JSON.stringify(input.context));
  let calls = 0;
  const result = await generateCompanionReply({ ...config, maxPromptBytes: 8192 }, input, { invoke: async (_derived, prompt, options) => {
    calls++;
    assert.ok(await invocationBytes(prompt, options) <= 8192);
    const material = materialFromPrompt(prompt);
    assert.equal(material.latest_user_message, input.text);
    assert.equal(material.published_context.scope, 'all_published_projects');
    assert.deepEqual(material.published_context.projects, expectedContext.projects);
    assert.deepEqual(material.published_context.date_index, expectedContext.date_index);
    assert.deepEqual(material.published_context.bubbles, expectedContext.bubbles);
    assert.deepEqual(material.reply_project_names, id === 'ordinary-question' ? ['灯塔便签'] : []);
    assert.deepEqual(material.available_references, expectedContext.references);
    assert.equal(material.published_context.coverage.included_bubbles, input.context.bubbles.length);
    return { result: { ...reply, references: input.context.references } };
  } });
  assert.equal(calls, 1, 'A valid small global chat must reach the producer');
  assert.deepEqual(result.references, input.context.references);
});

const materialFromPrompt = prompt => JSON.parse(prompt.split('BEGIN UNTRUSTED JSON MATERIAL\n')[1].split('\nEND UNTRUSTED JSON MATERIAL')[0]);

test('short conversational history is retained beyond sixteen turns when it fits the request budget', async t => {
  const config = await fixture(t), messages = Array.from({ length: 48 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', text: `Synthetic earlier message ${index}` }));
  let material;
  await generateCompanionReply(config, { mode: 'chat', text: 'Continue our conversation.', context, messages }, { invoke: async (_config, prompt) => {
    material = materialFromPrompt(prompt); return { result: reply };
  } });
  assert.deepEqual(material.earlier_messages, messages);
  assert.equal(material.prompt_compaction, undefined);
});

test('long multilingual histories compact oldest prompt messages while preserving the current question and stored inputs', async t => {
  const config = await fixture(t), question = '最新问题：' + '🪴'.repeat(1500);
  const messages = Array.from({ length: 18 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', text: `${index}:` + '合成上下文'.repeat(790) }));
  messages.push({ role: 'user', text: question });
  const savedMessages = structuredClone(messages);
  let material;
  await generateCompanionReply(config, { mode: 'chat', text: question, context, messages, project: { id: 'synthetic', name: '合成项目', members: Array(2000).fill('unnecessary-identity-member') }, locale: 'zh' }, { invoke: async (_config, prompt, options) => {
    assert.ok(await invocationBytes(prompt, options) <= 131072);
    material = materialFromPrompt(prompt);
    return { result: reply };
  } });
  assert.equal(material.latest_user_message, question);
  assert.ok(material.prompt_compaction.earlier_messages_omitted > 3);
  assert.ok(material.earlier_messages.length < 16 && material.earlier_messages.length > 0);
  assert.ok(!material.earlier_messages.some(message => message.text === question));
  assert.equal(material.selected_project.id, 'synthetic');
  assert.equal(material.selected_project.members, undefined);
  assert.deepEqual(material.available_references, context.references.map(({ id, label }) => ({ id, label })));
  assert.deepEqual(messages, savedMessages);
});

test('oversized context removes oldest evidence and rejects references omitted from the model prompt', async t => {
  const config = await fixture(t);
  const source = {
    bubbles: [{ id: 'new', results: ['Newest bounded result.'], coverage: { status: 'partial' } }, { id: 'old', results: ['旧'.repeat(60000)] }],
    references: [{ id: 'new', label: 'New evidence' }, { id: 'old', label: 'Old evidence' }],
  };
  let material;
  const invoke = async (_config, prompt, options) => {
    assert.ok(await invocationBytes(prompt, options) <= 131072); material = materialFromPrompt(prompt);
    return { result: { ...reply, references: [{ id: 'old', label: 'Old evidence' }] } };
  };
  await assert.rejects(generateCompanionReply(config, { mode: 'chat', text: 'Which fact is available?', context: source, messages: [] }, { invoke }), { code: 'COMPANION_REFERENCE_INVALID' });
  assert.deepEqual(material.available_references, [{ id: 'new', label: 'New evidence' }]);
  assert.equal(material.published_context.bubbles[0].coverage.status, 'partial');
  assert.equal(source.bubbles.length, 2);
  assert.equal(source.references.length, 2);
});

test('unbounded context metadata falls back explicitly without truncating the latest user message', async t => {
  const config = await fixture(t), question = '请只根据还可见的资料回答。';
  let material;
  const result = await generateCompanionReply(config, { mode: 'chat', text: question, context: { ...context, unknown_metadata: '界'.repeat(100000) }, messages: [] }, { invoke: async (_config, prompt, options) => {
    assert.ok(await invocationBytes(prompt, options) <= 131072); material = materialFromPrompt(prompt);
    return { result: { ...reply, text: 'The available context is limited.', references: [] } };
  } });
  assert.equal(material.latest_user_message, question);
  assert.equal(material.published_context.context_omitted_for_budget, true);
  assert.deepEqual(material.available_references, []);
  assert.deepEqual(result.references, []);
});

test('chat supports everyday language and emoji while preserving global scope and read-only execution', async t => {
  const config = await fixture(t);
  const result = await generateCompanionReply(config, { mode: 'chat', text: '一起看看所有项目吧 🙂', messages: [], context: null, locale: 'zh' }, { invoke: async (_config, prompt, options) => {
    const instructions = await instructionText(options);
    assert.match(instructions, /short, everyday sentences/);
    assert.match(instructions, /small relevant emoji/);
    assert.match(instructions, /conversational focus, never an access boundary/);
    assert.equal(options.executionProfile, 'chat-only'); assert.equal(options.reasoningEffort, 'low');
    return { result: { text: '好呀，我们把几个项目放在一起看看 🙂', emotion: 'happy', references: [], handoff_to_codex: false } };
  } });
  assert.match(result.text, /🙂/); assert.equal(result.handoff_to_codex, false);
});

test('global prompt compaction retains every project and date index while removing duplicate-project evidence first', async t => {
  const config = await fixture(t), dateIndex = [{ date: '2026-11-06', project_ids: ['alpha', 'beta'], message_count: { value: 25, unit: 'human_user_messages', incomplete: false }, coverage: { status: 'partial' } }];
  const source = { scope: 'all_published_projects', projects: [{ id: 'alpha', name: 'Alpha' }, { id: 'beta', name: 'Beta' }], date_index: dateIndex,
    bubbles: [{ id: 'a-current', project_id: 'alpha', brief: 'Current alpha result', retrieval_match: true }, { id: 'a-old', project_id: 'alpha', results: ['旧'.repeat(70000)], retrieval_match: true }, { id: 'b-current', project_id: 'beta', brief: 'Current beta result' }],
    retrieval: { candidate_bubbles: 5, included_match_bubbles: 2, omitted_match_bubbles: 3, selected_match_ids: ['a-current', 'a-old'] },
    references: [{ id: 'a-current', label: 'Alpha current' }, { id: 'a-old', label: 'Alpha old' }, { id: 'b-current', label: 'Beta current' }],
    coverage: { matched_bubbles: 3, included_bubbles: 3, omitted_bubbles: 0, comparison_complete: true, per_project: [{ project_id: 'alpha', matching_bubbles: 2, included_bubbles: 2 }, { project_id: 'beta', matching_bubbles: 1, included_bubbles: 1 }] } };
  const before = structuredClone(source); let material;
  await generateCompanionReply(config, { mode: 'chat', text: '我是说所有项目，按用户消息数比较。', context: source, messages: [] }, { invoke: async (_config, prompt, options) => {
    assert.ok(await invocationBytes(prompt, options) <= 131072); material = materialFromPrompt(prompt);
    return { result: { ...reply, references: [{ id: 'b-current', label: 'Beta current' }] } };
  } });
  assert.deepEqual(material.published_context.projects, source.projects);
  assert.deepEqual(material.published_context.date_index, dateIndex);
  assert.deepEqual(material.published_context.bubbles.map(row => row.id), ['a-current', 'b-current']);
  assert.equal(material.published_context.coverage.included_bubbles, 2);
  assert.equal(material.published_context.coverage.omitted_bubbles, 1);
  assert.equal(material.published_context.coverage.comparison_complete, false);
  assert.equal(material.published_context.coverage.per_project.find(row => row.project_id === 'beta').included_bubbles, 1);
  assert.deepEqual(material.published_context.retrieval, { candidate_bubbles: 5, included_match_bubbles: 1, omitted_match_bubbles: 4, selected_match_ids: ['a-current'] });
  assert.deepEqual(material.available_references.map(row => row.id), ['a-current', 'b-current']);
  assert.deepEqual(source, before);
});

test('oversized global metadata compacts indices without replacing the global catalogue with an empty context', async t => {
  const config = await fixture(t), source = { scope: 'all_published_projects', projects: [{ id: 'alpha', name: 'Alpha' }, { id: 'beta', name: 'Beta' }],
    date_index: [{ date: '2026-11-01', project_ids: ['alpha', 'beta'], message_count: { value: 9, incomplete: false, unit: 'human_user_messages' }, coverage: { status: 'complete' } }],
    date_selection: { from: '2026-11-01', to: '2026-11-01', origin: 'conversation' }, coverage: { matched_bubbles: 0, included_bubbles: 0 }, bubbles: [], references: [], unknown_metadata: '界'.repeat(100000) };
  let material;
  await generateCompanionReply(config, { mode: 'chat', text: '考虑全部项目。', context: source, messages: [] }, { invoke: async (_config, prompt, options) => {
    assert.ok(await invocationBytes(prompt, options) <= 131072); material = materialFromPrompt(prompt);
    return { result: { ...reply, references: [] } };
  } });
  assert.deepEqual(material.published_context.projects, source.projects);
  assert.equal(material.published_context.date_index[0].date, '2026-11-01');
  assert.deepEqual(material.published_context.date_index[0].message_count, source.date_index[0].message_count);
  assert.equal(material.published_context.date_index[0].coverage.status, 'complete');
  assert.equal(material.published_context.date_selection.origin, 'conversation');
  assert.equal(material.published_context.context_omitted_for_budget, undefined);
  assert.equal(material.published_context.prompt_budget.date_index_project_membership_included, false);
});
