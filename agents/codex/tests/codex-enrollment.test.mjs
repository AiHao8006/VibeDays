import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import adapter from '../index.mjs';

test('Codex home detection respects explicit and saved roots before a custom environment home', () => {
  const original = process.env.CODEX_HOME;
  const custom = path.resolve('synthetic-custom-codex-home'), userHome = path.resolve('synthetic-user');
  const explicit = path.resolve('synthetic-explicit-root'), saved = path.resolve('synthetic-saved-root');
  try {
    process.env.CODEX_HOME = custom;
    assert.equal(adapter.collectorOptions('codex', {}, { userHome }).recordRoot, custom);
    assert.equal(adapter.collectorOptions('codex', { recordRoot: explicit }, { userHome }).recordRoot, explicit);
    assert.equal(adapter.collectorOptions('codex', {}, { userHome }, { recordRoot: saved }).recordRoot, saved);
    assert.equal(adapter.collectorOptions('codex', {}, { userHome }, { codexHome: saved }).recordRoot, saved);
    assert.equal(adapter.collectorOptions('codex', {}, { userHome, codexHome: explicit }).recordRoot, explicit);
    delete process.env.CODEX_HOME;
    assert.equal(adapter.collectorOptions('codex', {}, { userHome }).recordRoot, path.join(userHome, '.codex'));
  } finally {
    if (original === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = original;
  }
});
