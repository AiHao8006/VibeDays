import { diaryDate, hash } from './common.mjs';
import { cleanUserMessageBody } from './message-time-anchors.mjs';

const FACT_FIELDS = ['project_id', 'project_name', 'brief', 'work', 'results', 'blockers', 'next_steps', 'source_refs'];
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const safeCount = value => Number.isSafeInteger(value) && value >= 0;
const refsOf = row => [...new Set((row.source_refs || []).filter(ref => typeof ref === 'string' && ref.trim()))].sort();
export const userMessageSummaryHash = row => hash(Object.fromEntries(FACT_FIELDS.map(key => [key, row[key]])));

/** Zero is evidence. Missing or stale metadata never becomes an exact count. */
export function readUserMessageCount(day, row) {
  if (!plain(day) || !plain(row) || typeof day.input_hash !== 'string' || !day.input_hash.trim()) return null;
  const metadata = day?.coverage?.user_message_counts;
  if (!plain(metadata) || metadata.version !== 1 || !plain(metadata.projects)) return null;
  const item = metadata.projects[row?.project_id];
  return plain(item) && safeCount(item.count) && item.input_hash === day.input_hash && item.summary_hash === userMessageSummaryHash(row) ? item.count : null;
}

/** Keep separate sources independent; same-source overlapping aliases are ambiguous. */
export function displayMessageCount(entries = []) {
  const grouped = new Map(), fallback_sources = [];
  for (const entry of entries) {
    const source = entry.source_id || '';
    if (!grouped.has(source)) grouped.set(source, []);
    grouped.get(source).push(entry);
  }
  let value = 0;
  for (const [source_id, rows] of grouped) {
    const refs = new Set(), overlap = rows.some(row => refsOf(row).some(ref => {
      if (refs.has(ref)) return true;
      refs.add(ref); return false;
    }));
    // Collect all references even when Array.some stops at the first overlap.
    for (const row of rows) for (const ref of refsOf(row)) refs.add(ref);
    const missing = rows.some(row => !safeCount(row.user_message_count));
    if (overlap) value += refs.size;
    else for (const row of rows) value += safeCount(row.user_message_count) ? row.user_message_count : refsOf(row).length;
    if (overlap || missing) fallback_sources.push({ source_id, source_name: rows[0].source_name || source_id });
  }
  return { value, incomplete: fallback_sources.length > 0, fallback_sources };
}

/** Count authentic, already matched day material without changing its fingerprint. */
export function addUserMessageCounts(day, material, classify) {
  if (!material || material.inputHash !== day.input_hash || !Array.isArray(material.messages) || typeof classify !== 'function') return day;
  const rows = day.projects || [], owners = new Map(), projects = {};
  for (const row of rows) for (const ref of refsOf(row)) {
    if (!owners.has(ref)) owners.set(ref, new Set());
    owners.get(ref).add(row.project_id);
  }
  const validMessages = material.messages.filter(message => Number.isFinite(Date.parse(message.timestamp)) && diaryDate(new Date(message.timestamp), 'Asia/Shanghai', 4) === day.date);
  for (const row of rows) {
    const refs = new Set(refsOf(row)), selected = [], identities = new Set();
    let ambiguous = false;
    for (const message of validMessages) {
      if (!refs.has(message.sessionId)) continue;
      const exact = message.projectId === row.project_id;
      const inferred = !message.projectId;
      if (!exact && !inferred) continue;
      if (!exact && owners.get(message.sessionId)?.size !== 1) { ambiguous = true; continue; }
      const identity = message.sessionId + '\0' + message.id;
      if (!identities.has(identity)) { identities.add(identity); selected.push(message); }
    }
    if (ambiguous || !selected.length) continue;
    const users = selected.filter(message => message.role === 'user');
    if (users.some(message => typeof message.text !== 'string' || !['human', 'agent'].includes(classify(message)))) continue;
    projects[row.project_id] = { count: users.filter(message => classify(message) === 'human' && cleanUserMessageBody(message.text)).length, input_hash: day.input_hash, summary_hash: userMessageSummaryHash(row) };
  }
  const copy = structuredClone(day);
  if (Object.keys(projects).length) copy.coverage = { ...copy.coverage, user_message_counts: { version: 1, projects } };
  else if (copy.coverage?.user_message_counts) delete copy.coverage.user_message_counts;
  return copy;
}

/** Curation may reword facts, but cannot silently move a count to different material. */
export function rebindUserMessageCounts(before, after) {
  const projects = {};
  for (const row of after.projects || []) {
    const original = before.projects?.find(item => item.project_id === row.project_id);
    const count = original && before.input_hash === after.input_hash && hash(refsOf(original)) === hash(refsOf(row)) ? readUserMessageCount(before, original) : null;
    if (count !== null) projects[row.project_id] = { count, input_hash: after.input_hash, summary_hash: userMessageSummaryHash(row) };
  }
  if (Object.keys(projects).length) after.coverage = { ...after.coverage, user_message_counts: { version: 1, projects } };
  else if (after.coverage?.user_message_counts) delete after.coverage.user_message_counts;
  return after;
}
