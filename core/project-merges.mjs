import { userDataPath, userDataRoot } from './data-layout.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, hash } from './common.mjs';
import { assertUserDataPath, compareChangeStamps, validChangeStamp, withUserDataLock } from './preferences.mjs';
import { registerUserUndo } from './user-undo.mjs';
import { projectColorMembers, hasNativeProjectMembership } from '../shared/project-color-model.js';
import { diaryItems, diaryItemId } from '../shared/diary-items.js';
import { activeProjectSeparationRows, newProjectGroupingStamp, readProjectSeparationsDocument } from './project-separations.mjs';

export const PROJECT_MERGES_FILE = 'project-merges.json';
const fail = code => Object.assign(new Error(code), { code });
const validId = id => typeof id === 'string' && /^[a-z0-9][a-z0-9_-]{0,127}$/i.test(id);
const validMember = member => typeof member === 'string' && /^[a-z0-9][a-z0-9-]{0,79}\/[a-z0-9][a-z0-9_-]{0,127}$/i.test(member);
const validMembers = list => Array.isArray(list) && list.length <= 100000 && new Set(list).size === list.length && list.every(validMember);
const members = project => project ? projectColorMembers(project) : [];
const empty = () => ({ schema_version: 1, merges: [] });
const emptyScope = () => ({ sessions: [], projects: [] });
export const combineProjectMergeScopes = (...scopes) => Object.fromEntries(['sessions', 'projects'].map(key => [key, [...new Set(scopes.flatMap(scope => scope?.[key] || []))].sort()]));
export function sourceProjectMergeScope(sourceId, projectId, metadata, refs) {
  return { sessions: [...new Set(refs)].map(ref => sourceId + '/' + ref).sort(), projects: ['codex_project', 'workspace', 'cursor_project'].includes(metadata.kind) ? [sourceId + '/' + (metadata.codex_project_id || projectId)] : [] };
}
const validScope = scope => scope && Object.keys(scope).sort().join(',') === 'projects,sessions' && ['sessions', 'projects'].every(key => Array.isArray(scope[key]) && scope[key].length <= 100000 && new Set(scope[key]).size === scope[key].length && scope[key].every(value => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,79}\/.{1,128}$/i.test(value) && !/[\r\n\0]/.test(value)));

export function validateProjectMergesDocument(document) {
  if (!document || Object.keys(document).sort().join(',') !== 'merges,schema_version' || document.schema_version !== 1 || !Array.isArray(document.merges) || document.merges.length > 100000 || Buffer.byteLength(JSON.stringify(document)) > 16 * 1024 * 1024) throw fail('PROJECT_MERGES_INVALID');
  const seen = new Set();
  for (const row of document.merges) {
    const keys = Object.keys(row || {}).filter(key => !['scope', 'target_scope'].includes(key)).sort().join(',');
    if (!row || keys !== 'members,project_id,restored,target_id,target_members,version' || !validId(row.project_id) || !validId(row.target_id) || row.project_id === row.target_id || typeof row.restored !== 'boolean' || !validChangeStamp(row.version) || seen.has(row.project_id) || ['scope', 'target_scope'].some(key => row[key] !== undefined && !validScope(row[key]))) throw fail('PROJECT_MERGES_INVALID');
    if (![row.members, row.target_members].every(validMembers)) throw fail('PROJECT_MERGES_INVALID');
    seen.add(row.project_id);
  }
  return document;
}
export function mergeProjectMergesDocuments(first, second) {
  const selected = new Map();
  for (const document of [first, second]) if (document) {
    validateProjectMergesDocument(document);
    for (const row of document.merges) {
      const old = selected.get(row.project_id), delta = old ? compareChangeStamps(row.version, old.version) : 1;
      const identity = value => { const { scope, target_scope, ...identity } = value; return identity; };
      // Capturing more scope is metadata, not a new merge action. Union captures
      // of the same action without moving edit/deletion chronology or undo.
      if (delta === 0 && hash(identity(row)) === hash(identity(old))) {
        const combined = identity(row);
        for (const key of ['scope', 'target_scope']) if (row[key] || old[key]) combined[key] = combineProjectMergeScopes(row[key], old[key]);
        selected.set(row.project_id, combined);
        continue;
      }
      if (delta > 0 || delta === 0 && hash(row) > hash(old)) selected.set(row.project_id, row);
    }
  }
  return { schema_version: 1, merges: [...selected.values()].sort((a, b) => a.project_id.localeCompare(b.project_id)).map(row => structuredClone(row)) };
}
export async function readProjectMergesDocument(config, root = config.writerDataRoot || config.dataRoot) {
  root = userDataRoot({ ...config, dataRoot: root });
  const file = await assertUserDataPath(config, path.join(root, PROJECT_MERGES_FILE));
  const stat = await fs.stat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!stat) return null;
  if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw fail('PROJECT_MERGES_INVALID');
  let document; try { document = JSON.parse(await fs.readFile(file, 'utf8')); } catch { throw fail('PROJECT_MERGES_INVALID'); }
  return validateProjectMergesDocument(document);
}

