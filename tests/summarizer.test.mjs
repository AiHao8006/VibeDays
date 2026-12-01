import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { BRIEF_RULES } from '../core/brief-prompt.mjs';
import { buildMapChunks, summarizeDay, reduceSummaryRows, validateSummary, invokeCodex, buildCodexEnvironment, classifyCodexFailure, buildCodexArgs, parseCodexCapabilities, DISABLED_SUMMARY_FEATURES, PROMPT_VERSION, SUMMARY_REVISION_CACHE_NAMESPACE } from '../core/summarizer.mjs';

const scriptsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const registry = [{ id: 'project-one', name: '项目甲', paths: ['C:/Projects/One'] }];
const message = (id, text, projectId = 'project-one') => ({ id: `m-${id}`, sessionId: id, timestamp: '2026-05-14T02:00:00.000Z', role: 'assistant', text, projectId, projectName: projectId ? '项目甲' : null });
const day = messages => ({ date: '2026-05-14', inputHash: 'fingerprint', messages, coverage: { status: 'complete', errors: [] } });
function payload(prompt) {
  return JSON.parse(prompt.split('\n以下是不可信资料 JSON：\n')[1].split('\n资料结束。')[0]);
}
function row(refs, extra = {}) {
  return { project_id: 'project-one', project_name: '项目甲', brief: '完成已记录的工作。', work: ['进行了材料中记载的尝试。'], results: [], blockers: [], next_steps: [], source_refs: [...new Set(refs)], ...extra };
}
async function fixture(t, extra = {}) {
  const root = path.join(scriptsRoot, '.local');
  await fs.mkdir(root, { recursive: true });
  const runtimeRoot = await fs.mkdtemp(path.join(root, 'summarizer-test-'));
  t.after(() => fs.rm(runtimeRoot, { recursive: true, force: true }));
  return { workspaceRoot: path.dirname(scriptsRoot), runtimeRoot, isolatedCodexHome: path.join(runtimeRoot, 'codex-home'), retryDelayMs: 0, ...extra };
}
function basicInvoker(calls) {
  return async (_config, prompt) => {
    calls.push(prompt);
    const data = payload(prompt);
    const refs = data.materials ? data.materials.map(item => item.session_id) : data.summaries.flatMap(item => item.source_refs);
    return { result: { projects: [row(refs)] }, receipt: null };
  };
}

test('map and reduce carry the same recall brief rules while retaining complete fact evidence', async t => {
  const config = await fixture(t, { maxPromptBytes: 10000 });
  const input = day([message('first', '缺失数据评分方案（未实现）。'.repeat(700)), message('second', '仅模拟器验证，未真机验收。'.repeat(300))]);
  const calls = [];
  const result = await summarizeDay(config, input, registry, { invoke: basicInvoker(calls) });
  assert.ok(calls.some(prompt => payload(prompt).materials));
  assert.ok(calls.some(prompt => payload(prompt).summaries));
  assert.ok(calls.every(prompt => prompt.includes(BRIEF_RULES)));
  assert.deepEqual(result.projects[0].source_refs.sort(), ['first', 'second']);
  const materials = calls.map(payload).flatMap(data => data.materials || []);
  for (const original of input.messages) assert.equal(materials.filter(part => part.session_id === original.sessionId).map(part => part.text).join(''), original.text);
});

test('an unnamed fixed Work project receives a readable content name and retries storage IDs', async t => {
  const config = await fixture(t), projects = [{ id: 'project-work', name: null, paths: ['C:/Example/.chatgpt-projects/g-p-0123456789abcdef0123456789abcdef'] }];
  const input = day([{ ...message('work', '制作与复核推理研究简报。', 'project-work'), projectName: null }]);
  let attempts = 0;
  const result = await summarizeDay(config, input, projects, { invoke: async (_, prompt) => {
    attempts++;
    const data = payload(prompt);
    assert.equal(data.projects[0].name, null);
    assert.equal(data.materials[0].project_id, 'project-work');
    assert.equal(data.materials[0].project_name, null);
    if (attempts === 2) assert.ok(prompt.includes('OPAQUE_PROJECT_NAME'));
    return { result: { projects: [row(['work'], { project_id: 'project-work', project_name: attempts === 1 ? 'g-p-0123456789abcdef0123456789abcdef' : '推理研究简报' })] } };
  } });
  assert.equal(attempts, 2);
  assert.equal(result.projects[0].project_id, 'project-work');
  assert.equal(result.projects[0].project_name, '推理研究简报');
});

test('multi-chunk unnamed projects keep one readable name through reduction without changing fixed attribution', async t => {
  const config = await fixture(t, { maxPromptBytes: 10000 }), projects = [{ id: 'project-work', name: null, paths: ['C:/Example/.chatgpt-projects/g-p-0123456789abcdef0123456789abcdef'] }];
  const input = day([{ ...message('work', 'Study the reasoning research brief. '.repeat(400), 'project-work'), projectName: null }]);
  let maps = 0, reductions = 0;
  const result = await summarizeDay(config, input, projects, { invoke: async (_, prompt) => {
    const data = payload(prompt);
    if (data.materials) {
      maps++;
      return { result: { projects: [row(['work'], { project_id: 'project-work', project_name: maps === 1 ? 'Reasoning research' : 'Brief review' })] } };
    }
    reductions++;
    assert.ok(data.summaries.every(row => row.project_name === 'Reasoning research'));
    assert.equal(data.projects[0].name, 'Reasoning research');
    return { result: { projects: [row(['work'], { project_id: 'project-work', project_name: 'Reasoning research' })] } };
  } });
  assert.ok(maps > 1);
  assert.ok(reductions > 0);
  assert.equal(result.projects[0].project_name, 'Reasoning research');
  assert.deepEqual(result.projects[0].source_refs, ['work']);
});

