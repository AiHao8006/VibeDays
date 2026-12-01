import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { modelSettings } from '../core/common.mjs';
import { loadXaiKey } from './grok.mjs';
const bytes = value => Buffer.byteLength(value, 'utf8');
const hash = value => createHash('sha256').update(value).digest('hex');
export async function safeCandidate(config, value) {
  const secrets = Object.entries(process.env).filter(([key, value]) => /(?:API_KEY|ACCESS_TOKEN|REFRESH_TOKEN|SECRET|PASSWORD)$/i.test(key) && typeof value === 'string' && value.length >= 8).map(([, value]) => value);
  try {
    const auth = JSON.parse(await fs.readFile(path.join(config.isolatedCodexHome, 'auth.json'), 'utf8'));
    for (const candidate of [auth.OPENAI_API_KEY, ...Object.values(auth.tokens ?? {})]) if (typeof candidate === 'string' && candidate.length >= 8) secrets.push(candidate);
  } catch { /* A diagnostic must not require usable authentication. */ }
  if (modelSettings(config).provider === 'xai') try { const key = await loadXaiKey(config); if (key.length >= 8) secrets.push(key); } catch { /* External results need no key. */ }
  const redact = (value, depth = 0) => {
    if (depth > 12) return '[diagnostic depth omitted]';
    if (typeof value === 'string') {
      for (const secret of secrets) value = value.split(secret).join('[REDACTED]');
      return value
        .replace(/\b(?:sk|rk)-(?:proj-|org-)?[A-Za-z0-9_-]{16,}/g, '[REDACTED]')
        .replace(/\bxai-[A-Za-z0-9_-]{16,}/g, '[REDACTED]')
        .replace(/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{16,}/g, '[REDACTED]')
        .replace(/\bBearer\s+[A-Za-z0-9_.-]{16,}/gi, 'Bearer [REDACTED]')
        .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[REDACTED]')
        .replace(/\b(?:OPENAI_API_KEY|CODEX_API_KEY|access_token|refresh_token|id_token|api[_ -]?key|password|secret|token)\s*[:=]\s*["']?[^\s"',;]{8,}/gi, '[REDACTED]');
    }
    if (Array.isArray(value)) return value.map(item => redact(item, depth + 1));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, /^(?:OPENAI_API_KEY|CODEX_API_KEY|access_token|refresh_token|id_token|password|secret)$/i.test(key) ? '[REDACTED]' : redact(item, depth + 1)]));
    return value;
  };
  const candidate = redact(value), encoded = JSON.stringify(candidate);
  return bytes(encoded) <= 262144 ? candidate : { omitted: 'candidate exceeds diagnostic budget', bytes: bytes(encoded), sha256: hash(encoded) };
}