function mergeIdentityResolver(projects, aliases, separations) {
  const claims = new Map(), detachedMembers = new Map();
  for (const project of projects.values()) {
    const current = members({ members: project.members, sources: project.sources });
    detachedMembers.set(project.id, current.filter(member => separations.has(member)));
    for (const member of members(project)) {
      if (!claims.has(member)) claims.set(member, new Set()); claims.get(member).add(project.id);
    }
  }
  for (const row of separations.values()) if (detachedMembers.has(row.detached_project_id)) {
    const detached = detachedMembers.get(row.detached_project_id);
    if (!detached.includes(row.member_key)) detached.push(row.member_key);
  }
  const scopes = Object.fromEntries(['sessions', 'projects'].map(key => {
    const index = new Map();
    for (const project of projects.values()) for (const value of project.merge_scope?.[key] || []) {
      if (!index.has(value)) index.set(value, new Set()); index.get(value).add(project.id);
    }
    return [key, index];
  }));
  const resolve = (id, saved, scope, target = false, allows = null) => {
    const eligible = owner => !allows || (detachedMembers.get(owner) || []).every(allows);
    const requested = allows ? saved.filter(allows) : saved;
    const mapped = requested.map(member => allows ? new Set([...(claims.get(member) || [])].filter(eligible)) : claims.get(member));
    const ids = new Set(mapped.flatMap(owners => [...(owners || [])]));
    const scoped = Boolean(scope?.sessions.length || scope?.projects.length);
    // Stable target members select the user's chosen destination even when
    // another topic shares its session. Scope only recovers a retired target.
    if (target && requested.length) {
      if (ids.size === 1 && mapped.every(owners => owners?.size === 1)) return ids;
      if (ids.size > 1 || mapped.some(owners => owners?.size > 1) || !scoped) return new Set();
    }
    for (const key of ['sessions', 'projects']) for (const value of scope?.[key] || []) for (const owner of scopes[key].get(value) || []) if (eligible(owner)) ids.add(owner);
    if (!saved.length && !scoped) {
      const owner = projects.has(id) ? id : aliases.get(id); if (projects.has(owner) && eligible(owner)) ids.add(owner);
    }
    return ids;
  };
  return { resolve, detachedMembers };
}

// Afterwards only a newer explicit selection of the detached member can
// attach it again. A session captured by a different merge is insufficient.
function mergeMemberGuard(separations, saved, version) {
  if (!separations.size) return null;
  const selected = new Set(saved);
  return member => {
    const separation = separations.get(member);
    return !separation || selected.has(member) && compareChangeStamps(version, separation.detached_version) > 0;
  };
}

/** Persist authentic session/project scope while upgrading legacy merge rows. */
export function captureProjectMergeScopes(document, projects, aliases = new Map(), separationDocument = null) {
  const separations = activeProjectSeparationRows(separationDocument);
  const { resolve } = mergeIdentityResolver(projects, aliases, separations);
  return { ...document, merges: document.merges.map(row => {
    const capture = (id, saved, scope) => combineProjectMergeScopes(scope, ...[...resolve(id, saved, scope, false, mergeMemberGuard(separations, saved, row.version))].map(owner => projects.get(owner).merge_scope));
    return { ...row, scope: capture(row.project_id, row.members, row.scope), target_scope: capture(row.target_id, row.target_members, row.target_scope) };
  }) };
}

