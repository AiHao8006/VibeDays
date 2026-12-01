import { userDataPath, userDataRoot } from './data-layout.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, hash } from './common.mjs';
import { assertUserDataPath, compareChangeStamps, newChangeStamp, validChangeStamp, withUserDataLock } from './preferences.mjs';
import { registerUserUndo } from './user-undo.mjs';

export const PROJECT_SEPARATIONS_FILE = 'project-separations.json';
const fail = code => Object.assign(new Error(code), { code });
const validSourceId = id => typeof id === 'string' && /^[a-z0-9][a-z0-9-]{0,79}$/.test(id);
const validProjectId = id => typeof id === 'string' && /^[a-z0-9][a-z0-9_-]{0,127}$/i.test(id);
const validMember = value => typeof value === 'string' && value.split('/').length === 2 && validSourceId(value.split('/')[0]) && validProjectId(value.split('/')[1]);
const maxBytes = 16 * 1024 * 1024;

export function detachedProjectId(member) {
  const [sourceId, projectId] = member.split('/');
  return 'project-' + hash(`source:${sourceId}/project:${projectId}`).slice(0, 24);
}

export function activeProjectSeparationRows(document) {
  return new Map((document?.separations || []).filter(row => !row.restored).map(row => [row.member_key, row]));
}

export function newProjectGroupingStamp(config, mergeDocument, separationDocument) {
  let latest;
  for (const rows of [mergeDocument?.merges || [], separationDocument?.separations || []]) {
    for (const { version } of rows) if (compareChangeStamps(version, latest) > 0) latest = version;
  }
  return newChangeStamp(config, latest ? [latest] : []);
}

export function validateProjectSeparationsDocument(document) {
  if (!document || Object.keys(document).sort().join(',') !== 'schema_version,separations' || document.schema_version !== 1 || !Array.isArray(document.separations) || document.separations.length > 100000 || Buffer.byteLength(JSON.stringify(document)) > maxBytes) throw fail('PROJECT_SEPARATIONS_INVALID');
  const seen = new Set();
  for (const row of document.separations) {
    if (Object.keys(row || {}).sort().join(',') !== 'detached_project_id,detached_version,member_key,project_id,remaining_members,restored,version' || !validProjectId(row.project_id) || !/^project-[a-f0-9]{24}$/.test(row.detached_project_id) || row.project_id === row.detached_project_id || !validMember(row.member_key) || seen.has(row.member_key) || !Array.isArray(row.remaining_members) || !row.remaining_members.length || row.remaining_members.length > 100000 || new Set(row.remaining_members).size !== row.remaining_members.length || !row.remaining_members.every(validMember) || row.remaining_members.includes(row.member_key) || typeof row.restored !== 'boolean' || !validChangeStamp(row.version) || !validChangeStamp(row.detached_version) || compareChangeStamps(row.detached_version, row.version) > 0) throw fail('PROJECT_SEPARATIONS_INVALID');
    seen.add(row.member_key);
  }
  return document;
}

export function mergeProjectSeparationsDocuments(first, second) {
  const selected = new Map();
  for (const document of [first, second]) if (document) {
    for (const row of validateProjectSeparationsDocument(document).separations) {
      const prior = selected.get(row.member_key), order = compareChangeStamps(row.version, prior?.version);
      if (order > 0 || order === 0 && hash(row) > hash(prior)) selected.set(row.member_key, row);
    }
  }
  return validateProjectSeparationsDocument({ schema_version: 1, separations: [...selected.values()].sort((a, b) => a.member_key.localeCompare(b.member_key)).map(row => structuredClone(row)) });
}

export async function readProjectSeparationsDocument(config, root = config.writerDataRoot || config.dataRoot) {
  root = userDataRoot({ ...config, dataRoot: root });
  const file = await assertUserDataPath(config, path.join(root, PROJECT_SEPARATIONS_FILE));
  const stat = await fs.stat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!stat) return null;
  if (!stat.isFile() || stat.size > maxBytes) throw fail('PROJECT_SEPARATIONS_INVALID');
  let document;
  try { document = JSON.parse(await fs.readFile(file, 'utf8')); } catch { throw fail('PROJECT_SEPARATIONS_INVALID'); }
  return validateProjectSeparationsDocument(document);
}

