import fs from 'node:fs/promises';
import path from 'node:path';
import { DAY_BOUNDARY_VERSION, hash, readJson } from '../../core/common.mjs';
import { assertCollectorPath } from '../../core/collector-path.mjs';
import { applyHistoryScope } from '../../core/history-scope.mjs';
async function privateJson(config, file) { return readJson(await assertCollectorPath(config, file)); }
const HUMAN_CODEX_SOURCES = new Set(['user', 'vscode', 'chatgpt_handoff', 'voice_chat', 'cli', 'app']);
function classification(header) {
  if (header.summaryTask || header.guardianReview || ['subagent', 'guardian_review'].includes(header.threadSource)) return 'agent';
  return HUMAN_CODEX_SOURCES.has(header.threadSource) ? 'human' : null;
}

export async function readUserCountMaterials(config) {
  const saved = await privateJson(config, path.join(config.runtimeRoot, 'snapshot.json'));
  if (!saved || saved.day_boundary_hour !== 4 || saved.day_boundary_version !== DAY_BOUNDARY_VERSION || !Array.isArray(saved.days)) return { days: [], classify: () => null };
  const kinds = new Map(), root = path.join(config.runtimeRoot, 'source-cache');
  await assertCollectorPath(config, root);
  for (const file of await fs.readdir(root).catch(error => { if (error.code === 'ENOENT') return []; throw error; })) {
    if (!file.endsWith('.json')) continue;
    const cache = await privateJson(config, path.join(root, file)), header = cache?.header;
    if (!header?.id) continue;
    const kind = classification(header), previous = kinds.get(header.id);
    kinds.set(header.id, kinds.has(header.id) && previous !== kind ? null : kind);
  }
  const snapshot = applyHistoryScope(saved, config.historyScope);
  return { days: snapshot.days.filter(day => Array.isArray(day.messages) && day.inputHash === hash({ version: 4, messages: day.messages, coverage: day.coverage })), classify: message => kinds.get(message.sessionId) || null };
}
