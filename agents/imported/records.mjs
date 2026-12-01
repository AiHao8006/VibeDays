import path from 'node:path';
import { atomicJson, readJson, hash, diaryDate, dayBoundaryHour, dayBoundaryMetadata } from '../../core/common.mjs';
import { assertCollectorPath } from '../../core/collector-path.mjs';
import { applyHistoryScope } from '../../core/history-scope.mjs';
import { normalizeRepositoryIdentity } from '../../shared/repository-identity.mjs';

const fail = (code, message) => Object.assign(new Error(message), { code, category: 'collection' });
const fileFor = config => path.join(config.runtimeRoot, 'imported-records.json');
const text = value => typeof value === 'string' && value.trim().length > 0;
function timestamp(value) {
  if (typeof value !== 'string') return false;
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/i.exec(value);
  if (!parts || !Number.isFinite(Date.parse(value))) return false;
  const [year, month, day, hour, minute, second] = parts.slice(1, 7).map(Number);
  const date = new Date(`${parts[1]}-${parts[2]}-${parts[3]}T00:00:00Z`);
  return date.getUTCFullYear() === year && date.getUTCMonth() + 1 === month && date.getUTCDate() === day && hour < 24 && minute < 60 && second < 60 && (!parts[7] || Number(parts[7]) < 24 && Number(parts[8]) < 60);
}

/** Import a real export. The installation agent translates format, never invents content. */
export async function importAgentRecords(config, file) {
  file = await assertCollectorPath(config, file);
  const input = await readJson(file);
  if (!input || input.protocol_version !== 1 || input.producer !== config.sourceKind || !Array.isArray(input.records) || !Array.isArray(input.projects || [])) throw fail('AGENT_EXPORT_INVALID', 'A real export must identify its producer and contain records and projects.');
  const projects = new Map();
  for (const item of input.projects || []) {
    if (!item || !text(item.id) || !text(item.name) || !Array.isArray(item.paths || []) || (item.paths || []).some(value => typeof value !== 'string') || item.repository != null && typeof item.repository !== 'string' || item.logical_project_id != null && !text(item.logical_project_id)) throw fail('AGENT_EXPORT_INVALID', 'Exported projects require their real identifiers, names and paths.');
    if (projects.has(item.id)) throw fail('AGENT_EXPORT_INVALID', 'Duplicate project identifiers in the export.');
    const repository = item.repository ? normalizeRepositoryIdentity(item.repository.includes('://') || item.repository.startsWith('git@') ? item.repository : 'https://' + item.repository) : null;
    if (item.repository && !repository) throw fail('AGENT_EXPORT_INVALID', 'Exported repository identities must be valid Git remote identities.');
    projects.set(item.id, { id: item.id, name: item.name, paths: item.paths || [], ...(repository ? { repository } : {}), ...(item.logical_project_id ? { logical_project_id: item.logical_project_id } : {}) });
  }
  const messages = new Map();
  for (const item of input.records) {
    if (!item || !text(item.id) || !text(item.session_id) || !timestamp(item.timestamp) || !['user', 'assistant'].includes(item.role) || !text(item.text)) throw fail('AGENT_EXPORT_INVALID', 'Real user/assistant records require stable IDs, explicit timestamp offsets and text.');
    if (item.project_id != null && !projects.has(item.project_id)) throw fail('AGENT_EXPORT_INVALID', 'A record references an unknown exported project.');
    const project = projects.get(item.project_id);
    const message = { id: item.id, sessionId: item.session_id, timestamp: new Date(item.timestamp).toISOString(), role: item.role, text: item.text, projectId: project?.id || null, projectName: project?.name || null, cwd: typeof item.cwd === 'string' ? item.cwd : null, title: typeof item.title === 'string' ? item.title : '' };
    const key = message.sessionId + '\0' + message.id;
    if (messages.has(key) && hash(messages.get(key)) !== hash(message)) throw fail('AGENT_EXPORT_INVALID', 'Conflicting duplicate records in the export.');
    messages.set(key, message);
  }
  const previous = await readJson(fileFor(config));
  if (previous && (previous.source_id !== config.sourceId || previous.writer_id !== config.writerId || previous.producer !== config.sourceKind)) throw fail('AGENT_EXPORT_IDENTITY_CONFLICT', 'The private export checkpoint belongs to another source.');
  const merged = new Map((previous?.messages || []).map(item => [item.sessionId + '\0' + item.id, item]));
  for (const [key, value] of messages) merged.set(key, value);
  const registry = new Map((previous?.projects || []).map(item => [item.id, item]));
  for (const [key, value] of projects) registry.set(key, value);
  const limitations = [...new Set([...(previous?.limitations || []), ...(input.coverage?.limitations || [])].filter(value => typeof value === 'string'))];
  const saved = { schema_version: 1, source_id: config.sourceId, writer_id: config.writerId, producer: config.sourceKind, messages: [...merged.values()], projects: [...registry.values()], limitations, export_hash: hash(input), imported_at: new Date().toISOString() };
  await atomicJson(await assertCollectorPath(config, fileFor(config)), saved);
  const snapshot = await collectImportedSnapshot(config);
  return { source_id: config.sourceId, imported: messages.size, records: snapshot.stats.messages, coverage: 'partial', limitations };
}

export async function collectImportedSnapshot(config, { persist = true } = {}) {
  const saved = await readJson(fileFor(config));
  if (!saved) throw fail('AGENT_EXPORT_REQUIRED', 'This agent needs a real export before collection can continue.');
  if (saved.source_id !== config.sourceId || saved.writer_id !== config.writerId || saved.producer !== config.sourceKind || !Array.isArray(saved.messages)) throw fail('AGENT_EXPORT_IDENTITY_CONFLICT', 'The private export checkpoint is not bound to this source.');
  const groups = new Map();
  for (const message of saved.messages) {
    const date = diaryDate(new Date(message.timestamp), config.timezone || 'Asia/Shanghai', dayBoundaryHour(config));
    if (!groups.has(date)) groups.set(date, []);
    groups.get(date).push(message);
  }
  const days = [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([date, messages]) => {
    messages.sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.sessionId.localeCompare(b.sessionId) || a.id.localeCompare(b.id));
    const coverage = { status: 'partial', producer: saved.producer, reason: 'A producer export does not independently establish full history or attachment coverage.', limitations: saved.limitations || [], record_count: messages.length };
    return { date, messages, coverage, inputHash: hash({ version: 4, messages, coverage }), external_refs: [...new Set(messages.filter(item => !item.projectId).map(item => item.sessionId))].sort() };
  });
  const snapshot = applyHistoryScope({ days, projects: saved.projects, errors: [], stats: { messages: saved.messages.length, activeDays: days.length, firstDate: days[0]?.date || null, lastDate: days.at(-1)?.date || null }, ...dayBoundaryMetadata(config) }, config.historyScope);
  if (persist) await atomicJson(await assertCollectorPath(config, path.join(config.runtimeRoot, 'snapshot.json')), snapshot);
  return snapshot;
}
