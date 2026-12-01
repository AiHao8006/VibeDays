import { publishedPath, isRecordsLayout } from './data-layout.mjs';
import { integrationDisplayInput } from './integration-display-input.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { diaryDate, readJson, hash, DAY_BOUNDARY_VERSION } from './common.mjs';
import { effectiveSourceRoot, readDay } from './engine.mjs';
import { validateTopicRedirects } from './topic-resolution.mjs';
import { getAgent } from './extensions.mjs';
import { sortDiaryProjects } from '../shared/projects.js';
import { hasNativeProjectMembership } from '../shared/project-color-model.js';
import { timelineRevision, timelineSources, usesPublishedDisplay, integrationReadState } from './timeline-revision.mjs';
import { conflictingProjectIdentities, declaredProjectLink, isolatedProjectNameGroups, repositoryIdentity } from './project-identity.mjs';
import { readUserMessageCount, displayMessageCount } from './user-message-counts.mjs';
import { messageTimeAnchor } from './message-time-anchors.mjs';
import { loadUserCountMaterials } from './user-count-backfill.mjs';
import { applyBubbleEdits, readBubbleEditsDocument } from './bubble-edits.mjs';
import { applyManualRecords, effectiveManualRecords, manualDiaryDeleted, manualProjectDeleted, readManualRecordsDocument } from './manual-records.mjs';
import { mergeProjectIndex, mergeProjectDays, projectMergeMap, readProjectMergesDocument, sourceProjectMergeScope, combineProjectMergeScopes } from './project-merges.mjs';
import { activeProjectSeparationRows, readProjectSeparationsDocument } from './project-separations.mjs';
import { compareChangeStamps } from './preferences.mjs';
import { addProjectSourceLabels, withProjectDisplayNames, withDiarySourceLabels } from './project-display-names.mjs';

const DAY = 86_400_000;
const caches = new Map();
const snapshotCaches = new Map();
const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const ordinal = date => Date.parse(date) / DAY;
const addDays = (date, count) => new Date(Date.parse(date) + count * DAY).toISOString().slice(0, 10);
const unique = values => [...new Set(values)];
function invalidRange() { return Object.assign(new Error("The timeline range must contain valid dates spanning at most 31 days."), { code: 'INVALID_TIMELINE_RANGE' }); }

export function diaryToday(config, now = new Date(), boundaryHour = 4) {
  return diaryDate(new Date(now), config.timezone || 'Asia/Shanghai', boundaryHour);
}

/** Two empty diary days split history; an idle latest day never extends the final tail. */
export function activitySegments(activities, today) {
  const result = [];
  for (const [projectId, dates] of activities) {
    const ordered = unique(dates).sort();
    const groups = [];
    for (const date of ordered) {
      if (!groups.length || ordinal(date) - ordinal(groups.at(-1).at(-1)) >= 3) groups.push([]);
      groups.at(-1).push(date);
    }
    const segments = groups.map((dates, index) => {
      const start = dates[0], last = dates.at(-1);
      const open = index === groups.length - 1 && last === today;
      return {
        id: `${projectId}:${start}`, project_id: projectId, start, end: last,
        last_active: last, open, start_kind: index ? 'resume' : 'start',
        end_kind: open ? 'open' : index < groups.length - 1 ? 'pause' : 'stop', previous: null, next: null,
      };
    });
    for (let index = 0; index < segments.length; index++) {
      const previous = segments[index - 1], next = segments[index + 1];
      segments[index].previous = previous ? { segment_id: previous.id, project_id: projectId, date: previous.last_active } : null;
      segments[index].next = next ? { segment_id: next.id, project_id: projectId, date: next.start } : null;
    }
    result.push(...segments);
  }
  return result.sort((a, b) => a.start.localeCompare(b.start) || a.project_id.localeCompare(b.project_id));
}

async function sourceRoot(config) {
  return effectiveSourceRoot(config);
}
const statKey = info => `${info.size}:${info.mtimeMs}:${info.ctimeMs}`;

// Cache only activity metadata. Full diary bodies are loaded for the requested
// month or project, and a publication's size/timestamps invalidate its entry.
async function legacyActivityIndex(config) {
  const root = await sourceRoot(config);
  const key = path.resolve(root);
  const previous = caches.get(key) || { files: new Map() };
  const directory = path.join(root, 'days');
  const names = (await fs.readdir(directory).catch(error => { if (error.code === 'ENOENT') return []; throw error; })).filter(name => /^\d{4}-\d{2}-\d{2}\.json$/.test(name)).sort();
  const source = await readJson(path.join(root, 'source.json'));
  const base = publishedPath(config, 'sources', config.sourceId);
  const active = await readJson(path.join(base, 'active.json'));
  const activeRoot = active?.version ? path.resolve(base, 'versions', active.version) : null;
  const metadata = source || (activeRoot === key ? active : null);
  const hour = metadata?.day_boundary_hour ?? 0;
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new Error("Invalid active diary day boundary.");
  const boundary = { day_boundary_hour: hour, day_boundary_version: metadata?.day_boundary_version || `local-${String(hour).padStart(2, '0')}00-v1`, timezone: metadata?.timezone || config.timezone || 'Asia/Shanghai' };
  const registry = await readJson(path.join(root, 'projects.json'), []);
  const adapter = await getAgent(config);
  const catalog = (await adapter.readDisplayContext?.(config))?.catalog || { revision: 'unavailable', classifyProjectRow: () => ({ kind: 'unknown', membership_status: 'unknown' }) };
  const redirects = validateTopicRedirects(registry);
  const byId = new Map(registry.map(project => [project.id, project]));
  const files = new Map(), activities = new Map(), projects = new Map();
  for (const name of names) {
    const file = path.join(directory, name), info = await fs.stat(file);
    const fingerprint = statKey(info);
    let cached = previous.files.get(name);
    if (!cached || cached.fingerprint !== fingerprint) {
      const day = await readJson(file);
      if (!day || !validDate(day.date) || day.date + '.json' !== name || !Array.isArray(day.projects)) continue;
      cached = { fingerprint, date: day.date, content_revision: hash(day), projects: day.projects.map(project => ({ id: project.project_id, name: project.project_name, source_refs: project.source_refs || [] })) };
    }
    files.set(name, cached);
    for (const project of cached.projects) {
      if (typeof project.id !== 'string' || !project.id || typeof project.name !== 'string') continue;
      const id = redirects.get(project.id) || project.id;
      const existing = projects.get(id);
      projects.set(id, { id, name: byId.get(id)?.name || project.name, source_refs: unique([...(existing?.source_refs || []), ...project.source_refs]), latest_diary_activity: cached.date });
      if (!activities.has(id)) activities.set(id, []);
      activities.get(id).push(cached.date);
    }
  }
  for (const [id, project] of projects) {
    const metadata = catalog.classifyProjectRow({ ...project, project_id: id });
    const { source_refs, latest_diary_activity, ...row } = project;
    projects.set(id, { ...row, ...metadata, merge_scope: sourceProjectMergeScope(config.sourceId, id, metadata, source_refs), latest_activity: metadata.latest_activity || Date.parse(latest_diary_activity) });
  }
  caches.set(key, { files });
  const revision = await timelineRevision(config, { root, metadataRevision: catalog.revision });
  const endpoint = { sourceId: config.sourceId, label: metadata?.label || metadata?.name || config.sourceLabel || config.sourceId };
  const projectSourceLabels = addProjectSourceLabels(new Map(), { ...endpoint, metadata: source || { kind: config.sourceKind } }, registry);
  return { root, files, activities, projects, redirects, boundary, catalog, revision, source: endpoint, projectSourceLabels, first: [...files.values()][0]?.date || null, last: [...files.values()].at(-1)?.date || null };
}

