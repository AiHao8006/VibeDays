import fs from 'node:fs/promises';
import path from 'node:path';
import { hash, inside } from '../../shared/local-files.mjs';
import { cancellationError } from '../../core/cancellation.mjs';
import { isKnownRecord } from '../../core/records/prefix.mjs';
import { redactRecordText, truncateRecordText } from '../../core/records/privacy.mjs';

const fail = (code, message) => Object.assign(new Error(message), { code });
const MAX_LINE_BYTES = 4 * 1024 * 1024, MAX_DEFERRED = 10000, MAX_FILES = 100000;
const validIdentity = value => typeof value === 'string' && value.length > 0 && value.length <= 500;
const validTime = value => typeof value === 'string' && /(?:Z|[+-]\d{2}:\d{2})$/i.test(value) && Number.isFinite(Date.parse(value));
const abort = context => { if (context.signal?.aborted) throw cancellationError(); };

async function snapshotGuard(configured, context) {
  const marker = path.join(configured, '.vibedays-snapshot.json');
  const stat = await fs.lstat(marker).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!stat) return null;
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 4096) throw fail('CLAUDE_SNAPSHOT_UNAVAILABLE', 'The external transcript snapshot guard is invalid.');
  let value;
  try { value = JSON.parse(await fs.readFile(marker, 'utf8')); }
  catch { throw fail('CLAUDE_SNAPSHOT_UNAVAILABLE', 'The external transcript snapshot guard is unavailable.'); }
  if (!value || value.schema_version !== 1 || value.state !== 'ready' || !validTime(value.synchronized_at) || !validTime(value.expires_at) || value.snapshot_id != null && !/^[a-f0-9]{64}$/.test(value.snapshot_id)) throw fail('CLAUDE_SNAPSHOT_UNAVAILABLE', 'The external transcript snapshot is not ready.');
  const now = context.now == null ? Date.now() : new Date(context.now).getTime();
  if (!Number.isFinite(now) || Date.parse(value.synchronized_at) > now || Date.parse(value.expires_at) <= now || Date.parse(value.expires_at) <= Date.parse(value.synchronized_at)) throw fail('CLAUDE_SNAPSHOT_STALE', 'The external transcript snapshot is stale or has an invalid clock. Refresh it before collection.');
  return value.snapshot_id ? 'snapshot:' + value.snapshot_id : 'marker:' + hash(value);
}

async function noLinks(target) {
  const absolute = path.resolve(target), parsed = path.parse(absolute);
  let current = parsed.root;
  for (const part of absolute.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const info = await fs.lstat(current);
    if (info.isSymbolicLink()) throw fail('CLAUDE_RECORD_LINK', 'Claude record paths cannot follow links.');
  }
  return absolute;
}

async function discover(root, context, state) {
  const files = [];
  async function visit(directory, depth) {
    abort(context);
    if (depth > 8) { state.partial = true; return; }
    const handle = await fs.opendir(directory);
    try {
      for await (const entry of handle) {
        abort(context);
        if (entry.isSymbolicLink()) throw fail('CLAUDE_RECORD_LINK', 'Claude record paths cannot follow links.');
        // Native subagent transcripts are not human conversations.
        if (entry.isDirectory()) { if (entry.name !== 'subagents') await visit(path.join(directory, entry.name), depth + 1); }
        else if (entry.isFile() && entry.name.endsWith('.jsonl') && !entry.name.startsWith('agent-')) {
          if (files.length >= MAX_FILES) throw fail('CLAUDE_RECORD_FILE_LIMIT', 'The Claude transcript file limit was exceeded. Ask an agent to inspect the selected root.');
          files.push(path.join(directory, entry.name));
        }
      }
    } finally { await handle.close().catch(error => { if (error.code !== 'ERR_DIR_CLOSED') throw error; }); }
  }
  await visit(root, 0);
  return files.sort((a, b) => a.localeCompare(b, 'en'));
}

/** A fixed-size read snapshot never waits for an actively growing transcript.
 * Oversized lines/torn JSON remain a coverage limitation, with no retained body. */
