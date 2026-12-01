import crypto from 'node:crypto';

export const MAX_DOCUMENT_BYTES = 16 * 1024 * 1024;
export const TRANSIENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const plain = value => value && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const exact = (value, required, optional = []) => plain(value) && required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => [...required, ...optional].includes(key));
export const failure = (code, message = code) => Object.assign(new Error(message), { code });
export const validUuid = value => typeof value === 'string' && uuidPattern.test(value);
export function normalizeUuid(value) {
  if (typeof value !== 'string' || !validUuid(value.toLowerCase())) throw failure('COMPANION_INVALID_ID');
  return value.toLowerCase();
}
export const validText = (value, max, empty = false) => typeof value === 'string' && value.length <= max && (empty || value.trim().length > 0) && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);
export const validTimestamp = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
export function stable(value) {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (plain(value)) return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}';
  return JSON.stringify(value);
}
export function deterministicUuid(value) {
  const bytes = crypto.createHash('sha256').update(value).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 80; bytes[8] = (bytes[8] & 63) | 128;
  const hex = bytes.toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}
function jsonData(value, depth = 0) {
  if (depth > 8) return false;
  if (value === null || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) return true;
  if (typeof value === 'string') return validText(value, 4000, true);
  if (Array.isArray(value)) return value.length <= 100 && value.every(item => jsonData(item, depth + 1));
  return plain(value) && Object.keys(value).length <= 32 && Object.entries(value).every(([key, item]) => !['__proto__', 'constructor', 'prototype'].includes(key) && validText(key, 100) && jsonData(item, depth + 1));
}
function validMembers(value) {
  return Array.isArray(value) && value.length <= 2000 && value.every(item => validText(item, 1000) && item.split('/').length === 2 && item.split('/').every(Boolean)) && new Set(value).size === value.length;
}
export function projectFields(project = null) {
  if (project == null) return { project_id: null, project_name: '', project_members: [] };
  const id = project.project_id ?? project.id;
  const name = project.project_name ?? project.name ?? id;
  const raw = project.project_members ?? project.members ?? [];
  const members = Array.isArray(raw) ? raw.map(item => typeof item === 'string' ? item : item?.source_id && item?.project_id ? item.source_id + '/' + item.project_id : '') : raw;
  if (!validText(id, 500) || !validText(name, 300) || !validMembers(members)) throw failure('COMPANION_INVALID_PROJECT');
  return { project_id: id, project_name: name, project_members: [...members].sort() };
}
function validateMessage(message) {
  const optional = ['reply_to', 'request_id', 'emotion', 'references', 'model', 'reasoning_effort', 'source_id', 'writer_id', 'handoff_to_codex', 'simulated'];
  if (!exact(message, ['id', 'role', 'text', 'created_at'], optional) || !validUuid(message.id) || !['user', 'assistant'].includes(message.role) || !validText(message.text, 20000) || !validTimestamp(message.created_at)) throw failure('COMPANION_INVALID_MESSAGE');
  for (const key of ['reply_to', 'request_id']) if (message[key] !== undefined && !validUuid(message[key])) throw failure('COMPANION_INVALID_MESSAGE');
  for (const key of ['emotion', 'model', 'reasoning_effort', 'source_id', 'writer_id']) if (message[key] !== undefined && !validText(message[key], key === 'writer_id' ? 200 : 100)) throw failure('COMPANION_INVALID_MESSAGE');
  for (const key of ['handoff_to_codex', 'simulated']) if (message[key] !== undefined && typeof message[key] !== 'boolean') throw failure('COMPANION_INVALID_MESSAGE');
  if (message.role === 'user' && ['emotion', 'references', 'model', 'reasoning_effort', 'handoff_to_codex', 'simulated'].some(key => message[key] !== undefined)) throw failure('COMPANION_INVALID_MESSAGE');
  if (message.references !== undefined && (!Array.isArray(message.references) || message.references.length > 32 || !jsonData(message.references) || Buffer.byteLength(JSON.stringify(message.references)) > 32768)) throw failure('COMPANION_INVALID_MESSAGE');
}
/** Stable causal ordering also handles equal timestamps and device clock skew. */
export function orderMessages(messages) {
  const remaining = new Map(messages.map(message => [message.id, message])), result = [], emitted = new Set();
  while (remaining.size) {
    const available = [...remaining.values()].filter(message => !message.reply_to || emitted.has(message.reply_to)).sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
    if (!available.length) throw failure('COMPANION_INVALID_REPLY');
    for (const message of available) { result.push(message); remaining.delete(message.id); emitted.add(message.id); }
  }
  return result;
}
export function validateCompanionDocument(document) {
  if (!exact(document, ['schema_version', 'thread'], ['event_id']) || document.schema_version !== 1 || document.event_id !== undefined && !validText(document.event_id, 1000)) throw failure('COMPANION_INVALID_DOCUMENT');
  const thread = document.thread;
  if (!exact(thread, ['id', 'project_id', 'project_name', 'messages', 'created_at', 'updated_at'], ['project_members']) || !validUuid(thread.id) || !validTimestamp(thread.created_at) || !validTimestamp(thread.updated_at) || !Array.isArray(thread.messages) || !thread.messages.length || thread.messages.length > 10000 || thread.project_members !== undefined && !validMembers(thread.project_members)) throw failure('COMPANION_INVALID_DOCUMENT');
  if (thread.project_id === null ? thread.project_name !== '' || (thread.project_members || []).length > 0 : !validText(thread.project_id, 500) || !validText(thread.project_name, 300)) throw failure('COMPANION_INVALID_PROJECT');
  const ids = new Map(), requests = new Set();
  for (const message of thread.messages) {
    validateMessage(message);
    if (ids.has(message.id)) throw failure('COMPANION_DUPLICATE_MESSAGE');
    ids.set(message.id, message);
    if (message.request_id) {
      const key = message.role + ':' + message.request_id;
      if (requests.has(key)) throw failure('COMPANION_DUPLICATE_REQUEST');
      requests.add(key);
    } else if (message.role === 'user') throw failure('COMPANION_INVALID_MESSAGE');
  }
  for (const message of thread.messages) {
    if (message.reply_to && !ids.has(message.reply_to)) throw failure('COMPANION_INVALID_REPLY');
    if (message.role === 'assistant' && message.request_id) {
      const parent = ids.get(message.reply_to);
      if (!parent || parent.role !== 'user' || parent.request_id !== message.request_id) throw failure('COMPANION_INVALID_REPLY');
    }
  }
  const roots = thread.messages.filter(message => !message.reply_to);
  if (roots.length !== 1 || roots[0].created_at !== thread.created_at || thread.updated_at !== thread.messages.map(message => message.created_at).sort().at(-1)) throw failure('COMPANION_INVALID_DOCUMENT');
  orderMessages(thread.messages);
  if (Buffer.byteLength(JSON.stringify(document, null, 2) + '\n') > MAX_DOCUMENT_BYTES) throw failure('COMPANION_DOCUMENT_TOO_LARGE');
  return document;
}
/** All message payloads are immutable; merging never chooses between two texts. */
export function mergeCompanionDocuments(first, second) {
  for (const document of [first, second]) if (document) validateCompanionDocument(document);
  if (!first || !second) return first || second ? structuredClone(first || second) : null;
  const immutable = ({ messages, updated_at, ...thread }) => thread;
  if (stable(immutable(first.thread)) !== stable(immutable(second.thread)) || first.event_id !== second.event_id) throw failure('COMPANION_IDENTITY_CONFLICT');
  const messages = new Map();
  for (const message of [...first.thread.messages, ...second.thread.messages]) {
    if (messages.has(message.id) && stable(messages.get(message.id)) !== stable(message)) throw failure('COMPANION_MESSAGE_CONFLICT');
    messages.set(message.id, message);
  }
  const merged = structuredClone({ ...first, thread: { ...first.thread, messages: orderMessages([...messages.values()]), updated_at: [...messages.values()].map(message => message.created_at).sort().at(-1) } });
  return validateCompanionDocument(merged);
}
