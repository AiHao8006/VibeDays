import test from 'node:test';
import assert from 'node:assert/strict';
import { messageTimeAnchor, missingTimeAnchor } from '../core/message-time-anchors.mjs';

const row = { project_id: 'project-one', source_refs: ['human', 'agent'] };
const day = { date: '2026-10-01', input_hash: 'matched', projects: [row] };
const message = (id, timestamp, extra = {}) => ({ id, timestamp, sessionId: 'human', projectId: row.project_id, role: 'user', text: 'Human message', ...extra });
const classify = value => value.sessionId === 'human' ? 'human' : value.sessionId === 'agent' ? 'agent' : null;
const anchor = messages => messageTimeAnchor(day, row, { inputHash: 'matched', messages }, classify);

test('the time mean counts each authentic user send once, excluding replies, dispatch, wrappers and other diary days', () => {
  const early = message('early', '2026-10-01T06:00:00+08:00');
  const result = anchor([
    early, { ...early }, message('late', '2026-10-01T10:00:00+08:00'),
    message('reply', '2026-10-01T23:00:00+08:00', { role: 'assistant' }),
    message('dispatch', '2026-10-01T23:00:00+08:00', { sessionId: 'agent' }),
    message('tool', '2026-10-01T23:00:00+08:00', { role: 'tool' }),
    message('wrapper', '2026-10-01T23:00:00+08:00', { text: '<environment_context>injected</environment_context>' }),
    message('before', '2026-10-01T03:59:59+08:00'), message('next', '2026-10-02T04:00:00+08:00'),
    message('foreign', '2026-10-01T23:00:00+08:00', { projectId: 'other' }),
  ]);
  assert.equal(result.count, 2);
  assert.equal(result.fraction, 4 / 24);
  assert.equal(result.source, 'message');
});

test('the complete 04:00 day retains raw extreme means, milliseconds and equal message weights', () => {
  assert.equal(anchor([message('start', '2026-10-01T04:00:00+08:00')]).fraction, 0);
  const end = anchor([message('end', '2026-10-02T03:59:59.999+08:00')]);
  assert.ok(Math.abs(end.fraction - (86400000 - 1) / 86400000) < 1e-12);
  const result = anchor([message('short', '2026-10-01T05:00:00+08:00', { text: 'a' }), message('long', '2026-10-01T07:00:00+08:00', { text: 'x'.repeat(10000) })]);
  assert.equal(result.fraction, 2 / 24);
});

test('turn-time provenance remains approximate even with verified native project ownership', () => {
  for (const provenance of [{ time_precision: 'turn' }, { timestamp_basis: 'turn_started' }, { timestamp_basis: 'turn_completed' }]) {
    const result = anchor([message('coarse', '2026-10-01T08:00:00+08:00', provenance)]);
    assert.deepEqual(result, { fraction: 4 / 24, source: 'session', approximate: true, count: 1 });
  }
  const exact = anchor([message('exact', '2026-10-01T08:00:00+08:00', { timestamp_basis: 'message', time_precision: 'message' })]);
  assert.deepEqual(exact, { fraction: 4 / 24, source: 'message', approximate: false, count: 1 });
});

test('mixed exact and turn observations retain their mean and conservative precision after deduplication', () => {
  const exact = message('exact', '2026-10-01T06:00:00+08:00', { timestamp_basis: 'message', time_precision: 'message' });
  const coarse = message('coarse', '2026-10-01T10:00:00+08:00', { timestamp_basis: 'turn_started', time_precision: 'turn' });
  assert.deepEqual(anchor([exact, coarse]), { fraction: 4 / 24, source: 'session', approximate: true, count: 2 });
  const duplicate = { ...coarse, timestamp_basis: 'message', time_precision: 'message' };
  for (const messages of [[coarse, duplicate], [duplicate, coarse]]) {
    assert.deepEqual(anchor(messages), { fraction: 6 / 24, source: 'session', approximate: true, count: 1 });
  }
});

test('missing provenance, stale material, ambiguous ownership and conflicting IDs never fabricate a time', () => {
  const one = message('one', '2026-10-01T12:00:00+08:00');
  assert.deepEqual(messageTimeAnchor(day, row, { inputHash: 'matched', messages: [one] }, () => null), missingTimeAnchor());
  assert.deepEqual(messageTimeAnchor(day, row, { inputHash: 'stale', messages: [one] }, classify), missingTimeAnchor());
  assert.deepEqual(anchor([one, { ...one, timestamp: '2026-10-01T14:00:00+08:00' }]), missingTimeAnchor());
  const ambiguous = { ...day, projects: [row, { project_id: 'other', source_refs: ['human'] }] };
  assert.deepEqual(messageTimeAnchor(ambiguous, row, { inputHash: 'matched', messages: [{ ...one, projectId: null }] }, classify), missingTimeAnchor());
  const inferred = anchor([{ ...one, projectId: null }]);
  assert.equal(inferred.approximate, true);
  assert.equal(inferred.source, 'session');
});