const missingAnchor = () => ({ fraction: 0.5, source: 'missing', approximate: false, count: 0 });
const workspaceKind = kind => ['codex_project', 'workspace', 'cursor_project'].includes(kind);
function publishedMetadata(source, id) {
  const metadata = source.display?.projects?.find(project => project.project_id === id) || {};
  const kind = metadata.kind || (id.startsWith('topic-') ? 'external' : 'unknown');
  const native_project_membership = Boolean(source.nativeProjectIdentities?.[id]) || hasNativeProjectMembership(metadata);
  return { ...metadata, kind: workspaceKind(kind) ? 'codex_project' : kind, native_project_membership, codex_project_id: metadata.codex_project_id || null, membership_status: metadata.membership_status || 'unknown', evidence: metadata.evidence || [], pinned: Boolean(metadata.pinned), pinned_order: metadata.pinned_order ?? null, latest_activity: metadata.latest_activity ?? null, order: metadata.order ?? Number.MAX_SAFE_INTEGER };
}

async function sourceNativeProjectIdentities(sources, registries) {
  for (const source of sources) {
    if (source.nativeProjectIdentities) continue;
    const adapter = await getAgent({ sourceKind: source.metadata?.kind || 'unknown' });
    if (!adapter.integrationProjectIdentity) continue;
    source.nativeProjectIdentities = {};
    for (const project of registries.get(source.sourceId) || []) {
      const identity = await adapter.integrationProjectIdentity(project, { source: source.metadata });
      if (identity) source.nativeProjectIdentities[project.id] = identity;
    }
  }
}

export function sharedProjectKey(config, source, id, metadata) {
  const explicit = config.projectLinks?.[`${source.sourceId}/${id}`] || config.projectLinks?.[id];
  if (typeof explicit === 'string' && explicit.trim()) return 'logical:' + explicit.trim();
  const logical = metadata.logical_project_id;
  const workspace = workspaceKind(metadata.kind) && !id.startsWith('topic-');
  if (typeof logical === 'string' && logical.trim() && (!logical.startsWith('repo:') || workspace)) return 'logical:' + logical.trim();
  const repository = workspace ? repositoryIdentity(metadata.repository) : null;
  return repository ? 'logical:repo:' + repository : `source:${source.sourceId}/project:${id}`;
}

export function publishedProjectKeys(config, sources, registries, reviewed = [], separations = new Map()) {
  const members = sources.flatMap(source => (registries.get(source.sourceId) || []).map(project => {
    const member_key = `${source.sourceId}/${project.id}`, metadata = publishedMetadata(source, project.id);
    const logical_project_id = config.projectLinks?.[member_key] || config.projectLinks?.[project.id] || metadata.logical_project_id || project.logical_project_id || null;
    const identity = { ...project, ...metadata, member_key, logical_project_id, repository: metadata.repository || project.repository || null };
    return { member_key, source, identity };
  }));
  const isolated = new Set(isolatedProjectNameGroups(members.map(member => member.identity), reviewed).flat());
  return new Map(members.map(({ member_key, source, identity }) => {
    const detached = separations.get(member_key);
    const separate = detached || isolated.has(member_key) && !declaredProjectLink(identity.logical_project_id);
    const key = separate ? `source:${source.sourceId}/project:${identity.id}` : sharedProjectKey(config, source, identity.id, identity);
    return [member_key, { key, identity, isolated: isolated.has(member_key), detached }];
  }));
}

/** A stale integration invalidates its facts, not an unchanged reviewed project
 * membership. Use only the selected validated snapshot; historical partitions
 * and unrelated versions cannot supply new grouping decisions while reading. */
function reviewedFallbackProjects(publishedKeys, snapshot) {
  if (!snapshot) return new Map();
  const members = new Map(), byKey = new Map(), redirected = new Set();
  for (const [member, record] of publishedKeys) {
    // A redirected/reused identifier no longer identifies its former member.
    if (record.identity.topic_redirect) { redirected.add(member); continue; }
    if (record.detached) continue;
    members.set(member, record);
    if (!byKey.has(record.key)) byKey.set(record.key, []);
    byKey.get(record.key).push(record.identity);
  }
  const candidates = [];
  for (const project of snapshot.projects) {
    if (project.members.some(member => redirected.has(member))) continue;
    const surviving = project.members.map(member => members.get(member)).filter(Boolean);
    if (project.members.length < 2 && !surviving.some(member => member.isolated)) continue;
    const keys = unique(surviving.map(member => member.key));
    // Include every current member already joined by explicit identity. A
    // missing-metadata member must never bridge conflicting repositories/IDs.
    if (!keys.length || conflictingProjectIdentities(keys.flatMap(key => byKey.get(key)))) continue;
    candidates.push({ project, keys });
  }
  const owners = new Map();
  for (const candidate of candidates) for (const key of candidate.keys) owners.set(key, (owners.get(key) || 0) + 1);
  return new Map(candidates.filter(candidate => candidate.keys.every(key => owners.get(key) === 1)).flatMap(({ project, keys }) => keys.map(key => [key, project])));
}

function historicalIntegrationAliases(snapshot, canonicalByMember, aliases) {
  const versions = new Map((snapshot.versions || []).map(version => [version.manifest.version, version]));
  const pending = [...(snapshot.manifest.parent_versions || [])], visited = new Set(), targets = new Map(), blocked = new Set();
  const inspect = project => {
    const mapped = project.members.map(member => canonicalByMember.get(member));
    if (mapped.some(id => !id) || new Set(mapped).size !== 1) { blocked.add(project.id); return; }
    if (!targets.has(project.id)) targets.set(project.id, new Set());
    targets.get(project.id).add(mapped[0]);
  };
  for (const project of snapshot.manifest.reference_projects || []) inspect(project);
  // The validator has checked every version in this immutable snapshot. Follow
  // only the active version's published parents; unrelated concurrent branches
  // cannot claim an alias for a previously selected project.
  while (pending.length) {
    const id = pending.pop();
    if (visited.has(id)) continue;
    visited.add(id);
    const version = versions.get(id);
    if (!version) continue;
    pending.push(...version.manifest.parent_versions);
    for (const project of version.projects) {
      inspect(project);
    }
  }
  // A later merged incarnation of an ID can split even if an older subset
  // happens to map to one branch. Any split or missing member blocks that old
  // identity throughout the parent chain.
  for (const id of blocked) aliases.delete(id);
  for (const [id, mapped] of targets) {
    if (blocked.has(id) || mapped.size !== 1) continue;
    if (!aliases.has(id)) aliases.set(id, new Set());
    aliases.get(id).add([...mapped][0]);
  }
}

