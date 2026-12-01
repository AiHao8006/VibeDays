import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// A maintenance check for literal dependencies, not a JavaScript parser or a
// security sandbox. Computed imports/resources and behavioral name branches
// still require review. Never import an installed descriptor while checking it.
const defaultRoot = fileURLToPath(new URL('../', import.meta.url));
const sourceExtensions = new Set(['.mjs', '.js', '.cjs', '.ps1', '.sh', '.cmd']);
const excludedDirectories = new Set(['.git', '.local', '.runtime', 'node_modules', 'tests', 'fixtures', 'history']);
const runtimeDirectories = new Set(['app', 'core', 'shared', 'web', 'agents', 'features', 'processing', 'scripts']);
const legacyWrappers = new Map([
  ['scripts/cursor.ps1', 'agents/cursor/windows.ps1'],
  ['scripts/cursor-start.ps1', 'agents/cursor/windows-start.ps1'],
]);
const slash = value => value.replaceAll('\\', '/');
const owner = file => /^(?:agents|features)\/[^/]+/.exec(file)?.[0] || null;
const backendOwner = file => /^processing\/backends\/[^/]+/.exec(file)?.[0] || null;
const lineAt = (source, offset) => source.slice(0, offset).split('\n').length;

function quoted(source, start) {
  const quote = source[start];
  let value = '', index = start + 1, computed = false;
  for (; index < source.length; index++) {
    const character = source[index];
    if (character === quote) return { value: computed ? null : value, end: index + 1 };
    if (quote === '`' && character === '$' && source[index + 1] === '{') computed = true;
    if (character !== '\\') { value += character; continue; }
    const escaped = source[++index];
    if (escaped === '\n') continue;
    if (escaped === '\r') { if (source[index + 1] === '\n') index++; continue; }
    const hex = escaped === 'x' ? source.slice(index + 1, index + 3) : escaped === 'u' ? source.slice(index + 1, index + 5) : '';
    if (hex && new RegExp(`^[0-9a-f]{${hex.length}}$`, 'i').test(hex)) { value += String.fromCharCode(parseInt(hex, 16)); index += hex.length; }
    else value += ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v' })[escaped] ?? escaped ?? '';
  }
  return { value: null, end: index };
}

