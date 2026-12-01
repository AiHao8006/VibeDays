/** Public project ordering; the historic kind name remains wire-compatible. */
export function sortDiaryProjects(projects) {
  return projects.sort((a, b) => Number(b.kind === 'codex_project') - Number(a.kind === 'codex_project') || Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || (b.latest_activity || 0) - (a.latest_activity || 0) || (a.pinned && b.pinned ? (a.pinned_order ?? Infinity) - (b.pinned_order ?? Infinity) : 0) || (a.order ?? Infinity) - (b.order ?? Infinity) || a.id.localeCompare(b.id));
}