async function publishedActivityIndex(config, sources, integrationState, separations) {
  const projects = new Map(), activities = new Map(), aliases = new Map(), dates = new Set();
  const projectSourceLabels = new Map();
  const indices = [];
  const snapshot = integrationState?.snapshot;
  const registries = new Map(await Promise.all(sources.map(async source => [source.sourceId, await readJson(path.join(source.root, 'projects.json'), [])])));
  await sourceNativeProjectIdentities(sources, registries);
  const publishedKeys = publishedProjectKeys(config, sources, registries, snapshot?.projects, separations);
  const reviewed = reviewedFallbackProjects(publishedKeys, snapshot);
  const liveRoots = new Set(sources.map(source => path.resolve(source.root)));
  for (const key of caches.keys()) if (!liveRoots.has(key)) caches.delete(key);
  for (const source of sources) {
    const metadata = source.metadata || {};
    const boundary = { day_boundary_hour: metadata.day_boundary_hour ?? 0, day_boundary_version: metadata.day_boundary_version || 'local-0000-v1', timezone: metadata.timezone || 'Asia/Shanghai' };
    if (boundary.day_boundary_hour !== 4 || boundary.timezone !== 'Asia/Shanghai' || boundary.day_boundary_version !== DAY_BOUNDARY_VERSION) throw new Error("Cross-source diaries require days starting at 04:00 Beijing time.");
    if (source.display && (source.display.protocol_version !== 1 || source.display.source_id !== source.sourceId || source.display.day_boundary_hour !== boundary.day_boundary_hour || source.display.day_boundary_version !== boundary.day_boundary_version || source.display.timezone !== boundary.timezone || !Array.isArray(source.display.projects))) throw new Error("Invalid diary display metadata.");
    const registry = registries.get(source.sourceId) || [];
    addProjectSourceLabels(projectSourceLabels, source, registry);
    const redirects = validateTopicRedirects(registry);
    const byId = new Map(registry.map(project => [project.id, project]));
    const directory = path.join(source.root, 'days');
    const names = (await fs.readdir(directory).catch(error => { if (error.code === 'ENOENT') return []; throw error; })).filter(name => /^\d{4}-\d{2}-\d{2}\.json$/.test(name)).sort();
    const prior = caches.get(path.resolve(source.root)) || { files: new Map() };
    const files = new Map(), ids = new Map();
    for (const name of names) {
      const file = path.join(directory, name), fingerprint = statKey(await fs.stat(file));
      let cached = prior.files.get(name);
      if (!cached || cached.fingerprint !== fingerprint) {
        const day = await readJson(file);
        if (!day || !validDate(day.date) || day.date + '.json' !== name || !Array.isArray(day.projects)) throw new Error("Invalid published diary date or project format.");
        cached = { fingerprint, date: day.date, content_revision: hash(day), projects: day.projects.map(project => ({ id: project.project_id, name: project.project_name, source_refs: project.source_refs || [] })) };
      }
      files.set(name, cached); dates.add(cached.date);
      for (const raw of cached.projects) {
        const id = redirects.get(raw.id) || raw.id;
        if (typeof id !== 'string' || !id || typeof raw.name !== 'string') throw new Error("Invalid project in the published diary.");
        const display = publishedMetadata(source, id);
        const published = publishedKeys.get(`${source.sourceId}/${id}`);
        const key = published?.key || sharedProjectKey(config, source, id, display), retained = reviewed.get(key), rawGlobalId = 'project-' + hash(key).slice(0, 24), globalId = published?.detached?.detached_project_id || retained?.id || rawGlobalId;
        ids.set(id, globalId);
        for (const alias of unique([raw.id, id, rawGlobalId])) {
          if (alias === published?.detached?.project_id) continue;
          if (!aliases.has(alias)) aliases.set(alias, new Set());
          aliases.get(alias).add(globalId);
        }
        const provenance = { source_id: source.sourceId, source_name: source.label, project_id: id, codex_project_id: display.codex_project_id, native_project_membership: display.native_project_membership, membership_status: display.membership_status };
        const previous = projects.get(globalId);
        const latest = Math.max(display.latest_activity || 0, Date.parse(cached.date));
        const mergeScope = sourceProjectMergeScope(source.sourceId, id, display, raw.source_refs);
        if (!previous) projects.set(globalId, { ...display, id: globalId, name: retained?.name || byId.get(id)?.name || raw.name, kind: retained?.kind || display.kind, codex_project_id: null, sources: [provenance], merge_scope: mergeScope, latest_activity: latest });
        else {
          if (!previous.sources.some(item => item.source_id === source.sourceId && item.project_id === id)) previous.sources.push(provenance);
          previous.latest_activity = Math.max(previous.latest_activity || 0, latest);
          previous.merge_scope = combineProjectMergeScopes(previous.merge_scope, mergeScope);
          previous.pinned ||= display.pinned;
          if (workspaceKind(display.kind)) previous.kind = 'codex_project';
        }
        if (!activities.has(globalId)) activities.set(globalId, []);
        activities.get(globalId).push(cached.date);
      }
    }
    caches.set(path.resolve(source.root), { files });
    indices.push({ source, files, redirects, ids, boundary, byId });
  }
  // When fresh source facts invalidate a Luna version, an open canonical
  // project may still have one unambiguous identity in the raw view. Resolve
  // every member by source identity; a split must not choose a branch.
  if (snapshot) {
    const rawByMember = new Map(), unresolved = new Set();
    for (const { source, redirects, ids, byId } of indices) for (const id of byId.keys()) {
      const rawId = ids.get(redirects.get(id) || id);
      if (rawId) rawByMember.set(source.sourceId + '/' + id, rawId);
    }
    for (const project of snapshot.projects) {
      const mapped = project.members.map(member => rawByMember.get(typeof member === 'string' ? member : member.source_id + '/' + member.project_id));
      if (mapped.some(id => !id) || new Set(mapped).size !== 1) { unresolved.add(project.id); continue; }
      if (!aliases.has(project.id)) aliases.set(project.id, new Set());
      aliases.get(project.id).add(mapped[0]);
    }
    historicalIntegrationAliases(snapshot, rawByMember, aliases);
    for (const id of unresolved) aliases.delete(id);
  }
  const ordered = [...dates].sort();
  return { multi: true, snapshot, indices, projects, activities, projectSourceLabels, publishedKeys, redirects: new Map([...aliases].filter(([, ids]) => ids.size === 1).map(([id, ids]) => [id, [...ids][0]])), boundary: { day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION, timezone: 'Asia/Shanghai' }, revision: await timelineRevision(config, { sources }), first: ordered[0] || null, last: ordered.at(-1) || null };
}

