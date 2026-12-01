import { copyRuntimeInstall } from './helpers/install.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { acquireLock, atomicJson, DAY_BOUNDARY_VERSION, hash, readJson, scriptsRoot, workspaceRoot } from '../core/common.mjs';
import { publishSource, validatePublishedTree } from '../core/source-packet.mjs';
import { importCursorRecords, readCursorSnapshot } from '../agents/cursor/records.mjs';
import { addPacketUserMessageCounts, backfillUserMessageCounts, loadUserCountMaterials, updateUserMessageCounts } from '../core/user-count-backfill.mjs';
import { readUserMessageCount } from '../core/user-message-counts.mjs';

async function fixture(t, kind = 'codex-local') {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const runtimeRoot = await fs.mkdtemp(path.join(parent, 'user-counts-'));
  t.after(() => fs.rm(runtimeRoot, { recursive: true, force: true }));
  return { workspaceRoot, scriptsRoot, runtimeRoot, dataRoot: path.join(runtimeRoot, 'data'), sourceId: kind.startsWith('cursor') ? 'cursor-count-test' : 'codex-count-test', sourceKind: kind, writerId: 'writer-count-test', sourceLabel: 'Count test', timezone: 'Asia/Shanghai', dayBoundaryHour: 4 };
}
function packet(config, projectId, messages, inputHash) {
  const row = { project_id: projectId, project_name: 'Project', brief: 'Saved facts', work: ['Work'], results: [], blockers: [], next_steps: [], source_refs: [...new Set(messages.map(message => message.sessionId))] };
  const date = '2026-10-01';
  const day = { schema_version: 1, source_id: config.sourceId, date, timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION, input_hash: inputHash, generated_at: '2026-10-02T04:00:00Z', model: 'historical-producer', reasoning_effort: 'low', provisional: false, coverage: { status: 'partial', reason: 'Original coverage' }, projects: [row] };
  return { protocol_version: 1, source: { schema_version: 1, protocol_version: 1, source_id: config.sourceId, kind: config.sourceKind, label: config.sourceLabel, writer_id: config.writerId, timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION }, projects: [{ id: projectId, name: 'Project', paths: [] }], days: [day], display: { protocol_version: 1, source_id: config.sourceId, timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION, projects: [{ project_id: projectId, kind: 'external' }], anchors: { [date]: { [projectId]: { summary_hash: hash(row), input_hash: inputHash, fraction: 0.5, source: 'message', approximate: false, count: messages.length, kind: 'external' } } } } };
}
async function native(config, conflicting = false) {
  const messages = [{ id: 'one', sessionId: 'human', timestamp: '2026-10-01T04:00:00+08:00', role: 'user', projectId: 'project-one' }, { id: 'dispatch', sessionId: 'agent', timestamp: '2026-10-01T05:00:00+08:00', role: 'user', projectId: 'project-one' }, { id: 'reply', sessionId: 'human', timestamp: '2026-10-01T06:00:00+08:00', role: 'assistant', projectId: 'project-one' }].map(message => ({ ...message, text: 'Synthetic authentic text' }));
  const coverage = { status: 'complete', errors: [] }, inputHash = hash({ version: 4, messages, coverage });
  await atomicJson(path.join(config.runtimeRoot, 'snapshot.json'), { day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION, days: [{ date: '2026-10-01', inputHash, messages, coverage }] });
  for (const [file, id, threadSource] of [['a', 'human', 'user'], ['b', 'agent', 'subagent'], ...(conflicting ? [['c', 'human', 'subagent'], ['d', 'human', 'user']] : [])]) await atomicJson(path.join(config.runtimeRoot, 'source-cache', file + '.json'), { header: { id, threadSource } });
  return packet(config, 'project-one', messages, inputHash);
}

