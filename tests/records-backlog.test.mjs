import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { scriptsRoot, hash } from '../core/common.mjs';
import { safeMessage } from '../core/records/privacy.mjs';
import { nativeTextHash } from '../core/records/prefix.mjs';
import codex from '../agents/codex/index.mjs';
import cursor from '../agents/cursor/index.mjs';
import chatgpt from '../agents/chatgpt/index.mjs';
import { normalizeResponses } from '../agents/chatgpt/records.mjs';
import { importUploadInbox, readUploadInbox } from '../agents/chatgpt/upload-inbox.mjs';

const at = '2026-11-21T10:00:00Z', baselineAt = '2026-11-20T00:00:00Z';
const text = '合成离线积压'.repeat(3600) + ' password=synthetic-secret-not-for-upload';
const count = 2100, secret = 'synthetic-secret-not-for-upload';
assert.ok(Buffer.byteLength(text) * count > 128 * 1024 * 1024);
async function digest(file) { const result = createHash('sha256'); for await (const chunk of createReadStream(file)) result.update(chunk); return result.digest('hex'); }
async function fixture(t, platform) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'record-backlog-')), closers = [];
  t.after(async () => { for (const close of closers) await close(); assert.ok(root.startsWith(parent + path.sep)); await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  const endpoint = { endpoint_id: 'd' + 'a'.repeat(32) + '-' + platform + '-1', writer_id: '01234567-89ab-4cde-8fab-0123456789ab' };
  const config = { workspaceRoot: root, scriptsRoot: path.join(root, 'scripts'), runtimeRoot: path.join(root, 'scripts', '.local', 'runtime'), dataRoot: path.join(root, 'data'), sourceId: endpoint.endpoint_id, sourceKind: platform, writerId: endpoint.writer_id, storageVersion: 2, timezone: 'Asia/Shanghai', dayBoundaryHour: 4, recordEndpointId: endpoint.endpoint_id };
  await fs.mkdir(config.runtimeRoot, { recursive: true });
  return { root, endpoint, config, closers };
}
async function drain(adapter, config, endpoint) {
  const knownRecords = {}, ids = new Set(); let passes = 0;
  const context = { baselineAt, maximumBytes: 64 * 1024 * 1024, knownRecords, transform: raw => safeMessage(raw, endpoint) };
  for (; passes < 8; passes++) {
    const snapshot = await adapter.collectRecords(config, context);
    assert.ok(snapshot.messages.length > 0 || ids.size === count);
    assert.ok(snapshot.messages.reduce((bytes, row) => bytes + Buffer.byteLength(JSON.stringify(row)) + 1, 0) <= context.maximumBytes);
    for (const row of snapshot.messages) {
      assert.ok(!ids.has(row.id)); ids.add(row.id); assert.ok(!row.text.includes(secret)); assert.ok(row.text.includes('[REDACTED]'));
      knownRecords[row.native_key] = { native_text_hash: nativeTextHash(row), content_revision: row.revision };
    }
    if (!snapshot.has_more) break;
  }
  assert.ok(passes >= 2); assert.equal(ids.size, count);
  return context;
}

async function writeCodex(file, revised = false) {
  await fs.mkdir(path.dirname(file), { recursive: true }); const handle = await fs.open(file, 'w');
  try {
    await handle.write(JSON.stringify({ type: 'session_meta', timestamp: at, payload: { id: 'session', timestamp: at, source: 'vscode', thread_source: 'user', cwd: path.dirname(file) } }) + '\n');
    for (let index = 0; index < count; index++) await handle.write(JSON.stringify({ type: 'response_item', timestamp: at, payload: { type: 'message', id: 'native-' + index, role: index % 2 ? 'assistant' : 'user', ...(index % 2 ? { phase: 'final_answer' } : {}), content: [{ type: index % 2 ? 'output_text' : 'input_text', text: revised && !index ? 'A real revised prompt password=changed-secret' : text }] } }) + '\n');
  } finally { await handle.close(); }
}
test('Codex drains over 128 MiB of unconfirmed post-cutover text through bounded prefixes without advancing an unqueued cursor', { timeout: 120000 }, async t => {
  const f = await fixture(t, 'codex'); f.config.codexHome = path.join(f.root, 'native-codex');
  await fs.mkdir(path.join(f.config.codexHome, 'archived_sessions'), { recursive: true });
  const file = path.join(f.config.codexHome, 'sessions', 'rollout.jsonl'); await writeCodex(file);
  const original = await digest(file), context = await drain(codex, f.config, f.endpoint);
  assert.equal(await digest(file), original);
  await writeCodex(file, true); const revisedBytes = await digest(file), revised = await codex.collectRecords(f.config, context);
  assert.deepEqual(revised.messages.map(row => row.id), ['native-0']); assert.ok(!revised.messages[0].text.includes('changed-secret')); assert.equal(await digest(file), revisedBytes);
});

test('Cursor drains over 128 MiB of unconfirmed native text and keeps a later same-ID revision and the source database intact', { timeout: 120000 }, async t => {
  const f = await fixture(t, 'cursor'), source = path.join(f.root, 'native-cursor', 'globalStorage', 'state.vscdb');
  await fs.mkdir(path.dirname(source), { recursive: true }); f.config.cursorDatabasePath = source; f.config.cursorWorkspaceStorageRoot = path.join(f.root, 'native-cursor', 'workspaceStorage'); await fs.mkdir(f.config.cursorWorkspaceStorageRoot, { recursive: true });
  const db = new DatabaseSync(source); f.closers.push(() => db.close());
  db.exec('CREATE TABLE composerHeaders(composerId TEXT,workspaceId TEXT,isSubagent INTEGER,subagentTypeName TEXT); CREATE TABLE cursorDiskKV(key TEXT,value TEXT);');
  db.prepare('INSERT INTO composerHeaders VALUES (?,?,?,?)').run('session', 'workspace', 0, '');
  const insert = db.prepare('INSERT INTO cursorDiskKV VALUES (?,?)'); db.exec('BEGIN');
  for (let index = 0; index < count; index++) insert.run('bubbleId:session:native-' + index, JSON.stringify({ bubbleId: 'native-' + index, type: index % 2 ? 2 : 1, phase: index % 2 ? 'final_answer' : undefined, createdAt: at, text }));
  db.exec('COMMIT');
  const original = await digest(source), context = await drain(cursor, f.config, f.endpoint);
  assert.equal(await digest(source), original);
  db.prepare('UPDATE cursorDiskKV SET value=? WHERE key=?').run(JSON.stringify({ bubbleId: 'native-0', type: 1, createdAt: at, text: 'A real revised prompt password=changed-secret' }), 'bubbleId:session:native-0');
  const revisedBytes = await digest(source), revised = await cursor.collectRecords(f.config, context);
  assert.deepEqual(revised.messages.map(row => row.id), ['native-0']); assert.ok(!revised.messages[0].text.includes('changed-secret')); assert.equal(await digest(source), revisedBytes);
});

async function writeCapture(file, total = count, revised = false) {
  await fs.mkdir(path.dirname(file), { recursive: true }); const handle = await fs.open(file, 'w');
  const rows = [
    { tool: 'list_threads', arguments: {}, response: { threads: [{ id: 'session', kind: 'chatgpt', updatedAt: at }] } },
    { tool: 'list_threads', arguments: { mode: 'history', source: 'chatgpt' }, response: { threads: [{ id: 'session', kind: 'chatgpt', updatedAt: at }] } },
    { tool: 'list_archived_threads', arguments: { source: 'chatgpt' }, response: { threads: [] } },
    { tool: 'list_projects', arguments: {}, response: { projects: [] } },
  ];
  try {
    await handle.write('{"protocol_version":1,"producer":"chatgpt","endpoint":"chatgpt:synthetic","captured_at":' + JSON.stringify(at) + ',"responses":[' + rows.map(JSON.stringify).join(',') + ',{"tool":"read_thread","arguments":{"threadId":"session"},"response":{"thread":{"id":"session","kind":"chatgpt","title":"Synthetic"},"page":{"hasMore":false},"turns":[');
    for (let index = 0; index < total; index++) await handle.write((index ? ',' : '') + JSON.stringify({ id: 'turn-' + index, status: 'completed', startedAt: at, completedAt: at, items: [{ type: index % 2 ? 'agentMessage' : 'userMessage', id: 'native-' + index, phase: index % 2 ? 'final_answer' : undefined, timestamp: at, text: revised ? 'A real revised prompt password=changed-secret' : text }] }));
    await handle.write(']}}]}');
  } finally { await handle.close(); }
}
test('ChatGPT references a fully saved acquisition larger than 128 MiB, drains bounded prefixes, and never advances a failed import cutoff', { timeout: 120000 }, async t => {
  const f = await fixture(t, 'chatgpt'); f.config.recordRoot = path.join(f.config.scriptsRoot, '.local', 'chatgpt', 'endpoint');
  const endpoint = { ...f.endpoint, recordRoot: f.config.recordRoot }, file = path.join(f.config.scriptsRoot, '.local', 'captures', 'first.json'); await writeCapture(file);
  const original = await digest(file), normalized = normalizeResponses(JSON.parse(await fs.readFile(file, 'utf8')));
  await importUploadInbox(f.config, endpoint, normalized, { request: { created_at: at, collection_scope: { through: at, after: null, mode: 'history' } }, complete: true, recordsFile: file });
  const manifest = await readUploadInbox(f.config); assert.equal(manifest.schema_version, 2); assert.equal(manifest.collected_through, at); assert.ok((await fs.stat(file)).size > 128 * 1024 * 1024); assert.ok((await fs.stat(path.join(f.config.recordRoot, 'chatgpt-upload-records.json'))).size < 4 * 1024 * 1024);
  const context = await drain(chatgpt, f.config, endpoint); assert.equal(await digest(file), original);
  await assert.rejects(importUploadInbox(f.config, endpoint, normalized, { request: { created_at: at, collection_scope: { through: '2026-11-22T10:00:00Z' } }, complete: true, recordsFile: path.join(path.dirname(file), 'missing.json') }), { code: 'ENOENT' });
  assert.equal((await readUploadInbox(f.config)).collected_through, at);
  const revisionFile = path.join(path.dirname(file), 'revision.json'); await writeCapture(revisionFile, 1, true);
  const update = normalizeResponses(JSON.parse(await fs.readFile(revisionFile, 'utf8')));
  await importUploadInbox(f.config, endpoint, update, { request: { created_at: at, collection_scope: { through: '2026-11-22T10:00:00Z' } }, complete: true, recordsFile: revisionFile });
  const revised = await chatgpt.collectRecords(f.config, context); assert.deepEqual(revised.messages.map(row => row.id), ['native-0']); assert.ok(!revised.messages[0].text.includes('changed-secret')); assert.equal(await digest(file), original);
});