function availableDetachedId(member, parent, occupied, previous) {
  let id = previous?.detached_project_id || detachedProjectId(member);
  for (let attempt = 0; occupied.has(id); attempt++) id = 'project-' + hash({ member, parent, attempt }).slice(0, 24);
  return id;
}

export async function saveProjectSeparation(config, input) {
  if (config.viewer || config.localOnly || config.readOnly) throw fail('VIEW_ONLY');
  if (!input || Object.keys(input).sort().join(',') !== 'action,project_id,revision,source_id,source_project_id' || input.action !== 'detach-project-source' || !validProjectId(input.project_id) || !validSourceId(input.source_id) || !validProjectId(input.source_project_id) || !/^[a-f0-9]{64}$/.test(input.revision || '')) throw fail('MANUAL_RECORDS_INVALID');
  return withUserDataLock(config, async () => {
    const { readManualRecords, readRecordUndoState } = await import('./manual-records.mjs');
    const { readProjectMergesDocument } = await import('./project-merges.mjs');
    const current = await readManualRecords(config);
    if (current.revision !== input.revision) throw fail('MANUAL_RECORDS_CONFLICT');
    const parent = current.projects.find(project => project.id === (current.aliases[input.project_id] || input.project_id));
    if (!parent) throw fail('PROJECT_NOT_FOUND');
    const member = input.source_id + '/' + input.source_project_id;
    const members = [...new Set((parent.original_projects || []).map(project => project.source_id + '/' + project.project_id))];
    if (members.length < 2 || !members.includes(member)) throw fail('PROJECT_NOT_FOUND');

    const [document, merges] = await Promise.all([readProjectSeparationsDocument(config), readProjectMergesDocument(config)]);
    const previous = document?.separations.find(row => row.member_key === member);
    const occupied = new Set(current.projects.map(project => project.id));
    // A fresh explicit re-merge must not replace the older merge edge. The
    // earlier edge is needed if the user later undoes this separation.
    for (const row of merges?.merges || []) if (!row.restored) occupied.add(row.project_id);
    for (const row of document?.separations || []) if (row.member_key !== member) occupied.add(row.detached_project_id);
    const detached = availableDetachedId(member, parent.id, occupied, previous);
    const version = newProjectGroupingStamp(config, merges, document);
    const row = { member_key: member, project_id: parent.id, detached_project_id: detached, remaining_members: members.filter(item => item !== member).sort(), restored: false, detached_version: version, version };
    const state = async () => ({ merges: hash(await readProjectMergesDocument(config)), separations: hash(await readProjectSeparationsDocument(config)), ...await readRecordUndoState(config, parent.id, null, true), ...await readRecordUndoState(config, detached, null, true) });
    const write = async (existing, change) => {
      const file = await assertUserDataPath(config, userDataPath({ ...config, dataRoot: config.writerDataRoot || config.dataRoot }, PROJECT_SEPARATIONS_FILE));
      await atomicJson(file, mergeProjectSeparationsDocuments(existing, { schema_version: 1, separations: [change] }));
    };
    const before = await state();
    await write(document, row);
    const undo_token = registerUserUndo(config, { kind: 'project-separation', before, after: await state(), read: state, restore: async () => {
      const saved = await readProjectSeparationsDocument(config);
      const inverse = { ...(previous || { ...row, restored: true }), version: newProjectGroupingStamp(config, await readProjectMergesDocument(config), saved) };
      await write(saved, inverse);
      return { project_id: parent.id, detached_project_id: detached };
    } });
    const updated = await readManualRecords(config);
    return { project_id: updated.aliases[parent.id] || parent.id, detached_project_id: detached, undo_token };
  });
}