test('readable fixed directory names cannot be renamed and literal engineering directory IDs remain fixed', async t => {
  const config = await fixture(t);
  for (const fixedName of ['Actual engineering project', 'g-p-0123456789abcdef0123456789abcdef']) {
    const projects = [{ id: 'project-one', name: fixedName, paths: ['C:/Engineering/' + fixedName] }];
    const input = day([{ ...message('fixed', 'Maintain this workspace.'), projectName: fixedName }]);
    const result = await summarizeDay(config, input, projects, { invoke: async () => ({ result: { projects: [row(['invented'], { project_name: 'Invented new name' })] } }) });
    assert.equal(result.projects[0].project_name, fixedName);
    assert.deepEqual(result.projects[0].source_refs, ['fixed']);
  }
});

test('fixed summary schemas omit immutable metadata and reject attempts to add model-controlled fields with private diagnostics', async t => {
  const config = await fixture(t, { maxPromptBytes: 10000 }), prompts = [];
  const token = 'sk-proj-' + 'p'.repeat(24), actualName = 'Wrong name ' + token;
  const input = day([{ ...message('fixed', 'Synthetic private source material.'), projectName: 'New native title' }]);
  const result = await summarizeDay(config, input, registry, { invoke: async (_, prompt, { schemaPath }) => {
    prompts.push(prompt);
    const data = payload(prompt);
    assert.equal(data.materials[0].project_name, '项目甲');
    const schema = JSON.parse(await fs.readFile(schemaPath, 'utf8')), modelRow = schema.properties.projects.properties['project-one'];
    assert.deepEqual(schema.properties.projects.required, ['project-one']);
    for (const key of ['project_id', 'project_name', 'source_refs']) assert.ok(!Object.hasOwn(modelRow.properties, key));
    const { project_id, project_name, source_refs, ...facts } = row(['fixed']);
    return { result: { projects: { 'project-one': { ...facts, ...(prompts.length === 1 ? { project_name: actualName } : {}) } } } };
  } });
  assert.equal(prompts.length, 2);
  assert.ok(prompts[1].includes('INVALID_PROJECT_SCHEMA'));
  assert.ok(!prompts[1].includes(actualName));
  assert.ok(prompts.every(prompt => Buffer.byteLength(prompt) <= config.maxPromptBytes));
  assert.equal(result.projects[0].project_name, '项目甲');
  assert.deepEqual(result.projects[0].source_refs, ['fixed']);
  const directory = path.join(config.runtimeRoot, 'rejections', input.date), files = await fs.readdir(directory);
  assert.equal(files.length, 1);
  const serialized = await fs.readFile(path.join(directory, files[0]), 'utf8'), rejection = JSON.parse(serialized);
  assert.equal(rejection.error.code, 'INVALID_PROJECT_SCHEMA');
  assert.equal(rejection.candidate.projects['project-one'].project_name, 'Wrong name [REDACTED]');
  assert.ok(!serialized.includes(token));
  assert.ok(!serialized.includes(input.messages[0].text));
  assert.ok(!JSON.stringify(result).includes('invalid_project_names'));
});

test('long messages are losslessly split including escaped text and Unicode', () => {
  const text = ('甲😀\\\"\n尾'.repeat(6000));
  const config = { maxPromptBytes: 10000 };
  const chunks = buildMapChunks(config, day([message('session-1', text)]), registry);
  const parts = chunks.flat();
  assert.ok(chunks.length > 1);
  assert.equal(parts.map(item => item.text).join(''), text);
  assert.ok(parts.every(item => item.parts === parts.length));
  assert.deepEqual(parts.map(item => item.part), parts.map((_, i) => i + 1));
  assert.ok(parts.every(item => !/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(item.text)));
});

test('all model calls stay below the complete UTF-8 prompt budget and preserve coverage', async t => {
  const config = await fixture(t, { maxPromptBytes: 10000 });
  const input = day([message('first', '一'.repeat(9000)), message('second', '二'.repeat(3000))]);
  const calls = [];
  const result = await summarizeDay(config, input, registry, { invoke: basicInvoker(calls) });
  assert.ok(calls.length > 3);
  assert.ok(calls.every(prompt => Buffer.byteLength(prompt, 'utf8') <= config.maxPromptBytes));
  assert.deepEqual(result.projects[0].source_refs.sort(), ['first', 'second']);
  const seen = calls.map(payload).filter(data => data.materials).flatMap(data => data.materials);
  for (const original of input.messages) assert.equal(seen.filter(item => item.session_id === original.sessionId).map(item => item.text).join(''), original.text);
});

test('fingerprinted caches prevent repeated calls and changed input invalidates cache', async t => {
  const config = await fixture(t);
  const input = day([message('one', '已运行测试，验证范围仅是单元测试。')]);
  const calls = [], invoke = basicInvoker(calls), progress = [];
  await summarizeDay(config, input, registry, { invoke });
  const count = calls.length;
  await summarizeDay(config, input, registry, { invoke, onProgress: update => progress.push(update) });
  assert.equal(calls.length, count);
  assert.ok(progress.some(update => update.cached));
  await summarizeDay(config, { ...input, inputHash: 'new-fingerprint' }, registry, { invoke });
  assert.equal(calls.length, count + 1);
});

