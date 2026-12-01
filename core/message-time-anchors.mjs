import { diaryDate, hash } from './common.mjs';

/** Discard known injected wrappers before deciding whether a user sent content. */
export function cleanUserMessageBody(value) {
  if (typeof value !== 'string') return '';
  let text = value;
  if (/^\s*(?:Message Type:\s*(?:NEW_TASK|MESSAGE|FINAL_ANSWER)|<subagent_notification\b|<collaboration_message\b)/i.test(text)) return '';
  if (/^\s*##\s*Referenced (?:ChatGPT conversation|chats with Codex):/i.test(text) && text.includes('## My request:')) text = text.slice(text.indexOf('## My request:') + '## My request:'.length);
  text = text.replace(/^\s*#\s*AGENTS\.md instructions[^\n]*\n/i, '');
  // A loaded skill is delivered as a separate user-role envelope. Require its
  // native name/path header so ordinary discussion of <skill> stays intact.
  text = text.replace(/<skill>\s*<name>[^<]+<\/name>\s*<path>[^<]+<\/path>[\s\S]*?<\/skill>/gi, '');
  for (const tag of ['INSTRUCTIONS', 'environment_context', 'external_codex_apps_open_page', 'skills_instructions', 'permissions instructions', 'recommended_plugins', 'codex_internal_context', 'turn_aborted', 'system_reminder', 'workspace_context', 'agent_instructions']) {
    const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text.replace(new RegExp(`<${escaped}>[\\s\\S]*?<\\/${escaped}>`, 'gi'), '');
  }
  return text.replace(/<\/?user_query>/gi, '').trim();
}

export const missingTimeAnchor = () => ({ fraction: 0.5, source: 'missing', approximate: false, count: 0 });

/** Preserve the raw mean until after source/project aggregation. Provenance is
 * supplied by the native adapter, independently of any optional browser feature.
 */
export function messageTimeAnchor(day, row, material, classify, { timezone = 'Asia/Shanghai', boundaryHour = 4 } = {}) {
  if (!material || material.inputHash !== day.input_hash || !Array.isArray(material.messages) || typeof classify !== 'function') return missingTimeAnchor();
  const sourceIds = new Set(row._source_ids || [row.project_id]);
  const refs = new Set(row.source_refs || []), owners = new Map();
  for (const project of day.projects || [row]) for (const ref of project.source_refs || []) {
    if (!owners.has(ref)) owners.set(ref, new Set());
    owners.get(ref).add(project.project_id);
  }
  const formatter = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const observations = new Map(), conflicts = new Set();
  let approximate = row.project_id.startsWith('topic-');
  for (const message of material.messages) {
    if (message.role !== 'user' || classify(message) !== 'human' || !refs.has(message.sessionId)) continue;
    if (message.projectId ? !sourceIds.has(message.projectId) : owners.get(message.sessionId)?.size !== 1) continue;
    const timestamp = new Date(message.timestamp), text = cleanUserMessageBody(message.text);
    if (!Number.isFinite(timestamp.getTime()) || diaryDate(timestamp, timezone, boundaryHour) !== day.date || typeof message.id !== 'string' || !message.id || !text) continue;
    const identity = hash([message.sessionId, message.id]);
    const signature = hash([timestamp.toISOString(), [...text].length]);
    const previous = observations.get(identity);
    if (previous && previous.signature !== signature) { conflicts.add(identity); continue; }
    const parts = Object.fromEntries(formatter.formatToParts(timestamp).map(part => [part.type, part.value]));
    const seconds = Number(parts.hour) * 3600 + Number(parts.minute) * 60 + Number(parts.second) + timestamp.getUTCMilliseconds() / 1000;
    const turnTime = message.time_precision === 'turn' || typeof message.timestamp_basis === 'string' && message.timestamp_basis.startsWith('turn_');
    observations.set(identity, { signature, fraction: (seconds - boundaryHour * 3600 + 86400) % 86400 / 86400, approximate: !message.projectId || turnTime || previous?.approximate === true });
  }
  for (const id of conflicts) observations.delete(id);
  if (!observations.size) return missingTimeAnchor();
  const values = [...observations.values()];
  approximate ||= values.some(value => value.approximate);
  return { fraction: values.reduce((sum, value) => sum + value.fraction, 0) / values.length, source: approximate ? 'session' : 'message', approximate, count: values.length };
}

/** Repair existing public display metadata without rewriting diary facts. */
export function addPacketTimeAnchors(packet, available) {
  const result = structuredClone(packet), materials = new Map(available.days.map(day => [day.date, day]));
  if (!result.display) return result;
  result.display.anchors ||= {};
  for (const day of result.days) {
    if (materials.get(day.date)?.inputHash !== day.input_hash) continue;
    result.display.anchors[day.date] ||= {};
    for (const row of day.projects) {
      const old = result.display.anchors[day.date][row.project_id] || {};
      const descriptor = result.display.projects.find(project => project.project_id === row.project_id) || {};
      result.display.anchors[day.date][row.project_id] = { ...old, summary_hash: hash(row), input_hash: day.input_hash, ...messageTimeAnchor(day, row, materials.get(day.date), available.classify), kind: old.kind || descriptor.kind || 'unknown' };
    }
  }
  return result;
}
