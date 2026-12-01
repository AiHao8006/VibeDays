import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { atomicJson, hash, inside, normalizeSourcePath, scriptsRoot } from '../../core/common.mjs';
import { normalizeRepositoryIdentity } from '../../shared/repository-identity.mjs';

const OUTPUT_LIMIT = 64 * 1024 * 1024;
const DATABASE_LIMIT = 2 * 1024 * 1024 * 1024;
const fail = (code, message) => Object.assign(new Error(message), { code });
const count = (counts, key) => { counts[key] = (counts[key] || 0) + 1; };

// Check every ancestor, including those outside the project, before reading.
// SQLite is opened only on a copied database inside the ignored runtime.
async function noLinks(target) {
  const absolute = path.resolve(target), root = path.parse(absolute).root;
  let current = root;
  for (const part of path.relative(root, absolute).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const info = await fs.lstat(current).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (!info) break;
    if (info.isSymbolicLink()) throw fail('CURSOR_EXPORT_SYMLINK', 'The Cursor export path must not traverse symbolic links.');
  }
  return absolute;
}
async function privatePath(config, target) {
  const local = path.join(config.scriptsRoot || scriptsRoot, '.local'), absolute = path.resolve(target);
  if (!inside(config.workspaceRoot, absolute) || !inside(local, absolute)) throw fail('CURSOR_EXPORT_PRIVATE_PATH', 'Cursor snapshots and exports must remain inside this project\'s .local directory.');
  return noLinks(absolute);
}
async function readLimitedJson(file, maximum = OUTPUT_LIMIT) {
  await noLinks(file);
  const info = await fs.stat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!info) return null;
  if (!info.isFile() || info.size > maximum) throw fail('CURSOR_EXPORT_INPUT_LIMIT', 'The Cursor export helper file size or type is invalid.');
  return JSON.parse(await fs.readFile(file, 'utf8'));
}
async function fingerprint(file, maximum) {
  await noLinks(file);
  const info = await fs.stat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!info) return null;
  if (!info.isFile() || info.size > maximum) throw fail('CURSOR_DATABASE_LIMIT', 'The Cursor database must be a regular file within the size limit.');
  return { size: info.size, mtime_ms: info.mtimeMs, ctime_ms: info.ctimeMs, dev: info.dev, ino: info.ino };
}
function validTimestamp(value) {
  if (typeof value !== 'string') return false;
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!parts) return false;
  const [, year, month, day, hour, minute, second, offset] = parts;
  const maximum = new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate();
  return Number(year) >= 1000 && Number(month) >= 1 && Number(month) <= 12 && Number(day) >= 1 && Number(day) <= maximum && Number(hour) <= 23 && Number(minute) <= 59 && Number(second) <= 59 && (offset === 'Z' || Number(offset.slice(1, 3)) <= 23 && Number(offset.slice(4)) <= 59) && Number.isFinite(Date.parse(value));
}
function projectValue(value) {
  if (!value || typeof value.key !== 'string' || !value.key.trim() || value.key.length > 500 || typeof value.name !== 'string' || !value.name.trim() || [...value.name].length > 100) return null;
  if (value.path != null && (typeof value.path !== 'string' || !path.isAbsolute(value.path) || value.path.length > 2000)) return null;
  const repository = value.repository == null ? null : normalizeRepositoryIdentity(value.repository) || normalizeRepositoryIdentity('https://' + value.repository);
  if (value.repository != null && !repository) return null;
  return { key: value.key, name: value.name, ...(value.path ? { path: value.path } : {}), ...(repository ? { repository } : {}) };
}
async function loadProjectMappings(config, options) {
  const byWorkspace = new Map(), byPath = new Map(), byId = new Map(), bySession = new Map();
  const local = path.join(config.scriptsRoot || scriptsRoot, '.local');
  const files = options.mappingFiles || [path.join(local, 'cursor-exports', 'export-limits.json'), path.join(config.runtimeRoot, 'cursor-export-report.json'), path.join(local, 'cursor-exports', 'records.json')];
  const add = (row, workspaceId, sessionId) => {
    const project = projectValue(row);
    if (!project) return;
    const id = 'cursor-project-' + hash(project.key.trim()).slice(0, 24);
    // Earlier mappings remain authoritative for an already imported identity.
    if (!byId.has(id)) byId.set(id, project);
    const saved = byId.get(id);
    if (typeof workspaceId === 'string' && !byWorkspace.has(workspaceId)) byWorkspace.set(workspaceId, saved);
    if (saved.path && !byPath.has(normalizeSourcePath(saved.path))) byPath.set(normalizeSourcePath(saved.path), saved);
    if (typeof sessionId === 'string' && !bySession.has(sessionId)) bySession.set(sessionId, saved);
  };
  for (const file of files) {
    await privatePath(config, file);
    const saved = await readLimitedJson(file);
    for (const row of Array.isArray(saved?.projects) ? saved.projects : []) add(row, row.workspace_id);
    for (const row of Array.isArray(saved?.messages) ? saved.messages : []) add(row.project, null, row.session_id);
  }
  const snapshotFile = path.join(config.runtimeRoot, 'cursor-inbox', 'records.json');
  await privatePath(config, snapshotFile);
  const snapshot = await readLimitedJson(snapshotFile);
  if (snapshot) {
    if (snapshot.source_id !== config.sourceId || snapshot.writer_id !== config.writerId) throw fail('CURSOR_EXPORT_SOURCE_CONFLICT', 'The existing Cursor checkpoint belongs to another source.');
    // Imports retain the raw project keys in ignored export artifacts. Recover
    // them before consulting the normalized checkpoint, whose IDs are hashes.
    for (const exported of snapshot.exports || []) {
      if (!/^[a-f0-9]{64}$/.test(exported.digest || '')) throw fail('CURSOR_EXPORT_SOURCE_CONFLICT', 'The existing Cursor export checkpoint is invalid.');
      const file = await privatePath(config, path.join(config.runtimeRoot, 'cursor-inbox', 'exports', exported.digest + '.json'));
      const raw = await readLimitedJson(file);
      for (const row of Array.isArray(raw?.messages) ? raw.messages : []) add(row.project, null, row.session_id);
    }
    for (const saved of snapshot.projects || []) {
      const mapped = byId.get(saved.id);
      if (!mapped) continue;
      const canonical = { id: saved.id, name: mapped.name.trim(), paths: mapped.path ? [normalizeSourcePath(mapped.path)] : [], kind: 'external', ...(mapped.repository ? { repository: mapped.repository, logical_project_id: 'repo:' + mapped.repository } : {}) };
      if (hash(saved) !== hash(canonical)) throw fail('CURSOR_EXPORT_PROJECT_CONFLICT', 'The old export mapping does not match the imported project identity. Retain the material and inspect the mapping.');
    }
  }
  return { byWorkspace, byPath, byId, bySession };
}
async function workspaces(root, skipped) {
  await noLinks(root);
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  const found = new Map();
  for (const entry of entries) {
    if (entry.isSymbolicLink()) throw fail('CURSOR_EXPORT_SYMLINK', 'The Cursor workspace directory must not traverse symbolic links.');
    if (!entry.isDirectory()) continue;
    try {
      const saved = await readLimitedJson(path.join(root, entry.name, 'workspace.json'), 1024 * 1024);
      if (saved && typeof saved.folder === 'string') found.set(entry.name, saved.folder);
      else if (saved) count(skipped, 'unsupported_workspace');
    } catch (error) {
      if (error.code === 'CURSOR_EXPORT_SYMLINK') throw error;
      count(skipped, 'invalid_workspace_json');
    }
  }
  return found;
}
async function originFromConfig(directory) {
  const gitDirectory = path.join(directory, '.git');
  await noLinks(gitDirectory);
  const info = await fs.stat(gitDirectory).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  // Worktree gitdir files, includes and executable Git configuration are not followed.
  if (!info?.isDirectory()) return null;
  const file = path.join(gitDirectory, 'config');
  await noLinks(file);
  const stat = await fs.stat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!stat?.isFile() || stat.size > 1024 * 1024) return null;
  let origin = false;
  for (const line of (await fs.readFile(file, 'utf8')).split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) origin = /^\s*\[remote\s+"origin"\]\s*(?:[#;].*)?$/.test(line);
    else if (origin) {
      const match = /^\s*url\s*=\s*(.*?)\s*$/.exec(line);
      if (match) return normalizeRepositoryIdentity(match[1].replace(/^"(.*)"$/, '$1'));
    }
  }
  return null;
}
async function projectFor(workspaceId, folder, mappings, sessionId) {
  if (mappings.byWorkspace.has(workspaceId)) return mappings.byWorkspace.get(workspaceId);
  if (mappings.bySession.has(sessionId)) return mappings.bySession.get(sessionId);
  let local = null, remoteName = null;
  if (typeof folder === 'string') {
    try {
      const uri = new URL(folder);
      if (uri.protocol === 'file:') local = path.resolve(fileURLToPath(uri));
      if (uri.protocol === 'vscode-remote:') remoteName = decodeURIComponent(uri.pathname).replace(/\/+$/, '').split('/').at(-1);
    } catch { /* Unknown workspace URI keeps its own stable identity. */ }
  }
  if (local) {
    await noLinks(local);
    if (mappings.byPath.has(normalizeSourcePath(local))) return mappings.byPath.get(normalizeSourcePath(local));
    const repository = await originFromConfig(local);
    return { key: local, name: path.basename(local).slice(0, 100) || 'Cursor workspace', path: local, ...(repository ? { repository } : {}) };
  }
  return { key: 'cursor-workspace:' + workspaceId, name: (remoteName || workspaceId).slice(0, 100) };
}
async function snapshotDatabase(config, source, options) {
  const maximum = options.maxDatabaseBytes ?? DATABASE_LIMIT;
  if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > DATABASE_LIMIT) throw fail('CURSOR_DATABASE_LIMIT', 'The Cursor database size limit is invalid.');
  const wal = source + '-wal', attempts = [];
  let selected;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const before = { database: await fingerprint(source, maximum), wal: await fingerprint(wal, maximum) };
    if (!before.database) throw fail('CURSOR_DATABASE_MISSING', 'The local Cursor database is missing. Genuine records cannot be exported automatically.');
    const root = await privatePath(config, path.join(config.runtimeRoot, 'cursor-db-snapshots', crypto.randomUUID()));
    await fs.mkdir(root, { recursive: true });
    const copy = path.join(root, 'state.vscdb');
    await fs.copyFile(source, copy);
    if (before.wal) {
      try { await fs.copyFile(wal, copy + '-wal'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if (options.afterCopy) await options.afterCopy({ attempt, root, source, copy });
    const after = { database: await fingerprint(source, maximum), wal: await fingerprint(wal, maximum) };
    const stable = hash(before) === hash(after);
    attempts.push({ attempt, root, before, after, stable });
    selected = { root, copy, sourceChanged: !stable, attempts };
    await atomicJson(await privatePath(config, path.join(root, 'snapshot.json')), { schema_version: 1, source, attempt, before, after, stable });
    if (stable) return selected;
  }
  // Preserve the final best-effort snapshot and make concurrent-write limits explicit.
  return selected;
}

/** Copy first, then read visible Cursor bubbles from the project-local snapshot.
 * Caller owns any collector lock; this exporter does not acquire or reenter it.
 * Explicit source paths support isolated fixtures on non-Windows hosts. */
export async function exportCursorRecords(config, options = {}) {
  const platform = options.platform || process.platform;
  const databasePath = options.databasePath ?? config.cursorDatabasePath;
  if (databasePath == null && (platform !== 'win32' || config.cursorAutoExport !== true)) throw fail('CURSOR_AUTO_EXPORT_DISABLED', 'Local Cursor automatic export must be explicitly enabled on Windows.');
  const appData = options.appData || process.env.APPDATA;
  if (databasePath == null && !appData) throw fail('CURSOR_DATABASE_MISSING', 'The local Cursor data directory was not found.');
  if (!(config.sourceKind === 'cursor' || config.sourceKind?.startsWith('cursor-')) || !config.sourceId || !config.writerId) throw fail('CURSOR_PROFILE_REQUIRED', 'Select the local Cursor source first.');
  await privatePath(config, config.runtimeRoot);
  const source = path.resolve(databasePath ?? path.join(appData, 'Cursor', 'User', 'globalStorage', 'state.vscdb'));
  const workspaceRoot = options.workspaceStorageRoot ?? config.cursorWorkspaceStorageRoot ?? path.join(path.dirname(path.dirname(source)), 'workspaceStorage');
  // The hourly activity probe needs visible record times only. Reuse the last
  // private export when both the original DB and WAL are exactly unchanged.
  // Ordinary collection still always takes its own fresh verified snapshot.
  if (options.reuseStableSnapshot === true) {
    const report = await readLimitedJson(await privatePath(config, path.join(config.runtimeRoot, 'cursor-export-report.json')));
    const previous = report?.snapshot_attempts?.at(-1);
    if (report?.source_id === config.sourceId && report.source_database === source && report.sourceChanged === false && previous?.stable) {
      const current = { database: await fingerprint(source, DATABASE_LIMIT), wal: await fingerprint(source + '-wal', DATABASE_LIMIT) };
      if (hash(current) === hash(previous.after)) {
        const file = await privatePath(config, path.join(path.dirname(report.snapshot_database), 'records.json'));
        const saved = await readLimitedJson(file);
        if (saved?.provenance?.producer === 'cursor' && Array.isArray(saved.messages)) return { file, report, reused: true };
      }
    }
  }
  const snapshot = await snapshotDatabase(config, source, options);
  const skipped = {}, folders = await workspaces(workspaceRoot, skipped), mappings = await loadProjectMappings(config, options);
  const projects = new Map(), subagents = new Map(), roles = {}, sessions = new Set(), messages = [], seen = new Map(), deferredRecords = [];
  let bubbles = 0, attachmentUsers = 0, messageBytes = 0, hasMore = false;
  const { DatabaseSync } = await import('node:sqlite');
  const database = new DatabaseSync(snapshot.copy, { readOnly: true, allowExtension: false });
  try {
    database.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF;');
    for (const [table, columns] of [['composerHeaders', ['composerId', 'workspaceId', 'isSubagent', 'subagentTypeName']], ['cursorDiskKV', ['key', 'value']]]) {
      const actual = new Set(database.prepare('PRAGMA table_info(' + table + ')').all().map(row => row.name));
      if (columns.some(column => !actual.has(column))) throw fail('CURSOR_DATABASE_SCHEMA', 'The Cursor database schema is incompatible with the visible-record export protocol.');
    }
    const headers = new Map(database.prepare('SELECT composerId, workspaceId, isSubagent, subagentTypeName FROM composerHeaders').all().map(row => [row.composerId, row]));
    for (const row of database.prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE 'bubbleId:%'").iterate()) {
      bubbles++;
      let bubble;
      if ((typeof row.value === 'string' ? Buffer.byteLength(row.value) : row.value?.byteLength || 0) > 16 * 1024 * 1024) { count(skipped, 'oversized_bubble'); continue; }
      try { bubble = JSON.parse(typeof row.value === 'string' ? row.value : Buffer.from(row.value).toString('utf8')); }
      catch { count(skipped, 'bad_json'); continue; }
      const parts = typeof row.key === 'string' && /^bubbleId:([^:]+):([^:]+)$/.exec(row.key);
      if (!parts || !bubble || typeof bubble !== 'object' || parts[2] !== bubble.bubbleId) { count(skipped, 'bad_key'); continue; }
      const role = bubble.type === 1 ? 'user' : bubble.type === 2 ? 'assistant' : null;
      if (!role) { count(skipped, 'other_type'); continue; }
      if (bubble.isSimulatedMsg) { count(skipped, 'simulated_' + role); continue; }
      if (bubble.isSystemMsg || bubble.isSystemMessage || ['system', 'tool', 'reasoning'].includes(bubble.role) || bubble.isToolMessage || bubble.isReasoning) { count(skipped, 'non_visible_' + role); continue; }
      if (typeof bubble.text !== 'string' || !bubble.text.trim()) { count(skipped, 'empty_' + role); continue; }
      if (!validTimestamp(bubble.createdAt)) { count(skipped, 'bad_timestamp'); continue; }
      const header = headers.get(parts[1]);
      if (!header || typeof header.workspaceId !== 'string' || !header.workspaceId.trim()) { count(skipped, 'no_header'); continue; }
      if (options.after && Date.parse(bubble.createdAt) <= Date.parse(options.after)) continue;
      if (options.recordsOnly) {
        if (header.isSubagent) { count(skipped, 'subagent'); continue; }
        if (role === 'assistant') {
          const phase = String(bubble.phase || bubble.channel || '').toLowerCase();
          if (['analysis', 'reasoning', 'commentary'].includes(phase)) { count(skipped, 'non_final_assistant'); continue; }
          if (bubble.isStreaming === true || bubble.isFinished === false || bubble.isComplete === false) { count(skipped, 'unfinished_assistant'); deferredRecords.push({ id: bubble.bubbleId, session_id: parts[1], timestamp: bubble.createdAt, reason: 'unfinished' }); continue; }
          // A finished progress bubble is still progress. Unknown native formats
          // stay pending until an explicit final-answer marker becomes available.
          if (!['final', 'final_answer'].includes(phase) && bubble.isFinalAnswer !== true && bubble.isFinalResponse !== true) { count(skipped, 'assistant_final_state_unknown'); deferredRecords.push({ id: bubble.bubbleId, session_id: parts[1], timestamp: bubble.createdAt, reason: 'final_state_unknown' }); continue; }
        }
      }
      if (parts[1].length > 500 || parts[2].length > 500 || !parts[2].trim()) { count(skipped, 'invalid_id'); continue; }
      if (!projects.has(header.workspaceId)) projects.set(header.workspaceId, await projectFor(header.workspaceId, folders.get(header.workspaceId), mappings, parts[1]));
      const message = { id: parts[2], session_id: parts[1], timestamp: bubble.createdAt, role, text: bubble.text, project: projects.get(header.workspaceId) };
      const identity = hash([parts[1], parts[2]]), digest = hash(message);
      if (seen.has(identity)) {
        if (seen.get(identity) !== digest) throw fail('CURSOR_EXPORT_MESSAGE_CONFLICT', 'The Cursor database contains conflicting versions of one message. Existing evidence was preserved.');
        count(skipped, 'duplicate'); continue;
      }
      seen.set(identity, digest);
      if (options.recordsOnly) {
        // The upload layer performs privacy filtering before these leave memory.
        const safe = options.transform ? options.transform(message) : message;
        if (!safe) continue;
        const nextBytes = Buffer.byteLength(JSON.stringify(safe)) + 1;
        if (messageBytes + nextBytes > (options.maximumBytes || OUTPUT_LIMIT)) { hasMore = true; break; }
        messageBytes += nextBytes;
        count(roles, role); sessions.add(parts[1]); messages.push(safe); continue;
      }
      messageBytes += Buffer.byteLength(JSON.stringify(message));
      if (messageBytes > OUTPUT_LIMIT || messages.length >= 250000) throw fail('CURSOR_EXPORT_OUTPUT_LIMIT', 'Cursor visible records exceed 64 MiB or the message-count limit. Truncated records were not published.');
      if (role === 'user') {
        const context = bubble.context && typeof bubble.context === 'object' ? bubble.context : {};
        if (['images', 'attachedCodeChunks', 'attachedFolders', 'attachedFoldersNew'].some(key => Array.isArray(bubble[key]) ? bubble[key].length > 0 : Boolean(bubble[key])) || Array.isArray(context.fileSelections) && context.fileSelections.length) attachmentUsers++;
      }
      if (header.isSubagent) {
        if (!subagents.has(parts[1])) subagents.set(parts[1], { session_id: parts[1], workspace_id: header.workspaceId, type: typeof header.subagentTypeName === 'string' ? header.subagentTypeName : '', user_dispatch_messages: 0, assistant_messages: 0 });
        subagents.get(parts[1])[role === 'user' ? 'user_dispatch_messages' : 'assistant_messages']++;
      }
      count(roles, role); sessions.add(parts[1]); messages.push(message);
    }
  } finally { database.close(); }
  if (options.recordsOnly) return { messages, has_more: hasMore, deferred_records: deferredRecords, coverage: { status: 'partial', source_partial: true, scope: 'local_user_and_explicit_final_text', source_changed: snapshot.sourceChanged, deferred_assistant_records: (skipped.assistant_final_state_unknown || 0) + (skipped.unfinished_assistant || 0), deferred_reasons: { final_state_unknown: skipped.assistant_final_state_unknown || 0, unfinished: skipped.unfinished_assistant || 0 } }, sourceChanged: snapshot.sourceChanged };
  messages.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp) || a.session_id.localeCompare(b.session_id) || a.id.localeCompare(b.id));
  const exportedAt = (options.now ? new Date(options.now) : new Date()).toISOString();
  const exportMethod = 'Read-only local DB/WAL snapshot: visible text/createdAt; no simulated/system/tool/reasoning/empty text. Subagent user=dispatch, not human; no attachments. Partial.' + (snapshot.sourceChanged ? ' Source changed during copying.' : '');
  const payload = { schema_version: 1, provenance: { producer: 'cursor', export_method: exportMethod, exported_at: exportedAt, coverage: 'partial' }, messages };
  const report = { schema_version: 1, source_id: config.sourceId, exported_at: exportedAt, coverage: 'partial', source_database: source, snapshot_database: snapshot.copy, sourceChanged: snapshot.sourceChanged, snapshot_attempts: snapshot.attempts, bubbles_scanned: bubbles, messages: messages.length, sessions: sessions.size, roles, projects: [...projects].sort(([a], [b]) => a.localeCompare(b)).map(([workspace_id, project]) => ({ workspace_id, ...project })), skipped, real_user_bubbles_with_attachment_metadata: attachmentUsers, subagent_sessions: [...subagents.values()].sort((a, b) => a.session_id.localeCompare(b.session_id)), human_user_messages: (roles.user || 0) - [...subagents.values()].reduce((sum, row) => sum + row.user_dispatch_messages, 0), notes: ['The source database is read only by file copy. SQLite opens the project-local snapshot; the source database and its WAL/SHM are not written.', 'A database does not establish complete history: unstored, active, remote or deleted records may be absent.', 'Attachments, tool output and hidden reasoning are excluded from visible text. Dates are not inferred for fragments without timestamps.', 'Subagent user records are agent dispatches rather than human speech. Private session statistics retain this distinction.'] };
  const reportFile = await privatePath(config, path.join(snapshot.root, 'export-report.json'));
  await atomicJson(reportFile, report);
  if (!messages.length) throw Object.assign(fail('CURSOR_EXPORT_EMPTY', 'No visible Cursor records with genuine timestamps were found. The snapshot and export report were retained.'), { reportFile });
  const bytes = JSON.stringify(payload, null, 2) + '\n';
  if (Buffer.byteLength(bytes) > OUTPUT_LIMIT) throw fail('CURSOR_EXPORT_OUTPUT_LIMIT', 'The Cursor export exceeds 64 MiB. Truncated records were not published.');
  const file = await privatePath(config, path.join(snapshot.root, 'records.json'));
  await fs.writeFile(file, bytes, { mode: 0o600 });
  await atomicJson(await privatePath(config, path.join(config.runtimeRoot, 'cursor-export-report.json')), report);
  return { file, report, reportFile };
}