test('count-only publication preserves facts, historical provenance, anchors and private snapshot bytes; repeated backfill is idempotent', async t => {
  const config = await fixture(t), original = await native(config);
  await publishSource(config, original);
  const snapshotFile = path.join(config.runtimeRoot, 'snapshot.json'), before = await fs.readFile(snapshotFile);
  const result = await backfillUserMessageCounts(config);
  assert.equal(result.model_called, false); assert.equal(result.user_messages, 1); assert.equal(result.exact_project_days, 1);
  const source = (await validatePublishedTree(config.dataRoot)).sources[0];
  const saved = await readJson(path.join(source.effectiveRoot, 'days', '2026-10-01.json'));
  assert.equal(readUserMessageCount(saved, saved.projects[0]), 1);
  const stripped = structuredClone(saved); delete stripped.coverage.user_message_counts;
  assert.deepEqual(stripped, original.days[0]);
  assert.deepEqual(await readJson(path.join(source.effectiveRoot, 'display.json')), original.display);
  assert.deepEqual(await fs.readFile(snapshotFile), before);
  assert.equal((await backfillUserMessageCounts(config)).publication.changed, false);
  assert.equal((await updateUserMessageCounts(config)).sync, undefined);
  const lock = await acquireLock(config, path.join(config.runtimeRoot, 'collector.lock'));
  try { await assert.rejects(backfillUserMessageCounts(config), { code: 'LOCKED' }); } finally { await lock.release(); }
  const actionLock = await acquireLock(config, path.join(config.runtimeRoot, 'data-action.lock'));
  try { await assert.rejects(updateUserMessageCounts(config), { code: 'LOCKED' }); } finally { await actionLock.release(); }
  await assert.rejects(backfillUserMessageCounts({ ...config, viewer: true }), { code: 'READ_ONLY' });
});

test('missing or conflicting human provenance and mismatched material never become exact counts', async t => {
  const config = await fixture(t), original = await native(config, true);
  assert.equal((await addPacketUserMessageCounts(config, original)).days[0].coverage.user_message_counts, undefined);
  const mismatched = structuredClone(original); mismatched.days[0].input_hash = 'not-the-snapshot';
  assert.equal((await addPacketUserMessageCounts(config, mismatched)).days[0].coverage.user_message_counts, undefined);
  const materials = await loadUserCountMaterials(config);
  assert.equal(materials.classify(materials.days[0].messages[0]), null);
});

test('explicit time-anchor repair updates already published metadata from authentic checkpoints without changing facts or private bytes', async t => {
  const config = await fixture(t), original = await native(config);
  const file = path.join(config.runtimeRoot, 'snapshot.json'), snapshot = await readJson(file), material = snapshot.days[0];
  for (const message of material.messages) message.text = 'Real sent or received content';
  material.inputHash = hash({ version: 4, messages: material.messages, coverage: material.coverage });
  original.days[0].input_hash = material.inputHash;
  original.display.anchors['2026-10-01']['project-one'].input_hash = material.inputHash;
  await atomicJson(file, snapshot);
  const privateBytes = await fs.readFile(file);
  await publishSource(config, original);
  const result = await updateUserMessageCounts(config, { timeAnchors: true });
  assert.equal(result.model_called, false);
  assert.equal(result.time_anchors, true);
  const source = (await validatePublishedTree(config.dataRoot)).sources[0];
  const display = await readJson(path.join(source.effectiveRoot, 'display.json'));
  assert.equal(display.anchors['2026-10-01']['project-one'].fraction, 0);
  assert.equal(display.anchors['2026-10-01']['project-one'].count, 1, 'assistant reply and subagent dispatch do not shift the user time');
  const savedDay = await readJson(path.join(source.effectiveRoot, 'days', '2026-10-01.json'));
  delete savedDay.coverage.user_message_counts;
  assert.deepEqual(savedDay, original.days[0]);
  assert.deepEqual(await fs.readFile(file), privateBytes);
  assert.equal((await updateUserMessageCounts(config, { timeAnchors: true })).publication.changed, false);
});

test('noninteractive exec prompts retain unknown human origin and fall back', async t => {
  const config = await fixture(t), original = await native(config);
  await atomicJson(path.join(config.runtimeRoot, 'source-cache', 'a.json'), { header: { id: 'human', threadSource: 'exec' } });
  assert.equal((await addPacketUserMessageCounts(config, original)).days[0].coverage.user_message_counts, undefined);
});

