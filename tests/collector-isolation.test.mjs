import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot } from '../shared/paths.mjs';
import { getDefaultAgents } from '../core/extensions.mjs';
import { literalReferences } from '../scripts/check-boundaries.mjs';
import { assertCollectorPath } from '../core/collector-path.mjs';
import { normalizeRepositoryIdentity } from '../shared/repository-identity.mjs';
import { readCursorSnapshot } from '../agents/cursor/checkpoint.mjs';

const localTarget = (file, specifier) => specifier.startsWith('.')
  ? path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier)) : null;

test('collector helpers retain the exact legacy exports after extraction', async () => {
  const [engine, packet, cursor] = await Promise.all([import('../core/engine.mjs'), import('../core/source-packet.mjs'), import('../agents/cursor/records.mjs')]);
  assert.equal(engine.assertCollectorPath, assertCollectorPath);
  assert.equal(packet.normalizeRepositoryIdentity, normalizeRepositoryIdentity);
  assert.equal(cursor.readCursorSnapshot, readCursorSnapshot);
});

test('registered upload entrypoints do not eagerly load model execution or legacy publication workflows', async () => {
  const pending = ['core/records/collector.mjs'], visited = new Set();
  // Discovery loads metadata only. Include each real upload hook's literal lazy
  // imports, then follow its static dependency closure without executing it.
  // Deeper conditional/computed imports still require behavioral adapter tests.
  for (const adapter of getDefaultAgents()) {
    const entry = `agents/${adapter.id}/index.mjs`;
    pending.push(entry);
    for (const hook of [adapter.collectRecords, adapter.recordsConfig]) {
      if (!hook) continue;
      for (const reference of literalReferences(String(hook)).references) {
        const target = localTarget(entry, reference.specifier);
        if (target && /\.[cm]?js$/.test(target)) pending.push(target);
      }
    }
  }
  while (pending.length) {
    const file = pending.shift();
    if (visited.has(file)) continue;
    visited.add(file);
    const source = await fs.readFile(path.join(scriptsRoot, file), 'utf8');
    for (const reference of literalReferences(source).references) {
      if (!['static-import', 'export-from'].includes(reference.kind)) continue;
      const target = localTarget(file, reference.specifier);
      if (target && /\.[cm]?js$/.test(target)) pending.push(target);
    }
  }
  const execution = [...visited].filter(file =>
    /^processing\/(?:index|grok|grok-runtime|session-api-runtime)\.mjs$/.test(file) ||
    /^processing\/backends\/[^/]+\/index\.mjs$/.test(file) ||
    /^core\/(?:engine|source-packet|summarizer|integration|workflow)\.mjs$/.test(file));
  assert.deepEqual(execution, [], `Uploader imports model/publication code: ${execution.join(', ')}`);
});
