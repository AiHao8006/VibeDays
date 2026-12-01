/** Explicit transition reviews for synthetic fixtures only. Test callers choose
 * their intended branches; quotes must come from those fixture source records.
 */
export function fixtureSplitDecisions(input, groups, previous = []) {
  const byMember = new Map(input.projects.map(project => [project.member_key, project]));
  return previous.flatMap(project => {
    const partitions = groups.map(group => group.members.filter(member => project.members.includes(member) && byMember.has(member))).filter(members => members.length);
    if (partitions.length < 2) return [];
    const evidence = [];
    for (let one = 0; one < partitions.length; one++) for (let two = one + 1; two < partitions.length; two++) {
      const left_member = partitions[one][0], right_member = partitions[two][0];
      const left = byMember.get(left_member), right = byMember.get(right_member);
      let field, left_quote, right_quote;
      for (const key of ['repository', 'logical_project_id']) if (left[key] && right[key] && left[key] !== right[key]) {
        field = key; left_quote = left[key]; right_quote = right[key]; break;
      }
      if (!field) for (const first of left.briefs || []) for (const second of right.briefs || []) if (first.brief !== second.brief) {
        field = 'brief'; left_quote = first.brief; right_quote = second.brief; break;
      }
      if (!field) throw new Error('Intentional fixture split requires distinct published identity evidence');
      evidence.push({ left_member, right_member, field, left_quote, right_quote, reason: 'These synthetic source records explicitly identify the independently intended fixture projects.' });
    }
    return [{ project_id: project.id, previous_members: [...project.members], partitions, evidence }];
  });
}
