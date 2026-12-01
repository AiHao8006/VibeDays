import path from 'node:path';
import fs from 'node:fs/promises';
import { atomicJson, readJson } from '../../../core/common.mjs';
import { assertUserDataPath, newChangeStamp, readPreferences, withUserDataLock } from '../../../core/preferences.mjs';
import { readIntegrationSnapshot } from '../../../core/integration.mjs';
import { readTimelineDay } from '../../../core/timeline.mjs';
import { readUserMaintenance, userMaintenance } from '../../../core/user-maintenance.mjs';
import { digest, failure, milestoneTrajectories } from './evidence.mjs';
import { milestoneFileName, milestonesRoot, validateMilestoneDocument, mergeMilestoneDocuments, validDate } from './document.mjs';
export { milestoneFileName, milestonesRoot, validateMilestoneDocument, mergeMilestoneDocuments, validDate } from './document.mjs';

export async function readMilestoneDocument(config, project) {
  const file = await assertUserDataPath(config, path.join(milestonesRoot(config), milestoneFileName(project.project_id)));
  const document = await readJson(file);
  if (document && document.project_id !== project.project_id) throw failure('MILESTONES_IDENTITY_CONFLICT');
  return document ? validateMilestoneDocument(document) : { schema_version: 1, project_id: project.project_id, project_name: project.project_name, assessments: [] };
}

/** Successful model batches replace only their days, under the shared lock. */
export async function saveMilestoneAssessments(config, project, assessments) {
  return withUserDataLock(config, async () => {
    if (config.viewer || !(await readPreferences(config)).milestonesEnabled) throw failure('MILESTONES_DISABLED');
    const current = await readMilestoneDocument(config, project), stamps = [...current.assessments, ...(current.manual || [])].map(item => item.version);
    const manualDates = new Set((current.manual || []).map(item => item.date));
    const maintenance = await readUserMaintenance(config);
    const additions = assessments.filter(item => !manualDates.has(item.date) && !maintenance.contentProtected(project.project_id, item.date)).map(item => { const version = newChangeStamp(config, stamps); stamps.push(version); return { ...item, version }; });
    if (!additions.length) return current;
    const next = mergeMilestoneDocuments(current, { schema_version: 1, project_id: project.project_id, project_name: project.project_name, assessments: additions });
    await atomicJson(await assertUserDataPath(config, path.join(milestonesRoot(config), milestoneFileName(project.project_id))), next);
    return next;
  }, { waitMs: 15000 });
}

async function readMilestoneDocuments(config) {
  const root = await assertUserDataPath(config, milestonesRoot(config));
  const names = await fs.readdir(root).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  return Promise.all(names.sort().map(async name => {
    if (!/^[0-9a-f]{24}\.json$/.test(name)) throw failure('MILESTONES_INVALID');
    const document = validateMilestoneDocument(await readJson(await assertUserDataPath(config, path.join(root, name))));
    if (milestoneFileName(document.project_id) !== name) throw failure('MILESTONES_INVALID');
    return document;
  }));
}

export async function readManualMilestoneMaintenance(config) {
  return (await readMilestoneDocuments(config)).filter(document => document.manual?.length).map(document => ({ project_id: document.project_id, fields: ['medal'], dates: document.manual.map(item => item.date), revision: digest(document.manual) }));
}

