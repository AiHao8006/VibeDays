import path from 'node:path';
import { hash } from '../../../core/common.mjs';
import { compareChangeStamps, validChangeStamp } from '../../../core/preferences.mjs';
import { digest, failure } from './evidence.mjs';
import { userMaintenance, validUserMaintenance } from '../../../core/user-maintenance.mjs';

const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const exact = (value, fields) => plain(value) && Object.keys(value).sort().join(',') === [...fields].sort().join(',');
const text = (value, max, empty = false) => typeof value === 'string' && [...value].length <= max && (empty || value.trim().length > 0) && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value);
export const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const validHash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
export const milestonesRoot = config => path.join(config.writerDataRoot || config.dataRoot, 'features', 'milestones');
export const milestoneFileName = project => hash(project).slice(0, 24) + '.json';

export function validateMilestoneDocument(document) {
  if (!exact(document, ['schema_version', 'project_id', 'project_name', 'assessments', ...(document?.schema_version >= 2 ? ['manual'] : [])]) || ![1, 2, 3].includes(document.schema_version) || !text(document.project_id, 500) || !text(document.project_name, 300) || !Array.isArray(document.assessments) || document.assessments.length > 10000) throw failure('MILESTONES_INVALID');
  const dates = new Set();
  for (const item of document.assessments) {
    if (!exact(item, ['date', 'fingerprint', 'awarded', 'title', 'reason', 'evidence', 'context_complete', 'coverage', 'review', 'version']) || !validDate(item.date) || dates.has(item.date) || !validHash(item.fingerprint) || typeof item.awarded !== 'boolean' || !text(item.title, 100, !item.awarded) || !text(item.reason, 600) || typeof item.context_complete !== 'boolean' || !['complete', 'partial', 'unknown'].includes(item.coverage) || !validChangeStamp(item.version) || !Array.isArray(item.evidence) || item.evidence.length > 8 || (item.awarded ? !item.evidence.length : item.title !== '' || item.evidence.length)) throw failure('MILESTONES_INVALID');
    dates.add(item.date);
    for (const evidence of item.evidence) if (!exact(evidence, ['fact_id', 'date', 'member_key', 'quote']) || !/^fact-[0-9a-f]{24}$/.test(evidence.fact_id) || evidence.date !== item.date || !text(evidence.member_key, 1000) || !text(evidence.quote, 1200)) throw failure('MILESTONES_INVALID');
    const review = item.review;
    if (!exact(review, ['reviewed_at', 'model', 'reasoning_effort', 'provider', 'authentication_verified', 'receipt_id', 'source_input_hash', 'prompt_version', 'strategy_version']) || !Number.isFinite(Date.parse(review.reviewed_at)) || !text(review.model, 100) || !text(review.reasoning_effort, 100) || !['codex', 'openai', 'xai', 'agent_session', 'cursor_external', 'synthetic_test'].includes(review.provider) || typeof review.authentication_verified !== 'boolean' || !(review.provider === 'synthetic_test' && review.receipt_id === null) && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(review.receipt_id || '') || !validHash(review.source_input_hash) || !text(review.prompt_version, 100) || !text(review.strategy_version, 100)) throw failure('MILESTONES_INVALID');
  }
  if (document.schema_version >= 2) {
    if (!Array.isArray(document.manual) || document.manual.length > 10000) throw failure('MILESTONES_INVALID');
    const manualDates = new Set();
    for (const item of document.manual) {
      if (!exact(item, ['date', 'awarded', 'title', 'reason', 'version', ...(document.schema_version === 3 ? ['maintenance'] : [])]) || !validDate(item.date) || manualDates.has(item.date) || typeof item.awarded !== 'boolean' || !text(item.title, 100, !item.awarded) || !text(item.reason, 600, !item.awarded) || !validChangeStamp(item.version) || !item.awarded && (item.title !== '' || item.reason !== '') || document.schema_version === 3 && !validUserMaintenance(item.maintenance, item.awarded ? 'add' : 'remove', ['medal'])) throw failure('MILESTONES_INVALID');
      manualDates.add(item.date);
    }
  }
  return document;
}

export function mergeMilestoneDocuments(first, second) {
  for (const doc of [first, second]) if (doc) validateMilestoneDocument(doc);
  if (!first || !second) return structuredClone(first || second);
  if (first.project_id !== second.project_id) throw failure('MILESTONES_IDENTITY_CONFLICT');
  const mergeDays = items => {
    const selected = new Map();
    for (const item of items) {
      const previous = selected.get(item.date);
      if (!previous || compareChangeStamps(item.version, previous.version) > 0 || compareChangeStamps(item.version, previous.version) === 0 && digest(item) > digest(previous)) selected.set(item.date, item);
    }
    return [...selected.values()].sort((a, b) => a.date.localeCompare(b.date)).map(item => structuredClone(item));
  };
  const latest = document => [...document.assessments, ...(document.manual || [])].map(item => item.version).sort(compareChangeStamps).at(-1);
  const name = compareChangeStamps(latest(first), latest(second)) > 0 ? first.project_name : second.project_name;
  const schema = Math.max(first.schema_version, second.schema_version);
  const manual = schema >= 2 ? mergeDays([...(first.manual || []), ...(second.manual || [])]) : [];
  if (schema === 3) for (const item of manual) item.maintenance = userMaintenance(item.awarded ? 'add' : 'remove', ['medal']);
  return { schema_version: schema, project_id: first.project_id, project_name: name, assessments: mergeDays([...first.assessments, ...second.assessments]), ...(schema >= 2 ? { manual } : {}) };
}
