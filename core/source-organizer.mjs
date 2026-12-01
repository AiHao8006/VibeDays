import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { hash, modelExecution, modelSettings, assertProjectPath, atomicJson } from './common.mjs';
import { reduceSummaryRows, invokeCodex, invokeModel, prepareModel, summaryIdentity } from './summarizer.mjs';
import { validateSourcePacket } from './source-packet.mjs';
import { assertCollectorPath } from './collector-path.mjs';
import { rebindUserMessageCounts } from './user-message-counts.mjs';
import { readUserMaintenance } from './user-maintenance.mjs';
import { resolveProcessingModel } from '../processing/registry.mjs';
import { summaryProvenance } from '../processing/config.mjs';

/** Explicit actions ask the source's selected model to organize the latest local diary.
 * Unchanged historical diaries keep their original facts and provenance. */
export async function organizeSourcePacket(config, input, { invoke = invokeModel, onProgress = () => {}, additionalReviewNotes = '' } = {}) {
  if (invoke === invokeModel || invoke === invokeCodex) await resolveProcessingModel(config, { refresh: true });
  config = { ...config, lunaOperationPinned: true };
  if (typeof additionalReviewNotes !== 'string') throw Object.assign(new Error("Additional diary review notes must be text."), { code: 'INVALID_SUMMARY_REVIEW_NOTES', category: 'configuration' });
  const extraNotes = additionalReviewNotes.trim();
  const packet = structuredClone(input);
  validateSourcePacket(config, packet);
  const latest = packet.days.filter(day => day.projects.length).sort((a, b) => a.date.localeCompare(b.date)).at(-1);
  if (!latest) throw Object.assign(new Error("This source has no diaries to organize yet."), { code: 'SOURCE_EMPTY' });
  const maintenance = await readUserMaintenance(config);
  const preserved = latest.projects.filter(row => maintenance.contentProtected(row.project_id, latest.date, config.sourceId));
  const candidates = latest.projects.filter(row => !maintenance.contentProtected(row.project_id, latest.date, config.sourceId));
  if (!candidates.length) return packet;
  const curationInputHash = hash({ operation: 'source-curation-v1', input: latest, ...(extraNotes ? { additional_review_notes: extraNotes } : {}) });
  const runtimeRoot = assertProjectPath(config, path.join(config.runtimeRoot, 'source-curation', crypto.randomUUID()));
  await assertCollectorPath(config, runtimeRoot);
  await fs.mkdir(runtimeRoot, { recursive: true });
  const curatedConfig = { ...config, runtimeRoot, grokExternalResultsDir: config.grokExternalResultsDir || config.grokExternalRoot || path.join(config.runtimeRoot, config.processing?.backend === 'agent-session' ? 'agent-session' : 'grok-external'), xaiApiKeyFile: config.xaiApiKeyFile || path.join(config.runtimeRoot, 'xai-key.txt') };
  if (invoke === invokeModel || invoke === invokeCodex) await prepareModel(curatedConfig);
  onProgress({ phase: 'organizing_local', date: latest.date, completed: 0, total: 1 });
  const result = await reduceSummaryRows(curatedConfig, { date: latest.date, inputHash: curationInputHash }, packet.projects.filter(project => candidates.some(row => row.project_id === project.id)), candidates, {
    invoke, onProgress,
    reviewNotes: '这是本端推送或刷新前的日记整理。去除重复表述，按工作、实际成果、失败和下一步组织最新日的全部事实。仅凭摘要材料，保留全部项目身份和来源引用，不将计划改成完成，不借其他日期或其他端补造事实。历史日期保留，不需要重新概括。' + (extraNotes ? '\n' + extraNotes : ''),
  });
  const beforeCuration = structuredClone(latest);
  latest.projects = [...result.projects, ...preserved].sort((one, two) => one.project_id.localeCompare(two.project_id));
  rebindUserMessageCounts(beforeCuration, latest);
  const selected = modelSettings(config);
  const execution = modelExecution(config);
  latest.model = selected.model; latest.reasoning_effort = selected.reasoning;
  if (selected.provider === 'xai' || config.processingBackend === 'codex-luna' || config.processing) {
    const audited = invoke === invokeModel || (execution.backend === 'codex-cli' && invoke === invokeCodex);
    latest.coverage = { ...latest.coverage, summary_provenance: summaryProvenance(execution, audited, result.receipts.map(file => path.basename(file, '.json'))) };
  }
  latest.generated_at = new Date().toISOString();
  Object.assign(latest, await summaryIdentity(config));
  const anchors = packet.display.anchors[latest.date] ||= {};
  for (const row of latest.projects) anchors[row.project_id] = {
    ...(anchors[row.project_id] || { fraction: 0.5, source: 'missing', count: 0, approximate: false }),
    summary_hash: hash(row), input_hash: latest.input_hash,
  };
  validateSourcePacket(config, packet);
  await atomicJson(path.join(runtimeRoot, 'report.json'), { operation: 'source-curation-v1', source_id: config.sourceId, date: latest.date, model: latest.model, reasoning_effort: latest.reasoning_effort, receipts: result.receipts, input_hash: hash(input), output_hash: hash(packet), ...(extraNotes ? { curation_input_hash: curationInputHash, additional_review_notes_sha256: hash(extraNotes) } : {}) });
  if ((await readUserMaintenance(config)).revision !== maintenance.revision) throw Object.assign(new Error('USER_MAINTENANCE_CHANGED'), { code: 'USER_MAINTENANCE_CHANGED', category: 'validation' });
  onProgress({ phase: 'organizing_local', date: latest.date, completed: 1, total: 1 });
  return packet;
}
