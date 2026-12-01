import { hash, diaryDate } from '../common.mjs';
import { recordsError } from './identity.mjs';

export const PRIVACY_VERSION = 1;
export const recordProjectMembershipValid = value => ['project', 'projectless', 'unknown'].includes(value);
export const nativeCodexProjectIdValid = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value) && !['.', '..'].includes(value);
/** Credential-free project identity, never a URL or a private filesystem path. */
export function repositoryEvidenceValid(value) {
  if (typeof value !== 'string' || value.length > 500) return false;
  const parts = value.split('/');
  const pathPart = part => /^[A-Za-z0-9_.-]+$/.test(part) && !['.', '..'].includes(part);
  if (parts.length === 2) return parts.every(pathPart);
  if (parts.length < 3) return false;
  const [host, ...namespace] = parts, [hostname, port, extra] = host.split(':');
  if (extra != null || port != null && (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535)) return false;
  const labels = hostname.split('.');
  return labels.length >= 2 && labels.every(label => label.length <= 63 && /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label)) && namespace.every(pathPart);
}
const entropy = token => {
  const frequencies = new Map();
  for (const char of token) frequencies.set(char, (frequencies.get(char) || 0) + 1);
  return [...frequencies.values()].reduce((total, count) => total - count / token.length * Math.log2(count / token.length), 0);
};
export function redactRecordText(value) {
  let count = 0, text = String(value ?? '');
  const replace = expression => { text = text.replace(expression, () => { count++; return '[REDACTED]'; }); };
  replace(/-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z ]+ )?PRIVATE KEY-----/g);
  replace(/\b(?:sk-|xai-|gh[pousr]_|github_pat_|AKIA|ASIA)[A-Za-z0-9_\/-]{12,}\b/g);
  replace(/\bBearer\s+[^\s"'<>]{8,}/gi);
  replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g);
  text = text.replace(/((?:["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|client[_-]?secret|密码|密钥|口令)["']?)\s*[:=：]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;\r\n]+)/gi, (_, prefix) => { count++; return prefix + '[REDACTED]'; });
  text = text.replace(/\b(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, (_, scheme) => { count++; return scheme + '[REDACTED]@'; });
  // Privacy takes precedence over preserving a random-looking code identifier.
  text = text.replace(/[A-Za-z0-9_+\/=.-]{20,}/g, token => {
    if (/[A-Za-z]/.test(token) && /[0-9]/.test(token) && entropy(token) >= 3.5) { count++; return '[REDACTED]'; }
    return token;
  });
  text = text.replace(/(?:data:(?:image|audio|video|application)\/[^\s"'<>]+|\b[A-Za-z0-9+/]{256,}={0,2})/gi, () => { count++; return '[OMITTED_NON_TEXT]'; });
  return { text, count };
}
function utf8Prefix(value, budget) { const bytes = Buffer.from(value); if (bytes.length <= budget) return value; let end = budget; while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--; return bytes.subarray(0, end).toString('utf8'); }
function utf8Suffix(value, budget) { const bytes = Buffer.from(value); if (bytes.length <= budget) return value; let start = bytes.length - budget; while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++; return bytes.subarray(start).toString('utf8'); }
function truncationHead(value, budget) {
  let head = utf8Prefix(value, budget);
  // A cut through a redaction marker would make the privacy boundary rewrite
  // that fragment on its next pass. Keep complete placeholders, and omit an
  // empty credential assignment whose missing value is outside this prefix.
  for (const match of value.matchAll(/\[(?:REDACTED(?:_[A-Z]+)?|OMITTED_NON_TEXT|TRUNCATED)\]/g)) {
    if (match.index >= head.length) break;
    if (match.index + match[0].length > head.length) { head = head.slice(0, match.index); break; }
  }
  return head.replace(/["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|client[_-]?secret|密码|密钥|口令)["']?\s*[:=：]\s*$/i, '');
}
export function truncateRecordText(value, maximum = 65536) {
  const original_bytes = Buffer.byteLength(value);
  if (original_bytes <= maximum) return { text: value };
  const marker = '\n[TRUNCATED]\n', available = maximum - Buffer.byteLength(marker);
  const head = truncationHead(value, Math.floor(available * 0.75)), tail = utf8Suffix(value, available - Math.floor(available * 0.75));
  const text = head + marker + tail;
  return { text, truncation: { original_bytes, retained_bytes: Buffer.byteLength(text), head_bytes: Buffer.byteLength(head), tail_bytes: Buffer.byteLength(tail) } };
}
export function safeMessage(raw, endpoint, { messageBytes = 65536 } = {}) {
  if (!raw || !['user', 'assistant'].includes(raw.role) || typeof raw.text !== 'string' || typeof raw.id !== 'string' || !raw.id || raw.id.length > 500 || typeof (raw.sessionId ?? raw.session_id) !== 'string' || !Number.isFinite(Date.parse(raw.timestamp))) throw recordsError('RECORDS_MESSAGE_INVALID', 'A record requires a genuine stable message identity, timestamp, role, and text.');
  const clean = redactRecordText(raw.text), truncated = truncateRecordText(clean.text, messageBytes);
  if (!truncated.text.trim()) return null;
  const session_id = String(raw.sessionId ?? raw.session_id);
  if (!session_id || session_id.length > 500) throw recordsError('RECORDS_MESSAGE_INVALID', 'Invalid session identity.');
  const native_key = hash([session_id, raw.id]);
  const message = { type: 'message', schema_version: 1, endpoint_id: endpoint.endpoint_id, id: raw.id, native_key, session_id, timestamp: new Date(raw.timestamp).toISOString(), date: diaryDate(new Date(raw.timestamp), 'Asia/Shanghai', 4), role: raw.role, text: truncated.text };
  const project = raw.project || {};
  const projectId = project.id ?? raw.projectId, projectName = project.name ?? raw.projectName;
  if (projectId != null) {
    const id = String(projectId);
    if (id.length > 500 || /[\\/]/.test(id)) throw recordsError('RECORDS_PROJECT_INVALID', 'Project evidence must not contain an absolute private path.');
    message.project = { id, name: redactRecordText(String(projectName || '')).text.slice(0, 200) };
    if (Object.hasOwn(project, 'membership_status') || Object.hasOwn(raw, 'membership_status')) {
      const membership = Object.hasOwn(project, 'membership_status') ? project.membership_status : raw.membership_status;
      if (!recordProjectMembershipValid(membership)) throw recordsError('RECORDS_PROJECT_INVALID', 'Project membership must come from supported native source evidence.');
      message.project.membership_status = membership;
    }
    const repository = project.repository ?? raw.repository;
    if (repositoryEvidenceValid(repository)) message.project.repository = repository;
    const nativeProjectId = project.codex_project_id ?? raw.codex_project_id;
    if (nativeProjectId != null) {
      if (!nativeCodexProjectIdValid(nativeProjectId) || endpoint.platform && endpoint.platform !== 'codex') throw recordsError('RECORDS_PROJECT_INVALID', 'Native project evidence must be a genuine path-free Codex identifier.');
      message.project.codex_project_id = nativeProjectId;
    }
  }
  if (truncated.truncation) message.truncation = truncated.truncation;
  else if (raw.truncation && ['original_bytes', 'retained_bytes', 'head_bytes', 'tail_bytes'].every(key => Number.isSafeInteger(raw.truncation[key]) && raw.truncation[key] >= 0)) message.truncation = Object.fromEntries(['original_bytes', 'retained_bytes', 'head_bytes', 'tail_bytes'].map(key => [key, raw.truncation[key]]));
  const priorRedactions = Number.isSafeInteger(raw.recordRedactions) ? raw.recordRedactions : Number.isSafeInteger(raw.redaction?.count) ? raw.redaction.count : 0;
  if (clean.count || priorRedactions > 0) message.redaction = { count: Math.max(clean.count, priorRedactions) };
  message.privacy_version = PRIVACY_VERSION;
  message.revision = hash(message);
  return message;
}
