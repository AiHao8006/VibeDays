import { diaryDate, hash } from '../common.mjs';
import { recordsError } from './identity.mjs';
const reasons = new Set(['final_state_unknown', 'unfinished']);
// Explicit adapter evidence distinguishes scan failures from deferred answers
// and a bounded backlog. Generic partial scopes remain conservatively limited.
export function recordSourceScanPartial(snapshot) {
  return snapshot.coverage?.source_partial === true || snapshot.coverage?.source_partial == null && snapshot.coverage?.status === 'partial' && snapshot.has_more !== true && !(snapshot.deferred_records || []).length && !snapshot.coverage?.deferred_assistant_records;
}
/** Metadata only: no deferred body or native identity leaves this boundary. */
export function recordSnapshotCoverage(snapshot, baselineAt, { inclusive = false } = {}) {
  const dates = new Map(), seen = new Set(); let undated = 0;
  for (const [index, record] of (snapshot.deferred_records || []).entries()) {
    const time = Date.parse(record.timestamp);
    if (!Number.isFinite(time)) { if (record.after_baseline === true) undated++; continue; }
    if (inclusive ? time < Date.parse(baselineAt) : time <= Date.parse(baselineAt)) continue;
    const reason = reasons.has(record.reason) ? record.reason : 'final_state_unknown';
    const identity = hash([record.id ?? index, record.session_id || '', record.timestamp, reason]);
    if (seen.has(identity)) continue; seen.add(identity);
    const date = diaryDate(new Date(time), 'Asia/Shanghai', 4);
    if (!dates.has(date)) dates.set(date, { status: 'partial', deferred_assistant_records: 0, reasons: {} });
    const day = dates.get(date); day.deferred_assistant_records++; day.reasons[reason] = (day.reasons[reason] || 0) + 1;
  }
  const retainedDates = [...dates.keys()].sort().reverse().slice(0, 180).sort();
  const sourcePartial = snapshot.has_more === true || recordSourceScanPartial(snapshot) || undated > 0 || dates.size > 180;
  return { schema_version: 1, baseline_at: baselineAt, days: Object.fromEntries(retainedDates.map(date => [date, { ...dates.get(date), reasons: Object.fromEntries(Object.entries(dates.get(date).reasons).sort(([a], [b]) => a.localeCompare(b))) }])), source: { status: sourcePartial ? 'partial' : 'complete', ...(sourcePartial ? { reason: recordSourceScanPartial(snapshot) ? 'adapter_scope_limited' : snapshot.has_more ? 'backlog_pending' : dates.size > 180 ? 'deferred_coverage_window' : undated ? 'undated_final_state' : 'adapter_scope_limited' } : {}) }, ...(undated ? { undated_deferred_records: undated } : {}), overflow_days: Math.max(0, dates.size - 180) };
}
export function validateRecordCoverage(value) {
  if (!value || value.schema_version !== 1 || !Number.isFinite(Date.parse(value.baseline_at)) || !value.days || typeof value.days !== 'object' || Array.isArray(value.days) || Object.keys(value.days).length > 180 || !['complete', 'partial'].includes(value.source?.status) || value.source.reason != null && !['backlog_pending', 'deferred_coverage_window', 'undated_final_state', 'adapter_scope_limited'].includes(value.source.reason) || !Number.isSafeInteger(value.overflow_days) || value.overflow_days < 0 || value.undated_deferred_records != null && (!Number.isSafeInteger(value.undated_deferred_records) || value.undated_deferred_records < 0)) throw recordsError('RECORDS_COVERAGE_INVALID', 'Invalid bounded source coverage metadata.');
  for (const [date, day] of Object.entries(value.days)) if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !day || day.status !== 'partial' || !Number.isSafeInteger(day.deferred_assistant_records) || day.deferred_assistant_records < 1 || !day.reasons || Object.entries(day.reasons).some(([reason, count]) => !reasons.has(reason) || !Number.isSafeInteger(count) || count < 1)) throw recordsError('RECORDS_COVERAGE_INVALID', 'Invalid scoped deferred-answer coverage.');
  return value;
}