async function* events(file, context, state, snapshot) {
  await noLinks(file);
  const handle = await fs.open(file, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw fail('CLAUDE_RECORD_FILE_INVALID', 'A Claude transcript must be an ordinary file.');
    if (stat.size < snapshot.size || stat.dev !== snapshot.dev || stat.ino !== snapshot.ino || stat.size === snapshot.size && stat.mtimeMs !== snapshot.mtimeMs) throw fail('CLAUDE_RECORD_CHANGED', 'A Claude transcript changed during its read snapshot. Retry collection.');
    const chunk = Buffer.alloc(65536); let offset = 0, pieces = [], bytes = 0, oversized = false;
    const parse = value => {
      try { const row = JSON.parse(value.toString('utf8').replace(/^\uFEFF/, '')); if (row && typeof row === 'object' && !Array.isArray(row)) return row; }
      catch {}
      state.partial = true; return null;
    };
    while (offset < snapshot.size) {
      abort(context);
      const read = await handle.read(chunk, 0, Math.min(chunk.length, snapshot.size - offset), offset);
      if (!read.bytesRead) { state.partial = true; break; }
      offset += read.bytesRead; let start = 0;
      for (let index = 0; index < read.bytesRead; index++) {
        if (chunk[index] !== 10) continue;
        const part = chunk.subarray(start, index);
        if (!oversized && bytes + part.length <= MAX_LINE_BYTES) {
          if (part.length) pieces.push(Buffer.from(part));
          if (bytes + part.length) { const row = parse(Buffer.concat(pieces)); if (row) yield row; }
        } else state.partial = true;
        pieces = []; bytes = 0; oversized = false; start = index + 1;
      }
      if (start < read.bytesRead && !oversized) {
        const part = chunk.subarray(start, read.bytesRead); bytes += part.length;
        if (bytes > MAX_LINE_BYTES) { pieces = []; oversized = true; state.partial = true; }
        else pieces.push(Buffer.from(part));
      }
    }
    // A log writer appends newline-terminated events. An unterminated tail can
    // still be in flight even if its current prefix happens to be valid JSON.
    if (bytes || oversized) state.partial = true;
  } finally { await handle.close(); }
}

const injectedText = text => /^\s*(?:<(?:system-reminder|local-command-caveat|local-command-stdout|command-name|command-message|command-args|task-notification|teammate-message|user-prompt-submit-hook|ide_opened_file|ide_selection)\b|\[Request interrupted by user\b)/i.test(text);
function withoutInjectedEnvelopes(text) {
  const known = 'system-reminder|local-command-caveat|local-command-stdout|command-name|command-message|command-args|task-notification|teammate-message|user-prompt-submit-hook|ide_opened_file|ide_selection';
  // Native wrappers can follow genuine human text in the same text block.
  // Remove their bodies, then conservatively omit an unterminated wrapper tail.
  return text.replace(new RegExp('<(' + known + ')\\b[^>]*>[\\s\\S]*?<\\/\\1\\s*>', 'gi'), '')
    .replace(new RegExp('<(?:' + known + ')\\b[^>]*>[\\s\\S]*$', 'gi'), '').trim();
}

function visibleText(row) {
  const content = row.message?.content;
  if (typeof content === 'string') return withoutInjectedEnvelopes(content);
  if (!Array.isArray(content)) return '';
  // Tool result user envelopes and tool-call assistant envelopes are not formal
  // user/assistant text, including any adjacent progress prose.
  if (content.some(block => ['tool_result', 'tool_use', 'server_tool_use', 'tool_addition'].includes(block?.type))) return '';
  return content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => withoutInjectedEnvelopes(block.text)).filter(Boolean).join('\n');
}

function projectFor(row) {
  if (typeof row.cwd !== 'string' || !row.cwd || !(path.posix.isAbsolute(row.cwd) || path.win32.isAbsolute(row.cwd))) return undefined;
  const normalized = row.cwd.replaceAll('\\', '/').replace(/\/$/, '');
  return { id: 'claude-project-' + hash(normalized).slice(0, 24), name: normalized.split('/').at(-1) || 'Claude Code' };
}

function nativeKey(row, baselineAt) {
  if (!['user', 'assistant'].includes(row.type) || !validIdentity(row.uuid) || !validIdentity(row.sessionId) || !validTime(row.timestamp) || baselineAt && Date.parse(row.timestamp) <= Date.parse(baselineAt)) return null;
  return hash([row.sessionId, row.uuid]);
}

/** A fixed-size membership filter has no false negatives. False positives only
 * retain a harmless last-position entry, never exclude a unique native event.
 * Thus unique backlogs need no all-history ID map. */
function duplicateIndex() {
  const bits = Buffer.alloc(1024 * 1024), latest = new Map();
  return {
    latest,
    observe(key, position) {
      const indexes = [0, 8, 16, 24].map(offset => Number.parseInt(key.slice(offset, offset + 8), 16) % (bits.length * 8));
      const seen = indexes.every(index => bits[index >>> 3] & (1 << (index & 7)));
      for (const index of indexes) bits[index >>> 3] |= 1 << (index & 7);
      if (seen) {
        if (!latest.has(key) && latest.size >= 100000) throw fail('CLAUDE_RECORD_DUPLICATE_LIMIT', 'The bounded Claude duplicate-identity index is full. Ask an agent to inspect the selected transcript root.');
        latest.set(key, position);
      }
    },
  };
}

/** Two streaming passes retain bounded duplicate-ID metadata and only an
 * upload-sized candidate map, never the full conversation history. Latest native
 * rows are selected before the shared confirmed-record and new-record budget. */
