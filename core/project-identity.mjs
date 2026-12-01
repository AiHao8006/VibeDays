import path from 'node:path';
import { normalizeRepositoryIdentity } from '../shared/repository-identity.mjs';
import { projectNameKey } from '../shared/project-names.mjs';

export const repositoryIdentity = value => normalizeRepositoryIdentity(value) || (typeof value === 'string' ? normalizeRepositoryIdentity('https://' + value) : null);

/** Compare published paths without resolving them on the integrating machine.
 * Windows aliases are case insensitive; POSIX paths retain their case. Work
 * storage directories identify conversations, rather than engineering projects.
 */
export function projectDirectoryIdentity(value) {
  if (typeof value !== 'string' || !value || /[\r\n\0]/.test(value)) return null;
  let directory = value.replaceAll('\\', '/');
  if (/^\/\/\?\/UNC\//i.test(directory)) directory = '//' + directory.slice(8);
  else directory = directory.replace(/^\/\/\?\//, '');
  let normalized;
  if (/^[a-z]:\//i.test(directory)) {
    normalized = path.win32.normalize(directory).replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
    if (/^[a-z]:$/i.test(normalized)) return null;
  } else if (/^\/\/[^/]+\/[^/]+/.test(directory)) {
    normalized = path.win32.normalize(directory).replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
    if (normalized.split('/').filter(Boolean).length < 3) return null;
  } else if (directory.startsWith('/') && !directory.startsWith('//')) {
    normalized = path.posix.normalize(directory).replace(/\/+$/, '');
    if (!normalized) return null;
  } else return null;
  if (/(?:^|\/)\.chatgpt-projects\/g-p-[0-9a-f]{32}(?:\/|$)/i.test(normalized)) return null;
  return normalized;
}

export function conflictingProjectIdentities(projects) {
  const logical = [...new Set(projects.map(project => project.logical_project_id).filter(Boolean))];
  const repositories = new Set(projects.map(project => repositoryIdentity(project.repository)).filter(Boolean));
  return logical.length > 1 || repositories.size > 1 && !(logical.length === 1 && projects.every(project => project.logical_project_id === logical[0]));
}

const physicalDirectories = project => (project.paths || []).map(projectDirectoryIdentity).filter(Boolean);
const engineeringProject = project => project.kind === 'codex_project' || physicalDirectories(project).length > 0;
export function sameNativeProjectIdentity(left, right) {
  if (typeof left.native_project_identity === 'string' && /^[a-z][a-z0-9-]*:.{1,256}$/.test(left.native_project_identity) && left.native_project_identity === right.native_project_identity) return true;
  return Boolean(typeof left.codex_project_id === 'string' && /^[a-z0-9][a-z0-9_-]{0,127}$/i.test(left.codex_project_id) && left.codex_project_id === right.codex_project_id && /^[a-f0-9]{64}$/.test(left.native_scope || '') && left.native_scope === right.native_scope);
}

function identityComponents(projects, edges) {
  const parents = projects.map((_, index) => index);
  const root = index => parents[index] === index ? index : (parents[index] = root(parents[index]));
  for (const [one, two] of edges) parents[root(two)] = root(one);
  const groups = new Map();
  projects.forEach((project, index) => { const id = root(index); if (!groups.has(id)) groups.set(id, []); groups.get(id).push(index); });
  return [...groups.values()].filter(group => group.length > 1)
    .filter(group => !conflictingProjectIdentities(group.map(index => projects[index])))
    .map(group => group.map(index => projects[index].member_key).sort())
    .sort((one, two) => one.join('\0').localeCompare(two.join('\0')));
}

// Repository-derived IDs describe a checkout. A declared logical link can
// identify a project even when its repository or display name has changed.
export function declaredProjectLink(value) {
  const link = typeof value === 'string' ? value.trim() : '';
  return link && !link.startsWith('repo:') ? link : null;
}

/** Separate coincident names in the published-source fallback while awaiting
 * review. An accepted group or a declared link can still be carried as a unit. */
export function isolatedProjectNameGroups(projects, reviewed = []) {
  const positions = new Map(projects.map((project, index) => [project.member_key, index]));
  const edges = [], links = new Map();
  const connect = indexes => {
    if (conflictingProjectIdentities(indexes.map(index => projects[index]))) return;
    for (let index = 1; index < indexes.length; index++) edges.push([indexes[0], indexes[index]]);
  };
  for (const group of reviewed) connect(group.members.map(member => positions.get(member)).filter(index => index !== undefined));
  for (const [index, project] of projects.entries()) {
    const link = declaredProjectLink(project.logical_project_id);
    if (!link || project.topic_redirect) continue;
    if (!links.has(link)) links.set(link, []);
    links.get(link).push(index);
  }
  for (const indexes of links.values()) connect(indexes);
  const groups = identityComponents(projects, edges);
  const byMember = new Map(groups.flatMap(group => group.map(member => [member, group])));
  const byName = new Map();
  const add = (name, group) => {
    const key = projectNameKey(name);
    if (!key || !group) return;
    if (!byName.has(key)) byName.set(key, new Set());
    byName.get(key).add(group);
  };
  for (const project of projects) {
    if (!byMember.has(project.member_key)) byMember.set(project.member_key, [project.member_key]);
    if (!project.topic_redirect) add(project.name, byMember.get(project.member_key));
  }
  for (const group of reviewed) {
    const current = new Set(group.members.map(member => byMember.get(member)).filter(Boolean));
    if (current.size === 1) add(group.name, [...current][0]);
  }
  return [...new Set([...byName.values()].filter(groups => groups.size > 1).flatMap(groups => [...groups]))];
}

/** Required cross-source identities independent of adapter names/kinds.
 * Names and paths alone cannot establish identity across unknown machines.
 * Reject ambiguous components rather than bridge contradictory explicit IDs.
 */
export function projectIdentityGroups(projects) {
  const strong = [];
  for (let one = 0; one < projects.length; one++) for (let two = one + 1; two < projects.length; two++) {
    const left = projects[one], right = projects[two];
    if (left.source_id === right.source_id || conflictingProjectIdentities([left, right])) continue;
    const logical = left.logical_project_id && left.logical_project_id === right.logical_project_id;
    const repository = repositoryIdentity(left.repository);
    if (logical || sameNativeProjectIdentity(left, right) || repository && repository === repositoryIdentity(right.repository) && engineeringProject(left) && engineeringProject(right)) strong.push([one, two]);
  }
  return identityComponents(projects, strong);
}

/** Path aliases are review evidence, not a global device identity. */
export function projectDirectoryCandidates(projects) {
  const directories = [], paths = projects.map(project => new Set(physicalDirectories(project)));
  for (let one = 0; one < projects.length; one++) for (let two = one + 1; two < projects.length; two++) {
    if (projects[one].source_id === projects[two].source_id || conflictingProjectIdentities([projects[one], projects[two]])) continue;
    if ([...paths[one]].some(directory => paths[two].has(directory))) directories.push([one, two]);
  }
  return identityComponents(projects, directories);
}

/** A reviewed engineering project can span devices, paths and agent roles.
 * Different daily work does not establish a new project identity. Only protect
 * current directory-backed members without redirects or explicit conflicts.
 * Ordinary accepted groups are also indivisible in the integration review
 * plan, including projectless themes; only code resolves explicit conflicts.
 */
export function reviewedWorkspaceIdentityGroups(projects, reviewedGroups) {
  const positions = new Map(projects.map((project, index) => [project.member_key, index]));
  const eligible = project => !project.topic_redirect && physicalDirectories(project).length > 0;
  const edges = [];
  for (const group of reviewedGroups) {
    const members = group.members.map(member => positions.get(member)).filter(index => index !== undefined && eligible(projects[index]));
    // One unknown member cannot reconnect branches with contrary explicit IDs.
    if (conflictingProjectIdentities(members.map(index => projects[index]))) continue;
    for (let index = 1; index < members.length; index++) edges.push([members[0], members[index]]);
  }
  return identityComponents(projects, edges);
}
