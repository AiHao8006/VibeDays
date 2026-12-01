import { userDataPath, userDataRoot } from './data-layout.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, hash } from './common.mjs';
import { assertUserDataPath, compareChangeStamps, newChangeStamp, validChangeStamp, withUserDataLock } from './preferences.mjs';
import { DEFAULT_PROJECT_ICON, effectiveProjectIconAssignments, isProjectIcon } from '../shared/project-icon-model.js';
import { projectColorMembers as membersOf } from '../shared/project-color-model.js';

export const PROJECT_ICONS_FILE = 'project-icons.json';
export const emptyProjectIconsDocument = () => ({ schema_version: 1, assignments: [] });
const fail = code => Object.assign(new Error(code), { code, category: 'validation' });
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const exact = (value, keys) => object(value) && Object.keys(value).sort().join(',') === [...keys].sort().join(',');
const validProject = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,127}$/i.test(value);
const validMembers = value => Array.isArray(value) && value.length <= 100000 && new Set(value).size === value.length && value.every(member => typeof member === 'string' && /^[a-z0-9][a-z0-9-]{0,79}\/[a-z0-9][a-z0-9_-]{0,127}$/i.test(member));
// Human ownership beats automatic suggestions even when two devices race.
const userOwned = row => row.origin === 'user' || row.manual;
const newer = (row, old) => !old || userOwned(row) && !userOwned(old) || userOwned(row) === userOwned(old) && (compareChangeStamps(row.version, old.version) > 0 || compareChangeStamps(row.version, old.version) === 0 && hash(row) > hash(old));

export function validateProjectIconsDocument(document) {
  if (!exact(document, ['schema_version', 'assignments']) || document.schema_version !== 1 || !Array.isArray(document.assignments) || document.assignments.length > 100000 || Buffer.byteLength(JSON.stringify(document)) > 16 * 1024 * 1024) throw fail('PROJECT_ICONS_INVALID');
  const ids = new Set();
  for (const row of document.assignments) {
    if (!exact(row, ['project_id', 'icon', 'manual', 'version', ...(Object.hasOwn(row || {}, 'origin') ? ['origin'] : []), ...(Object.hasOwn(row || {}, 'members') ? ['members'] : [])]) || !validProject(row.project_id) || row.icon !== null && !isProjectIcon(row.icon) || typeof row.manual !== 'boolean' || row.manual && !row.icon || row.origin !== undefined && !['user', 'model'].includes(row.origin) || !validChangeStamp(row.version) || row.members !== undefined && !validMembers(row.members) || ids.has(row.project_id)) throw fail('PROJECT_ICONS_INVALID');
    ids.add(row.project_id);
  }
  return document;
}

export function mergeProjectIconsDocuments(first, second) {
  if (!first && !second) return null;
  const rows = new Map();
  for (const document of [first, second]) if (document) {
    validateProjectIconsDocument(document);
    for (const row of document.assignments) if (newer(row, rows.get(row.project_id))) rows.set(row.project_id, row);
  }
  return validateProjectIconsDocument({ schema_version: 1, assignments: [...rows.values()].sort((a, b) => a.project_id.localeCompare(b.project_id)).map(row => structuredClone(row)) });
}

export async function readProjectIconsDocument(config, root = config.writerDataRoot || config.dataRoot) {
  root = userDataRoot({ ...config, dataRoot: root });
  const file = await assertUserDataPath(config, path.join(root, PROJECT_ICONS_FILE));
  const info = await fs.stat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!info) return null;
  if (!info.isFile() || info.size > 16 * 1024 * 1024) throw fail('PROJECT_ICONS_INVALID');
  let document;
  try { document = JSON.parse(await fs.readFile(file, 'utf8')); } catch { throw fail('PROJECT_ICONS_INVALID'); }
  return validateProjectIconsDocument(document);
}

export async function readProjectIcons(config, catalog = null) {
  catalog ||= await (await import('./timeline.mjs')).readProjectCatalog(config);
  const document = await readProjectIconsDocument(config) || emptyProjectIconsDocument();
  const assignments = effectiveProjectIconAssignments(document, catalog.projects, catalog.aliases);
  const projects = catalog.projects.map(project => {
    const row = assignments.get(project.id);
    return { ...project, icon: row?.icon || DEFAULT_PROJECT_ICON, assigned: Boolean(row?.icon), manual: Boolean(row?.manual) };
  });
  return { revision: hash({ document, projects: projects.map(project => [project.id, membersOf(project)]).sort(([a], [b]) => a.localeCompare(b)), aliases: catalog.aliases }), projects, aliases: catalog.aliases, viewOnly: Boolean(config.viewer || config.localOnly || config.readOnly), document };
}

export const projectIconFingerprints = (document, targets) => Object.fromEntries(targets.map(target => {
  const row = document?.assignments.find(row => row.project_id === target.slice('project-icons/assignment/'.length));
  return [target, row ? hash(row) : null];
}));