async function activityIndex(config) {
  const sources = await timelineSources(config);
  const [integration, document, merges, separationDocument] = await Promise.all([integrationReadState(config), readManualRecordsDocument(config), readProjectMergesDocument(config), readProjectSeparationsDocument(config)]);
  const separations = activeProjectSeparationRows(separationDocument);
  let index;
  if (integration.status.usable) index = await integratedActivityIndex(config, sources, integration, separations);
  else if (isRecordsLayout(config)) {
    if (integration.snapshot) {
      const display = integrationDisplayInput(integration.snapshot, sources);
      index = await integratedActivityIndex(config, display.sources, { ...integration, input: display.input }, separations, sources);
    } else {
      // Prepared facts are not published diary bubbles. Human-created records
      // still overlay this empty published view through the ordinary path.
      index = { multi: true, indices: [], snapshot: null, days: [], messageCounts: new Map(), projects: new Map(), activities: new Map(), files: new Map(), projectSourceLabels: new Map(), publishedKeys: new Map(), memberRedirects: new Map(), redirects: new Map(), boundary: { day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION, timezone: 'Asia/Shanghai' }, revision: await timelineRevision(config, { sources, integrationState: integration }), first: null, last: null };
    }
  } else index = await (usesPublishedDisplay(config, sources) ? publishedActivityIndex(config, sources, integration, separations) : legacyActivityIndex(config));
  // Removing a former merge destination can retire its base ID. Route any
  // human records stored under that ID to the surviving lane before overlays.
  const missingParents = [...separations.values()].map(row => row.project_id).filter(id => !index.projects.has(id));
  if (missingParents.length) {
    const { aliases } = projectMergeMap(merges, index.projects, index.redirects, separationDocument);
    for (const id of missingParents) if (index.projects.has(aliases.get(id))) index.redirects.set(id, aliases.get(id));
  }
  if (!document) return withProjectDisplayNames(mergeProjectIndex(index, merges, separationDocument));
  // Name maintenance captures stable source members as well as the current
  // display ID. A changed integration may move the display ID only when every
  // saved member still belongs to one unambiguous current project.
  const memberClaims = new Map();
  for (const project of index.projects.values()) {
    const members = [...(project.members || []), ...(project.sources || []).map(source => source.source_id + '/' + source.project_id)];
    if (!members.length && index.source) members.push(index.source.sourceId + '/' + project.id);
    for (const member of members) {
      if (!memberClaims.has(member)) memberClaims.set(member, new Set());
      memberClaims.get(member).add(project.id);
    }
  }
  for (const row of document.project_names || []) if (!index.projects.has(row.project_id) && row.members?.length) {
    const claims = row.members.map(member => memberClaims.get(member));
    if (claims.some(claim => claim?.size !== 1)) continue;
    const ids = new Set(claims.flatMap(claim => [...claim]));
    if (ids.size === 1) index.redirects.set(row.project_id, [...ids][0]);
  }
  index.manual = effectiveManualRecords(document, index.redirects);
  for (const project of index.manual.projects) if (!index.projects.has(project.id)) {
    index.projects.set(project.id, { id: project.id, name: project.name, kind: 'external', manual: true, sources: [], latest_activity: Date.parse(project.version.updated_at) });
  }
  for (const row of index.manual.project_names) {
    const project = index.projects.get(row.project_id);
    if (project) project.name = row.name;
  }
  for (const [id, dates] of index.activities) index.activities.set(id, dates.filter(date => !manualDiaryDeleted(index.manual, id, date)));
  for (const row of index.manual.diaries) if (index.projects.has(row.project_id) && !manualDiaryDeleted(index.manual, row.project_id, row.date)) {
    if (!index.activities.has(row.project_id)) index.activities.set(row.project_id, []);
    index.activities.get(row.project_id).push(row.date);
    const project = index.projects.get(row.project_id);
    project.latest_activity = Math.max(project.latest_activity || 0, Date.parse(row.date));
  }
  const merged = mergeProjectIndex(index, merges, separationDocument);
  for (const id of merged.projects.keys()) if (manualProjectDeleted(index.manual, id)) { merged.projects.delete(id); merged.activities.delete(id); }
  if (merged.projectMerge) for (const [id, values] of merged.activities) {
    const stamp = merged.projectMerge.stamps.get(id);
    if (stamp) merged.activities.set(id, values.filter(date => !(index.manual.deleted_diaries || []).some(row => row.project_id === id && row.date === date && !row.restored && compareChangeStamps(row.version, stamp) > 0 && manualDiaryDeleted(index.manual, id, date))));
  }
  const dates = [...index.activities.values()].flat().sort();
  index.first = dates[0] || null; index.last = dates.at(-1) || null;
  return withProjectDisplayNames({ ...merged, first: [...merged.activities.values()].flat().sort()[0] || null, last: [...merged.activities.values()].flat().sort().at(-1) || null });
}

/** Unmerged identities let the ordinary save path upgrade legacy merge scope. */
export async function readProjectMergeScopeCatalog(config) {
  const index = await activityIndex(config);
  return index.unmergedIndex || index;
}

