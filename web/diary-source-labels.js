const memberKey = entry => entry.member_key || `${entry.source_id}/${entry.project_id}`;
const normalized = value => typeof value === 'string' ? value.normalize('NFC').replace(/\s+/g, ' ').trim() : '';

export function hasMultipleDiarySources(project) {
  return new Set((project.sourceEntries || []).map(entry => entry.source_id).filter(Boolean)).size > 1;
}

function fallbackLabel(entry, entries) {
  // Old read payloads may lack the derived label map. Agent identity alone is
  // safe here; a source name/ID or the viewing host does not prove its OS.
  const agent = item => /^(codex|cursor|chatgpt|imported)(?:-|$)/i.exec(item.producer || item.source_id || '')?.[1]?.toLowerCase() || 'source';
  const base = agent(entry), sources = [...new Set(entries.filter(item => agent(item) === base).map(item => item.source_id))].sort();
  return sources.length > 1 ? `${base}-${sources.indexOf(entry.source_id) + 1}` : base;
}

/** The flat diary list always shows provenance, including a single endpoint.
 * Human additions without a source retain their explicit human attribution. */
export function diaryItemSources(project, item, { user = 'user', unconfirmed = 'source unconfirmed' } = {}) {
  const entries = project.sourceEntries || [], byKey = new Map(entries.map(entry => [memberKey(entry), entry]));
  const labels = Array.isArray(item.source_labels) ? item.source_labels.filter(label => typeof label === 'string' && label.trim())
    : (item.source_members || []).map(member => project.source_labels?.[member] || (byKey.has(member) ? fallbackLabel(byKey.get(member), entries) : null)).filter(Boolean);
  return [...new Set(labels)].sort().join(', ') || (!(item.source_members || []).length && (item.user_modified || project.manual) ? user : unconfirmed);
}

export function diaryItemText(project, item, options) {
  return `${item.text} (${diaryItemSources(project, item, options)})`;
}

/** Attribute detail items, never the summary/title or a person's edited text.
 * New publications bind each item to real member keys. Legacy restatements
 * without that evidence remain visibly unconfirmed rather than guessed. */
export function diaryDetailText(project, field, index, text, { entry = null, unconfirmed = 'source unconfirmed' } = {}) {
  if (!hasMultipleDiarySources(project) || (project.edited || project.manual) && !entry) return text;
  const entries = project.sourceEntries || [], byKey = new Map(entries.map(item => [memberKey(item), item]));
  let members;
  if (entry) members = [memberKey(entry)];
  else if (Object.hasOwn(project.item_sources || {}, field)) {
    const selected = project.item_sources[field]?.[index];
    members = Array.isArray(selected) && selected.length && new Set(selected).size === selected.length && selected.every(member => byKey.has(member)) ? selected : [];
  } else {
    const key = normalized(text);
    members = entries.filter(item => key && (field === 'brief' ? [item.brief] : item[field] || []).some(value => normalized(value) === key)).map(memberKey);
  }
  const labels = [...new Set(members.map(member => {
    const original = byKey.get(member);
    return original ? project.source_labels?.[member] || fallbackLabel(original, entries) : null;
  }).filter(Boolean))].sort();
  return `${text}（${labels.join('、') || unconfirmed}）`;
}
