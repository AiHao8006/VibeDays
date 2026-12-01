import test from 'node:test';
import assert from 'node:assert/strict';
import { hash } from '../core/common.mjs';
import { addUserMessageCounts, displayMessageCount, readUserMessageCount, rebindUserMessageCounts } from '../core/user-message-counts.mjs';

const row = (id = 'project-one', refs = ['session-one']) => ({ project_id: id, project_name: id, brief: 'Work', work: [], results: [], blockers: [], next_steps: [], source_refs: refs });
const day = projects => ({ date: '2026-10-01', input_hash: 'authentic-input', coverage: { status: 'partial' }, projects });
const message = (id, role = 'user', extra = {}) => ({ id, sessionId: 'session-one', timestamp: '2026-10-01T04:00:00+08:00', role, text: 'Human prompt', projectId: 'project-one', ...extra });
const add = (input, messages, classify = () => 'human') => addUserMessageCounts(input, { inputHash: input.input_hash, messages }, classify);

test('counts human messages within the 04:00 diary date, deduplicates records and excludes agent dispatch', () => {
  const input = day([row()]);
  const result = add(input, [message('one'), message('one'), message('two'), message('agent'), message('assistant', 'assistant'), message('before', 'user', { timestamp: '2026-10-01T03:59:59+08:00' }), message('next', 'user', { timestamp: '2026-10-02T04:00:00+08:00' })], value => value.id === 'agent' ? 'agent' : 'human');
  assert.equal(readUserMessageCount(result, result.projects[0]), 2);
  assert.deepEqual(input.coverage, { status: 'partial' });
  assert.equal(result.input_hash, input.input_hash);
  assert.deepEqual(result.projects, input.projects);
});

test('zero is valid for assistant-only material; missing records, unknown origins and mismatched fingerprints remain absent', () => {
  const input = day([row()]);
  assert.equal(readUserMessageCount(add(input, [message('a', 'assistant')]), input.projects[0]), 0);
  for (const result of [add(input, []), add(input, [message('u')], () => null), addUserMessageCounts(input, { inputHash: 'different', messages: [message('u')] }, () => 'human')]) assert.equal(readUserMessageCount(result, input.projects[0]), null);
  const metadata = add(input, [message('u')]);
  for (const mutate of [value => value.coverage.user_message_counts.projects['project-one'].count = -1, value => value.coverage.user_message_counts.projects['project-one'].count = 1.2, value => value.coverage.user_message_counts.version = 2, value => value.projects[0].brief = 'changed', value => value.input_hash = 'new']) {
    const invalid = structuredClone(metadata); mutate(invalid); assert.equal(readUserMessageCount(invalid, invalid.projects[0]), null);
  }
  const unbound = structuredClone(metadata); delete unbound.input_hash; delete unbound.coverage.user_message_counts.projects['project-one'].input_hash;
  assert.equal(readUserMessageCount(unbound, unbound.projects[0]), null);
  assert.equal(readUserMessageCount(null, null), null);
});

test('counts ignore automatically injected skill and environment messages, including already stored raw records', () => {
  const input = day([row()]);
  const skill = '<skill><name>synthetic</name><path>/synthetic/SKILL.md</path>Injected instructions</skill>';
  const result = add(input, [message('real'), message('skill', 'user', { text: skill }), message('env', 'user', { text: '<environment_context>Injected</environment_context>' }), message('mixed', 'user', { text: `${skill}\nA real follow-up` }), message('empty', 'user', { text: '' })]);
  assert.equal(readUserMessageCount(result, input.projects[0]), 2);
  assert.equal(readUserMessageCount(add(input, [message('skill', 'user', { text: skill })]), input.projects[0]), 0);
  assert.equal(readUserMessageCount(add(input, [message('missing', 'user', { text: undefined })]), input.projects[0]), null);
});

test('counts exact native assignments and uniquely owned unassigned messages; topical ambiguity remains fallback', () => {
  const native = day([row()]);
  assert.equal(readUserMessageCount(add(native, [message('foreign', 'user', { projectId: 'project-other' })]), native.projects[0]), null);
  const oneTopic = day([row('topic-one')]);
  assert.equal(readUserMessageCount(add(oneTopic, [message('native')]), oneTopic.projects[0]), null);
  assert.equal(readUserMessageCount(add(oneTopic, [message('unassigned', 'user', { projectId: null })]), oneTopic.projects[0]), 1);
  const split = day([row('topic-one'), row('topic-two')]);
  const result = add(split, [message('unassigned', 'user', { projectId: null })]);
  for (const project of result.projects) assert.equal(readUserMessageCount(result, project), null);
  const crossProject = day([row(), row('project-two')]);
  const assigned = add(crossProject, [message('one'), message('two', 'user', { projectId: 'project-two' })]);
  assert.deepEqual(assigned.projects.map(project => readUserMessageCount(assigned, project)), [1, 1]);
});

test('display sums exact and legacy members by source while flagging only missing or ambiguous sources', () => {
  assert.deepEqual(displayMessageCount([{ source_id: 'a', source_name: 'A', user_message_count: 0, source_refs: ['s'] }]), { value: 0, incomplete: false, fallback_sources: [] });
  const mixed = displayMessageCount([{ source_id: 'a', source_name: 'A', user_message_count: 15, source_refs: ['s'] }, { source_id: 'b', source_name: 'B', source_refs: ['s', 's', 't'] }]);
  assert.deepEqual(mixed, { value: 17, incomplete: true, fallback_sources: [{ source_id: 'b', source_name: 'B' }] });
  const aliases = displayMessageCount([{ source_id: 'a', user_message_count: 5, source_refs: ['shared', 'one'] }, { source_id: 'a', user_message_count: 6, source_refs: ['shared', 'two'] }]);
  assert.deepEqual(aliases, { value: 3, incomplete: true, fallback_sources: [{ source_id: 'a', source_name: 'a' }] });
  assert.equal(displayMessageCount([{ source_id: 'a', user_message_count: 1, source_refs: ['s'] }, { source_id: 'a', user_message_count: 2, source_refs: ['t'] }]).value, 3);
});

test('curation rebinds reworded facts only when project, day fingerprint and references remain the same', () => {
  const before = add(day([row('project-one', ['s', 't'])]), [message('one', 'user', { sessionId: 's' })]);
  const revised = structuredClone(before); revised.projects[0].brief = 'New wording'; revised.projects[0].source_refs = ['t', 's', 's'];
  assert.equal(readUserMessageCount(rebindUserMessageCounts(before, revised), revised.projects[0]), 1);
  for (const mutate of [value => value.projects[0].source_refs.push('new'), value => value.projects[0].project_id = 'other', value => value.input_hash = 'different']) {
    const changed = structuredClone(before); mutate(changed); rebindUserMessageCounts(before, changed); assert.equal(readUserMessageCount(changed, changed.projects[0]), null);
  }
  assert.notEqual(hash(before.projects[0]), hash(revised.projects[0]));
});
