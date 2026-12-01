import { hash } from '../common.mjs';

export const nativeTextHash = row => hash([row.role, new Date(row.timestamp).toISOString(), row.text, row.truncation || null]);
/** Text equality alone cannot attest unchanged native project evidence. Older
 * checkpoints without the full content digest may bootstrap once; the collector
 * persists content_revision before upload, so subsequent scans settle normally. */
export function isKnownRecord(known, message) {
  const revision = known?.content_revision ?? known?.revision;
  return typeof revision === 'string' && typeof message?.revision === 'string' && revision === message.revision;
}
/** A source-side, memory-bounded prefix. This is not an acknowledgement or a
 * source cursor: records outside the prefix remain in their original source. */
export function createRecordPrefix(context = {}) {
  const maximum = context.maximumBytes || 8 * 1024 * 1024, messages = [];
  let bytes = 0, hasMore = false;
  return {
    messages,
    offer(raw) {
      const message = context.transform ? context.transform(raw) : raw;
      if (!message) return 'excluded';
      const known = message.native_key && context.knownRecords?.[message.native_key];
      if (isKnownRecord(known, message)) return 'known';
      const size = Buffer.byteLength(JSON.stringify(message)) + 1;
      if (bytes + size > maximum) { hasMore = true; return 'full'; }
      messages.push(message); bytes += size; return 'retained';
    },
    get has_more() { return hasMore; },
    get bytes() { return bytes; },
  };
}
