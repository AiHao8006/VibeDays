import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicJson, inside, diaryDate, dayBoundaryHour, dayBoundaryMetadata, readJson, hash, normalizeSourcePath } from '../../core/common.mjs';
import { readCodexProjects, workProjectDirectory } from './projects.mjs';
import { isOpaqueProjectName } from '../../shared/project-names.mjs';
import { applyHistoryScope } from '../../core/history-scope.mjs';
import { hasLocalRecordsInWindow } from '../../shared/local-record-activity.js';
import { redactRecordText, truncateRecordText } from '../../core/records/privacy.mjs';
import { createRecordPrefix } from '../../core/records/prefix.mjs';
import { cleanUserMessageBody } from '../../core/message-time-anchors.mjs';

const VERSION = 4;
// Parser changes invalidate source caches, while the shared snapshot fingerprint
// envelope stays compatible with publication, timeline and membership repair.
export const SOURCE_CACHE_VERSION = 6;
const RECOMMENDED_PLUGINS_FILTER_VERSION = 1;
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const string = value => typeof value === 'string' ? value : '';
const plain = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const unprefix = value => string(value).replace(/^\\\\\?\\/, '');
export const normalizePath = (value, platform = process.platform) => normalizeSourcePath(value, platform);
const guardianName = value => typeof value === 'string' && /^(guardian|guardian_review)$/i.test(value);
const guardianSource = value => guardianName(value) || Boolean(value?.guardian_review || value?.subagent?.guardian_review || guardianName(value?.subagent?.other));
const sourceKind = value => guardianSource(value) ? 'guardian_review' : typeof value === 'string' ? value : value?.subagent ? 'subagent' : '';
const issue = (code, file, extra = {}) => ({ code, file: path.basename(file || ''), ...extra });
const eventDay = (timestamp, timezone, boundaryHour = 4) => Number.isFinite(Date.parse(timestamp)) ? diaryDate(new Date(timestamp), timezone, boundaryHour) : null;
const rawMessageId = (sessionId, message) => message.itemId || 'message-' + sha(JSON.stringify([sessionId, message.sourceLine || message.timestamp, message.role, message.phase])).slice(0, 24);
const UNDATED_COVERAGE_ERRORS = new Set([
  'source_read_failed', 'source_stat_failed', 'source_directory_unreadable', 'codex_home_unreadable',
  'source_header_unreadable', 'invalid_json_record', 'missing_message_timestamp', 'unknown_assistant_phase', 'unsupported_message_content', 'incomplete_tail',
  'sqlite_runtime_unavailable', 'sqlite_metadata_unavailable', 'session_index_unreadable',
]);

function approvalTranscript(text) {
  return typeof text === 'string'
    && text.trimStart().startsWith('The following is the Codex agent history whose request action you are assessing.')
    && ['>>> TRANSCRIPT START', '>>> TRANSCRIPT END', '>>> APPROVAL REQUEST START', '>>> APPROVAL REQUEST END'].every(marker => text.includes(marker));
}

/** Explicit source metadata wins over generic subagent labels. A title alone never excludes a human chat. */
export function guardianReviewReason({ header = {}, official = {} }, messages = []) {
  if (header.guardianReview === true || official.guardianReview === true || guardianName(header.threadSource) || guardianName(official.threadSource)) return 'guardian_metadata_files';
  const kinds = [header.threadSource, official.threadSource].map(value => string(value).trim().toLowerCase()).filter(Boolean);
  // Quoting a review template in a human chat is still real user material.
  // Unknown provenance also cannot establish that a whole session is a review.
  if (!kinds.includes('subagent') || kinds.some(kind => kind !== 'subagent')) return null;
  const title = string(official.title || header.title).trim();
  if (/^guardian review$/i.test(title) && messages.some(message => message.role === 'user' && approvalTranscript(message.text))) return 'guardian_legacy_template_files';
  return null;
}

export function coverageForDate(errors, date) {
  const relevant = errors.filter(error => error.date === date || (!error.date && UNDATED_COVERAGE_ERRORS.has(error.code)));
  return { status: relevant.length ? 'partial' : 'complete', errors: relevant };
}

