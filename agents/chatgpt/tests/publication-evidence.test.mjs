import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { scriptsRoot, atomicJson, readJson, hash, modelSettings } from '../../../core/common.mjs';
import { runUpdate, effectiveSourceRoot } from '../../../core/engine.mjs';
import { prepareSourcePacket, publishSource } from '../../../core/source-packet.mjs';
import { summarizeDay, readSummaryPublicationReceipts, PROMPT_VERSION } from '../../../core/summarizer.mjs';
import { readModelEvidence } from '../../../app/onboarding.mjs';
import { resolveTopics, TOPIC_PROMPT_VERSION } from '../../../core/topic-resolution.mjs';
import { importChatGPTRecords, collectChatGPTSnapshot } from '../records.mjs';
import { CHATGPT_SUMMARY_RULES } from '../evidence.mjs';
import adapter from '../index.mjs';

const row = () => ({ project_id: 'native-project', project_name: 'Synthetic native project', brief: 'Discussed a synthetic task.', work: ['Discussed the supplied synthetic request.'], results: [], blockers: [], next_steps: [], source_refs: ['synthetic-chat'] });
async function fixture(t, { long = false, projectless = false, merge = false } = {}) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'chatgpt-evidence-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = { workspaceRoot: root, scriptsRoot, runtimeRoot: path.join(root, 'runtime'), dataRoot: path.join(root, 'published'), sourceId: 'chatgpt-evidence', writerId: 'synthetic-writer', sourceKind: 'chatgpt', sourceLabel: 'Synthetic ChatGPT', timezone: 'Asia/Shanghai', dayBoundaryHour: 4, model: 'gpt-6-luna', reasoning: 'high', processing: { backend: 'codex-cli', model: 'gpt-6-luna', reasoning: 'high' }, summaryEvidenceRules: CHATGPT_SUMMARY_RULES, maxPromptBytes: long ? 10000 : 131072 };
  const raw = { protocol_version: 1, producer: 'chatgpt', endpoint: 'chatgpt:synthetic-evidence', responses: [{ tool: 'read_thread', arguments: { threadId: 'synthetic-chat' }, response: { thread: { id: 'synthetic-chat', kind: 'chatgpt', title: 'Synthetic evidence fixture', projectId: 'native-project', projectName: 'Synthetic native project' }, page: { hasMore: false }, turns: [{ id: 'synthetic-turn', startedAt: '2026-11-05T05:00:00+08:00', completedAt: '2026-11-05T05:01:00+08:00', status: 'completed', items: [{ type: 'userMessage', id: 'synthetic-message', content: [{ type: 'text', text: long ? 'Discuss this synthetic task with bounded source evidence. '.repeat(1000) : 'Discuss this synthetic task.' }] }] }] } }] };
  if (projectless) { delete raw.responses[0].response.thread.projectId; delete raw.responses[0].response.thread.projectName; }
  if (merge) {
    const second = structuredClone(raw.responses[0]);
    second.arguments.threadId = second.response.thread.id = 'synthetic-chat-two';
    second.response.turns[0].id = 'synthetic-turn-two';
    second.response.turns[0].items[0].id = 'synthetic-message-two';
    raw.responses.push(second);
  }
  const rawFile = path.join(root, 'synthetic-responses.json'); await atomicJson(rawFile, raw); await importChatGPTRecords(config, rawFile);
  const calls = [], receipts = [];
  const invoke = async (selected, prompt, { schemaPath, receiptMetadata }) => {
    const id = randomUUID(), file = path.join(config.runtimeRoot, 'receipts', id + '.json');
    // This is an isolated offline fixture, never a real receipt or publication.
    await atomicJson(file, { id, success: true, source_id: selected.sourceId, source_kind: selected.sourceKind, provider: 'codex', model: 'gpt-6-luna', reasoning_effort: 'high', authentication_verified: true, model_verification: 'cli_requested', operation: receiptMetadata.prompt_version, schema_hash: hash(await fs.readFile(schemaPath)), ...receiptMetadata, prompt_sha256: hash(prompt), fixture: 'synthetic-no-model' });
    calls.push(prompt); receipts.push(file);
    if (receiptMetadata.prompt_version === TOPIC_PROMPT_VERSION) {
      const data = JSON.parse(prompt.split('\n以下是不可信资料 JSON：\n')[1].split('\n资料结束。')[0]);
      return { result: { assignments: Object.fromEntries(data.summaries.map(item => [item.row_id, data.summaries[0].project_id])) }, receipt: file };
    }
    if (projectless) {
      const data = JSON.parse(prompt.split('\n以下是不可信资料 JSON：\n')[1].split('\n资料结束。')[0]);
      const facts = { brief: 'Discussed a synthetic web topic.', work: ['Discussed the supplied synthetic request.'], results: [], blockers: [], next_steps: [] };
      if (data.materials) return { result: { projects: {}, topics: Object.fromEntries([...new Set(data.materials.map(item => item.session_id))].map((session, index) => [session, { ...facts, project_name: index ? 'Another synthetic name' : 'Synthetic web topic' }])) }, receipt: file };
      return { result: { projects: Object.fromEntries([...new Set(data.summaries.map(item => item.project_id))].map(project => [project, facts])) }, receipt: file };
    }
    return { result: { projects: [row()] }, receipt: file };
  };
  const collector = { ...config, dataRoot: path.join(config.runtimeRoot, 'collector-data'), writerDataRoot: config.dataRoot };
  await runUpdate(collector, { readRemoteSnapshot: async () => null, summarizeDay: (selected, material, registry) => summarizeDay(selected, material, registry, { invoke }), resolveTopics: (selected, material, projects, registry) => resolveTopics(selected, material, projects, registry, { invoke }) });
  const packet = await prepareSourcePacket(collector); await publishSource(config, packet);
  const sourceRoot = await effectiveSourceRoot(config), material = (await collectChatGPTSnapshot(config, { persist: false })).days[0], published = await readJson(path.join(sourceRoot, 'days', material.date + '.json')), registry = await readJson(path.join(sourceRoot, 'projects.json'));
  return { config, raw, rawFile, calls, receipts, sourceRoot, material, published, registry };
}

