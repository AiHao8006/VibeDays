const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const identity = value => typeof value === 'string' && value.trim() ? value : '';
const memberKey = value => {
  if (typeof value === 'string') {
    const parts = value.split('/');
    return parts.length === 2 && parts.every(identity) ? value : '';
  }
  if (!object(value)) return '';
  const source = identity(value.source_id), project = identity(value.project_id);
  return source && project && !source.includes('/') && !project.includes('/') ? source + '/' + project : '';
};

/** A string reference remains readable while older todo documents migrate. */
export function referenceId(reference) {
  return identity(typeof reference === 'string' ? reference : object(reference) ? reference.id : null);
}

/** Published source identities survive display names and integration IDs. */
export function projectMembers(project) {
  if (!object(project)) return [];
  const values = [...(Array.isArray(project.members) ? project.members : []), ...(Array.isArray(project.sources) ? project.sources : [])];
  return [...new Set(values.map(memberKey).filter(Boolean))].sort();
}

export function createProjectReference(project, originalId = project?.id) {
  return { id: referenceId(originalId), members: projectMembers(project) };
}

// Catalog-only accepted keys include source-qualified published topic redirects.
// Capture canonical members above so new references do not accumulate aliases.
const resolutionMembers = project => new Set([...projectMembers(project), ...(Array.isArray(project.identity_members) ? project.identity_members.map(memberKey).filter(Boolean) : [])]);

/** Resolve identity only. Names never establish or repair a binding.
 * A saved member set represents the whole selected project: if even one member
 * disappears, is ambiguous, or moves to another branch, retain the unresolved
 * reference instead of silently selecting the surviving subset or its old ID.
 */
export function resolveProjectReference(reference, { projects = [], aliases = {} } = {}) {
  if (!Array.isArray(projects)) return null;
  const current = projects.filter(project => object(project) && identity(project.id));
  if (object(reference) && reference.members !== undefined) {
    if (!Array.isArray(reference.members)) return null;
    if (reference.members.length) {
      const keys = reference.members.map(memberKey);
      if (keys.some(key => !key)) return null;
      let selected = null;
      for (const key of new Set(keys)) {
        const matches = current.filter(project => resolutionMembers(project).has(key));
        if (matches.length !== 1 || selected && matches[0].id !== selected.id) return null;
        selected = matches[0];
      }
      return selected;
    }
  }
  let id = referenceId(reference);
  const visited = new Set();
  while (id && !visited.has(id)) {
    visited.add(id);
    const matches = current.filter(project => project.id === id);
    if (matches.length) return matches.length === 1 ? matches[0] : null;
    id = object(aliases) && Object.hasOwn(aliases, id) ? identity(aliases[id]) : '';
  }
  return null;
}

const readableName = project => {
  const name = typeof project?.name === 'string' ? project.name.trim() : '';
  return name && !/^(?:project-[0-9a-f]{12,64}|g-p-[0-9a-f]{32})$/i.test(name) ? name : null;
};
const readableBaseName = project => readableName({ name: project?.base_name ?? project?.name });

/** Presentation continuity is separate from binding. A model can split a saved
 * whole project into several current groups while its human name stays the same.
 * Showing that agreed name never authorizes a write, navigation or completion
 * check against one branch; those operations keep the strict resolver above. */
export function projectReferencePresentation(reference, catalog = {}) {
  const { projects = [], reference_projects: historical = [] } = catalog;
  const id = referenceId(reference);
  const validId = id && id.length <= 500 && !/[\u0000-\u001f]/.test(id);
  const validShape = typeof reference === 'string' || object(reference) && Object.keys(reference).every(key => ['id', 'members'].includes(key)) && Array.isArray(reference.members);
  const rawMembers = object(reference) && Array.isArray(reference.members) ? reference.members : [];
  const members = rawMembers.map(memberKey);
  const validMembers = rawMembers.length <= 2000 && rawMembers.every(member => typeof member === 'string' && member.length <= 1000 && !/[\u0000-\u001f]/.test(member));
  if (!validId || !validShape || !validMembers || members.some(member => !member) || new Set(members).size !== members.length) return { name: null, colorId: null, state: 'unavailable' };
  const expected = [...members].sort();
  const previous = Array.isArray(historical) && historical.find(project => project?.id === id && readableName(project) && (!members.length || JSON.stringify(projectMembers(project)) === JSON.stringify(expected)));
  // Older references have only the selected ID. A descriptor from the verified
  // history can restore its members for this presentation calculation, without
  // changing the saved reference or relaxing strict binding/evidence lookup.
  const previousMembers = previous && projectMembers(previous);
  const presentationReference = !members.length && previousMembers?.length ? { id, members: previousMembers } : reference;
  const presentationMembers = !members.length && previousMembers?.length ? previousMembers : members;
  const resolved = resolveProjectReference(presentationReference, catalog), currentName = readableName(resolved);
  if (resolved && currentName) return { name: currentName, colorId: resolved.id, state: 'resolved' };
  if (presentationMembers.length && Array.isArray(projects)) {
    const current = projects.filter(project => object(project) && identity(project.id));
    const targets = new Set(); let complete = true;
    for (const member of presentationMembers) {
      const matches = current.filter(project => resolutionMembers(project).has(member));
      if (matches.length !== 1) { complete = false; break; }
      targets.add(matches[0].id);
    }
    const ordered = current.filter(project => targets.has(project.id)), names = ordered.map(readableBaseName);
    if (complete && ordered.length && names.every(name => name && name === names[0])) {
      const displayOwner = ordered.find(project => readableName(project) === names[0]) || ordered[0];
      return { name: names[0], colorId: displayOwner.id, state: 'split' };
    }
  }
  if (previous) {
    const name = readableName(previous), linkedColors = new Set();
    // A historical heading may outlive a missing or renamed branch. A current
    // project can supply its color only through a uniquely mapped saved member
    // AND the same readable heading; an unrelated namesake is never eligible.
    if (Array.isArray(projects)) for (const member of presentationMembers) {
      const matches = projects.filter(project => object(project) && identity(project.id) && resolutionMembers(project).has(member));
      if (matches.length === 1 && readableBaseName(matches[0]) === name) linkedColors.add(matches[0].id);
    }
    const colorId = Array.isArray(projects) ? projects.find(project => linkedColors.has(project?.id))?.id || null : null;
    return { name, colorId, state: 'historical' };
  }
  return { name: null, colorId: null, state: 'unavailable' };
}
