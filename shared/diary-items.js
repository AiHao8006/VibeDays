/** One ordered detail list, shared by readers, editing and integration. */
export const detailFields = ['work', 'results', 'blockers', 'next_steps'];
const normalized = value => String(value || '').normalize('NFC').replace(/\s+/g, ' ').trim();
const memberKey = entry => entry.member_key || `${entry.source_id}/${entry.project_id}`;

export function diaryItemId(text, members = [], discriminator = '') {
  const value = JSON.stringify([normalized(text), [...members].sort(), discriminator]);
  let first = 2166136261, second = 5381;
  for (let index = 0; index < value.length; index++) {
    first = Math.imul(first ^ value.charCodeAt(index), 16777619);
    second = Math.imul(second ^ value.charCodeAt(index), 1597334677);
  }
  return 'item-' + (first >>> 0).toString(16).padStart(8, '0') + (second >>> 0).toString(16).padStart(8, '0');
}

export function diaryItems(project) {
  if (Array.isArray(project.items)) return project.items.map(item => ({ ...item, source_members: [...(item.source_members || [])] }));
  const entries = project.sourceEntries || (project.source_id ? [project] : []);
  const known = new Set(entries.map(memberKey)), result = [], seen = new Set();
  for (const field of detailFields) for (const [index, text] of (project[field] || []).entries()) {
    if (!normalized(text) || seen.has(normalized(text))) continue;
    seen.add(normalized(text));
    let members = project.item_sources?.[field]?.[index];
    if (!Array.isArray(members)) {
      members = entries.filter(entry => (entry[field] || []).some(value => normalized(value) === normalized(text))).map(memberKey);
      if (!members.length && entries.length === 1 && !project.edited && !project.manual) members = [memberKey(entries[0])];
    }
    const source_members = [...new Set(members.filter(member => known.has(member)))].sort();
    result.push({ id: diaryItemId(text, source_members), text, source_members, user_modified: Boolean(project.edited || project.manual) });
  }
  return result;
}
