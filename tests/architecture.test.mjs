import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot } from '../shared/paths.mjs';

async function modules(directory) {
  const files = [];
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) files.push(...await modules(path.join(directory, entry.name)));
    else if (/\.(?:mjs|js)$/.test(entry.name)) files.push(path.join(directory, entry.name));
  }
  return files;
}

test('core depends on extension contracts rather than source, feature or browser implementations', async () => {
  for (const file of await modules(path.join(scriptsRoot, 'core'))) {
    const source = await fs.readFile(file, 'utf8');
    for (const match of source.matchAll(/(?:\bfrom\s*|\bimport\s*\()(['"])(\.[^'"\r\n]+)\1/g)) {
      const target = path.relative(scriptsRoot, path.resolve(path.dirname(file), match[2])).replaceAll('\\', '/');
      assert.equal(/^(?:agents|features|frontend|web)\//.test(target), false, `${path.basename(file)} imports implementation ${target}`);
    }
    assert.doesNotMatch(source, /sourceKind\s*(?:===|!==)\s*['"](?:codex|cursor)(?:-local)?['"]/, `${path.basename(file)} branches on a source name`);
    assert.doesNotMatch(source, /sourceKind\??\.startsWith\(['"](?:codex|cursor)/, `${path.basename(file)} branches on a source prefix`);
  }
});

test('installed entrypoints keep configuration metadata free of eager business imports', async () => {
  for (const kind of ['agents', 'features']) {
    const directory = path.join(scriptsRoot, kind);
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = path.join(directory, entry.name, 'index.mjs');
      const source = await fs.readFile(file, 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; });
      for (const match of source.matchAll(/\bfrom\s*(['"])([^'"\r\n]+)\1/g)) {
        assert.ok(match[2].startsWith('node:') || match[2].includes('/shared/'), `${kind}/${entry.name} eagerly imports business code`);
      }
    }
  }
});
