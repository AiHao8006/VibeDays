import { userDataPath, userDataRoot } from './data-layout.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, hash } from './common.mjs';
import { randomUUID } from 'node:crypto';
import { diaryItems } from '../shared/diary-items.js';
import { assertUserDataPath, compareChangeStamps, newChangeStamp, validChangeStamp, withUserDataLock } from './preferences.mjs';
import { userMaintenance, validUserMaintenance } from './user-maintenance.mjs';
import { captureUserUndoStates, registerUserUndo } from './user-undo.mjs';
import { applyHumanContent, captureSourceBaseline, recoverSourceBaseline, validSourceBaseline, validDiaryItems } from './diary-increments.mjs';

export const BUBBLE_EDITS_FILE = 'bubble-edits.json';
const fields = ['work', 'results', 'blockers', 'next_steps'];
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const exact = (value, keys) => object(value) && Object.keys(value).sort().join(',') === [...keys].sort().join(',');
const fail = code => Object.assign(new Error(code), { code });
const validProject = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,127}$/i.test(value);
const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const text = (value, limit) => typeof value === 'string' && value.length <= limit && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);
const key = row => row.project_id + '/' + row.date;
const values = row => ({ summary: row.summary, ...Object.fromEntries(fields.map(field => [field, row[field]])), ...(row.items ? { items: structuredClone(row.items), summary_user_modified: row.summary_user_modified } : {}) });
const sourceBaseline = Symbol('source-baseline');

function validValues(row) {
  return text(row.summary, 12000) && fields.every(field => Array.isArray(row[field]) && row[field].length <= (row.items ? 400 : 100) && row[field].every(item => text(item, row.items ? 12000 : 4000))) && (!Object.hasOwn(row, 'items') || validDiaryItems(row.items) && typeof row.summary_user_modified === 'boolean') && Buffer.byteLength(JSON.stringify(values(row))) <= 128 * 1024;
}

function validItemInput(items) {
  return Array.isArray(items) && items.length <= 400 && items.every(item => object(item)
    && exact(item, ['text', 'source_members', ...(Object.hasOwn(item, 'id') ? ['id'] : [])])
    && text(item.text, 12000) && Array.isArray(item.source_members) && item.source_members.length <= 1000
    && (item.id == null || item.id === '' || validProject(item.id)));
}

/** Manual display corrections are separate from source facts and model receipts. */
export function validateBubbleEditsDocument(document) {
  if (!exact(document, ['schema_version', 'edits']) || document.schema_version !== 1 || !Array.isArray(document.edits) || document.edits.length > 100000 || Buffer.byteLength(JSON.stringify(document)) > 16 * 1024 * 1024) throw fail('BUBBLE_EDITS_INVALID');
  const seen = new Set();
  for (const row of document.edits) {
    const maintained = Object.hasOwn(row || {}, 'maintenance');
    const anchored = Object.hasOwn(row || {}, 'source_baseline');
    if (!exact(row, ['project_id', 'date', 'summary', ...fields, 'version', ...(row.items ? ['items', 'summary_user_modified'] : []), ...(maintained ? ['maintenance'] : []), ...(anchored ? ['source_baseline'] : [])]) || !validProject(row.project_id) || !validDate(row.date) || !validValues(row) || !validChangeStamp(row.version) || maintained && !validUserMaintenance(row.maintenance, 'edit', ['content']) || anchored && !validSourceBaseline(row.source_baseline) || seen.has(key(row))) throw fail('BUBBLE_EDITS_INVALID');
    seen.add(key(row));
  }
  return document;
}

/** Per bubble change stamps retain independent edits during a Git retry. */
export function mergeBubbleEditsDocuments(first, second) {
  const selected = new Map();
  for (const document of [first, second]) if (document) {
    validateBubbleEditsDocument(document);
    for (const row of document.edits) {
      const previous = selected.get(key(row));
      if (!previous || compareChangeStamps(row.version, previous.version) > 0 || compareChangeStamps(row.version, previous.version) === 0 && (Boolean(row.maintenance) !== Boolean(previous.maintenance) ? Boolean(row.maintenance) : Boolean(row.source_baseline) !== Boolean(previous.source_baseline) ? Boolean(row.source_baseline) : hash(row) > hash(previous))) selected.set(key(row), row);
    }
  }
  return { schema_version: 1, edits: [...selected.values()].sort((a, b) => key(a).localeCompare(key(b))).map(row => structuredClone(row)) };
}

