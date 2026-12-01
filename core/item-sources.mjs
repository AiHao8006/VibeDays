export const detailFields = ['work', 'results', 'blockers', 'next_steps'];
const fields = ['brief', ...detailFields];
const fail = () => Object.assign(new Error('Invalid per-item source attribution.'), { code: 'INVALID_ITEM_SOURCES', category: 'validation' });
const values = (row, field) => field === 'brief' ? [row.brief] : row[field];
const member = value => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,79}\/[a-z0-9][a-z0-9_-]{0,127}$/i.test(value);

export function seedItemSources(row, key) {
  if (!member(key)) throw fail();
  return Object.fromEntries(fields.map(field => [field, values(row, field).map(() => [key])]));
}

export function itemSourceMembers(rows) {
  return new Set(rows.flatMap(row => fields.flatMap(field => (row.item_sources?.[field] || []).flat())));
}

/** A model must attribute each rewritten item explicitly to available input
 * members. No fallback assigns the complete group's sources to a new sentence. */
export function validateItemSources(row, allowed, { required = true, brief = false } = {}) {
  const map = row.item_sources;
  if (map === undefined) { if (required) throw fail(); return; }
  if (!map || typeof map !== 'object' || Array.isArray(map) || Object.keys(map).some(field => !fields.includes(field)) || detailFields.some(field => !Object.hasOwn(map, field)) || brief && !Object.hasOwn(map, 'brief')) throw fail();
  for (const field of Object.keys(map)) {
    const items = map[field];
    if (!Array.isArray(items) || items.length !== values(row, field)?.length) throw fail();
    for (const keys of items) if (!Array.isArray(keys) || !keys.length || new Set(keys).size !== keys.length || keys.some(key => !member(key) || !allowed.has(key))) throw fail();
  }
}

/** Legacy or synthetic artifacts can prove only literal matches. An unknown
 * paraphrase remains unannotated for the reader's explicit unknown-source UI. */
export function exactItemSources(row, entries) {
  const normalize = value => String(value).normalize('NFC').replace(/\s+/gu, ' ').trim();
  const map = Object.fromEntries(detailFields.map(field => [field, row[field].map(value => [...new Set(entries.filter(entry => entry[field].some(original => normalize(original) === normalize(value))).map(entry => entry.member_key))]) ]));
  return Object.values(map).every(items => items.every(keys => keys.length)) ? map : null;
}

export const ITEM_SOURCE_RULES = '每个输出项目必须有 item_sources，包含 brief、work、results、blockers、next_steps。每个字段是与对应正文逐项对齐的来源成员数组（brief只有一项）；每项是确实支持该句的输入 item_sources 成员键列表，不能空、不能编造。改写后仍逐句保留实际归属；跨来源去重或合并时只列支持该句的来源，不得默认整组来源并集。来源只写元数据，正文不要加设备、平台、端口括号。';
