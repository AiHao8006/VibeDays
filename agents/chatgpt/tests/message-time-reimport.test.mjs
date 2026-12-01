import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot, atomicJson } from '../../../core/common.mjs';
import { normalizeResponses, importChatGPTRecords, collectChatGPTSnapshot } from '../records.mjs';

const priorTime = '2026-11-06T03:59:00+08:00', coarseTime = '2026-11-06T04:01:00+08:00';
function page({ id = 'same-message', session = 'same-chat', exact = null, start = coarseTime, end = start, role = 'user', body = 'Synthetic dated prompt.', truncated = false, project = null, extraAssistant = false, more = false } = {}) {
  const message = { type: role === 'user' ? 'userMessage' : 'agentMessage', id, text: body, ...(exact ? { timestamp: exact } : {}), ...(truncated ? { truncated: true } : {}) };
  return { tool: 'read_thread', arguments: { threadId: session }, response: { thread: { id: session, kind: 'chatgpt', title: 'Synthetic time priority', ...(project ? { projectId: project, projectName: project } : {}) }, page: { hasMore: more, nextCursor: more ? 'older-page' : null }, turns: [{ id: 'synthetic-turn', startedAt: start, completedAt: end, status: 'completed', items: [message, ...(extraAssistant ? [{ type: 'agentMessage', id: 'automatic-extra', text: 'Synthetic additional automatic reply.' }] : [])] }] } };
}
const input = (...responses) => ({ protocol_version: 1, producer: 'chatgpt', endpoint: 'chatgpt:synthetic-time-priority', responses });
async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'chatgpt-time-priority-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = { workspaceRoot: root, runtimeRoot: path.join(root, 'runtime'), sourceId: 'chatgpt-time-priority', sourceKind: 'chatgpt', writerId: 'synthetic-writer', timezone: 'Asia/Shanghai', dayBoundaryHour: 4 }, file = path.join(root, 'raw.json');
  return { config, async import(value) { await atomicJson(file, value); return importChatGPTRecords(config, file); }, snapshot: () => collectChatGPTSnapshot(config) };
}

test('a later coarse turn time cannot replace a known precise message time or retire its day', async t => {
  const f = await fixture(t); await f.import(input(page({ exact: priorTime }))); const first = await f.snapshot();
  const repeat = await f.import(input(page())); const next = await f.snapshot();
  assert.equal(repeat.changed, 0); assert.equal(next.days[0].date, '2026-11-05'); assert.equal(next.days[0].messages[0].timestamp, '2026-11-05T19:59:00.000Z'); assert.equal(next.days[0].messages[0].timestamp_basis, 'message'); assert.equal(next.days[0].inputHash, first.days[0].inputHash); assert.deepEqual(next.retired_dates, []);
});

test('an equally precise corrected message timestamp moves the day and retires only the emptied date', async t => {
  const f = await fixture(t); await f.import(input(page({ exact: priorTime }))); await f.import(input(page({ exact: coarseTime })));
  const next = await f.snapshot(); assert.deepEqual(next.days.map(day => day.date), ['2026-11-06']); assert.deepEqual(next.retired_dates, ['2026-11-05']); assert.equal(next.days[0].messages[0].timestamp_basis, 'message');
});

test('preserving the more precise date still accepts body edits and real native membership updates', async t => {
  const f = await fixture(t); await f.import(input(page({ exact: priorTime, project: 'native-before' }))); const before = await f.snapshot();
  const edited = await f.import(input(page({ body: 'Edited synthetic dated prompt.', project: 'native-after' }))), next = await f.snapshot();
  assert.equal(edited.changed, 1); assert.equal(next.days[0].date, '2026-11-05'); assert.equal(next.days[0].messages[0].projectId, 'native-after'); assert.equal(next.days[0].messages[0].text, 'Edited synthetic dated prompt.'); assert.notEqual(next.days[0].inputHash, before.days[0].inputHash); assert.deepEqual(next.retired_dates, []);
});

test('new precise time promotes a formerly undated automatic reply and a later undated capture keeps known evidence', async t => {
  const f = await fixture(t), undated = page({ role: 'assistant', start: '2026-11-05T05:00:00+08:00', end: '2026-11-07T05:00:00+08:00', extraAssistant: true });
  await f.import(input(undated)); assert.equal((await f.snapshot()).stats.undatedMessages, 2);
  await f.import(input(page({ role: 'assistant', exact: priorTime }))); const known = await f.snapshot(); assert.equal(known.stats.messages, 1); assert.equal(known.stats.undatedMessages, 1);
  await f.import(input(undated)); const next = await f.snapshot(); assert.equal(next.stats.messages, 1); assert.equal(next.days[0].messages[0].timestamp_basis, 'message'); assert.equal(next.days[0].inputHash, known.days[0].inputHash); assert.deepEqual(next.retired_dates, []);
});