/** Caller owns the shared lock; restored tombstones never trigger reallocation. */
export async function restoreProjectIconTargets(config, previous, targets, current = null) {
  current ||= await readProjectIconsDocument(config) || emptyProjectIconsDocument();
  const next = structuredClone(current), old = new Map(previous.assignments.map(row => [row.project_id, row]));
  const version = newChangeStamp(config, [...current.assignments, ...previous.assignments].map(row => row.version));
  for (const target of targets) {
    const project_id = target.slice('project-icons/assignment/'.length), row = { ...(old.get(project_id) || { project_id, icon: null, manual: false }), origin: 'user', version };
    const index = next.assignments.findIndex(item => item.project_id === project_id);
    if (index < 0) next.assignments.push(row); else next.assignments[index] = row;
  }
  next.assignments.sort((a, b) => a.project_id.localeCompare(b.project_id));
  await writeProjectIconsDocument(config, next);
  return next;
}

export async function writeProjectIconsDocument(config, document) {
  validateProjectIconsDocument(document);
  await atomicJson(await assertUserDataPath(config, userDataPath({ ...config, dataRoot: config.writerDataRoot || config.dataRoot }, PROJECT_ICONS_FILE)), document);
}

export async function saveProjectIcons(config, input, { locked = false, registerUndo = true, catalog = null } = {}) {
  if (config.viewer || config.localOnly || config.readOnly) throw fail('VIEW_ONLY');
  const keys = { 'set-manual': ['project_id', 'icon'], apply: ['changes'] };
  if (!Object.hasOwn(keys, input?.action) || !exact(input, ['action', 'revision', ...keys[input.action]]) || !/^[a-f0-9]{64}$/.test(input.revision || '')) throw fail('PROJECT_ICONS_INVALID');
  const changes = input.action === 'apply' ? input.changes : [{ project_id: input.project_id, icon: input.icon }];
  if (!Array.isArray(changes) || changes.length > 100000 || changes.some(row => !exact(row, ['project_id', 'icon']) || !validProject(row.project_id) || row.icon !== null && !isProjectIcon(row.icon)) || input.action === 'set-manual' && input.icon === null) throw fail('PROJECT_ICONS_INVALID');
  const commit = async () => {
    const current = await readProjectIcons(config, catalog);
    if (current.revision !== input.revision) throw fail('PROJECT_ICONS_CONFLICT');
    const next = structuredClone(current.document), inverse = structuredClone(current.document), seen = new Set();
    const version = newChangeStamp(config, next.assignments.map(row => row.version));
    for (const change of changes) {
      const id = current.projects.some(project => project.id === change.project_id) ? change.project_id : current.aliases[change.project_id];
      const project = current.projects.find(project => project.id === id);
      if (!project) throw fail('PROJECT_NOT_FOUND');
      if (seen.has(id)) throw fail('PROJECT_ICONS_INVALID');
      seen.add(id);
      const manual = change.icon !== null;
      if (project.manual === manual && (!manual || project.icon === change.icon)) continue;
      // Releasing a pin keeps its drawing, just like existing system assignments.
      // The user stamp prevents a stale fixed choice from returning after sync.
      const members = membersOf(project), row = { project_id: id, icon: manual ? change.icon : project.icon, manual, origin: 'user', ...(members.length ? { members } : {}), version };
      const index = next.assignments.findIndex(row => row.project_id === id);
      if (index < 0) next.assignments.push(row); else next.assignments[index] = row;
      // Undo an inherited pin at its current identity, preserving its ownership.
      const original = { ...row, icon: project.assigned ? project.icon : null, manual: project.manual };
      const inverseIndex = inverse.assignments.findIndex(row => row.project_id === id);
      if (inverseIndex < 0) inverse.assignments.push(original); else inverse.assignments[inverseIndex] = original;
    }
    next.assignments.sort((a, b) => a.project_id.localeCompare(b.project_id));
    const targets = [...new Set([...current.document.assignments, ...next.assignments].map(row => 'project-icons/assignment/' + row.project_id))].filter(target => projectIconFingerprints(current.document, [target])[target] !== projectIconFingerprints(next, [target])[target]);
    if (targets.length) await writeProjectIconsDocument(config, next);
    const saved = await readProjectIcons(config, current);
    let undo_token;
    if (targets.length && registerUndo) {
      const { registerUserUndo } = await import('./user-undo.mjs');
      undo_token = registerUserUndo(config, { kind: 'project-icons', before: projectIconFingerprints(current.document, targets), after: projectIconFingerprints(next, targets), read: async config => projectIconFingerprints(await readProjectIconsDocument(config), targets), restore: async config => { await restoreProjectIconTargets(config, inverse, targets); return readProjectIcons(config); } });
    }
    return { ...saved, previous: current.document, inverse, ...(undo_token ? { undo_token } : {}) };
  };
  return locked ? commit() : withUserDataLock(config, commit);
}
