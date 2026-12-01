import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { summaryModelContract, bindSummaryModelResult } from '../core/summary-model-contract.mjs';
import { validateSummary } from '../core/summarizer.mjs';

const template = JSON.parse(await fs.readFile(new URL('../schemas/summary.schema.json', import.meta.url), 'utf8'));
const attributedTemplate = JSON.parse(await fs.readFile(new URL('../schemas/integration-summary.schema.json', import.meta.url), 'utf8'));
const facts = { brief: 'An attempted fix remains unverified.', work: ['Reviewed a synthetic input.'], results: [], blockers: ['No device test.'], next_steps: [] };
const row = (id, name, refs, sources) => ({ project_id: id, project_name: name, ...structuredClone(facts), source_refs: refs, ...(sources ? { item_sources: Object.fromEntries(['brief', 'work', 'results', 'blockers', 'next_steps'].map(field => [field, (field === 'brief' ? [facts.brief] : facts[field]).map(() => [...sources])])) } : {}) });

test('reduce targets are required fixed keys while names, identities and complete source unions belong to the host', () => {
  const materials = [row('one', 'First', ['a']), row('one', 'First', ['b', 'a']), row('two', 'Second', ['c'])];
  const contract = summaryModelContract('reduce', materials, [{ id: 'unused', name: 'No material' }], template);
  assert.deepEqual(contract.schema.properties.projects.required, ['one', 'two']);
  for (const schema of Object.values(contract.schema.properties.projects.properties)) {
    for (const key of ['project_id', 'project_name', 'source_refs']) assert.ok(!Object.hasOwn(schema.properties, key));
    assert.equal(schema.additionalProperties, false);
  }
  const result = bindSummaryModelResult({ projects: { one: facts, two: facts } }, contract);
  assert.deepEqual(result.projects.map(item => [item.project_id, item.project_name, item.source_refs]), [['one', 'First', ['a', 'b']], ['two', 'Second', ['c']]]);
  validateSummary(result);
  assert.throws(() => bindSummaryModelResult({ projects: { one: { ...facts, project_name: 'Unauthorized' }, two: facts } }, contract), { code: 'INVALID_PROJECT_SCHEMA' });
  assert.throws(() => bindSummaryModelResult({ projects: { one: facts } }, contract), { code: 'SOURCE_COVERAGE_MISSING' });
});

test('legacy summary envelopes cannot rename fixed projects or change fixed reference coverage', () => {
  const contract = summaryModelContract('reduce', [row('one', 'Trusted name', ['a', 'b'])], [], template);
  const result = bindSummaryModelResult({ projects: [row('one', 'Model rename', ['fabricated'])] }, contract);
  assert.equal(result.projects[0].project_name, 'Trusted name');
  assert.deepEqual(result.projects[0].source_refs, ['a', 'b']);
});

test('map schemas allow naming only genuinely unnamed targets and host-bind unassigned session coverage', () => {
  const contract = summaryModelContract('map', [{ project_id: 'fixed', project_name: null, session_id: 'one' }, { project_id: 'named', session_id: 'two' }, { project_id: null, session_id: 'loose' }], [{ id: 'fixed', name: null }, { id: 'named', name: 'Native directory' }], template);
  assert.ok(Object.hasOwn(contract.schema.properties.projects.properties.fixed.properties, 'project_name'));
  assert.ok(!Object.hasOwn(contract.schema.properties.projects.properties.named.properties, 'project_name'));
  assert.deepEqual(contract.schema.properties.topics.required, ['loose']);
  for (const key of ['source_refs', 'project_id']) assert.ok(!Object.hasOwn(contract.schema.properties.topics.properties.loose.properties, key));
  const result = bindSummaryModelResult({ projects: { fixed: { ...facts, project_name: 'Actual research topic' }, named: facts }, topics: { loose: { ...facts, project_name: 'Travel' } } }, contract);
  assert.equal(result.projects[0].project_name, 'Actual research topic');
  assert.deepEqual(result.projects[1].source_refs, ['two']);
  assert.match(result.projects[2].project_id, /^topic-session-[0-9a-f]{24}$/);
  assert.deepEqual(result.projects[2].source_refs, ['loose']);
  const replay = summaryModelContract('map', [{ project_id: null, session_id: 'loose' }], [], template);
  assert.equal(bindSummaryModelResult({ projects: {}, topics: { loose: { ...facts, project_name: 'Different authored name' } } }, replay).projects[0].project_id, result.projects[2].project_id);
  const nextDay = summaryModelContract('map', [{ project_id: null, session_id: 'loose' }], [{ id: result.projects[2].project_id, name: 'Published topic title' }], template);
  assert.ok(!Object.hasOwn(nextDay.schema.properties.topics.properties.loose.properties, 'project_name'));
  const continued = bindSummaryModelResult({ projects: {}, topics: { loose: facts } }, nextDay);
  assert.equal(continued.projects[0].project_name, 'Published topic title');
  assert.equal(bindSummaryModelResult({ projects: [row('topic-model-changed', 'Unauthorized new title', ['loose'])] }, nextDay).projects[0].project_name, 'Published topic title');
});

test('a single supporting member makes attribution deterministic and removes citation controls from the model', () => {
  const key = 'source-one/project-one', contract = summaryModelContract('reduce', [row('one', 'First', ['a'], [key])], [], attributedTemplate, { itemSources: true });
  const schema = contract.schema.properties.projects.properties.one;
  assert.equal(schema.properties.brief.type, 'string');
  assert.ok(!Object.hasOwn(schema.properties, 'item_sources'));
  const result = bindSummaryModelResult({ projects: { one: facts } }, contract);
  assert.deepEqual(result.projects[0].item_sources.work, [[key]]);
  assert.deepEqual(result.projects[0].item_sources.brief, [[key]]);
  validateSummary(result, { itemSources: { allowed: new Set([key]), required: true }, known: new Map([['one', 'First']]), allowedRefs: new Set(['a']), assignments: new Map([['a', new Set(['one'])]]), requiredPairs: new Set(['one\0a']) });
});

test('multiple supporting members attach citations to each authored sentence instead of parallel editable arrays', () => {
  const keys = ['source-one/project-one', 'source-two/project-two'];
  const contract = summaryModelContract('reduce', [row('one', 'First', ['a'], [keys[0]]), row('one', 'First', ['b'], [keys[1]])], [], attributedTemplate, { itemSources: true });
  const schema = contract.schema.properties.projects.properties.one;
  assert.deepEqual(schema.properties.work.items.properties.sources.items.enum, keys);
  assert.ok(!Object.hasOwn(schema.properties, 'item_sources'));
  const authored = Object.fromEntries(['brief', 'work', 'results', 'blockers', 'next_steps'].map(field => [field, field === 'brief' ? { text: facts.brief, sources: keys } : facts[field].map(text => ({ text, sources: [keys[0]] }))]));
  const result = bindSummaryModelResult({ projects: { one: authored } }, contract);
  assert.deepEqual(result.projects[0].item_sources.brief, [keys]);
  assert.deepEqual(result.projects[0].item_sources.work, [[keys[0]]]);
  assert.deepEqual(result.projects[0].work, facts.work);
});
