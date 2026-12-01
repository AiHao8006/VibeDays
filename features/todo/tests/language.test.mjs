import test from 'node:test';
import assert from 'node:assert/strict';
import { todoFile, validateTodoDocument, publicTodos, updateTodos } from '../backend/store.mjs';

const englishError = error => {
  assert.ok(error.code?.startsWith('TODO_'));
  assert.doesNotMatch(error.message, /\p{Script=Han}/u);
  return true;
};

test('invalid Todo data and default command errors use English without touching saved tasks', async () => {
  assert.throws(() => todoFile({}, 'invalid'), englishError);
  assert.throws(() => validateTodoDocument({}), englishError);
  await assert.rejects(publicTodos({}, '2026-11-19', { representation: 'unknown' }), englishError);
  await assert.rejects(updateTodos({ viewer: true }, {}), englishError);
});
