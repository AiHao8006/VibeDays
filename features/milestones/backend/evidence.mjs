import { hash } from '../../../core/common.mjs';

const plain = value => value && typeof value === 'object' && !Array.isArray(value);
export const canonical = value => Array.isArray(value) ? value.map(canonical) : plain(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
export const digest = value => hash(canonical(value));
export const failure = code => Object.assign(new Error(code), { code, category: 'validation' });

/** Only source-published results support an award. Canonical identities come
 * from the published integration; no project-name similarity is used. */
export function milestoneTrajectories(input, integrated) {
  if (!Array.isArray(input?.days) || !Array.isArray(integrated?.projects) || !plain(integrated?.projectMap?.members)) throw failure('MILESTONES_INTEGRATION_REQUIRED');
  const projects = new Map(integrated.projects.map(project => [project.id, { project_id: project.id, project_name: project.name, members: [...project.members].sort(), days: [] }]));
  for (const day of [...input.days].sort((a, b) => a.date.localeCompare(b.date))) {
    const grouped = new Map();
    for (const row of day.entries || []) {
      const project = projects.get(integrated.projectMap.members[row.member_key]);
      if (!project) continue;
      const fact = { date: day.date, member_key: row.member_key, project_name: row.project_name, brief: row.brief || '', results: row.results || [], blockers: row.blockers || [], next_steps: row.next_steps || [], coverage: row.coverage || { status: 'unknown' }, provisional: Boolean(row.provisional) };
      const facts = grouped.get(project.project_id) || []; grouped.set(project.project_id, facts);
      facts.push({ fact_id: 'fact-' + digest(fact).slice(0, 24), ...fact });
    }
    for (const [id, facts] of grouped) {
      const project = projects.get(id);
      project.days.push({ date: day.date, facts: facts.sort((a, b) => a.member_key.localeCompare(b.member_key)) });
    }
  }
  return [...projects.values()].sort((a, b) => a.project_id.localeCompare(b.project_id)).map(project => ({ ...project, days: project.days.map((day, index) => ({ ...day, fingerprint: digest({ version: 'milestones-evidenced-breakthrough-1', project_id: project.project_id, project_name: project.project_name, members: project.members, trajectory: project.days.slice(0, index + 1) }) })) }));
}