async function integratedActivityIndex(config, sources, integrationState, separations, revisionSources = sources) {
  const { snapshot } = integrationState;
  // The usable snapshot has already been validated against these exact source
  // days. Read statistics before canonical IDs or model restatements replace
  // the original eight-field row used by its hash binding.
  const messageCounts = new Map();
  for (const source of integrationState.input?.sources || []) for (const day of source.days) for (const original of day.projects) {
    messageCounts.set(`${source.sourceId}/${day.date}/${original.project_id}`, messageCountEntry(source, day, original));
  }
  const byMember = new Map(), displayByMember = new Map(), rawIdsByMember = new Map(), memberRedirects = new Map(), scopeByMember = new Map();
  const projectSourceLabels = new Map();
  const registries = new Map(integrationState.input.sources.map(source => [source.sourceId, source.projects]));
  await sourceNativeProjectIdentities(sources, registries);
  const publishedKeys = publishedProjectKeys(config, sources, registries, snapshot.projects, separations);
  for (const source of integrationState.input?.sources || []) for (const day of source.days) for (const row of day.projects) {
    const key = source.sourceId + '/' + row.project_id;
    const metadata = source.display.projects.find(project => project.project_id === row.project_id) || {};
    scopeByMember.set(key, combineProjectMergeScopes(scopeByMember.get(key), sourceProjectMergeScope(source.sourceId, row.project_id, metadata, row.source_refs)));
  }
  for (const source of sources) {
    const registry = registries.get(source.sourceId) || [];
    addProjectSourceLabels(projectSourceLabels, source, registry);
    const redirects = validateTopicRedirects(registry);
    for (const [from, to] of redirects) memberRedirects.set(source.sourceId + '/' + from, source.sourceId + '/' + to);
    for (const project of registry) {
      const key = source.sourceId + '/' + project.id, metadata = publishedMetadata(source, project.id);
      displayByMember.set(key, metadata);
      const rawCanonical = redirects.get(project.id) || project.id;
      const rawKey = publishedKeys.get(`${source.sourceId}/${rawCanonical}`).key;
      // Before its first reviewed merge a coincident name can have a source-
      // scoped raw ID even if its accepted group now uses the shared repo key.
      const scopedKey = `source:${source.sourceId}/project:${rawCanonical}`;
      rawIdsByMember.set(key, [...new Set([rawKey, scopedKey])].map(value => 'project-' + hash(value).slice(0, 24)));
      byMember.set(key, { source_id: source.sourceId, source_name: source.label, project_id: project.id, codex_project_id: metadata.codex_project_id, native_project_membership: metadata.native_project_membership, membership_status: metadata.membership_status });
    }
  }
  const baseGroups = snapshot.projects.flatMap(project => {
    const detached = project.members.filter(member => separations.has(member) && !memberRedirects.has(member));
    if (!detached.length) return [project];
    const remaining = project.members.filter(member => !detached.includes(member));
    return [...(remaining.length ? [{ ...project, members: remaining }] : []), ...detached.map(member => {
      const { identity, detached } = publishedKeys.get(member);
      return { id: detached.detached_project_id, name: identity.name, kind: identity.kind, members: [member], evidence: project.evidence, certainty: 'independent' };
    })];
  });
  const projectByMember = new Map(baseGroups.flatMap(project => project.members.map(member => [member, project.id])));
  const projects = new Map(baseGroups.map(project => {
    const provenance = project.members.map(member => {
      const key = typeof member === 'string' ? member : member.source_id + '/' + member.project_id;
      return byMember.get(key) || (typeof member === 'string' ? { source_id: key.slice(0, key.indexOf('/')), project_id: key.slice(key.indexOf('/') + 1) } : { ...member });
    });
    const metadata = project.members.map(member => displayByMember.get(typeof member === 'string' ? member : member.source_id + '/' + member.project_id)).filter(Boolean);
    const minimum = values => values.length ? Math.min(...values) : null;
    const id = project.id;
    const merge_scope = combineProjectMergeScopes(...project.members.map(member => {
      const key = typeof member === 'string' ? member : member.source_id + '/' + member.project_id;
      return scopeByMember.get(memberRedirects.get(key) || key);
    }));
    return [id, { ...project, id, name: project.name, kind: workspaceKind(project.kind) ? 'codex_project' : project.kind, codex_project_id: null, native_project_membership: provenance.some(hasNativeProjectMembership), sources: provenance, merge_scope, latest_activity: Math.max(project.latest_activity || 0, ...metadata.map(row => row.latest_activity || 0)) || null, pinned: Boolean(project.pinned || metadata.some(row => row.pinned)), pinned_order: project.pinned_order ?? minimum(metadata.map(row => row.pinned_order).filter(Number.isFinite)), order: project.order ?? minimum(metadata.map(row => row.order).filter(Number.isFinite)) ?? Number.MAX_SAFE_INTEGER }];
  }));
  const activities = new Map(), files = new Map(), aliases = new Map();
  const alias = (from, to) => {
    if (!aliases.has(from)) aliases.set(from, new Set());
    aliases.get(from).add(to);
  };
  // An open raw project page can survive a refresh that changes its canonical
  // ID. Derive its previous display ID from published member identity, never
  // from a project name. A model split yields an ambiguous alias and stays
  // unresolved rather than selecting one branch.
  for (const project of baseGroups) for (const member of project.members) {
    const key = typeof member === 'string' ? member : member.source_id + '/' + member.project_id;
    for (const rawId of rawIdsByMember.get(key) || []) alias(rawId, project.id);
    const original = byMember.get(key);
    if (original) alias(original.project_id, project.id);
  }
  for (const project of snapshot.projects) if (!projects.has(project.id) && project.members.length === 1) {
    const member = project.members[0], separation = separations.get(member);
    if (separation && separation.project_id !== project.id) alias(project.id, projectByMember.get(member));
  }
  const days = separations.size ? snapshot.days.map(day => ({ ...day, projects: day.projects.flatMap(row => projectedSourceRows(row, projectByMember)) })) : snapshot.days;
  for (const day of days) {
    files.set(day.date + '.json', { date: day.date, projects: day.projects.map(row => ({ id: row.project_id, name: projects.get(row.project_id)?.name })) });
    for (const row of day.projects) {
      if (!activities.has(row.project_id)) activities.set(row.project_id, []);
      activities.get(row.project_id).push(day.date);
      const project = projects.get(row.project_id);
      project.latest_activity = Math.max(project.latest_activity || 0, Date.parse(day.date));
      for (const entry of row.sourceEntries) {
        alias(entry.project_id, row.project_id);
      }
    }
  }
  historicalIntegrationAliases(snapshot, projectByMember, aliases);
  for (const separation of separations.values()) if (!projects.has(separation.project_id) && aliases.get(separation.project_id)?.has(separation.detached_project_id)) {
    aliases.delete(separation.project_id);
  }
  const dates = snapshot.days.map(day => day.date).sort();
  // Content may come from the last accepted snapshot, but its revision must
  // describe the same live publication set as status, including new endpoints.
  return { integrated: true, snapshot, days, messageCounts, projects, activities, files, projectSourceLabels, publishedKeys, memberRedirects, redirects: new Map([...aliases].filter(([, ids]) => ids.size === 1).map(([id, ids]) => [id, [...ids][0]])), boundary: { day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION, timezone: 'Asia/Shanghai' }, revision: await timelineRevision(config, { sources: revisionSources, integrationState }), first: dates[0] || null, last: dates.at(-1) || null };
}

function messageCountEntry(source, day, original) {
  return { source_id: source.sourceId, source_name: source.label || source.sourceId, project_id: original.project_id, source_refs: original.source_refs || [], user_message_count: readUserMessageCount(day, original) };
}

function projectedSourceRows(row, projectByMember) {
  const entriesByProject = new Map();
  for (const entry of row.sourceEntries) {
    const id = projectByMember.get(entry.member_key);
    if (!entriesByProject.has(id)) entriesByProject.set(id, []);
    entriesByProject.get(id).push(entry);
  }
  if (entriesByProject.size === 1 && entriesByProject.has(row.project_id)) return [row];
  // An old model summary can mention the removed member. Rebuild only the
  // affected rows from the exact published source entries still in each lane.
  return [...entriesByProject].map(([id, entries]) => ({
    project_id: id,
    brief: entries.length === 1 ? entries[0].brief : unique(entries.map(entry => `${entry.source_name}：${entry.brief}`)).join('；'),
    ...Object.fromEntries(['work', 'results', 'blockers', 'next_steps'].map(field => [field, unique(entries.flatMap(entry => entry[field]))])),
    source_refs: unique(entries.flatMap(entry => entry.source_refs.map(ref => `ref-${hash([entry.source_id, ref]).slice(0, 48)}`))),
    sourceEntries: entries, coverage: combinedCoverage(entries), provisional: entries.some(entry => entry.provisional), anchor: combinedAnchor(entries), integrated: false,
  }));
}

function loadIntegratedDays(index, segments, predicate, projectId = null) {
  return index.days.filter(day => predicate(day.date) && (!projectId || day.projects.some(row => row.project_id === projectId))).map(day => ({
    ...day, integrated: true, content_revision: hash(day),
    projects: day.projects.filter(row => index.projects.has(row.project_id) && (!projectId || row.project_id === projectId)).map(row => {
      const metadata = index.projects.get(row.project_id);
      const segment = segments.find(segment => segment.project_id === row.project_id && segment.start <= day.date && segment.end >= day.date);
      const counts = row.sourceEntries.map(entry => index.messageCounts.get(`${entry.source_id}/${day.date}/${entry.project_id}`) || { source_id: entry.source_id, source_name: entry.source_name, project_id: entry.project_id, source_refs: entry.source_refs, user_message_count: null });
      return { ...metadata, ...row, project_name: metadata.name, message_count: displayMessageCount(counts), segment_id: segment?.id || null };
    }),
  }));
}

function publishedAnchor(source, day, original) {
  const saved = source.display?.anchors?.[day.date]?.[original.project_id];
  if (!saved || saved.summary_hash !== hash(original) || saved.input_hash !== day.input_hash || !Number.isFinite(saved.fraction) || !Number.isSafeInteger(saved.count) || saved.count < 0 || !['message', 'session', 'missing'].includes(saved.source)) return missingAnchor();
  return { fraction: Math.max(0, Math.min(1, saved.fraction)), source: typeof saved.source === 'string' ? saved.source : 'missing', approximate: Boolean(saved.approximate), count: saved.count };
}

