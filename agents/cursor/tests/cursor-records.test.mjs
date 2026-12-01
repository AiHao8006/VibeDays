import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { scriptsRoot, workspaceRoot, atomicJson, readJson } from '../../../core/common.mjs';
import { importCursorRecords, readCursorSnapshot, prepareCursorPacket, withCursorLock, getCursorStatus, importCursorResult } from '../records.mjs';
import { publishSource, publishedSourceInputHash } from '../../../core/source-packet.mjs';
import { readTimeline } from '../../../core/timeline.mjs';
import { PROMPT_VERSION, SUMMARY_VERSION, summaryIdentity } from '../../../core/summarizer.mjs';
import { fixtureSummaryModelResult } from '../../../tests/helpers/summary-model-result.mjs';

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'cursor-records-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { workspaceRoot, scriptsRoot, runtimeRoot: path.join(root, 'runtime'), dataRoot: path.join(root, 'data'), sourceId: 'cursor-records-test', writerId: 'writer-cursor-records', sourceKind: 'cursor', sourceLabel: 'Cursor 合成测试', timezone: 'Asia/Shanghai', dayBoundaryHour: 4, model: 'grok-4.7', reasoning: 'low', grokBackend: 'external', maxPromptBytes: 131072 };
}
const message = (id, timestamp, extra = {}) => ({ id, session_id: 'test-session', timestamp, role: 'user', text: '合成测试：讨论整理流程，未声称实际成果。', project: { key: 'test-project', name: '合成测试项目' }, ...extra });
async function exported(config, messages, { jsonl = false } = {}) {
  const file = path.join(config.runtimeRoot, 'test-export.json');
  const metadata = { schema_version: 1, provenance: { producer: 'cursor', export_method: 'synthetic-test-fixture', exported_at: '2026-10-12T12:00:00+08:00', coverage: 'complete' } };
  await fs.mkdir(config.runtimeRoot, { recursive: true });
  if (jsonl) await fs.writeFile(file, [JSON.stringify(metadata), ...messages.map(item => JSON.stringify(item))].join('\n'));
  else await atomicJson(file, { ...metadata, messages });
  return file;
}
function summaries(day) {
  return { projects: [...new Map(day.messages.map(item => [item.projectId, item])).values()].map(item => ({ project_id: item.projectId, project_name: item.projectName, brief: '合成测试：讨论整理流程。', work: ['讨论流程'], results: [], blockers: [], next_steps: [], source_refs: [...new Set(day.messages.filter(row => row.projectId === item.projectId).map(row => row.sessionId))] })), receipts: [] };
}
function promptOutput(prompt, schema) {
  const data = JSON.parse(prompt.split('\n以下是不可信资料 JSON：\n')[1].split('\n资料结束。')[0]);
  const output = summaries({ messages: data.materials.map(item => ({ projectId: item.project_id, projectName: item.project_name, sessionId: item.session_id })) });
  delete output.receipts; return schema ? fixtureSummaryModelResult(output.projects, schema) : output;
}

