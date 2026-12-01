import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot } from '../../../shared/paths.mjs';
import { atomicJson } from '../../../core/common.mjs';
import { withUserDataLock } from '../../../core/preferences.mjs';
import { TRANSIENT_RETENTION_MS, mergeCompanionDocuments, stable, validateCompanionDocument } from '../backend/document.mjs';
import { appendAssistantMessage, appendUserMessage, cleanupTransient, companionHistoryRoot, companionTransientRoot, readCompanionHistory, readThread, saveProactiveThread } from '../backend/store.mjs';
import * as sync from '../backend/sync.mjs';

const project = { id: 'canonical-fixture', name: 'Synthetic project', members: ['fixture-source/project-one'] };
const reply = { text: 'The recorded test result is a useful step forward.', emotion: 'happy', references: [{ id: 'b:canonical-fixture@2026-11-07', date: '2026-11-07' }], model: 'gpt-6-luna', reasoning_effort: 'high' };
const now = new Date('2026-11-07T00:30:00.000Z');
const advance = milliseconds => new Date(now.getTime() + milliseconds);
async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'companion-store-')); t.after(() => fs.rm(root, { force: true, recursive: true }));
  return { workspaceRoot: root, scriptsRoot: path.join(root, 'Scripts'), localRoot: path.join(root, 'Scripts', '.local'), dataRoot: path.join(root, 'Data'), runtimeRoot: path.join(root, 'runtime'), sourceId: 'fixture-source', writerId: 'fixture-writer' };
}
const diskDocument = (config, id) => fs.readFile(path.join(companionHistoryRoot(config), id + '.json'), 'utf8').then(JSON.parse);

test('unanswered proactive messages stay private and expire after seven real days', async t => {
  const config = await fixture(t);
  const thread = await saveProactiveThread(config, { project, reply, eventId: 'sync-one', now });
  assert.deepEqual(await sync.list(config, config.dataRoot), []);
  assert.equal((await readThread(config, thread.id, { now: advance(TRANSIENT_RETENTION_MS - 1) })).id, thread.id);
  assert.equal(await readThread(config, thread.id, { now: advance(TRANSIENT_RETENTION_MS) }), null);
  assert.deepEqual(await readCompanionHistory(config, { now: advance(TRANSIENT_RETENTION_MS) }), { threads: [], has_more: false, before: null });
  assert.deepEqual(await cleanupTransient(config, { now: advance(TRANSIENT_RETENTION_MS - 1) }), { removed: 0 });
  assert.deepEqual(await cleanupTransient(config, { now: advance(TRANSIENT_RETENTION_MS) }), { removed: 1 });
  assert.deepEqual(await fs.readdir(companionTransientRoot(config)), []);
});

test('reply promotion durably keeps the exact proactive parent before removing its private copy', async t => {
  const config = await fixture(t), proactive = await saveProactiveThread(config, { project, reply, eventId: 'sync-promote', now });
  const requestId = crypto.randomUUID();
  const result = await appendUserMessage(config, { threadId: proactive.id, requestId, text: 'That test took a lot of work.', now: advance(1000) });
  assert.deepEqual(result.thread.messages[0], proactive.messages[0]);
  assert.equal(result.message.reply_to, proactive.messages[0].id);
  assert.equal(result.thread.messages[1].source_id, config.sourceId);
  assert.equal(result.thread.messages[1].writer_id, config.writerId);
  await assert.rejects(fs.stat(path.join(companionTransientRoot(config), proactive.id + '.json')), { code: 'ENOENT' });
  const file = 'features/companion/conversations/' + proactive.id + '.json';
  assert.deepEqual(await sync.list(config, config.dataRoot), [file]);
  assert.deepEqual(sync.validate(file, await diskDocument(config, proactive.id)).thread, result.thread);
  assert.deepEqual(await cleanupTransient(config, { now: advance(30 * 86400000) }), { removed: 0 });
  assert.equal((await readThread(config, proactive.id, { now: advance(30 * 86400000) })).messages.length, 2);
});

