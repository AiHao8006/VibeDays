import { userDataPath, userDataRoot } from './data-layout.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, hash } from './common.mjs';
import { assertUserDataPath, compareChangeStamps, newChangeStamp, validChangeStamp, withUserDataLock } from './preferences.mjs';
import { allocateProjectColors, effectiveProjectColorAssignments, projectColorMembers as membersOf } from '../shared/project-color-model.js';
export { allocateProjectColors, effectiveProjectColorAssignments } from '../shared/project-color-model.js';

export const PROJECT_COLORS_FILE = 'project-colors.json';
const empty = () => ({ schema_version: 1, assignments: [], seed: null });
const fail = code => Object.assign(new Error(code), { code });
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const exact = (value, keys) => object(value) && Object.keys(value).sort().join(',') === [...keys].sort().join(',');
const validProject = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,127}$/i.test(value);
const validColor = value => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
const validMembers = value => Array.isArray(value) && value.length <= 100000 && new Set(value).size === value.length && value.every(member => typeof member === 'string' && /^[a-z0-9][a-z0-9-]{0,79}\/[a-z0-9][a-z0-9_-]{0,127}$/i.test(member));
const newer = (row, previous) => !previous || compareChangeStamps(row.version, previous.version) > 0 || compareChangeStamps(row.version, previous.version) === 0 && hash(row) > hash(previous);

/** A null color is an automatic-assignment tombstone, retained across sync. */
export function validateProjectColorsDocument(document) {
  if (!exact(document, ['schema_version', 'assignments', 'seed']) || document.schema_version !== 1 || !Array.isArray(document.assignments) || document.assignments.length > 100000 || Buffer.byteLength(JSON.stringify(document)) > 16 * 1024 * 1024) throw fail('PROJECT_COLORS_INVALID');
  if (document.seed !== null && (!exact(document.seed, ['value', 'version']) || !Number.isSafeInteger(document.seed.value) || document.seed.value < 0 || !validChangeStamp(document.seed.version))) throw fail('PROJECT_COLORS_INVALID');
  const ids = new Set();
  for (const row of document.assignments) {
    if (!exact(row, ['project_id', 'color', 'version', ...(Object.hasOwn(row || {}, 'members') ? ['members'] : [])]) || !validProject(row.project_id) || row.color !== null && !validColor(row.color) || !validChangeStamp(row.version) || row.members !== undefined && !validMembers(row.members) || ids.has(row.project_id)) throw fail('PROJECT_COLORS_INVALID');
    ids.add(row.project_id);
  }
  return document;
}

export function mergeProjectColorsDocuments(first, second) {
  if (!first && !second) return null;
  const result = empty(), rows = new Map();
  for (const document of [first, second]) if (document) {
    validateProjectColorsDocument(document);
    if (document.seed && newer(document.seed, result.seed)) result.seed = structuredClone(document.seed);
    for (const row of document.assignments) if (newer(row, rows.get(row.project_id))) rows.set(row.project_id, row);
  }
  result.assignments = [...rows.values()].sort((a, b) => a.project_id.localeCompare(b.project_id)).map(row => ({ ...structuredClone(row), color: row.color?.toLowerCase() || null }));
  return validateProjectColorsDocument(result);
}

export async function readProjectColorsDocument(config, root = config.writerDataRoot || config.dataRoot) {
  root = userDataRoot({ ...config, dataRoot: root });
  const file = await assertUserDataPath(config, path.join(root, PROJECT_COLORS_FILE));
  const info = await fs.stat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!info) return null;
  if (!info.isFile() || info.size > 16 * 1024 * 1024) throw fail('PROJECT_COLORS_INVALID');
  let document;
  try { document = JSON.parse(await fs.readFile(file, 'utf8')); } catch { throw fail('PROJECT_COLORS_INVALID'); }
  return validateProjectColorsDocument(document);
}

export function projectColorsSemantic(document) {
  if (document) validateProjectColorsDocument(document);
  return { seed: document?.seed?.value || 0, assignments: (document?.assignments || []).filter(row => row.color !== null).map(row => ({ project_id: row.project_id, color: row.color.toLowerCase(), ...(row.members?.length ? { members: [...row.members].sort() } : {}) })).sort((a, b) => a.project_id.localeCompare(b.project_id)) };
}

export async function readProjectColors(config) {
  const { readProjectCatalog } = await import('./timeline.mjs');
  const [catalog, saved] = await Promise.all([readProjectCatalog(config), readProjectColorsDocument(config)]);
  return projectColorState(config, catalog, saved || empty());
}