export async function readBubbleEditsDocument(config, root = config.writerDataRoot || config.dataRoot) {
  const selected = { ...config, dataRoot: root };
  const files = [...new Set([userDataPath(selected, BUBBLE_EDITS_FILE), path.join(userDataRoot(selected), BUBBLE_EDITS_FILE)])];
  let merged = null;
  for (const candidate of files) {
    const file = await assertUserDataPath(config, candidate);
    const info = await fs.stat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (!info) continue;
    if (!info.isFile() || info.size > 16 * 1024 * 1024) throw fail('BUBBLE_EDITS_INVALID');
    let document;
    try { document = JSON.parse(await fs.readFile(file, 'utf8')); }
    catch { throw fail('BUBBLE_EDITS_INVALID'); }
    merged = mergeBubbleEditsDocuments(merged, validateBubbleEditsDocument(document));
  }
  return merged;
}

/** Resolve only verified unambiguous aliases supplied by the timeline catalog. */
export function applyBubbleEdits(document, days, aliases = new Map(), options = {}) {
  if (!document?.edits.length) return days;
  const selected = new Map();
  for (const row of document.edits) {
    const id = aliases.get(row.project_id) || row.project_id, target = id + '/' + row.date, previous = selected.get(target);
    if (!previous || compareChangeStamps(row.version, previous.version) > 0 || compareChangeStamps(row.version, previous.version) === 0 && hash(row) > hash(previous)) selected.set(target, row);
  }
  return days.map(day => {
    const changes = [];
    const projects = day.projects.map(project => {
      const edit = selected.get(project.project_id + '/' + day.date);
      if (!edit || project.manual_version && compareChangeStamps(edit.version, project.manual_version) <= 0) return project;
      changes.push([project.project_id, edit.version]);
      return { ...applyHumanContent(project, { ...edit, project_id: project.project_id }, { ...options, aliases }), edited: true, edit_version: { ...edit.version } };
    });
    return changes.length ? { ...day, projects, content_revision: hash({ published: day.content_revision, edits: changes }) } : day;
  });
}

async function effectiveBubble(config, projectId, date) {
  if (!validProject(projectId) || !validDate(date)) throw fail('BUBBLE_EDIT_INVALID');
  // Dynamic import keeps the document/sync layer independent of timeline loading.
  const { readTimelineDay, readProjectCatalog } = await import('./timeline.mjs');
  const day = await readTimelineDay(config, date);
  if (!day) throw fail('BUBBLE_NOT_FOUND');
  let project = day.projects.find(row => row.project_id === projectId);
  if (!project) {
    const catalog = await readProjectCatalog(config), canonical = catalog.aliases[projectId];
    if (canonical) project = day.projects.find(row => row.project_id === canonical);
  }
  if (!project) throw fail('BUBBLE_NOT_FOUND');
  const content = { summary: project.brief || '', ...Object.fromEntries(fields.map(field => [field, project[field] || []])), items: diaryItems(project), summary_user_modified: project.summary_user_modified ?? Boolean(project.edited || project.manual) };
  const result = { project_id: project.project_id, project_name: project.project_name, date, revision: hash({ project: project.project_id, date, content_revision: day.content_revision, content }), viewOnly: Boolean(config.viewer || config.localOnly || config.readOnly), ...content, source_labels: project.source_labels || {}, edited: Boolean(project.edited), ...(project.manual_version ? { manual_version: project.manual_version } : {}) };
  const entries = project.sourceEntries || [{ ...project, source_id: config.sourceId }];
  Object.defineProperty(result, sourceBaseline, { value: captureSourceBaseline(entries) });
  return result;
}

export const readBubbleEdit = effectiveBubble;