test('public message-counts entry selects the source and keeps integrate and sync explicit without dispatching models or opening a service', async t => {
  const isolated = await fixture(t), root = isolated.runtimeRoot, scripts = path.join(root, 'AIdiaryScripts');
  await copyRuntimeInstall(scripts);
  await fs.copyFile(path.join(scriptsRoot, 'agent.mjs'), path.join(scripts, 'agent.mjs'));
  const runtime = path.join(scripts, '.local');
  await fs.mkdir(path.join(root, 'AIdiaryData'));
  await atomicJson(path.join(runtime, 'config.json'), { sourceId: 'codex-command', sourceKind: 'codex', writerId: 'command-writer', syncIntervalMs: 0 });
  const { runAgentCommand } = await import(pathToFileURL(path.join(scripts, 'agent.mjs')));
  const performed = [], dependencies = {
    messageCounts: async (config, options) => { performed.push({ source: config.sourceId, ...options }); return { model_called: false }; },
    push: async () => { throw new Error('Unexpected source model'); }, refresh: async () => { throw new Error('Unexpected integration model'); }, status: async () => { throw new Error('Unexpected workflow status'); },
  };
  assert.equal((await runAgentCommand(['message-counts', '--source', 'codex'], dependencies)).model_called, false);
  await runAgentCommand(['message-counts', '--source', 'codex', '--integrate'], dependencies);
  await runAgentCommand(['message-counts', '--source', 'codex', '--integrate', '--sync'], dependencies);
  await runAgentCommand(['message-counts', '--source', 'codex', '--anchors', '--integrate'], dependencies);
  assert.deepEqual(performed, [{ source: 'codex-command', integrate: false, sync: false }, { source: 'codex-command', integrate: true, sync: false }, { source: 'codex-command', integrate: true, sync: true }, { source: 'codex-command', integrate: true, sync: false, timeAnchors: true }]);
  assert.equal(await readJson(path.join(runtime, 'server.lock')), null);
  await assert.rejects(runAgentCommand(['message-counts', '--view-only'], dependencies), /does not support parameter/);
  await assert.rejects(runAgentCommand(['read', '--sync'], dependencies), /does not support parameter/);
});

test('Cursor uses exact private report/raw-record links to exclude dispatch with no model; malformed reports stay fallback', async t => {
  const config = await fixture(t, 'cursor');
  const exportedAt = '2026-10-02T04:00:00Z', project = { key: 'workspace-one', name: 'Project' };
  const raw = { schema_version: 1, provenance: { producer: 'cursor', export_method: 'Authentic visible database export', exported_at: exportedAt, coverage: 'partial' }, messages: [{ id: 'u', session_id: 'human', timestamp: '2026-10-01T05:00:00+08:00', role: 'user', text: 'Work', project }, { id: 'd', session_id: 'agent', timestamp: '2026-10-01T06:00:00+08:00', role: 'user', text: 'Agent dispatch', project }, { id: 'a', session_id: 'human', timestamp: '2026-10-01T07:00:00+08:00', role: 'assistant', text: 'Result', project }] };
  const report = { source_id: config.sourceId, exported_at: exportedAt, messages: 3, sessions: 2, roles: { user: 2, assistant: 1 }, human_user_messages: 1, subagent_sessions: [{ session_id: 'agent', user_dispatch_messages: 1, assistant_messages: 0 }] };
  const root = path.join(config.runtimeRoot, 'cursor-db-snapshots', 'genuine');
  await atomicJson(path.join(root, 'records.json'), raw); await atomicJson(path.join(root, 'export-report.json'), report);
  await importCursorRecords(config, path.join(root, 'records.json'));
  const saved = await readCursorSnapshot(config), messages = saved.messages;
  const inputHash = hash({ version: 'cursor-records-1', source_id: config.sourceId, day_boundary_version: DAY_BOUNDARY_VERSION, messages });
  const original = packet(config, messages[0].projectId, messages, inputHash);
  await publishSource(config, original);
  assert.equal((await backfillUserMessageCounts(config)).user_messages, 1);
  const damaged = { ...report, human_user_messages: 2 }; await atomicJson(path.join(root, 'export-report.json'), damaged);
  const withoutMetadata = structuredClone(original);
  assert.equal((await addPacketUserMessageCounts(config, withoutMetadata)).days[0].coverage.user_message_counts, undefined);
  const wrongText = structuredClone(raw); wrongText.messages[0].text = 'Changed'; await atomicJson(path.join(root, 'records.json'), wrongText); await atomicJson(path.join(root, 'export-report.json'), report);
  assert.equal((await addPacketUserMessageCounts(config, original)).days[0].coverage.user_message_counts, undefined);
});
