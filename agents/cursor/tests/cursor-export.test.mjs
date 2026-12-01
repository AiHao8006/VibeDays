import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { scriptsRoot, workspaceRoot, atomicJson, readJson, hash } from '../../../core/common.mjs';
import { exportCursorRecords } from '../export.mjs';
import { safeMessage } from '../../../core/records/privacy.mjs';
import { importCursorRecords, readCursorSnapshot, prepareCursorPacket, withCursorLock } from '../records.mjs';

async function fixture(t, { wal = false, schema = true } = {}) {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'cursor-export-'));
  const source = path.join(root, 'synthetic-cursor', 'User', 'globalStorage', 'state.vscdb');
  const workspaces = path.join(root, 'synthetic-cursor', 'User', 'workspaceStorage');
  await fs.mkdir(path.dirname(source), { recursive: true });
  await fs.mkdir(workspaces, { recursive: true });
  const database = new DatabaseSync(source);
  if (wal) database.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;');
  if (schema) {
    database.exec('CREATE TABLE composerHeaders (composerId TEXT, workspaceId TEXT, isSubagent INTEGER, subagentTypeName TEXT); CREATE TABLE cursorDiskKV (key TEXT, value TEXT);');
    database.prepare('INSERT INTO composerHeaders VALUES (?, ?, ?, ?)').run('session', 'workspace', 0, '');
  } else database.exec('CREATE TABLE unrelated (id INTEGER);');
  t.after(async () => { database.close(); await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  const config = { workspaceRoot, scriptsRoot, runtimeRoot: path.join(root, 'runtime'), dataRoot: path.join(root, 'data'), sourceId: 'cursor-export-test', writerId: 'writer-cursor-export-test', sourceKind: 'cursor', sourceLabel: 'Cursor 自动导出合成测试', timezone: 'Asia/Shanghai', dayBoundaryHour: 4, model: 'grok-4.7', reasoning: 'low', grokBackend: 'external' };
  const options = { databasePath: source, workspaceStorageRoot: workspaces, mappingFiles: [], now: '2026-10-12T12:00:00Z' };
  const bubble = (id, extra = {}, session = 'session') => database.prepare('INSERT INTO cursorDiskKV VALUES (?, ?)').run('bubbleId:' + session + ':' + id, JSON.stringify({ bubbleId: id, type: 1, text: '合成可见记录，不能当作实际成果。', createdAt: '2026-10-11T20:00:00Z', ...extra }));
  return { root, source, workspaces, database, config, options, bubble };
}
async function sourceBytes(source) {
  const result = {};
  for (const suffix of ['', '-wal', '-shm']) result[suffix] = await fs.readFile(source + suffix).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  return result;
}

test('raw upload export excludes subagent, progress and explicitly unfinished replies and does not write an export body', async t => {
  const f = await fixture(t, { wal: true });
  f.database.prepare('INSERT INTO composerHeaders VALUES (?, ?, ?, ?)').run('child', 'workspace', 1, 'explore');
  f.bubble('human'); f.bubble('formal', { type: 2, isFinished: true, phase: 'final_answer' });
  f.bubble('finished-unknown', { type: 2, isFinished: true });
  f.bubble('streaming', { type: 2, isStreaming: true }); f.bubble('progress', { type: 2, phase: 'commentary' });
  f.bubble('dispatch', {}, 'child'); f.bubble('child-result', { type: 2 }, 'child');
  const before = await sourceBytes(f.source);
  const result = await exportCursorRecords(f.config, { ...f.options, recordsOnly: true, after: '2026-10-11T19:00:00Z' });
  assert.deepEqual(result.messages.map(row => row.id).sort(), ['formal', 'human']);
  assert.equal(result.coverage.deferred_assistant_records, 2);
  assert.equal(result.coverage.deferred_reasons.final_state_unknown, 1);
  assert.deepEqual(await sourceBytes(f.source), before);
  const repaired = JSON.parse(f.database.prepare('SELECT value FROM cursorDiskKV WHERE key=?').get('bubbleId:session:finished-unknown').value);
  repaired.phase = 'final_answer';
  f.database.prepare('UPDATE cursorDiskKV SET value=? WHERE key=?').run(JSON.stringify(repaired), 'bubbleId:session:finished-unknown');
  const later = await exportCursorRecords(f.config, { ...f.options, recordsOnly: true, after: '2026-10-11T19:00:00Z' });
  assert.ok(later.messages.some(row => row.id === 'finished-unknown'));
  assert.equal(result.file, undefined);
});

test('the raw adapter removes temporary database snapshots after each scan to prevent hourly disk growth', async t => {
  const f = await fixture(t), adapter = (await import('../index.mjs')).default;
  const orphan = path.join(f.config.runtimeRoot, 'cursor-db-snapshots', 'aborted-previous-process');
  await fs.mkdir(orphan, { recursive: true }); await fs.writeFile(path.join(orphan, 'state.vscdb'), 'Synthetic orphan from an interrupted owner');
  f.bubble('user');
  const result = await adapter.collectRecords({ ...f.config, cursorDatabasePath: f.source, cursorWorkspaceStorageRoot: f.workspaces }, {});
  assert.equal(result.messages.length, 1);
  await assert.rejects(fs.stat(path.join(f.config.runtimeRoot, 'cursor-db-snapshots')), { code: 'ENOENT' });
});

test('raw collection streams more than 64 MiB of confirmed native history without charging it to the new-record budget', async t => {
  const f = await fixture(t), adapter = (await import('../index.mjs')).default;
  const endpoint = { endpoint_id: 'd' + 'a'.repeat(32) + '-cursor-1' };
  const text = '合成历史记录'.repeat(15000), at = '2026-10-11T20:00:00Z', knownRecords = {};
  const acceptedHash = row => hash([row.role, new Date(row.timestamp).toISOString(), row.text, row.truncation || null]);
  f.database.exec('BEGIN');
  try {
    for (let index = 0; index < 257; index++) {
      const id = 'old-' + index, role = index % 2 ? 'assistant' : 'user';
      f.bubble(id, { text, type: role === 'assistant' ? 2 : 1, phase: role === 'assistant' ? 'final_answer' : undefined });
      const safe = safeMessage({ id, session_id: 'session', timestamp: at, role, text, project: { id: 'cursor-project-' + hash('cursor-workspace:workspace').slice(0, 24), name: 'workspace' } }, endpoint);
      knownRecords[safe.native_key] = { content_revision: safe.revision, native_text_hash: acceptedHash(safe) };
    }
    f.bubble('new', { text: 'A genuine new synthetic prompt.' });
    f.database.exec('COMMIT');
  } catch (error) { f.database.exec('ROLLBACK'); throw error; }
  assert.ok((await fs.stat(f.source)).size > 64 * 1024 * 1024);
  const config = { ...f.config, cursorDatabasePath: f.source, cursorWorkspaceStorageRoot: f.workspaces };
  const context = { baselineAt: '2026-10-11T19:00:00Z', maximumBytes: 4096, knownRecords, transform: raw => safeMessage(raw, endpoint) };
  const original = await sourceBytes(f.source), first = await adapter.collectRecords(config, context);
  assert.deepEqual(first.messages.map(row => row.id), ['new']); assert.deepEqual(await sourceBytes(f.source), original);
  knownRecords[first.messages[0].native_key] = { content_revision: first.messages[0].revision, native_text_hash: acceptedHash(first.messages[0]) };
  const updated = JSON.parse(f.database.prepare('SELECT value FROM cursorDiskKV WHERE key=?').get('bubbleId:session:old-0').value);
  updated.text = 'An actual revised synthetic old prompt.';
  f.database.prepare('UPDATE cursorDiskKV SET value=? WHERE key=?').run(JSON.stringify(updated), 'bubbleId:session:old-0');
  const revisedBytes = await sourceBytes(f.source), second = await adapter.collectRecords(config, context);
  assert.deepEqual(second.messages.map(row => row.id), ['old-0']); assert.equal(second.messages[0].text, updated.text); assert.deepEqual(await sourceBytes(f.source), revisedBytes);
});

test('raw Cursor re-emits the same native text for real workspace rename, project move and added repository evidence', async t => {
  const f = await fixture(t), adapter = (await import('../index.mjs')).default, endpoint = { endpoint_id: 'synthetic-endpoint' };
  f.bubble('human', { text: 'Unchanged prompt' });
  const workspaceFile = path.join(f.workspaces, 'workspace', 'workspace.json'); await fs.mkdir(path.dirname(workspaceFile), { recursive: true });
  const config = { ...f.config, cursorDatabasePath: f.source, cursorWorkspaceStorageRoot: f.workspaces };
  const context = { baselineAt: '2026-10-11T19:00:00Z', knownRecords: {}, transform: row => safeMessage(row, endpoint) };
  const acknowledge = row => { assert.deepEqual(safeMessage(row, endpoint), row); context.knownRecords[row.native_key] = { content_revision: row.revision, native_text_hash: hash([row.role, row.timestamp, row.text, row.truncation || null]) }; };
  await atomicJson(workspaceFile, { folder: 'vscode-remote://ssh-remote+synthetic/Original' });
  const first = (await adapter.collectRecords(config, context)).messages[0]; assert.equal(first.project.name, 'Original'); acknowledge(first);
  assert.equal((await adapter.collectRecords(config, context)).messages.length, 0);
  await atomicJson(workspaceFile, { folder: 'vscode-remote://ssh-remote+synthetic/Renamed' });
  const renamed = (await adapter.collectRecords(config, context)).messages;
  assert.equal(renamed.length, 1); assert.equal(renamed[0].project.id, first.project.id); assert.equal(renamed[0].project.name, 'Renamed'); assert.equal(renamed[0].native_key, first.native_key); assert.equal(renamed[0].text, first.text); acknowledge(renamed[0]);
  assert.equal((await adapter.collectRecords(config, context)).messages.length, 0);
  const projectRoot = path.join(f.root, 'Moved project'); await fs.mkdir(path.join(projectRoot, '.git'), { recursive: true });
  await atomicJson(workspaceFile, { folder: pathToFileURL(projectRoot).href });
  const moved = (await adapter.collectRecords(config, context)).messages;
  assert.equal(moved.length, 1); assert.notEqual(moved[0].project.id, first.project.id); assert.equal(moved[0].native_key, first.native_key); assert.equal(moved[0].text, first.text); acknowledge(moved[0]);
  await fs.writeFile(path.join(projectRoot, '.git', 'config'), '[remote "origin"]\n url = https://github.com/synthetic/cursor-project.git\n');
  const repository = (await adapter.collectRecords(config, context)).messages;
  assert.equal(repository.length, 1); assert.equal(repository[0].native_key, first.native_key); assert.equal(repository[0].text, first.text); assert.equal(repository[0].project.repository, 'github.com/synthetic/cursor-project'); acknowledge(repository[0]);
  assert.equal((await adapter.collectRecords(config, context)).messages.length, 0);
});
function summaries(day) {
  return { projects: [...new Map(day.messages.map(row => [row.projectId, row])).values()].map(row => ({ project_id: row.projectId, project_name: row.projectName, brief: '合成可见记录测试。', work: ['测试日期分界'], results: [], blockers: [], next_steps: [], source_refs: [...new Set(day.messages.filter(item => item.projectId === row.projectId).map(item => item.sessionId))] })), receipts: [] };
}

test('copies database and live WAL into private runtime without changing any source bytes; imported timestamps split at 04:00', async t => {
  const f = await fixture(t, { wal: true });
  f.bubble('before', { createdAt: '2026-10-12T03:59:59+08:00' });
  f.bubble('after', { createdAt: '2026-10-12T04:00:00+08:00', type: 2, text: '合成助手正文', thinking: '不能导出的隐藏思考', toolResults: [{ output: '不能导出的工具结果' }] });
  const before = await sourceBytes(f.source);
  assert.ok(before['-wal']?.length);
  const result = await exportCursorRecords(f.config, f.options);
  assert.deepEqual(await sourceBytes(f.source), before);
  assert.equal(result.report.sourceChanged, false);
  assert.equal(result.report.snapshot_attempts.length, 1);
  assert.ok(result.file.startsWith(f.config.runtimeRoot));
  const records = await readJson(result.file);
  assert.equal(records.messages.length, 2);
  assert.equal(records.provenance.coverage, 'partial');
  assert.ok(!JSON.stringify(records).includes('不能导出'));
  assert.equal((await importCursorRecords(f.config, result.file)).imported, 2);
  const packet = await withCursorLock(f.config, () => prepareCursorPacket(f.config, { summarize: async (_, day) => summaries(day) }));
  assert.deepEqual(packet.days.map(day => day.date), ['2026-10-11', '2026-10-12']);
  assert.equal((await importCursorRecords(f.config, (await exportCursorRecords(f.config, f.options)).file)).imported, 0);
});

test('configured database and workspace paths work without options while explicit options take precedence', async t => {
  const f = await fixture(t), other = await fixture(t); f.bubble('configured'); other.bubble('override');
  const configuredProject = path.join(f.root, 'ConfiguredProject'), configuredStorage = path.join(f.root, 'configured-workspace-storage'), overrideProject = path.join(other.root, 'OverrideProject');
  await fs.mkdir(configuredProject); await fs.mkdir(overrideProject);
  await atomicJson(path.join(configuredStorage, 'workspace', 'workspace.json'), { folder: pathToFileURL(configuredProject).href });
  await atomicJson(path.join(other.workspaces, 'workspace', 'workspace.json'), { folder: pathToFileURL(overrideProject).href });
  const config = { ...f.config, cursorDatabasePath: f.source, cursorWorkspaceStorageRoot: configuredStorage }, options = { platform: 'linux', mappingFiles: [], now: f.options.now }, original = await sourceBytes(f.source);
  const first = await exportCursorRecords(config, options), configured = (await readJson(first.file)).messages;
  assert.equal(first.report.source_database, f.source); assert.equal(configured[0].id, 'configured'); assert.equal(configured[0].project.path, configuredProject); assert.equal(configured[0].project.name, 'ConfiguredProject');
  const second = await exportCursorRecords(config, { ...options, databasePath: other.source, workspaceStorageRoot: other.workspaces }), overridden = (await readJson(second.file)).messages;
  assert.equal(second.report.source_database, other.source); assert.equal(overridden[0].id, 'override'); assert.equal(overridden[0].project.path, overrideProject); assert.equal(overridden[0].project.name, 'OverrideProject');
  assert.deepEqual(await sourceBytes(f.source), original);
});

test('hourly activity reuses an unchanged private DB/WAL snapshot but new native records force a fresh export', async t => {
  const f = await fixture(t, { wal: true }); f.bubble('first');
  const first = await exportCursorRecords(f.config, f.options), before = await sourceBytes(f.source);
  const reused = await exportCursorRecords(f.config, { ...f.options, reuseStableSnapshot: true });
  assert.equal(reused.reused, true); assert.equal(reused.file, first.file);
  assert.equal((await fs.readdir(path.join(f.config.runtimeRoot, 'cursor-db-snapshots'))).length, 1);
  assert.deepEqual(await sourceBytes(f.source), before);
  f.bubble('second', { createdAt: '2026-10-12T13:00:00Z' });
  const changed = await exportCursorRecords(f.config, { ...f.options, reuseStableSnapshot: true });
  assert.notEqual(changed.file, first.file); assert.equal(changed.report.messages, 2);
});

test('exports only real visible text; records skipped types, timestamps, missing attachments and subagent dispatch separately', async t => {
  const f = await fixture(t);
  f.database.prepare('INSERT INTO composerHeaders VALUES (?, ?, ?, ?)').run('subagent', 'workspace', 1, 'explore');
  f.bubble('human', { images: [{ url: 'private-attachment' }] });
  f.bubble('dispatch', { text: '合成代理派发' }, 'subagent');
  f.bubble('response', { type: 2, text: '合成代理可见回复' }, 'subagent');
  f.bubble('simulated', { isSimulatedMsg: true });
  f.bubble('system', { isSystemMsg: true });
  f.bubble('tool', { type: 3 });
  f.bubble('reasoning', { type: 2, role: 'reasoning' });
  f.bubble('empty', { type: 2, text: '', thinking: '私有思考' });
  f.bubble('bad-date', { createdAt: '2026-02-30T10:00:00Z' });
  f.bubble('no-offset', { createdAt: '2026-10-12T10:00:00' });
  f.bubble('no-header', {}, 'orphan');
  f.database.prepare('INSERT INTO cursorDiskKV VALUES (?, ?)').run('bubbleId:session:broken', '{');
  f.bubble('mismatch', { bubbleId: 'other' });
  const result = await exportCursorRecords(f.config, f.options), records = await readJson(result.file);
  assert.deepEqual(records.messages.map(row => row.id).sort(), ['dispatch', 'human', 'response']);
  assert.equal(result.report.messages, 3);
  assert.equal(result.report.human_user_messages, 1);
  assert.equal(result.report.real_user_bubbles_with_attachment_metadata, 1);
  assert.deepEqual(result.report.subagent_sessions, [{ session_id: 'subagent', workspace_id: 'workspace', type: 'explore', user_dispatch_messages: 1, assistant_messages: 1 }]);
  assert.equal(result.report.skipped.simulated_user, 1);
  assert.equal(result.report.skipped.bad_timestamp, 2);
  assert.equal(result.report.skipped.other_type, 1);
  assert.equal(result.report.skipped.empty_assistant, 1);
  assert.equal(result.report.skipped.non_visible_user, 1);
  assert.equal(result.report.skipped.non_visible_assistant, 1);
  assert.ok(!JSON.stringify(records).includes('private-attachment'));
  assert.ok(records.provenance.export_method.includes('not human'));
  assert.ok(records.provenance.export_method.length <= 200, 'Generated provenance must fit the importer contract in English.');
});

test('keeps legacy workspace keys and imported identity stable; new local repository identity strips credentials without executing Git', async t => {
  const f = await fixture(t), oldDirectory = path.join(f.root, 'OldProject'), newDirectory = path.join(f.root, 'NewProject');
  await fs.mkdir(path.join(newDirectory, '.git'), { recursive: true });
  await fs.writeFile(path.join(newDirectory, '.git', 'config'), '[remote "origin"]\n url = https://username:secret@example.com/Owner/Repo.git?token=private\n');
  await atomicJson(path.join(f.workspaces, 'workspace', 'workspace.json'), { folder: pathToFileURL(oldDirectory).href });
  await atomicJson(path.join(f.workspaces, 'new-workspace', 'workspace.json'), { folder: pathToFileURL(newDirectory).href });
  f.database.prepare('INSERT INTO composerHeaders VALUES (?, ?, ?, ?)').run('new-session', 'new-workspace', 0, '');
  f.bubble('old'); f.bubble('new', {}, 'new-session');
  const legacy = { key: 'legacy-unchanged-key', name: '旧项目名称', path: oldDirectory, repository: 'https://github.com/OWNER/Repo.git' };
  const mappingFile = path.join(f.config.runtimeRoot, 'legacy-limits.json');
  await atomicJson(mappingFile, { projects: [{ workspace_id: 'workspace', ...legacy }] });
  const result = await exportCursorRecords(f.config, { ...f.options, mappingFiles: [mappingFile] }), records = await readJson(result.file);
  const old = records.messages.find(row => row.id === 'old').project, next = records.messages.find(row => row.id === 'new').project;
  assert.deepEqual(old, { ...legacy, repository: 'github.com/owner/repo' });
  assert.equal(next.repository, 'example.com/Owner/Repo');
  assert.ok(!JSON.stringify(records).includes('secret'));
  assert.ok(!JSON.stringify(result.report).includes('token=private'));
  await importCursorRecords(f.config, result.file);
  const once = await readCursorSnapshot(f.config);
  // Repeat without the original limits file: the saved private report is now the mapping.
  const again = await exportCursorRecords(f.config, { ...f.options, mappingFiles: [path.join(f.config.runtimeRoot, 'cursor-export-report.json')] });
  assert.equal((await importCursorRecords(f.config, again.file)).imported, 0);
  assert.deepEqual((await readCursorSnapshot(f.config)).projects, once.projects);
});

test('retries changed DB/WAL snapshots, retains every attempt, and never claims a continuously changing source is complete', async t => {
  const f = await fixture(t, { wal: true }); f.bubble('first');
  const recovered = await exportCursorRecords(f.config, { ...f.options, afterCopy: async ({ attempt }) => { if (attempt === 1) f.bubble('added'); } });
  assert.equal(recovered.report.sourceChanged, false);
  assert.equal(recovered.report.snapshot_attempts.length, 2);
  assert.equal(recovered.report.messages, 2);
  assert.deepEqual(recovered.report.snapshot_attempts.map(row => row.stable), [false, true]);
  const continuous = await exportCursorRecords(f.config, { ...f.options, afterCopy: async ({ attempt }) => f.bubble('changing-' + attempt) });
  assert.equal(continuous.report.sourceChanged, true);
  assert.equal(continuous.report.snapshot_attempts.length, 3);
  assert.equal((await readJson(continuous.file)).provenance.coverage, 'partial');
  const provenance = (await readJson(continuous.file)).provenance;
  assert.ok(provenance.export_method.includes('Source changed during copying'));
  assert.ok(provenance.export_method.length <= 200, 'The changed-source warning must fit the importer contract.');
  for (const attempt of continuous.report.snapshot_attempts) assert.ok((await fs.stat(path.join(attempt.root, 'state.vscdb'))).isFile());
});

test('recovers nonstandard old project keys from retained import artifacts even when original workspace mappings are absent', async t => {
  const f = await fixture(t); f.bubble('old'); f.bubble('new');
  const oldExport = path.join(f.config.runtimeRoot, 'manual-export.json');
  await atomicJson(oldExport, { schema_version: 1, provenance: { producer: 'cursor', export_method: 'synthetic fixture export', exported_at: f.options.now, coverage: 'partial' }, messages: [{ id: 'old', session_id: 'session', timestamp: '2026-10-11T20:00:00Z', role: 'user', text: '合成可见记录，不能当作实际成果。', project: { key: 'original-unusual-key', name: '原始工作区名称' } }] });
  await importCursorRecords(f.config, oldExport);
  const result = await exportCursorRecords(f.config, f.options), rows = (await readJson(result.file)).messages;
  assert.ok(rows.every(row => row.project.key === 'original-unusual-key'));
  assert.equal((await importCursorRecords(f.config, result.file)).imported, 1);
});

test('rejects schema mismatch, missing DB, oversized DB and disabled default discovery with clear failures', async t => {
  const f = await fixture(t, { schema: false });
  await assert.rejects(exportCursorRecords(f.config, f.options), { code: 'CURSOR_DATABASE_SCHEMA' });
  await assert.rejects(exportCursorRecords(f.config, { ...f.options, databasePath: path.join(f.root, 'missing.vscdb') }), { code: 'CURSOR_DATABASE_MISSING' });
  await assert.rejects(exportCursorRecords(f.config, { ...f.options, maxDatabaseBytes: 1 }), { code: 'CURSOR_DATABASE_LIMIT' });
  await assert.rejects(exportCursorRecords(f.config, { platform: 'linux' }), { code: 'CURSOR_AUTO_EXPORT_DISABLED' });
  await assert.rejects(exportCursorRecords(f.config, { platform: 'win32' }), { code: 'CURSOR_AUTO_EXPORT_DISABLED' });
});

test('rejects linked source and runtime paths before reading history or writing through the link', async t => {
  const f = await fixture(t); f.bubble('real');
  const linkedSource = path.join(f.root, 'linked-source');
  await fs.symlink(path.dirname(f.source), linkedSource, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(exportCursorRecords(f.config, { ...f.options, databasePath: path.join(linkedSource, 'state.vscdb') }), { code: 'CURSOR_EXPORT_SYMLINK' });
  const target = path.join(f.root, 'linked-target'); await fs.mkdir(target);
  await fs.symlink(target, f.config.runtimeRoot, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(exportCursorRecords(f.config, f.options), { code: 'CURSOR_EXPORT_SYMLINK' });
  assert.deepEqual(await fs.readdir(target), []);
  await assert.rejects(exportCursorRecords({ ...f.config, runtimeRoot: path.join(scriptsRoot, 'not-private') }, f.options), { code: 'CURSOR_EXPORT_PRIVATE_PATH' });
});

test('conflicting bubble IDs fail without an import; empty exports retain a private report rather than inventing messages', async t => {
  const f = await fixture(t);
  f.bubble('same'); f.bubble('same', { text: '不同的合成原文' });
  await assert.rejects(exportCursorRecords(f.config, f.options), { code: 'CURSOR_EXPORT_MESSAGE_CONFLICT' });
  assert.equal(await readJson(path.join(f.config.runtimeRoot, 'cursor-inbox', 'records.json')), null);
  f.database.exec('DELETE FROM cursorDiskKV');
  let emptyError;
  await assert.rejects(exportCursorRecords(f.config, f.options), error => { emptyError = error; return error.code === 'CURSOR_EXPORT_EMPTY'; });
  const report = await readJson(emptyError.reportFile);
  assert.equal(report.messages, 0); assert.equal(report.coverage, 'partial');
});