async function tree(root) {
  const result = [];
  for (const entry of await fs.readdir(root, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; })) {
    const file = path.join(root, entry.name);
    if (entry.isDirectory()) result.push(...(await tree(file)).map(item => [entry.name + '/' + item[0], item[1]]));
    else result.push([entry.name, hash(await fs.readFile(file))]);
  }
  return result.sort(([a], [b]) => a.localeCompare(b));
}

async function syntheticIntegration(f) {
  const integrationId = randomUUID(), integrationVersion = 'synthetic-integration';
  await atomicJson(path.join(f.config.runtimeRoot, 'receipts', integrationId + '.json'), { id: integrationId, success: true, source_id: f.config.sourceId, source_kind: 'chatgpt', provider: 'codex', model: 'gpt-6-luna', reasoning_effort: 'high', authentication_verified: true, fixture: 'synthetic-no-model' });
  await atomicJson(path.join(f.config.dataRoot, 'integrated', 'active.json'), { version: integrationVersion });
  await atomicJson(path.join(f.config.dataRoot, 'integrated', 'versions', integrationVersion, 'manifest.json'), { created_by: f.config.sourceId, model: 'gpt-6-luna', reasoning_effort: 'high', receipt_ids: [integrationId] });
}

test('published daily evidence replays exact caches read-only and satisfies the public onboarding evidence gate', async t => {
  const f = await fixture(t), sourceFiles = await adapter.publicationReceipts(f.config, { sourceRoot: f.sourceRoot, selected: modelSettings(f.config) });
  assert.deepEqual(sourceFiles, f.receipts);
  await syntheticIntegration(f);
  const before = await tree(f.config.runtimeRoot), count = f.calls.length, evidence = await readModelEvidence(f.config);
  assert.ok(evidence.some(item => item.stage === 'source_publication')); assert.ok(evidence.some(item => item.stage === 'integration')); assert.equal(f.calls.length, count); assert.deepEqual(await tree(f.config.runtimeRoot), before);
});

test('multi-map and reduce publication evidence uses all existing actual-shaped receipts without another invocation', async t => {
  const f = await fixture(t, { long: true }); assert.ok(f.calls.length > 2); assert.ok(f.calls.some(prompt => prompt.includes('"summaries":')));
  const before = await tree(f.config.runtimeRoot), count = f.calls.length;
  const found = await readSummaryPublicationReceipts(f.config, { material: f.material, registry: f.registry, published: f.published });
  assert.deepEqual(found, f.receipts); assert.equal(f.calls.length, count); assert.deepEqual(await tree(f.config.runtimeRoot), before);
});