test('question and answer retries are idempotent and a failed model leaves the question saved', async t => {
  const config = await fixture(t), requestId = crypto.randomUUID();
  const first = await appendUserMessage(config, { requestId, text: 'What should I consider next?', project, now });
  assert.equal(first.thread.id, requestId);
  await assert.rejects(appendAssistantMessage(config, { threadId: first.thread.id, requestId, replyTo: first.message.id, reply: { text: '' }, now: advance(1000) }), { code: 'COMPANION_INVALID_MESSAGE' });
  assert.equal((await readThread(config, first.thread.id, { now })).messages.length, 1);
  const complete = await appendAssistantMessage(config, { threadId: first.thread.id, requestId, replyTo: first.message.id, reply, now: advance(1000) });
  const retry = await appendUserMessage(config, { requestId, text: 'What should I consider next?', project, now: advance(2000) });
  assert.deepEqual(retry.existingReply, complete.messages[1]);
  assert.equal(retry.thread.messages.length, 2);
  assert.deepEqual(await appendAssistantMessage(config, { threadId: first.thread.id, requestId, replyTo: first.message.id, reply: { text: 'Different retry output' }, now: advance(3000) }), complete);
  await assert.rejects(appendUserMessage(config, { requestId, text: 'A different question', project, now }), { code: 'COMPANION_REQUEST_CONFLICT' });
});

test('simulated replies persist no fake reasoning and retain handoff metadata across retries', async t => {
  const config = await fixture(t), requestId = crypto.randomUUID();
  const saved = await appendUserMessage(config, { requestId, text: 'Please execute this task.', now });
  const thread = await appendAssistantMessage(config, { threadId: saved.thread.id, requestId, replyTo: saved.message.id, now: advance(1000), reply: { text: '(Simulated reply) Please return to Codex for execution.', model: 'simulated', reasoning_effort: null, simulated: true, handoff_to_codex: true } });
  assert.equal(thread.messages[1].handoff_to_codex, true);
  assert.equal(thread.messages[1].simulated, true);
  assert.equal(Object.hasOwn(thread.messages[1], 'reasoning_effort'), false);
  const retry = await appendUserMessage(config, { requestId, text: 'Please execute this task.', now });
  assert.equal(retry.existingReply.handoff_to_codex, true);
});

test('proactive events deduplicate and project binding never follows a matching name', async t => {
  const config = await fixture(t), first = await saveProactiveThread(config, { project, reply, eventId: 'same-event', now });
  assert.deepEqual(await saveProactiveThread(config, { project, reply: { text: 'Unneeded second generation' }, eventId: 'same-event', now: advance(1000) }), first);
  await assert.rejects(saveProactiveThread(config, { project: { ...project, id: 'other', members: ['fixture-source/other'] }, reply, eventId: 'same-event', now }), { code: 'COMPANION_IDENTITY_CONFLICT' });
  await assert.rejects(appendUserMessage(config, { threadId: first.id, requestId: crypto.randomUUID(), text: 'Hello', project: { ...project, members: ['fixture-source/other'] }, now }), { code: 'COMPANION_IDENTITY_CONFLICT' });
  await assert.rejects(appendUserMessage(config, { threadId: first.id, requestId: crypto.randomUUID(), text: 'Too late', now: advance(TRANSIENT_RETENTION_MS) }), { code: 'COMPANION_THREAD_NOT_FOUND' });
  const renamed = await appendUserMessage(config, { threadId: first.id, requestId: crypto.randomUUID(), text: 'Same project after a rename', project: { ...project, id: 'new-canonical-id', name: 'Renamed project' }, now: advance(2000) });
  assert.equal(renamed.thread.project_name, project.name, 'historical naming remains an immutable presentation snapshot');
});

test('immutable union preserves concurrent device replies and rejects conflicting payloads', async t => {
  const config = await fixture(t), initial = await appendUserMessage(config, { requestId: crypto.randomUUID(), text: 'Opening question', project, now });
  const base = await diskDocument(config, initial.thread.id), other = { ...config, dataRoot: path.join(config.workspaceRoot, 'OtherData'), sourceId: 'fixture-other', writerId: 'fixture-other-writer' };
  await atomicJson(path.join(companionHistoryRoot(other), initial.thread.id + '.json'), base);
  const one = await appendUserMessage(config, { threadId: initial.thread.id, requestId: crypto.randomUUID(), text: 'Device A question', now: advance(1000) });
  const two = await appendUserMessage(other, { threadId: initial.thread.id, requestId: crypto.randomUUID(), text: 'Device B question', now: advance(1000) });
  const a = await diskDocument(config, one.thread.id), b = await diskDocument(other, two.thread.id), file = 'features/companion/conversations/' + one.thread.id + '.json';
  const merged = sync.merge(file, a, b);
  assert.equal(merged.thread.messages.length, 3);
  assert.equal(stable(merged), stable(sync.merge(file, b, a)));
  assert.equal(stable(merged), stable(sync.merge(file, merged, a)));
  const corrupted = structuredClone(b); corrupted.thread.messages[0].text = 'Conflicting replacement';
  assert.throws(() => mergeCompanionDocuments(a, corrupted), { code: 'COMPANION_MESSAGE_CONFLICT' });
  assert.throws(() => sync.validate(file.replace(one.thread.id, crypto.randomUUID()), merged), { code: 'COMPANION_INVALID_DOCUMENT' });
});