function projectColorState(config, catalog, document) {
  const assignments = effectiveProjectColorAssignments(document, catalog.projects, catalog.aliases), colors = allocateProjectColors(catalog.projects, document, catalog.aliases);
  const projects = catalog.projects.map(project => ({ ...project, color: colors.get(project.id), manual: Boolean(assignments.get(project.id)?.color) }));
  return { revision: hash({ document, projects: projects.map(project => [project.id, membersOf(project), project.color]).sort(([a], [b]) => a.localeCompare(b)), aliases: catalog.aliases }), projects, aliases: catalog.aliases, viewOnly: Boolean(config.viewer || config.localOnly || config.readOnly), document };
}

/** Caller holds the shared lock. Fresh stamps make undo survive later sync. */
export async function restoreProjectColorsDocument(config, previous) {
  validateProjectColorsDocument(previous);
  const current = await readProjectColorsDocument(config) || empty();
  const targets = [...new Set([...current.assignments.map(row => row.project_id), ...previous.assignments.map(row => row.project_id)])].map(id => 'project-colors/assignment/' + id);
  targets.push('project-colors/seed');
  return restoreTargets(config, previous, targets, current);
}

export const projectColorFingerprints = (document, targets) => Object.fromEntries(targets.map(target => {
  const row = target === 'project-colors/seed' ? document?.seed : document?.assignments.find(row => row.project_id === target.slice('project-colors/assignment/'.length));
  return [target, row ? hash(row) : null];
}));
const fingerprints = projectColorFingerprints;

export async function restoreProjectColorTargets(config, previous, targets, current = null) {
  current ||= await readProjectColorsDocument(config) || empty();
  const next = structuredClone(current);
  const version = newChangeStamp(config, [...current.assignments.map(row => row.version), ...(current.seed ? [current.seed.version] : []), ...previous.assignments.map(row => row.version), ...(previous.seed ? [previous.seed.version] : [])]);
  const old = new Map(previous.assignments.map(row => [row.project_id, row]));
  for (const target of targets) {
    if (target === 'project-colors/seed') { next.seed = { value: previous.seed?.value || 0, version }; continue; }
    const project_id = target.slice('project-colors/assignment/'.length), row = { ...(old.get(project_id) || { project_id, color: null }), version };
    const index = next.assignments.findIndex(item => item.project_id === project_id);
    if (index < 0) next.assignments.push(row); else next.assignments[index] = row;
  }
  next.assignments.sort((a, b) => a.project_id.localeCompare(b.project_id));
  validateProjectColorsDocument(next);
  await atomicJson(await assertUserDataPath(config, userDataPath({ ...config, dataRoot: config.writerDataRoot || config.dataRoot }, PROJECT_COLORS_FILE)), next);
  return next;
}
const restoreTargets = restoreProjectColorTargets;