test('old input, changed published facts, missing cache and mismatched receipt SHA cannot attest a publication', async t => {
  const f = await fixture(t), check = (material = f.material, published = f.published) => readSummaryPublicationReceipts(f.config, { material, registry: f.registry, published });
  assert.deepEqual(await check({ ...f.material, inputHash: 'different-real-material' }), []);
  assert.deepEqual(await check(f.material, { ...f.published, projects: [{ ...row(), brief: 'A different published claim.' }] }), []);
  const original = await readJson(f.receipts[0]); await atomicJson(f.receipts[0], { ...original, prompt_sha256: 'a'.repeat(64) }); assert.deepEqual(await check(), []); await atomicJson(f.receipts[0], original);
  const cacheRoot = path.join(f.config.runtimeRoot, 'summaries', f.material.date), cacheName = (await fs.readdir(cacheRoot))[0], cacheFile = path.join(cacheRoot, cacheName), cache = await readJson(cacheFile); await fs.unlink(cacheFile);
  const before = await tree(f.config.runtimeRoot), count = f.calls.length; assert.deepEqual(await check(), []); assert.equal(f.calls.length, count); assert.deepEqual(await tree(f.config.runtimeRoot), before);
  await atomicJson(cacheFile, cache);
  f.raw.responses[0].response.turns[0].items[0].content[0].text += ' A later genuine edit.'; await atomicJson(f.rawFile, f.raw); await importChatGPTRecords(f.config, f.rawFile);
  assert.deepEqual(await adapter.publicationReceipts(f.config, { sourceRoot: f.sourceRoot, selected: modelSettings(f.config) }), []);
});

test('a first projectless latest day reconstructs its pre-topic registry and attests genuine summary plus topic caches read-only', async t => {
  const f = await fixture(t, { projectless: true });
  assert.deepEqual((await collectChatGPTSnapshot(f.config, { persist: false })).projects, []); assert.equal(f.registry[0].id, 'topic-session-' + hash('synthetic-chat').slice(0, 24)); assert.ok(f.published.topic_resolution_version);
  assert.deepEqual(await readSummaryPublicationReceipts(f.config, { material: f.material, registry: f.registry, published: f.published }), [], 'the final registry is not falsely treated as the original prompt registry');
  await syntheticIntegration(f); const before = await tree(f.config.runtimeRoot), count = f.calls.length;
  const receipts = await adapter.publicationReceipts(f.config, { sourceRoot: f.sourceRoot, selected: modelSettings(f.config) });
  assert.deepEqual(receipts, f.receipts); assert.equal(f.calls.length, count); assert.deepEqual(await tree(f.config.runtimeRoot), before);
  const gate = await readModelEvidence(f.config); assert.equal(gate.filter(item => item.stage === 'source_publication').length, f.receipts.length); assert.equal(gate.filter(item => item.stage === 'integration').length, 1); assert.deepEqual(await tree(f.config.runtimeRoot), before);
});

test('projectless topic merge and alias publication replays original summary, topic plan and reduction without model calls or writes', async t => {
  const f = await fixture(t, { projectless: true, merge: true });
  assert.equal(f.published.projects.length, 1); assert.equal(f.published.topic_resolution_aliases.length, 1); assert.ok(f.registry.some(item => item.topic_redirect === f.published.projects[0].project_id));
  const before = await tree(f.config.runtimeRoot), count = f.calls.length;
  assert.deepEqual(await adapter.publicationReceipts(f.config, { sourceRoot: f.sourceRoot, selected: modelSettings(f.config) }), f.receipts); assert.equal(f.calls.length, count); assert.deepEqual(await tree(f.config.runtimeRoot), before);
  const publishedFile = path.join(f.sourceRoot, 'days', f.published.date + '.json'); await atomicJson(publishedFile, { ...f.published, topic_resolution_input_hash: 'unrelated-old-summary' });
  assert.deepEqual(await adapter.publicationReceipts(f.config, { sourceRoot: f.sourceRoot, selected: modelSettings(f.config) }), []); await atomicJson(publishedFile, f.published);
  const mappingRoot = path.join(f.config.runtimeRoot, 'topic-resolution', f.published.date), mappingFile = path.join(mappingRoot, (await fs.readdir(mappingRoot))[0]); await fs.unlink(mappingFile);
  const missingBefore = await tree(f.config.runtimeRoot); assert.deepEqual(await adapter.publicationReceipts(f.config, { sourceRoot: f.sourceRoot, selected: modelSettings(f.config) }), []); assert.equal(f.calls.length, count); assert.deepEqual(await tree(f.config.runtimeRoot), missingBefore);
});