test('history pagination is stable for equal timestamps and supports isolated thread reads', async t => {
  const config = await fixture(t), ids = [];
  for (let index = 0; index < 5; index++) ids.push((await appendUserMessage(config, { requestId: crypto.randomUUID(), text: 'Synthetic question ' + index, now })).thread.id);
  const one = await readCompanionHistory(config, { limit: 2, now });
  const two = await readCompanionHistory(config, { limit: 2, before: one.before, now });
  const three = await readCompanionHistory(config, { limit: 2, before: two.before, now });
  assert.deepEqual([...one.threads, ...two.threads, ...three.threads].map(thread => thread.id), ids.sort().reverse());
  assert.equal(one.has_more, true); assert.equal(three.has_more, false); assert.equal(three.before, null);
  assert.equal((await readCompanionHistory(config, { threadId: ids[0], now })).threads[0].id, ids[0]);
  await assert.rejects(readCompanionHistory(config, { before: '../../outside', now }), { code: 'COMPANION_INVALID_CURSOR' });
  await assert.rejects(readCompanionHistory(config, { before: Buffer.from(JSON.stringify({ id: ids[0], updated_at: 'invalid' })).toString('base64url'), now }), { code: 'COMPANION_INVALID_CURSOR' });
  await assert.rejects(readCompanionHistory(config, { limit: 101, now }), { code: 'COMPANION_INVALID_LIMIT' });
});

test('path and schema boundaries reject traversal, symlinks and oversized documents', async t => {
  const config = await fixture(t);
  await assert.rejects(readThread(config, '../outside'), { code: 'COMPANION_INVALID_ID' });
  await assert.rejects(appendUserMessage({ ...config, readOnly: true }, { requestId: crypto.randomUUID(), text: 'No write' }), { code: 'COMPANION_VIEW_ONLY' });
  const first = await appendUserMessage(config, { requestId: crypto.randomUUID(), text: 'Seed', now }), document = await diskDocument(config, first.thread.id);
  const root = document.thread.messages[0];
  document.thread.messages = Array.from({ length: 850 }, (_, index) => ({ ...root, id: crypto.randomUUID(), request_id: crypto.randomUUID(), text: 'x'.repeat(20000), ...(index ? { reply_to: root.id } : {}) }));
  document.thread.messages[0].id = root.id;
  assert.throws(() => validateCompanionDocument(document), { code: 'COMPANION_DOCUMENT_TOO_LARGE' });
  const symlinkId = crypto.randomUUID(), file = path.join(companionHistoryRoot(config), symlinkId + '.json');
  try { await fs.symlink(path.join(companionHistoryRoot(config), first.thread.id + '.json'), file); }
  catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) { t.diagnostic('Platform did not permit a fixture symlink.'); return; } throw error; }
  await assert.rejects(readThread(config, symlinkId), { code: 'SOURCE_SYMLINK' });
});

test('a generated reply waits for a short synchronization data lock and persists once', async t => {
  const config = await fixture(t), entered = Promise.withResolvers(), release = Promise.withResolvers();
  const transfer = withUserDataLock(config, async () => { entered.resolve(); await release.promise; });
  await entered.promise;
  let settled = false;
  const saving = saveProactiveThread(config, { project, reply, eventId: 'sync-write-overlap', now }).finally(() => { settled = true; });
  try {
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(settled, false, 'temporary persistence contention remains pending instead of failing');
  } finally { release.resolve(); await transfer; }
  const saved = await saving;
  assert.equal(saved.messages.length, 1);
  assert.equal((await readThread(config, saved.id, { now })).messages[0].text, reply.text);
  assert.equal((await readCompanionHistory(config, { now })).threads.length, 1);
});
