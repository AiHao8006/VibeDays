import { hash, DAY_BOUNDARY_VERSION } from './common.mjs';

const fields = ['project_id', 'project_name', 'brief', 'work', 'results', 'blockers', 'next_steps', 'source_refs'];
const boundary = { timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION };
const facts = entry => Object.fromEntries(fields.map(field => [field, structuredClone(entry[field])]));

/** Display-only reconstruction of an already validated publication. The new
 * source tree is deliberately not a source of content or grouping evidence.
 * This cannot be used to approve processing, consumption or synchronization. */
export function integrationDisplayInput(snapshot, liveSources = []) {
  const bySource = new Map(), days = new Map();
  const sourceFor = id => {
    if (!bySource.has(id)) bySource.set(id, { sourceId: id, label: id, metadata: { schema_version: 1, source_id: id, ...boundary }, projects: [], display: { protocol_version: 1, source_id: id, ...boundary, projects: [], anchors: {} }, days: [] });
    return bySource.get(id);
  };
  for (const day of snapshot.days) for (const row of day.projects) for (const entry of row.sourceEntries) {
    const source = sourceFor(entry.source_id);
    source.label = entry.source_name; source.metadata.kind = entry.producer; source.metadata.label = entry.source_name;
    let project = source.projects.find(project => project.id === entry.project_id);
    if (!project) {
      project = { id: entry.project_id, name: entry.project_name, paths: [], kind: entry.kind };
      source.projects.push(project); source.display.projects.push({ project_id: project.id, kind: entry.kind || 'unknown', membership_status: entry.membership_status || 'unknown' });
    } else if (['project', 'mixed'].includes(entry.membership_status)) {
      source.display.projects.find(value => value.project_id === project.id).membership_status = entry.membership_status;
    }
    let sourceDay = source.days.find(value => value.date === day.date);
    if (!sourceDay) {
      sourceDay = { schema_version: 1, source_id: source.sourceId, date: day.date, ...boundary, generated_at: entry.generated_at, model: entry.model, reasoning_effort: entry.reasoning_effort, coverage: structuredClone(entry.coverage), provisional: entry.provisional, projects: [] };
      source.days.push(sourceDay);
    }
    const original = facts(entry); sourceDay.projects.push(original);
    // Exact user counts already carry the source input hash. Recover that
    // binding from the immutable provenance, rather than from a newer day.
    const countHash = entry.coverage?.user_message_counts?.projects?.[entry.project_id]?.input_hash;
    if (countHash) sourceDay.input_hash ||= countHash;
    source.display.anchors[day.date] ||= {};
    source.display.anchors[day.date][project.id] = { ...structuredClone(entry.anchor), summary_hash: hash(original), input_hash: sourceDay.input_hash, kind: entry.kind || 'unknown' };
    if (!days.has(day.date)) days.set(day.date, []);
    days.get(day.date).push(structuredClone(entry));
  }
  for (const group of snapshot.projects) for (const member of group.members) {
    const separator = member.indexOf('/'), id = member.slice(0, separator), projectId = member.slice(separator + 1), source = sourceFor(id);
    if (!source.projects.some(project => project.id === projectId)) {
      source.projects.push({ id: projectId, name: group.name, paths: [], kind: group.kind });
      source.display.projects.push({ project_id: projectId, kind: group.kind });
    }
  }
  const sources = [...bySource.values()].sort((a, b) => a.sourceId.localeCompare(b.sourceId));
  for (const source of sources) for (const day of source.days) {
    day.input_hash ||= hash(['published-display', source.sourceId, day.date]);
    for (const anchor of Object.values(source.display.anchors[day.date] || {})) anchor.input_hash = day.input_hash;
  }
  const projects = sources.flatMap(source => source.projects.map(project => ({ member_key: source.sourceId + '/' + project.id, source_id: source.sourceId, project_id: project.id, name: project.name, kind: project.kind, paths: [], repository: null, logical_project_id: null, topic_redirect: null, briefs: source.days.flatMap(day => day.projects.filter(row => row.project_id === project.id).map(row => ({ date: day.date, brief: row.brief }))) })));
  const input = { inputHash: snapshot.manifest.input_hash, sourceDigests: structuredClone(snapshot.manifest.source_digests), sources, projects, days: [...days].sort(([a], [b]) => a.localeCompare(b)).map(([date, entries]) => ({ date, entries })) };
  const descriptors = sources.map(source => {
    const live = liveSources.find(value => value.sourceId === source.sourceId);
    // Only the separately verified endpoint OS is a display hint. Current
    // source facts/identity never replace the validated snapshot's contents.
    const deviceOS = live?.metadata?.device_os;
    const metadata = ['win32', 'linux', 'darwin'].includes(deviceOS) ? { ...source.metadata, device_os: deviceOS } : source.metadata;
    return { ...(live || {}), sourceId: source.sourceId, root: live?.root || snapshot.root, base: live?.base || snapshot.root, label: source.label, metadata, display: source.display };
  });
  return { input, sources: descriptors };
}
