import test from 'node:test';
import assert from 'node:assert/strict';
import { validateGrokOutput } from '../model-common.mjs';

test('nested semantic decision branches exclude fields fixed by a negative decision', () => {
  const schema = { type: 'object', additionalProperties: false, required: ['decision'], properties: { decision: { anyOf: [
    { type: 'object', additionalProperties: false, required: ['accepted', 'reason', 'evidence'], properties: { accepted: { type: 'boolean', enum: [true] }, reason: { type: 'string' }, evidence: { type: 'array', minItems: 1, items: { type: 'string' } } } },
    { type: 'object', additionalProperties: false, required: ['accepted', 'reason'], properties: { accepted: { type: 'boolean', enum: [false] }, reason: { type: 'string' } } },
  ] } } };
  for (const decision of [{ accepted: false, reason: 'No supporting result.' }, { accepted: true, reason: 'Published result.', evidence: ['source'] }]) assert.deepEqual(validateGrokOutput({ decision }, schema), { decision });
  for (const decision of [{ accepted: false, reason: 'No.', evidence: [] }, { accepted: true, reason: 'Yes.', evidence: [] }, { accepted: true, reason: 'Yes.' }]) assert.throws(() => validateGrokOutput({ decision }, schema), { code: 'GROK_RESULT_SCHEMA_INVALID' });
});

test('branch validation retains sibling restrictions and never swallows an invalid schema reference', () => {
  assert.throws(() => validateGrokOutput(2, { anyOf: [{ type: 'number' }], enum: [1] }), { code: 'GROK_RESULT_SCHEMA_INVALID' });
  assert.throws(() => validateGrokOutput({}, { anyOf: [{ $ref: '#/$defs/missing' }, { type: 'object' }] }), { code: 'GROK_SCHEMA_REFERENCE_INVALID' });
});
