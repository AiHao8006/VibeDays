import { hash } from '../common.mjs';
import { endpointIdValid, recordsError } from './identity.mjs';
import { repositoryEvidenceValid, nativeCodexProjectIdValid, recordProjectMembershipValid } from './privacy.mjs';

export const EMPTY_CHAIN_HASH = '0'.repeat(64);
export function emptyHead(endpoint) { return { schema_version: 1, endpoint_id: endpoint.endpoint_id, writer_id: endpoint.writer_id, sequence: 0, batch_sequence: 0, hash: EMPTY_CHAIN_HASH, previous_hash: EMPTY_CHAIN_HASH, last_batch: null, updated_at: endpoint.created_at }; }
export function validateHead(head, endpoint) {
  if (!head || head.schema_version !== 1 || !endpointIdValid(head.endpoint_id) || head.endpoint_id !== endpoint.endpoint_id || head.writer_id !== endpoint.writer_id || !Number.isSafeInteger(head.sequence) || head.sequence < 0 || !Number.isSafeInteger(head.batch_sequence) || head.batch_sequence < 0 || !/^[a-f0-9]{64}$/.test(head.hash || '') || !/^[a-f0-9]{64}$/.test(head.previous_hash || '') || head.batch_sequence === 0 && (head.sequence !== 0 || head.hash !== EMPTY_CHAIN_HASH || head.last_batch !== null)) throw recordsError('RECORDS_HEAD_INVALID', 'The endpoint head or writer identity is invalid.');
  return head;
}
export const batchChainHash = manifest => hash({ endpoint_id: manifest.endpoint_id, previous_hash: manifest.previous_hash, body_sha256: manifest.body_sha256, first_sequence: manifest.first_sequence, last_sequence: manifest.last_sequence, batch_sequence: manifest.batch_sequence });
export function validateRecord(row, { endpoint, date, sequence } = {}) {
  const allowed = new Set(['type', 'schema_version', 'endpoint_id', 'id', 'native_key', 'session_id', 'timestamp', 'date', 'role', 'text', 'project', 'truncation', 'redaction', 'privacy_version', 'revision', 'sequence', 'supersedes_revision']);
  if (!row || Object.keys(row).some(key => !allowed.has(key)) || row.type !== 'message' || row.schema_version !== 1 || !endpointIdValid(row.endpoint_id) || endpoint && row.endpoint_id !== endpoint.endpoint_id || date && row.date !== date || sequence != null && row.sequence !== sequence || !Number.isSafeInteger(row.sequence) || row.sequence < 1 || !['user', 'assistant'].includes(row.role) || typeof row.text !== 'string' || Buffer.byteLength(row.text) > 65536 || !row.text.trim() || typeof row.id !== 'string' || !row.id || row.id.length > 500 || typeof row.session_id !== 'string' || !row.session_id || row.session_id.length > 500 || !Number.isFinite(Date.parse(row.timestamp)) || !/^[a-f0-9]{64}$/.test(row.native_key || '') || !/^[a-f0-9]{64}$/.test(row.revision || '') || row.supersedes_revision != null && !/^[a-f0-9]{64}$/.test(row.supersedes_revision)) throw recordsError('RECORDS_MESSAGE_INVALID', 'A batch contains an invalid message.');
  if (row.native_key !== hash([row.session_id, row.id])) throw recordsError('RECORDS_MESSAGE_INVALID', 'The native message key is invalid.');
  if (row.project && (Object.keys(row.project).some(key => !['id', 'name', 'repository', 'codex_project_id', 'membership_status'].includes(key)) || typeof row.project.id !== 'string' || row.project.id.length > 500 || /[\\/]/.test(row.project.id) || typeof row.project.name !== 'string' || row.project.name.length > 200 || row.project.repository != null && !repositoryEvidenceValid(row.project.repository) || row.project.codex_project_id != null && !nativeCodexProjectIdValid(row.project.codex_project_id) || Object.hasOwn(row.project, 'membership_status') && !recordProjectMembershipValid(row.project.membership_status))) throw recordsError('RECORDS_PROJECT_INVALID', 'A record project contains invalid or private path evidence.');
  if (row.project?.codex_project_id && endpoint?.platform && endpoint.platform !== 'codex') throw recordsError('RECORDS_PROJECT_INVALID', 'Native Codex identity belongs only to a Codex record endpoint.');
  const { sequence: ignored, revision, ...material } = row;
  if (hash(material) !== revision) throw recordsError('RECORDS_MESSAGE_INVALID', 'A message revision does not match its content.');
  return row;
}
export function createBatches(messages, endpoint, initialHead = emptyHead(endpoint), { shardBytes = 1048576, now = new Date() } = {}) {
  let head = validateHead(initialHead, endpoint);
  const batches = [], sorted = [...messages].sort((a, b) => a.date.localeCompare(b.date) || a.timestamp.localeCompare(b.timestamp) || a.native_key.localeCompare(b.native_key));
  let rows = [], bodyBytes = 0;
  const flush = () => {
    if (!rows.length) return;
    const body = rows.map(row => JSON.stringify(row) + '\n').join('');
    const manifest = { type: 'batch', schema_version: 1, endpoint_id: endpoint.endpoint_id, writer_id: endpoint.writer_id, date: rows[0].date, batch_sequence: head.batch_sequence + 1, first_sequence: rows[0].sequence, last_sequence: rows.at(-1).sequence, previous_hash: head.hash, body_sha256: hash(body) };
    manifest.hash = batchChainHash(manifest);
    const batch_id = String(manifest.batch_sequence).padStart(12, '0') + '-' + manifest.hash.slice(0, 20);
    manifest.batch_id = batch_id;
    const content = JSON.stringify(manifest) + '\n' + body;
    if (Buffer.byteLength(content) > shardBytes) throw recordsError('RECORDS_SHARD_LIMIT', 'A record batch exceeds its size limit.');
    const relative = `records/${endpoint.endpoint_id}/batches/${manifest.date}/${batch_id}.jsonl`;
    head = { schema_version: 1, endpoint_id: endpoint.endpoint_id, writer_id: endpoint.writer_id, sequence: manifest.last_sequence, batch_sequence: manifest.batch_sequence, hash: manifest.hash, previous_hash: manifest.previous_hash, last_batch: relative, updated_at: new Date(now).toISOString() };
    batches.push({ path: relative, content, manifest, head }); rows = []; bodyBytes = 0;
  };
  for (const message of sorted) {
    if (rows.length && (message.date !== rows[0].date || bodyBytes + Buffer.byteLength(JSON.stringify(message)) + 2048 > shardBytes)) flush();
    const row = { ...message, sequence: head.sequence + rows.length + 1 };
    rows.push(row); bodyBytes += Buffer.byteLength(JSON.stringify(row)) + 1;
  }
  flush(); return { batches, head };
}
export function parseBatch(content, { endpoint, relative, maximumBytes = 1048576 } = {}) {
  if (typeof content !== 'string' || Buffer.byteLength(content) > maximumBytes || !content.endsWith('\n')) throw recordsError('RECORDS_BATCH_INVALID', 'Invalid or oversized batch.');
  const newline = content.indexOf('\n');
  let manifest, messages;
  try { manifest = JSON.parse(content.slice(0, newline)); messages = content.slice(newline + 1).trimEnd().split('\n').map(line => JSON.parse(line)); } catch { throw recordsError('RECORDS_BATCH_INVALID', 'The batch is not valid JSONL.'); }
  if (manifest.type !== 'batch' || manifest.schema_version !== 1 || !endpointIdValid(manifest.endpoint_id) || !/^[0-9]{12}-[a-f0-9]{20}$/.test(manifest.batch_id || '') || !/^\d{4}-\d{2}-\d{2}$/.test(manifest.date || '') || !Number.isSafeInteger(manifest.batch_sequence) || manifest.batch_sequence < 1 || !Number.isSafeInteger(manifest.first_sequence) || manifest.first_sequence < 1 || manifest.last_sequence !== manifest.first_sequence + messages.length - 1 || hash(content.slice(newline + 1)) !== manifest.body_sha256 || batchChainHash(manifest) !== manifest.hash || manifest.batch_id !== String(manifest.batch_sequence).padStart(12, '0') + '-' + manifest.hash.slice(0, 20) || endpoint && (manifest.endpoint_id !== endpoint.endpoint_id || manifest.writer_id !== endpoint.writer_id) || relative && relative !== `records/${manifest.endpoint_id}/batches/${manifest.date}/${manifest.batch_id}.jsonl`) throw recordsError('RECORDS_BATCH_INVALID', 'Batch identity, path, content digest or chain metadata is invalid.');
  for (let index = 0; index < messages.length; index++) {
    validateRecord(messages[index], { endpoint: { endpoint_id: manifest.endpoint_id }, date: manifest.date, sequence: manifest.first_sequence + index });
  }
  return { manifest, messages };
}