// Tokenize enough syntax to distinguish actual import/export/resource forms
// from comments, strings and ordinary regular expressions. Template expressions
// are intentionally opaque and are reported as computed when used as a target.
function tokens(source) {
  const result = [];
  for (let index = 0; index < source.length;) {
    const start = index, character = source[index];
    if (/\s/.test(character)) { index++; continue; }
    if (source.startsWith('//', index)) { index = source.indexOf('\n', index + 2); if (index < 0) break; continue; }
    if (source.startsWith('/*', index)) { const end = source.indexOf('*/', index + 2); index = end < 0 ? source.length : end + 2; continue; }
    if (['"', "'", '`'].includes(character)) {
      const literal = quoted(source, index); result.push({ type: 'string', value: literal.value, start }); index = literal.end; continue;
    }
    // A slash after an expression opener normally begins a regex literal.
    const previous = result.at(-1)?.value;
    if (character === '/' && (previous == null || /^(?:[=(:,[!&|?;{}]|return|throw|case|yield|=>)$/.test(previous))) {
      let inClass = false; index++;
      for (; index < source.length; index++) {
        if (source[index] === '\\') { index++; continue; }
        if (source[index] === '[') inClass = true;
        if (source[index] === ']') inClass = false;
        if (source[index] === '/' && !inClass) { index++; while (/[a-z]/i.test(source[index] || '')) index++; break; }
        if (source[index] === '\n') break;
      }
      result.push({ type: 'regex', value: '', start }); continue;
    }
    const word = /^[\w$]+/.exec(source.slice(index));
    if (word) { result.push({ type: 'word', value: word[0], start }); index += word[0].length; }
    else { result.push({ type: 'punct', value: character, start }); index++; }
  }
  return result;
}

export function literalReferences(source) {
  const list = tokens(source), references = [], unresolved = [];
  const value = index => list[index]?.value;
  const add = (index, kind, literal, complete = true) => {
    const item = { kind, line: lineAt(source, list[index].start) };
    if (literal?.type === 'string' && literal.value != null && complete) references.push({ ...item, specifier: literal.value });
    else unresolved.push(item);
  };
  for (let index = 0; index < list.length; index++) {
    const token = list[index];
    if (token.type !== 'word' || value(index - 1) === '.') continue;
    if (token.value === 'import') {
      if (value(index + 1) === '.') continue;
      if (value(index + 1) === '(') add(index, 'dynamic-import', list[index + 2], [')', ','].includes(value(index + 3)));
      else if (list[index + 1]?.type === 'string') add(index, 'static-import', list[index + 1]);
      else for (let end = index + 1; end < list.length && value(end) !== ';'; end++) {
        if (value(end) === 'from' && list[end + 1]?.type === 'string') { add(index, 'static-import', list[end + 1]); break; }
      }
    } else if (token.value === 'export' && ['{', '*'].includes(value(index + 1))) {
      for (let end = index + 1; end < list.length && value(end) !== ';'; end++) {
        if (value(end) === 'from' && list[end + 1]?.type === 'string') { add(index, 'export-from', list[end + 1]); break; }
      }
    } else if (token.value === 'require' && value(index + 1) === '(') {
      add(index, 'require', list[index + 2], value(index + 3) === ')');
    } else if (token.value === 'new' && value(index + 1) === 'URL' && value(index + 2) === '(') {
      let end = index + 3, depth = 1;
      for (; end < list.length && depth; end++) {
        if (value(end) === '(') depth++;
        if (value(end) === ')') depth--;
      }
      const argumentsList = list.slice(index + 3, end - 1).map(part => part.value);
      const base = argumentsList.findIndex((part, offset) => part === ',' && argumentsList.slice(offset + 1).join('') === 'import.meta.url');
      // Ordinary network URL parsing is unrelated to code/resource ownership.
      if (base >= 0) add(index, 'resource-url', list[index + 3], base === 1);
    }
  }
  return { references, unresolved };
}

function localTarget(file, specifier) {
  if (!specifier.startsWith('.')) return null;
  return path.posix.normalize(path.posix.join(path.posix.dirname(file), slash(specifier).split(/[?#]/, 1)[0]));
}

export function checkSourceBoundaries(file, source) {
  file = slash(file);
  const shell = ['.ps1', '.sh', '.cmd'].includes(path.posix.extname(file));
  const extracted = shell ? { references: [], unresolved: [] } : literalReferences(source);
  if (shell) {
    // Shell paths are reviewed literal wrapper routes; this is not a shell parser.
    for (const match of source.matchAll(/(['"])((?:\.\.?[\\/])[^'"\r\n]*)\1/g)) {
      extracted.references.push({ kind: 'wrapper-path', specifier: match[2], line: lineAt(source, match.index) });
    }
  }
  const violations = [], sourceOwner = owner(file), sourceBackend = backendOwner(file);
  const descriptor = /^(?:agents|features)\/[a-z][a-z0-9-]*\/index\.mjs$/.test(file);
  for (const reference of extracted.references) {
    const target = localTarget(file, reference.specifier), targetOwner = target && owner(target);
    const problem = message => violations.push({ file, line: reference.line, kind: reference.kind, target: target || reference.specifier, message });
    if (targetOwner && sourceOwner !== targetOwner && legacyWrappers.get(file) !== target) {
      problem(sourceOwner ? 'An extension cannot depend directly on another agent or feature.' : 'Shared runtime code must use discovered contracts instead of an agent or feature implementation.');
    }
    if (sourceBackend && backendOwner(target || '') && sourceBackend !== backendOwner(target)) {
      problem('A processing backend cannot depend directly on another backend; share neutral processing helpers instead.');
    }
    if (file.startsWith('shared/') && target && !targetOwner && !target.startsWith('shared/')) {
      problem('Shared helpers must remain independent of application, core and module implementations.');
    }
    if (descriptor && ['static-import', 'export-from', 'require'].includes(reference.kind) && !reference.specifier.startsWith('node:') && !target?.startsWith('shared/')) {
      problem('Descriptor metadata must not eagerly load business code; use a lazy hook.');
    }
  }
  return { references: extracted.references, unresolved: extracted.unresolved.map(item => ({ file, ...item })), violations };
}

export async function checkModuleBoundaries({ root = defaultRoot } = {}) {
  const files = [];
  async function visit(directory, relative = '') {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue; // Discovery/release checks own link safety.
      const child = relative ? relative + '/' + entry.name : entry.name;
      if (entry.isDirectory()) {
        if (excludedDirectories.has(entry.name) || !relative && !runtimeDirectories.has(entry.name) && entry.name !== '.agents') continue;
        await visit(path.join(directory, entry.name), child);
      } else if (entry.isFile() && sourceExtensions.has(path.extname(entry.name))) files.push(child);
    }
  }
  await visit(root);
  const violations = [], unresolved = [];
  let referenceCount = 0;
  for (const file of files.sort()) {
    const result = checkSourceBoundaries(file, await fs.readFile(path.join(root, file), 'utf8'));
    violations.push(...result.violations); unresolved.push(...result.unresolved); referenceCount += result.references.length;
  }
  return { files: files.length, references: referenceCount, violations, unresolved };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const result = await checkModuleBoundaries();
  if (process.argv.includes('--json')) process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  else {
    for (const item of result.violations) process.stderr.write(`${item.file}:${item.line} ${item.message} (${item.target})\n`);
    process.stdout.write(`Module boundaries: ${result.violations.length ? 'FAIL' : 'PASS'}; ${result.files} runtime source files, ${result.references} literal references.\n`);
    process.stdout.write(`${result.unresolved.length} computed import/resource expressions remain subject to manual review (--json lists their locations).\n`);
  }
  if (result.violations.length) process.exitCode = 1;
}
