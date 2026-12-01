import fs from 'node:fs/promises';
import path from 'node:path';
import { acquireLock, atomicJson, hash, readJson, DAY_BOUNDARY_VERSION } from '../../../core/common.mjs';
import { getAgent } from '../../../core/extensions.mjs';
import { assertCollectorPath, assertUpdateWriter, effectiveSourceRoot } from '../../../core/engine.mjs';
import { assertUserDataPath, newChangeStamp, readPreferences, withUserDataLock } from '../../../core/preferences.mjs';
import { timelineSources } from '../../../core/timeline-revision.mjs';
import { readUserMessageCount, userMessageSummaryHash } from '../../../core/user-message-counts.mjs';
import { summarizeHeartbeatDay, validDate } from './statistics.mjs';
import { heartbeatRelative, validateHeartbeatDocument } from './schema.mjs';
export { heartbeatRelative, validateHeartbeatDocument, mergeHeartbeatDocuments } from './schema.mjs';

const fail = code => Object.assign(new Error(code), { code });
const HASH = /^[a-f0-9]{64}$/;
const dataRoot = config => config.writerDataRoot || config.dataRoot;
async function publicJson(config, file) {
  await assertUserDataPath(config, file);
  const info = await fs.stat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!info) return null;
  if (!info.isFile() || info.size > 16 * 1024 * 1024) throw fail('HEARTBEAT_INVALID');
  return readJson(file);
}
async function loadPublishedDays(config, root, sourceId) {
  const directory = await assertUserDataPath(config, path.join(root, 'days'));
  const names = await fs.readdir(directory).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  const days = [];
  for (const name of names.sort()) if (/^\d{4}-\d{2}-\d{2}\.json$/.test(name)) {
    const day = await publicJson(config, path.join(directory, name));
    if (!day || day.date + '.json' !== name || !validDate(day.date) || day.source_id !== sourceId || day.timezone !== 'Asia/Shanghai' || day.day_boundary_hour !== 4 || day.day_boundary_version !== DAY_BOUNDARY_VERSION || !HASH.test(day.input_hash || '') || !Array.isArray(day.projects)) continue;
    days.push(day);
  }
  return days;
}

