import path from 'node:path';
import fs from 'node:fs/promises';
import { atomicJson, readJson, acquireLock, inside, hash } from '../../core/common.mjs';
import { assertCollectorPath } from '../../core/collector-path.mjs';
import { readRecordsSettings } from '../../core/records/config.mjs';

const fail = (code, message) => Object.assign(new Error(message), { code });
export async function uploadEndpoints(config) { return (await readRecordsSettings(config)).endpoints.filter(endpoint => endpoint.platform === 'chatgpt'); }
export function endpointProfile(endpoint) { return { sourceId: endpoint.endpoint_id, legacySourceId: endpoint.sourceId, writerId: endpoint.writer_id, recordRoot: endpoint.recordRoot, uploadEndpoint: endpoint }; }
async function fileFor(config) {
  const file = path.resolve(config.recordRoot, 'chatgpt-upload-records.json');
  if (!inside(path.join(config.scriptsRoot, '.local'), file)) throw fail('CHATGPT_PRIVATE_PATH_REQUIRED', 'ChatGPT acquisition checkpoints must remain in this installation private runtime.');
  return assertCollectorPath(config, file);
}
export async function readUploadInbox(config, endpointId = config.recordEndpointId) {
  const saved = await readJson(await fileFor(config));
  if (!saved) return null;
  if (![1, 2].includes(saved.schema_version) || saved.producer !== 'chatgpt' || endpointId && saved.record_endpoint_id !== endpointId || !Array.isArray(saved.sessions) || !Array.isArray(saved.evidence) || saved.schema_version === 1 && (!Array.isArray(saved.messages) || !Array.isArray(saved.undated_messages)) || saved.schema_version === 2 && (!Array.isArray(saved.captures) || !saved.message_info || typeof saved.message_info !== 'object')) throw fail('CHATGPT_UPLOAD_CHECKPOINT_INVALID', 'The ChatGPT upload checkpoint does not match its registered endpoint.');
  return saved;
}
export async function* uploadInboxMessages(config, saved) {
  if (saved.schema_version === 1) { yield* saved.messages; return; }
  const { normalizeResponses } = await import('./records.mjs');
  for (const capture of saved.captures) {
    if (!inside(path.join(config.scriptsRoot, '.local'), capture.file)) throw fail('CHATGPT_PRIVATE_PATH_REQUIRED', 'An acquisition reference leaves private storage.');
    const bytes = await fs.readFile(await assertCollectorPath(config, capture.file));
    if (hash(bytes) !== capture.hash) throw fail('CHATGPT_UPLOAD_CHECKPOINT_INVALID', 'An acquired source file changed after its verified import.');
    const payload = JSON.parse(bytes.toString('utf8'));
    const normalized = capture.format === 'normalized' ? payload : normalizeResponses(payload, { retainCapturedOlderMessages: true });
    const source = [...normalized.messages, ...normalized.undated_messages];
    for (const message of source) {
      const info = saved.message_info[message.id];
      if (info?.capture !== capture.hash || !info.timestamp) continue;
      yield { ...message, sessionId: info.sessionId, projectId: info.projectId, projectName: info.projectName, timestamp: info.timestamp, timestamp_basis: info.timestamp_basis, time_precision: info.time_precision };
    }
  }
}
const rank = message => !message?.timestamp ? 0 : message.time_precision === 'message' ? 3 : message.timestamp_basis === 'turn_interval' ? 1 : 2;
export async function importUploadInbox(config, endpoint, normalized, { request, complete, recordsFile }) {
  const selected = { ...config, recordRoot: endpoint.recordRoot, recordEndpointId: endpoint.endpoint_id };
  const file = await fileFor(selected), lock = await acquireLock(selected, path.join(path.dirname(file), 'chatgpt-upload.lock'), { kind: 'chatgpt-upload-import' });
  try {
    const previous = await readUploadInbox(selected);
    if (previous && previous.endpoint !== normalized.endpoint) throw fail('CHATGPT_IDENTITY_CONFLICT', 'The acquired ChatGPT account endpoint differs from its existing checkpoint.');
    if (recordsFile) {
      const sourceFile = await assertCollectorPath(config, path.resolve(recordsFile));
      if (!inside(path.join(config.scriptsRoot, '.local'), sourceFile)) throw fail('CHATGPT_PRIVATE_PATH_REQUIRED', 'Acquisition sources must remain private.');
      const sourceHash = hash(await fs.readFile(sourceFile)), captures = [...(previous?.captures || [])], info = { ...(previous?.message_info || {}) };
      if (previous?.schema_version === 1) {
        const legacyFile = path.join(path.dirname(file), 'chatgpt-upload-legacy-source.json');
        await atomicJson(legacyFile, previous);
        const legacyHash = hash(await fs.readFile(legacyFile)); captures.push({ file: legacyFile, hash: legacyHash, format: 'normalized' });
        for (const message of [...previous.messages, ...previous.undated_messages]) info[message.id] = { sessionId: message.sessionId, projectId: message.projectId, projectName: message.projectName, timestamp: message.timestamp, timestamp_basis: message.timestamp_basis, time_precision: message.time_precision, role: message.role, capture: legacyHash };
      }
      if (!captures.some(capture => capture.hash === sourceHash)) captures.push({ file: sourceFile, hash: sourceHash, format: 'responses' });
      let added = 0;
      for (const message of [...normalized.messages, ...normalized.undated_messages]) {
        const old = info[message.id];
        if (old && old.role !== message.role) throw fail('CHATGPT_MESSAGE_CONFLICT', 'A native message identity changed role.');
        if (!old) added++;
        const time = rank(old) > rank(message) ? old : message, canonical = old && old.sessionId !== message.sessionId ? old : message;
        info[message.id] = { sessionId: canonical.sessionId, projectId: canonical.projectId, projectName: canonical.projectName, timestamp: time.timestamp, timestamp_basis: time.timestamp_basis, time_precision: time.time_precision, role: message.role, capture: sourceHash };
      }
      const sessions = new Map((previous?.sessions || []).map(session => [session.id, session])); for (const session of normalized.sessions) sessions.set(session.id, session);
      const incoming = new Set(normalized.sessions.map(session => session.id)), used = new Set(Object.values(info).map(message => message.capture));
      const manifest = { schema_version: 2, producer: 'chatgpt', record_endpoint_id: endpoint.endpoint_id, endpoint: normalized.endpoint, captures: captures.filter(capture => used.has(capture.hash)), message_info: info, sessions: [...sessions.values()], evidence: [...(previous?.evidence || []).filter(item => !incoming.has(item.session_id)), ...normalized.evidence], collected_through: complete ? request.collection_scope?.through || normalized.captured_at : previous?.collected_through || request.collection_scope?.after || null, last_collection_at: normalized.captured_at || request.created_at, acquisition_complete: complete };
      if (Buffer.byteLength(JSON.stringify(manifest, null, 2)) > 134217728) throw fail('RECORDS_OUTBOX_FULL', 'The bounded ChatGPT acquisition identity manifest is full. Its cutoff has not advanced.');
      await atomicJson(file, manifest);
      return { source_id: endpoint.endpoint_id, imported: added, total: Object.values(info).filter(message => message.timestamp).length, undated: Object.values(info).filter(message => !message.timestamp).length, model_called: false };
    }
    const messages = new Map([...(previous?.messages || []), ...(previous?.undated_messages || [])].map(message => [message.id, message]));
    let added = 0;
    for (const message of [...normalized.messages, ...normalized.undated_messages]) {
      const old = messages.get(message.id);
      if (old && old.role !== message.role) throw fail('CHATGPT_MESSAGE_CONFLICT', 'A native message identity changed its role.');
      const time = rank(old) > rank(message) ? { timestamp: old.timestamp, timestamp_basis: old.timestamp_basis, time_precision: old.time_precision } : {};
      const canonical = old && old.sessionId !== message.sessionId ? { sessionId: old.sessionId, projectId: old.projectId, projectName: old.projectName } : {};
      const next = { ...message, ...time, ...canonical, sessionRefs: [...new Set([...(old?.sessionRefs || []), ...message.sessionRefs])].sort() };
      if (!old) added++;
      messages.set(message.id, next);
    }
    const sessions = new Map((previous?.sessions || []).map(session => [session.id, session]));
    for (const session of normalized.sessions) sessions.set(session.id, session);
    const incomingSessions = new Set(normalized.sessions.map(session => session.id));
    const evidence = [...(previous?.evidence || []).filter(item => !incomingSessions.has(item.session_id)), ...normalized.evidence];
    const saved = { schema_version: 1, producer: 'chatgpt', record_endpoint_id: endpoint.endpoint_id, endpoint: normalized.endpoint, messages: [...messages.values()].filter(message => message.timestamp), undated_messages: [...messages.values()].filter(message => !message.timestamp), sessions: [...sessions.values()], evidence, collected_through: complete ? request.collection_scope?.through || normalized.captured_at : previous?.collected_through || request.collection_scope?.after || null, last_collection_at: normalized.captured_at || request.created_at, acquisition_complete: complete };
    if (Buffer.byteLength(JSON.stringify(saved, null, 2)) > 134217728) throw fail('RECORDS_OUTBOX_FULL', 'The bounded ChatGPT acquisition checkpoint is full. Ask an agent to inspect retained upload state.');
    await atomicJson(file, saved);
    return { source_id: endpoint.endpoint_id, imported: added, total: saved.messages.length, undated: saved.undated_messages.length, model_called: false };
  } finally { await lock.release(); }
}