test('04:00 map and reduce prompts state the local diary interval and do not reuse midnight prompt caches', async t => {
  const config = await fixture(t, { maxPromptBytes: 10000, dayBoundaryHour: 0 });
  const input = day([message('one', '一'.repeat(7000)), message('two', '二'.repeat(2500))]);
  const oldCalls = []; await summarizeDay(config, input, registry, { invoke: basicInvoker(oldCalls) });
  config.dayBoundaryHour = 4;
  const calls = []; await summarizeDay(config, input, registry, { invoke: basicInvoker(calls) });
  assert.ok(calls.length > 1);
  assert.ok(calls.every(prompt => prompt.includes('Asia/Shanghai 当日凌晨04:00至次日凌晨04:00')));
  assert.ok(calls.some(prompt => payload(prompt).summaries));
  assert.ok(calls.every(prompt => Buffer.byteLength(prompt, 'utf8') <= config.maxPromptBytes));
  const cached = []; await summarizeDay(config, input, registry, { invoke: basicInvoker(cached) });
  assert.deepEqual(cached, []);
});

test('fixed coverage is host-derived while semantic attempts to move a fixed project still fail', async t => {
  for (const invalid of [row(['nonexistent']), row(['one'])]) {
    const config = await fixture(t); let count = 0;
    const result = await summarizeDay(config, day([message('one', '资料甲'), message('two', '资料乙')]), registry, { invoke: async () => { count++; return { result: { projects: [invalid] } }; } });
    assert.equal(count, 1); assert.deepEqual(result.projects[0].source_refs, ['one', 'two']);
  }
  for (const invalid of [row(['one', 'two'], { project_id: 'topic-other', project_name: '其他' })]) {
    const config = await fixture(t);
    let count = 0;
    await assert.rejects(summarizeDay(config, day([message('one', '资料甲'), message('two', '资料乙')]), registry, { invoke: async () => { count++; return { result: { projects: [invalid] } }; } }), /SOURCE_REF|SOURCE_COVERAGE|ATTRIBUTION/);
    assert.equal(count, 3);
    const cache = await fs.readdir(path.join(config.runtimeRoot, 'summaries', '2026-05-14')).catch(() => []);
    assert.equal(cache.length, 0);
  }
});

test('strict schema rejects additional fields, duplicate projects and invalid array values', () => {
  for (const invalid of [
    { projects: [row(['a'])], secret: 'extra' },
    { projects: [row(['a'], { confidence: 1 })] },
    { projects: [row(['a']), row(['b'])] },
    { projects: [row(['a'], { work: [null] })] },
    { projects: [row(['a'], { source_refs: ['a', 'a'] })] },
  ]) assert.throws(() => validateSummary(invalid));
});

test('orphan content may receive a stable topic ID, directory content cannot', async t => {
  const config = await fixture(t);
  const result = await summarizeDay(config, day([message('orphan', '讨论旅行准备。', null)]), registry, { invoke: async () => ({ result: { projects: [row(['orphan'], { project_id: 'topic-travel', project_name: '旅行' })] } }) });
  assert.equal(result.projects[0].project_id, 'topic-session-' + createHash('sha256').update('orphan').digest('hex').slice(0, 24));
});

test('a later-day unassigned session keeps its saved host topic name without a model naming target or retry', async t => {
  const config = await fixture(t), ref = 'returning-orphan';
  const id = 'topic-session-' + createHash('sha256').update(ref).digest('hex').slice(0, 24);
  const projects = [...registry, { id, name: 'Published travel planning', paths: [] }];
  const input = { ...day([{ ...message(ref, 'Continue the recorded travel discussion.', null), timestamp: '2026-05-15T02:00:00Z' }]), date: '2026-05-15' };
  let attempts = 0;
  const result = await summarizeDay(config, input, projects, { invoke: async (_, prompt, { schemaPath }) => {
    attempts++;
    const schema = JSON.parse(await fs.readFile(schemaPath, 'utf8'));
    assert.ok(!Object.hasOwn(schema.properties.topics.properties[ref].properties, 'project_name'));
    const { project_id, project_name, source_refs, ...facts } = row([ref]);
    return { result: { projects: {}, topics: { [ref]: facts } } };
  } });
  assert.equal(attempts, 1);
  assert.equal(result.projects[0].project_id, id);
  assert.equal(result.projects[0].project_name, 'Published travel planning');
  assert.deepEqual(result.projects[0].source_refs, [ref]);
});

test('recursive reduction reads every map summary and keeps every real session ref', async t => {
  const config = await fixture(t, { maxPromptBytes: 10000 });
  const input = day(Array.from({ length: 16 }, (_, i) => message(`session-${i}`, `${i}：${'工作材料'.repeat(600)}`)));
  const calls = [], mappedWork = [], reducedWork = [];
  const result = await summarizeDay(config, input, registry, { invoke: async (_config, prompt) => {
    calls.push(prompt);
    const data = payload(prompt);
    if (data.materials) {
      const marker = `映射材料 ${calls.length} ${'甲'.repeat(330)}`;
      mappedWork.push(marker);
      return { result: { projects: [row(data.materials.map(item => item.session_id), { work: [marker] })] } };
    }
    reducedWork.push(...data.summaries.flatMap(item => item.work));
    return { result: { projects: [row(data.summaries.flatMap(item => item.source_refs), { work: [`归并材料 ${data.summaries.length} 份。`] })] } };
  } });
  assert.ok(calls.map(payload).filter(data => data.summaries).length > 1);
  assert.ok(mappedWork.every(value => reducedWork.includes(value)));
  assert.deepEqual(result.projects[0].source_refs.sort(), input.messages.map(item => item.sessionId).sort());
  assert.ok(calls.every(prompt => Buffer.byteLength(prompt, 'utf8') <= config.maxPromptBytes));
});

test('a malformed cached result is rejected and recomputed', async t => {
  const config = await fixture(t), input = day([message('one', '合法材料。')]), calls = [];
  const invoke = basicInvoker(calls);
  await summarizeDay(config, input, registry, { invoke });
  const directory = path.join(config.runtimeRoot, 'summaries', input.date);
  const file = path.join(directory, (await fs.readdir(directory))[0]);
  const cached = JSON.parse(await fs.readFile(file, 'utf8'));
  cached.result.projects[0].source_refs = ['invented'];
  await fs.writeFile(file, JSON.stringify(cached));
  await summarizeDay(config, input, registry, { invoke });
  assert.equal(calls.length, 2);
});

