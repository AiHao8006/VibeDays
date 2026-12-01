import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot } from '../shared/paths.mjs';

const excludedDirectories = new Set(['.git', '.local', '.runtime', 'node_modules', 'tests', 'fixtures']);

async function markdownFiles(directory) {
  const files = [];
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const target = path.join(directory, entry.name);
    if (entry.isDirectory() && !excludedDirectories.has(entry.name)) files.push(...await markdownFiles(target));
    else if (entry.isFile() && /\.md$/i.test(entry.name)) files.push(target);
  }
  return files;
}

function withoutFencedExamples(source) {
  let fence;
  return source.split('\n').map(line => {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker?.[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = null;
      return '';
    }
    if (marker) { fence = marker; return ''; }
    return line;
  }).join('\n');
}

function localReferences(source) {
  const references = [];
  for (const match of source.matchAll(/!?\[[^\]\r\n]*\]\(\s*(<[^>\r\n]+>|[^\s)]+)(?:\s+["'][^"']*["'])?\s*\)/g)) {
    const target = match[1].startsWith('<') ? match[1].slice(1, -1) : match[1];
    references.push({ target, offset: match.index });
  }
  for (const match of source.matchAll(/\b(?:href|src)\s*=\s*["']([^"']+)["']/gi)) references.push({ target: match[1], offset: match.index });
  return references.filter(({ target }) => !/^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/i.test(target) && !/<[^>]+>/.test(target));
}

test('repository Markdown links and images resolve to existing local targets outside fenced examples', async () => {
  const failures = [];
  for (const file of (await markdownFiles(scriptsRoot)).sort()) {
    const source = withoutFencedExamples(await fs.readFile(file, 'utf8'));
    const relative = path.relative(scriptsRoot, file).replaceAll('\\', '/');
    for (const { target, offset } of localReferences(source)) {
      const line = source.slice(0, offset).split('\n').length;
      let local;
      try { local = decodeURIComponent(target.split(/[?#]/)[0]).replace(/\\([ ()])/g, '$1'); }
      catch { failures.push(`${relative}:${line} Invalid URL encoding: ${target}`); continue; }
      if (!local) continue;
      const resolved = path.resolve(path.dirname(file), local);
      const fromRoot = path.relative(scriptsRoot, resolved);
      if (path.isAbsolute(fromRoot) || fromRoot === '..' || fromRoot.startsWith('..' + path.sep)) {
        failures.push(`${relative}:${line} Outside repository: ${target}`);
        continue;
      }
      const exists = await fs.stat(resolved).then(() => true, error => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
        throw error;
      });
      if (!exists) failures.push(`${relative}:${line} Missing target: ${target}`);
    }
  }
  assert.deepEqual(failures, [], 'Broken repository documentation references:\n' + failures.join('\n'));
});
