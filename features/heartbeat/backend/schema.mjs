import { hash, DAY_BOUNDARY_VERSION, validSourceId } from '../../../core/common.mjs';
import { compareChangeStamps, validChangeStamp } from '../../../core/preferences.mjs';
import { dayStart, validDate } from './statistics.mjs';

const fail = () => Object.assign(new Error('HEARTBEAT_INVALID'), { code: 'HEARTBEAT_INVALID' });
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const HASH = /^[a-f0-9]{64}$/;
const projectId = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,127}$/i.test(value);
const keys = (value, allowed) => object(value) && Object.keys(value).every(key => allowed.includes(key)) && allowed.every(key => Object.hasOwn(value, key));
export const heartbeatRelative = (sourceId, date) => `features/heartbeat/sources/${sourceId}/${date}.json`;

/** Exact allowlists keep bodies, raw IDs and prompt fields out of public data. */
export function validateHeartbeatDocument(document) {
  if (!keys(document, ['schema_version', 'source_id', 'date', 'input_hash', 'day_boundary_version', 'projects', 'change']) || document.schema_version !== 1 || !validSourceId(document.source_id) || !validDate(document.date) || !HASH.test(document.input_hash || '') || document.day_boundary_version !== DAY_BOUNDARY_VERSION || !object(document.projects) || !validChangeStamp(document.change) || document.change.updated_by !== document.source_id) throw fail();
  const start = dayStart(document.date), seen = new Set();
  for (const [id, row] of Object.entries(document.projects)) {
    if (!projectId(id) || !keys(row, ['summary_hash', 'coverage', 'observations']) || !HASH.test(row.summary_hash || '') || !['complete', 'partial', 'unknown'].includes(row.coverage) || !Array.isArray(row.observations) || row.observations.length > 250000 || row.coverage === 'unknown' && row.observations.length) throw fail();
    for (const observation of row.observations) {
      const timestamp = Date.parse(observation?.timestamp);
      if (!keys(observation, ['id', 'timestamp', 'characters']) || !HASH.test(observation.id || '') || seen.has(observation.id) || !Number.isFinite(timestamp) || new Date(timestamp).toISOString() !== observation.timestamp || timestamp < start || timestamp >= start + 86400000 || !Number.isSafeInteger(observation.characters) || observation.characters <= 0 || observation.characters > 100000000) throw fail();
      seen.add(observation.id);
    }
  }
  return document;
}
export function mergeHeartbeatDocuments(first, second) {
  for (const value of [first, second]) if (value) validateHeartbeatDocument(value);
  if (!first) return second;
  if (!second) return first;
  if (first.source_id !== second.source_id || first.date !== second.date) throw fail();
  return structuredClone(compareChangeStamps(first.change, second.change) > 0 || compareChangeStamps(first.change, second.change) === 0 && hash(first) > hash(second) ? first : second);
}