/** A user merge owns every source branch; only its destination must be unique. */
export function projectMergeMap(document, projects, aliases = new Map(), separationDocument = null) {
  const separations = activeProjectSeparationRows(separationDocument);
  const { resolve, detachedMembers } = mergeIdentityResolver(projects, aliases, separations);
  const survivingTarget = separation => {
    const remaining = resolve(separation.project_id, separation.remaining_members, null, false, member => !separations.has(member));
    return remaining.has(separation.project_id) ? separation.project_id : [...remaining].sort()[0];
  };
  const edges = new Map(), versions = new Map(), bindings = [];
  const destination = id => { const seen = new Set(); while (edges.has(id) && !seen.has(id)) { seen.add(id); id = edges.get(id); } return id; };
  // Concurrent devices can propose opposite merges. Prefer the newest edge and
  // ignore the edge closing a cycle, identically on every device.
  for (const row of [...(document?.merges || [])].filter(row => !row.restored).sort((a, b) => compareChangeStamps(b.version, a.version) || b.project_id.localeCompare(a.project_id))) {
    const sourceGuard = mergeMemberGuard(separations, row.members, row.version), targetGuard = mergeMemberGuard(separations, row.target_members, row.version);
    const seed = resolve(row.project_id, row.members, row.scope, false, sourceGuard);
    const scope = combineProjectMergeScopes(row.scope, ...[...seed].map(id => projects.get(id).merge_scope));
    const targets = resolve(row.target_id, row.target_members, row.target_scope, true, targetGuard);
    if (!targets.size && targetGuard) {
      const oldTargets = resolve(row.target_id, row.target_members, row.target_scope, true);
      const affected = new Set([...row.target_members, ...[...oldTargets].flatMap(id => detachedMembers.get(id) || [])]);
      for (const member of affected) if (!targetGuard(member)) {
        const replacement = survivingTarget(separations.get(member));
        if (replacement) targets.add(replacement);
      }
    }
    if (targets.size !== 1) continue;
    const to = [...targets][0];
    const sources = [...resolve(row.project_id, row.members, scope, false, sourceGuard)].sort();
    const boundMembers = [...row.members.filter(member => !sourceGuard || sourceGuard(member)), ...row.target_members.filter(member => !targetGuard || targetGuard(member))];
    bindings.push({ row, sources, to, boundMembers });
    for (const from of sources) {
      if (from === to || edges.has(from) || destination(to) === from) continue;
      edges.set(from, to); versions.set(from, row.version);
    }
  }
  const redirects = new Map(), stamps = new Map();
  for (const id of projects.keys()) {
    const target = destination(id); if (target !== id) redirects.set(id, target);
    let at = id;
    while (edges.has(at)) { const stamp = versions.get(at), old = stamps.get(target); if (!old || compareChangeStamps(stamp, old) > 0) stamps.set(target, stamp); at = edges.get(at); }
  }
  const aliasClaims = new Map(), savedMembers = new Map();
  const addAlias = (id, target) => {
    if (!projects.has(id) && (!aliases.has(id) || destination(aliases.get(id)) === target)) {
      if (!aliasClaims.has(id)) aliasClaims.set(id, new Set()); aliasClaims.get(id).add(target);
    }
  };
  for (const { row, sources, to, boundMembers } of bindings) {
    const target = destination(to);
    if (!sources.length || sources.some(id => destination(id) !== target)) continue;
    for (const id of [row.project_id, row.target_id]) addAlias(id, target);
    if (!savedMembers.has(target)) savedMembers.set(target, new Set());
    for (const member of boundMembers) savedMembers.get(target).add(member);
  }
  for (const separation of separations.values()) {
    const survivor = survivingTarget(separation);
    if (survivor) addAlias(separation.project_id, destination(survivor));
  }
  return { redirects, stamps, aliases: new Map([...aliasClaims].filter(([, targets]) => targets.size === 1).map(([id, targets]) => [id, [...targets][0]])), savedMembers };
}