function publishedRowMetadata(source, day, original, canonical) {
  const metadata = publishedMetadata(source, canonical), saved = source.display?.anchors?.[day.date]?.[original.project_id];
  if (saved?.summary_hash === hash(original) && saved.input_hash === day.input_hash) {
    if (['codex_project', 'external', 'unknown'].includes(saved.kind)) metadata.kind = saved.kind;
    if (typeof saved.membership_status === 'string') metadata.membership_status = saved.membership_status;
  }
  return metadata;
}

function combinedAnchor(entries) {
  const anchors = entries.map(entry => entry.anchor).filter(anchor => anchor.source !== 'missing' && anchor.count > 0);
  if (!anchors.length) return missingAnchor();
  const count = anchors.reduce((sum, anchor) => sum + anchor.count, 0);
  const approximate = anchors.some(anchor => anchor.approximate);
  return { fraction: anchors.reduce((sum, anchor) => sum + anchor.fraction * anchor.count, 0) / count, source: approximate ? 'session' : 'message', approximate, count };
}

function combinedCoverage(entries) {
  const sources = entries.map(entry => ({ source_id: entry.source_id, coverage: entry.coverage || { status: 'unknown' }, provisional: Boolean(entry.provisional) }));
  const statuses = sources.map(source => source.coverage.status);
  const status = statuses.includes('partial') ? 'partial' : statuses.every(status => status === 'complete') ? 'complete' : 'unknown';
  return { status, sources };
}

async function loadPublishedDays(index, segments, predicate, projectId = null) {
  const dates = new Map();
  for (const { source, files, redirects, ids, byId } of index.indices) {
    for (const cached of files.values()) {
      if (!predicate(cached.date)) continue;
      const day = await readJson(path.join(source.root, 'days', cached.date + '.json'));
      if (!day) continue;
      if (!dates.has(day.date)) dates.set(day.date, { entries: [], projects: new Map(), revisions: [] });
      const date = dates.get(day.date);
      date.entries.push({ source_id: source.sourceId, coverage: day.coverage, provisional: day.provisional });
      date.revisions.push([source.sourceId, hash(day)]);
      const local = new Map();
      for (const original of day.projects || []) {
        const canonical = redirects.get(original.project_id) || original.project_id, id = ids.get(canonical);
        if (!id) continue;
        const metadata = publishedRowMetadata(source, day, original, canonical);
        const entry = { ...original, ...metadata, source_id: source.sourceId, source_name: source.label, producer: source.metadata?.kind || source.metadata?.type || source.metadata?.producer || null, project_id: canonical, project_name: byId.get(canonical)?.name || original.project_name, model: day.model || null, reasoning_effort: day.reasoning_effort || null, generated_at: day.generated_at || null, coverage: day.coverage || { status: 'unknown' }, provisional: Boolean(day.provisional), anchor: publishedAnchor(source, day, original) };
        const countEntry = messageCountEntry(source, day, original);
        if (!local.has(canonical)) local.set(canonical, { id, entry, countEntries: [countEntry] });
        else {
          local.get(canonical).countEntries.push(countEntry);
          const existing = local.get(canonical).entry;
          existing.brief = unique([existing.brief, entry.brief]).filter(Boolean).join('；');
          for (const field of ['work', 'results', 'blockers', 'next_steps', 'source_refs']) existing[field] = unique([...(existing[field] || []), ...(entry[field] || [])]);
          existing.anchor = combinedAnchor([existing, entry]);
        }
      }
      for (const { id, entry, countEntries } of local.values()) {
        if (!date.projects.has(id)) date.projects.set(id, []);
        date.projects.get(id).push({ entry, countEntries });
      }
    }
  }
  return [...dates.entries()].sort(([a], [b]) => a.localeCompare(b)).filter(([, day]) => !projectId || day.projects.has(projectId)).map(([date, day]) => ({
    date, provisional: day.entries.some(entry => entry.provisional), coverage: combinedCoverage(day.entries), content_revision: hash({ publications: day.revisions, projects: [...day.projects] }),
    projects: [...day.projects].filter(([id]) => index.projects.has(id) && (!projectId || id === projectId)).map(([id, records]) => {
      const entries = records.map(record => record.entry);
      const metadata = index.projects.get(id), segment = segments.find(segment => segment.project_id === id && segment.start <= date && segment.end >= date);
      const fields = Object.fromEntries(['work', 'results', 'blockers', 'next_steps'].map(field => [field, entries.flatMap(entry => entry[field] || [])]));
      return { ...metadata, ...fields, project_id: id, project_name: metadata.name, brief: entries.length > 1 ? entries.map(entry => `${entry.source_name}：${entry.brief || ''}`).join('；') : entries[0].brief, source_refs: entries.flatMap(entry => (entry.source_refs || []).map(ref => `${entry.source_id}/${ref}`)), sourceEntries: entries, message_count: displayMessageCount(records.flatMap(record => record.countEntries)), coverage: combinedCoverage(entries), provisional: entries.some(entry => entry.provisional), anchor: combinedAnchor(entries), segment_id: segment?.id || null };
    }),
  }));
}

async function savedSnapshot(config, boundary) {
  const file = path.join(config.runtimeRoot, 'snapshot.json');
  const info = await fs.stat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!info) return new Map();
  const fingerprint = statKey(info), cached = snapshotCaches.get(file);
  const boundaryKey = `${boundary.day_boundary_hour}:${boundary.day_boundary_version}:${boundary.timezone}`;
  if (cached?.fingerprint === fingerprint && cached.boundaryKey === boundaryKey) return cached.days;
  const value = await readJson(file);
  // A midnight source must never be used as 04:00 evidence after migration.
  const hour = value?.day_boundary_hour ?? 0;
  const version = value?.day_boundary_version || 'local-0000-v1';
  const valid = hour === boundary.day_boundary_hour && version === boundary.day_boundary_version && (!value.timezone || value.timezone === boundary.timezone);
  const days = new Map(valid && Array.isArray(value.days) ? value.days.filter(day => Array.isArray(day.messages) && day.inputHash === hash({ version: 4, messages: day.messages, coverage: day.coverage })).map(day => [day.date, day]) : []);
  snapshotCaches.set(file, { fingerprint, boundaryKey, days });
  return days;
}

export function projectAnchor(config, published, project, saved, boundaryHour = 4, classify = null) {
  return messageTimeAnchor(published, project, saved, classify, { timezone: config.timezone || 'Asia/Shanghai', boundaryHour });
}

function canonicalProjects(day, index) {
  const result = new Map();
  for (const original of day.projects || []) {
    const id = index.redirects.get(original.project_id) || original.project_id;
    if (!index.projects.has(id)) continue;
    const row = { ...original, project_id: id, project_name: index.projects.get(id).name, _source_ids: [original.project_id], _message_count_entries: [messageCountEntry(index.source, day, original)] };
    const existing = result.get(id);
    if (!existing) { result.set(id, row); continue; }
    existing.brief = unique([existing.brief, row.brief]).filter(Boolean).join('；');
    existing._source_ids.push(...row._source_ids);
    existing._message_count_entries.push(...row._message_count_entries);
    for (const field of ['work', 'results', 'blockers', 'next_steps', 'source_refs']) existing[field] = unique([...(existing[field] || []), ...(row[field] || [])]);
  }
  return [...result.values()].map(({ _message_count_entries, ...row }) => ({ ...row, ...index.catalog.classifyProjectRow(row), message_count: displayMessageCount(_message_count_entries) }));
}

