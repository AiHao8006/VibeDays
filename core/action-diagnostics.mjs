import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { assertProjectPath, hash, inside } from './common.mjs';

const identifier = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/.test(value);
const count = value => Number.isFinite(value) && value >= 0;
const stringFields = new Set(['phase', 'stage', 'state', 'action', 'event', 'detail_event', 'operation', 'extension', 'git_operation', 'status', 'unit', 'code', 'category', 'signal', 'revision', 'local_publication_version', 'integrated_version', 'input_hash', 'current_input_hash', 'integrated_input_hash', 'receipt_id', 'sync_id']);
const numberFields = new Set(['attempt', 'attempt_total', 'retry', 'local_retry', 'completed', 'total', 'chunk', 'chunks', 'projects', 'groups', 'missing_members', 'duplicate_members', 'unknown_members', 'missing', 'duplicates', 'unknown', 'sources', 'days', 'records', 'collected_records', 'imported_records', 'elapsed_ms', 'phase_elapsed_ms', 'sync_elapsed_ms', 'timeout_ms', 'exit_code', 'pid', 'stdout_bytes', 'stderr_bytes', 'input_bytes', 'changed_files', 'captured_files', 'pending_user_data_files']);
const booleanFields = new Set(['pending', 'busy', 'cached', 'usable', 'changed', 'resumed_local_publication', 'status_write_failed', 'pending_source', 'pending_user_data']);
const dateFields = new Set(['date', 'started_at', 'finished_at', 'phase_started_at', 'detail_phase_started_at', 'updated_at', 'last_success', 'export_cutoff']);
const failureKinds = new Set(['http', 'connection', 'dns', 'tls', 'timeout', 'response_limit', 'process', 'invalid_json', 'unknown']);
const requestClasses = new Set(['repository', 'ref', 'commit', 'tree', 'blob', 'contents', 'other']);
const requestMethods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

/** Only fixed transport classifications and bounded numbers may leave an API
 * failure. Never copy a process error, request address, arguments or body. */
export function transportDiagnostics(value = {}) {
  if (!value || typeof value !== 'object') return {};
  const result = {};
  if (value.http_status === null || Number.isInteger(value.http_status) && value.http_status >= 100 && value.http_status <= 599) result.http_status = value.http_status;
  if (failureKinds.has(value.failure_kind)) result.failure_kind = value.failure_kind;
  if (requestClasses.has(value.request_class)) result.request_class = value.request_class;
  if (requestMethods.has(value.request_method)) result.request_method = value.request_method;
  for (const key of ['exit_code', 'stdout_bytes', 'stderr_bytes']) if (Number.isSafeInteger(value[key]) && (key === 'exit_code' ? Math.abs(value[key]) <= 65535 : value[key] >= 0)) result[key] = value[key];
  if (Number.isInteger(value.request_attempt) && value.request_attempt >= 1 && value.request_attempt <= 3) result.request_attempt = value.request_attempt;
  return result;
}

/** Strict metadata allowlist: exception text, prompts, raw records and credentials never enter this log. */
export function diagnosticFields(value = {}) {
  const result = transportDiagnostics(value);
  for (const [key, item] of Object.entries(value || {})) {
    if (stringFields.has(key) && identifier(item)) result[key] = item;
    else if (key === 'http_status' && Number.isInteger(item) && item >= 100 && item <= 599) result[key] = item;
    else if (numberFields.has(key) && (count(item) || key === 'exit_code' && Number.isInteger(item))) result[key] = item;
    else if (booleanFields.has(key) && typeof item === 'boolean') result[key] = item;
    else if (dateFields.has(key) && typeof item === 'string' && (/^\d{4}-\d{2}-\d{2}$/.test(item) || /^\d{4}-\d{2}-\d{2}T[0-9:.+-]+Z?$/.test(item))) result[key] = item;
    else if (['phase_progress', 'sync_wait', 'last_validation_failure'].includes(key) && item && typeof item === 'object') result[key] = diagnosticFields(item);
    else if (key === 'error' && item && typeof item === 'object') result[key] = diagnosticError(item);
    else if (key === 'stderr_summary' && Array.isArray(item)) result[key] = item.filter(text => typeof text === 'string' && /^[a-z -]{1,100}$/.test(text)).slice(0, 8);
    else if (key === 'pending_path_hashes' && Array.isArray(item)) result[key] = item.filter(text => typeof text === 'string' && /^[a-f0-9]{64}$/.test(text)).slice(0, 32);
  }
  return result;
}

export function diagnosticError(error, depth = 0) {
  const result = {
    code: /^[A-Z][A-Z0-9_]{1,63}$/.test(String(error?.code || '')) ? error.code : 'DATA_ACTION_FAILED',
    category: /^[a-z_]{1,40}$/.test(String(error?.category || '')) ? error.category : 'action',
  };
  Object.assign(result, transportDiagnostics(error));
  if (['model-catalog', 'model-response'].includes(error?.operation)) result.operation = error.operation;
  if (['open', 'read', 'write', 'rename', 'mkdir', 'unlink', 'stat', 'lstat', 'spawn'].includes(error?.syscall)) result.syscall = error.syscall;
  // Code locations aid diagnosis without retaining arbitrary source text in a stack/message.
  const frames = [...String(error?.stack || '').matchAll(/(?:[\\/]lib[\\/]|[\\/]cli\.mjs:)([a-zA-Z0-9_.-]+\.mjs:\d+:\d+|\d+:\d+)/g)].map(match => match[1]);
  if (frames.length) result.frames = [...new Set(frames)].slice(0, 8);
  if (typeof error?.message === 'string') result.message_hash = hash(error.message);
  if (depth < 2 && error?.cause) result.cause = diagnosticError(error.cause, depth + 1);
  return result;
}

async function noLinks(config, target) {
  let current = path.resolve(config.workspaceRoot);
  for (const part of ['', ...path.relative(current, target).split(path.sep).filter(Boolean)]) {
    if (part) current = path.join(current, part);
    const info = await fs.lstat(current).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (info?.isSymbolicLink()) throw Object.assign(new Error('Diagnostic runtime cannot use linked paths.'), { code: 'SOURCE_SYMLINK' });
    if (!info) break;
  }
}

export function createActionDiagnostics(config, { actionId, action }) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(actionId || '')) throw new Error('Invalid diagnostic action identity.');
  const relativePath = `logs/actions/${actionId}.jsonl`;
  const file = assertProjectPath(config, path.join(config.runtimeRoot, relativePath));
  if (!inside(config.runtimeRoot, file)) throw new Error('Diagnostic path outside runtime.');
  const producerId = crypto.randomUUID();
  let queue = Promise.resolve(), sequence = 0, writeError = null;
  const record = (event, fields = {}) => {
    const safe = diagnosticFields(fields);
    if (safe.event) { safe.detail_event = safe.event; delete safe.event; }
    const item = { schema_version: 1, action_id: actionId, producer_id: producerId, source_id: config.sourceId, action, sequence: ++sequence, recorded_at: new Date().toISOString(), ...safe, event: identifier(event) ? event : 'progress' };
    queue = queue.catch(() => {}).then(async () => {
      await noLinks(config, file);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.appendFile(file, JSON.stringify(item) + '\n', { encoding: 'utf8', mode: 0o600 });
    }).catch(error => { writeError = diagnosticError(error); });
    return queue;
  };
  return { relativePath, record, flush: () => queue, get writeError() { return writeError; } };
}
