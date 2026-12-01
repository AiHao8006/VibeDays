import fs from 'node:fs/promises';
import path from 'node:path';
import { DAY_BOUNDARY_VERSION, diaryDate, hash, readJson } from '../../core/common.mjs';
import { assertCollectorPath } from '../../core/collector-path.mjs';
import { applyHistoryScope } from '../../core/history-scope.mjs';
async function privateJson(config, file) { return readJson(await assertCollectorPath(config, file)); }
async function directories(config, root) {
  await assertCollectorPath(config, root);
  return (await fs.readdir(root, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; })).filter(item => item.isDirectory() && !item.isSymbolicLink()).map(item => path.join(root, item.name));
}
function cursorReportClasses(config, snapshot, raw, report) {
  if (!raw?.provenance || raw.provenance.producer !== 'cursor' || !Array.isArray(raw.messages) || !Array.isArray(report?.subagent_sessions) || report.source_id !== config.sourceId || report.exported_at !== raw.provenance.exported_at) return null;
  const byId = new Map(snapshot.messages.map(message => [message.id, message])), subagents = new Map(), roles = {};
  for (const row of report.subagent_sessions) {
    if (typeof row.session_id !== 'string' || subagents.has(row.session_id) || !Number.isSafeInteger(row.user_dispatch_messages) || row.user_dispatch_messages < 0) return null;
    subagents.set(row.session_id, row);
  }
  const classes = new Map(), sessions = new Set(), seen = new Set();
  let dispatch = 0;
  for (const row of raw.messages) {
    if (typeof row.session_id !== 'string' || typeof row.id !== 'string' || typeof row.text !== 'string' || !['user', 'assistant'].includes(row.role) || !Number.isFinite(Date.parse(row.timestamp)) || typeof row.project?.key !== 'string') return null;
    const id = 'cursor-message-' + hash([row.session_id, row.id]).slice(0, 32), sessionId = 'cursor-session-' + hash(row.session_id).slice(0, 32), normalized = byId.get(id);
    if (seen.has(id) || !normalized || normalized.sessionId !== sessionId || normalized.timestamp !== new Date(row.timestamp).toISOString() || normalized.role !== row.role || normalized.sourceTextHash !== hash(row.text) || normalized.projectId !== 'cursor-project-' + hash(row.project.key.trim()).slice(0, 24)) return null;
    seen.add(id); sessions.add(row.session_id); roles[row.role] = (roles[row.role] || 0) + 1;
    const agent = subagents.has(row.session_id);
    if (agent && row.role === 'user') dispatch++;
    classes.set(id, agent ? 'agent' : 'human');
  }
  if (report.messages !== raw.messages.length || report.sessions !== sessions.size || report.roles?.user !== roles.user || report.roles?.assistant !== roles.assistant || report.human_user_messages !== (roles.user || 0) - dispatch) return null;
  for (const [session, row] of subagents) if (raw.messages.filter(message => message.session_id === session && message.role === 'user').length !== row.user_dispatch_messages) return null;
  return classes;
}

export async function readUserCountMaterials(config) {
  const { readCursorSnapshot } = await import('./records.mjs');
  let full;
  try { full = await readCursorSnapshot(config); } catch (error) { if (error.code === 'CURSOR_EXPORT_REQUIRED') return { days: [], classify: () => null }; throw error; }
  const classes = new Map();
  for (const root of await directories(config, path.join(config.runtimeRoot, 'cursor-db-snapshots'))) {
    const report = await privateJson(config, path.join(root, 'export-report.json')), raw = await privateJson(config, path.join(root, 'records.json'));
    const verified = cursorReportClasses(config, full, raw, report);
    if (!verified) continue;
    for (const [id, kind] of verified) {
      const prior = classes.get(id);
      classes.set(id, prior && prior !== kind ? 'unknown' : kind);
    }
  }
  const scoped = applyHistoryScope(full, config.historyScope), byDate = new Map();
  for (const message of scoped.messages) {
    const date = diaryDate(new Date(message.timestamp), 'Asia/Shanghai', 4);
    if (!byDate.has(date)) byDate.set(date, []);
    byDate.get(date).push(message);
  }
  return { days: [...byDate].map(([date, messages]) => ({ date, messages, inputHash: hash({ version: 'cursor-records-1', source_id: config.sourceId, day_boundary_version: DAY_BOUNDARY_VERSION, messages }) })), classify: message => classes.get(message.id) || null };
}
