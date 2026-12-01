import { projectNameKey } from '../shared/project-names.mjs';
import { diaryItems } from '../shared/diary-items.js';

export const PROJECT_DISPLAY_NAMES_VERSION = 2;
const compare = (one, two) => one < two ? -1 : one > two ? 1 : 0;

function platformLabel(value) {
  if (/\b(?:windows|win32)\b/i.test(value)) return 'win';
  if (/\blinux\b/i.test(value)) return 'linux';
  if (/\b(?:macos|darwin|mac os)\b/i.test(value)) return 'mac';
  return null;
}

function pathPlatform(value) {
  if (typeof value !== 'string' || /[\r\n\0]/.test(value)) return null;
  const directory = value.replaceAll('\\', '/').replace(/^\/\/\?\/UNC\//i, '//').replace(/^\/\/\?\//, '');
  if (/(?:^|\/)\.chatgpt-projects(?:\/|$)/i.test(directory)) return null;
  if (/^[a-z]:\/|^\/\/[^/]+\/[^/]+/i.test(directory)) return 'win';
  if (/^\/Users\//.test(directory)) return 'mac';
  if (/^\/(?:home|root)(?:\/|$)/.test(directory)) return 'linux';
  return null;
}

function onlyPlatform(platforms) {
  const labels = new Set(platforms.filter(Boolean));
  return labels.size === 1 ? [...labels][0] : null;
}

/** Infer source labels from published metadata and paths, never the reader's host. */
export function addProjectSourceLabels(labels, source, registry) {
  const kind = source.metadata?.kind || source.metadata?.type || '';
  const agent = /^(codex|cursor|chatgpt|imported)(?:-|$)/i.exec(kind)?.[1]?.toLowerCase()
    || /^(codex|cursor|chatgpt|imported)(?:-|$)/i.exec(source.sourceId || '')?.[1]?.toLowerCase()
    || (/^[a-z][a-z0-9-]{0,31}$/.test(kind) ? kind : 'source');
  const explicit = platformLabel(source.metadata?.device_os || '');
  const perProject = registry.map(project => {
    const platforms = (project.paths || []).map(pathPlatform).filter(Boolean);
    return { project, platform: onlyPlatform(platforms), ambiguous: new Set(platforms).size > 1 };
  });
  const inferred = onlyPlatform(perProject.map(row => row.platform));
  const label = platform => platform ? `${platform}-${agent}` : agent;
  const sourceLabel = label(explicit || inferred);
  labels.set(`${source.sourceId}/`, sourceLabel);
  for (const { project, platform, ambiguous } of perProject) labels.set(`${source.sourceId}/${project.id}`, label(explicit || platform || (!ambiguous && inferred)));
  return labels;
}

function labelsForEntries(index, entries) {
  const labels = {}, groups = new Map();
  for (const entry of entries) {
    const key = `${entry.source_id}/${entry.project_id}`;
    const label = index.projectSourceLabels?.get(key) || index.projectSourceLabels?.get(entry.source_id + '/') || entry.producer || 'source';
    labels[key] = label;
    if (!groups.has(label)) groups.set(label, new Set());
    groups.get(label).add(entry.source_id);
  }
  for (const [key, label] of Object.entries(labels)) {
    const sources = [...groups.get(label)].sort(compare);
    if (sources.length < 2) continue;
    const slots = sources.map(source => /^d[a-f0-9]{32}-[a-z][a-z0-9-]*-([1-9][0-9]*)$/.exec(source)?.[1]);
    const source = key.slice(0, key.indexOf('/'));
    labels[key] = `${label}-${slots.every(Boolean) && new Set(slots).size === slots.length ? slots[sources.indexOf(source)] : sources.indexOf(source) + 1}`;
  }
  return labels;
}

/** Read-only source hints; persisted sourceEntries and human text stay exact. */
export function withDiarySourceLabels(index, days) {
  return days.map(day => ({ ...day, projects: day.projects.map(project => {
    const entries = project.sourceEntries || (project.source_id ? [project] : index.source && !project.manual ? [{ ...project, source_id: index.source.sourceId }] : []);
    return { ...project, items: diaryItems({ ...project, sourceEntries: entries }), source_labels: labelsForEntries(index, entries) };
  }) }));
}

function identityMembers(project, singleSource) {
  const memberKey = member => typeof member === 'string' ? member : `${member.source_id}/${member.project_id}`;
  const members = new Set((project.members || []).map(memberKey));
  for (const source of project.sources || []) members.add(`${source.source_id}/${source.project_id}`);
  if (!members.size && singleSource && !project.manual) members.add(`${singleSource.sourceId}/${project.id}`);
  return [...members].sort(compare);
}

function originalProjects(project, index) {
  const members = identityMembers(project, index.source).map(member => {
    const identity = index.publishedKeys?.get(member)?.identity;
    return identity && !identity.topic_redirect ? { member, identity } : null;
  }).filter(Boolean);
  if (members.length < 2) return null;
  const labels = labelsForEntries(index, members.map(({ member }) => { const [source_id, project_id] = member.split('/'); return { source_id, project_id }; }));
  const taken = new Set(), occupied = new Set(members.map(({ identity }) => projectNameKey(identity.name)));
  return members.map(({ member, identity }) => {
    const [source_id, project_id] = member.split('/');
    let displayName = identity.name;
    if (taken.has(projectNameKey(displayName))) {
      let number = 2;
      do { displayName = `${identity.name} (${number++})`; } while (occupied.has(projectNameKey(displayName)) || taken.has(projectNameKey(displayName)));
    }
    taken.add(projectNameKey(displayName));
    return { source_id, project_id, name: identity.name, ...(displayName !== identity.name ? { display_name: displayName } : {}), source_label: labels[member] };
  });
}

/** Disambiguate the effective catalog without changing any published name or identity. */
export function withProjectDisplayNames(index) {
  const byName = new Map(), projects = new Map(index.projects);
  for (const project of index.projects.values()) {
    const originals = originalProjects(project, index);
    if (originals) projects.set(project.id, { ...project, original_projects: originals });
    const key = projectNameKey(project.name);
    if (!key) continue;
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(project);
  }
  const duplicates = [...byName.values()].filter(projects => projects.length > 1);
  const occupied = new Set(byName.keys());
  const nextNumbers = new Map();
  for (const group of duplicates.sort((one, two) => compare(projectNameKey(one[0].name), projectNameKey(two[0].name)))) {
    const ordered = group.map(project => {
      const members = identityMembers(project, index.source);
      return { project, members, detached: members.length === 1 && Boolean(index.publishedKeys?.get(members[0])?.detached),
        date: (index.activities.get(project.id) || []).reduce((first, date) => date < first ? date : first, '9999-12-31') };
    }).sort((one, two) => Number(one.detached) - Number(two.detached)
      || compare(one.date, two.date)
      || Number(two.members.length > 1) - Number(one.members.length > 1)
      || compare(one.members[0] || one.project.id, two.members[0] || two.project.id)
      || compare(one.project.id, two.project.id));

    for (const { project } of ordered.slice(1)) {
      const base = project.name, key = projectNameKey(base);
      let number = nextNumbers.get(key) || 2, name = `${base} (${number})`;
      while (occupied.has(projectNameKey(name))) name = `${base} (${++number})`;
      occupied.add(projectNameKey(name));
      nextNumbers.set(key, number + 1);
      projects.set(project.id, { ...projects.get(project.id), name, base_name: project.name });
    }
  }
  return { ...index, projects };
}