export function sanitizeText(value, role = 'user') {
  let text = string(value);
  if (role === 'user') {
    text = cleanUserMessageBody(text);
  }
  return text
    .replace(/\b(?:sk-|xai-|gh[pousr]_|github_pat_)[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_SECRET]')
    .replace(/\bBearer\s+[A-Za-z0-9._-]{16,}/gi, 'Bearer [REDACTED_TOKEN]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_TOKEN]')
    .replace(/((?:["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret)["']?)\s*[=:]\s*["']?)[^\s"'\n,;]{8,}/gi, '$1[REDACTED_SECRET]')
    .trim();
}

function recommendedPluginWrappers(text) {
  return string(text).match(/<recommended_plugins>[\s\S]*?<\/recommended_plugins>/gi) || [];
}

/** Narrow current-cache migration: no raw JSONL read and no other text rewrite. */
function migrateRecommendedPlugins(cache) {
  if (cache.recommendedPluginsFilterVersion === RECOMMENDED_PLUGINS_FILTER_VERSION) return false;
  let wrappers = 0, emptied = 0;
  cache.messages = cache.messages.flatMap(message => {
    const matches = message.role === 'user' ? recommendedPluginWrappers(message.text) : [];
    if (!matches.length) return [message];
    wrappers += matches.length;
    const text = message.text.replace(/<recommended_plugins>[\s\S]*?<\/recommended_plugins>/gi, '').trim();
    if (!text) { emptied++; return []; }
    return [{ ...message, text }];
  });
  cache.filterStats ||= {};
  if (wrappers) cache.filterStats.recommended_plugins_wrappers = (cache.filterStats.recommended_plugins_wrappers || 0) + wrappers;
  if (emptied) cache.filterStats.boilerplate_or_nontext_message = (cache.filterStats.boilerplate_or_nontext_message || 0) + emptied;
  cache.recommendedPluginsFilterVersion = RECOMMENDED_PLUGINS_FILTER_VERSION;
  return true;
}

const textPart = part => typeof part === 'string' || typeof part?.text === 'string' && (part.type == null || ['text', 'input_text', 'output_text'].includes(string(part.type).toLowerCase()));

function contentText(content, { stripImageWrappers = false } = {}) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  // The desktop response projection surrounds an input_image with two
  // automatically generated text parts. Only that exact adjacent structure is
  // an attachment wrapper; literal image markup in a user's text stays text.
  const wrappers = new Set();
  if (stripImageWrappers) for (let i = 1; i < content.length - 1; i++) {
    if (string(content[i]?.type).toLowerCase() !== 'input_image') continue;
    const open = content[i - 1], close = content[i + 1];
    if (string(open?.type).toLowerCase() === 'input_text' && string(close?.type).toLowerCase() === 'input_text'
      && /^\s*<image\b[^>]*>\s*$/i.test(string(open.text)) && /^\s*<\/image>\s*$/i.test(string(close.text))) {
      wrappers.add(i - 1); wrappers.add(i + 1);
    }
  }
  return content.map((part, index) => !wrappers.has(index) && textPart(part) ? typeof part === 'string' ? part : part.text : '').filter(Boolean).join('\n');
}

function messageFrom(event, cwd, timezone, boundaryHour, { recordsOnly = false } = {}) {
  const payload = plain(event.payload);
  let item, origin;
  if (event.type === 'response_item' && payload.type === 'message') {
    item = payload; origin = 'response';
  } else if (event.type === 'event_msg' && payload.type === 'item_completed' && ['UserMessage', 'AgentMessage'].includes(payload.item?.type)) {
    item = { ...payload.item, role: payload.item.type === 'UserMessage' ? 'user' : 'assistant' }; origin = 'completed';
  } else if (event.type === 'event_msg' && payload.type === 'user_message') {
    item = { role: 'user', content: payload.message, id: payload.id || payload.client_id }; origin = 'legacy';
  } else if (event.type === 'event_msg' && payload.type === 'agent_message') {
    item = { role: 'assistant', content: payload.message, id: payload.id, phase: payload.phase }; origin = 'legacy';
  } else return null;
  const role = item.role;
  const phase = role === 'user' ? 'user' : item.phase || item.channel || '';
  if (!['user', 'assistant'].includes(role)) return { excluded: 'non_user_assistant_role' };
  if (role === 'assistant' && ['analysis', 'reasoning'].includes(phase)) return { excluded: 'reasoning' };
  if (role === 'assistant' && !['commentary', 'final_answer', 'final'].includes(phase)) return { excluded: 'unknown_assistant_phase', itemId: string(item.id) };
  const content = item.content ?? item.text;
  const passthrough = plain(payload.internal_chat_message_metadata_passthrough);
  const nativeProjection = recordsOnly ? {
    turnId: string(payload.turn_id || item.turn_id || payload.internal_chat_message_metadata_passthrough?.turn_id),
    imageCount: Array.isArray(content) ? content.filter(part => ['input_image', 'local_image'].includes(string(part?.type).toLowerCase())).length : 0,
    desktopImageProjection: origin === 'response' && typeof passthrough.turn_id === 'string' && Boolean(passthrough.turn_id)
      && Number.isFinite(passthrough.create_time) && Array.isArray(content) && Array.isArray(passthrough.content_item_metadata)
      && passthrough.content_item_metadata.length === content.length && Array.isArray(passthrough.content_item_kinds)
      && passthrough.content_item_kinds.length === content.length && content.some((part, index) => string(part?.type).toLowerCase() === 'input_image' && passthrough.content_item_kinds[index] === 'user.image'),
  } : {};
  const unsupportedContent = Array.isArray(content) && content.some(part => !textPart(part))
    || origin === 'legacy' && role === 'user' && ['images', 'local_images', 'audio', 'local_audio'].some(key => Array.isArray(payload[key]) && payload[key].length);
  const original = contentText(content, { stripImageWrappers: recordsOnly && role === 'user' });
  const wrappers = role === 'user' ? recommendedPluginWrappers(original).length : 0;
  const text = sanitizeText(original, role);
  if (!text) return { excluded: 'boilerplate_or_nontext_message', wrappers, unsupportedContent, ...(recordsOnly ? { role, origin, ...nativeProjection } : {}) };
  const timestamp = string(event.timestamp);
  if (!eventDay(timestamp, timezone, boundaryHour)) return { invalidTimestamp: true };
  return { itemId: string(item.id), timestamp, role, phase, text, cwd: string(cwd), origin, wrappers, unsupportedContent, ...nativeProjection,
    ...(recordsOnly ? { imageWrappersRemoved: original !== contentText(content) } : {}) };
}

function applyEvent(cache, event, line, timezone, boundaryHour = 4) {
  const payload = plain(event.payload);
  cache.filterStats ||= {};
  const count = (category, amount = 1) => cache.filterStats[category] = (cache.filterStats[category] || 0) + amount;
  if ((event.type === 'response_item' && ['reasoning', 'compaction'].includes(payload.type)) || (event.type === 'event_msg' && payload.item?.type === 'Reasoning')) count('reasoning');
  else if ((event.type === 'response_item' && ['function_call', 'function_call_output', 'custom_tool_call', 'custom_tool_call_output'].includes(payload.type)) || (event.type === 'event_msg' && (['CommandExecution', 'McpToolCall', 'FileChange', 'ImageView', 'Extension', 'SubAgentActivity', 'WebSearch', 'CollabAgentToolCall'].includes(payload.item?.type) || ['sub_agent_activity', 'patch_apply_end', 'web_search_end', 'mcp_tool_call_end'].includes(payload.type)))) count('tools_and_outputs');
  else if (['compacted', 'retained_context', 'world_state', 'inter_agent_communication_metadata'].includes(event.type) || event.type === 'response_item' && payload.type === 'agent_message' || event.type === 'event_msg' && ['Plan', 'ContextCompaction'].includes(payload.item?.type)) count('internal_context');
  const date = eventDay(event.timestamp, timezone, boundaryHour);
  if (date) cache.lastDate = date;
  if (event.type === 'session_meta' && !cache.header.id) {
    cache.header = {
      id: string(payload.id), timestamp: string(payload.timestamp || event.timestamp), cwd: string(payload.cwd),
      threadSource: string(payload.thread_source) || sourceKind(payload.source),
      guardianReview: guardianSource(payload.source) || guardianName(payload.thread_source),
      parentId: string(payload.parent_thread_id || payload.source?.subagent?.thread_spawn?.parent_thread_id),
      forkedFromId: string(payload.forked_from_id), agentPath: string(payload.agent_path), title: string(payload.title),
      summaryTask: payload.aidiary_summary === true || payload.source === 'aidiary_summary',
    };
    cache.cwd = cache.header.cwd;
  }
  if (event.type === 'turn_context' && typeof payload.cwd === 'string') cache.cwd = payload.cwd;
  const message = messageFrom(event, cache.cwd, timezone, boundaryHour);
  if (message?.unsupportedContent) {
    count('unsupported_message_content');
    cache.errors.push(issue('unsupported_message_content', cache.file, { line, date: cache.lastDate }));
  }
  if (message?.wrappers) count('recommended_plugins_wrappers', message.wrappers);
  if (message?.excluded) {
    count(message.excluded);
    if (message.excluded === 'unknown_assistant_phase') cache.errors.push(issue('unknown_assistant_phase', cache.file, { line, date: cache.lastDate, timestamp: event.timestamp, ...(message.itemId ? { itemId: message.itemId } : {}) }));
  } else if (message?.invalidTimestamp) cache.errors.push(issue('missing_message_timestamp', cache.file, { line, date: cache.lastDate }));
  else if (message) { const { wrappers, unsupportedContent, ...stored } = message; cache.messages.push({ ...stored, sourceLine: line }); }
}

export function parseRecords(events, { timezone = 'Asia/Shanghai', boundaryHour = 4, file = 'synthetic.jsonl' } = {}) {
  const cache = { file, header: {}, cwd: '', messages: [], errors: [], lastDate: null };
  events.forEach((event, index) => applyEvent(cache, event, index + 1, timezone, boundaryHour));
  return cache;
}

async function* streamedEvents(info, errors) {
  let pieces = [], length = 0, line = 0;
  for await (const chunk of createReadStream(info.file, { start: 0, end: info.size - 1, highWaterMark: 1024 * 1024 })) {
    let start = 0, newline;
    while ((newline = chunk.indexOf(10, start)) !== -1) {
      const part = chunk.subarray(start, newline), bytes = pieces.length ? Buffer.concat([...pieces, part], length + part.length) : part;
      line++;
      try { if (bytes.length) { const event = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')); if (!event || typeof event !== 'object' || Array.isArray(event)) throw new Error('Invalid event'); yield { event, line }; } }
      catch { errors.push(issue('invalid_json_record', info.file, { line })); }
      pieces = []; length = 0; start = newline + 1;
    }
    if (start < chunk.length) { const part = chunk.subarray(start); pieces.push(part); length += part.length; }
  }
  if (length) errors.push(issue('incomplete_tail', info.file, { line: line + 1 }));
}

/** V2 never advances a native cursor before queue persistence. Two streaming
 * passes retain only duplicate/latest-ID metadata, then an upload-sized prefix;
 * the rest stays in the original file for the next confirmed-map scan. */
export async function collectRecordPrefix(config, context = {}) {
  // A missing/wrong-account home is unavailable input, not an empty scan.
  // Check it before creating caches; the native directory remains read-only.
  try {
    if (!(await fs.stat(config.codexHome)).isDirectory()) throw new Error('not a directory');
    await fs.readdir(config.codexHome);
  } catch {
    throw Object.assign(new Error('The configured Codex history root is unavailable. Verify the actual Codex home and its read permissions; do not create a replacement directory.'), { code: 'CODEX_RECORD_ROOT_UNAVAILABLE' });
  }
  const runtime = await boundedRuntime(config), errors = [], meta = await metadata(config, runtime, errors), candidates = new Map();
  const files = (await Promise.all(['sessions', 'archived_sessions'].map(name => discover(path.join(config.codexHome, name), errors)))).flat();
  for (const info of files) {
    if (!info.size) continue;
    let header; try { header = await readHeader(info.file); } catch { errors.push(issue('source_header_unreadable', info.file)); continue; }
    const id = header.id || 'unknown-' + sha(normalizePath(info.file)).slice(0, 24), official = meta.threads.get(id);
    const preferred = normalizePath(info.file) === normalizePath(official?.rolloutPath), old = candidates.get(id);
    if (!old || preferred && !old.preferred || preferred === old.preferred && info.mtimeMs > old.mtimeMs) candidates.set(id, { ...info, id, header, official, preferred });
  }
  // Keep the same genuine header-based project evidence as the legacy reader
  // when the native project database is absent (for example a CLI-only home).
  for (const info of candidates.values()) if (!meta.threads.has(info.id)) meta.threads.set(info.id, { id: info.id, cwd: info.header.cwd, parentId: info.header.parentId || '', threadSource: info.header.threadSource, guardianReview: info.header.guardianReview });
  const catalog = await readCodexProjects(config, { metadata: meta });
  const projects = catalog.projects.map(({ id, name, paths, codex_project_id, repository, logical_project_id }) => ({ id, name, paths, codex_project_id, ...(repository ? { repository } : {}), ...(logical_project_id ? { logical_project_id } : {}) }));
  const resolveProject = await createProjectResolver(projects), prefix = createRecordPrefix(context), deferred = [], seen = new Set();
  const boundary = dayBoundaryHour(config), timezone = config.timezone || 'Asia/Shanghai';
  const before = timestamp => context.baselineAt && Date.parse(timestamp) <= Date.parse(context.baselineAt);
  for (const info of [...candidates.values()].sort((a, b) => a.id.localeCompare(b.id))) {
    context.signal?.throwIfAborted();
    const parent = meta.parents.get(info.id) || info.official?.parentId || info.header.parentId;
    if (info.header.threadSource === 'subagent' || info.official?.threadSource === 'subagent' || parent && !info.header.forkedFromId || guardianReviewReason(info) || info.header.summaryTask || config.excludedSessionIds?.includes(info.id)) continue;
    const primaryIds = new Set(), formalIds = new Set(), projections = new Map(), latest = new Map(), legacyLatest = new Map();
    const replacedResponses = new Set(), canonicalCompleted = new Set(), redundantCompleted = new Set();
    const fingerprint = message => sha([message.role, message.phase, message.text].join('\0'));
    let cwd = info.header.cwd || info.official?.cwd || '', pendingUserResponse = null;
    for await (const { event, line } of streamedEvents(info, errors)) {
      context.signal?.throwIfAborted();
      if (event.type === 'turn_context' && typeof event.payload?.cwd === 'string') cwd = event.payload.cwd;
      const message = messageFrom(event, cwd, timezone, boundary, { recordsOnly: true });
      if (message?.role === 'user') {
        // Pair corresponding projections one-to-one, never all equal texts in
        // a time window. Explicit turn evidence is required, and another user
        // event consumes/replaces the candidate, including a nontext message.
        if (message.origin === 'completed' && message.itemId && message.turnId && pendingUserResponse
          && line === pendingUserResponse.line + 1 && message.turnId === pendingUserResponse.turnId
          && message.imageCount === pendingUserResponse.imageCount && fingerprint(message) === pendingUserResponse.fingerprint
          && Math.abs(Date.parse(message.timestamp) - pendingUserResponse.time) <= 2000) {
          // Preserve the established response ID for ordinary text. The image
          // wrapper projection is the exceptional noncanonical representation.
          if (pendingUserResponse.imageWrappersRemoved) { replacedResponses.add(pendingUserResponse.line); canonicalCompleted.add(line); }
          else redundantCompleted.add(line);
        }
        pendingUserResponse = message.origin === 'response' && message.text && message.turnId && message.itemId
          ? { line, itemId: message.itemId, turnId: message.turnId, imageCount: message.imageCount, imageWrappersRemoved: message.imageWrappersRemoved, fingerprint: fingerprint(message), time: Date.parse(message.timestamp) } : null;
      }
      if (!message?.text || message.role === 'assistant' && !['final', 'final_answer'].includes(message.phase)) continue;
      if (message.role === 'assistant' && message.itemId) formalIds.add(message.itemId);
      if (message.origin === 'response') {
        if (message.itemId) { primaryIds.add(message.itemId); latest.set(message.itemId, line); if (message.role === 'assistant') formalIds.add(message.itemId); }
        const key = fingerprint(message); if (!projections.has(key)) projections.set(key, []); projections.get(key).push(Date.parse(message.timestamp));
      } else if (message.itemId) legacyLatest.set(message.itemId, line);
    }
    cwd = info.header.cwd || info.official?.cwd || '';
    for await (const { event, line } of streamedEvents(info, errors)) {
      context.signal?.throwIfAborted();
      if (event.type === 'turn_context' && typeof event.payload?.cwd === 'string') cwd = event.payload.cwd;
      const message = messageFrom(event, cwd, timezone, boundary, { recordsOnly: true });
      if (message?.unsupportedContent) errors.push(issue('unsupported_message_content', info.file, { line }));
      if (message?.invalidTimestamp) errors.push(issue('missing_message_timestamp', info.file, { line }));
      if (message?.excluded === 'unknown_assistant_phase' && Number.isFinite(Date.parse(event.timestamp)) && !before(event.timestamp) && (!message.itemId || !formalIds.has(message.itemId))) deferred.push({ id: message.itemId || info.id + ':' + line, timestamp: event.timestamp, reason: 'final_state_unknown' });
      if (!message?.text || before(message.timestamp) || message.role === 'assistant' && !['final', 'final_answer'].includes(message.phase)) continue;
      if (info.header.forkedFromId && Date.parse(message.timestamp) < Date.parse(info.header.timestamp) - 1000) continue;
      if (replacedResponses.has(line) || redundantCompleted.has(line)) continue;
      if (message.itemId && (message.origin === 'response' ? latest.get(message.itemId) !== line : primaryIds.has(message.itemId) && !canonicalCompleted.has(line) || legacyLatest.get(message.itemId) !== line)) continue;
      // A wrapped desktop projection may be observed just before its completed
      // event is appended. Hold it so the canonical ID cannot change next scan.
      if (message.origin === 'response' && message.imageWrappersRemoved && message.desktopImageProjection) {
        errors.push(issue('pending_user_projection', info.file, { line })); continue;
      }
      if (message.role === 'assistant' && message.origin !== 'response' && projections.get(fingerprint(message))?.some(time => Math.abs(time - Date.parse(message.timestamp)) <= 2000)) continue;
      const id = rawMessageId(info.id, { ...message, sourceLine: line }), key = hash([info.id, message.itemId || message.timestamp, fingerprint(message)]);
      if (seen.has(key)) continue; seen.add(key);
      const directoryProject = await resolveProject(message.cwd || cwd), native = { id, sessionId: info.id, timestamp: message.timestamp, role: message.role, text: message.text, cwd: message.cwd || cwd, projectId: directoryProject?.id || null, projectName: directoryProject?.name || null, ...(directoryProject?.repository ? { repository: directoryProject.repository } : {}) };
      const assigned = catalog.assignMessageProject(native, { parentId: parent || '', directoryProject });
      const membership = catalog.resolveMembership(info.id, { cwd: native.cwd, projectId: native.projectId, parentId: parent || '', directoryProject });
      const nativeProjectId = catalog.byIdentity.get(assigned.projectId)?.codex_project_id;
      if (prefix.offer({ ...assigned, membership_status: membership.status, ...(nativeProjectId ? { codex_project_id: nativeProjectId } : {}) }) === 'full') break;
    }
    const after = await fs.stat(info.file);
    if (after.size !== info.size || after.mtimeMs !== info.mtimeMs) errors.push(issue('source_changed_during_scan', info.file));
    if (prefix.has_more) break;
  }
  return { messages: prefix.messages, has_more: prefix.has_more, deferred_records: deferred, coverage: { status: errors.length || deferred.length || prefix.has_more ? 'partial' : 'complete', source_partial: errors.length > 0, scope: 'local_user_and_final_text' } };
}

async function boundedRuntime(config) {
  const workspace = await fs.realpath(config.workspaceRoot);
  const runtime = path.resolve(config.runtimeRoot);
  if (!inside(workspace, runtime) || inside(path.resolve(config.codexHome), runtime)) throw new Error('Collection caches must remain inside this project and outside the original Codex directory.');
  let existing = runtime;
  while (true) {
    try { existing = await fs.realpath(existing); break; }
    catch (error) { if (error.code !== 'ENOENT') throw error; const parent = path.dirname(existing); if (parent === existing) throw error; existing = parent; }
  }
  if (!inside(workspace, existing)) throw new Error('The collection cache path traverses a link outside the project.');
  await fs.mkdir(runtime, { recursive: true });
  return runtime;
}

async function runtimeDirectory(runtime, target) {
  if (!inside(runtime, target)) throw new Error('The collection cache directory is outside the runtime directory.');
  await fs.mkdir(target, { recursive: true });
  if (!inside(await fs.realpath(runtime), await fs.realpath(target))) throw new Error('The collection cache directory traverses an external link.');
  return target;
}

async function discover(root, errors) {
  const files = [];
  async function walk(directory) {
    let entries;
    try { entries = await fs.readdir(directory, { withFileTypes: true }); }
    catch (error) { if (error.code !== 'ENOENT') errors.push(issue('source_directory_unreadable', directory)); return; }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(target);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try { const stat = await fs.stat(target); files.push({ file: target, size: stat.size, mtimeMs: stat.mtimeMs }); }
        catch { errors.push(issue('source_stat_failed', target)); }
      }
    }
  }
  await walk(root);
  return files;
}

async function readHeader(file) {
  const handle = await fs.open(file, 'r');
  try {
    const buffer = Buffer.alloc(256 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const first = buffer.subarray(0, bytesRead).toString('utf8').replace(/^\uFEFF/, '').split('\n')[0];
    const event = JSON.parse(first);
    return parseRecords([event], { file }).header;
  } finally { await handle.close(); }
}

async function metadata(config, runtime, errors) {
  const result = { threads: new Map(), parents: new Map(), projects: [] };
  try {
    for (const line of (await fs.readFile(path.join(config.codexHome, 'session_index.jsonl'), 'utf8')).split(/\r?\n/)) {
      try { const value = JSON.parse(line); if (value.id) result.threads.set(value.id, { id: value.id, title: string(value.thread_name) }); } catch { /* The active final index line can be incomplete. */ }
    }
  } catch (error) { if (error.code !== 'ENOENT') errors.push(issue('session_index_unreadable', 'session_index.jsonl')); }
  let databases;
  try { databases = (await fs.readdir(config.codexHome)).filter(name => /^state_\d+\.sqlite$/.test(name)).sort((a, b) => Number(b.match(/\d+/)[0]) - Number(a.match(/\d+/)[0])); }
  catch { errors.push(issue('codex_home_unreadable', config.codexHome)); return result; }
  if (!databases.length) return result;
  let DatabaseSync;
  try { ({ DatabaseSync } = await import('node:sqlite')); }
  catch { errors.push(issue('sqlite_runtime_unavailable', 'state.sqlite')); return result; }
  const scratchRoot = path.join(runtime, 'metadata');
  await runtimeDirectory(runtime, scratchRoot);
  for (const name of databases) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const scratch = await fs.mkdtemp(path.join(scratchRoot, 'snapshot-'));
      const copied = path.join(scratch, 'state.sqlite');
      let database;
      try {
        const original = path.join(config.codexHome, name);
        const before = await fs.stat(original);
        const walBefore = await fs.stat(original + '-wal').catch(() => null);
        await fs.copyFile(original, copied);
        try { await fs.copyFile(original + '-wal', copied + '-wal'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        const after = await fs.stat(original);
        const walAfter = await fs.stat(original + '-wal').catch(() => null);
        if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || Boolean(walBefore) !== Boolean(walAfter) || (walBefore && (walBefore.size !== walAfter.size || walBefore.mtimeMs !== walAfter.mtimeMs || walBefore.ino !== walAfter.ino))) throw new Error('Source metadata changed during snapshot');
        database = new DatabaseSync(copied, { readOnly: true, enableForeignKeyConstraints: false, allowExtension: false });
        database.exec('PRAGMA query_only=ON');
        const tables = new Set(database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
        if (!tables.has('threads')) throw new Error('No metadata table');
        const columns = new Set(database.prepare('PRAGMA table_info(threads)').all().map(row => row.name));
        const allowed = ['id', 'rollout_path', 'cwd', 'name', 'title', 'source', 'thread_source', 'agent_path', 'created_at_ms', 'created_at', 'project_id', 'recency_at_ms', 'updated_at_ms', 'recency_at', 'updated_at'];
        const rows = database.prepare('SELECT ' + allowed.filter(column => columns.has(column)).map(column => '"' + column + '"').join(',') + ' FROM threads').all();
        for (const row of rows) {
          let source = row.source || {}; try { source = JSON.parse(row.source || '{}'); } catch { /* Keep older plain source strings. */ }
          result.threads.set(row.id, {
            id: row.id, rolloutPath: unprefix(row.rollout_path), cwd: string(row.cwd), title: string(row.name) || string(row.title),
            threadSource: string(row.thread_source) || sourceKind(source), parentId: string(source?.subagent?.thread_spawn?.parent_thread_id),
            guardianReview: guardianSource(source) || guardianName(row.thread_source),
            agentPath: string(row.agent_path), createdAt: row.created_at_ms ?? (row.created_at ? row.created_at * 1000 : null),
            projectId: row.project_id, hasProjectColumn: columns.has('project_id'),
            recencyAt: row.recency_at_ms ?? row.updated_at_ms ?? (row.recency_at ?? row.updated_at) * 1000,
          });
        }
        if (tables.has('thread_spawn_edges')) for (const row of database.prepare('SELECT parent_thread_id,child_thread_id FROM thread_spawn_edges').all()) result.parents.set(row.child_thread_id, row.parent_thread_id);
        if (tables.has('projects') && tables.has('project_roots')) {
          const grouped = new Map();
          for (const row of database.prepare('SELECT p.id,p.name,r.path,r.position FROM projects p JOIN project_roots r ON r.project_id=p.id ORDER BY r.position').all()) {
            if (!grouped.has(row.id)) grouped.set(row.id, { codex_project_id: row.id, name: string(row.name), paths: [] });
            grouped.get(row.id).paths.push(unprefix(row.path));
          }
          result.projects = [...grouped.values()].filter(project => project.paths.length).map(project => ({ id: 'project-' + sha(normalizePath(project.paths[0])).slice(0, 12), ...project }));
        }
        return result;
      } catch {
        if (attempt === 1 && name === databases.at(-1)) errors.push(issue('sqlite_metadata_unavailable', name));
      } finally {
        database?.close();
        if (!inside(runtime, scratch) || !path.basename(scratch).startsWith('snapshot-')) throw new Error('The metadata cache cleanup path is invalid.');
        await fs.rm(scratch, { recursive: true, force: true });
      }
    }
  }
  return result;
}

async function prefixHasher(file, length) {
  const hasher = crypto.createHash('sha256');
  let bytes = 0;
  if (length) for await (const chunk of createReadStream(file, { start: 0, end: length - 1 })) { hasher.update(chunk); bytes += chunk.length; }
  return { hasher, bytes };
}

async function parseSource(info, cached, timezone, boundaryHour) {
  let cache, hasher, incremental = false;
  if (cached?.version === SOURCE_CACHE_VERSION && (cached.dayBoundaryHour ?? 0) === boundaryHour && cached.completeBytes > 0 && info.size >= cached.completeBytes && info.size >= cached.size) {
    const prefix = await prefixHasher(info.file, cached.completeBytes);
    if (prefix.bytes === cached.completeBytes && prefix.hasher.copy().digest('hex') === cached.prefixHash) {
      cache = { ...cached, header: { ...cached.header }, filterStats: { ...cached.filterStats }, messages: [...cached.messages], errors: cached.errors.filter(error => !['incomplete_tail', 'source_changed_during_scan'].includes(error.code)) };
      hasher = prefix.hasher; incremental = true;
    }
  }
  if (!cache) {
    cache = { version: SOURCE_CACHE_VERSION, dayBoundaryHour: boundaryHour, file: info.file, header: {}, cwd: '', filterStats: {}, messages: [], errors: [], lastDate: null, completeBytes: 0, lines: 0 };
    hasher = crypto.createHash('sha256');
  }
  let pieces = [], pendingLength = 0;
  if (info.size > cache.completeBytes) for await (const chunk of createReadStream(info.file, { start: cache.completeBytes, end: info.size - 1, highWaterMark: 1024 * 1024 })) {
    let start = 0, newline;
    while ((newline = chunk.indexOf(10, start)) !== -1) {
      const piece = chunk.subarray(start, newline + 1);
      const raw = pieces.length ? Buffer.concat([...pieces, piece], pendingLength + piece.length) : piece;
      hasher.update(raw); cache.completeBytes += raw.length; cache.lines++;
      let text = raw.subarray(0, raw.length - 1).toString('utf8').replace(/^\uFEFF/, '');
      if (text.endsWith('\r')) text = text.slice(0, -1);
      if (text.trim()) {
        let event;
        try { event = JSON.parse(text); }
        catch { cache.errors.push(issue('invalid_json_record', info.file, { line: cache.lines, date: cache.lastDate })); }
        if (event) applyEvent(cache, event, cache.lines, timezone, boundaryHour);
      }
      pieces = []; pendingLength = 0; start = newline + 1;
    }
    if (start < chunk.length) { const piece = chunk.subarray(start); pieces.push(piece); pendingLength += piece.length; }
  }
  if (pendingLength) cache.errors.push(issue('incomplete_tail', info.file, { line: cache.lines + 1, date: cache.lastDate }));
  const after = await fs.stat(info.file);
  if (after.size !== info.size || after.mtimeMs !== info.mtimeMs) cache.errors.push(issue('source_changed_during_scan', info.file, { date: diaryDate(new Date(), timezone, boundaryHour) }));
  cache.size = info.size; cache.mtimeMs = info.mtimeMs; cache.prefixHash = hasher.digest('hex');
  return { cache, incremental };
}

export function deduplicateMessages(messages) {
  const primaryIds = new Set(), primaryHashes = new Map();
  const fingerprint = message => sha([message.role, message.phase, message.text].join('\0'));
  for (const message of messages) if (message.origin === 'response') {
    if (message.itemId) primaryIds.add(message.itemId);
    const key = fingerprint(message);
    if (!primaryHashes.has(key)) primaryHashes.set(key, []);
    primaryHashes.get(key).push(Date.parse(message.timestamp));
  }
  const seen = new Set(), result = [];
  for (const message of messages) {
    const textHash = fingerprint(message);
    // Repeated requests such as "continue" on a later day are distinct messages.
    // Text fallback is only for the near-simultaneous duplicate projections.
    const projectionMatch = primaryHashes.get(textHash)?.some(timestamp => Math.abs(timestamp - Date.parse(message.timestamp)) <= 2000);
    if (message.origin !== 'response' && ((message.itemId && primaryIds.has(message.itemId)) || projectionMatch)) continue;
    const key = message.itemId ? message.itemId + ':' + textHash : message.timestamp + ':' + textHash;
    if (!seen.has(key)) { seen.add(key); result.push(message); }
  }
  return result;
}

async function commonGitDirectory(cwd) {
  let directory = path.resolve(unprefix(cwd));
  for (let depth = 0; depth < 32; depth++) {
    const dotGit = path.join(directory, '.git');
    try {
      const stat = await fs.lstat(dotGit);
      let gitDirectory;
      if (stat.isDirectory()) gitDirectory = dotGit;
      else if (stat.isFile()) {
        const match = (await fs.readFile(dotGit, 'utf8')).match(/^gitdir:\s*(.+)\s*$/m);
        if (match) gitDirectory = path.resolve(directory, match[1].trim());
      }
      if (gitDirectory) {
        try { gitDirectory = path.resolve(gitDirectory, (await fs.readFile(path.join(gitDirectory, 'commondir'), 'utf8')).trim()); } catch (error) { if (error.code !== 'ENOENT') return null; }
        return normalizePath(await fs.realpath(gitDirectory));
      }
    } catch (error) { if (!['ENOENT', 'ENOTDIR'].includes(error.code)) return null; }
    const parent = path.dirname(directory); if (parent === directory) break; directory = parent;
  }
  return null;
}

export async function createProjectResolver(projects) {
  const roots = projects.flatMap(project => project.paths.map(root => ({ project, root: normalizePath(root) }))).sort((a, b) => b.root.length - a.root.length);
  const gitProjects = new Map(), lookup = new Map();
  for (const project of projects) for (const root of project.paths) {
    const common = await commonGitDirectory(root); if (common && !gitProjects.has(common)) gitProjects.set(common, project);
  }
  return async cwd => {
    const normalized = normalizePath(cwd);
    if (!normalized) return null;
    if (lookup.has(normalized)) return lookup.get(normalized);
    let project = roots.find(entry => normalized === entry.root || normalized.startsWith(entry.root + '/'))?.project || null;
    if (!project) { const common = await commonGitDirectory(cwd); project = common && gitProjects.get(common) || null; }
    lookup.set(normalized, project); return project;
  };
}

/** Preserve validated published assignments; new metadata must not rewrite all history. */
async function publishedAssignments(config, boundaryHour) {
  const saved = await readJson(path.join(config.runtimeRoot, 'snapshot.json')).catch(() => null);
  if (!saved || (saved.day_boundary_hour ?? 0) !== boundaryHour || saved.timezone && saved.timezone !== config.timezone || !config.dataRoot || !config.sourceId) return new Map();
  const base = path.join(config.dataRoot, 'sources', config.sourceId), active = await readJson(path.join(base, 'active.json')).catch(() => null);
  if (active && !/^[a-z0-9][a-z0-9-]{0,79}$/.test(active.version || '')) return new Map();
  const root = config.effectiveRoot || (active ? path.join(base, 'versions', active.version) : base);
  const result = new Map();
  for (const day of saved.days || []) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day.date || '') || !Array.isArray(day.messages) || day.inputHash !== hash({ version: VERSION, messages: day.messages, coverage: day.coverage })) continue;
    const published = await readJson(path.join(root, 'days', day.date + '.json')).catch(() => null);
    if (!published || published.input_hash !== day.inputHash) continue;
    for (const message of day.messages) result.set(message.sessionId + ':' + message.id, message);
  }
  return result;
}

function sameMessageContent(a, b) {
  return ['id', 'sessionId', 'timestamp', 'role', 'text', 'cwd', 'title'].every(key => a[key] === b[key]);
}

/** Model-free hourly probe. Reuse parsing rules without advancing collector caches or snapshots. */
export async function hasNewLocalRecords(config, window) {
  const boundaryHour = dayBoundaryHour(config), runtime = await boundedRuntime(config), errors = [];
  const files = (await Promise.all(['sessions', 'archived_sessions'].map(name => discover(path.join(config.codexHome, name), errors)))).flat();
  if (errors.length) throw Object.assign(new Error('Local records are unavailable'), { code: 'LOCAL_ACTIVITY_UNAVAILABLE' });
  const recent = files.filter(info => info.mtimeMs >= Date.parse(window.since));
  if (!recent.length) return false;
  const meta = await metadata(config, runtime, errors);
  for (const info of recent) {
    const cacheFile = path.join(runtime, 'source-cache', sha(normalizePath(info.file)) + '.json');
    const saved = await readJson(cacheFile).catch(() => null);
    const cache = saved?.version === SOURCE_CACHE_VERSION && (saved.dayBoundaryHour ?? 0) === boundaryHour && saved.size === info.size && saved.mtimeMs === info.mtimeMs
      ? saved : (await parseSource(info, saved, config.timezone || 'Asia/Shanghai', boundaryHour)).cache;
    if (cache.errors.some(error => ['incomplete_tail', 'source_changed_during_scan'].includes(error.code))) throw Object.assign(new Error('Local records are changing'), { code: 'LOCAL_ACTIVITY_UNAVAILABLE' });
    const header = cache.header, official = meta.threads.get(header.id);
    if (header.summaryTask || config.excludedSessionIds?.includes(header.id) || guardianReviewReason({ header, official }, cache.messages)) continue;
    const ownCreated = Date.parse(header.timestamp) || official?.createdAt;
    const inherited = Boolean(header.parentId || header.forkedFromId || official?.parentId || meta.parents.get(header.id));
    const messages = deduplicateMessages(cache.messages).filter(message => !inherited || !Number.isFinite(ownCreated) || Date.parse(message.timestamp) >= ownCreated - 1000);
    if (hasLocalRecordsInWindow(messages, window, config.historyScope)) return true;
  }
  return false;
}

export async function collectSnapshot(config, { onProgress = () => {} } = {}) {
  const boundaryHour = dayBoundaryHour(config);
  const runtime = await boundedRuntime(config), cacheRoot = path.join(runtime, 'source-cache');
  await runtimeDirectory(runtime, cacheRoot);
  const cacheMaximum = config.recordsCacheBytes || 134217728;
  let recordsCacheBytes = 0;
  if (config.recordsOnly) {
    for (const file of await fs.readdir(cacheRoot)) recordsCacheBytes += (await fs.stat(path.join(cacheRoot, file))).size;
    if (recordsCacheBytes > cacheMaximum) throw Object.assign(new Error('The bounded Codex record cache is full. Ask an agent to inspect its retained checkpoint.'), { code: 'RECORDS_CACHE_FULL' });
  }
  const errors = [], meta = await metadata(config, runtime, errors), candidates = new Map();
  const files = (await Promise.all(['sessions', 'archived_sessions'].map(name => discover(path.join(config.codexHome, name), errors)))).flat();
  const stats = { sourceFiles: files.length, uniqueSessions: 0, excludedGuardians: 0, excludedSummaryTasks: 0, excludedCategories: {}, cachedFiles: 0, incrementalFiles: 0, reparsedFiles: 0, duplicateMessages: 0, inheritedMessagesExcluded: 0, messages: 0, bytes: 0, activeDays: 0, sourceBytes: files.reduce((sum, file) => sum + file.size, 0) };
  for (const info of files) {
    const cacheFile = path.join(cacheRoot, sha(normalizePath(info.file)) + '.json');
    let cached = null;
    try { cached = JSON.parse(await fs.readFile(cacheFile, 'utf8')); } catch { /* Missing or corrupt local cache is rebuilt. */ }
    let header = cached?.version === SOURCE_CACHE_VERSION ? cached.header : null;
    // Current caches missing the explicit flag need only their bounded first
    // record. Older parser caches are rebuilt to recover missing Linux events.
    if (!header?.id || typeof header.guardianReview !== 'boolean') try {
      const refreshed = await readHeader(info.file);
      if (refreshed.id) {
        header = { ...header, ...refreshed };
        if (cached?.version === SOURCE_CACHE_VERSION && cached.header?.id === refreshed.id) {
          cached = { ...cached, header };
          await atomicJson(cacheFile, cached);
        }
      }
    } catch { errors.push(issue('source_header_unreadable', info.file)); }
    const id = header?.id || 'unknown-' + sha(normalizePath(info.file)).slice(0, 24);
    const official = meta.threads.get(id), preferred = normalizePath(info.file) === normalizePath(official?.rolloutPath);
    const candidate = { ...info, id, header: header || {}, cacheFile, cached, official, preferred };
    const previous = candidates.get(id);
    if (!previous || (preferred && !previous.preferred) || (preferred === previous.preferred && info.mtimeMs > previous.mtimeMs)) candidates.set(id, candidate);
  }
  stats.uniqueSessions = candidates.size;
  const parentId = id => meta.parents.get(id) || candidates.get(id)?.official?.parentId || candidates.get(id)?.header.parentId || '';
  const rootId = id => { const seen = new Set(); let current = id; while (parentId(current) && !seen.has(current)) { seen.add(current); current = parentId(current); } return current; };
  const ordered = [...candidates.values()].sort((a, b) => Number(Boolean(parentId(a.id))) - Number(Boolean(parentId(b.id))) || a.id.localeCompare(b.id));
  for (const id of candidates.keys()) if (parentId(id)) meta.parents.set(id, parentId(id));
  // CLI histories can have no native project rows. Include session headers when
  // SQLite is absent, keeping directory evidence available without guessing names.
  for (const info of candidates.values()) if (!meta.threads.has(info.id)) meta.threads.set(info.id, { id: info.id, cwd: info.header.cwd, parentId: parentId(info.id), threadSource: info.header.threadSource, guardianReview: info.header.guardianReview });
  const catalog = await readCodexProjects(config, { metadata: meta });
  meta.projects = catalog.projects.map(({ id, name, paths, codex_project_id, repository, logical_project_id }) => ({ id, name, paths, codex_project_id, ...(repository ? { repository } : {}), ...(logical_project_id ? { logical_project_id } : {}) }));
  const assignments = await publishedAssignments(config, boundaryHour);
  const resolveProject = await createProjectResolver(meta.projects), days = new Map(), externalRefs = new Map(), globalIds = new Set(), globalAnonymous = new Set();
  const excludeGuardian = reason => {
    stats.excludedGuardians++;
    stats.excludedCategories[reason] = (stats.excludedCategories[reason] || 0) + 1;
  };
  for (let index = 0; index < ordered.length; index++) {
    const info = ordered[index], knownGuardian = guardianReviewReason(info, info.cached?.messages);
    if (config.recordsOnly && (info.header.threadSource === 'subagent' || info.official?.threadSource === 'subagent' || parentId(info.id) && !info.header.forkedFromId)) continue;
    if (knownGuardian) { excludeGuardian(knownGuardian); continue; }
    if (info.header.summaryTask || config.excludedSessionIds?.includes(info.id)) { stats.excludedSummaryTasks++; continue; }
    await onProgress({ phase: 'scanning', completed: index + 1, total: ordered.length });
    let cache;
    try {
      let needsWrite = false;
      if (info.cached?.version === SOURCE_CACHE_VERSION && (info.cached.dayBoundaryHour ?? 0) === boundaryHour && info.cached.size === info.size && info.cached.mtimeMs === info.mtimeMs) { cache = info.cached; stats.cachedFiles++; }
      else {
        const result = await parseSource(info, info.cached, config.timezone || 'Asia/Shanghai', boundaryHour); cache = result.cache;
        if (result.incremental) stats.incrementalFiles++; else stats.reparsedFiles++;
        needsWrite = true;
      }
      if (config.recordsOnly) {
        const formalIds = new Set(cache.messages.filter(message => message.role === 'assistant' && ['final', 'final_answer'].includes(message.phase) && message.itemId).map(message => message.itemId));
        const remainingErrors = cache.errors.filter(error => error.code !== 'unknown_assistant_phase' || !error.itemId || !formalIds.has(error.itemId));
        if (remainingErrors.length !== cache.errors.length) { cache.errors = remainingErrors; needsWrite = true; }
        const retained = deduplicateMessages(cache.messages).filter(message => (message.role === 'user' || ['final', 'final_answer'].includes(message.phase)) && (!config.recordsBaselineAt || Date.parse(message.timestamp) > Date.parse(config.recordsBaselineAt))).map(message => {
          const cleaned = redactRecordText(message.text), limited = truncateRecordText(cleaned.text, config.recordsMessageBytes || 65536);
          return { ...message, text: limited.text, ...((limited.truncation || message.recordTruncation) ? { recordTruncation: limited.truncation || message.recordTruncation } : {}), ...(cleaned.count || message.recordRedactions ? { recordRedactions: Math.max(cleaned.count, message.recordRedactions || 0) } : {}) };
        }).filter(message => config.recordsKnown?.[hash([info.id, rawMessageId(info.id, message)])]?.native_text_hash !== hash([message.role, new Date(message.timestamp).toISOString(), message.text, message.recordTruncation || null]));
        if (retained.length !== cache.messages.length || retained.some((message, index) => message.text !== cache.messages[index]?.text)) needsWrite = true;
        cache.messages = retained;
      }
      if (migrateRecommendedPlugins(cache)) needsWrite = true;
      if (needsWrite) {
        if (config.recordsOnly) {
          const oldBytes = (await fs.stat(info.cacheFile).catch(error => { if (error.code === 'ENOENT') return null; throw error; }))?.size || 0;
          recordsCacheBytes += Buffer.byteLength(JSON.stringify(cache, null, 2)) + 1 - oldBytes;
          if (recordsCacheBytes > cacheMaximum) throw Object.assign(new Error('The bounded Codex record cache is full. Ask an agent to inspect its retained checkpoint.'), { code: 'RECORDS_CACHE_FULL' });
        }
        await atomicJson(info.cacheFile, cache);
      }
    } catch (error) { if (error.code === 'RECORDS_CACHE_FULL') throw error; errors.push(issue('source_read_failed', info.file, { sessionId: info.id })); continue; }
    const parsedGuardian = guardianReviewReason({ ...info, header: cache.header }, cache.messages);
    if (parsedGuardian) { excludeGuardian(parsedGuardian); continue; }
    const messages = deduplicateMessages(cache.messages), root = rootId(info.id), rootInfo = candidates.get(root);
    const ownCreated = Date.parse(info.header.timestamp) || info.official?.createdAt;
    const hasInheritedHistory = Boolean(parentId(info.id) || info.header.forkedFromId);
    const messageErrors = cache.errors.map(error => ({ ...error, sessionId: info.id }));
    errors.push(...messageErrors);
    for (const [category, count] of Object.entries(cache.filterStats || {})) stats.excludedCategories[category] = (stats.excludedCategories[category] || 0) + count;
    stats.duplicateMessages += cache.messages.length - messages.length;
    for (const cachedMessage of messages) {
      // Reapply redaction to old local caches when the privacy rules improve.
      const message = { ...cachedMessage, text: sanitizeText(cachedMessage.text, cachedMessage.role) };
      if (!message.text) { stats.excludedCategories.boilerplate_or_nontext_message = (stats.excludedCategories.boilerplate_or_nontext_message || 0) + 1; continue; }
      if (hasInheritedHistory && Number.isFinite(ownCreated) && Date.parse(message.timestamp) < ownCreated - 1000) { stats.inheritedMessagesExcluded++; continue; }
      const fingerprint = sha([message.role, message.phase, message.text].join('\0'));
      const identity = message.itemId ? message.itemId + ':' + fingerprint : message.timestamp + ':' + fingerprint;
      const seen = message.itemId ? globalIds : globalAnonymous;
      // Identical concurrent messages in independent sessions are separate facts.
      // Shared inherited projections are only duplicates within one parent tree.
      const treeIdentity = root + ':' + identity;
      if (seen.has(treeIdentity)) { stats.duplicateMessages++; continue; } seen.add(treeIdentity);
      const cwd = parentId(info.id) ? rootInfo?.official?.cwd || rootInfo?.header.cwd || message.cwd : message.cwd || info.official?.cwd || info.header.cwd;
      const project = await resolveProject(cwd);
      const date = eventDay(message.timestamp, config.timezone || 'Asia/Shanghai', boundaryHour);
      let published = {
        id: config.recordsOnly ? rawMessageId(info.id, message) : message.itemId || 'message-' + sha(info.id + ':' + identity).slice(0, 24), sessionId: info.id,
        timestamp: message.timestamp, role: message.role, text: message.text, projectId: project?.id || null,
        projectName: project?.name || null, cwd: unprefix(cwd), title: info.official?.title || info.header.title || '',
        ...(config.recordsOnly && message.recordTruncation ? { truncation: message.recordTruncation } : {}),
        ...(config.recordsOnly && message.recordRedactions ? { recordRedactions: message.recordRedactions } : {}),
      };
      const membership = catalog.resolveMembership(info.id, { cwd, projectId: project?.id, parentId: parentId(info.id), directoryProject: project });
      const previous = assignments.get(info.id + ':' + published.id);
      if (previous && sameMessageContent(previous, published)) {
        const obsoleteWorkName = workProjectDirectory(published.cwd) && isOpaqueProjectName(previous.projectName);
        const currentName = catalog.byIdentity.get(previous.projectId)?.name;
        const replacementName = isOpaqueProjectName(currentName) ? null : currentName || null;
        published = { ...published, projectId: previous.projectId, projectName: obsoleteWorkName ? replacementName : previous.projectName };
      }
      else published = catalog.assignMessageProject(published, { parentId: parentId(info.id), directoryProject: project });
      if (membership.status === 'projectless') {
        if (!externalRefs.has(date)) externalRefs.set(date, new Set());
        externalRefs.get(date).add(info.id);
        if (published.projectId && !meta.projects.some(item => item.id === published.projectId)) meta.projects.push({ id: published.projectId, name: published.projectName, paths: [], kind: 'external' });
      }
      if (!days.has(date)) days.set(date, []);
      days.get(date).push(published); stats.messages++; stats.bytes += Buffer.byteLength(published.text);
    }
  }
  const resultDays = [...days].sort(([a], [b]) => a.localeCompare(b)).map(([date, messages]) => {
    messages.sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.id.localeCompare(b.id) || a.sessionId.localeCompare(b.sessionId));
    const coverage = coverageForDate(errors, date);
    return { date, inputHash: sha(JSON.stringify({ version: VERSION, messages, coverage })), messages, coverage, external_refs: [...(externalRefs.get(date) || [])].sort() };
  });
  stats.activeDays = resultDays.length; stats.firstDate = resultDays[0]?.date || null; stats.lastDate = resultDays.at(-1)?.date || null;
  stats.excludedCategories.guardian_review_files = stats.excludedGuardians;
  stats.excludedCategories.summary_task_files = stats.excludedSummaryTasks;
  stats.excludedCategories.inherited_prefix_messages = stats.inheritedMessagesExcluded;
  stats.excludedCategories.duplicate_messages = stats.duplicateMessages;
  stats.parseErrors = errors.filter(error => error.code === 'invalid_json_record').length;
  // A pending display name needs real retained material. Unused virtual roots
  // must not introduce null names into a publication with nothing to summarize.
  const usedProjects = new Set(resultDays.flatMap(day => day.messages.map(message => message.projectId)));
  const projects = meta.projects.filter(project => project.name != null || usedProjects.has(project.id));
  const snapshot = applyHistoryScope({ days: resultDays, projects, stats, errors, ...dayBoundaryMetadata(config) }, config.historyScope);
  if (config.recordsOnly && Buffer.byteLength(JSON.stringify(snapshot, null, 2)) + 1 > cacheMaximum) throw Object.assign(new Error('The bounded Codex upload snapshot is full.'), { code: 'RECORDS_CACHE_FULL' });
  await atomicJson(path.join(runtime, 'snapshot.json'), snapshot);
  await onProgress({ phase: 'scanning', completed: ordered.length, total: ordered.length });
  return snapshot;
}
