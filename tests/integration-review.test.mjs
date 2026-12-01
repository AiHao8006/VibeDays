import test from 'node:test';
import assert from 'node:assert/strict';
import { integrationReviewPlan, integrationReviewSchema, groupsFromIntegrationReview } from '../core/integration-review.mjs';

const project = (key, extra = {}) => ({ member_key: key, source_id: key.split('/')[0], name: key.split('/')[1], kind: 'external', paths: [], briefs: [], ...extra });
const planFor = (projects, previous = [], workspaces = []) => integrationReviewPlan({ projects }, { projects: previous }, workspaces);
const schemaFor = plan => integrationReviewSchema({ type: 'object', required: ['reviews'], additionalProperties: false }, plan);
const response = plan => ({ reviews: Object.fromEntries(plan.tasks.map(unit => [unit.key, {
  ...(unit.merge_targets.length > 1 ? { merge_into: unit.key } : {}),
  ...(!unit.fixed_name ? { name: 'Semantic project name' } : {}), evidence: ['Published task evidence.'],
}])) });

test('previous cross-agent identities are one immutable unit, with no split or per-member assignment operation', () => {
  const members = ['codex-a/quantum', 'codex-b/quantum', 'cursor-a/quantum'];
  const plan = planFor(members.map(key => project(key)), [{ id: 'previous-quantum', members }]);
  assert.equal(plan.units.length, 1);
  assert.deepEqual(plan.units[0].members, members);
  const schema = schemaFor(plan), text = JSON.stringify(schema);
  for (const forbidden of ['split_decisions', 'representative_index', 'kind', 'certainty', 'merge_into']) assert.ok(!text.includes('"' + forbidden + '"'));
  assert.deepEqual(schema.properties.reviews.required, ['u0']);
  const groups = groupsFromIntegrationReview(response(plan), plan);
  assert.equal(groups.length, 1); assert.deepEqual(groups[0].members, members);
});

test('strong identities and reviewed workspaces are contracted before semantic review', () => {
  const projects = [project('a/one', { logical_project_id: 'same-product' }), project('b/two', { logical_project_id: 'same-product' }), project('c/three')];
  const plan = planFor(projects, [], [['b/two', 'c/three']]);
  assert.deepEqual(plan.units.map(unit => unit.members), [['a/one', 'b/two', 'c/three']]);
});

test('fixed directory names, kinds, coverage and unambiguous memberships require no model response', () => {
  const plan = planFor([project('a/product', { name: 'Product', paths: ['C:\\Projects\\Product'] })]);
  assert.equal(plan.tasks.length, 0); assert.deepEqual(schemaFor(plan).properties.reviews.required, []);
  assert.deepEqual(groupsFromIntegrationReview({ reviews: {} }, plan), [{ name: 'Product', kind: 'codex_project', members: ['a/product'], evidence: ['Published project identity retained by the host.'], certainty: 'independent' }]);
});

test('contrary explicit identities are never legal merge targets and require no split justification', () => {
  const projects = [project('a/one', { repository: 'github.com/fixture/one' }), project('b/two', { repository: 'github.com/fixture/two' })];
  const plan = planFor(projects, [{ id: 'old-group', members: projects.map(row => row.member_key) }]);
  assert.equal(plan.units.length, 2);
  assert.ok(plan.units.every(unit => unit.merge_targets.length === 1));
  assert.equal(groupsFromIntegrationReview(response(plan), plan).length, 2);
  const hostile = response(plan); hostile.reviews['u1'].merge_into = 'u0';
  assert.throws(() => groupsFromIntegrationReview(hostile, plan), { code: 'INVALID_INTEGRATION_REVIEW' });
});

test('allowed semantic links cannot transitively merge conflicting repositories through an unknown bridge', () => {
  const plan = planFor([project('a/one', { repository: 'github.com/fixture/one' }), project('b/bridge'), project('c/two', { repository: 'github.com/fixture/two' })]);
  const output = response(plan); output.reviews['u1'].merge_into = 'u0'; output.reviews['u2'].merge_into = 'u1';
  const groups = groupsFromIntegrationReview(output, plan);
  assert.deepEqual(groups.map(group => group.members), [['a/one', 'b/bridge'], ['c/two']]);
});

test('legal links are acyclic by construction and whole-unit merges retain every member', () => {
  const plan = planFor([project('a/one'), project('b/two'), project('c/three')]);
  for (const [index, unit] of plan.units.entries()) assert.deepEqual(unit.merge_targets, plan.units.slice(0, index + 1).map(row => row.key));
  const output = response(plan); output.reviews['u1'].merge_into = 'u0'; output.reviews['u2'].merge_into = 'u1';
  assert.deepEqual(groupsFromIntegrationReview(output, plan)[0].members, ['a/one', 'b/two', 'c/three']);
});

test('missing reviews, invented keys and attempts to write fixed metadata remain defensively rejected', () => {
  const plan = planFor([project('a/one')]);
  assert.throws(() => groupsFromIntegrationReview({ reviews: {} }, plan), { code: 'INTEGRATION_MEMBER_COVERAGE' });
  const output = response(plan); output.reviews['u0'].kind = 'codex_project';
  assert.throws(() => groupsFromIntegrationReview(output, plan), { code: 'INVALID_INTEGRATION_REVIEW' });
});

test('135 long identities fit one constrained review schema without restoring per-member authority', () => {
  const projects=Array.from({length:135},(_,index)=>project('d0123456789abcdef0123456789abcdef-codex-'+index+'/project-0123456789abcdef01234567'));
  const plan=planFor(projects),schema=schemaFor(plan);
  assert.ok(Buffer.byteLength(JSON.stringify(schema))<120000);
  assert.equal(schema.properties.reviews.required.length,135);
  assert.deepEqual(groupsFromIntegrationReview(response(plan),plan).flatMap(group=>group.members).sort(),projects.map(row=>row.member_key).sort());
});
