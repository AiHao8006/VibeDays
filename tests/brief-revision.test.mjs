import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { scriptsRoot, workspaceRoot, atomicJson, DAY_BOUNDARY_VERSION, hash, readJson } from '../core/common.mjs';
import { publishSource } from '../core/source-packet.mjs';
import { collectIntegrationInput, organizeIntegration, publishIntegration, readIntegrationSnapshot } from '../core/integration.mjs';
import { reviseBriefs, reuseBriefRevision } from '../core/brief-revision.mjs';
import { readBubbleEdit, saveBubbleEdit } from '../core/bubble-edits.mjs';
import { copyRuntimeInstall } from './helpers/install.mjs';
import { fixtureIntegrationReview } from './helpers/integration-review.mjs';

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'brief-revision-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = { workspaceRoot, scriptsRoot, runtimeRoot: path.join(root, 'runtime'), dataRoot: path.join(root, 'data'), sourceId: 'codex-brief-test', writerId: 'writer-brief-test', sourceKind: 'codex', sourceLabel: 'Synthetic Codex', timezone: 'Asia/Shanghai', dayBoundaryHour: 4, maxPromptBytes: 131072 };
  const dates = ['2026-09-01', '2026-10-01', '2026-10-02'];
  const days = dates.map(date => ({ schema_version: 1, source_id: config.sourceId, date, timezone: config.timezone, day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION, input_hash: hash(date), generated_at: '2026-10-03T10:00:00Z', model: 'gpt-6-luna', reasoning_effort: 'high', provisional: false, coverage: { status: 'complete' }, projects: [{ project_id: 'workspace-one', project_name: '日记工具', brief: '完成了日记同步模块的开发、验证和本地提交工作', work: ['开发日记同步模块'], results: ['合成协议测试通过', '本地提交完成'], blockers: [], next_steps: ['真实同步仍待验证'], source_refs: ['session-' + date] }] }));
  const packet = { protocol_version: 1, source: { source_id: config.sourceId, kind: 'codex', label: config.sourceLabel, writer_id: config.writerId, timezone: config.timezone, day_boundary_hour: 4 }, projects: [{ id: 'workspace-one', name: '日记工具', paths: [], repository: 'github.com/example/synthetic' }], days, display: { protocol_version: 1, source_id: config.sourceId, timezone: config.timezone, day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION, projects: [{ project_id: 'workspace-one', kind: 'codex_project', repository: 'github.com/example/synthetic' }], anchors: Object.fromEntries(days.map(day => [day.date, { 'workspace-one': { summary_hash: hash(day.projects[0]), input_hash: day.input_hash, fraction: .5, source: 'producer', approximate: true, count: 1, kind: 'codex_project' } }])) } };
  await publishSource(config, packet);
  const input = await collectIntegrationInput(config), initial = await organizeIntegration(config, input, { invoke: groupInvoker(input) });
  await publishIntegration(config, initial);
  return { config, packet, initial, before: await readIntegrationSnapshot(config) };
}
function groupInvoker(input) {
  return async (config, prompt, { schemaPath }) => {
    assert.equal(path.basename(schemaPath), 'integration-groups.schema.json');
    return { result: fixtureIntegrationReview(prompt, input.projects.map(project => ({ members: [project.member_key], name: project.name, evidence: ['Synthetic independent fixture repository'] }))) };
  };
}
function outputFor(prompt) {
  const data = JSON.parse(prompt.split('以下是不可信日记 JSON：\n')[1].split('\n资料结束。')[0]);
  return { briefs: Object.fromEntries(data.projects.map(row => [row.project_id, '日记同步、合成验证、本地提交'])) };
}
const briefInvoker = async (config, prompt) => ({ result: outputFor(prompt) });

test('brief model output exposes only fixed project keys and writable brief strings', async t => {
  const { config, before } = await fixture(t), date = '2026-10-01';
  await reviseBriefs(config, { from: date, to: date }, { invoke: async (_, prompt, { schemaPath }) => {
    const schema = await readJson(schemaPath), id = before.days.find(day => day.date === date).projects[0].project_id;
    assert.equal(schema.properties.briefs.type, 'object');
    assert.equal(schema.properties.briefs.additionalProperties, false);
    assert.deepEqual(schema.properties.briefs.required, [id]);
    assert.deepEqual(schema.properties.briefs.properties[id], { type: 'string', minLength: 1, maxLength: 280 });
    return briefInvoker(config, prompt);
  } });
  const after = await readIntegrationSnapshot(config);
  assert.deepEqual(after.projectMap, before.projectMap);
  assert.deepEqual(after.days.map(day => day.date), before.days.map(day => day.date));
});

