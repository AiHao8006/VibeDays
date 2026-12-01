/** Encode synthetic published facts as the actual authored-facts request.
 * This is only a fixture adapter; production binds identities from its input. */
export function fixtureSummaryModelResult(rows, schema) {
  if (schema.properties?.projects?.type !== 'object') return { projects: rows };
  const encode = (row, target) => Object.fromEntries(Object.keys(target.properties).map(field => {
    if (field === 'project_name') return [field, row.project_name];
    if (field === 'brief') return [field, target.properties.brief.type === 'object' ? { text: row.brief, sources: row.item_sources?.brief?.[0] || [] } : row.brief];
    const objectItems = target.properties[field].items?.type === 'object';
    return [field, objectItems ? row[field].map((text, index) => ({ text, sources: row.item_sources?.[field]?.[index] || [] })) : row[field]];
  }));
  const projects = Object.fromEntries(Object.entries(schema.properties.projects.properties).map(([id, target]) => {
    const row = rows.find(row => row.project_id === id);
    if (!row) throw new Error('Synthetic summary missing requested project: ' + id);
    return [id, encode(row, target)];
  }));
  const topics = schema.properties.topics && Object.fromEntries(Object.entries(schema.properties.topics.properties).map(([ref, target]) => {
    const row = rows.find(row => row.source_refs?.includes(ref));
    if (!row) throw new Error('Synthetic summary missing requested session: ' + ref);
    return [ref, encode(row, target)];
  }));
  return { projects, ...(topics ? { topics } : {}) };
}
