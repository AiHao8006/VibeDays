import { userDataPath, userDataRoot } from './data-layout.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicJson, hash } from './common.mjs';
import { assertUserDataPath, compareChangeStamps, newChangeStamp, validChangeStamp, withUserDataLock } from './preferences.mjs';
import { readBubbleEditsDocument } from './bubble-edits.mjs';
import { userMaintenance, validUserMaintenance } from './user-maintenance.mjs';
import { captureUserUndoStates, registerUserUndo } from './user-undo.mjs';
import { applyHumanContent, captureSourceBaseline, recoverSourceBaseline, validSourceBaseline, validDiaryItems } from './diary-increments.mjs';
import { allocateProjectColors, readProjectColorsDocument } from './project-colors.mjs';
import { readProjectMergesDocument, saveProjectMerge } from './project-merges.mjs';
import { readProjectSeparationsDocument, saveProjectSeparation } from './project-separations.mjs';
import { projectNameKey } from '../shared/project-names.mjs';

export const MANUAL_RECORDS_FILE = 'manual-records.json';
const fields = ['work', 'results', 'blockers', 'next_steps'];
const legacyCollections = ['projects', 'diaries', 'deleted_projects', 'deleted_diaries'];
const collections = [...legacyCollections, 'project_names'];
const lookupCaches = new WeakMap();
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const exact = (value, keys) => object(value) && Object.keys(value).sort().join(',') === [...keys].sort().join(',');
const fail = code => Object.assign(new Error(code), { code });
const validProject = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,127}$/i.test(value);
const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const text = (value, limit) => typeof value === 'string' && value.length <= limit && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);
const rowKey = (type, row) => type === 'projects' ? row.id : row.project_id + (type.includes('diaries') ? '/' + row.date : '');
const empty = (version = 2) => ({ schema_version: version, projects: [], diaries: [], deleted_projects: [], deleted_diaries: [], ...(version === 2 ? { project_names: [] } : {}) });
const newer = (one, two) => !two || compareChangeStamps(one.version, two.version) > 0 || compareChangeStamps(one.version, two.version) === 0 && (Boolean(one.maintenance) !== Boolean(two.maintenance) ? Boolean(one.maintenance) : Boolean(one.source_baseline) !== Boolean(two.source_baseline) ? Boolean(one.source_baseline) : hash(one) > hash(two));
function validContent(row) {
  const modern = Object.hasOwn(row, 'items');
  return text(row.summary, 12000) && row.summary.trim().length > 0
    && fields.every(field => Array.isArray(row[field]) && row[field].length <= (modern ? 400 : 100) && row[field].every(item => text(item, modern ? 12000 : 4000)))
    && (!modern || validDiaryItems(row.items) && typeof row.summary_user_modified === 'boolean')
    && Buffer.byteLength(JSON.stringify({ summary: row.summary, ...Object.fromEntries(fields.map(field => [field, row[field]])), ...(modern ? { items: row.items, summary_user_modified: row.summary_user_modified } : {}) })) <= 128 * 1024;
}
function validNewItems(items) {
  return Array.isArray(items) && items.length <= 400 && items.every(item => exact(item, ['text', 'source_members', ...(Object.hasOwn(item || {}, 'id') ? ['id'] : [])])
    && (item.id == null || item.id === '') && text(item.text, 12000) && Array.isArray(item.source_members) && item.source_members.length === 0);
}
const validName = name => text(name, 200) && Boolean(name.trim());
const maintenance = userMaintenance;
const validMaintenance = (row, operation, protectedFields) => !Object.hasOwn(row, 'maintenance') || validUserMaintenance(row.maintenance, operation, protectedFields);
const validMembers = members => Array.isArray(members) && members.length <= 100000 && new Set(members).size === members.length && members.every(member => typeof member === 'string' && /^[a-z0-9][a-z0-9-]{0,79}\/[a-z0-9][a-z0-9_-]{0,127}$/i.test(member));
const baseProjectName = project => project.base_name ?? project.name;
const recordRevision = (document, projects, aliases, edits, merges, separations) => hash({ manual: document, edits, ...(merges ? { merges } : {}), ...(separations ? { separations } : {}), projects: projects.map(project => [project.id, baseProjectName(project), project.original_projects?.map(member => `${member.source_id}/${member.project_id}`).sort()]).sort(([a], [b]) => a.localeCompare(b)), aliases });