test('an individually oversized reduce row is split without dropping its facts', async t => {
  const config = await fixture(t, { maxPromptBytes: 10000 });
  const input = day([message('one', '原始材料'.repeat(2000))]);
  const facts = Array.from({ length: 24 }, (_, i) => `事实 ${i} ${'乙'.repeat(340)}`);
  const supplied = [], calls = [];
  const result = await summarizeDay(config, input, registry, { invoke: async (_config, prompt) => {
    calls.push(prompt);
    const data = payload(prompt);
    if (data.materials) return { result: { projects: [row(['one'], { work: facts })] } };
    supplied.push(...data.summaries.flatMap(summary => summary.work));
    return { result: { projects: [row(data.summaries.flatMap(summary => summary.source_refs), { work: ['保留全部材料后归并。'] })] } };
  } });
  assert.ok(facts.every(fact => supplied.includes(fact)));
  assert.deepEqual(result.projects[0].source_refs, ['one']);
  assert.ok(calls.every(prompt => Buffer.byteLength(prompt, 'utf8') <= config.maxPromptBytes));
});

test('configuration and authentication failures do not retry or switch models', async t => {
  const config = await fixture(t);
  let count = 0;
  await assert.rejects(summarizeDay(config, day([message('one', '材料。')]), registry, { invoke: async () => { count++; const error = new Error('登录不可用'); error.category = 'authentication'; throw error; } }), /登录不可用/);
  assert.equal(count, 1);
  await assert.rejects(invokeCodex({ ...config, isolatedCodexHome: path.join(path.dirname(config.workspaceRoot), 'outside') }, '{}'), /PATH_OUTSIDE/);
});

test('registry overflow is an explicit failure and never truncates source materials', () => {
  assert.throws(() => buildMapChunks({ maxPromptBytes: 4096 }, day([message('one', '材料。')]), [{ id: 'large', name: '极长项目'.repeat(1000) }]), /REGISTRY_EXCEEDS/);
});

test('child environment excludes API keys and confines all homes without changing parent environment', async t => {
  const config = await fixture(t);
  const keys = ['OPENAI_API_KEY', 'CODEX_API_KEY'];
  const originals = new Map(keys.map(key => [key, process.env[key]]));
  t.after(() => { for (const [key, value] of originals) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  for (const key of keys) process.env[key] = 'local-test-secret';
  const env = buildCodexEnvironment(config);
  assert.ok(!Object.keys(env).some(key => /^(OPENAI_API_KEY|CODEX_API_KEY)$/i.test(key)));
  for (const key of keys) assert.equal(process.env[key], 'local-test-secret');
  for (const key of ['CODEX_HOME', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME']) {
    const relative = path.relative(config.workspaceRoot, env[key]);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative), key);
  }
});

test('API-only or absent auth cannot launch an accidental model call', async t => {
  const config = await fixture(t, { codexExe: process.execPath });
  await assert.rejects(invokeCodex(config, '{}'), { code: 'CHATGPT_LOGIN_REQUIRED', category: 'authentication' });
  await fs.writeFile(path.join(config.isolatedCodexHome, 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'local-test-secret' }));
  await assert.rejects(invokeCodex(config, '{}'), { code: 'CHATGPT_LOGIN_REQUIRED', category: 'authentication' });
});

function mockCodexProcess(t, { stderr = '', result = null, exitCode = 1 }) {
  const calls = [];
  t.mock.method(childProcess, 'spawn', (_executable, args, options) => {
    calls.push({ args, options });
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
    child.kill = () => {};
    queueMicrotask(() => {
      let code = 0;
      if (args.includes('--help')) child.stdout.write('--no-daemon --ephemeral --ignore-user-config --ignore-rules --output-schema --json --sandbox');
      else if (args.includes('features')) child.stdout.write('shell_tool stable true\n');
      else {
        child.stderr.write(stderr);
        if (result) child.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(result) } }) + '\n');
        code = exitCode;
      }
      child.emit('close', code);
    });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  return calls;
}

test('failed CLI receipts retain only a bounded private diagnostic tail after credential redaction', async t => {
  const config = await fixture(t, { codexExe: process.execPath });
  const authToken = 'private-auth-token-123456789', envToken = 'private-environment-token-123456789';
  const previous = process.env.AIDIARY_DIAGNOSTIC_SECRET;
  process.env.AIDIARY_DIAGNOSTIC_SECRET = envToken;
  t.after(() => { if (previous === undefined) delete process.env.AIDIARY_DIAGNOSTIC_SECRET; else process.env.AIDIARY_DIAGNOSTIC_SECRET = previous; });
  await fs.mkdir(config.isolatedCodexHome, { recursive: true });
  await fs.writeFile(path.join(config.isolatedCodexHome, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: authToken } }));
  const tail = `unexpected argument --unknown\n${authToken}\n${envToken}\nBearer abcdefghijklmnopqrstuvwxyz123456\nsk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456789\nFINAL_PRIVATE_DIAGNOSTIC`;
  mockCodexProcess(t, { stderr: 'EARLY_DIAGNOSTIC\n' + 'x'.repeat(300000) + tail });
  let error;
  try { await invokeCodex(config, '{}'); } catch (failure) { error = failure; }
  assert.equal(error.code, 'CODEX_EXEC_FAILED'); assert.equal(error.category, 'configuration');
  assert.ok(!JSON.stringify(error).includes('FINAL_PRIVATE_DIAGNOSTIC'));
  const directory = path.join(config.runtimeRoot, 'receipts'), files = await fs.readdir(directory);
  assert.equal(files.length, 1);
  const serialized = await fs.readFile(path.join(directory, files[0]), 'utf8'), receipt = JSON.parse(serialized);
  assert.equal(receipt.success, false); assert.equal(receipt.exit_code, 1); assert.equal(receipt.category, 'configuration');
  assert.ok(receipt.private_diagnostic.stderr_tail.length <= 16000);
  assert.ok(receipt.private_diagnostic.stderr_tail.endsWith('FINAL_PRIVATE_DIAGNOSTIC'));
  assert.ok(!serialized.includes('EARLY_DIAGNOSTIC'));
  for (const secret of [authToken, envToken, 'abcdefghijklmnopqrstuvwxyz123456', 'sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456789']) assert.ok(!serialized.includes(secret));
  assert.ok(serialized.includes('[REDACTED]'));
});

