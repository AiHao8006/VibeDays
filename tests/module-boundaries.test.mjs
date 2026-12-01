import test from 'node:test';
import assert from 'node:assert/strict';
import { checkModuleBoundaries, checkSourceBoundaries, literalReferences } from '../scripts/check-boundaries.mjs';

test('shared runtime cannot import optional implementations through literal syntax forms', () => {
  for (const source of [
    "import '../features/probe/index.mjs';",
    "import probe from '../agents/probe/index.mjs';",
    "export { probe } from '../features/probe/backend/store.mjs';",
    "export * from '../agents/probe/records.mjs';",
    "const load = () => import('../features/probe/backend/review.mjs');",
    "const asset = new URL('../features/probe/web/index.js', import.meta.url);",
    "const load = require('../agents/probe/records.cjs');",
    "import '../shared/../features/probe/index.mjs';",
    'const load = () => import(`../features/probe/index.mjs`);',
  ]) assert.equal(checkSourceBoundaries('app/probe.mjs', source).violations.length, 1, source);
});

test('every runtime host layer and stable root facade obeys the same boundary', () => {
  for (const file of ['agent.mjs', 'app/probe.mjs', 'core/probe.mjs', 'shared/probe.mjs', 'web/probe.js', 'processing/probe.mjs', 'scripts/probe.mjs', '.agents/skills/vibedays/scripts/probe.mjs']) {
    const prefix = file === 'agent.mjs' ? './' : '../'.repeat(file.split('/').length - 1);
    assert.equal(checkSourceBoundaries(file, `import '${prefix}features/probe/index.mjs';`).violations.length, 1, file);
  }
});

test('extensions own their complete vertical module but cannot couple to another extension', () => {
  for (const [file, target] of [
    ['features/one/backend/store.mjs', '../../../features/two/backend/store.mjs'],
    ['features/one/backend/store.mjs', '../../../agents/probe/records.mjs'],
    ['agents/one/records.mjs', '../two/records.mjs'],
    ['agents/one/records.mjs', '../../features/probe/backend/store.mjs'],
  ]) assert.equal(checkSourceBoundaries(file, `import '${target}';`).violations.length, 1, target);
  for (const target of ['../web/project-reference.js', '../../../core/common.mjs', '../../../shared/projects.js', '../../../processing/backends/codex-cli/index.mjs']) {
    assert.deepEqual(checkSourceBoundaries('features/todo/backend/store.mjs', `import '${target}';`).violations, []);
  }
});

test('metadata descriptors reject eager business imports and permit lazy hooks', () => {
  for (const source of ["import './backend/review.mjs';", "import { hash } from '../../core/common.mjs';", "export * from './backend/store.mjs';", "const store = require('./backend/store.cjs');"]) {
    assert.equal(checkSourceBoundaries('features/probe/index.mjs', source).violations.length, 1, source);
  }
  for (const source of ["import path from 'node:path';", "import { helper } from '../../shared/helper.mjs';", "const load = () => import('./backend/review.mjs');", "const load = () => import('../../core/common.mjs');"]) {
    assert.deepEqual(checkSourceBoundaries('features/probe/index.mjs', source).violations, []);
  }
});

test('processing backends share neutral contracts without coupling to another backend', () => {
  for (const source of [
    "import '../other/index.mjs';",
    "export { invoke } from '../other/runtime.mjs';",
    "const load = () => import('../other/credentials.mjs');",
    "const load = require('../other/runtime.cjs');",
    "const resource = new URL('../other/schema.json', import.meta.url);",
  ]) assert.equal(checkSourceBoundaries('processing/backends/probe/index.mjs', source).violations.length, 1, source);
  for (const target of ['./runtime.mjs', '../../model-common.mjs', '../../receipt.mjs', '../../../core/cancellation.mjs']) {
    assert.deepEqual(checkSourceBoundaries('processing/backends/probe/index.mjs', `import '${target}';`).violations, []);
  }
});

test('shared leaf helpers cannot pull application or model execution back into uploaders', () => {
  for (const target of ['../app/server.mjs', '../core/engine.mjs', '../processing/index.mjs', '../processing/backends/probe/runtime.mjs', '../web/app.js']) {
    assert.equal(checkSourceBoundaries('shared/probe.mjs', `import '${target}';`).violations.length, 1, target);
  }
  for (const target of ['node:fs/promises', './paths.mjs', './local-files.mjs']) {
    assert.deepEqual(checkSourceBoundaries('shared/probe.mjs', `import '${target}';`).violations, []);
  }
});

test('ordinary facades and computed registry discovery are compatible', () => {
  assert.deepEqual(checkSourceBoundaries('app/modules.mjs', "export { getFeatures } from '../core/extensions.mjs';").violations, []);
  assert.deepEqual(checkSourceBoundaries('core/extensions.mjs', "import { discoverModules } from '../shared/discovery.mjs';").violations, []);
  const result = checkSourceBoundaries('shared/discovery.mjs', 'const descriptor = await import(pathToFileURL(entry).href);');
  assert.deepEqual(result.violations, []);
  assert.equal(result.unresolved.length, 1, 'Computed discovery is visible as a review limit, not rejected as an implementation dependency.');
  assert.deepEqual(literalReferences('const url = new URL(request.url);').unresolved, []);
  assert.equal(literalReferences("const asset = new URL('./web/' + file, import.meta.url);").unresolved.length, 1);
});

test('only the two exact legacy Cursor wrapper edges remain allowed', () => {
  for (const [file, target] of [['scripts/cursor.ps1', '../agents/cursor/windows.ps1'], ['scripts/cursor-start.ps1', '../agents/cursor/windows-start.ps1']]) {
    assert.deepEqual(checkSourceBoundaries(file, `& (Join-Path $PSScriptRoot '${target}')`).violations, []);
  }
  for (const [file, target] of [['scripts/cursor.ps1', '../agents/cursor/records.mjs'], ['scripts/cursor.ps1', '../agents/new/windows.ps1'], ['scripts/new.ps1', '../agents/cursor/windows.ps1']]) {
    assert.equal(checkSourceBoundaries(file, `& (Join-Path $PSScriptRoot '${target}')`).violations.length, 1);
  }
});

test('comments, prose strings and regex text do not masquerade as dependency statements', () => {
  const source = `// import '../features/probe/index.mjs';
/* export * from '../agents/probe/index.mjs'; */
const prose = "import '../features/probe/index.mjs'";
const regex = /import('..\\/features\\/probe')/;
const record = { from: '../features/probe/index.mjs' };
`;
  assert.deepEqual(literalReferences(source).references, []);
  assert.deepEqual(checkSourceBoundaries('app/probe.mjs', source).violations, []);
});

test('the current runtime tree satisfies extension ownership boundaries without executing modules', async () => {
  const result = await checkModuleBoundaries();
  assert.ok(result.files > 100);
  assert.deepEqual(result.violations, []);
});
