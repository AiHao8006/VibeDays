import test from 'node:test';
import assert from 'node:assert/strict';
import { mount as mountMilestones } from '../web/index.js';

test('milestone edits use the host transport instead of reading the browser transport', async () => {
  const requests = [], host = { document: {}, view: { fetch() { throw new Error('Unscoped transport'); } }, locale: () => 'en', writable: () => true, relayout() {}, api: async () => ({ enabled: true, viewOnly: false, revision: 'one', marks: [] }), fetch: async (...args) => { requests.push(args); return { ok: true, json: async () => ({}) }; } };
  const feature = mountMilestones(host); await feature.configure({ milestonesEnabled: true });
  await feature.contextActions({ date: '2026-10-25', project: { id: 'a' } })[0].run();
  assert.equal(requests.length, 1); assert.equal(requests[0][0], '/api/milestones'); assert.equal(requests[0][1].method, 'POST');
});
