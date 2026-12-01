import { hash } from './common.mjs';
import { diaryItems, diaryItemId } from '../shared/diary-items.js';

export const diaryFields = ['work', 'results', 'blockers', 'next_steps'];
const object = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const exact = (value, keys) => object(value) && Object.keys(value).sort().join(',') === [...keys].sort().join(',');
const text = (value, max) => typeof value === 'string' && value.length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);
const normalized = value => value.normalize('NFC').replace(/\s+/g, ' ').trim();
const unique = values => { const seen = new Set(); return values.filter(value => { const key = normalized(value); if (!key || seen.has(key)) return false; seen.add(key); return true; }); };
const values = row => ({ brief: row.summary ?? row.brief ?? '', ...Object.fromEntries(diaryFields.map(field => [field, [...(row[field] || [])]])) });
const append = (original, additions) => { const seen = new Set(original.map(normalized)); return [...original, ...unique(additions).filter(value => !seen.has(normalized(value)))]; };

export function sourceEntriesFor(project, { sourceId } = {}) {
  if (Array.isArray(project.sourceEntries)) return project.sourceEntries;
  return sourceId && !project.manual ? [{ ...project, source_id: sourceId }] : [];
}

/** The human text stays in its original sidecar. This snapshot records which
 * published facts the person had already seen, rather than freezing the date. */
export function captureSourceBaseline(entries = []) {
  return entries.map(entry => ({ member: entry.member_key || entry.source_id + '/' + entry.project_id, ...values(entry), source_refs: [...(entry.source_refs || [])] }))
    .sort((one, two) => one.member.localeCompare(two.member));
}

export function validSourceBaseline(baseline) {
  const seen = new Set();
  return Array.isArray(baseline) && baseline.length <= 10000 && Buffer.byteLength(JSON.stringify(baseline)) <= 2 * 1024 * 1024
    && baseline.every(row => exact(row, ['member', 'brief', ...diaryFields, 'source_refs'])
      && typeof row.member === 'string' && /^[a-z0-9][a-z0-9-]{0,79}\/[a-z0-9][a-z0-9_-]{0,127}$/i.test(row.member)
      && !seen.has(row.member) && Boolean(seen.add(row.member)) && text(row.brief, 12000)
      && diaryFields.every(field => Array.isArray(row[field]) && row[field].length <= 1000 && row[field].every(item => text(item, 12000)))
      && Array.isArray(row.source_refs) && row.source_refs.length <= 10000 && row.source_refs.every(ref => text(ref, 4000)));
}

/** Historical versions can recover the last source view before a legacy edit.
 * Names never establish identity. Unknown timestamps are treated as existing. */
export function sourceBaselineFor(row, entries = [], { versions = [], aliases = new Map() } = {}) {
  if (Object.hasOwn(row, 'source_baseline')) return row.source_baseline;
  const time = Date.parse(row.version.updated_at), id = aliases.get(row.project_id) || row.project_id;
  const previous = versions.filter(version => Date.parse(version.manifest.generated_at) <= time)
    .sort((one, two) => Date.parse(two.manifest.generated_at) - Date.parse(one.manifest.generated_at))[0];
  if (previous) {
    const project = previous.days.find(day => day.date === row.date)?.projects.find(project => (aliases.get(project.project_id) || project.project_id) === id);
    return captureSourceBaseline(project?.sourceEntries || []);
  }
  return captureSourceBaseline(entries.filter(entry => !Number.isFinite(Date.parse(entry.generated_at)) || Date.parse(entry.generated_at) <= time));
}

/** Explicit migration only; ordinary readers never write a recovered anchor. */
export async function recoverSourceBaseline(config, row) {
  const { readSourceTimelineDay, readProjectCatalog } = await import('./timeline.mjs');
  const { readIntegrationSnapshot } = await import('./integration.mjs');
  const [day, catalog, snapshot] = await Promise.all([readSourceTimelineDay(config, row.date), readProjectCatalog(config), readIntegrationSnapshot(config)]);
  const aliases = new Map(Object.entries(catalog.aliases));
  const id = aliases.get(row.project_id) || row.project_id;
  const project = day?.projects.find(project => project.project_id === id);
  return sourceBaselineFor(row, project ? sourceEntriesFor(project, { sourceId: config.sourceId }) : [], { aliases, versions: [snapshot, ...(snapshot?.versions || [])].filter(Boolean) });
}

export function humanContentRevision(row) {
  return hash({ project_id: row.project_id, date: row.date, ...values(row), ...(row.items ? { items: row.items, summary_user_modified: row.summary_user_modified } : {}), source_baseline: row.source_baseline ?? null });
}

/** Compare facts across the entire selected project/day, so another agent's
 * duplicate of an old fact cannot resurrect text the person removed. */
export function incrementalEntries(entries, baseline) {
  const known = Object.fromEntries(['brief', ...diaryFields].map(field => [field, new Set(baseline.flatMap(row => field === 'brief' ? [normalized(row.brief)] : row[field].map(normalized)))]));
  const knownDetails = new Set(baseline.flatMap(row => diaryFields.flatMap(field => row[field].map(normalized))));
  const result = [];
  for (const entry of entries) {
    const next = { ...entry };
    for (const field of diaryFields) next[field] = unique(entry[field] || []).filter(value => !knownDetails.has(normalized(value)));
    const previous = baseline.find(row => row.member === (entry.member_key || entry.source_id + '/' + entry.project_id));
    const newReference = !previous || (entry.source_refs || []).some(ref => !previous.source_refs.includes(ref));
    const extendedBrief = previous?.brief && entry.brief?.startsWith(previous.brief) ? entry.brief.slice(previous.brief.length).replace(/^[\s；;。]+/, '') : '';
    const hasDetails = diaryFields.some(field => (entry[field] || []).some(value => normalized(value)));
    const changedBrief = entry.brief && !known.brief.has(normalized(entry.brief)) && (extendedBrief || newReference && !hasDetails);
    // Fresh detailed facts give a better incremental brief than a rewritten
    // whole-day synopsis containing old work. A brief-only source is retained.
    const fresh = diaryFields.flatMap(field => next[field]);
    next.brief = fresh.length ? fresh.slice(0, 3).join('；') : changedBrief ? extendedBrief || entry.brief : '';
    if (!next.brief && !fresh.length) continue;
    result.push(next);
  }
  return result;
}