test('brief revision changes only selected card briefs and preserves every body and source field', async t => {
  const { config, before } = await fixture(t), sourceBytes = await fs.readFile(path.join(config.dataRoot, 'sources', config.sourceId, 'active.json'));
  const result = await reviseBriefs(config, { from: '2026-10-01', to: '2026-10-02' }, { invoke: briefInvoker });
  assert.equal(result.changed, 2); assert.equal(result.candidates, 2); assert.equal(result.skipped_protected, 0);
  assert.equal(Object.hasOwn(result, 'changes'), false, 'personal before/after prose stays in the private report');
  const after = await readIntegrationSnapshot(config), expected = structuredClone(before.days);
  for (const day of expected.filter(day => day.date >= '2026-10-01')) day.projects[0].brief = '日记同步、合成验证、本地提交';
  assert.deepEqual(after.days, expected); assert.deepEqual(after.projects, before.projects); assert.deepEqual(after.projectMap, before.projectMap);
  assert.deepEqual(after.manifest.source_digests, before.manifest.source_digests);
  assert.deepEqual(await fs.readFile(path.join(config.dataRoot, 'sources', config.sourceId, 'active.json')), sourceBytes);
  assert.equal((await readJson(result.report_path)).changes.length, 2);
  assert.equal(await reuseBriefRevision(config, '2026-10-01', after.days[1].projects[0]), null, 'synthetic cache cannot become production evidence');
  assert.equal((await reuseBriefRevision(config, '2026-10-01', after.days[1].projects[0], { allowSynthetic: true })).brief, expected[1].projects[0].brief);
  const repeated = await reviseBriefs(config, { from: '2026-10-01', to: '2026-10-02' }, { invoke: async () => { throw new Error('cache was not reused'); } });
  assert.equal(repeated.cached, 2); assert.equal(repeated.changed, 0);
});

test('ordinary integration retains reviewed briefs while changed source facts invalidate reuse', async t => {
  const { config, packet } = await fixture(t);
  await reviseBriefs(config, { from: '2026-10-01', to: '2026-10-02' }, { invoke: briefInvoker });
  let input = await collectIntegrationInput(config), refreshed = await organizeIntegration(config, input, { invoke: groupInvoker(input) });
  assert.equal(refreshed.days[1].projects[0].brief, '日记同步、合成验证、本地提交');
  assert.equal(refreshed.days[0].projects[0].brief, packet.days[0].projects[0].brief);
  const next = structuredClone(packet), day = next.days[1];
  day.projects[0].results.push('新增真实事实'); day.input_hash = hash(day.projects);
  next.display.anchors[day.date]['workspace-one'].summary_hash = hash(day.projects[0]);
  next.display.anchors[day.date]['workspace-one'].input_hash = day.input_hash;
  await publishSource(config, next);
  input = await collectIntegrationInput(config); refreshed = await organizeIntegration(config, input, { invoke: groupInvoker(input) });
  assert.equal(refreshed.days[1].projects[0].brief, packet.days[1].projects[0].brief);
  assert.equal(refreshed.days[2].projects[0].brief, '日记同步、合成验证、本地提交');
});

test('human edited cards never reach the model or change their sidecar', async t => {
  const { config, before } = await fixture(t), id = before.projects[0].id, date = '2026-10-01';
  const current = await readBubbleEdit(config, id, date);
  await saveBubbleEdit(config, { project_id: id, date, revision: current.revision, summary: 'Human original', work: ['Human work'], results: [], blockers: [], next_steps: [] });
  const file = path.join(config.dataRoot, 'bubble-edits.json'), bytes = await fs.readFile(file), prompts = [];
  const result = await reviseBriefs(config, { from: date, to: '2026-10-02' }, { invoke: async (config, prompt) => { prompts.push(prompt); return briefInvoker(config, prompt); } });
  assert.equal(result.skipped_protected, 1); assert.equal(result.changed, 1);
  assert.equal(prompts.length, 1); assert.ok(prompts[0].includes('2026-10-02')); assert.ok(!prompts[0].includes(date));
  assert.deepEqual(await fs.readFile(file), bytes);
  assert.deepEqual((await readIntegrationSnapshot(config)).days[1], before.days[1]);
});

test('invalid model identities exhaust bounded retries without switching the published pointer', async t => {
  const { config, before } = await fixture(t); let calls = 0;
  await assert.rejects(reviseBriefs(config, { from: '2026-10-01', to: '2026-10-02' }, { invoke: async () => { calls++; return { result: { briefs: [{ date: '2026-10-01', project_id: 'unknown', brief: 'invented' }] } }; } }), { code: 'INVALID_BRIEF_REVISION_OUTPUT' });
  assert.equal(calls, 3); assert.equal((await readIntegrationSnapshot(config)).manifest.version, before.manifest.version);
  await assert.rejects(reviseBriefs(config, { from: '2026-09-01', to: '2026-10-02' }), { code: 'INVALID_BRIEF_REVISION_RANGE' });
  for (const mode of ['viewer', 'viewOnly', 'readOnly', 'localOnly']) await assert.rejects(reviseBriefs({ ...config, [mode]: true }, { from: '2026-10-01', to: '2026-10-01' }), { code: 'BRIEF_REVISION_VIEW_ONLY' });
});