async function loadUneditedDays(config, index, segments, predicate, projectId = null) {
  if (index.integrated) return loadIntegratedDays(index, segments, predicate, projectId);
  if (index.multi) return loadPublishedDays(index, segments, predicate, projectId);
  const snapshot = await savedSnapshot(config, index.boundary);
  const material = await loadUserCountMaterials(config);
  const days = [];
  const byProject = new Map();
  for (const segment of segments) {
    if (!byProject.has(segment.project_id)) byProject.set(segment.project_id, []);
    byProject.get(segment.project_id).push(segment);
  }
  for (const cached of index.files.values()) {
    if (!predicate(cached.date) || projectId && !cached.projects.some(project => (index.redirects.get(project.id) || project.id) === projectId)) continue;
    const day = await readJson(path.join(index.root, 'days', cached.date + '.json'));
    if (!day) continue;
    const projects = canonicalProjects(day, index).filter(project => !projectId || project.project_id === projectId).map(project => {
      const anchor = projectAnchor({ ...config, timezone: index.boundary.timezone }, day, project, snapshot.get(day.date), index.boundary.day_boundary_hour, material.classify);
      const segment = byProject.get(project.project_id)?.find(segment => segment.start <= day.date && segment.end >= day.date);
      const { _source_ids, ...published } = project;
      return { ...published, anchor, segment_id: segment?.id || null };
    });
    if (projectId && !projects.length) continue;
    days.push({ date: day.date, provisional: day.provisional, coverage: day.coverage, content_revision: hash(day), projects });
  }
  return days;
}

async function loadDays(config, index, segments, predicate, projectId = null) {
  if (index.unmergedIndex) {
    const original = index.unmergedIndex;
    const originalSegments = activitySegments(original.activities, segments.at(-1)?.end || original.last);
    const raw = await loadUneditedDays(config, original, originalSegments, predicate);
    return withDiarySourceLabels(index, await overlayMergedDays(config, index, raw, segments, predicate, projectId));
  }
  const days = await loadUneditedDays(config, index, segments, predicate, projectId);
  const options = { sourceId: config.sourceId, aliases: index.redirects, versions: [index.snapshot, ...(index.snapshot?.versions || [])].filter(Boolean) };
  const manual = applyManualRecords(index.manual, days, index.projects, { predicate, projectId, ...options });
  for (const day of manual) for (const project of day.projects) if (project.manual) project.segment_id = segments.find(segment => segment.project_id === project.project_id && segment.start <= day.date && segment.end >= day.date)?.id || null;
  return withDiarySourceLabels(index, applyBubbleEdits(await readBubbleEditsDocument(config), manual, index.redirects, options));
}

async function overlayMergedDays(config, index, raw, segments, predicate, projectId = null) {
  const original = index.unmergedIndex, options = { sourceId: config.sourceId, aliases: original.redirects, versions: [index.snapshot, ...(index.snapshot?.versions || [])].filter(Boolean) };
  const edits = await readBubbleEditsDocument(config), merges = index.projectMergeDocument;
  let merged = applyManualRecords(original.manual, raw, original.projects, { predicate, ...options });
  const related = [], unrelated = [];
  for (const row of edits?.edits || []) if (predicate(row.date)) {
    const id = original.redirects.get(row.project_id) || row.project_id;
    (index.projectMerge.stamps.has(index.projectMerge.redirects.get(id) || id) ? related : unrelated).push(row);
  }
  merged = applyBubbleEdits({ edits: unrelated }, merged, original.redirects, options);
  // Apply each human edit to the membership it edited. An edit of A+B must
  // remain one replacement when B is later merged into C; applying it to raw B
  // would incorrectly append A's removed text again.
  for (const row of related.sort((a, b) => compareChangeStamps(a.version, b.version) || a.project_id.localeCompare(b.project_id) || a.date.localeCompare(b.date))) {
    if (!merged.some(day => day.date === row.date)) continue;
    const stage = mergeProjectIndex(original, { schema_version: 1, merges: (merges?.merges || []).filter(merge => compareChangeStamps(merge.version, row.version) <= 0) }, index.projectSeparationDocument);
    merged = merged.map(day => day.date === row.date ? applyBubbleEdits({ edits: [row] }, mergeProjectDays([day], stage), stage.redirects, { ...options, aliases: stage.redirects })[0] : day);
  }
  merged = mergeProjectDays(merged, index);
  const deleted = (id, date) => {
    const stamp = index.projectMerge.stamps.get(id);
    if (!stamp) return false;
    return ['deleted_projects', 'deleted_diaries'].some(type => (original.manual?.[type] || []).some(row => row.project_id === id && !row.restored && (type === 'deleted_projects' || row.date === date) && compareChangeStamps(row.version, stamp) > 0));
  };
  return merged.map(day => ({ ...day, projects: day.projects.filter(row => index.projects.has(row.project_id) && (!projectId || row.project_id === projectId) && !deleted(row.project_id, day.date)).map(row => ({ ...row, segment_id: segments.find(segment => segment.project_id === row.project_id && segment.start <= day.date && segment.end >= day.date)?.id || null })) })).filter(day => !projectId || day.projects.length);
}

function clipSegment(segment, from, to) {
  return { ...segment, display_start: segment.start < from ? from : segment.start, display_end: segment.end > to ? to : segment.end, clipped_start: segment.start < from, clipped_end: segment.end > to };
}

function projectAliases(index) {
  return Object.fromEntries([...index.redirects].filter(([from, to]) => from !== to && !index.projects.has(from) && index.projects.has(to)).sort(([one], [two]) => one.localeCompare(two)));
}

/** Referenced projects retain catalog descriptors across integration partitions.
 * Only the selected version and its validated parents can supply those labels;
 * individual todos continue to store identities rather than display snapshots.
 */
function referenceProjects(snapshot) {
  if (!snapshot) return [];
  const versions = new Map((snapshot.versions || []).map(version => [version.manifest.version, version]));
  versions.set(snapshot.manifest.version, snapshot);
  const visited = new Set(), descriptors = new Map();
  let pending = [snapshot.manifest.version];
  while (pending.length) {
    const next = [];
    const level = [...new Set(pending)].filter(id => !visited.has(id)).map(id => versions.get(id)).filter(Boolean)
      .sort((one, two) => Date.parse(two.manifest.generated_at) - Date.parse(one.manifest.generated_at) || one.manifest.version.localeCompare(two.manifest.version));
    for (const version of level) {
      visited.add(version.manifest.version);
      next.push(...version.manifest.parent_versions);
      for (const project of version.projects) {
        const members = project.members.map(member => typeof member === 'string' ? member : member.source_id + '/' + member.project_id).sort();
        const key = JSON.stringify([project.id, members]);
        if (!descriptors.has(key)) descriptors.set(key, { id: project.id, name: project.name, kind: project.kind, members });
      }
    }
    pending = next;
  }
  for (const project of snapshot.manifest.reference_projects || []) {
    const members = [...project.members].sort(), key = JSON.stringify([project.id, members]);
    if (!descriptors.has(key)) descriptors.set(key, { ...project, members });
  }
  return [...descriptors.values()];
}

