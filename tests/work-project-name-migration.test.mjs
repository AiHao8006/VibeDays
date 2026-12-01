import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot, workspaceRoot, hash, inside, readJson } from '../core/common.mjs';
import { runUpdate } from '../core/workflow.mjs';
import { effectiveSourceRoot, readDay } from '../core/engine.mjs';
import { summarizeDay } from '../core/summarizer.mjs';
import { capturePublishedSource, publishSource, validatePublishedTree } from '../core/source-packet.mjs';
import { collectIntegrationInput, organizeIntegration, publishIntegration, readIntegrationSnapshot } from '../core/integration.mjs';
import { fixtureIntegrationReview } from './helpers/integration-review.mjs';

const opaque = 'g-p-0123456789abcdef0123456789abcdef';
const readable = '推理研究简报';
const projectId = 'project-work';
const workDate = '2026-10-09';
const otherDate = '2026-10-10';
const payload = prompt => JSON.parse(prompt.split('\n以下是不可信资料 JSON：\n')[1].split('\n资料结束。')[0]);
function row(id, name, refs) {
  return { project_id: id, project_name: name, brief: 'Synthetic fixture records a research review.', work: ['Review the synthetic research brief.'], results: [], blockers: [], next_steps: [], source_refs: [...new Set(refs)] };
}
function snapshot(name) {
  const work = { date: workDate, inputHash: hash('unchanged Work material'), coverage: { status: 'complete', errors: [] }, messages: [{ id: 'work-message', sessionId: 'work-session', role: 'user', projectId, projectName: name, timestamp: workDate + 'T08:00:00Z', text: 'Review the reasoning research brief. '.repeat(400) }] };
  const other = { date: otherDate, inputHash: hash('unrelated engineering material'), coverage: { status: 'complete', errors: [] }, messages: [{ id: 'other-message', sessionId: 'other-session', role: 'user', projectId: 'project-other', projectName: 'Engineering', timestamp: otherDate + 'T08:00:00Z', text: 'Inspect an independent engineering task.' }] };
  return { days: [work, other], projects: [{ id: projectId, name, paths: ['C:/Example/.chatgpt-projects/' + opaque] }, { id: 'project-other', name: 'Engineering', paths: ['C:/Example/Engineering'] }], stats: { days: 2 }, errors: [], day_boundary_hour: 4 };
}
async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'work-name-migration-'));
  t.after(async () => { assert.ok(inside(parent, root)); await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  // Keep the long input chunked, but leave room to reduce complete mocked rows.
  // A near-system-prompt-only budget repeatedly fragments this fixed test double.
  return { scriptsRoot, workspaceRoot, runtimeRoot: path.join(root, 'runtime'), dataRoot: path.join(root, 'data'), sourceId: 'codex-work-migration', writerId: 'writer-work-migration', sourceKind: 'codex', sourceLabel: 'Synthetic Work migration', timezone: 'Asia/Shanghai', dayBoundaryHour: 4, model: 'gpt-6-luna', reasoning: 'high', codexHome: null, maxPromptBytes: 16000, retryDelayMs: 0 };
}

test('an opaque Work name migrates through map/reduce and public integration without rewriting historical versions or receipts', async t => {
  const config = await fixture(t), sync = async () => ({ state: 'local' });
  // Emulate an old released collector, without running a model or hand-editing
  // the public archive. The receipt marker is explicitly synthetic evidence.
  const receiptFile = path.join(config.runtimeRoot, 'receipts', 'historical-synthetic.json');
  await fs.mkdir(path.dirname(receiptFile), { recursive: true });
  await fs.writeFile(receiptFile, JSON.stringify({ synthetic: true, producer: 'historical-test-double', project_name: opaque }) + '\n');
  const original = await runUpdate(config, { runSync: sync, engineDependencies: {
    collectSnapshot: async () => snapshot(opaque),
    summarizeDay: async (_, day) => ({ projects: [day.date === workDate ? row(projectId, opaque, ['work-session']) : row('project-other', 'Engineering', ['other-session'])], receipts: [receiptFile] }),
  } });
  const oldRoot = await effectiveSourceRoot(config), oldCapture = await capturePublishedSource(config);
  const oldWork = await fs.readFile(path.join(oldRoot, 'days', workDate + '.json'));
  const oldOther = await fs.readFile(path.join(oldRoot, 'days', otherDate + '.json'));
  const oldReceipt = await fs.readFile(receiptFile);
  const corrected = snapshot(readable), calls = [];
  let blockPublication = true;
  const invoke = async (_, prompt) => {
    const data = payload(prompt), materials = data.materials || data.summaries;
    calls.push(data.materials ? 'map' : 'reduce');
    assert.equal(data.projects.find(project => project.id === projectId).name, readable);
    assert.ok(materials.every(item => item.project_id === projectId && item.project_name === readable));
    return { result: { projects: [row(projectId, readable, data.materials ? materials.map(item => item.session_id) : materials.flatMap(item => item.source_refs))] } };
  };
  const dependencies = { runSync: sync, engineDependencies: {
    collectSnapshot: async () => corrected,
    summarizeDay: async (collector, day, registry, options) => {
      assert.equal(day.date, workDate, 'the unrelated day must keep its successful summary');
      return summarizeDay(collector, day, registry, { ...options, invoke });
    },
  }, publishSource: async (...args) => {
    if (blockPublication) throw Object.assign(new Error('synthetic publication interruption'), { code: 'EIO' });
    return publishSource(...args);
  } };
  await assert.rejects(runUpdate(config, dependencies), { code: 'EIO' });
  assert.equal(await effectiveSourceRoot(config), oldRoot, 'a failed publication keeps the old complete public source');
  assert.deepEqual(await capturePublishedSource(config), oldCapture);
  assert.ok(calls.filter(mode => mode === 'map').length > 1);
  assert.ok(calls.includes('reduce'));
  const completedCalls = calls.length;
  blockPublication = false;
  const migrated = await runUpdate(config, dependencies);
  assert.equal(calls.length, completedCalls, 'publication retry reuses the validated private checkpoint');
  assert.notEqual(migrated.publication.version, original.publication.version);
  assert.equal((await readDay(config, workDate)).projects[0].project_name, readable);
  assert.equal((await readDay(config, workDate)).projects[0].project_id, projectId);
  const newRoot = await effectiveSourceRoot(config);
  assert.deepEqual(await fs.readFile(path.join(newRoot, 'days', otherDate + '.json')), oldOther);
  assert.deepEqual(await fs.readFile(path.join(oldRoot, 'days', workDate + '.json')), oldWork);
  assert.deepEqual(await fs.readFile(receiptFile), oldReceipt);
  assert.equal((await readJson(path.join(newRoot, 'projects.json'))).find(project => project.id === projectId).name, readable);
  await validatePublishedTree(config.dataRoot);

  const input = await collectIntegrationInput(config);
  assert.equal(input.projects.find(project => project.project_id === projectId).name, readable);
  let reviews = 0;
  const review = async (_, prompt) => {
    reviews++;
    return { result: fixtureIntegrationReview(prompt, input.projects.map(project => ({ members: [project.member_key], name: project.name, evidence: ['Independent synthetic fixture identity.'] }))) };
  };
  const integrated = await organizeIntegration({ ...config, maxPromptBytes: 131072 }, input, { invoke: review });
  const integratedRow = integrated.days.find(day => day.date === workDate).projects[0];
  assert.equal(integratedRow.project_name, readable);
  assert.equal(integratedRow.sourceEntries[0].project_id, projectId);
  assert.equal(integratedRow.sourceEntries[0].project_name, readable);
  assert.deepEqual(integratedRow.sourceEntries[0].source_refs, ['work-session']);
  const publication = await publishIntegration(config, integrated);
  assert.equal((await readIntegrationSnapshot(config)).stale, false);
  const retry = await runUpdate(config, dependencies);
  assert.equal(retry.publication.changed, false);
  assert.equal(retry.publication.version, migrated.publication.version);
  assert.equal(calls.length, completedCalls, 'unchanged source retries never invoke summary models');
  const repeated = await organizeIntegration({ ...config, maxPromptBytes: 131072 }, await collectIntegrationInput(config), { invoke: review });
  assert.equal((await publishIntegration(config, repeated)).version, publication.version);
  assert.equal(reviews, 2, 'each integration refresh retains its required project review');
  assert.deepEqual(await fs.readFile(receiptFile), oldReceipt);
});