/** User additions and deletion markers never modify published source facts. */
export function validateManualRecordsDocument(document) {
  if (![1, 2].includes(document?.schema_version) || !exact(document, ['schema_version', ...(document.schema_version === 1 ? legacyCollections : collections)]) || Buffer.byteLength(JSON.stringify(document)) > 16 * 1024 * 1024) throw fail('MANUAL_RECORDS_INVALID');
  for (const type of document.schema_version === 1 ? legacyCollections : collections) {
    if (!Array.isArray(document[type]) || document[type].length > 100000) throw fail('MANUAL_RECORDS_INVALID');
    const seen = new Set();
    for (const row of document[type]) {
      const diary = type.includes('diaries'), project = type === 'projects', named = project || type === 'project_names';
      const keys = project ? ['id', 'name', 'version'] : ['project_id', ...(diary ? ['date'] : []), ...(type === 'diaries' ? ['summary', ...fields] : []), ...(named ? ['name'] : []), 'version'];
      if (Object.hasOwn(row || {}, 'maintenance')) keys.push('maintenance');
      if (type.startsWith('deleted_') && Object.hasOwn(row || {}, 'restored')) keys.push('restored');
      if (type === 'project_names' && Object.hasOwn(row || {}, 'members')) keys.push('members');
      if (type === 'diaries' && Object.hasOwn(row || {}, 'source_baseline')) keys.push('source_baseline');
      if (type === 'diaries' && Object.hasOwn(row || {}, 'items')) keys.push('items', 'summary_user_modified');
      if (!exact(row, keys) || !validProject(project ? row.id : row.project_id) || project && !/^manual-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(row.id) || named && (!validName(row.name) || row.name !== row.name.trim()) || diary && !validDate(row.date) || type === 'diaries' && !validContent(row) || type === 'project_names' && row.members !== undefined && !validMembers(row.members) || !validChangeStamp(row.version) || !validMaintenance(row, type === 'project_names' ? 'rename' : type.startsWith('deleted_') ? 'delete' : 'create', named ? ['name'] : diary && !type.startsWith('deleted_') ? ['content'] : ['record']) || seen.has(rowKey(type, row))) throw fail('MANUAL_RECORDS_INVALID');
      if (Object.hasOwn(row, 'restored') && row.restored !== true) throw fail('MANUAL_RECORDS_INVALID');
      if (Object.hasOwn(row, 'source_baseline') && !validSourceBaseline(row.source_baseline)) throw fail('MANUAL_RECORDS_INVALID');
      seen.add(rowKey(type, row));
    }
  }
  return document;
}

/** Tombstones travel with additions so a stale device cannot resurrect a delete. */
export function mergeManualRecordsDocuments(first, second) {
  const result = empty(Math.max(first?.schema_version || 1, second?.schema_version || 1));
  for (const type of result.schema_version === 1 ? legacyCollections : collections) {
    const rows = new Map();
    for (const document of [first, second]) if (document) {
      validateManualRecordsDocument(document);
      for (const row of document[type] || []) if (newer(row, rows.get(rowKey(type, row)))) rows.set(rowKey(type, row), row);
    }
    result[type] = [...rows].sort(([a], [b]) => a.localeCompare(b)).map(([, row]) => structuredClone(row));
  }
  return validateManualRecordsDocument(result);
}

export async function readManualRecordsDocument(config, root = config.writerDataRoot || config.dataRoot) {
  const layout = { ...config, dataRoot: root };
  const files = new Set([userDataPath(layout, MANUAL_RECORDS_FILE), path.join(userDataRoot(layout), MANUAL_RECORDS_FILE)]);
  let selected = null;
  for (const candidate of files) {
    const file = await assertUserDataPath(config, candidate);
    const info = await fs.stat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (!info) continue;
    if (!info.isFile() || info.size > 16 * 1024 * 1024) throw fail('MANUAL_RECORDS_INVALID');
    let document;
    try { document = JSON.parse(await fs.readFile(file, 'utf8')); }
    catch { throw fail('MANUAL_RECORDS_INVALID'); }
    selected = selected ? mergeManualRecordsDocuments(selected, validateManualRecordsDocument(document)) : validateManualRecordsDocument(document);
  }
  return selected;
}