test('Composer Cursor records import v2 results, publish standard model facts and reuse unchanged days', async t => {
  const config = { ...await fixture(t), processing: { backend: 'agent-session', model: 'composer-2.5', reasoning: 'default', fast: false } };
  t.mock.method(globalThis, 'fetch', async () => assert.fail('No model API is authorized by this synthetic session test.'));
  await importCursorRecords(config, await exported(config, [message('composer-message', '2026-10-12T10:00:00Z')]));
  let pending;
  await assert.rejects(prepareCursorPacket(config), error => { pending = error; return error.code === 'AGENT_SESSION_REQUIRED'; });
  const request = await readJson(pending.requestPath);
  assert.equal(request.protocol_version, 2); assert.equal(request.fast, false);
  const output = promptOutput(request.input_prompt, request.schema), incoming = path.join(config.runtimeRoot, 'incoming-composer.json');
  const result = { protocol_version: 2, fast: false, source_id: config.sourceId, operation: request.operation, model: request.model, reasoning_effort: request.reasoning_effort, prompt_hash: request.prompt_hash, schema_hash: request.schema_hash, provenance: { kind: 'agent_session', producer: 'cursor', generated_at: '2026-11-09T08:00:00Z' }, output };
  for (const delta of [{ fast: true }, { fast: undefined }, { protocol_version: 1 }, { model: 'grok-4.7' }]) {
    await atomicJson(incoming, { ...result, ...delta });
    await assert.rejects(importCursorResult(config, incoming), { code: 'INVALID_GROK_EXTERNAL_RESULT' });
  }
  await atomicJson(incoming, result); await importCursorResult(config, incoming);
  const packet = await prepareCursorPacket(config);
  assert.equal(packet.days[0].model, 'composer-2.5'); assert.equal(packet.days[0].reasoning_effort, 'default');
  assert.equal(packet.days[0].coverage.summary_provenance.provider, 'agent_session');
  assert.equal(packet.days[0].coverage.summary_provenance.authentication_verified, false);
  const schemaReceipt = await readJson(path.join(config.runtimeRoot, 'receipts', packet.days[0].coverage.summary_provenance.receipt_ids[0] + '.json'));
  assert.equal(schemaReceipt.schema_hash, request.schema_hash, 'receipt binds the exact generated authored-facts schema');
  assert.notEqual(schemaReceipt.schema_hash, packet.days[0].schema_hash, 'published fact format remains independent of its model request schema');
  await publishSource(config, packet);
  const repeated = await prepareCursorPacket(config);
  assert.deepEqual(repeated.days, packet.days); assert.equal((await fs.readdir(path.join(config.runtimeRoot, 'receipts'))).length, 1);
  const status = await getCursorStatus(config); assert.equal(status.model, 'composer-2.5'); assert.equal(status.fast, false);
});
function mockLunaCli(t) {
  const calls = [];
  t.mock.method(childProcess, 'spawn', (_file, args, options) => {
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough(); child.kill = () => {};
    if (args.includes('--help') || args.includes('features')) queueMicrotask(() => {
      child.stdout.write(args.includes('--help') ? '--no-daemon --ephemeral --ignore-user-config --ignore-rules --output-schema --json --sandbox' : 'shell_tool stable true\n'); child.emit('close', 0);
    });
    else {
      let prompt = ''; child.stdin.on('data', value => { prompt += value; });
      child.stdin.on('finish', async () => {
        calls.push({ prompt, args, options });
        const schema = await readJson(args[args.indexOf('--output-schema') + 1]);
        child.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(promptOutput(prompt, schema)) } }) + '\n');
        child.emit('close', 0);
      });
    }
    return child;
  });
  syncBuiltinESMExports(); t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); }); return calls;
}
async function fixtureGrokPacket(config) {
  for (let attempt = 0; attempt < 20; attempt++) {
    try { return await withCursorLock(config, () => prepareCursorPacket(config)); }
    catch (error) {
      if (error.code !== 'GROK_EXTERNAL_REQUIRED') throw error;
      const request = await readJson(error.requestPath);
      await atomicJson(error.resultPath, { protocol_version: 1, source_id: config.sourceId, operation: request.operation, model: 'grok-4.7', reasoning_effort: 'low', prompt_hash: request.prompt_hash, schema_hash: request.schema_hash, provenance: { kind: 'cursor_external', producer: 'cursor', generated_at: '2026-10-12T12:00:00+08:00' }, output: promptOutput(request.input_prompt, request.schema) });
    }
  }
  throw new Error('fixture unexpectedly requested too many summaries');
}

