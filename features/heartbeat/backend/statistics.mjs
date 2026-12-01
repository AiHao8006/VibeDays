import { hash, DAY_BOUNDARY_VERSION } from '../../../core/common.mjs';
import { userMessageSummaryHash } from '../../../core/user-message-counts.mjs';
import { cleanUserMessageBody } from '../../../core/message-time-anchors.mjs';

export const HEARTBEAT_VERSION = 1;
const DAY = 86400000;
export const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
export const dayStart = date => Date.parse(date + 'T04:00:00+08:00');
const refsOf = row => new Set((row.source_refs || []).filter(value => typeof value === 'string' && value));
// These warnings describe diary content, not missing human text timestamps.
// Non-text attachments have no character pulse; assistant phases are excluded.
const CONTENT_ONLY_WARNINGS = new Set(['unsupported_message_content', 'unknown_assistant_phase']);

function incompleteMessageCoverage(coverage, refs, { optional = false } = {}) {
  if ((!coverage && optional) || coverage?.status === 'complete') return false;
  if (coverage?.status !== 'partial') return true;
  const errors = coverage.errors || [];
  const relevant = errors.filter(error => !CONTENT_ONLY_WARNINGS.has(error?.code)
    && !/^deferred_(?:unfinished|final_state_unknown)$/.test(typeof error === 'string' ? error : error?.code || '')
    && (!error?.sessionId || refs.has(error.sessionId)));
  if (relevant.length) return true;
  if (coverage.source_limitation && !['adapter_scope_limited', 'undated_final_state'].includes(coverage.source_limitation)) return true;
  // Account-wide discovery limits and deferred assistant answers do not imply
  // missing user timing in the exact uploaded text represented by this diary.
  const records = coverage.records_coverage;
  if (records && records.base_status !== 'complete') return true;
  if (records?.schema_version === 1 && records.base_status === 'complete'
    && (!coverage.source_limitation || ['adapter_scope_limited', 'undated_final_state'].includes(coverage.source_limitation))) return false;
  if (coverage.scope === 'uploaded_text_records'
    && (!coverage.source_limitation || ['adapter_scope_limited', 'undated_final_state'].includes(coverage.source_limitation))
    && (coverage.deferred_assistant_records > 0 || coverage.source_limitation)) return false;
  return !errors.length;
}

/** Adapters supply normalized private bodies; remove known injected wrappers
 * again so imported native records cannot count environment/agent instructions. */
export const cleanUserBody = cleanUserMessageBody;

/** Binding requires both a private material fingerprint and the public row's
 * exact session references. Unknown provenance produces explicit partial data. */
export function summarizeHeartbeatDay(sourceId, day, material, classify) {
  const start = dayStart(day.date), matched = material?.inputHash === day.input_hash && Array.isArray(material?.messages) && typeof classify === 'function';
  const owners = new Map();
  for (const row of day.projects || []) for (const ref of refsOf(row)) {
    if (!owners.has(ref)) owners.set(ref, new Set());
    owners.get(ref).add(row.project_id);
  }
  const projects = {};
  for (const row of day.projects || []) {
    const refs = refsOf(row), observations = new Map(), conflicts = new Set();
    let incomplete = !matched || incompleteMessageCoverage(day.coverage, refs)
      || incompleteMessageCoverage(material?.coverage, refs, { optional: true }), selected = 0;
    if (matched) for (const message of material.messages) {
      if (!refs.has(message.sessionId)) continue;
      if (message.projectId && message.projectId !== row.project_id) continue;
      if (!message.projectId && owners.get(message.sessionId)?.size !== 1) { incomplete = true; continue; }
      selected++;
      if (message.role !== 'user') continue;
      const kind = classify(message);
      if (kind === 'agent') continue;
      if (kind !== 'human') { incomplete = true; continue; }
      const timestamp = Date.parse(message.timestamp);
      if (!Number.isFinite(timestamp) || timestamp < start || timestamp >= start + DAY || typeof message.id !== 'string' || !message.id || typeof message.text !== 'string') { incomplete = true; continue; }
      const text = cleanUserBody(message.text);
      if (!text) continue;
      if (message.truncation) incomplete = true;
      const id = hash([sourceId, message.sessionId, message.id]), observation = { id, timestamp: new Date(timestamp).toISOString(), characters: [...text].length };
      const prior = observations.get(id);
      if (prior && JSON.stringify(prior) !== JSON.stringify(observation)) { conflicts.add(id); incomplete = true; }
      else observations.set(id, observation);
    }
    for (const id of conflicts) observations.delete(id);
    if (!selected) incomplete = true;
    projects[row.project_id] = {
      summary_hash: userMessageSummaryHash(row),
      coverage: matched ? incomplete ? 'partial' : 'complete' : 'unknown',
      observations: [...observations.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.id.localeCompare(b.id)),
    };
  }
  return { schema_version: HEARTBEAT_VERSION, source_id: sourceId, date: day.date, input_hash: day.input_hash, day_boundary_version: DAY_BOUNDARY_VERSION, projects };
}