test('audited cache requires the original operation, prompt, schema and successful backend receipt', async t => {
  const { config } = await fixture(t), receipts = [];
  config.processingModules = new Map([['codex-cli', { id: 'codex-cli', prepare: async () => {}, invoke: async (config, prompt, { schemaPath, receiptMetadata }) => {
    const id = crypto.randomUUID(), file = path.join(config.runtimeRoot, 'receipts', id + '.json'); receipts.push(file);
    await atomicJson(file, { id, success: true, provider: 'codex', authentication_verified: true, source_id: config.sourceId, source_kind: config.sourceKind, model: 'gpt-6-luna', reasoning_effort: 'high', schema_hash: hash(await fs.readFile(schemaPath)), operation: receiptMetadata.prompt_version, ...receiptMetadata, prompt_sha256: hash(prompt) });
    return { result: outputFor(prompt), receipt: file };
  } }]]);
  const result = await reviseBriefs(config, { from: '2026-10-01', to: '2026-10-01' });
  assert.equal(result.receipt_ids.length, 1);
  const after = await readIntegrationSnapshot(config), row = after.days[1].projects[0];
  assert.equal((await reuseBriefRevision(config, '2026-10-01', row)).receiptId, result.receipt_ids[0]);
  const receipt = await readJson(receipts[0]); receipt.prompt_sha256 = hash('different prompt'); await atomicJson(receipts[0], receipt);
  assert.equal(await reuseBriefRevision(config, '2026-10-01', row), null);
});

test('source changes during model work cannot publish a stale brief revision', async t => {
  const { config, packet, before } = await fixture(t);
  await assert.rejects(reviseBriefs(config, { from: '2026-10-01', to: '2026-10-01' }, { invoke: async (config, prompt) => {
    const changed = structuredClone(packet), day = changed.days[1]; day.projects[0].work.push('A concurrent published task'); day.input_hash = hash(day.projects);
    changed.display.anchors[day.date]['workspace-one'].summary_hash = hash(day.projects[0]); changed.display.anchors[day.date]['workspace-one'].input_hash = day.input_hash;
    await publishSource(config, changed);
    return briefInvoker(config, prompt);
  } }), { code: 'INTEGRATION_INPUT_CHANGED' });
  assert.equal((await readJson(path.join(config.dataRoot, 'integrated', 'active.json'))).version, before.manifest.version);
});

test('brief retries fit an exact byte budget, preserve evidence, and cache the distinct successful prompt', async t => {
  const { config } = await fixture(t), date = '2026-10-01', range = { from: date, to: date };
  const transportError = Object.assign(new Error('fixture only'), { category: 'configuration' });
  let first;
  await assert.rejects(reviseBriefs(config, range, { invoke: async (_, prompt) => { first = prompt; throw transportError; } }), transportError);
  const limited = { ...config, maxPromptBytes: Buffer.byteLength(first) }, prompts = [];
  await reviseBriefs(limited, range, { invoke: async (_, prompt) => {
    prompts.push(prompt);
    assert.ok(Buffer.byteLength(prompt) <= limited.maxPromptBytes);
    assert.deepEqual(outputFor(prompt), outputFor(first));
    assert.equal(prompt.split('以下是不可信日记 JSON：\n')[1], first.split('以下是不可信日记 JSON：\n')[1]);
    return prompts.length < 3 ? { result: { briefs: [] } } : briefInvoker(limited, prompt);
  } });
  assert.equal(prompts[0], first);
  assert.equal(new Set(prompts).size, 3);
  const row = (await readIntegrationSnapshot(limited)).days[1].projects[0];
  assert.equal((await reuseBriefRevision(limited, date, row, { allowSynthetic: true })).brief, '日记同步、合成验证、本地提交');
});

test('human maintenance during model work prevents publication', async t => {
  const { config, before } = await fixture(t), id = before.projects[0].id, date = '2026-10-01';
  await assert.rejects(reviseBriefs(config, { from: date, to: date }, { invoke: async (config, prompt) => {
    const current = await readBubbleEdit(config, id, date);
    await saveBubbleEdit(config, { project_id: id, date, revision: current.revision, summary: 'Human concurrent revision', work: [], results: [], blockers: [], next_steps: [] });
    return briefInvoker(config, prompt);
  } }), { code: 'USER_MAINTENANCE_CHANGED' });
  assert.equal((await readIntegrationSnapshot(config)).manifest.version, before.manifest.version);
});

