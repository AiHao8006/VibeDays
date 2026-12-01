import { conflictingProjectIdentities, projectDirectoryIdentity, projectIdentityGroups } from './project-identity.mjs';
import { isOpaqueProjectName, isPlaceholderProjectName } from '../shared/project-names.mjs';

const fail = code => Object.assign(new Error(`Cross-source organization failed: ${code}`), { code, category: 'validation' });
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const realName = project => typeof project.name === 'string' && project.name.trim()
  && (project.paths || []).some(value => projectDirectoryIdentity(value)?.split('/').at(-1)?.toLowerCase() === project.name.toLowerCase());
const kindFor = projects => projects.some(project => project.kind === 'codex_project' || (project.paths || []).some(projectDirectoryIdentity)) ? 'codex_project'
  : projects.some(project => project.kind === 'external') ? 'external' : 'unknown';

export function bindIntegrationGroupMetadata(groups, input) {
  const projects = new Map(input.projects.map(project => [project.member_key, project]));
  return groups.map(group => {
    const rows = group.members.map(member => projects.get(member)), fixed = rows.find(realName);
    return { ...group, name: fixed?.name || group.name, kind: kindFor(rows) };
  });
}

/** The model proposes additional links between whole identities. It never
 * assigns individual members, splits an accepted identity, selects a kind, or
 * supplies metadata already established by source records and human choices. */
export function integrationReviewPlan(input, previous, workspaceGroups = []) {
  const projects = new Map(input.projects.map(project => [project.member_key, project]));
  const owner = new Map([...projects.keys()].map(member => [member, new Set([member])]));
  const connect = members => {
    const components = [...new Set(members.filter(member => projects.has(member)).map(member => owner.get(member)))];
    const combined = [...new Set(components.flatMap(group => [...group]))].sort();
    // Changed explicit identities are resolved by the host; unknown members
    // cannot bridge contradictory repository/logical identities.
    if (conflictingProjectIdentities(combined.map(member => projects.get(member)))) return;
    const group = new Set(combined);
    for (const member of combined) owner.set(member, group);
  };
  for (const members of projectIdentityGroups(input.projects)) connect(members);
  for (const group of previous?.projects || []) connect(group.members);
  for (const members of workspaceGroups) connect(members);
  const units = [...new Set(owner.values())].map(group => {
    const members = [...group].sort(), rows = members.map(member => projects.get(member)), fixed = rows.find(realName);
    const retained = (previous?.projects || []).filter(project => project.members.length && project.members.every(member => group.has(member)))
      .sort((one, two) => two.members.length - one.members.length || one.id.localeCompare(two.id))[0];
    const name = retained && typeof retained.name === 'string' && !isOpaqueProjectName(retained.name) && !isPlaceholderProjectName(retained.name) ? retained.name : fixed?.name;
    return { key: members[0], members, kind: kindFor(rows), ...(name ? { fixed_name: name } : {}), ...(retained?.evidence?.length ? { retained_evidence: retained.evidence } : {}) };
  }).sort((one, two) => one.key.localeCompare(two.key));
  // Short request-local handles keep allowed-target enums within backend
  // schema budgets; full immutable provenance remains in each unit.members.
  for (const [index, unit] of units.entries()) unit.key = 'u' + index;
  for (const [index, unit] of units.entries()) {
    unit.merge_targets = units.slice(0, index).filter(target => !conflictingProjectIdentities([...target.members, ...unit.members].map(member => projects.get(member)))).map(target => target.key);
    unit.merge_targets.push(unit.key);
  }
  return { units, projects, tasks: units.filter(unit => unit.merge_targets.length > 1 || !unit.fixed_name) };
}

export function integrationReviewSchema(template, plan) {
  const properties = Object.fromEntries(plan.tasks.map(unit => {
    const fields = {};
    if (unit.merge_targets.length > 1) fields.merge_into = { type: 'string', enum: unit.merge_targets };
    if (!unit.fixed_name) fields.name = { type: 'string', minLength: 1, maxLength: 100 };
    fields.evidence = { type: 'array', minItems: 1, maxItems: 8, items: { type: 'string', minLength: 1, maxLength: 400 } };
    return [unit.key, { type: 'object', additionalProperties: false, required: Object.keys(fields), properties: fields }];
  }));
  return { ...template, properties: { reviews: { type: 'object', additionalProperties: false, required: Object.keys(properties), properties } } };
}

export function groupsFromIntegrationReview(output, plan) {
  if (!plain(output) || Object.keys(output).join(',') !== 'reviews' || !plain(output.reviews)) throw fail('INVALID_INTEGRATION_REVIEW');
  const expected = new Set(plan.tasks.map(unit => unit.key));
  if (Object.keys(output.reviews).length !== expected.size || Object.keys(output.reviews).some(key => !expected.has(key))) throw fail('INTEGRATION_MEMBER_COVERAGE');
  const groups = new Map(), owner = new Map();
  for (const unit of plan.units) {
    const row = output.reviews[unit.key];
    const fields = [...(unit.merge_targets.length > 1 ? ['merge_into'] : []), ...(!unit.fixed_name ? ['name'] : []), 'evidence'];
    if (expected.has(unit.key) && (!plain(row) || Object.keys(row).length !== fields.length || fields.some(field => !Object.hasOwn(row, field))
      || !Array.isArray(row.evidence) || !row.evidence.length || row.evidence.length > 8 || row.evidence.some(value => typeof value !== 'string' || !value.trim() || [...value].length > 400)
      || !unit.fixed_name && (typeof row.name !== 'string' || !row.name.trim() || [...row.name].length > 100))) throw fail('INVALID_INTEGRATION_REVIEW');
    const target = unit.merge_targets.length > 1 ? row?.merge_into : unit.key;
    if (!unit.merge_targets.includes(target)) throw fail('INVALID_INTEGRATION_MERGE_TARGET');
    const group = { name: unit.fixed_name || row.name, kind: unit.kind, members: [...unit.members], evidence: row?.evidence || unit.retained_evidence || ['Published project identity retained by the host.'], certainty: unit.members.length > 1 ? 'same' : 'independent' };
    groups.set(unit.key, group); owner.set(unit.key, unit.key);
    if (target === unit.key) continue;
    const destination = groups.get(owner.get(target)), combined = [...destination.members, ...group.members];
    // Independent allowed links can form an incompatible transitive chain.
    // Enforce that rule in code and retain the unit, without a model retry.
    if (conflictingProjectIdentities(combined.map(member => plan.projects.get(member)))) continue;
    const fixed = plan.units.find(item => item.fixed_name && item.members.some(member => combined.includes(member)));
    destination.name = fixed?.fixed_name || destination.name;
    destination.kind = kindFor(combined.map(member => plan.projects.get(member)));
    destination.members = combined.sort(); destination.evidence = [...new Set([...destination.evidence, ...group.evidence])]; destination.certainty = 'same';
    owner.set(unit.key, owner.get(target)); groups.delete(unit.key);
  }
  return [...groups.values()];
}

export function integrationReviewFeedback(plan, output, error) {
  const known = new Set(plan.tasks.map(unit => unit.key)), rows = plain(output?.reviews) ? output.reviews : {};
  return {
    error_code: /^[A-Z0-9_]{1,80}$/.test(error?.code || '') ? error.code : 'INVALID_INTEGRATION_REVIEW',
    expected_member_count: plan.tasks.length, candidate_group_count: Object.keys(rows).filter(key => known.has(key)).length,
    missing_members: [...known].filter(key => !Object.hasOwn(rows, key)), duplicate_members: [],
    unknown_member_count: Object.keys(rows).filter(key => !known.has(key)).length,
  };
}