export async function saveProjectColors(config, input, { locked = false, registerUndo = true } = {}) {
  if (config.viewer || config.localOnly || config.readOnly) throw fail('VIEW_ONLY');
  const keys = { 'set-manual': ['project_id', 'color'], 'set-auto': ['project_id'], reassign: [], reset: [], restore: ['document'], apply: ['changes', 'seed'] };
  if (!Object.hasOwn(keys, input?.action) || !exact(input, ['action', 'revision', ...keys[input.action]]) || !/^[a-f0-9]{64}$/.test(input.revision || '') || input.project_id !== undefined && !validProject(input.project_id) || input.action === 'set-manual' && !validColor(input.color)) throw fail('PROJECT_COLORS_INVALID');
  if (input.action === 'restore') validateProjectColorsDocument(input.document);
  if (input.action === 'apply' && (!Number.isSafeInteger(input.seed) || input.seed < 0 || !Array.isArray(input.changes) || input.changes.length > 100000 || input.changes.some(row => !exact(row, ['project_id', 'color']) || !validProject(row.project_id) || row.color !== null && !validColor(row.color)))) throw fail('PROJECT_COLORS_INVALID');
  const commit = async () => {
    const current = await readProjectColors(config);
    if (current.revision !== input.revision) throw fail('PROJECT_COLORS_CONFLICT');
    const previous = structuredClone(current.document), next = structuredClone(previous);
    if (input.action === 'apply') {
      const projects = new Map(current.projects.map(project => [project.id, project])), seen = new Set(), changes = [];
      // Validate the complete batch before creating stamps or touching the file.
      // Two aliases for one current project are still one ambiguous batch target.
      for (const change of input.changes) {
        const id = projects.has(change.project_id) ? change.project_id : Object.hasOwn(current.aliases, change.project_id) ? current.aliases[change.project_id] : change.project_id;
        const project = projects.get(id);
        if (!project) throw fail('PROJECT_NOT_FOUND');
        if (seen.has(id)) throw fail('PROJECT_COLORS_INVALID');
        seen.add(id);
        const color = change.color?.toLowerCase() || null;
        if (color !== (project.manual ? project.color : null)) changes.push({ project, color });
      }
      const seedChanged = input.seed !== (previous.seed?.value || 0);
      if (!changes.length && !seedChanged) return { ...current, previous };
      const version = newChangeStamp(config, [...previous.assignments.map(row => row.version), ...(previous.seed ? [previous.seed.version] : [])]);
      const inverse = structuredClone(previous);
      for (const { project, color } of changes) {
        const members = membersOf(project), row = { project_id: project.id, color, ...(members.length ? { members } : {}), version };
        const index = next.assignments.findIndex(item => item.project_id === project.id);
        if (index < 0) next.assignments.push(row); else next.assignments[index] = row;
        // An inherited pin may live under an older ID. Undo must restore its
        // effective color, rather than let a fresh absent-row tombstone hide it.
        const original = { ...row, color: project.manual ? project.color : null };
        const inverseIndex = inverse.assignments.findIndex(item => item.project_id === project.id);
        if (inverseIndex < 0) inverse.assignments.push(original); else inverse.assignments[inverseIndex] = original;
      }
      if (seedChanged) next.seed = { value: input.seed, version };
      next.assignments.sort((a, b) => a.project_id.localeCompare(b.project_id));
      validateProjectColorsDocument(next);
      await atomicJson(await assertUserDataPath(config, userDataPath({ ...config, dataRoot: config.writerDataRoot || config.dataRoot }, PROJECT_COLORS_FILE)), next);
      // The validated catalog remains the same snapshot used for the revision
      // check; do not scan the entire diary again to render this write receipt.
      return colorSaveReceipt(config, previous, projectColorState(config, current, next), inverse, registerUndo);
    }
    const version = newChangeStamp(config, [...next.assignments.map(row => row.version), ...(next.seed ? [next.seed.version] : [])]);
    if (input.action === 'restore') await restoreProjectColorsDocument(config, input.document);
    else {
      if (input.action.startsWith('set-')) {
        const id = Object.hasOwn(current.aliases, input.project_id) ? current.aliases[input.project_id] : input.project_id, project = current.projects.find(row => row.id === id);
        if (!project) throw fail('PROJECT_NOT_FOUND');
        const members = membersOf(project), row = { project_id: id, color: input.action === 'set-manual' ? input.color.toLowerCase() : null, ...(members.length ? { members } : {}), version };
        const index = next.assignments.findIndex(item => item.project_id === id);
        if (index < 0) next.assignments.push(row); else next.assignments[index] = row;
      }
      if (input.action === 'reset') next.assignments = next.assignments.map(row => ({ ...row, color: null, version }));
      if (input.action === 'reassign' || input.action === 'reset') next.seed = { value: ((next.seed?.value || 0) + 1) % Number.MAX_SAFE_INTEGER, version };
      next.assignments.sort((a, b) => a.project_id.localeCompare(b.project_id));
      validateProjectColorsDocument(next);
      await atomicJson(await assertUserDataPath(config, userDataPath({ ...config, dataRoot: config.writerDataRoot || config.dataRoot }, PROJECT_COLORS_FILE)), next);
    }
    return colorSaveReceipt(config, previous, await readProjectColors(config), previous, registerUndo);
  };
  return locked ? commit() : withUserDataLock(config, commit);
}

async function colorSaveReceipt(config, previous, saved, inverse = previous, registerUndo = true) {
  const allTargets = [...new Set([...previous.assignments, ...saved.document.assignments].map(row => 'project-colors/assignment/' + row.project_id)), 'project-colors/seed'];
  const before = fingerprints(previous, allTargets), after = fingerprints(saved.document, allTargets);
  const targets = allTargets.filter(key => before[key] !== after[key]);
  let undo_token;
  if (targets.length && registerUndo) {
    const { registerUserUndo } = await import('./user-undo.mjs');
    undo_token = registerUserUndo(config, { kind: 'project-colors', before: fingerprints(previous, targets), after: fingerprints(saved.document, targets), read: async config => fingerprints(await readProjectColorsDocument(config), targets), restore: async config => { await restoreTargets(config, inverse, targets); return readProjectColors(config); } });
  }
  return { ...saved, previous, ...(!registerUndo ? { inverse } : {}), ...(undo_token ? { undo_token } : {}) };
}