test('a directly observed turn boundary improves a same-day interval representative and cannot later be downgraded', async t => {
  const f = await fixture(t), interval = page({ role: 'assistant', start: '2026-11-05T05:00:00+08:00', end: '2026-11-05T05:05:00+08:00', extraAssistant: true });
  await f.import(input(interval)); await f.import(input(page({ role: 'assistant', start: '2026-11-05T05:00:00+08:00', end: '2026-11-05T05:02:00+08:00' })));
  const direct = (await f.snapshot()).days[0].messages.find(item => item.id === 'same-message'); assert.equal(direct.timestamp_basis, 'turn_completed'); assert.equal(direct.timestamp, '2026-11-04T21:02:00.000Z');
  await f.import(input(interval)); const retained = (await f.snapshot()).days[0].messages.find(item => item.id === 'same-message'); assert.equal(retained.timestamp_basis, 'turn_completed'); assert.equal(retained.timestamp, direct.timestamp);
});

test('inherited branch records prefer a genuine message timestamp within one capture regardless of response order', () => {
  const precise = page({ exact: priorTime, session: 'original' }), coarse = page({ session: 'branch' });
  for (const responses of [[precise, coarse], [coarse, precise]]) {
    const normalized = normalizeResponses(input(...responses)); assert.equal(normalized.messages.length, 1); assert.equal(normalized.messages[0].timestamp_basis, 'message'); assert.equal(normalized.messages[0].timestamp, '2026-11-05T19:59:00.000Z'); assert.deepEqual(normalized.messages[0].sessionRefs, ['branch', 'original']);
  }
});

test('truncation and missing older-page coverage follow the final preferred message date', async t => {
  const f = await fixture(t); await f.import(input(page({ exact: priorTime }), page({ id: 'newer-message', exact: '2026-11-06T05:00:00+08:00', body: 'A separate normal record.' })));
  await f.import(input(page({ truncated: true, more: true })));
  const days = (await f.snapshot()).days; assert.deepEqual(days.map(day => [day.date, day.coverage.status]), [['2026-11-05', 'partial'], ['2026-11-06', 'complete']]);
  const marks = days[0].coverage.limitations; assert.equal(marks.find(item => item.kind === 'message_truncated').date, '2026-11-05'); assert.equal(marks.find(item => item.kind === 'page_unread').affected_through, '2026-11-05');
});

test('branch truncation date is normalized after selecting the best timestamp independent of envelope order', () => {
  for (const responses of [[page({ session: 'branch', truncated: true }), page({ session: 'original', exact: priorTime })], [page({ session: 'original', exact: priorTime }), page({ session: 'branch', truncated: true })]]) {
    assert.equal(normalizeResponses(input(...responses)).evidence[0].date, '2026-11-05');
  }
});

test('an undated later automatic capture derives failed-page scope from its retained precise message time', async t => {
  const f = await fixture(t); await f.import(input(page({ role: 'assistant', exact: priorTime }), page({ id: 'later-prompt', exact: '2026-11-06T05:00:00+08:00', body: 'Independent later prompt.' })));
  await f.import(input(page({ role: 'assistant', start: '2026-11-05T05:00:00+08:00', end: '2026-11-07T05:00:00+08:00', extraAssistant: true, truncated: true, more: true })));
  const days = (await f.snapshot()).days; assert.deepEqual(days.map(day => [day.date, day.coverage.status]), [['2026-11-05', 'partial'], ['2026-11-06', 'complete']]); assert.equal(days[0].coverage.limitations.find(item => item.kind === 'page_unread').affected_through, '2026-11-05');
});

test('promoting an undated inherited message retains the first canonical conversation and all branch references', async t => {
  const f = await fixture(t); await f.import(input(page({ role: 'assistant', session: 'original', start: '2026-11-05T05:00:00+08:00', end: '2026-11-07T05:00:00+08:00', extraAssistant: true })));
  const promotion = await f.import(input(page({ role: 'assistant', session: 'branch', exact: priorTime }))), message = (await f.snapshot()).days[0].messages[0];
  const saved = JSON.parse(await fs.readFile(path.join(f.config.runtimeRoot, 'chatgpt-records.json'), 'utf8'));
  assert.equal(promotion.changed, 1); assert.equal(message.sessionId, 'original'); assert.deepEqual(saved.messages[0].sessionRefs, ['branch', 'original']); assert.equal(saved.undated_messages.length, 1);
});

test('repeated undated branches preserve canonical identity and accumulated references while accepting new body text', async t => {
  const f = await fixture(t), automatic = session => page({ role: 'assistant', session, start: '2026-11-05T05:00:00+08:00', end: '2026-11-07T05:00:00+08:00', extraAssistant: true });
  await f.import(input(automatic('original'))); const branch = await f.import(input(automatic('branch')));
  const edited = automatic('branch'); edited.response.turns[0].items[0].text = 'Edited undated assistant response.'; const edit = await f.import(input(edited));
  const saved = JSON.parse(await fs.readFile(path.join(f.config.runtimeRoot, 'chatgpt-records.json'), 'utf8')), message = saved.undated_messages.find(item => item.id === 'same-message');
  assert.equal(branch.changed, 0); assert.equal(edit.changed, 0); assert.equal(message.sessionId, 'original'); assert.deepEqual(message.sessionRefs, ['branch', 'original']); assert.equal(message.text, 'Edited undated assistant response.'); assert.equal((await f.snapshot()).stats.messages, 0);
});
