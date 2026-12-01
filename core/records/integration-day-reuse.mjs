import { isDeepStrictEqual } from 'node:util';

const integratedDay = /^published\/integrated\/versions\/(?:luna|grok|composer)-[a-f0-9]{24}\/days\/(\d{4}-\d{2}-\d{2})\.json$/;
function comparableDay(relative, text) {
  const match = integratedDay.exec(relative);
  if (!match || typeof text !== 'string') return null;
  try {
    const document = JSON.parse(text);
    if (!document || typeof document !== 'object' || Array.isArray(document) || document.date !== match[1]
      || typeof document.generated_at !== 'string' || !Number.isFinite(Date.parse(document.generated_at))) return null;
    const { generated_at, ...content } = document;
    return { date: document.date, content };
  } catch { return null; }
}

/** Recover unpublished snapshots produced by the old timestamp-churn writer.
 * Integration digests exclude the top-level day generation stamp. Reusing an
 * accepted remote body's exact bytes therefore preserves the complete digest
 * and semantic/provenance content, while allowing Git to reuse its blob.
 * Existing remote paths and source-packet days are deliberately immutable here.
 */
export function reuseRemoteIntegrationDayBytes(files, remote) {
  const byDate = new Map();
  for (const [relative, text] of [...remote].sort(([one], [two]) => one.localeCompare(two))) {
    const day = comparableDay(relative, text);
    if (!day) continue;
    if (!byDate.has(day.date)) byDate.set(day.date, []);
    byDate.get(day.date).push({ content: day.content, text });
  }
  const result = new Map(files);
  for (const [relative, text] of files) {
    if (remote.has(relative)) continue;
    const day = comparableDay(relative, text);
    if (!day) continue;
    const accepted = byDate.get(day.date)?.find(candidate => isDeepStrictEqual(candidate.content, day.content));
    if (accepted) result.set(relative, accepted.text);
  }
  return result;
}