export async function publicMilestones(config, { readPreferences: preferences = readPreferences, readIntegrationSnapshot: snapshotReader = readIntegrationSnapshot } = {}) {
  const viewOnly = Boolean(config.viewer || config.localOnly);
  if (!(await preferences(config)).milestonesEnabled) return { enabled: false, marks: [], state: 'disabled', viewOnly };
  const documents = await readMilestoneDocuments(config), byProject = new Map(documents.map(document => [document.project_id, document]));
  const manual = documents.flatMap(document => (document.manual || []).map(item => ({ project_id: document.project_id, ...item })));
  const snapshot = await snapshotReader(config);
  const maintenance = await readUserMaintenance(config, { snapshot });
  const trajectories = snapshot && !snapshot.stale ? milestoneTrajectories(snapshot.currentInput, snapshot) : [], marks = new Map();
  let eligible = 0, assessed = 0;
  for (const project of trajectories) {
    const document = byProject.get(project.project_id), byDate = new Map((document?.assessments || []).map(item => [item.date, item]));
    const manualDates = new Set((document?.manual || []).map(item => item.date));
    for (const day of project.days) {
      if (maintenance.contentProtected(project.project_id, day.date)) {
        const retained = byDate.get(day.date);
        if (retained?.awarded && retained.fingerprint === day.fingerprint) marks.set(project.project_id + '\n' + day.date, { date: day.date, project_id: project.project_id, title: retained.title, reason: retained.reason, coverage: retained.coverage, source: 'model' });
        continue;
      }
      if (!day.facts.some(fact => fact.results.length)) continue;
      eligible++;
      if (manualDates.has(day.date)) { assessed++; continue; }
      const item = byDate.get(day.date);
      if (!item || item.fingerprint !== day.fingerprint) continue;
      assessed++;
      if (item.awarded) marks.set(project.project_id + '\n' + day.date, { date: day.date, project_id: project.project_id, title: item.title, reason: item.reason, coverage: item.coverage, source: 'model' });
    }
  }
  for (const item of manual) {
    const id = item.project_id + '\n' + item.date;
    if (item.awarded) marks.set(id, { date: item.date, project_id: item.project_id, title: item.title, reason: item.reason, coverage: 'manual', source: 'manual' });
    else marks.delete(id);
  }
  const visible = [...marks.values()].sort((one, two) => one.date.localeCompare(two.date) || one.project_id.localeCompare(two.project_id));
  return { enabled: true, viewOnly, state: !snapshot || snapshot.stale ? 'integration_unavailable' : assessed < eligible ? 'partial' : 'completed', eligible, assessed, marks: visible, revision: digest({ marks: visible, manual }) };
}

/** Human choices have their own versions and never masquerade as model reviews. */
export async function updateManualMilestone(config, request, dependencies = {}) {
  if (config.viewer || config.localOnly) throw failure('MILESTONES_VIEW_ONLY');
  if (!request || typeof request !== 'object' || Array.isArray(request) || Object.keys(request).some(key => !['date', 'project_id', 'revision', 'awarded', 'title', 'reason'].includes(key)) || !validDate(request.date) || typeof request.project_id !== 'string' || !request.project_id.trim() || request.project_id.length > 500 || /[\u0000-\u001f]/.test(request.project_id) || !/^[0-9a-f]{64}$/.test(request.revision || '') || typeof request.awarded !== 'boolean' || ['title', 'reason'].some(key => request[key] !== undefined && (typeof request[key] !== 'string' || !request[key].trim() || [...request[key]].length > (key === 'title' ? 100 : 600) || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(request[key])))) throw failure('MILESTONES_INVALID');
  return withUserDataLock(config, async () => {
    if (!(await readPreferences(config)).milestonesEnabled) throw failure('MILESTONES_DISABLED');
    const current = await publicMilestones(config, dependencies);
    if (current.revision !== request.revision) throw Object.assign(failure('MILESTONES_CONFLICT'), { current });
    const day = await (dependencies.readTimelineDay || readTimelineDay)(config, request.date);
    const row = day?.projects?.find(project => (project.project_id || project.id) === request.project_id);
    if (!row) throw failure('MILESTONES_NOT_FOUND');
    const project = { project_id: request.project_id, project_name: row.project_name || row.name };
    const document = await readMilestoneDocument(config, project);
    const stamps = [...document.assessments, ...(document.manual || [])].map(item => item.version);
    const choice = { date: request.date, awarded: request.awarded, title: request.awarded ? request.title?.trim() || 'Manual medal' : '', reason: request.awarded ? request.reason?.trim() || 'Added manually.' : '', version: newChangeStamp(config, stamps), maintenance: userMaintenance(request.awarded ? 'add' : 'remove', ['medal']) };
    const next = mergeMilestoneDocuments(document, { schema_version: 3, ...project, assessments: [], manual: [choice] });
    await atomicJson(await assertUserDataPath(config, path.join(milestonesRoot(config), milestoneFileName(project.project_id))), next);
    return publicMilestones(config, dependencies);
  });
}

/** Model-free annotation of known manual choices; assessment receipts stay exact. */
export async function annotateManualMilestoneMaintenance(config) {
  return withUserDataLock(config, async () => {
    if (config.viewer || config.localOnly || config.readOnly) throw failure('MILESTONES_VIEW_ONLY');
    const documents = await readMilestoneDocuments(config);
    let annotated = 0;
    for (const document of documents) {
      if (!document.manual?.length || document.schema_version === 3) continue;
      const next = { ...document, schema_version: 3, manual: document.manual.map(item => ({ ...item, maintenance: userMaintenance(item.awarded ? 'add' : 'remove', ['medal']) })) };
      validateMilestoneDocument(next);
      await atomicJson(await assertUserDataPath(config, path.join(milestonesRoot(config), milestoneFileName(document.project_id))), next);
      annotated += next.manual.length;
    }
    return { annotated };
  });
}
