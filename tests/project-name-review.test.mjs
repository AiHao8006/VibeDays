import test from 'node:test';
import assert from 'node:assert/strict';
import { applyProjectNameReview, prepareProjectNameReview } from '../core/project-name-review.mjs';

function fixture() {
  const projects = ['one', 'two'].map(source => ({ member_key: source + '/product', source_id: source, name: 'Shared product', kind: 'codex_project', paths: [], repository: null, logical_project_id: null, briefs: [{ date: '2026-11-30', brief: 'Worked on the same named product in a synthetic fixture.' }] }));
  const input = { projects }, groups = projects.map(project => ({ name: project.name, kind: project.kind, members: [project.member_key], certainty: 'independent', evidence: ['Primary review retained this member.'] }));
  const review = prepareProjectNameReview(input, groups, 32768);
  return { input, groups, review };
}
const decision = { decision: 'same', left_brief: 0, right_brief: 0, reason: 'Both supplied fixture briefs identify the same product.' };

test('focused project review fixes candidate identities and citation bounds in its generated schema', () => {
  const { input, groups, review } = fixture();
  assert.equal(review.candidates.length, 1);
  assert.deepEqual(review.schema.properties.reviews.required, ['0']);
  assert.equal(review.schema.properties.reviews.additionalProperties, false);
  const row = review.schema.properties.reviews.properties['0'];
  assert.deepEqual(row.required, ['decision', 'left_brief', 'right_brief', 'reason']);
  assert.equal(Object.hasOwn(row.properties, 'candidate'), false);
  assert.deepEqual(row.properties.left_brief.enum, [-1, 0]);
  assert.deepEqual(row.properties.right_brief.enum, [-1, 0]);
  const result = applyProjectNameReview({ reviews: { 0: decision } }, review, groups, input);
  assert.equal(result.length, 1);
  assert.deepEqual(result[0].members, input.projects.map(project => project.member_key));
});

test('focused project review rejects model attempts to replace candidate identity or citation bounds', () => {
  const { input, groups, review } = fixture();
  for (const output of [
    { reviews: {} },
    { reviews: { 1: decision } },
    { reviews: { 0: { ...decision, candidate: 0 } } },
    { reviews: { 0: { ...decision, left_brief: 1 } } },
    { reviews: [{ candidate: 0, ...decision }, { candidate: 0, ...decision }] },
  ]) assert.throws(() => applyProjectNameReview(output, review, groups, input), { code: 'INVALID_INTEGRATION_NAME_REVIEW' });
});