export async function collectClaudeRecords(config, context = {}) {
  abort(context);
  const configured = config.claudeHome || config.recordRoot;
  if (typeof configured !== 'string' || !path.isAbsolute(configured)) throw fail('CLAUDE_RECORD_ROOT_INVALID', 'Select the actual absolute Claude Code configuration directory.');
  await noLinks(configured).catch(error => { if (error.code === 'ENOENT') throw fail('CLAUDE_RECORD_ROOT_MISSING', 'The selected Claude Code record directory is missing.'); throw error; });
  const snapshot = await snapshotGuard(configured, context);
  let root;
  try { root = await noLinks(path.join(configured, 'projects')); }
  catch (error) { if (error.code === 'ENOENT') throw fail('CLAUDE_RECORD_ROOT_MISSING', 'The selected Claude Code directory has no projects transcript directory. Preserve the binding and locate genuine records.'); throw error; }
  if (!inside(path.resolve(configured), root) || !(await fs.stat(root)).isDirectory()) throw fail('CLAUDE_RECORD_ROOT_INVALID', 'The Claude projects transcript root is invalid.');
  const maximum = context.maximumBytes || 8 * 1024 * 1024;
  if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 128 * 1024 * 1024) throw fail('CLAUDE_RECORD_BUDGET_INVALID', 'The Claude collection budget is invalid.');
  const state = { partial: false }, selected = new Map(), deferred = new Map();
  let bytes = 0, hasMore = false;
  const remove = key => { const previous = selected.get(key); if (previous) { bytes -= previous.bytes; selected.delete(key); } };
  const files = await discover(root, context, state);
  const snapshots = new Map(), duplicates = duplicateIndex(); let position = 0;
  for (const file of files) {
    abort(context);
    const snapshot = await fs.stat(await noLinks(file)); snapshots.set(file, snapshot);
    for await (const row of events(file, context, state, snapshot)) {
      abort(context); position++;
      const key = nativeKey(row, context.baselineAt);
      if (key) duplicates.observe(key, position);
    }
  }
  position = 0;
  for (let index = 0; index < files.length; index++) {
    abort(context);
    await context.onProgress?.({ phase: 'scanning', completed: index, total: files.length });
    for await (const row of events(files[index], context, state, snapshots.get(files[index]))) {
      abort(context); position++;
      const key = nativeKey(row, context.baselineAt);
      if (key && duplicates.latest.has(key) && duplicates.latest.get(key) !== position) continue;
      if (!['user', 'assistant'].includes(row.type) || row.isSidechain || row.isMeta || row.isCompactSummary || row.isVisibleInTranscriptOnly || row.isInjected || row.isSynthetic || row.sourceToolAssistantUUID || row.toolUseResult || row.agentId) continue;
      if (row.type === 'user' && (row.promptSource != null && row.promptSource !== 'typed' || row.turnOrigin != null && row.turnOrigin !== 'human' || row.origin?.kind != null && row.origin.kind !== 'human')) continue;
      if (row.message?.role !== row.type || !validIdentity(row.uuid) || !validIdentity(row.sessionId)) { state.partial = true; continue; }
      if (!validTime(row.timestamp)) { state.partial = true; continue; }
      if (context.baselineAt && Date.parse(row.timestamp) <= Date.parse(context.baselineAt)) continue;
      const text = visibleText(row);
      if (!text.trim() || injectedText(text)) { remove(key); deferred.delete(key); continue; }
      if (row.type === 'assistant' && row.message.stop_reason !== 'end_turn') {
        remove(key);
        const reason = ['max_tokens', 'pause_turn', 'stop_sequence'].includes(row.message.stop_reason) ? 'unfinished' : 'final_state_unknown';
        if (deferred.has(key) || deferred.size < MAX_DEFERRED) deferred.set(key, { id: row.uuid, session_id: row.sessionId, timestamp: row.timestamp, reason });
        else state.partial = true;
        continue;
      }
      deferred.delete(key);
      const raw = { id: row.uuid, sessionId: row.sessionId, timestamp: row.timestamp, role: row.type, text, ...(projectFor(row) ? { project: projectFor(row) } : {}) };
      const clean = redactRecordText(raw.text), limited = truncateRecordText(clean.text, context.messageBytes || 65536);
      const bounded = { ...raw, text: limited.text, ...(limited.truncation ? { truncation: limited.truncation } : {}), ...(clean.count ? { recordRedactions: clean.count } : {}) };
      const prepared = context.transform ? context.transform(bounded) : bounded;
      remove(key);
      if (!prepared || isKnownRecord(context.knownRecords?.[prepared.native_key || key], prepared)) continue;
      const size = Buffer.byteLength(JSON.stringify(prepared)) + 1;
      if (bytes + size > maximum) { hasMore = true; continue; }
      selected.set(key, { message: prepared, bytes: size }); bytes += size;
    }
  }
  await context.onProgress?.({ phase: 'scanning', completed: files.length, total: files.length });
  if (await snapshotGuard(configured, context) !== snapshot) throw fail('CLAUDE_SNAPSHOT_CHANGED', 'The external transcript snapshot changed during collection. Retry its coherent snapshot.');
  return { messages: [...selected.values()].map(value => value.message), deferred_records: [...deferred.values()], has_more: hasMore, coverage: { status: 'partial', source_partial: true, scope: 'native_claude_visible_text', ...(state.partial ? { read_limitations: true } : {}) } };
}