export function mergeProjectIndex(index, document, separationDocument = null) {
  const rawProjects = index.source ? new Map([...index.projects].map(([id, project]) => [id, { ...project, identity_members: members(project).length ? members(project) : project.manual ? [] : [index.source.sourceId + '/' + id] }])) : index.projects;
  const merge = projectMergeMap(document, rawProjects, index.redirects, separationDocument);
  if (!merge.redirects.size && !merge.aliases.size && !merge.savedMembers.size) return index;
  const original = { ...index, projects: rawProjects }, projects = new Map(), activities = new Map(), redirects = new Map(index.redirects);
  for (const [id, project] of rawProjects) {
    const target = merge.redirects.get(id) || id;
    if (!projects.has(target)) projects.set(target, { ...rawProjects.get(target), merge_identity_members: members(rawProjects.get(target)), merge_identity_scope: rawProjects.get(target).merge_scope || emptyScope(), merge_scope: emptyScope(), members: [], sources: [] });
    const result = projects.get(target);
    result.members = [...new Set([...result.members, ...members(project)])];
    result.native_project_membership = hasNativeProjectMembership(result) || hasNativeProjectMembership(project);
    result.merge_scope = combineProjectMergeScopes(result.merge_scope, project.merge_scope);
    result.sources = [...new Map([...result.sources, ...(project.sources || [])].map(source => [source.source_id + '/' + source.project_id, source])).values()];
    result.identity_members = [...new Set([...(result.identity_members || []), ...(project.identity_members || []), ...(merge.savedMembers.get(target) || [])])].sort();
    if (['codex_project', 'workspace', 'cursor_project'].includes(project.kind)) result.kind = 'codex_project';
    result.latest_activity = Math.max(result.latest_activity || 0, project.latest_activity || 0);
    activities.set(target, [...new Set([...(activities.get(target) || []), ...(index.activities.get(id) || [])])].sort());
  }
  for (const [from, to] of redirects) redirects.set(from, merge.redirects.get(to) || to);
  for (const [from, to] of merge.redirects) redirects.set(from, to);
  for (const [from, to] of merge.aliases) redirects.set(from, to);
  return { ...index, projects, activities, redirects, unmergedIndex: original, projectMerge: merge, projectMergeDocument: document, projectSeparationDocument: separationDocument };
}

function mergedDiaryItems(rows, entriesForRow) {
  const result = [], byId = new Map();
  for (const row of rows) for (const item of diaryItems({ ...row, sourceEntries: entriesForRow(row) })) {
    const identity = JSON.stringify([item.text, [...item.source_members].sort()]);
    let id = item.id, existing = byId.get(id), attempt = 0;
    while (existing && existing.identity !== identity) {
      id = diaryItemId(item.text, item.source_members, row.project_id + (attempt ? '/' + attempt : ''));
      existing = byId.get(id); attempt++;
    }
    if (existing) { existing.item.user_modified ||= item.user_modified; continue; }
    const next = { ...item, id };
    result.push(next); byId.set(id, { item: next, identity });
  }
  return result;
}

export function mergeProjectDays(days, index) {
  if (!index.projectMerge) return days;
  const { redirects } = index.projectMerge;
  return days.map(day => {
    const grouped = new Map();
    for (const row of day.projects) { const id = redirects.get(row.project_id) || row.project_id; if (!grouped.has(id)) grouped.set(id, []); grouped.get(id).push(row); }
    const projects = [...grouped].map(([id, rows]) => {
      rows.sort((a, b) => Number(b.project_id === id) - Number(a.project_id === id) || a.project_id.localeCompare(b.project_id));
      const base = rows[0], unique = values => [...new Set(values)], counts = rows.map(row => row.message_count), known = counts.filter(count => Number.isFinite(count?.value));
      const count = { value: known.length ? known.reduce((sum, item) => sum + item.value, 0) : null, incomplete: known.length !== rows.length || counts.some(count => count?.incomplete), fallback_sources: [...new Map(counts.flatMap(count => count?.fallback_sources || []).map(source => [source.source_id, source])).values()] };
      const anchors = rows.map(row => row.anchor).filter(anchor => anchor?.source !== 'missing' && anchor?.count > 0), weight = anchors.reduce((sum, anchor) => sum + anchor.count, 0), approximate = anchors.some(anchor => anchor.approximate);
      const anchor = weight ? { fraction: anchors.reduce((sum, anchor) => sum + anchor.fraction * anchor.count, 0) / weight, source: approximate ? 'session' : 'message', approximate, count: weight } : { fraction: .5, source: 'missing', approximate: false, count: 0 };
      const statuses = rows.map(row => row.coverage?.status), coverage = rows.length === 1 ? base.coverage : { status: statuses.includes('partial') ? 'partial' : statuses.every(status => status === 'complete') ? 'complete' : 'unknown', sources: rows.flatMap(row => row.coverage?.sources || [{ project_id: row.project_id, coverage: row.coverage || { status: 'unknown' } }]) };
      const entriesForRow = row => row.sourceEntries?.length ? row.sourceEntries : index.unmergedIndex.source && !row.manual ? [{ ...row, source_id: index.unmergedIndex.source.sourceId, source_name: index.unmergedIndex.source.label }] : [];
      const sourceEntries = rows.flatMap(entriesForRow);
      const content = rows.length > 1 ? { items: mergedDiaryItems(rows, entriesForRow), edited: rows.some(row => row.edited), summary_user_modified: rows.some(row => row.summary_user_modified === true || row.summary_user_modified === undefined && (row.edited || row.manual)) } : {};
      return { ...base, ...content, project_id: id, project_name: index.projects.get(id)?.name || base.project_name, brief: unique(rows.map(row => row.brief).filter(Boolean)).join('\n\n'), ...Object.fromEntries(['work', 'results', 'blockers', 'next_steps', 'source_refs'].map(field => [field, unique(rows.flatMap(row => row[field] || []))])), sourceEntries, message_count: rows.length > 1 ? count : base.message_count, anchor, coverage, merged_project_ids: rows.map(row => row.project_id), provisional: rows.some(row => row.provisional) };
    });
    return { ...day, projects, content_revision: hash({ original: day.content_revision, merges: [...redirects] }) };
  });
}

