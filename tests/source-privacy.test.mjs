import test from 'node:test';
import assert from 'node:assert/strict';
import { checkSourcePaths, trackedSourcePaths } from '../scripts/check-source-privacy.mjs';

test('force-added private directories and maintainer-only files fail regardless of depth or case', () => {
  const paths = [
    '.local/config.json', 'features/example/.LOCAL/records/log.txt', '.codex/auth.json', '.aws/credentials',
    'nested/.release-prep/export.json', 'AIdiaryData/README.md', 'nested/VibeDaysData/published/day.md',
    'AIdiaryData', 'VibeDaysData', '.local', // Gitlinks can enumerate directory names without a trailing slash.
    '开源准备清单.md', 'notes/旧安装切换步骤.md', 'notes/隐私审计.md',
  ];
  assert.deepEqual(checkSourcePaths(paths).violations.map(item => item.path), paths);
});

test('credential and actual environment configuration names cannot be committed as public fixtures', () => {
  const paths = ['auth.json', 'nested/auth-source.json', 'nested/config.json', 'credentials.json', 'Credentials.yaml', 'tokens.json', '.env', 'nested/.env.local', 'nested/.env.production'];
  assert.equal(checkSourcePaths(paths).violations.length, paths.length);
});

test('public agent instructions, schemas, code and explicit configuration templates remain allowed', () => {
  const paths = [
    '.agents/skills/vibedays/SKILL.md', '.cursor/rules/vibedays.mdc', 'agents/codex/README.md',
    'core/records/config.mjs', 'schemas/config.schema.json', 'docs/PRIVATE_CONFIGURATION.md',
    'tests/source-privacy.test.mjs', 'agents/imported/schemas/export.json', 'features/example/data/model.js',
    'config.example.json', 'credentials.example.json', '.env.example', 'examples/.env.sample', '.env.template',
  ];
  assert.deepEqual(checkSourcePaths(paths), { checked: paths.length, violations: [] });
});

test('tracked enumeration uses NUL delimiters and never includes ignored runtime files or reads their contents', () => {
  const calls = [];
  const paths = trackedSourcePaths({ root: '/synthetic-source', execute: (...args) => { calls.push(args); return 'README.md\0notes/space name.md\0'; } });
  assert.deepEqual(paths, ['README.md', 'notes/space name.md']);
  assert.equal(calls[0][0], 'git');
  assert.deepEqual(calls[0][1].slice(2), ['ls-files', '-z']);
  assert.deepEqual(calls[0][2], { encoding: 'utf8' });
});

test('stable validation enumerates the exact candidate tree even when main has advanced', () => {
  const revision = 'a'.repeat(40), calls = [];
  const paths = trackedSourcePaths({ root: '/synthetic-source', revision, execute: (...args) => { calls.push(args); return '.local/private.txt\0'; } });
  assert.deepEqual(calls[0][1].slice(2), ['ls-tree', '-r', '--name-only', '-z', revision]);
  assert.equal(checkSourcePaths(paths).violations.length, 1);
  assert.throws(() => trackedSourcePaths({ revision: 'main' }), /immutable/);
});
