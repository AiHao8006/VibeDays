import test from 'node:test';
import assert from 'node:assert/strict';
import { publishedRecordMaterial } from '../core/records/message-materials.mjs';

test('repair material excludes unpublished records, keeps the latest stable revision and proves the entire published raw prefix', () => {
  const day = { date: '2026-11-01', input_hash: 'published', coverage: { status: 'complete', record_count: 3 } };
  const source = { days: [{ date: day.date, messages: [
    { sequence: 1, native_key: 'a', sessionId: 's', text: 'old' }, { sequence: 2, native_key: 'b', sessionId: 's', text: 'other' },
    { sequence: 3, native_key: 'a', sessionId: 's', text: 'revised' }, { sequence: 4, native_key: 'c', sessionId: 's', text: 'not published' },
  ] }] };
  const material = publishedRecordMaterial(source, day, 3);
  assert.equal(material.completeSnapshot, true);
  assert.deepEqual(material.messages.map(message => message.text), ['revised', 'other']);
  assert.equal(publishedRecordMaterial(source, day, 2).completeSnapshot, false);
  source.days[0].messages.shift();
  assert.equal(publishedRecordMaterial(source, day, 3).completeSnapshot, false);
  source.discarded_days = { [day.date]: { reason: 'loss' } };
  assert.equal(publishedRecordMaterial(source, { ...day, coverage: { record_count: 2 } }, 3).completeSnapshot, false);
});