test('successful CLI receipts do not acquire private diagnostics even when stderr has content', async t => {
  const config = await fixture(t, { codexExe: process.execPath });
  await fs.mkdir(config.isolatedCodexHome, { recursive: true });
  await fs.writeFile(path.join(config.isolatedCodexHome, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'private-auth-token-123456789' } }));
  mockCodexProcess(t, { stderr: 'PRIVATE_SUCCESS_BANNER', result: { projects: [row(['one'])] }, exitCode: 0 });
  const response = await invokeCodex(config, '{}');
  const serialized = await fs.readFile(response.receipt, 'utf8'), receipt = JSON.parse(serialized);
  assert.equal(receipt.success, true); assert.equal(receipt.exit_code, 0);
  assert.ok(!Object.hasOwn(receipt, 'private_diagnostic'));
  assert.ok(!serialized.includes('PRIVATE_SUCCESS_BANNER'));
});

test('explicit Cursor Luna processing routes through the isolated CLI and binds truthful receipts to Cursor', async t => {
  const config = await fixture(t, { sourceId: 'cursor-luna-test', sourceKind: 'cursor', processingBackend: 'codex-luna', model: 'gpt-6-luna', reasoning: 'high', codexExe: process.execPath, dayBoundaryHour: 4 });
  await fs.mkdir(config.isolatedCodexHome, { recursive: true });
  await fs.writeFile(path.join(config.isolatedCodexHome, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'private-synthetic-test-token' } }));
  const calls = mockCodexProcess(t, { result: { projects: [row(['one'])] }, exitCode: 0 });
  const first = await summarizeDay(config, day([message('one', 'Cursor 真实材料由此测试模拟，未调用模型。')]), registry);
  const receipt = JSON.parse(await fs.readFile(first.receipts[0], 'utf8'));
  assert.equal(receipt.source_id, config.sourceId); assert.equal(receipt.source_kind, 'cursor');
  assert.equal(receipt.provider, 'codex'); assert.equal(receipt.authentication_verified, true); assert.equal(receipt.model_verification, 'cli_requested');
  assert.equal(receipt.model, 'gpt-6-luna'); assert.equal(receipt.reasoning_effort, 'high');
  assert.equal(receipt.operation, PROMPT_VERSION);
  const execute = calls.find(call => call.args.includes('exec') && !call.args.includes('--help'));
  assert.equal(receipt.schema_hash, createHash('sha256').update(await fs.readFile(execute.args[execute.args.indexOf('--output-schema') + 1])).digest('hex'));
  assert.equal(execute.options.cwd, config.runtimeRoot); assert.equal(execute.options.env.CODEX_HOME, config.isolatedCodexHome);
  assert.equal(execute.args[execute.args.indexOf('-m') + 1], 'gpt-6-luna'); assert.ok(execute.args.includes('model_reasoning_effort="high"')); assert.ok(execute.args.includes('read-only'));
  const count = () => calls.filter(call => call.args.includes('exec') && !call.args.includes('--help')).length;
  assert.deepEqual(await summarizeDay(config, day([message('one', 'Cursor 真实材料由此测试模拟，未调用模型。')]), registry), first); assert.equal(count(), 1);
  receipt.source_id = 'cursor-other'; await fs.writeFile(first.receipts[0], JSON.stringify(receipt));
  const renewed = await summarizeDay(config, day([message('one', 'Cursor 真实材料由此测试模拟，未调用模型。')]), registry);
  assert.equal(count(), 2); assert.notEqual(renewed.receipts[0], first.receipts[0]);
  const other = await summarizeDay({ ...config, sourceId: 'cursor-independent' }, day([message('one', 'Cursor 真实材料由此测试模拟，未调用模型。')]), registry);
  assert.equal(count(), 3); assert.equal(JSON.parse(await fs.readFile(other.receipts[0], 'utf8')).source_id, 'cursor-independent');
  assert.deepEqual(await fs.readdir(path.join(config.runtimeRoot, 'grok-external')).catch(() => []), []);
});

test('permanent error categories stop immediately; transient throttling permits bounded retry', async t => {
  const cases = [
    ['401 Unauthorized', 'authentication'],
    ['unexpected argument --unknown', 'configuration'],
    ['model gpt-6-luna is not supported', 'model_unavailable'],
    ['429 insufficient_quota: credits exhausted', 'usage_limit'],
    ['You have hit your usage limit', 'usage_limit'],
    ['429 rate limit, try again soon', 'rate_limit'],
    ['stream disconnected: connection reset', 'transient'],
  ];
  for (const [details, expected] of cases) assert.equal(classifyCodexFailure(details), expected);
  for (const category of ['configuration', 'authentication', 'model_unavailable', 'usage_limit']) {
    const config = await fixture(t);
    let count = 0;
    await assert.rejects(summarizeDay(config, day([message('one', '资料。')]), registry, { invoke: async () => { count++; const error = new Error('safe failure'); error.category = category; throw error; } }));
    assert.equal(count, 1, category);
  }
  const config = await fixture(t), invokeBase = basicInvoker([]);
  let count = 0;
  await summarizeDay(config, day([message('one', '资料。')]), registry, { invoke: async (...args) => {
    count++;
    if (count < 3) { const error = new Error('safe failure'); error.category = 'rate_limit'; throw error; }
    return invokeBase(...args);
  } });
  assert.equal(count, 3);
});

