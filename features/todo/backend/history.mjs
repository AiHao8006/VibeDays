import { publicTodos } from './store.mjs';
import { resolveTodoProject } from './projects.mjs';

/** Count the existing board against the reader's validated project snapshot.
 * Reference-only reads reuse that catalog and never load review/model code. */
export async function historyAnnotations({ config, catalog, date }) {
  const board = await publicTodos(config, date, { representation: 'references' });
  if (!board.enabled) return { state: 'disabled', projects: {}, unresolved: 0 };
  const projects = Object.fromEntries(catalog.projects.map(project => [project.id, { active: 0, completed: 0 }]));
  const removed = new Set(board.tombstones.map(row => row.id));
  let unresolved = 0;
  for (const entry of board.entries) {
    if (removed.has(entry.id)) continue;
    const reference = entry.project_ref ?? (entry.project_id?.startsWith('manual:') ? null : entry.project_id);
    const project = reference && resolveTodoProject(catalog, reference);
    if (!project) { unresolved++; continue; }
    projects[project.id][entry.completed ? 'completed' : 'active']++;
  }
  return { state: 'ready', projects, unresolved };
}
