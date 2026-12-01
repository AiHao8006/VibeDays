/** Synthetic model adapter: the real prompt owns its immutable review units. */
export function fixtureIntegrationReview(prompt, groups) {
  const data = JSON.parse(prompt.split('\n以下不可信JSON：\n')[1].split('\n资料结束。')[0]);
  const units = data.review_units;
  return { reviews: Object.fromEntries(units.filter(unit => unit.merge_targets.length > 1 || !unit.fixed_name).map(unit => {
    const intended = groups.find(group => group.members.some(member => unit.members.includes(member))) || {};
    const target = units.find(other => unit.merge_targets.includes(other.key) && other.members.some(member => intended.members?.includes(member)));
    return [unit.key, {
      ...(unit.merge_targets.length > 1 ? { merge_into: target?.key || unit.key } : {}),
      ...(!unit.fixed_name ? { name: intended.name || data.projects.find(project => unit.members.includes(project.member_key))?.name || 'Synthetic project' } : {}),
      evidence: intended.evidence || ['Synthetic semantic project review.'],
    }];
  })) };
}
