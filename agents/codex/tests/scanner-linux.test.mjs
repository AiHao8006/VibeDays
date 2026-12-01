import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { scriptsRoot, workspaceRoot, hash, atomicJson, inside, normalizeSourcePath } from '../../../core/common.mjs';
import { collectSnapshot, parseRecords, deduplicateMessages, SOURCE_CACHE_VERSION, normalizePath } from '../scanner.mjs';
import { readCodexProjects } from '../projects.mjs';

const beforeBoundary = '2026-10-11T19:59:59.999Z';
const afterBoundary = '2026-10-11T20:00:00.000Z';
const event = (type, payload, timestamp = beforeBoundary) => ({ type, payload, timestamp });
const user = (id, text, timestamp) => event('response_item', { type: 'message', id, role: 'user', content: [{ type: 'input_text', text }] }, timestamp);

async function fixture(t) {
  const base = path.join(scriptsRoot, '.local', 'scanner-linux-tests');
  await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, 'case-'));
  const config = { scriptsRoot, workspaceRoot, codexHome: path.join(root, 'source'), runtimeRoot: path.join(root, 'runtime'), timezone: 'Asia/Shanghai', dayBoundaryHour: 4 };
  await fs.mkdir(path.join(config.codexHome, 'sessions'), { recursive: true });
  t.after(async () => { assert.ok(inside(base, root)); await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  return { root, config };
}

async function repository(directory, remote) {
  await fs.mkdir(path.join(directory, '.git'), { recursive: true });
  await fs.writeFile(path.join(directory, '.git', 'config'), '[remote "origin"]\n\turl = ' + remote + '\n');
  return directory;
}

async function rollout(config, id, cwd, messages) {
  const file = path.join(config.codexHome, 'sessions', id + '.jsonl');
  const rows = [event('session_meta', { id, cwd, timestamp: beforeBoundary, source: 'cli', thread_source: 'user' }), ...messages];
  await fs.writeFile(file, rows.map(value => JSON.stringify(value)).join('\n') + '\n');
  return file;
}

test('real Linux message shapes retain Text completions and legacy replies while excluding internal materials', () => {
  const parsed = parseRecords([
    user('request', '<codex_internal_context>PRIVATE_INTERNAL</codex_internal_context>\n真实请求。'),
    event('event_msg', { type: 'item_completed', item: { type: 'AgentMessage', id: 'reply', phase: 'final_answer', content: [{ type: 'Text', text: '真实结果。' }] } }),
    event('event_msg', { type: 'agent_message', message: '旧版真实结果。', phase: 'final_answer' }, afterBoundary),
    event('response_item', { type: 'message', role: 'assistant', phase: 'analysis', content: [{ type: 'output_text', text: 'PRIVATE_THOUGHT' }] }),
    event('response_item', { type: 'agent_message', content: [{ type: 'text', text: 'PRIVATE_AGENT_CONTEXT' }] }),
    event('response_item', { type: 'function_call_output', output: 'PRIVATE_TOOL_OUTPUT' }),
    event('compacted', { message: 'PRIVATE_COMPACTION' }),
  ]);
  assert.deepEqual(deduplicateMessages(parsed.messages).map(row => row.text), ['真实请求。', '真实结果。', '旧版真实结果。']);
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.filterStats.reasoning, 1);
  assert.equal(parsed.filterStats.tools_and_outputs, 1);
  assert.equal(parsed.filterStats.internal_context, 2);
  assert.ok(!JSON.stringify(parsed.messages).includes('PRIVATE_'));
});