test('explicit agent-session Cursor processing overrides legacy api and validates matching producer receipts', async t => {
  const config = await fixture(t);
  config.processing = { backend: 'agent-session', model: 'grok-4.7', reasoning: 'low' };
  config.grokBackend = 'api';
  await importCursorRecords(config, await exported(config, [message('explicit', '2026-10-12T10:00:00+08:00')]));
  let packet;
  for (let attempt = 0; attempt < 20 && !packet; attempt++) {
    try { packet = await withCursorLock(config, () => prepareCursorPacket(config)); }
    catch (error) {
      if (error.code !== 'AGENT_SESSION_REQUIRED') throw error;
      const status = await getCursorStatus(config);
      assert.equal(status.backend, 'agent-session');
      const request = await readJson(error.requestPath), file = path.join(config.runtimeRoot, 'explicit-result.json');
      assert.equal(request.execution_backend, 'agent-session');
      const result = { protocol_version: 1, source_id: config.sourceId, operation: request.operation, model: 'grok-4.7', reasoning_effort: 'low', prompt_hash: request.prompt_hash, schema_hash: request.schema_hash, provenance: { kind: 'agent_session', producer: 'cursor', generated_at: '2026-10-12T12:00:00+08:00' }, output: promptOutput(request.input_prompt, request.schema) };
      await atomicJson(file, { ...result, provenance: { ...result.provenance, kind: 'cursor_external' } });
      await assert.rejects(importCursorResult(config, file), { code: 'INVALID_GROK_EXTERNAL_RESULT' });
      await atomicJson(file, result);
      await importCursorResult(config, file, { requestHash: request.prompt_hash });
    }
  }
  assert.ok(packet, 'the external session finishes without an API call');
  assert.equal(packet.days[0].coverage.summary_provenance.provider, 'agent_session');
  assert.equal(packet.days[0].coverage.summary_provenance.authentication_verified, false);
  const receipt = await readJson(path.join(config.runtimeRoot, 'receipts', packet.days[0].coverage.summary_provenance.receipt_ids[0] + '.json'));
  assert.equal(receipt.provider, 'agent_session');
  assert.equal(receipt.source_kind, 'cursor');
  assert.deepEqual(await withCursorLock(config, () => prepareCursorPacket(config)), packet);
});

test('raw record and model-result input paths cannot enter a public scripts directory', async t => {
  const config = await fixture(t), publicFile = path.join(scriptsRoot, 'private-cursor-export.json');
  await assert.rejects(importCursorRecords(config, publicFile), { code: 'CURSOR_PRIVATE_INPUT_REQUIRED' });
  await assert.rejects(importCursorResult(config, publicFile), { code: 'CURSOR_PRIVATE_INPUT_REQUIRED' });
});

test('genuine-export protocol deduplicates JSONL, owns stable IDs and splits exactly at Shanghai 04:00', async t => {
  const config = await fixture(t);
  const file = await exported(config, [message('before', '2026-10-12T03:59:59+08:00'), message('after', '2026-10-12T04:00:00+08:00')], { jsonl: true });
  assert.equal((await importCursorRecords(config, file)).imported, 2);
  assert.equal((await importCursorRecords(config, file)).imported, 0);
  let calls = 0;
  const packet = await withCursorLock(config, () => prepareCursorPacket(config, { summarize: async (_, day) => { calls++; return summaries(day); } }));
  assert.deepEqual(packet.days.map(day => day.date), ['2026-10-11', '2026-10-12']);
  assert.equal(calls, 2);
  assert.ok(packet.projects[0].id.startsWith('cursor-project-'));
  for (const day of packet.days) {
    assert.equal(day.coverage.status, 'partial');
    assert.equal(day.model, 'grok-4.7');
    assert.equal(day.reasoning_effort, 'low');
    const anchor = packet.display.anchors[day.date][packet.projects[0].id];
    assert.equal(anchor.source, 'message'); assert.equal(anchor.count, 1); assert.equal(anchor.approximate, false);
  }
  await withCursorLock(config, () => prepareCursorPacket(config, { summarize: async (_, day) => { calls++; return summaries(day); } }));
  assert.equal(calls, 2);
  const publication = await publishSource(config, packet, { expectedInputHash: null });
  assert.equal(publication.changed, true);
  const publicText = JSON.stringify(packet);
  assert.ok(!publicText.includes('合成测试：讨论整理流程，未声称实际成果。'));
  assert.ok(!publicText.includes('"messages"'));
  const timeline = await readTimeline(config, { from: '2026-10-11', to: '2026-10-12' });
  assert.equal(timeline.days.length, 2);
});