/** Only catalog-proven unambiguous aliases may move a saved manual action. */
export function effectiveManualRecords(document, aliases = new Map()) {
  const resolved = empty();
  if (!document) return resolved;
  for (const type of collections) {
    const rows = new Map();
    for (const original of document[type] || []) {
      const row = type === 'projects' ? original : { ...original, project_id: aliases.get(original.project_id) || original.project_id };
      if (newer(row, rows.get(rowKey(type, row)))) rows.set(rowKey(type, row), row);
    }
    resolved[type] = [...rows.values()];
  }
  return resolved;
}

export function manualProjectDeleted(document, id) {
  const lookup = manualLookups(document);
  const deletion = lookup.deleted_projects.get(id);
  const creation = lookup.projects.get(id);
  return Boolean(deletion && !deletion.restored && (!creation || compareChangeStamps(deletion.version, creation.version) >= 0));
}
export function manualDiaryDeleted(document, id, date) {
  if (manualProjectDeleted(document, id)) return true;
  const lookup = manualLookups(document), key = id + '/' + date;
  const deletion = lookup.deleted_diaries.get(key);
  const creation = lookup.diaries.get(key);
  return Boolean(deletion && !deletion.restored && (!creation || compareChangeStamps(deletion.version, creation.version) >= 0));
}

/** Exact per-record guards shared by diary edits and manual record actions. */
export function recordUndoState(document, edits, projectId, date = null, wholeProject = false) {
  const projectRows = Object.fromEntries(['projects', 'project_names', 'deleted_projects'].map(type => [type, (document?.[type] || []).filter(row => (row.id || row.project_id) === projectId)]));
  const state = { ['project:' + projectId]: hash(projectRows) };
  const diaryRows = target => ({ diaries: (document?.diaries || []).filter(row => row.project_id === projectId && (target === null || row.date === target)), deleted_diaries: (document?.deleted_diaries || []).filter(row => row.project_id === projectId && (target === null || row.date === target)), edits: (edits?.edits || []).filter(row => row.project_id === projectId && (target === null || row.date === target)) });
  if (date) state['diary:' + projectId + '/' + date] = hash(diaryRows(date));
  // The selected date has its own guard. Keep the aggregate guard independent
  // so undoing an edit on that date can rebase the earlier creation receipt.
  if (wholeProject) state['project-content:' + projectId] = hash(date ? Object.fromEntries(Object.entries(diaryRows(null)).map(([type, rows]) => [type, rows.filter(row => row.date !== date)])) : diaryRows(null));
  return state;
}

export async function readRecordUndoState(config, projectId, date = null, wholeProject = false) {
  const [document, edits] = await Promise.all([readManualRecordsDocument(config), readBubbleEditsDocument(config)]);
  return recordUndoState(document, edits, projectId, date, wholeProject);
}

function manualLookups(document) {
  if (!lookupCaches.has(document)) lookupCaches.set(document, Object.fromEntries(collections.map(type => [type, new Map((document[type] || []).map(row => [rowKey(type, row), row]))])));
  return lookupCaches.get(document);
}

export function applyManualRecords(document, days, projects, { predicate = () => true, projectId = null, ...options } = {}) {
  if (!document) return days;
  const revision = hash(document);
  const byDate = new Map(days.map(day => [day.date, { ...day, projects: day.projects.filter(project => projects.has(project.project_id) && !manualDiaryDeleted(document, project.project_id, day.date)).map(project => ({ ...project, project_name: projects.get(project.project_id).name })) }]));
  for (const row of document.diaries) {
    if (!predicate(row.date) || projectId && row.project_id !== projectId || !projects.has(row.project_id) || manualDiaryDeleted(document, row.project_id, row.date)) continue;
    if (!byDate.has(row.date)) byDate.set(row.date, { date: row.date, provisional: false, coverage: { status: 'complete' }, content_revision: hash({ manual_date: row.date }), projects: [] });
    const day = byDate.get(row.date), metadata = projects.get(row.project_id);
    const index = day.projects.findIndex(item => item.project_id === row.project_id);
    const original = index < 0 ? { source_refs: [], sourceEntries: [], message_count: { value: null, status: 'unknown' }, coverage: { status: 'complete' }, provisional: false, anchor: { fraction: 0.5, source: 'missing', approximate: false, count: 0 }, segment_id: null } : day.projects[index];
    const project = { ...applyHumanContent({ ...metadata, ...original, project_id: row.project_id, project_name: metadata.name }, row, options), manual: true, manual_version: { ...row.version } };
    if (index < 0) day.projects.push(project); else day.projects[index] = project;
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)).filter(day => !projectId || day.projects.some(project => project.project_id === projectId)).map(day => ({ ...day, content_revision: hash({ published: day.content_revision, manual: revision }), projects: day.projects }));
}

