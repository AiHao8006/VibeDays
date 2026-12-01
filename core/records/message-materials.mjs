import { hash } from '../common.mjs';

export const normalizeRecordMessage = message => ({ ...message,
  sessionId: [...message.sessionId].length > 128 ? 'session-' + hash(message.sessionId) : message.sessionId,
  projectId: message.projectId && !/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(message.projectId) ? 'workspace-' + hash(message.projectId).slice(0, 32) : message.projectId,
  projectName: message.projectName ? [...message.projectName].slice(0, 100).join('') : null,
});

/** Reconstruct only the published sequence prefix, never pending conversations.
 * Record counts include revisions, so equality also detects retired raw input.
 * The validated storage reader supplies the endpoint chain and native keys. */
export function publishedRecordMaterial(source, day, throughSequence) {
  const raw = (source.days.find(item => item.date === day.date)?.messages || [])
    .filter(message => message.sequence <= throughSequence);
  const latest = new Map();
  for (const message of [...raw].sort((a, b) => a.sequence - b.sequence)) {
    const key = message.native_key || hash([message.sessionId, message.id]);
    latest.set(key, message);
  }
  return {
    date: day.date, inputHash: day.input_hash, coverage: day.coverage,
    completeSnapshot: raw.length > 0 && raw.length === day.coverage?.record_count
      && !source.discarded_days?.[day.date],
    messages: [...latest.values()].map(normalizeRecordMessage),
  };
}