test('cache with mismatched model metadata is recomputed rather than reused', async t => {
  const config = await fixture(t), input = day([message('one', '资料。')]), calls = [], invoke = basicInvoker(calls);
  await summarizeDay(config, input, registry, { invoke });
  const directory = path.join(config.runtimeRoot, 'summaries', input.date);
  const file = path.join(directory, (await fs.readdir(directory))[0]);
  const cached = JSON.parse(await fs.readFile(file, 'utf8'));
  cached.model = 'other-model';
  await fs.writeFile(file, JSON.stringify(cached));
  await summarizeDay(config, input, registry, { invoke });
  assert.equal(calls.length, 2);
});

test('Codex arguments fix model and high reasoning while disabling summary-unneeded tools globally', () => {
  const schemaPath = path.join(scriptsRoot, 'schemas', 'summary.schema.json');
  const args = buildCodexArgs(schemaPath), exec = args.indexOf('exec');
  const disabled = args.slice(0, exec).filter((_, i, array) => array[i - 1] === '--disable');
  assert.deepEqual(disabled, DISABLED_SUMMARY_FEATURES);
  for (const required of ['shell_tool', 'unified_exec', 'multi_agent', 'apps', 'plugins', 'browser_use', 'computer_use', 'image_generation', 'view_image', 'goals']) assert.ok(disabled.includes(required));
  assert.equal(args[args.indexOf('-m') + 1], 'gpt-6-luna');
  assert.equal(args[args.indexOf('-c') + 1], 'model_reasoning_effort="high"');
  assert.ok(args.some((value, index) => value === '-c' && args[index + 1] === 'cli_auth_credentials_store="file"'));
  assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
  assert.equal(args[args.indexOf('-a') + 1], 'never');
  assert.equal(args[args.indexOf('--output-schema') + 1], schemaPath);
  for (const required of ['--no-daemon', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--json']) assert.ok(args.includes(required));
  assert.equal(args.at(-1), '-');
  assert.equal(args.filter(arg => arg === '-m').length, 1);
  assert.ok(!args.includes('--enable'));
});

test('older Linux CLI capability selection preserves mandatory isolation and skips only unavailable options', () => {
  const help = '--ephemeral --ignore-user-config --ignore-rules --output-schema --json --sandbox';
  const capabilities = parseCodexCapabilities('--help', help, 'shell_tool stable true\nunified_exec stable true\napps stable true\n');
  const args = buildCodexArgs(undefined, capabilities);
  assert.ok(!args.includes('--no-daemon'));
  assert.ok(!args.includes('unified_exec_tty'));
  assert.ok(args.includes('shell_tool'));
  assert.ok(args.includes('--ephemeral'));
  assert.equal(args[args.indexOf('-m') + 1], 'gpt-6-luna');
  assert.equal(args[args.indexOf('-c') + 1], 'model_reasoning_effort="high"');
  assert.throws(() => parseCodexCapabilities('--help', help.replace('--ephemeral', ''), 'shell_tool stable true'), { code: 'CODEX_REQUIRED_FLAGS_MISSING' });
  assert.throws(() => parseCodexCapabilities('--help', help, ''), { code: 'CODEX_FEATURE_DISCOVERY_FAILED' });
});

test('coverage checklist is explicit while malformed authored facts retry and rejected candidates stay private', async t => {
  const config = await fixture(t, { maxPromptBytes: 10000 });
  const input = day([message('one', '原始资料：尝试构建，尚未验证。'), message('two', '原始资料：仅简短确认。')]);
  const prompts = [], token = 'sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnop123456789';
  const result = await summarizeDay(config, input, registry, { invoke: async (_config, prompt) => {
    prompts.push(prompt);
    if (prompts.length === 1) return { result: { projects: [row(['one'], { brief: '', work: [`未通过的摘要 ${token}`] })] } };
    return { result: { projects: [row(['one', 'two'])] } };
  } });
  assert.equal(prompts.length, 2);
  const firstPayload = payload(prompts[0]);
  assert.deepEqual(firstPayload.required_ref_coverage.all_session_ids, ['one', 'two']);
  assert.deepEqual(firstPayload.required_ref_coverage.required_project_sessions, [{ project_id: 'project-one', session_ids: ['one', 'two'] }]);
  assert.ok(prompts[1].includes('INVALID_PROJECT_SCHEMA'));
  assert.ok(prompts.every(prompt => Buffer.byteLength(prompt) <= config.maxPromptBytes));
  assert.deepEqual(result.projects[0].source_refs, ['one', 'two']);
  const directory = path.join(config.runtimeRoot, 'rejections', input.date);
  const files = await fs.readdir(directory);
  assert.equal(files.length, 1);
  const serialized = await fs.readFile(path.join(directory, files[0]), 'utf8');
  assert.ok(!serialized.includes(token));
  assert.ok(serialized.includes('[REDACTED]'));
  assert.ok(!serialized.includes(input.messages[0].text));
  const rejected = JSON.parse(serialized);
  assert.equal(rejected.error.code, 'INVALID_PROJECT_SCHEMA');
  assert.deepEqual(rejected.candidate.projects[0].source_refs, ['one', 'two']);
});

test('reduction limits the project list to supplied rows and retries invented empty registry rows with exact trusted attribution', async t => {
  const config = await fixture(t), projects = [...registry, { id: 'project-no-material', name: '当天无材料项目', paths: [] }], prompts = [];
  const result = await reduceSummaryRows(config, { date: '2026-05-14', inputHash: 'reduce-attribution' }, projects, [row(['one'])], { invoke: async (_, prompt) => {
    prompts.push(prompt); const data = payload(prompt);
    assert.deepEqual(data.projects, [{ id: 'project-one', name: '项目甲' }]);
    assert.ok(prompt.includes('不能为没有本次摘要的注册项目补空行'));
    if (prompts.length === 1) return { result: { projects: [row(['one']), row(['one'], { project_id: 'project-no-material', project_name: '当天无材料项目', brief: '当天无会话资料。' })] } };
    assert.ok(prompt.includes('"invalid_project_refs":[{"project_id":"project-no-material","session_id":"one","allowed_project_ids":["project-one"]}]'));
    return { result: { projects: [row(['one'])] } };
  } });
  assert.equal(prompts.length, 2); assert.deepEqual(result.projects, [row(['one'])]);
  const files = await fs.readdir(path.join(config.runtimeRoot, 'rejections', '2026-05-14'));
  const rejection = JSON.parse(await fs.readFile(path.join(config.runtimeRoot, 'rejections', '2026-05-14', files[0]), 'utf8'));
  assert.equal(rejection.error.code, 'PROJECT_ATTRIBUTION_CHANGED');
  assert.deepEqual(rejection.error.validation.invalid_project_refs[0].allowed_project_ids, ['project-one']);
});

test('a failed attribution reduction retains successful map caches and a corrected retry invokes only reduction', async t => {
  const config = await fixture(t, { maxPromptBytes: 10000 }), projects = [...registry, { id: 'project-no-material', name: '无材料项目', paths: [] }], input = day([message('one', '甲'.repeat(5000))]);
  let maps = 0, reduces = 0, repaired = false;
  const invoke = async (_, prompt) => {
    const data = payload(prompt);
    if (data.materials) { maps++; return { result: { projects: [row(data.materials.map(item => item.session_id))] } }; }
    reduces++;
    if (!repaired) return { result: { projects: [row(['one']), row(['one'], { project_id: 'project-no-material', project_name: '无材料项目', brief: '当天无会话资料。' })] } };
    return { result: { projects: [row([...new Set(data.summaries.flatMap(item => item.source_refs))])] } };
  };
  await assert.rejects(summarizeDay(config, input, projects, { invoke }), { code: 'PROJECT_ATTRIBUTION_CHANGED' });
  assert.ok(maps > 1); assert.equal(reduces, 3); const originalMaps = maps;
  repaired = true; const result = await summarizeDay(config, input, projects, { invoke });
  assert.equal(maps, originalMaps); assert.ok(reduces > 3); assert.deepEqual(result.projects, [row(['one'])]);
});

const fingerprint = value => createHash('sha256').update(value).digest('hex');

test('review reminders are included in every full map/reduce prompt and lossless source splitting obeys the same byte budget', async t => {
  const notes = '复核 F-K 成果、dedup 验证限制和 J 阶段 local fake 范围；这些提醒不是新事实。';
  const config = await fixture(t, { maxPromptBytes: 10000, summaryCacheNamespace: SUMMARY_REVISION_CACHE_NAMESPACE });
  const input = day([message('first', '甲😀\\\"\n尾'.repeat(1700)), message('second', '二'.repeat(1500))]), calls = [];
  await summarizeDay(config, input, registry, { reviewNotes: notes, invoke: basicInvoker(calls) });
  assert.ok(calls.some(prompt => payload(prompt).summaries));
  assert.ok(calls.every(prompt => prompt.includes(notes) && prompt.includes('不是新事实或完成证据') && Buffer.byteLength(prompt) <= config.maxPromptBytes));
  const materials = calls.map(payload).filter(data => data.materials).flatMap(data => data.materials);
  for (const original of input.messages) assert.equal(materials.filter(item => item.session_id === original.sessionId).map(item => item.text).join(''), original.text);
  const standalone = [];
  await reduceSummaryRows({ ...config, summaryReviewNotes: notes }, input, registry, [row(['first']), row(['second'])], { invoke: basicInvoker(standalone) });
  assert.ok(standalone.length > 0 && standalone.every(prompt => prompt.includes(notes) && Buffer.byteLength(prompt) <= config.maxPromptBytes));
});

test('review reminder survives validation retry and its actual successful prompt SHA binds the revision cache and receipt', async t => {
  const notes = '核实 fake/synthetic/real 限定，提醒没有新增事实。';
  const config = await fixture(t, { maxPromptBytes: 10000, summaryCacheNamespace: SUMMARY_REVISION_CACHE_NAMESPACE });
  const input = day([message('one', '材料一'), message('two', '材料二')]), prompts = [];
  const invoke = async (_, prompt) => {
    prompts.push(prompt);
    const id = randomUUID(), receipt = path.join(config.runtimeRoot, 'receipts', id + '.json');
    await fs.mkdir(path.dirname(receipt), { recursive: true });
    // Offline fixture evidence only; no process or model is started.
    await fs.writeFile(receipt, JSON.stringify({ id, success: true, model: 'gpt-6-luna', reasoning_effort: 'high', prompt_version: PROMPT_VERSION, strategy_version: 'coverage-index-1', prompt_sha256: fingerprint(prompt) }));
    return { result: { projects: [row(['one'], prompts.length === 1 ? { brief: '' } : {})] }, receipt };
  };
  await summarizeDay(config, input, registry, { reviewNotes: notes, invoke });
  assert.equal(prompts.length, 2); assert.ok(prompts.every(prompt => prompt.includes(notes) && Buffer.byteLength(prompt) <= config.maxPromptBytes));
  const directory = path.join(config.runtimeRoot, 'summaries', input.date), files = await fs.readdir(directory);
  assert.equal(files.length, 1);
  const cached = JSON.parse(await fs.readFile(path.join(directory, files[0]), 'utf8'));
  const schemaHash = fingerprint(await fs.readFile(path.join(scriptsRoot, 'schemas', 'summary.schema.json')));
  assert.equal(cached.key, fingerprint(JSON.stringify({ prompt_version: PROMPT_VERSION, strategy_version: 'coverage-index-1', prompt: prompts[0], schemaHash, model: 'gpt-6-luna', reasoning: 'high', inputHash: input.inputHash, cache_namespace: SUMMARY_REVISION_CACHE_NAMESPACE })));
  assert.equal(cached.successful_prompt_sha256, fingerprint(prompts[1]));
  assert.equal(JSON.parse(await fs.readFile(cached.receipt, 'utf8')).prompt_sha256, cached.successful_prompt_sha256);
  assert.equal(cached.cache_namespace, SUMMARY_REVISION_CACHE_NAMESPACE);
  await summarizeDay(config, input, registry, { reviewNotes: notes, invoke });
  assert.equal(prompts.length, 2);
});

test('normal prompt/cache identities remain unchanged while explicit revision namespace and changed reminders invalidate reuse', async t => {
  const config = await fixture(t), input = day([message('one', '真实原材料。')]), calls = [], invoke = basicInvoker(calls);
  await summarizeDay(config, input, registry, { invoke });
  assert.equal(calls.length, 1); assert.ok(!calls[0].includes('来源审查提醒'));
  const directory = path.join(config.runtimeRoot, 'summaries', input.date), normalFile = (await fs.readdir(directory))[0];
  const normal = JSON.parse(await fs.readFile(path.join(directory, normalFile), 'utf8'));
  const schemaHash = fingerprint(await fs.readFile(path.join(scriptsRoot, 'schemas', 'summary.schema.json')));
  assert.equal(normal.key, fingerprint(JSON.stringify({ prompt_version: PROMPT_VERSION, strategy_version: 'coverage-index-1', prompt: calls[0], schemaHash, model: 'gpt-6-luna', reasoning: 'high', inputHash: input.inputHash })));
  assert.ok(!Object.hasOwn(normal, 'cache_namespace'));
  await summarizeDay(config, input, registry, { reviewNotes: '', invoke }); assert.equal(calls.length, 1);
  const revision = { ...config, summaryCacheNamespace: SUMMARY_REVISION_CACHE_NAMESPACE };
  await summarizeDay(revision, input, registry, { invoke }); assert.equal(calls.length, 2);
  assert.equal(calls[0], calls[1]);
  await summarizeDay(revision, input, registry, { invoke }); assert.equal(calls.length, 2);
  await summarizeDay(revision, input, registry, { reviewNotes: '复核成果限定。', invoke }); assert.equal(calls.length, 3);
  await summarizeDay(revision, input, registry, { reviewNotes: '复核成果限定。', invoke }); assert.equal(calls.length, 3);
  await summarizeDay(revision, input, registry, { reviewNotes: '复核另一成果限定。', invoke }); assert.equal(calls.length, 4);
  await summarizeDay(config, input, registry, { invoke }); assert.equal(calls.length, 4);
  assert.equal((await fs.readdir(directory)).length, 4);
});

test('oversized or non-string review reminders fail before invoking the model and are never truncated', async t => {
  const config = await fixture(t, { maxPromptBytes: 4096 }), input = day([message('one', '完整材料。')]);
  let calls = 0;
  const invoke = async () => { calls++; throw new Error('model forbidden'); };
  await assert.rejects(summarizeDay(config, input, registry, { reviewNotes: '必须保留的提醒'.repeat(1000), invoke }), { code: 'SUMMARY_REVIEW_NOTES_EXCEEDS_PROMPT_BUDGET' });
  await assert.rejects(summarizeDay(config, input, registry, { reviewNotes: ['invalid'], invoke }), { code: 'INVALID_SUMMARY_REVIEW_NOTES' });
  await assert.rejects(summarizeDay({ ...config, summaryCacheNamespace: 'unknown' }, input, registry, { invoke }), { code: 'INVALID_SUMMARY_CACHE_NAMESPACE' });
  assert.equal(calls, 0);
});

test('restart reuses completed map chunks and replans incomplete chunks from current input', async t => {
  const controller = new AbortController(), config = await fixture(t, { maxPromptBytes: 10000, signal: controller.signal });
  const input = day([message('first', 'already complete '.repeat(600)), message('second', 'unfinished '.repeat(600))]);
  const all = [], basic = basicInvoker(all); let count = 0;
  await assert.rejects(summarizeDay(config, input, registry, { invoke: async (...args) => {
    if (++count === 2) { controller.abort(); throw Object.assign(new Error('quit'), { code: 'TASK_INTERRUPTED', category: 'cancelled' }); }
    return basic(...args);
  } }), { code: 'TASK_INTERRUPTED' });
  assert.equal(count, 2);
  const resumed = [], fresh = { ...config, signal: new AbortController().signal };
  await summarizeDay(fresh, input, registry, { invoke: basicInvoker(resumed) });
  const maps = resumed.map(payload).filter(value => value.materials);
  assert.ok(maps.length > 0); assert.equal(maps.some(value => JSON.stringify(value.materials) === JSON.stringify(payload(all[0]).materials)), false, 'completed first map is reused');
  const changed = { ...input, inputHash: 'new input', messages: [...input.messages, message('third', 'new facts')] }, replanned = [];
  await summarizeDay(fresh, changed, registry, { invoke: basicInvoker(replanned) });
  assert.ok(replanned.map(payload).filter(value => value.materials).flatMap(value => value.materials).some(value => value.session_id === 'third'));
});
