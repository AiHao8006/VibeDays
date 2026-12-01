import { readManualRecordsDocument } from './manual-records.mjs';
import { readBubbleEditsDocument } from './bubble-edits.mjs';
import { getFeatures } from './extensions.mjs';
import { hash } from './common.mjs';
import { compareChangeStamps } from './preferences.mjs';
import { readProjectMergesDocument } from './project-merges.mjs';
import { activeProjectSeparationRows, readProjectSeparationsDocument } from './project-separations.mjs';

/** Human maintenance belongs to sidecars, never to immutable source/model facts. */
export function userMaintenance(operation, fields) {
  return { actor: 'user', fields: [...fields], operation };
}

export function validUserMaintenance(value, operation, fields) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).sort().join(',') === 'actor,fields,operation'
    && value.actor === 'user' && value.operation === operation
    && Array.isArray(value.fields) && value.fields.join(',') === fields.join(','));
}

/**
 * Known legacy manual-only formats are human evidence too. Loading protection
 * neither rewrites them nor infers a human edit from ordinary AI source rows.
 * The caller may supply a validated snapshot to avoid circular timeline reads.
 */
export async function readUserMaintenance(config, { snapshot, input } = {}) {
  // Collectors keep unfinished source days private. Human-owned identities
  // resolve against the same published tree that owns their shared sidecars.
  const publishedConfig = config.writerDataRoot ? { ...config, dataRoot: config.writerDataRoot, effectiveRoot: undefined } : config;
  const [manual, edits, merges, separations] = config.writerDataRoot || config.dataRoot ? await Promise.all([readManualRecordsDocument(config), readBubbleEditsDocument(config), readProjectMergesDocument(config), readProjectSeparationsDocument(config)]) : [null, null, null, null];
  const extensionRows = config.writerDataRoot || config.dataRoot ? (await Promise.all(getFeatures(config).filter(feature => feature.userMaintenance?.read).map(feature => feature.userMaintenance.read({ config })))).flat() : [];
  const names = new Set([...(manual?.projects || []).map(row => row.id), ...(manual?.project_names || []).map(row => row.project_id)]);
  const removed = new Set((manual?.deleted_projects || []).filter(row => !row.restored).map(row => row.project_id));
  const touched = new Set([...names, ...removed, ...[...(manual?.diaries || []), ...(manual?.deleted_diaries || []), ...(edits?.edits || [])].map(row => row.project_id)]);
  const groupingIds = new Set(), groupingMembers = new Set();
  for (const row of merges?.merges || []) if (!row.restored) {
    groupingIds.add(row.project_id); groupingIds.add(row.target_id); names.add(row.target_id);
    for (const member of [...row.members, ...row.target_members]) groupingMembers.add(member);
  }
  for (const row of activeProjectSeparationRows(separations).values()) {
    groupingIds.add(row.project_id);
    for (const member of [row.member_key, ...row.remaining_members]) groupingMembers.add(member);
  }
  for (const id of groupingIds) touched.add(id);
  for (const row of extensionRows) touched.add(row.project_id);
  if (snapshot === undefined && touched.size) snapshot = await (await import('./integration.mjs')).readIntegrationSnapshot(publishedConfig);
  input ||= snapshot?.currentInput;
  if (!input && touched.size && config.sourceId) input = await (await import('./integration.mjs')).collectIntegrationInput(publishedConfig);
  const members = new Map(), aliases = new Map();
  const alias = (from, to) => { if (!aliases.has(from)) aliases.set(from, to); else if (aliases.get(from) !== to) aliases.set(from, null); };
  for (const project of snapshot?.projects || []) {
    members.set(project.id, new Set(project.members));
    for (const member of project.members) {
      alias(member, project.id); alias(member.split('/')[1], project.id);
    }
  }
  // Historical same-ID ancestry supplies returning members while leaving
  // genuinely retired/split IDs unresolved instead of guessing a new owner.
  for (const version of snapshot?.versions || []) for (const project of version.projects || []) if (members.has(project.id)) {
    for (const member of project.members) members.get(project.id).add(member);
  }
  const rawGroups = new Map();
  if (touched.size && input?.sources?.length) {
    const { publishedProjectKeys } = await import('./timeline.mjs');
    const registries = new Map(input.sources.map(source => [source.sourceId, source.projects]));
    const publishedKeys = publishedProjectKeys(config, input.sources, registries, snapshot?.projects);
    for (const source of input.sources) {
      const registry = new Map(source.projects.map(project => [project.id, project]));
      for (const project of source.projects) {
        let id = project.id; const visited = new Set();
        while (registry.get(id)?.topic_redirect && !visited.has(id)) { visited.add(id); id = registry.get(id).topic_redirect; }
        const shown = source.display.projects.find(row => row.project_id === id) || {}, member = source.sourceId + '/' + project.id;
        const metadata = { ...shown, kind: ['workspace', 'cursor_project'].includes(shown.kind) ? 'codex_project' : shown.kind || (id.startsWith('topic-') ? 'external' : 'unknown') };
        const rawId = 'project-' + hash(publishedKeys.get(source.sourceId + '/' + id).key).slice(0, 24), canonical = aliases.get(member) || rawId;
        alias(rawId, canonical); alias(member, canonical); alias(project.id, canonical);
        if (!members.has(canonical)) members.set(canonical, new Set()); members.get(canonical).add(member);
        if (!rawGroups.has(rawId)) rawGroups.set(rawId, { id: rawId, name: registry.get(id)?.name || project.name, kind: ['codex_project', 'external', 'unknown'].includes(metadata.kind) ? metadata.kind : 'unknown', members: [], evidence: ['Published source identity retained for a human-maintained record.'], certainty: 'independent' });
        rawGroups.get(rawId).members.push(member);
      }
    }
  }
  for (const row of manual?.project_names || []) {
    const candidates = new Set((row.members || []).map(member => aliases.get(member)).filter(Boolean));
    if (candidates.size === 1) aliases.set(row.project_id, [...candidates][0]);
  }
  // Saved legacy IDs carry no source selection: only an unambiguous published
  // alias may bind them. A record writer identifies who saved a choice, not
  // which same-named source member that person selected. Runtime source rows
  // can instead supply their exact source/project identity.
  const resolve = (project, source) => source && aliases.get(source + '/' + project) || (members.has(project) ? project : aliases.get(project) || project);
  const canonicalTouched = new Set([...touched].map(id => resolve(id)));
  const canonicalNames = new Set([...names].map(id => resolve(id))), canonicalRemoved = new Set([...removed].map(id => resolve(id)));
  const canonicalContent = new Set([...(manual?.diaries || []), ...(manual?.deleted_diaries || []), ...(edits?.edits || [])].map(row => resolve(row.project_id) + '/' + row.date));
  const contentRows = new Map(), deletedDates = new Map();
  for (const row of [...(manual?.diaries || []), ...(edits?.edits || [])]) {
    const id = resolve(row.project_id), key = id + '/' + row.date, previous = contentRows.get(key);
    if (!previous || compareChangeStamps(row.version, previous.version) > 0) contentRows.set(key, { ...row, project_id: id });
  }
  for (const row of manual?.deleted_diaries || []) {
    const key = resolve(row.project_id) + '/' + row.date;
    const created = (manual?.diaries || []).find(item => resolve(item.project_id) + '/' + item.date === key);
    if (!row.restored && (!created || compareChangeStamps(row.version, created.version) >= 0)) deletedDates.set(key, row);
  }
  const protectedMembers = new Set([...canonicalTouched].flatMap(id => [...(members.get(id) || [])]));
  for (const row of manual?.project_names || []) for (const member of row.members || []) protectedMembers.add(member);
  for (const member of groupingMembers) protectedMembers.add(member);
  return {
    revision: hash({ manual, edits, ...(merges ? { merges } : {}), ...(separations ? { separations } : {}), extensions: extensionRows }),
    rawGroups: [...rawGroups.values()].filter(project => canonicalTouched.has(project.id) && aliases.get(project.id) === project.id && !snapshot?.projects?.some(saved => saved.id === project.id)),
    touched: canonicalTouched, protectedMembers, groupingMembers, groupingIds: new Set([...groupingIds].map(id => resolve(id))),
    aliases: new Map([...aliases].filter(([, id]) => id)),
    content: (project, date, source) => contentRows.get(resolve(project, source) + '/' + date) || null,
    recordDeleted: (project, date, source) => canonicalRemoved.has(resolve(project, source)) || deletedDates.has(resolve(project, source) + '/' + date),
    nameProtected: (project, source) => canonicalNames.has(resolve(project, source)),
    identityProtected: (project, source) => groupingMembers.has(`${source}/${project}`) || canonicalTouched.has(resolve(project, source)),
    contentProtected: (project, date, source) => canonicalRemoved.has(resolve(project, source)) || canonicalContent.has(resolve(project, source) + '/' + date),
  };
}