test('missing timezone, impossible dates, tool output and hidden reasoning are rejected without modifying checkpoint', async t => {
  const config = await fixture(t);
  const invalid = [message('bad', '2026-10-12T12:00:00'), message('bad', '2026-02-30T12:00:00+08:00'), message('bad', '2026-10-12T24:00:00+08:00'), message('bad', '2026-10-12T12:00:00+08:00', { role: 'tool' }), message('bad', '2026-10-12T12:00:00+08:00', { reasoning: 'private' })];
  for (const row of invalid) await assert.rejects(importCursorRecords(config, await exported(config, [row])), { code: 'INVALID_CURSOR_MESSAGE' });
  await assert.rejects(readCursorSnapshot(config), { code: 'CURSOR_EXPORT_REQUIRED' });
});

test('duplicate message or project identity conflicts preserve original bytes; credentials are redacted only in model material', async t => {
  const config = await fixture(t), original = message('one', '2026-10-12T10:00:00+08:00', { text: '合成测试 xai-' + 'a'.repeat(24) });
  await importCursorRecords(config, await exported(config, [original]));
  const file = path.join(config.runtimeRoot, 'cursor-inbox', 'records.json'), bytes = await fs.readFile(file);
  assert.ok(!(await readCursorSnapshot(config)).messages[0].text.includes('xai-'));
  await assert.rejects(importCursorRecords(config, await exported(config, [{ ...original, text: '不同原文' }])), { code: 'CURSOR_MESSAGE_CONFLICT' });
  assert.deepEqual(await fs.readFile(file), bytes);
  await assert.rejects(importCursorRecords(config, await exported(config, [message('two', original.timestamp, { project: { key: 'test-project', name: '意外更名' } })])), { code: 'CURSOR_PROJECT_CONFLICT' });
  assert.deepEqual(await fs.readFile(file), bytes);
});