test('unsupported images and missing legacy assistant phases disclose partial coverage without guessing text', () => {
  const parsed = parseRecords([
    event('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '查看这张图。' }, { type: 'input_image', image_url: 'PRIVATE_IMAGE' }] }),
    event('event_msg', { type: 'agent_message', message: 'PRIVATE_UNKNOWN_REPLY' }),
    event('event_msg', { type: 'item_completed', item: { type: 'AgentMessage', phase: 'commentary', content: [{ text: '无类型的明确文本。' }] } }),
  ]);
  assert.deepEqual(parsed.messages.map(row => row.text), ['查看这张图。', '无类型的明确文本。']);
  assert.deepEqual(parsed.errors.map(row => row.code), ['unsupported_message_content', 'unknown_assistant_phase']);
  assert.ok(!JSON.stringify(parsed.messages).includes('PRIVATE_'));
});

test('empty Linux native project tables use exact cwd and Git identity, preserving case and separate same names', async t => {
  const { root, config } = await fixture(t);
  const upper = await repository(path.join(root, 'Checkout'), 'git@github.com:Example/Shared.git');
  // Linux can use two case-distinct real directories; a case-folding host
  // must not overwrite the first fixture's remote while creating the second.
  const caseSensitive = await fs.stat(path.join(root, 'checkout')).then(() => false, error => { if (error.code === 'ENOENT') return true; throw error; });
  const lower = await repository(path.join(root, caseSensitive ? 'checkout' : path.join('other', 'Checkout')), 'https://github.com/example/different.git');
  if (!caseSensitive) t.diagnostic('The fixture filesystem folds case; distinct checkout directories are used for repository-identity validation.');
  const alias = await repository(path.join(root, 'copy'), 'https://user:FAKE_PRIVATE_PASSWORD@github.com/EXAMPLE/SHARED.git?ignored=1');
  const db = new DatabaseSync(path.join(config.codexHome, 'state_5.sqlite'));
  db.exec('CREATE TABLE projects(id TEXT,name TEXT,position INTEGER); CREATE TABLE project_roots(project_id TEXT,path TEXT,position INTEGER); CREATE TABLE threads(id TEXT,cwd TEXT,project_id TEXT,source TEXT);');
  for (const [id, cwd] of [['upper', upper], ['lower', lower], ['alias', alias]]) db.prepare('INSERT INTO threads VALUES(?,?,NULL,?)').run(id, cwd, '"cli"');
  db.close();
  const sourceBefore = hash(await fs.readFile(path.join(config.codexHome, 'state_5.sqlite')));
  const catalog = await readCodexProjects(config);
  assert.equal(catalog.projects.length, 2);
  const first = catalog.resolveMembership('upper'), second = catalog.resolveMembership('lower'), copy = catalog.resolveMembership('alias');
  assert.equal(first.status, 'unknown');
  assert.equal(first.evidence[0].source, 'directory_fallback');
  assert.notEqual(first.project_id, second.project_id);
  assert.equal(first.project_id, copy.project_id);
  assert.equal(catalog.byIdentity.get(first.project_id).repository, 'github.com/example/shared');
  assert.ok(!JSON.stringify(catalog.projects).includes('FAKE_PRIVATE_PASSWORD'));
  assert.equal(hash(await fs.readFile(path.join(config.codexHome, 'state_5.sqlite'))), sourceBefore);
  assert.notEqual(normalizePath(upper), normalizePath(lower));
  assert.notEqual(normalizeSourcePath('/tmp/Checkout', 'linux'), normalizeSourcePath('/tmp/checkout', 'linux'));
  assert.equal(normalizeSourcePath('C:/tmp/Checkout', 'win32'), normalizeSourcePath('c:/tmp/checkout', 'win32'));
});

test('parallel sessions retain identical messages; 04:00 append recovery and obsolete parser caches are incremental', async t => {
  const { root, config } = await fixture(t);
  const cwd = await repository(path.join(root, 'project'), 'git@github.com:Example/Project.git');
  const one = await rollout(config, 'one', cwd, [user('same-id', '并行请求。')]);
  const two = await rollout(config, 'two', cwd, [user('same-id', '并行请求。')]);
  const before = [hash(await fs.readFile(one)), hash(await fs.readFile(two))];
  const first = await collectSnapshot(config);
  assert.equal(first.days[0].date, '2026-10-11');
  assert.deepEqual(first.days[0].messages.map(row => row.sessionId), ['one', 'two']);
  assert.equal(first.stats.reparsedFiles, 2);
  const cached = await collectSnapshot(config);
  assert.equal(cached.stats.cachedFiles, 2);
  assert.equal(cached.days[0].inputHash, first.days[0].inputHash);
  const bytes = JSON.stringify(user('later', '四点以后。', afterBoundary));
  await fs.appendFile(one, bytes.slice(0, 40));
  const partial = await collectSnapshot(config);
  assert.equal(partial.stats.incrementalFiles, 1);
  assert.equal(partial.days[0].coverage.status, 'partial');
  await fs.appendFile(one, bytes.slice(40) + '\n');
  const recovered = await collectSnapshot(config);
  assert.equal(recovered.stats.incrementalFiles, 1);
  assert.deepEqual(recovered.days.map(row => row.date), ['2026-10-11', '2026-10-12']);
  assert.equal(recovered.days[0].inputHash, first.days[0].inputHash);
  assert.ok(recovered.days.every(row => row.coverage.status === 'complete'));
  const cacheFile = path.join(config.runtimeRoot, 'source-cache', hash(normalizePath(one)) + '.json');
  const old = JSON.parse(await fs.readFile(cacheFile, 'utf8'));
  old.version = 4;
  old.messages = [];
  await atomicJson(cacheFile, old);
  const migrated = await collectSnapshot(config);
  assert.equal(migrated.stats.reparsedFiles, 1);
  assert.deepEqual(migrated.days.map(row => row.inputHash), recovered.days.map(row => row.inputHash));
  assert.equal(JSON.parse(await fs.readFile(cacheFile, 'utf8')).version, SOURCE_CACHE_VERSION);
  assert.equal(hash(await fs.readFile(two)), before[1]);
  assert.equal(hash((await fs.readFile(one)).subarray(0, (await fs.stat(one)).size - Buffer.byteLength(bytes + '\n'))), before[0]);
});
