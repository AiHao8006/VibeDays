import { diaryDate, hash } from './common.mjs';

const DAY_MS = 86400000;
const RECENT_DAYS = 31;
const fail = message => Object.assign(new Error(message), { code: 'HISTORY_SCOPE_INVALID', category: 'configuration' });

function iso(value, name) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) throw fail(`${name} must be an ISO timestamp with a timezone.`);
  const [year, month, day] = value.slice(0, 10).split('-').map(Number);
  const maximum = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const milliseconds = Date.parse(value);
  if (year < 1000 || month < 1 || month > 12 || day < 1 || day > maximum || !Number.isFinite(milliseconds) || Number(value.slice(11, 13)) > 23) throw fail(`${name} is not a valid timestamp.`);
  return new Date(milliseconds).toISOString();
}

function selectedTime(now) {
  if (now instanceof Date) {
    if (!Number.isFinite(now.getTime())) throw fail('now is not a valid timestamp.');
    return now.toISOString();
  }
  return iso(now, 'now');
}

/** Resolve a choice once; persisted scopes retain their original selection time. */
export function normalizeHistoryScope(input, { now = new Date() } = {}) {
  const value = input == null ? { mode: 'all' } : typeof input === 'string' ? { mode: input } : input;
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !['mode', 'startAt', 'selectedAt', 'days'].includes(key))) throw fail('History scope must contain only mode, startAt, selectedAt and days.');
  if (!['all', 'recent', 'from-now', '7d', '30d'].includes(value.mode)) throw fail('History scope mode must be all, recent, from-now, 7d or 30d.');
  const selectedAt = value.selectedAt == null ? selectedTime(now) : iso(value.selectedAt, 'selectedAt');
  const days = value.mode === 'recent' ? RECENT_DAYS : value.mode === '7d' ? 7 : value.mode === '30d' ? 30 : null;
  if (days == null && value.days != null || days != null && value.days != null && value.days !== days) throw fail('History scope days must match its selected mode.');
  let startAt = null;
  if (value.mode === 'recent') {
    const currentDay = diaryDate(new Date(selectedAt), 'Asia/Shanghai', 4);
    startAt = new Date(Date.parse(currentDay + 'T04:00:00+08:00') - (RECENT_DAYS - 1) * DAY_MS).toISOString();
  } else if (value.mode === '7d' || value.mode === '30d') startAt = new Date(Date.parse(selectedAt) - days * DAY_MS).toISOString();
  else if (value.mode === 'from-now') startAt = selectedAt;
  if (value.startAt != null && iso(value.startAt, 'startAt') !== startAt) throw fail('History scope startAt must match its fixed selection time.');
  return { mode: value.mode, startAt, selectedAt, ...(days != null ? { days } : {}) };
}

function filteredProjects(projects, messages) {
  if (!Array.isArray(projects)) return projects;
  const ids = new Set(messages.map(message => message.projectId || message.project_id).filter(Boolean));
  return projects.filter(project => ids.has(project.id || project.project_id));
}

/** Filter model material after raw-cache reads, without changing source evidence. */
export function applyHistoryScope(snapshot, scope) {
  if (scope == null) return snapshot;
  if (scope?.mode !== 'all' && scope?.selectedAt == null) throw fail('A limited history scope must have a persisted selectedAt.');
  const normalized = normalizeHistoryScope(scope);
  if (normalized.mode === 'all') return snapshot;
  const cutoff = Date.parse(normalized.startAt);
  const includes = message => Number.isFinite(Date.parse(message.timestamp)) && Date.parse(message.timestamp) >= cutoff;
  const firstDay = diaryDate(new Date(cutoff), 'Asia/Shanghai', 4);
  const filterErrors = errors => Array.isArray(errors) ? errors.filter(error => !error.date || error.date >= firstDay) : errors;
  let result = { ...snapshot, history_scope: normalized };
  if (Array.isArray(snapshot.days)) {
    const days = snapshot.days.flatMap(day => {
      const messages = day.messages.filter(includes);
      if (!messages.length) return [];
      if (messages.length === day.messages.length) return [day];
      const coverage = day.coverage && { ...day.coverage, ...(Array.isArray(day.coverage.errors) ? { errors: filterErrors(day.coverage.errors) } : {}), ...(Number.isInteger(day.coverage.record_count) ? { record_count: messages.length } : {}) };
      const sessions = new Set(messages.map(message => message.sessionId || message.session_id));
      return [{ ...day, messages, coverage, inputHash: hash({ version: 4, messages, coverage }), ...(Array.isArray(day.external_refs) ? { external_refs: day.external_refs.filter(id => sessions.has(id)) } : {}) }];
    });
    const messages = days.flatMap(day => day.messages);
    const excluded = snapshot.days.reduce((sum, day) => sum + day.messages.length, 0) - messages.length;
    result = { ...result, days, projects: filteredProjects(snapshot.projects, messages), errors: filterErrors(snapshot.errors) };
    if (snapshot.stats) result.stats = { ...snapshot.stats, messages: messages.length, bytes: messages.reduce((sum, message) => sum + Buffer.byteLength(message.text || ''), 0), activeDays: days.length, firstDate: days[0]?.date || null, lastDate: days.at(-1)?.date || null, historyScopeExcludedMessages: excluded, excludedCategories: { ...snapshot.stats.excludedCategories, history_scope_messages: excluded } };
  }
  if (Array.isArray(snapshot.messages)) {
    const messages = snapshot.messages.filter(includes), ids = new Set(messages.map(message => message.id));
    const exports = Array.isArray(snapshot.exports) ? snapshot.exports.flatMap(record => {
      const record_ids = record.record_ids.filter(id => ids.has(id));
      return record_ids.length ? [{ ...record, record_ids }] : [];
    }) : snapshot.exports;
    result = { ...result, messages, projects: filteredProjects(snapshot.projects, messages), ...(exports ? { exports } : {}) };
    if (snapshot.digest && snapshot.source_id) result.digest = hash({ version: 1, source_id: snapshot.source_id, projects: result.projects, messages, exports: result.exports });
  }
  return result;
}
