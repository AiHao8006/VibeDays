import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicJson } from '../../../core/common.mjs';
import { assertUserDataPath, withUserDataLock } from '../../../core/preferences.mjs';
import { MAX_DOCUMENT_BYTES, TRANSIENT_RETENTION_MS, deterministicUuid, failure, normalizeUuid, orderMessages, projectFields, stable, validText, validUuid, validateCompanionDocument } from './document.mjs';

export const companionHistoryRoot = config => path.join(config.writerDataRoot || config.dataRoot, 'features', 'companion', 'conversations');
export const companionTransientRoot = config => path.join(config.localRoot || path.join(config.scriptsRoot || config.workspaceRoot, '.local'), 'companion', 'transient');
const timestamp = value => { const date = value instanceof Date ? value : new Date(value); if (!Number.isFinite(date.getTime())) throw failure('COMPANION_INVALID_TIME'); return date.toISOString(); };
const fileName = id => normalizeUuid(id) + '.json';
const isExpired = (document, now) => Date.parse(document.thread.created_at) + TRANSIENT_RETENTION_MS <= Date.parse(timestamp(now));
function assertWritable(config) { if (config.viewer || config.readOnly || config.localOnly) throw failure('COMPANION_VIEW_ONLY'); }
function provenance(config) { return Object.fromEntries([['source_id', config.sourceId], ['writer_id', config.writerId]].filter(([, value]) => value !== undefined && value !== null)); }
/** A sync's brief user-data commit must not discard an already generated reply. */
const withCompanionDataLock = (config, callback) => withUserDataLock(config, callback, { waitMs: 15000 });
async function checkedFile(config, root, id) { return assertUserDataPath(config, path.join(root, fileName(id))); }
async function readDocument(config, root, id) {
  const file = await checkedFile(config, root, id);
  const info = await fs.stat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!info) return null;
  if (!info.isFile() || info.size > MAX_DOCUMENT_BYTES) throw failure('COMPANION_DOCUMENT_TOO_LARGE');
  let document;
  try { document = JSON.parse(await fs.readFile(file, 'utf8')); } catch (error) { if (error.code === 'ENOENT') return null; if (error instanceof SyntaxError) throw failure('COMPANION_INVALID_DOCUMENT'); throw error; }
  validateCompanionDocument(document);
  if (document.thread.id !== normalizeUuid(id)) throw failure('COMPANION_IDENTITY_CONFLICT');
  return document;
}
export async function listCompanionDocuments(config, root) {
  root = await assertUserDataPath(config, root);
  const names = await fs.readdir(root).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  const result = [];
  for (const name of names.sort()) {
    if (/^[0-9a-f-]{36}\.json\.\d+\.[0-9a-f-]{36}\.tmp$/.test(name)) continue;
    if (!name.endsWith('.json') || !validUuid(name.slice(0, -5))) throw failure('COMPANION_INVALID_DOCUMENT');
    await checkedFile(config, root, name.slice(0, -5));
    result.push(name.slice(0, -5));
  }
  return result;
}
async function persist(config, root, document) {
  validateCompanionDocument(document);
  await atomicJson(await checkedFile(config, root, document.thread.id), document);
}
async function locate(config, id, now = new Date()) {
  const retained = await readDocument(config, companionHistoryRoot(config), id);
  if (retained) return { document: retained, retained: true };
  const transient = await readDocument(config, companionTransientRoot(config), id);
  return transient && !isExpired(transient, now) ? { document: transient, retained: false } : null;
}
export async function readThread(config, threadId, { now = new Date() } = {}) {
  const found = await locate(config, normalizeUuid(threadId), now);
  return found ? structuredClone(found.document.thread) : null;
}
function cursorValue(value) {
  if (value === null) return null;
  if (typeof value !== 'string' || value.length > 256 || !/^[a-zA-Z0-9_-]+$/.test(value)) throw failure('COMPANION_INVALID_CURSOR');
  let parsed;
  try { parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')); } catch { throw failure('COMPANION_INVALID_CURSOR'); }
  if (!parsed || Object.keys(parsed).sort().join(',') !== 'id,updated_at' || !validUuid(parsed.id) || typeof parsed.updated_at !== 'string' || !Number.isFinite(Date.parse(parsed.updated_at)) || new Date(parsed.updated_at).toISOString() !== parsed.updated_at) throw failure('COMPANION_INVALID_CURSOR');
  return parsed;
}
const compareThreads = (a, b) => b.updated_at.localeCompare(a.updated_at) || b.id.localeCompare(a.id);
export async function readCompanionHistory(config, { threadId = null, before = null, limit = 10, now = new Date() } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw failure('COMPANION_INVALID_LIMIT');
  if (threadId !== null) { const thread = await readThread(config, threadId, { now }); return { threads: thread ? [thread] : [], has_more: false, before: null }; }
  const cursor = cursorValue(before), threads = new Map();
  for (const [root, transient] of [[companionHistoryRoot(config), false], [companionTransientRoot(config), true]]) {
    for (const id of await listCompanionDocuments(config, root)) {
      if (threads.has(id)) continue;
      const document = await readDocument(config, root, id);
      if (document && (!transient || !isExpired(document, now))) threads.set(id, document.thread);
    }
  }
  const candidates = [...threads.values()].sort(compareThreads).filter(thread => !cursor || compareThreads(thread, cursor) > 0);
  const page = candidates.slice(0, limit), hasMore = candidates.length > limit;
  return { threads: structuredClone(page), has_more: hasMore, before: hasMore ? Buffer.from(JSON.stringify({ updated_at: page.at(-1).updated_at, id: page.at(-1).id })).toString('base64url') : null };
}
function assistantPayload(reply) {
  if (!reply || typeof reply !== 'object' || Array.isArray(reply) || !validText(reply.text, 20000)) throw failure('COMPANION_INVALID_MESSAGE');
  return Object.fromEntries(['text', 'emotion', 'references', 'model', 'reasoning_effort', 'handoff_to_codex', 'simulated'].filter(key => reply[key] !== undefined && !(key === 'reasoning_effort' && reply[key] === null)).map(key => [key, structuredClone(reply[key])]));
}
function sameProject(first, second) {
  const a = projectFields(first), b = projectFields(second);
  return a.project_members.length && b.project_members.length ? stable(a.project_members) === stable(b.project_members) : a.project_id === b.project_id;
}
export async function saveProactiveThread(config, { id, project, reply, eventId, now = new Date() }) {
  assertWritable(config);
  if (!validText(eventId, 1000)) throw failure('COMPANION_INVALID_EVENT');
  const fields = projectFields(project);
  if (!fields.project_id) throw failure('COMPANION_INVALID_PROJECT');
  id = id ? normalizeUuid(id) : deterministicUuid(['proactive', config.sourceId || '', config.writerId || '', eventId].join(':'));
  const created = timestamp(now), payload = assistantPayload(reply);
  return withCompanionDataLock(config, async () => {
    const existing = await locate(config, id, now);
    if (existing) {
      if (existing.document.event_id !== eventId || !sameProject(existing.document.thread, fields)) throw failure('COMPANION_IDENTITY_CONFLICT');
      return structuredClone(existing.document.thread);
    }
    const message = { id: deterministicUuid(id + ':proactive'), role: 'assistant', ...payload, created_at: created, ...provenance(config) };
    const document = { schema_version: 1, event_id: eventId, thread: { id, ...fields, messages: [message], created_at: created, updated_at: created } };
    await persist(config, companionTransientRoot(config), document);
    return structuredClone(document.thread);
  });
}
export async function appendUserMessage(config, { threadId = null, requestId, text, project = null, now = new Date() }) {
  assertWritable(config); requestId = normalizeUuid(requestId);
  if (!validText(text, 20000)) throw failure('COMPANION_INVALID_MESSAGE');
  const id = threadId === null ? requestId : normalizeUuid(threadId), created = timestamp(now);
  return withCompanionDataLock(config, async () => {
    const found = await locate(config, id, now);
    if (!found && threadId !== null) throw failure('COMPANION_THREAD_NOT_FOUND');
    const document = found ? structuredClone(found.document) : { schema_version: 1, thread: { id, ...projectFields(project), messages: [], created_at: created, updated_at: created } };
    if (project !== null && !sameProject(document.thread, project)) throw failure('COMPANION_IDENTITY_CONFLICT');
    const existing = document.thread.messages.find(message => message.role === 'user' && message.request_id === requestId);
    if (existing) {
      if (existing.text !== text) throw failure('COMPANION_REQUEST_CONFLICT');
      const existingReply = document.thread.messages.find(message => message.role === 'assistant' && message.request_id === requestId);
      return { thread: structuredClone(document.thread), message: structuredClone(existing), ...(existingReply ? { existingReply: structuredClone(existingReply) } : {}) };
    }
    const parent = document.thread.messages.at(-1);
    const message = { id: requestId, role: 'user', text, created_at: created, request_id: requestId, ...(parent ? { reply_to: parent.id } : {}), ...provenance(config) };
    document.thread.messages = orderMessages([...document.thread.messages, message]);
    document.thread.updated_at = document.thread.messages.map(item => item.created_at).sort().at(-1);
    await persist(config, companionHistoryRoot(config), document);
    if (found && !found.retained) await fs.rm(await checkedFile(config, companionTransientRoot(config), id), { force: true });
    return { thread: structuredClone(document.thread), message: structuredClone(message) };
  });
}
export async function appendAssistantMessage(config, { threadId, requestId, replyTo, reply, now = new Date() }) {
  assertWritable(config); threadId = normalizeUuid(threadId); requestId = normalizeUuid(requestId); replyTo = normalizeUuid(replyTo);
  const created = timestamp(now), payload = assistantPayload(reply);
  return withCompanionDataLock(config, async () => {
    const document = await readDocument(config, companionHistoryRoot(config), threadId);
    if (!document) throw failure('COMPANION_THREAD_NOT_FOUND');
    const parent = document.thread.messages.find(message => message.id === replyTo && message.role === 'user' && message.request_id === requestId);
    if (!parent) throw failure('COMPANION_INVALID_REPLY');
    if (document.thread.messages.some(message => message.role === 'assistant' && message.request_id === requestId)) return structuredClone(document.thread);
    const message = { id: deterministicUuid(threadId + ':' + requestId + ':assistant'), role: 'assistant', ...payload, created_at: created, reply_to: replyTo, request_id: requestId, ...provenance(config) };
    document.thread.messages = orderMessages([...document.thread.messages, message]);
    document.thread.updated_at = document.thread.messages.map(item => item.created_at).sort().at(-1);
    await persist(config, companionHistoryRoot(config), document);
    return structuredClone(document.thread);
  });
}
export async function cleanupTransient(config, { now = new Date() } = {}) {
  assertWritable(config); timestamp(now);
  return withCompanionDataLock(config, async () => {
    let removed = 0;
    const root = companionTransientRoot(config);
    for (const id of await listCompanionDocuments(config, root)) {
      const document = await readDocument(config, root, id);
      if (document && (isExpired(document, now) || await readDocument(config, companionHistoryRoot(config), id))) { await fs.rm(await checkedFile(config, root, id), { force: true }); removed++; }
    }
    return { removed };
  });
}