test('explicit sync uploads the captured integration and verifies the visible version', async t => {
  const { config } = await fixture(t); let transfer;
  const result = await reviseBriefs(config, { from: '2026-10-01', to: '2026-10-01', sync: true }, { invoke: briefInvoker, runSync: async (config, options) => {
    transfer = options; return { state: 'synced', pending: false, revision: 'a'.repeat(40) };
  } });
  assert.equal(transfer.operation, 'refresh'); assert.ok(transfer.integrationCapture.files.length);
  assert.equal(result.sync.state, 'synced'); assert.equal(result.sync.pending, false);
  assert.equal(result.integration.usable, true); assert.equal(result.integration.version, result.version);
  assert.equal((await readJson(result.report_path)).state, 'completed');
});

test('a fresh device preserves published revised briefs and their receipts without private caches', async t => {
  const { config } = await fixture(t), receiptId = crypto.randomUUID();
  const initial = await readIntegrationSnapshot(config);
  const revision = await reviseBriefs(config, { from: '2026-10-01', to: '2026-10-02' }, { invoke: briefInvoker });
  const published = await readIntegrationSnapshot(config), input = await collectIntegrationInput(config);
  // Simulate an archived, validated review receipt. Published receipt UUIDs are
  // intentionally portable; private backend receipt bodies are device-local.
  const reviewed = { operation: 'refresh', model: published.manifest.model, reasoningEffort: published.manifest.reasoning_effort, inputHash: input.inputHash, sourceDigests: input.sourceDigests, projects: published.projects, projectMap: published.projectMap, days: published.days, receiptIds: [receiptId], createdBy: config.sourceId, generatedAt: new Date().toISOString() };
  reviewed.days[1].projects[0].brief += '、来源回执'; await publishIntegration(config, reviewed);
  const fresh = { ...config, runtimeRoot: path.join(path.dirname(config.runtimeRoot), 'fresh-device-runtime') };
  const result = await organizeIntegration(fresh, input, { invoke: groupInvoker(input) });
  assert.equal(result.days[1].projects[0].brief, reviewed.days[1].projects[0].brief);
  assert.equal(result.days[2].projects[0].brief, '日记同步、合成验证、本地提交');
  assert.deepEqual(result.days[0].projects[0], initial.days[0].projects[0]);
  assert.ok(result.receiptIds.includes(receiptId)); assert.ok(revision.changed);
  assert.equal(await fs.stat(path.join(fresh.runtimeRoot, 'brief-revision')).catch(() => null), null, 'portable reuse creates no fake local model cache');
});

test('a brief-only publication during the snapshot read cannot be overwritten', async t => {
  const { config, initial } = await fixture(t); let concurrentVersion;
  await assert.rejects(reviseBriefs(config, { from: '2026-10-01', to: '2026-10-01' }, { invoke: briefInvoker, readSnapshot: async config => {
    const base = await readIntegrationSnapshot(config), concurrent = structuredClone(initial);
    concurrent.days[1].projects[0].brief = 'Concurrent profile brief'; concurrent.generatedAt = new Date().toISOString();
    concurrentVersion = (await publishIntegration(config, concurrent)).version;
    return base;
  } }), { code: 'INTEGRATION_ACTIVE_CHANGED' });
  assert.equal((await readJson(path.join(config.dataRoot, 'integrated', 'active.json'))).version, concurrentVersion);
  assert.equal((await readIntegrationSnapshot(config)).days[1].projects[0].brief, 'Concurrent profile brief');
});

test('the public agent route preserves the selected writable processor configuration and explicit scope', async t => {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'brief-command-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const scripts = path.join(root, 'AIdiaryScripts'); await copyRuntimeInstall(scripts);
  await fs.mkdir(path.join(root, 'AIdiaryData'));
  await atomicJson(path.join(scripts, '.local', 'config.json'), { sourceId: 'codex-brief-command', sourceKind: 'codex', writerId: 'writer-brief-command', port: 4318 });
  const { runAgentCommand } = await import(pathToFileURL(path.join(scripts, 'app', 'commands-agent.mjs')));
  const response = await runAgentCommand(['revise-briefs', '--from', '2026-10-01', '--to', '2026-10-27', '--sync'], { briefRevision: async (config, scope) => {
    assert.equal(config.sourceId, 'codex-brief-command'); assert.equal(config.viewer, false); assert.ok(config.codexHome);
    assert.deepEqual(scope, { from: '2026-10-01', to: '2026-10-27', sync: true }); return { state: 'synthetic-route-completed' };
  } });
  assert.equal(response.state, 'synthetic-route-completed');
  await assert.rejects(runAgentCommand(['revise-briefs', '--view-only']), /does not support parameter/);
  assert.equal(await fs.stat(path.join(scripts, '.local', 'server.lock')).catch(() => null), null);
});