export async function saveProjectMerge(config, input) {
  if (config.viewer || config.localOnly || config.readOnly) throw fail('VIEW_ONLY');
  if (!input || Object.keys(input).sort().join(',') !== 'action,project_id,revision,target_id' || input.action !== 'merge-project' || !validId(input.project_id) || !validId(input.target_id) || input.project_id === input.target_id || !/^[a-f0-9]{64}$/.test(input.revision || '')) throw fail('MANUAL_RECORDS_INVALID');
  return withUserDataLock(config, async () => {
    const { readManualRecords, readRecordUndoState } = await import('./manual-records.mjs');
    const { readProjectMergeScopeCatalog } = await import('./timeline.mjs');
    const current = await readManualRecords(config);
    if (current.revision !== input.revision) throw fail('MANUAL_RECORDS_CONFLICT');
    const resolve = id => current.aliases[id] || id;
    const from = current.projects.find(row => row.id === resolve(input.project_id)), to = current.projects.find(row => row.id === resolve(input.target_id));
    if (!from || !to) throw fail('PROJECT_NOT_FOUND');
    if (from.id === to.id) throw fail('MANUAL_RECORDS_INVALID');
    const raw = await readProjectMergeScopeCatalog(config);
    const previous = await readProjectMergesDocument(config) || empty();
    const separations = await readProjectSeparationsDocument(config);
    const document = captureProjectMergeScopes(previous, raw.projects, raw.redirects, separations);
    const row = { project_id: from.id, target_id: to.id, members: from.merge_identity_members || members(from), target_members: to.merge_identity_members || members(to), scope: from.merge_identity_scope || from.merge_scope || emptyScope(), target_scope: to.merge_identity_scope || to.merge_scope || emptyScope(), restored: false, version: newProjectGroupingStamp(config, document, separations) };
    const next = mergeProjectMergesDocuments(document, { schema_version: 1, merges: [row] });
    const state = async () => ({ merges: hash(await readProjectMergesDocument(config)), separations: hash(await readProjectSeparationsDocument(config)), ...await readRecordUndoState(config, from.id, null, true), ...await readRecordUndoState(config, to.id, null, true) });
    const before = await state();
    await atomicJson(await assertUserDataPath(config, userDataPath({ ...config, dataRoot: config.writerDataRoot || config.dataRoot }, PROJECT_MERGES_FILE)), next);
    const undo_token = registerUserUndo(config, { kind: 'project-merge', before, after: await state(), read: state, restore: async () => {
      const saved = await readProjectMergesDocument(config), inverse = { ...row, restored: true, version: newProjectGroupingStamp(config, saved, await readProjectSeparationsDocument(config)) };
      await atomicJson(await assertUserDataPath(config, userDataPath({ ...config, dataRoot: config.writerDataRoot || config.dataRoot }, PROJECT_MERGES_FILE)), mergeProjectMergesDocuments(saved, { schema_version: 1, merges: [inverse] }));
      return { project_id: from.id, target_id: to.id };
    } });
    return { project_id: from.id, target_id: to.id, project: to, undo_token };
  });
}