/** Invoked only after local publication, never during ordinary sync. */
export async function updateHeartbeat(config, { materials = null, incrementalRecords = false, onProgress } = {}) {
  if (!(await readPreferences(config)).heartbeatEnabled) return { enabled: false, model_called: false };
  if (config.viewer || config.viewOnly) throw fail('READ_ONLY');
  await assertUpdateWriter(config);
  const adapter = await getAgent(config);
  const available = materials || (adapter.readUserCountMaterials ? await adapter.readUserCountMaterials(config) : { days: [], classify: () => null });
  const byDate = new Map(available.days.map(day => [day.date, day]));
  const published = await loadPublishedDays(config, await effectiveSourceRoot(config), config.sourceId);
  const report = { enabled: true, model_called: false, source_id: config.sourceId, days: published.length, changed: 0, complete_project_days: 0, partial_project_days: 0, unknown_project_days: 0, user_messages: 0, project_days: [] };
  for (const day of published) {
    const current = summarizeHeartbeatDay(config.sourceId, day, byDate.get(day.date), available.classify);
    await withUserDataLock(config, async () => {
      const file = await assertUserDataPath(config, path.join(dataRoot(config), heartbeatRelative(config.sourceId, day.date)));
      const previous = await publicJson(config, file);
      if (previous) validateHeartbeatDocument(previous);
      if (incrementalRecords && byDate.get(day.date)?.completeSnapshot !== true) {
        const changedIds = new Set((byDate.get(day.date)?.messages || []).filter(message => message.role === 'user' && typeof message.sessionId === 'string' && typeof message.id === 'string').map(message => hash([config.sourceId, message.sessionId, message.id])));
        // A delta can replace an observation, including an empty-text revision
        // or a proven reassignment, without requiring already-retired raw text.
        for (const [id, row] of Object.entries(current.projects)) {
          if (!byDate.has(day.date) && previous?.input_hash === current.input_hash && previous.projects[id]?.summary_hash === row.summary_hash) { current.projects[id] = previous.projects[id]; continue; }
          const observations = new Map((previous?.projects[id]?.observations || []).filter(observation => !changedIds.has(observation.id)).map(observation => [observation.id, observation]));
          for (const observation of row.observations) observations.set(observation.id, observation);
          row.observations = [...observations.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.id.localeCompare(b.id));
          const expected = readUserMessageCount(day, day.projects.find(project => project.project_id === id));
          row.coverage = row.coverage === 'complete' && expected !== null && expected === row.observations.length ? 'complete'
            : row.coverage === 'unknown' && !row.observations.length ? 'unknown' : 'partial';
        }
      }
      // Preserve stronger evidence if a later partial checkpoint loses the same
      // material; it is still validated against current publication at read time.
      if (!incrementalRecords) for (const [id, row] of Object.entries(current.projects)) if (row.coverage === 'unknown' && previous?.input_hash === current.input_hash && previous.projects[id]?.summary_hash === row.summary_hash) current.projects[id] = previous.projects[id];
      const withoutChange = value => { const copy = { ...value }; delete copy.change; return copy; };
      if (!previous || hash(current) !== hash(withoutChange(previous))) {
        current.change = newChangeStamp(config, previous ? [previous.change] : []);
        validateHeartbeatDocument(current);
        await atomicJson(file, current); report.changed++;
      }
    });
    for (const [project_id, row] of Object.entries(current.projects)) {
      report[row.coverage + '_project_days']++;
      report.user_messages += row.observations.length;
      report.project_days.push({ date: day.date, project_id, coverage: row.coverage, user_messages: row.observations.length });
    }
    await onProgress?.({ event: 'heartbeat-day', date: day.date, completed: report.project_days.length, unit: 'project_days' });
  }
  return report;
}

/** Public agent action: authentic private checkpoints only; no new collection. */
export async function backfillHeartbeat(config) {
  if (config.viewer || config.viewOnly) throw fail('READ_ONLY');
  const action = await acquireLock(config, await assertCollectorPath(config, path.join(config.runtimeRoot, 'data-action.lock')), { kind: 'data-action', action: 'heartbeat-backfill', sourceId: config.sourceId });
  let collector;
  try {
    collector = await acquireLock(config, await assertCollectorPath(config, path.join(config.runtimeRoot, 'collector.lock')), { kind: 'heartbeat-backfill', sourceId: config.sourceId });
    return await updateHeartbeat(config);
  } finally { await collector?.release(); await action.release(); }
}

/** Return statistics only while their exact public material is still visible.
 * The browser maps raw source/project tuples to canonical displayed bubbles. */
export async function publicHeartbeat(config, { date = null } = {}) {
  if (date !== null && !validDate(date)) throw fail('HEARTBEAT_INVALID');
  if (!(await readPreferences(config)).heartbeatEnabled) return { enabled: false, revision: null, rows: [] };
  const rows = [];
  for (const source of await timelineSources(config)) {
    for (const day of await loadPublishedDays(config, source.root, source.sourceId)) {
      if (date && day.date !== date) continue;
      const document = await publicJson(config, path.join(dataRoot(config), heartbeatRelative(source.sourceId, day.date)));
      if (document) {
        validateHeartbeatDocument(document);
        if (document.source_id !== source.sourceId || document.date !== day.date) throw fail('HEARTBEAT_INVALID');
      }
      for (const project of day.projects) {
        const item = document?.input_hash === day.input_hash && document.projects[project.project_id]?.summary_hash === userMessageSummaryHash(project) ? document.projects[project.project_id] : null;
        rows.push({ source_id: source.sourceId, date: day.date, project_id: project.project_id, coverage: item?.coverage || 'unknown', observations: item?.observations || [] });
      }
    }
  }
  return { enabled: true, revision: hash(rows), rows };
}