test('Cursor rejects linked inboxes and overlapping record writers before touching evidence', async t => {
  const config = await fixture(t), file = await exported(config, [message('one', '2026-10-12T10:00:00+08:00')]);
  await withCursorLock(config, async () => assert.rejects(importCursorRecords(config, file), { code: 'LOCKED' }));
  const target = path.join(path.dirname(config.runtimeRoot), 'linked-target');
  await fs.mkdir(target);
  await fs.symlink(target, path.join(config.runtimeRoot, 'cursor-inbox'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(importCursorRecords(config, file), { code: 'SOURCE_SYMLINK' });
  assert.deepEqual(await fs.readdir(target), []);
});

test('inherited record import verifies the exact current-process collector lock instead of bypassing ownership', async t => {
  const config = await fixture(t), file = await exported(config, [message('one', '2026-10-12T10:00:00+08:00')]);
  for (const heldLock of [true, {}, { pid: process.pid, instanceId: crypto.randomUUID() }]) await assert.rejects(importCursorRecords(config, file, { heldLock }), { code: 'CURSOR_LOCK_NOT_OWNED' });
  let released;
  await withCursorLock(config, async lock => {
    released = lock;
    assert.equal(lock.pid, process.pid); assert.equal((await readJson(path.join(config.runtimeRoot, 'collector.lock'))).instanceId, lock.instanceId);
    for (const heldLock of [{ ...lock, pid: process.pid + 1 }, { ...lock, instanceId: crypto.randomUUID() }]) await assert.rejects(importCursorRecords(config, file, { heldLock }), { code: 'CURSOR_LOCK_NOT_OWNED' });
    assert.equal((await importCursorRecords(config, file, { heldLock: lock })).imported, 1);
    assert.equal((await readJson(path.join(config.runtimeRoot, 'collector.lock'))).instanceId, lock.instanceId);
  });
  await assert.rejects(importCursorRecords(config, file, { heldLock: released }), { code: 'CURSOR_LOCK_NOT_OWNED' });
  assert.equal((await readCursorSnapshot(config)).messages.length, 1);
});

test('incomplete summary coverage cannot be published; completed dates are cached across a later failure', async t => {
  const config = await fixture(t);
  await importCursorRecords(config, await exported(config, [message('one', '2026-10-11T10:00:00+08:00'), message('two', '2026-10-12T10:00:00+08:00')]));
  const calls = []; let fail = true;
  const summarize = async (_, day) => { calls.push(day.date); if (fail && day.date === '2026-10-12') throw new Error('synthetic failure'); return summaries(day); };
  await assert.rejects(withCursorLock(config, () => prepareCursorPacket(config, { summarize })), /synthetic failure/);
  assert.equal(await publishedSourceInputHash(config), null);
  fail = false;
  await withCursorLock(config, () => prepareCursorPacket(config, { summarize }));
  assert.deepEqual(calls, ['2026-10-11', '2026-10-12', '2026-10-12']);
  const config2 = await fixture(t);
  await importCursorRecords(config2, await exported(config2, [message('one', '2026-10-12T10:00:00+08:00')]));
  await assert.rejects(withCursorLock(config2, () => prepareCursorPacket(config2, { summarize: async () => ({ projects: [], receipts: [] }) })), error => /COVERAGE|SOURCE|PROJECT/.test(error.code));
  assert.equal(await publishedSourceInputHash(config2), null);
});

test('only changed dates are summarized again and a corrupted day cache never changes claimed model metadata', async t => {
  const config = await fixture(t), calls = [];
  const summarize = async (_, day) => { calls.push(day.date); return summaries(day); };
  await importCursorRecords(config, await exported(config, [message('one', '2026-10-11T10:00:00+08:00'), message('two', '2026-10-12T10:00:00+08:00')]));
  await withCursorLock(config, () => prepareCursorPacket(config, { summarize }));
  await importCursorRecords(config, await exported(config, [message('three', '2026-10-12T11:00:00+08:00')]));
  const prepared = await withCursorLock(config, () => prepareCursorPacket(config, { summarize }));
  assert.deepEqual(calls, ['2026-10-11', '2026-10-12', '2026-10-12']);
  const cacheRoot = path.join(config.runtimeRoot, 'cursor-inbox', 'summaries');
  for (const name of await fs.readdir(cacheRoot)) {
    const saved = await readJson(path.join(cacheRoot, name));
    if (saved.day.date === '2026-10-11') { saved.day.model = 'gpt-6-luna'; await atomicJson(path.join(cacheRoot, name), saved); }
  }
  const corrected = await withCursorLock(config, () => prepareCursorPacket(config, { summarize }));
  assert.equal(calls.at(-1), '2026-10-11'); assert.equal(calls.length, 4);
  assert.ok(corrected.days.every(day => day.model === 'grok-4.7' && day.reasoning_effort === 'low'));
  assert.equal(corrected.days[1].input_hash, prepared.days[1].input_hash);
});

test('external Grok results resume strict source-bound requests with partial attested provenance and invalidate old pending work on import', async t => {
  const config = await fixture(t);
  await importCursorRecords(config, await exported(config, [message('one', '2026-10-12T10:00:00+08:00')]));
  await assert.rejects(withCursorLock(config, () => prepareCursorPacket(config)), { code: 'GROK_EXTERNAL_REQUIRED' });
  const status = await getCursorStatus(config);
  assert.equal(status.state, 'awaiting_grok'); assert.equal(status.pending_requests.length, 1);
  const pending = status.pending_requests[0], request = await readJson(pending.request_path), snapshot = await readCursorSnapshot(config);
  const output = fixtureSummaryModelResult(summaries({ messages: snapshot.messages }).projects, request.schema);
  const result = { protocol_version: 1, source_id: config.sourceId, operation: request.operation, model: 'grok-4.7', reasoning_effort: 'low', prompt_hash: request.prompt_hash, schema_hash: request.schema_hash, provenance: { kind: 'cursor_external', producer: 'cursor', generated_at: '2026-10-12T12:00:00+08:00' }, output };
  const resultFile = path.join(config.runtimeRoot, 'external-test-result.json');
  await atomicJson(resultFile, { ...result, source_id: 'cursor-different' });
  await assert.rejects(importCursorResult(config, resultFile), { code: 'INVALID_GROK_EXTERNAL_RESULT' });
  await atomicJson(resultFile, result); await importCursorResult(config, resultFile, { requestHash: request.prompt_hash });
  const packet = await withCursorLock(config, () => prepareCursorPacket(config));
  assert.equal(request.operation, PROMPT_VERSION);
  assert.equal(packet.days[0].summary_version, SUMMARY_VERSION);
  assert.equal(packet.days[0].coverage.status, 'partial');
  assert.equal(packet.days[0].coverage.summary_provenance.provider, 'cursor_external');
  assert.equal(packet.days[0].coverage.summary_provenance.authentication_verified, false);
  assert.ok(packet.days[0].coverage.summary_provenance.receipt_ids.length);
  const receipt = await readJson(path.join(config.runtimeRoot, 'receipts', packet.days[0].coverage.summary_provenance.receipt_ids[0] + '.json'));
  assert.equal(receipt.operation, PROMPT_VERSION); assert.equal(receipt.prompt_version, PROMPT_VERSION);
  assert.equal((await getCursorStatus(config)).pending_requests.length, 0);
  await importCursorRecords(config, await exported(config, [message('two', '2026-10-12T11:00:00+08:00')]));
  await assert.rejects(withCursorLock(config, () => prepareCursorPacket(config)), { code: 'GROK_EXTERNAL_REQUIRED' });
  const changed = await getCursorStatus(config); assert.notEqual(changed.pending_requests[0].prompt_hash, request.prompt_hash);
  await importCursorRecords(config, await exported(config, [message('three', '2026-10-12T11:01:00+08:00')]));
  assert.equal((await getCursorStatus(config)).pending_requests.length, 0);
});

test('Cursor private summary caches require the current prompt receipt while published fact identity remains compatible', async t => {
  const config = await fixture(t);
  await importCursorRecords(config, await exported(config, [message('one', '2026-10-12T10:00:00+08:00')]));
  const identity = await summaryIdentity(config); let version = SUMMARY_VERSION, calls = 0;
  const summarize = async (_, day) => {
    calls++; const id = crypto.randomUUID(), receipt = path.join(config.runtimeRoot, 'receipts', id + '.json');
    await atomicJson(receipt, { id, success: true, source_id: config.sourceId, operation: version, prompt_version: version, model: 'grok-4.7', reasoning_effort: 'low', provider: 'cursor_external', authentication_verified: false, schema_hash: identity.schema_hash, prompt_sha256: 'a'.repeat(64), strategy_version: 'coverage-index-1' });
    return { ...summaries(day), receipts: [receipt] };
  };
  await assert.rejects(withCursorLock(config, () => prepareCursorPacket(config, { summarize })), { code: 'CURSOR_SUMMARY_RECEIPT_INVALID' });
  version = PROMPT_VERSION;
  const prepared = await withCursorLock(config, () => prepareCursorPacket(config, { summarize }));
  assert.equal(prepared.days[0].summary_version, SUMMARY_VERSION);
  assert.equal(calls, 2);
  assert.deepEqual(await withCursorLock(config, () => prepareCursorPacket({ ...config, uiLanguage: 'en' }, { summarize })), prepared);
  assert.equal(calls, 2);
  const receiptFile = path.join(config.runtimeRoot, 'receipts', prepared.days[0].coverage.summary_provenance.receipt_ids[0] + '.json');
  await atomicJson(receiptFile, { ...await readJson(receiptFile), prompt_version: SUMMARY_VERSION });
  version = SUMMARY_VERSION;
  await assert.rejects(withCursorLock(config, () => prepareCursorPacket(config, { summarize })), { code: 'CURSOR_SUMMARY_RECEIPT_INVALID' });
  assert.equal(calls, 3, 'a stale prompt receipt cannot make the whole-day cache reusable');
  version = PROMPT_VERSION;
  const recovered = await withCursorLock(config, () => prepareCursorPacket(config, { summarize }));
  assert.equal(calls, 4); assert.equal(recovered.days[0].summary_version, SUMMARY_VERSION);
});

test('Luna takeover preserves eight published Grok days exactly and lazily processes only new or changed Cursor material', async t => {
  const config = await fixture(t), records = Array.from({ length: 8 }, (_, index) => message('history-' + index, `2026-10-${String(index + 4).padStart(2, '0')}T10:00:00+08:00`));
  await importCursorRecords(config, await exported(config, records));
  const grok = await fixtureGrokPacket(config); await publishSource(config, grok);
  const original = grok.days.map(day => JSON.stringify(day));
  const luna = { ...config, processingBackend: 'codex-luna', model: 'gpt-6-luna', reasoning: 'high', isolatedCodexHome: path.join(config.runtimeRoot, 'codex-home'), codexExe: process.execPath, codexHome: path.join(config.runtimeRoot, 'source-codex-login') };
  const pendingFile = path.join(config.runtimeRoot, 'grok-external', 'pending.json');
  await fs.writeFile(pendingFile, 'invalid obsolete Grok pointer must not be read by Luna');
  const unchanged = await withCursorLock(luna, () => prepareCursorPacket(luna));
  assert.deepEqual(unchanged.days.map(day => JSON.stringify(day)), original);
  assert.equal(await fs.stat(luna.isolatedCodexHome).catch(() => null), null, 'no new material requires neither login preparation nor a model');
  const status = await getCursorStatus(luna); assert.equal(status.model, 'gpt-6-luna'); assert.equal(status.reasoning_effort, 'high'); assert.equal(status.backend, 'codex-luna'); assert.equal(status.state, 'ready'); assert.deepEqual(status.pending_requests, []);
  await importCursorRecords(luna, await exported(luna, [message('new-one', '2026-10-12T10:00:00+08:00')]));
  await fs.mkdir(luna.codexHome, { recursive: true }); await atomicJson(path.join(luna.codexHome, 'auth.json'), { auth_mode: 'chatgpt', tokens: { access_token: 'synthetic-private-cli-fixture-token' } });
  const authBefore = await fs.readFile(path.join(luna.codexHome, 'auth.json')), calls = mockLunaCli(t);
  const added = await withCursorLock(luna, () => prepareCursorPacket(luna));
  assert.equal(calls.length, 1); assert.equal(added.source.kind, 'cursor'); assert.deepEqual(added.days.slice(0, 8).map(day => JSON.stringify(day)), original);
  const last = added.days.at(-1); assert.equal(last.model, 'gpt-6-luna'); assert.equal(last.reasoning_effort, 'high'); assert.equal(last.coverage.status, 'partial');
  assert.equal(last.coverage.summary_provenance.provider, 'codex_cli'); assert.equal(last.coverage.summary_provenance.verification, 'cli_response'); assert.equal(last.coverage.summary_provenance.model_verification, 'cli_requested');
  const receipt = await readJson(path.join(luna.runtimeRoot, 'receipts', last.coverage.summary_provenance.receipt_ids[0] + '.json'));
  assert.equal(last.summary_version, SUMMARY_VERSION); assert.equal(receipt.operation, PROMPT_VERSION); assert.equal(receipt.prompt_version, PROMPT_VERSION);
  assert.equal(receipt.source_id, luna.sourceId); assert.equal(receipt.source_kind, 'cursor'); assert.equal(receipt.authentication_verified, true); assert.equal(receipt.model_verification, 'cli_requested');
  assert.equal(calls[0].options.env.CODEX_HOME, luna.isolatedCodexHome); assert.equal(calls[0].options.cwd, luna.runtimeRoot);
  await publishSource(luna, added);
  await importCursorRecords(luna, await exported(luna, [message('new-two', '2026-10-12T11:00:00+08:00')]));
  const changed = await withCursorLock(luna, () => prepareCursorPacket(luna));
  assert.equal(calls.length, 2); assert.notEqual(changed.days.at(-1).input_hash, last.input_hash); assert.deepEqual(changed.days.slice(0, 8).map(day => JSON.stringify(day)), original);
  const damaged = path.join(luna.runtimeRoot, 'receipts', changed.days.at(-1).coverage.summary_provenance.receipt_ids[0] + '.json');
  await atomicJson(damaged, { ...await readJson(damaged), source_kind: 'codex' });
  const recomputed = await withCursorLock(luna, () => prepareCursorPacket(luna)); assert.equal(calls.length, 3); assert.notDeepEqual(recomputed.days.at(-1).coverage.summary_provenance.receipt_ids, changed.days.at(-1).coverage.summary_provenance.receipt_ids);
  assert.deepEqual(recomputed.days.slice(0, 8).map(day => JSON.stringify(day)), original); assert.deepEqual(await fs.readFile(path.join(luna.codexHome, 'auth.json')), authBefore);
  const schemaReceiptFile = path.join(luna.runtimeRoot, 'receipts', recomputed.days.at(-1).coverage.summary_provenance.receipt_ids[0] + '.json');
  await atomicJson(schemaReceiptFile, { ...await readJson(schemaReceiptFile), schema_hash: 'f'.repeat(64) });
  const schemaRecovered = await withCursorLock(luna, () => prepareCursorPacket(luna));
  assert.equal(calls.length, 4, 'an unrelated dynamic schema hash cannot satisfy the current-input stage proof');
  assert.notDeepEqual(schemaRecovered.days.at(-1).coverage.summary_provenance.receipt_ids, recomputed.days.at(-1).coverage.summary_provenance.receipt_ids);
  assert.deepEqual(schemaRecovered.days.slice(0, 8).map(day => JSON.stringify(day)), original);
  assert.equal(await fs.readFile(pendingFile, 'utf8'), 'invalid obsolete Grok pointer must not be read by Luna');
});

test('an unchanged published Cursor day leaves provisional at the next 04:00 boundary without models or historical changes', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-12T10:00:00+08:00') });
  t.after(() => t.mock.timers.reset());
  const config = await fixture(t), records = Array.from({ length: 9 }, (_, index) => message('day-' + index, `2026-10-${String(index + 4).padStart(2, '0')}T10:00:00+08:00`));
  await importCursorRecords(config, await exported(config, records));
  const initial = await withCursorLock(config, () => prepareCursorPacket(config, { summarize: async (_, day) => summaries(day) }));
  await publishSource(config, initial); assert.equal(initial.days.at(-1).provisional, true);
  const history = initial.days.slice(0, 8).map(day => JSON.stringify(day)), current = structuredClone(initial.days.at(-1));
  let models = 0;
  t.mock.method(childProcess, 'spawn', () => { models++; throw new Error('unchanged data must never launch a model'); });
  syncBuiltinESMExports(); t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const luna = { ...config, processingBackend: 'codex-luna', model: 'gpt-6-luna', reasoning: 'high' };
  t.mock.timers.setTime(Date.parse('2026-10-13T03:59:59+08:00'));
  const before = await withCursorLock(luna, () => prepareCursorPacket(luna));
  assert.deepEqual(before.days.at(-1), current);
  t.mock.timers.setTime(Date.parse('2026-10-13T04:00:00+08:00'));
  const after = await withCursorLock(luna, () => prepareCursorPacket(luna));
  assert.equal(models, 0); assert.equal(after.days.at(-1).provisional, false);
  assert.deepEqual(after.days.at(-1), { ...current, provisional: false }); assert.deepEqual(after.days.slice(0, 8).map(day => JSON.stringify(day)), history);
});