export async function readManualRecords(config) {
  const { readProjectCatalog } = await import('./timeline.mjs');
  const [catalog, document, edits, palette, merges, separations] = await Promise.all([readProjectCatalog(config), readManualRecordsDocument(config), readBubbleEditsDocument(config), readProjectColorsDocument(config), readProjectMergesDocument(config), readProjectSeparationsDocument(config)]);
  // Source summaries, file timestamps and unrelated refreshes cannot stale a
  // confirmed record action. Identity/name changes and manual writes still do.
  const colors = allocateProjectColors(catalog.projects, palette, catalog.aliases);
  return { revision: recordRevision(document, catalog.projects, catalog.aliases, edits, merges, separations), projects: catalog.projects.map(project => ({ ...project, color: colors.get(project.id) })), aliases: catalog.aliases, viewOnly: Boolean(config.viewer || config.localOnly || config.readOnly) };
}

export async function saveManualRecord(config, input) {
  if (config.viewer || config.localOnly || config.readOnly) throw fail('VIEW_ONLY');
  if (input?.action === 'merge-project') return saveProjectMerge(config, input);
  if (input?.action === 'detach-project-source') return saveProjectSeparation(config, input);
  if (input?.action === 'create-project') throw fail('PROJECT_REQUIRES_DIARY');
  const actionKeys = { 'create-diary': ['date', 'summary'], 'rename-project': ['project_id', 'name'], 'delete-project': ['project_id'], 'delete-diary': ['project_id', 'date'] };
  const optional = input?.action === 'create-diary' ? [...fields, 'items', 'project_id', 'project_name'] : [];
  const required = typeof input?.action === 'string' && Object.hasOwn(actionKeys, input.action) ? actionKeys[input.action] : null;
  if (!required || !object(input) || required.some(key => !Object.hasOwn(input, key)) || Object.keys(input).some(key => !['action', 'revision', ...required, ...optional].includes(key)) || !/^[a-f0-9]{64}$/.test(input.revision || '') || input.project_id !== undefined && !validProject(input.project_id) || input.date !== undefined && !validDate(input.date) || input.action === 'create-diary' && (Object.hasOwn(input, 'project_id') === Object.hasOwn(input, 'project_name') || input.project_name !== undefined && !validName(input.project_name)) || input.action === 'rename-project' && !validName(input.name)) throw fail('MANUAL_RECORDS_INVALID');
  const modern = input.action === 'create-diary' && Object.hasOwn(input, 'items');
  if (modern && (fields.some(field => Object.hasOwn(input, field)) || !validNewItems(input.items))) throw fail('MANUAL_RECORDS_INVALID');
  const items = modern ? input.items.map(item => ({ id: 'user-' + randomUUID(), text: item.text, source_members: [], user_modified: true })) : null;
  const content = input.action === 'create-diary' ? modern
    ? { summary: input.summary, work: items.map(item => item.text), results: [], blockers: [], next_steps: [], items, summary_user_modified: true }
    : { summary: input.summary, ...Object.fromEntries(fields.map(field => [field, input[field] ?? []])) } : null;
  if (content && !validContent(content)) throw fail('MANUAL_RECORDS_INVALID');
  return withUserDataLock(config, async () => {
    const current = await readManualRecords(config);
    if (current.revision !== input.revision) throw fail('MANUAL_RECORDS_CONFLICT');
    const document = await readManualRecordsDocument(config) || empty();
    const edits = await readBubbleEditsDocument(config);
    const version = newChangeStamp(config, [...collections.flatMap(type => (document[type] || []).map(row => row.version)), ...(edits?.edits || []).map(row => row.version)]);
    const changes = empty();
    let project = null, projectId = input.project_id;
    if (input.action === 'create-diary' && input.project_name !== undefined) {
      const name = input.project_name.trim();
      if (current.projects.some(row => projectNameKey(baseProjectName(row)) === projectNameKey(name))) throw fail('PROJECT_EXISTS');
      projectId = 'manual-' + randomUUID();
      changes.projects.push({ id: projectId, name, version, maintenance: maintenance('create', ['name']) });
      changes.diaries.push({ project_id: projectId, date: input.date, ...content, source_baseline: [], version, maintenance: maintenance('create', ['content']) });
      project = { id: projectId, name, kind: 'external', manual: true, sources: [], latest_activity: Date.parse(version.updated_at) };
    } else {
      const { readTimelineDay } = await import('./timeline.mjs');
      projectId = Object.hasOwn(current.aliases, projectId) ? current.aliases[projectId] : projectId;
      if (!current.projects.some(row => row.id === projectId)) throw fail('PROJECT_NOT_FOUND');
      if (input.action.includes('diary')) {
        const existing = (await readTimelineDay(config, input.date))?.projects.some(row => row.project_id === projectId);
        if (input.action === 'create-diary' && existing) throw fail('DIARY_EXISTS');
        if (input.action === 'delete-diary' && !existing) throw fail('DIARY_NOT_FOUND');
      }
      if (input.action === 'rename-project') {
        const name = input.name.trim();
        const original = current.projects.find(row => row.id === projectId);
        if (name === baseProjectName(original).trim() || name === original.name.trim()) return { revision: current.revision, project_id: projectId, project: original };
        if (current.projects.some(row => row.id !== projectId && projectNameKey(baseProjectName(row)) === projectNameKey(name))) throw fail('PROJECT_EXISTS');
        const members = [...new Set([...(original.members || []), ...(original.sources || []).map(source => source.source_id + '/' + source.project_id)])].sort();
        changes.project_names.push({ project_id: projectId, name, members, version, maintenance: maintenance('rename', ['name']) });
        const { base_name: previousBaseName, ...metadata } = original;
        project = { ...metadata, name };
      }
      if (input.action === 'create-diary') {
        let source_baseline = [];
        if (manualDiaryDeleted(effectiveManualRecords(document, new Map(Object.entries(current.aliases))), projectId, input.date)) {
          const { readSourceTimelineDay } = await import('./timeline.mjs');
          const original = (await readSourceTimelineDay(config, input.date))?.projects.find(row => row.project_id === projectId);
          source_baseline = captureSourceBaseline(original?.sourceEntries || (original ? [{ ...original, source_id: config.sourceId }] : []));
        }
        changes.diaries.push({ project_id: projectId, date: input.date, ...content, source_baseline, version, maintenance: maintenance('create', ['content']) });
      }
      if (input.action === 'delete-diary') changes.deleted_diaries.push({ project_id: projectId, date: input.date, version, maintenance: maintenance('delete', ['record']) });
      if (input.action === 'delete-project') changes.deleted_projects.push({ project_id: projectId, version, maintenance: maintenance('delete', ['record']) });
    }
    const previousBefore = await captureUserUndoStates(config, ['project:' + projectId]);
    const next = mergeManualRecordsDocuments(document, changes);
    await atomicJson(await assertUserDataPath(config, userDataPath({ ...config, dataRoot: config.writerDataRoot || config.dataRoot }, MANUAL_RECORDS_FILE)), next);
    const previousAfter = await captureUserUndoStates(config, ['project:' + projectId], previousBefore);
    // Once the atomic replacement commits, acknowledge directly. Reopening all
    // source archives here can time out a successful save on large libraries.
    const projects = current.projects.filter(row => !(input.action === 'delete-project' && row.id === projectId)).map(row => row.id === projectId && project ? project : row);
    if (project && !projects.some(row => row.id === projectId)) projects.push(project);
    const aliases = Object.fromEntries(Object.entries(current.aliases).filter(([, id]) => !(input.action === 'delete-project' && id === projectId)));
    const wholeProject = input.action === 'delete-project' || input.project_name !== undefined;
    const undoDate = input.date || null;
    const originalProject = current.projects.find(row => row.id === projectId);
    const action = input.action, createdProject = input.project_name !== undefined;
    const undo_token = registerUserUndo(config, {
      kind: 'manual-records',
      previousStates: Object.fromEntries(Object.entries(previousBefore).map(([token, before]) => [token, { before, after: previousAfter[token] }])),
      before: recordUndoState(document, edits, projectId, undoDate, wholeProject),
      after: recordUndoState(next, edits, projectId, undoDate, wholeProject),
      read: cfg => readRecordUndoState(cfg, projectId, undoDate, wholeProject),
      restore: async cfg => {
        const saved = await readManualRecordsDocument(cfg) || empty();
        const savedEdits = await readBubbleEditsDocument(cfg);
        const restoredVersion = newChangeStamp(cfg, [...collections.flatMap(type => (saved[type] || []).map(row => row.version)), ...(savedEdits?.edits || []).map(row => row.version)]);
        const inverse = empty();
        if (action === 'rename-project') {
          const members = [...new Set([...(originalProject.members || []), ...(originalProject.sources || []).map(source => source.source_id + '/' + source.project_id)])].sort();
          inverse.project_names.push({ project_id: projectId, name: baseProjectName(originalProject), members, version: restoredVersion, maintenance: maintenance('rename', ['name']) });
        } else {
          const type = action === 'delete-project' ? 'deleted_projects' : 'deleted_diaries';
          inverse[type].push({ project_id: projectId, ...(undoDate ? { date: undoDate } : {}), ...(action.startsWith('delete-') ? { restored: true } : {}), version: restoredVersion, maintenance: maintenance('delete', ['record']) });
          if (createdProject) inverse.deleted_projects.push({ project_id: projectId, version: restoredVersion, maintenance: maintenance('delete', ['record']) });
        }
        await atomicJson(await assertUserDataPath(cfg, userDataPath({ ...cfg, dataRoot: cfg.writerDataRoot || cfg.dataRoot }, MANUAL_RECORDS_FILE)), mergeManualRecordsDocuments(saved, inverse));
        return { project_id: projectId, ...(undoDate ? { date: undoDate } : {}) };
      },
    });
    const [merges, separations] = await Promise.all([readProjectMergesDocument(config), readProjectSeparationsDocument(config)]);
    return { revision: recordRevision(next, projects, aliases, edits, merges, separations), project_id: projectId, ...(input.date ? { date: input.date } : {}), ...(project ? { project } : {}), undo_token };
  });
}