/** Full current project identities, independent of a visible timeline range.
 * Only validated, unambiguous source and published-parent aliases are exposed;
 * names are presentation and never establish identity.
 */
function projectCatalog(index) {
  const accepted = new Map();
  const accept = (id, member) => {
    id = index.redirects.get(id) || id;
    if (!index.projects.has(id)) return;
    if (!accepted.has(id)) accepted.set(id, new Set());
    accepted.get(id).add(member);
  };
  // Redirects belong to one published source. An unqualified project alias
  // cannot safely repair a saved source-member identity on another device.
  if (index.indices) for (const { source, redirects, ids } of index.indices) {
    for (const [from, to] of redirects) accept(ids.get(to), source.sourceId + '/' + from);
  }
  else if (index.integrated) {
    const byMember = new Map(index.snapshot.projects.flatMap(project => project.members.map(member => [typeof member === 'string' ? member : member.source_id + '/' + member.project_id, project.id])));
    for (const [from, to] of index.memberRedirects) accept(byMember.get(to), from);
  }
  else if (index.source) for (const [from, to] of index.redirects) accept(to, index.source.sourceId + '/' + from);
  const projects = [...index.projects.values()].map(project => {
    // Use the entire effective history, never just the visible month/segment.
    const dates = unique(index.activities.get(project.id) || []).sort();
    return {
      ...project, user_created: Boolean(project.manual),
      activity_day_count: dates.length, first_active_day: dates[0] || null, last_active_day: dates.at(-1) || null,
      sources: project.sources || (index.source ? [{ source_id: index.source.sourceId, project_id: project.id }] : []),
      ...(accepted.has(project.id) ? { identity_members: unique([...(project.identity_members || []), ...accepted.get(project.id)]).sort() } : {}),
    };
  });
  return { projects: sortDiaryProjects(projects), aliases: projectAliases(index), reference_projects: referenceProjects(index.snapshot).map(project => ({ ...project, name: index.projects.get(index.redirects.get(project.id) || project.id)?.name || project.name })) };
}

export async function readProjectCatalog(config) {
  return projectCatalog(await activityIndex(config));
}

/** Legacy all-days API shares the effective identities and manual display edits. */
export async function readTimelineDays(config) {
  const index = await activityIndex(config);
  return { days: await loadDays(config, index, [], () => true), ...projectCatalog(index), ...index.boundary, ...index.revision };
}

export async function readTimeline(config, { from, to, now = new Date() } = {}) {
  const index = await activityIndex(config);
  const today = diaryToday({ ...config, timezone: index.boundary.timezone }, now, index.boundary.day_boundary_hour);
  if (from == null && to == null) { to = today; from = addDays(to, -30); }
  else if (from == null && validDate(to)) from = addDays(to, -30);
  else if (to == null && validDate(from)) to = addDays(from, 30);
  if (!validDate(from) || !validDate(to) || to < from || ordinal(to) - ordinal(from) > 30) throw invalidRange();
  const all = activitySegments(index.activities, today);
  const segments = all.filter(segment => segment.start <= to && segment.end >= from).map(segment => clipSegment(segment, from, to));
  const ids = new Set(segments.map(segment => segment.project_id));
  const catalog = projectCatalog(index);
  return {
    from, to, today, range: { from: index.first || today, to: index.last > today ? index.last : today },
    ...index.boundary, requested_day_boundary_hour: 4, migration_pending: index.boundary.day_boundary_hour !== 4,
    ...index.revision,
    projects: sortDiaryProjects([...index.projects.values()].filter(project => ids.has(project.id))), project_catalog: catalog.projects, aliases: catalog.aliases, reference_projects: catalog.reference_projects,
    days: await loadDays(config, index, all, date => date >= from && date <= to), segments,
  };
}

export async function readProjectHistory(config, projectId, { now = new Date() } = {}) {
  if (typeof projectId !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(projectId)) return null;
  const index = await activityIndex(config), id = index.projects.has(projectId) ? projectId : index.redirects.get(projectId) || projectId;
  const project = index.projects.get(id);
  if (!project) return null;
  const today = diaryToday({ ...config, timezone: index.boundary.timezone }, now, index.boundary.day_boundary_hour), segments = activitySegments(new Map([[id, index.activities.get(id) || []]]), today);
  const catalog = projectCatalog(index);
  return {
    project, today, range: { from: segments[0]?.start || today, to: segments.at(-1)?.end || today }, project_catalog: catalog.projects, aliases: catalog.aliases, reference_projects: catalog.reference_projects,
    ...index.boundary, requested_day_boundary_hour: 4, migration_pending: index.boundary.day_boundary_hour !== 4,
    ...index.revision,
    days: await loadDays(config, index, segments, () => true, id), segments,
  };
}

function canonicalDiaryDay(index, day) {
  for (const project of day.projects || []) {
    const id = index.redirects.get(project.project_id) || project.project_id;
    if (!index.projects.has(id) && (!index.manual || !manualProjectDeleted(index.manual, id))) index.projects.set(id, { id, name: project.project_name });
  }
  return { ...day, ...index.boundary, ...index.revision, content_revision: hash(day), projects: canonicalProjects(day, index).map(({ _source_ids, ...project }) => project) };
}

/** Resolve one effective version for both detail facts and canonical project IDs. */
export async function readTimelineDay(config, date, loader = readDay, applyEdits = true) {
  if (!validDate(date)) return null;
  const index = await activityIndex(config);
  const display = day => day ? withDiarySourceLabels(index, [day])[0] : null;
  if (index.unmergedIndex) {
    const original = index.unmergedIndex;
    let raw;
    if (original.integrated) raw = loadIntegratedDays(original, [], value => value === date);
    else if (original.multi) raw = await loadPublishedDays(original, [], value => value === date);
    else { const day = await loader({ ...config, effectiveRoot: original.root }, date); raw = day ? [canonicalDiaryDay(original, day)] : []; }
    const days = applyEdits ? await overlayMergedDays(config, index, raw, [], value => value === date) : mergeProjectDays(raw, index);
    return display(days[0] ? { ...days[0], ...index.boundary, ...index.revision } : null);
  }
  const apply = async day => {
    if (!applyEdits) return display(day);
    const options = { sourceId: config.sourceId, aliases: index.redirects, versions: [index.snapshot, ...(index.snapshot?.versions || [])].filter(Boolean) };
    const days = applyManualRecords(index.manual, day ? [day] : [], index.projects, { predicate: value => value === date, ...options });
    const effective = applyBubbleEdits(await readBubbleEditsDocument(config), days, index.redirects, options)[0];
    return display(effective ? { ...effective, ...index.boundary, ...index.revision } : null);
  };
  if (index.integrated) {
    const day = loadIntegratedDays(index, [], value => value === date)[0];
    return apply(day ? { ...day, ...index.boundary, ...index.revision } : null);
  }
  if (index.multi) {
    const day = (await loadPublishedDays(index, [], value => value === date))[0];
    return apply(day ? { ...day, ...index.boundary, ...index.revision } : null);
  }
  const day = await loader({ ...config, effectiveRoot: index.root }, date);
  return apply(day ? canonicalDiaryDay(index, day) : null);
}

export const readSourceTimelineDay = (config, date) => readTimelineDay(config, date, readDay, false);
