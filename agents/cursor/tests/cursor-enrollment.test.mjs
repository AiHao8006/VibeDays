import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import adapter from '../index.mjs';

test('native Cursor discovery uses the owning platform user-data directory', () => {
  const userHome = path.resolve('synthetic-user-home'), appData = path.join(userHome, 'AppData', 'Roaming');
  const rootFor = platform => adapter.collectorOptions('cursor', {}, { platform, userHome, ...(platform === 'win32' ? { appData } : {}) }).recordRoot;
  assert.equal(rootFor('win32'), path.join(appData, 'Cursor', 'User'));
  assert.equal(rootFor('darwin'), path.join(userHome, 'Library', 'Application Support', 'Cursor', 'User'));
  assert.equal(rootFor('linux'), path.join(userHome, '.config', 'Cursor', 'User'));
  assert.equal(adapter.documentation, 'agents/cursor/README.md');
});

test('native Cursor discovery preserves explicit and existing roots before using platform defaults', () => {
  const userHome = path.resolve('synthetic-user-home'), environment = { platform: 'darwin', userHome };
  const explicit = path.join(userHome, 'custom-user'), saved = path.join(userHome, 'saved-user'), legacy = path.join(userHome, 'legacy-user');
  const existing = { recordRoot: saved, cursorDatabasePath: path.join(legacy, 'globalStorage', 'state.vscdb') };
  assert.equal(adapter.collectorOptions('cursor', { recordRoot: explicit }, environment, existing).recordRoot, explicit);
  assert.equal(adapter.collectorOptions('cursor', {}, environment, existing).recordRoot, saved);
  assert.equal(adapter.collectorOptions('cursor', {}, environment, { cursorDatabasePath: existing.cursorDatabasePath }).recordRoot, legacy);
});