/** Explicitly annotate known legacy human sidecars without changing their text,
 * identity, tombstones or original change stamps. No model/source writes occur. */
export async function annotateManualMaintenance(config) {
  if (config.viewer || config.localOnly || config.readOnly) throw fail('VIEW_ONLY');
  return withUserDataLock(config, async () => {
    const document = await readManualRecordsDocument(config);
    if (!document) return { changed: false, records: 0 };
    const next = mergeManualRecordsDocuments(document, empty());
    let records = 0;
    for (const type of collections) for (const row of next[type]) {
      let changed = false;
      if (!row.maintenance) { row.maintenance = maintenance(type === 'project_names' ? 'rename' : type.startsWith('deleted_') ? 'delete' : 'create', type === 'projects' || type === 'project_names' ? ['name'] : type === 'diaries' ? ['content'] : ['record']); changed = true; }
      if (type === 'diaries' && !Object.hasOwn(row, 'source_baseline')) { row.source_baseline = await recoverSourceBaseline(config, row); changed = true; }
      if (changed) records++;
    }
    if (records || document.schema_version !== next.schema_version) {
      validateManualRecordsDocument(next);
      await atomicJson(await assertUserDataPath(config, userDataPath({ ...config, dataRoot: config.writerDataRoot || config.dataRoot }, MANUAL_RECORDS_FILE)), next);
    }
    return { changed: Boolean(records || document.schema_version !== next.schema_version), records };
  });
}
