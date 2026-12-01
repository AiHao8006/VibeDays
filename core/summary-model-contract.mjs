/** Model requests contain authored facts, not the identity/coverage envelope
 * which the host already knows. Published daily summaries keep their format. */
import { createHash } from 'node:crypto';
const fields = ['work', 'results', 'blockers', 'next_steps'];
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const fail = code => Object.assign(new Error(`Diary summarization failed: ${code}`), { code, category: 'validation' });

export function summaryModelContract(mode, materials, registry, template, { itemSources = false } = {}) {
  const names = new Map(registry.map(project => [project.id, project.name])), fixed = new Map(), looseRefs = new Set();
  for (const row of materials) {
    const refs = mode === 'map' ? [row.session_id] : row.source_refs;
    if (!row.project_id) { refs.forEach(ref => looseRefs.add(ref)); continue; }
    if (!fixed.has(row.project_id)) fixed.set(row.project_id, { name: mode === 'reduce' ? row.project_name : names.has(row.project_id) ? names.get(row.project_id) : row.project_name, refs: new Set(), sources: new Set() });
    const group = fixed.get(row.project_id);
    refs.forEach(ref => group.refs.add(ref));
    for (const values of Object.values(row.item_sources || {})) for (const keys of values) for (const key of keys) group.sources.add(key);
  }
  const loose = new Map([...looseRefs].map(ref => {
    const id = 'topic-session-' + createHash('sha256').update(ref).digest('hex').slice(0, 24);
    return [ref, { id, name: names.get(id) ?? null, refs: new Set([ref]), sources: new Set() }];
  }));
  const original = template.properties.projects.items;
  const rowSchema = group => {
    const row = structuredClone(original);
    for (const key of ['project_id', 'source_refs', ...(group.name != null ? ['project_name'] : []), 'item_sources']) {
      delete row.properties[key]; row.required = row.required.filter(name => name !== key);
    }
    if (itemSources && group.sources.size > 1) {
      const sentence = maxLength => ({ type: 'object', additionalProperties: false, required: ['text', 'sources'], properties: {
        text: { type: 'string', minLength: 1, maxLength },
        sources: { type: 'array', minItems: 1, items: { type: 'string', enum: [...group.sources].sort() } },
      } });
      row.properties.brief = sentence(280);
      for (const field of fields) row.properties[field] = { type: 'array', maxItems: 24, items: sentence(400) };
    }
    return row;
  };
  const properties = Object.fromEntries([...fixed].map(([id, group]) => [id, rowSchema(group)]));
  const schema = { $schema: template.$schema, title: 'Host-bound authored daily facts', type: 'object', additionalProperties: false, required: ['projects'], properties: {
    projects: { type: 'object', additionalProperties: false, required: [...fixed.keys()], properties },
  }, ...(template.$defs ? { $defs: structuredClone(template.$defs) } : {}) };
  if (looseRefs.size) {
    schema.required.push('topics'); schema.properties.topics = { type: 'object', additionalProperties: false, required: [...looseRefs], properties: Object.fromEntries([...loose].map(([ref, group]) => [ref, rowSchema(group)])) };
  }
  return { schema, fixed, loose, looseRefs, itemSources };
}

export function bindSummaryModelResult(result, contract) {
  if (!plain(result) || Object.keys(result).some(key => !['projects', 'topics'].includes(key))) throw fail('INVALID_SUMMARY_SCHEMA');
  // Earlier adapters return the published array envelope. Its copied identity
  // metadata is ignored; only fixed-key authored facts enter the new contract.
  const legacy = Array.isArray(result.projects), authored = legacy ? Object.create(null) : result.projects;
  if (!legacy && (Object.keys(result).length !== (contract.looseRefs.size ? 2 : 1) || contract.looseRefs.size && !Object.hasOwn(result, 'topics'))) throw fail('INVALID_SUMMARY_SCHEMA');
  const topics = legacy ? Object.create(null) : result.topics || {}, extras = [];
  if (legacy) for (const row of result.projects) {
    if (!plain(row)) throw fail('INVALID_PROJECT_SCHEMA');
    if (!contract.fixed.has(row.project_id)) {
      if (!contract.looseRefs.size) { extras.push(row); continue; }
      const refs = Array.isArray(row.source_refs) ? row.source_refs.filter(ref => contract.looseRefs.has(ref)) : [];
      if (!refs.length) throw fail('INVENTED_SOURCE_REF');
      for (const ref of refs) { if (Object.hasOwn(topics, ref)) throw fail('INVALID_PROJECT_SCHEMA'); topics[ref] = row; }
      continue;
    }
    if (Object.hasOwn(authored, row.project_id)) throw fail('INVALID_PROJECT_SCHEMA');
    authored[row.project_id] = row;
  }
  if (!plain(authored) || Object.keys(authored).length !== contract.fixed.size || [...contract.fixed.keys()].some(id => !Object.hasOwn(authored, id))) throw fail('SOURCE_COVERAGE_MISSING');
  if (!plain(topics) || Object.keys(topics).length !== contract.loose.size || [...contract.loose.keys()].some(ref => !Object.hasOwn(topics, ref))) throw fail('SOURCE_COVERAGE_MISSING');
  const targets = [...contract.fixed].map(([id, group]) => [id, group, authored[id]]).concat([...contract.loose].map(([ref, group]) => [group.id, group, topics[ref]]));
  const projects = targets.map(([id, group, row]) => {
    if (!plain(row)) throw fail('INVALID_PROJECT_SCHEMA');
    const allowed = ['brief', ...fields, ...(group.name == null ? ['project_name'] : []), ...(legacy ? ['project_id', 'project_name', 'source_refs', 'item_sources'] : [])];
    if (Object.keys(row).some(key => !allowed.includes(key))) throw fail('INVALID_PROJECT_SCHEMA');
    const content = Object.fromEntries(['brief', ...fields].map(field => [field, row[field]]));
    let sources = legacy ? row.item_sources : undefined;
    if (contract.itemSources && group.sources.size === 1) {
      const key = [...group.sources][0];
      sources = Object.fromEntries(['brief', ...fields].map(field => [field, (field === 'brief' ? [content.brief] : content[field] || []).map(() => [key])]));
    } else if (!legacy && contract.itemSources && group.sources.size > 1) {
      sources = {};
      for (const field of ['brief', ...fields]) {
        const items = field === 'brief' ? [content.brief] : content[field];
        if (!Array.isArray(items) || items.some(item => !plain(item) || Object.keys(item).length !== 2 || !Object.hasOwn(item, 'text') || !Array.isArray(item.sources))) throw fail('INVALID_ITEM_SOURCES');
        if (items.some(item => !item.sources.length || item.sources.some(key => !group.sources.has(key)))) throw fail('INVALID_ITEM_SOURCES');
        sources[field] = items.map(item => [...new Set(item.sources)]);
        content[field] = field === 'brief' ? items[0].text : items.map(item => item.text);
      }
    }
    if (sources && group.sources.size > 1 && Object.values(sources).some(items => !Array.isArray(items) || items.some(keys => !Array.isArray(keys) || keys.some(key => !group.sources.has(key))))) throw fail('INVALID_ITEM_SOURCES');
    return { project_id: id, project_name: group.name ?? row.project_name, ...content, source_refs: [...group.refs], ...(sources ? { item_sources: sources } : {}) };
  });
  return { projects: [...projects, ...extras] };
}