export async function saveBubbleEdit(config, input) {
  if (config.viewer || config.localOnly || config.readOnly) throw fail('VIEW_ONLY');
  const modern = Object.hasOwn(input || {}, 'items');
  if (!exact(input, ['project_id', 'date', 'revision', 'summary', ...(modern ? ['items'] : fields)])
    || !validProject(input.project_id) || !validDate(input.date) || !/^[0-9a-f]{64}$/.test(input.revision || '')
    || !text(input.summary, 12000) || (modern ? !validItemInput(input.items) || Buffer.byteLength(JSON.stringify(input)) > 128 * 1024 : !validValues(input))) throw fail('BUBBLE_EDIT_INVALID');
  return withUserDataLock(config, async () => {
    const current = await effectiveBubble(config, input.project_id, input.date);
    if (current.revision !== input.revision) throw fail('BUBBLE_EDIT_CONFLICT');
    let content = values(input);
    if (modern) {
      const existing = new Map(current.items.map(item => [item.id, item])), seen = new Set();
      const items = input.items.map(item => {
        const prior = item.id ? existing.get(item.id) : null;
        if (item.id && (!prior || seen.has(item.id)) || !prior && item.source_members.length || prior && JSON.stringify(item.source_members) !== JSON.stringify(prior.source_members)) throw fail('BUBBLE_EDIT_INVALID');
        const id = prior?.id || 'user-' + randomUUID();
        seen.add(id);
        return { id, text: item.text, source_members: prior ? [...prior.source_members] : [], user_modified: !prior || prior.user_modified || item.text !== prior.text };
      });
      content = { summary: input.summary, work: items.map(item => item.text), results: [], blockers: [], next_steps: [], items, summary_user_modified: current.summary_user_modified || input.summary !== current.summary };
      if (!validValues(content)) throw fail('BUBBLE_EDIT_INVALID');
    }
    const document = await readBubbleEditsDocument(config) || { schema_version: 1, edits: [] };
    const { readManualRecordsDocument, recordUndoState, readRecordUndoState } = await import('./manual-records.mjs');
    const manual = await readManualRecordsDocument(config);
    const row = { project_id: current.project_id, date: input.date, ...structuredClone(content), source_baseline: current[sourceBaseline], version: newChangeStamp(config, [...document.edits.map(edit => edit.version), ...(current.manual_version ? [current.manual_version] : [])]), maintenance: userMaintenance('edit', ['content']) };
    const next = mergeBubbleEditsDocuments(document, { schema_version: 1, edits: [row] });
    validateBubbleEditsDocument(next);
    const previousBefore = await captureUserUndoStates(config, ['project:' + current.project_id]);
    await atomicJson(await assertUserDataPath(config, userDataPath({ ...config, dataRoot: config.writerDataRoot || config.dataRoot }, BUBBLE_EDITS_FILE)), next);
    const previousAfter = await captureUserUndoStates(config, ['project:' + current.project_id], previousBefore);
    const projectId = current.project_id, date = input.date, original = structuredClone(values(current));
    const undo_token = registerUserUndo(config, {
      kind: 'bubble-edit',
      previousStates: Object.fromEntries(Object.entries(previousBefore).map(([token, before]) => [token, { before, after: previousAfter[token] }])),
      before: recordUndoState(manual, document, projectId, date),
      after: recordUndoState(manual, next, projectId, date),
      read: cfg => readRecordUndoState(cfg, projectId, date),
      restore: async cfg => {
        const saved = await readBubbleEditsDocument(cfg) || { schema_version: 1, edits: [] };
        const savedManual = await readManualRecordsDocument(cfg);
        const version = newChangeStamp(cfg, [...saved.edits.map(edit => edit.version), ...Object.values(savedManual || {}).filter(Array.isArray).flatMap(rows => rows.map(row => row.version))]);
        const restored = { project_id: projectId, date, ...original, source_baseline: current[sourceBaseline], version, maintenance: userMaintenance('edit', ['content']) };
        await atomicJson(await assertUserDataPath(cfg, userDataPath({ ...cfg, dataRoot: cfg.writerDataRoot || cfg.dataRoot }, BUBBLE_EDITS_FILE)), mergeBubbleEditsDocuments(saved, { schema_version: 1, edits: [restored] }));
        return { project_id: projectId, date };
      },
    });
    return { ...await effectiveBubble(config, current.project_id, input.date), undo_token };
  });
}

export async function annotateBubbleMaintenance(config) {
  if (config.viewer || config.localOnly || config.readOnly) throw fail('VIEW_ONLY');
  return withUserDataLock(config, async () => {
    const document = await readBubbleEditsDocument(config);
    if (!document) return { changed: false, records: 0 };
    const next = structuredClone(document);
    let records = 0;
    for (const row of next.edits) {
      let changed = false;
      if (!row.maintenance) { row.maintenance = userMaintenance('edit', ['content']); changed = true; }
      if (!Object.hasOwn(row, 'source_baseline')) { row.source_baseline = await recoverSourceBaseline(config, row); changed = true; }
      if (changed) records++;
    }
    if (records) {
      validateBubbleEditsDocument(next);
      await atomicJson(await assertUserDataPath(config, userDataPath({ ...config, dataRoot: config.writerDataRoot || config.dataRoot }, BUBBLE_EDITS_FILE)), next);
    }
    return { changed: Boolean(records), records };
  });
}