export function incrementalContent(entries) {
  return { brief: unique(entries.map(entry => entry.brief || '')).join('\n\n'), ...Object.fromEntries(diaryFields.map(field => [field, unique(entries.flatMap(entry => entry[field] || []))])) };
}

/** Brief-only source deltas are still real new facts. Give them a detail of
 * their own so every new fact follows the same items-to-overview path. */
export function incrementalDiaryItems(addition, entries) {
  const items = diaryItems({ ...addition, sourceEntries: entries });
  const seen = new Set(items.map(item => normalized(item.text)));
  for (const entry of entries) {
    if (!entry.brief || diaryFields.some(field => entry[field]?.length) || seen.has(normalized(entry.brief))) continue;
    const source_members = [entry.member_key || entry.source_id + '/' + entry.project_id];
    items.push({ id: diaryItemId(entry.brief, source_members), text: entry.brief, source_members, user_modified: false });
    seen.add(normalized(entry.brief));
  }
  return items;
}

export function validDiaryItems(items) {
  const seen = new Set();
  return Array.isArray(items) && items.length <= 400 && items.every(item => exact(item, ['id', 'text', 'source_members', 'user_modified'])
    && typeof item.id === 'string' && /^[a-z0-9][a-z0-9_-]{0,127}$/i.test(item.id) && !seen.has(item.id) && Boolean(seen.add(item.id))
    && text(item.text, 12000) && Array.isArray(item.source_members) && item.source_members.length <= 1000
    && new Set(item.source_members).size === item.source_members.length && item.source_members.every(member => typeof member === 'string' && /^[a-z0-9][a-z0-9-]{0,79}\/[a-z0-9][a-z0-9_-]{0,127}$/i.test(member))
    && typeof item.user_modified === 'boolean');
}

export function validUserIncrement(increment, sourceRefs) {
  return exact(increment, ['base_revision', 'brief', ...diaryFields, 'source_refs', ...(Object.hasOwn(increment || {}, 'summary') ? ['summary'] : []), ...(Object.hasOwn(increment || {}, 'items') ? ['items'] : [])]) && /^[a-f0-9]{64}$/.test(increment.base_revision || '')
    && text(increment.brief, 12000) && diaryFields.every(field => Array.isArray(increment[field]) && increment[field].length <= 1000 && increment[field].every(value => text(value, 12000)))
    && (!Object.hasOwn(increment, 'summary') || text(increment.summary, 12000)) && (!Object.hasOwn(increment, 'items') || validDiaryItems(increment.items))
    && Array.isArray(increment.source_refs) && new Set(increment.source_refs).size === increment.source_refs.length && increment.source_refs.every(ref => sourceRefs.includes(ref))
    && Buffer.byteLength(JSON.stringify(increment)) <= 2 * 1024 * 1024;
}

/** Compose the saved list and genuinely new details. The same list feeds both
 * display and overview regeneration, so a reduction cannot revive removed facts. */
export function composeHumanItems(row, additions, baseline = row.source_baseline || []) {
  const items = row.items.map(item => structuredClone(item));
  const known = new Set(items.map(item => normalized(item.text))), ids = new Set(items.map(item => item.id));
  const previous = new Set(baseline.flatMap(entry => diaryFields.flatMap(field => entry[field].map(normalized))));
  for (const item of additions) {
    const key = normalized(item.text);
    if (known.has(key) || previous.has(key) || ids.has(item.id)) continue;
    known.add(key); ids.add(item.id); items.push(structuredClone(item));
  }
  return items;
}

/** Publication never changes the human original. Only additions are composed
 * into the effective diary; stale AI additions fall back to current raw deltas. */
export function applyHumanContent(project, row, options = {}) {
  const entries = sourceEntriesFor(project, options), baseline = sourceBaselineFor(row, entries, options);
  const revision = humanContentRevision(row), increment = project.user_increment;
  const deltas = incrementalEntries(entries, baseline);
  const extra = increment?.base_revision === revision ? increment : incrementalContent(deltas);
  const replacement = row.summary_user_modified === false && increment?.base_revision === revision && Object.hasOwn(increment, 'summary');
  let brief = replacement ? increment.summary : append([row.summary], [extra.brief || '']).join('\n\n');
  const fields = Object.fromEntries(diaryFields.map(field => [field, append(row[field], extra[field])]));
  if (!row.items) return { ...project, sourceEntries: entries, brief, ...fields };
  const additions = extra.items || incrementalDiaryItems(extra, deltas);
  const items = composeHumanItems(row, additions, baseline);
  const briefOnly = deltas.some(entry => entry.brief && !diaryFields.some(field => entry[field]?.length));
  if (!replacement && items.length === row.items.length && !briefOnly) brief = row.summary;
  return { ...project, sourceEntries: entries, brief, work: items.map(item => item.text), results: [], blockers: [], next_steps: [], items, summary_user_modified: row.summary_user_modified };
}
