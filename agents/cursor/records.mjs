import fs from 'node:fs/promises';
import { matchesSessionContract, sessionModelLabel } from '../../processing/backends/agent-session/protocol.mjs';
import path from 'node:path';
import { acquireLock, atomicJson, DAY_BOUNDARY_VERSION, diaryDate, hash, inside, modelExecution, modelSettings, normalizeSourcePath, readJson, scriptsRoot } from '../../core/common.mjs';
import { assertCursor, privatePath, recordFile, snapshotDigest, readCursorSnapshot } from './checkpoint.mjs';
export { readCursorSnapshot } from './checkpoint.mjs';
import { normalizeRepositoryIdentity, prepareSourcePacket, validateSourcePacket } from '../../core/source-packet.mjs';
import { invokeCodex, invokeModel, prepareModel, summarizeDay, summaryIdentity, PROMPT_VERSION } from '../../core/summarizer.mjs';
import { validateSourceSummary } from '../../core/topic-resolution.mjs';
import { applyHistoryScope } from '../../core/history-scope.mjs';
import { addPacketUserMessageCounts } from '../../core/user-count-backfill.mjs';
import { resolveProcessingModel } from '../../processing/registry.mjs';
import { summaryProvenance } from '../../processing/config.mjs';
import { isLunaModel, usesLatestLuna } from '../../processing/luna-policy.mjs';

export const CURSOR_RECORDS_VERSION = 1;
const LIMIT = 64 * 1024 * 1024;
const fail = (code, message) => Object.assign(new Error(message), { code });
const inbox = config => path.join(config.runtimeRoot, 'cursor-inbox');
const externalRoot = config => config.grokExternalResultsDir || config.grokExternalRoot || path.join(config.runtimeRoot, config.processing ? 'agent-session' : 'grok-external');
const timestamp = value => {
  if (typeof value !== 'string') return false;
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!parts) return false;
  const [, year, month, day, hour, minute, second, offset] = parts;
  const maximum = new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate();
  return Number(year) >= 1000 && Number(month) >= 1 && Number(month) <= 12 && Number(day) >= 1 && Number(day) <= maximum && Number(hour) <= 23 && Number(minute) <= 59 && Number(second) <= 59 && (offset === 'Z' || Number(offset.slice(1, 3)) <= 23 && Number(offset.slice(4)) <= 59) && Number.isFinite(Date.parse(value));
};
const text = (value, maximum) => typeof value === 'string' && value.trim() && [...value].length <= maximum;
async function readPrivate(config, file) {
  if (!inside(path.join(config.scriptsRoot || scriptsRoot, '.local'), path.resolve(file))) throw fail('CURSOR_PRIVATE_INPUT_REQUIRED', 'Raw Cursor records and model results must remain in the script repository\'s ignored .local directory.');
  const target = await privatePath(config, file), info = await fs.stat(target);
  if (!info.isFile() || info.size > LIMIT) throw fail('CURSOR_INPUT_LIMIT', 'Cursor exports must be regular project-local files no larger than 64 MiB.');
  return fs.readFile(target, 'utf8');
}
function provenance(value) {
  if (!value || value.producer !== 'cursor' || !text(value.export_method, 200) || !timestamp(value.exported_at) || !['partial', 'complete'].includes(value.coverage) || Object.keys(value).some(key => !['producer', 'export_method', 'exported_at', 'coverage'].includes(key))) throw fail('CURSOR_EXPORT_PROVENANCE_REQUIRED', 'Genuine exports must declare producer=cursor, export_method, timezone-qualified exported_at and coverage=partial/complete.');
  return { producer: 'cursor', export_method: value.export_method.trim(), exported_at: new Date(value.exported_at).toISOString(), coverage: value.coverage };
}
function parseExport(content) {
  const clean = content.replace(/^\uFEFF/, '').trim();
  let value;
  try { value = JSON.parse(clean); }
  catch {
    const lines = clean.split(/\r?\n/).filter(line => line.trim());
    try { const first = JSON.parse(lines.shift()); value = { ...first, messages: lines.map(line => JSON.parse(line)) }; }
    catch { throw fail('INVALID_CURSOR_EXPORT', 'The export must be a JSON object, or JSONL with metadata first and genuine records on subsequent lines.'); }
  }
  if (value?.schema_version !== CURSOR_RECORDS_VERSION || !Array.isArray(value.messages) || !value.messages.length || value.messages.length > 250000 || Object.keys(value).some(key => !['schema_version', 'provenance', 'messages'].includes(key))) throw fail('INVALID_CURSOR_EXPORT', 'The export requires schema_version=1 and a nonempty messages array.');
  return { metadata: provenance(value.provenance), messages: value.messages };
}
function projectIdentity(value) {
  if (!value || !text(value.key, 500) || !text(value.name, 100) || Object.keys(value).some(key => !['key', 'name', 'path', 'repository'].includes(key))) throw fail('INVALID_CURSOR_PROJECT', 'Each record requires a genuine project.key and project.name. Conversations without directories also require stable grouping.');
  if (value.path != null && (!text(value.path, 2000) || !path.isAbsolute(value.path))) throw fail('INVALID_CURSOR_PROJECT', 'The project path must be an explicit absolute path.');
  let repository = null;
  if (value.repository != null) {
    repository = normalizeRepositoryIdentity(value.repository) || normalizeRepositoryIdentity('https://' + value.repository);
    if (!repository) throw fail('INVALID_REPOSITORY_IDENTITY', 'The project repository identity is invalid.');
  }
  // Cursor supplies an export identity, while the script owns the public ID.
  const key = value.key.trim(), id = 'cursor-project-' + hash(key).slice(0, 24);
  return { id, name: value.name.trim(), paths: value.path ? [normalizeSourcePath(value.path)] : [], kind: 'external', ...(repository ? { repository, logical_project_id: 'repo:' + repository } : {}) };
}
function normalizeMessage(value) {
  if (!value || !text(value.id, 500) || !text(value.session_id, 500) || !timestamp(value.timestamp) || !['user', 'assistant'].includes(value.role) || typeof value.text !== 'string' || !value.text.trim() || Object.keys(value).some(key => !['id', 'session_id', 'timestamp', 'role', 'text', 'project'].includes(key))) throw fail('INVALID_CURSOR_MESSAGE', 'Records must contain genuine visible user/assistant messages with id, session_id, timezone-qualified timestamp and nonempty text. Tool output, system prompts and hidden reasoning are excluded from diary material.');
  const project = projectIdentity(value.project);
  const sessionId = 'cursor-session-' + hash(value.session_id).slice(0, 32);
  const clean = value.text.replace(/\b(?:sk-|xai-|gh[pousr]_|github_pat_)[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_CREDENTIAL]').replace(/\bBearer\s+[A-Za-z0-9._-]{16,}/gi, 'Bearer [REDACTED_CREDENTIAL]').replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_CREDENTIAL]').replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|password)\s*[:=]\s*)["']?[^\s"',;]+/gi, '$1[REDACTED_CREDENTIAL]');
  const message = { id: 'cursor-message-' + hash([value.session_id, value.id]).slice(0, 32), sessionId, timestamp: new Date(value.timestamp).toISOString(), role: value.role, text: clean, sourceTextHash: hash(value.text), projectId: project.id, projectName: project.name };
  return { project, message };
}
export async function withCursorLock(config, operation) {
  assertCursor(config);
  const lock = await acquireLock(config, await privatePath(config, path.join(config.runtimeRoot, 'collector.lock')), { kind: 'cursor-records', sourceId: config.sourceId });
  try { return await operation(lock); } finally { await lock.release(); }
}
async function assertHeldCursorLock(config, heldLock) {
  assertCursor(config);
  const owner = await readJson(await privatePath(config, path.join(config.runtimeRoot, 'collector.lock'))).catch(() => null);
  if (!heldLock || heldLock.pid !== process.pid || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(heldLock.instanceId || '') || owner?.pid !== process.pid || owner?.instanceId !== heldLock.instanceId || owner?.sourceId !== config.sourceId) throw fail('CURSOR_LOCK_NOT_OWNED', 'The inherited Cursor import lock must belong to this process, the current source and the current collector.lock instance.');
}
/** Append genuine exports only. Never read a Cursor global history database. */
export async function importCursorRecords(config, file, { heldLock = null } = {}) {
  const operation = async () => {
    const exported = parseExport(await readPrivate(config, file));
    const normalized = exported.messages.map(normalizeMessage), digest = hash({ metadata: exported.metadata, normalized });
    let saved;
    try { saved = await readCursorSnapshot(config); }
    catch (error) { if (error.code !== 'CURSOR_EXPORT_REQUIRED') throw error; saved = { schema_version: 1, source_id: config.sourceId, writer_id: config.writerId, projects: [], messages: [], exports: [] }; }
    const projects = new Map(saved.projects.map(item => [item.id, item])), messages = new Map(saved.messages.map(item => [item.id, item]));
    let added = 0;
    for (const { project, message } of normalized) {
      const oldProject = projects.get(project.id), oldMessage = messages.get(message.id);
      if (oldProject && hash(oldProject) !== hash(project)) throw fail('CURSOR_PROJECT_CONFLICT', 'The name, directory or repository changed for the same project.key. Inspect the export identity; it will not be rewritten silently.');
      if (oldMessage && hash(oldMessage) !== hash(message)) throw fail('CURSOR_MESSAGE_CONFLICT', 'One session/message ID has conflicting text, time or membership. Inspect the export; existing evidence will be preserved.');
      projects.set(project.id, project);
      if (!oldMessage) { messages.set(message.id, message); added++; }
    }
    const recordIds = [...new Set(normalized.map(item => item.message.id))].sort();
    const exports = saved.exports.some(item => item.digest === digest) ? saved.exports : [...saved.exports, { digest, ...exported.metadata, record_ids: recordIds }];
    const result = { ...saved, projects: [...projects.values()].sort((a, b) => a.id.localeCompare(b.id)), messages: [...messages.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.id.localeCompare(b.id)), exports };
    result.digest = snapshotDigest(result);
    await atomicJson(await privatePath(config, path.join(inbox(config), 'exports', digest + '.json')), { schema_version: 1, provenance: exported.metadata, messages: exported.messages });
    await atomicJson(await privatePath(config, recordFile(config)), result);
    if (added && modelSettings(config).provider === 'xai') {
      const pendingFile = await privatePath(config, path.join(externalRoot(config), 'pending.json'));
      const pending = await readJson(pendingFile);
      if (pending?.state === 'pending') await atomicJson(pendingFile, { ...pending, state: 'obsolete', reason: 'cursor_records_changed' });
    }
    return { source_id: config.sourceId, imported: added, total: result.messages.length, exports: result.exports.length, digest: result.digest, coverage: 'partial' };
  };
  if (heldLock != null) { await assertHeldCursorLock(config, heldLock); return operation(); }
  return withCursorLock(config, operation);
}
export function materialDays(config, snapshot) {
  const byDate = new Map();
  for (const message of snapshot.messages) {
    const date = diaryDate(new Date(message.timestamp), 'Asia/Shanghai', 4);
    if (!byDate.has(date)) byDate.set(date, []);
    byDate.get(date).push(message);
  }
  return [...byDate].sort(([a], [b]) => a.localeCompare(b)).map(([date, messages]) => {
    const ids = new Set(messages.map(message => message.id));
    const refs = snapshot.exports.filter(item => item.record_ids.some(id => ids.has(id))).map(item => ({ export_digest: item.digest, export_method: item.export_method, exported_at: item.exported_at, declared_coverage: item.coverage }));
    return { date, messages, inputHash: hash({ version: 'cursor-records-1', source_id: config.sourceId, day_boundary_version: DAY_BOUNDARY_VERSION, messages }), coverage: { status: 'partial', reason: 'Cursor export scope and non-text attachment coverage are limited. Visible records and export declarations do not establish complete historical coverage.', producer: 'cursor', exports: refs, record_count: messages.length }, external_refs: [] };
  });
}
function displayAnchor(day, row) {
  const refs = new Set(row.source_refs), messages = day.messages.filter(item => item.projectId === row.project_id && refs.has(item.sessionId));
  const seconds = messages.map(item => ((Date.parse(item.timestamp) + 8 * 3600000 - 4 * 3600000) % 86400000 + 86400000) % 86400000 / 86400000);
  return { summary_hash: hash(row), input_hash: day.inputHash, fraction: seconds.length ? Math.max(0.1, Math.min(0.9, seconds.reduce((a, b) => a + b) / seconds.length)) : 0.5, source: seconds.length ? 'message' : 'missing', approximate: false, count: seconds.length, kind: 'external', membership_status: 'cursor_export' };
}
async function validReceipts(config, files, { required = true, day, registry, projects } = {}) {
  if (!Array.isArray(files) || required && !files.length) return false;
  const selected = modelSettings(config), execution = modelExecution(config), identity = await summaryIdentity(config);
  let needsStageProof = required;
  for (const file of files) {
    if (typeof file !== 'string' || !inside(path.join(config.runtimeRoot, 'receipts'), path.resolve(file))) return false;
    const receipt = await readJson(await privatePath(config, file)).catch(() => null);
    if (!receipt?.success || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(receipt.id || '') || receipt.source_id !== config.sourceId || receipt.operation !== PROMPT_VERSION || receipt.model !== selected.model || receipt.reasoning_effort !== selected.reasoning || selected.fast === false && receipt.fast !== false || receipt.provider !== execution.receiptProvider || receipt.authentication_verified !== execution.authenticationVerified || config.processing && receipt.source_kind !== config.sourceKind || !/^[a-f0-9]{64}$/.test(receipt.schema_hash || '') || receipt.prompt_version !== PROMPT_VERSION || !/^[a-f0-9]{64}$/.test(receipt.prompt_sha256 || '') || path.basename(file) !== receipt.id + '.json') return false;
    if (receipt.schema_hash !== identity.schema_hash) needsStageProof = true;
    if (selected.provider === 'codex' && (receipt.source_kind !== config.sourceKind || receipt.model_verification !== 'cli_requested' || receipt.strategy_version !== 'coverage-index-1')) return false;
  }
  if (needsStageProof) {
    // A generated authored-facts schema differs from the published envelope.
    // Replay the exact input's accepted map/reduce caches read-only instead of
    // accepting an arbitrary schema hash or equating it to the public format.
    if (!day || !Array.isArray(registry) || !Array.isArray(projects)) return false;
    try {
      const replay = await summarizeDay(config, day, registry, { cacheOnly: true });
      if (JSON.stringify(replay.projects) !== JSON.stringify(projects) || JSON.stringify([...replay.receipts].sort()) !== JSON.stringify([...files].sort())) return false;
    } catch { return false; }
  }
  return true;
}
/** Caller owns collector.lock. Completed dates remain private until the entire packet is ready. */
export async function prepareCursorPacket(config, { summarize = summarizeDay, invoke, onProgress = () => {} } = {}) {
  assertCursor(config);
  const snapshot = applyHistoryScope(await readCursorSnapshot(config), config.historyScope), materials = materialDays(config, snapshot), identity = await summaryIdentity(config);
  if (!materials.length) throw fail('HISTORY_SCOPE_EMPTY', 'No genuine Cursor records are available in the selected history scope. Configuration and private exports are retained; push after new records are available.');
  if (summarize === summarizeDay && (!invoke || invoke === invokeModel || invoke === invokeCodex)) await resolveProcessingModel(config, { refresh: true });
  config = { ...config, lunaOperationPinned: true };
  const selected = modelSettings(config), execution = modelExecution(config), backend = config.processing ? execution.backend : selected.provider === 'codex' ? 'codex-luna' : config.grokBackend || 'external';
  let modelPrepared = false;
  let published;
  try { published = await prepareSourcePacket(config); }
  catch (error) { if (error.code !== 'SOURCE_NOT_PUBLISHED') throw error; published = null; }
  const registry = new Map([...(published?.projects || []), ...snapshot.projects].map(item => [item.id, item]));
  const days = [], anchors = {}, today = diaryDate(new Date(), 'Asia/Shanghai', 4);
  for (let index = 0; index < materials.length; index++) {
    const day = materials[index], cacheKey = hash({ input: day.inputHash, ...identity, prompt_version: PROMPT_VERSION, model: selected.model, reasoning: selected.reasoning, backend, ...(selected.provider === 'codex' ? { source_id: config.sourceId } : {}) });
    const previous = published?.days.find(item => item.date === day.date && item.input_hash === day.inputHash && ((item.model === selected.model || usesLatestLuna(config) && isLunaModel(item.model)) && item.reasoning_effort === selected.reasoning || selected.provider === 'codex' && item.model === 'grok-4.7' && item.reasoning_effort === 'low') && item.summary_version === identity.summary_version && item.schema_hash === identity.schema_hash);
    let cacheFile, saved = null;
    if (!previous) {
      cacheFile = await privatePath(config, path.join(inbox(config), 'summaries', cacheKey + '.json'));
      saved = await readJson(cacheFile).catch(() => null);
      if (saved?.cache_key !== cacheKey || !saved.day || saved.day_digest !== hash(saved.day) || saved.day?.source_id !== config.sourceId || saved.day?.date !== day.date || saved.day?.input_hash !== day.inputHash || saved.day?.model !== selected.model || saved.day?.reasoning_effort !== selected.reasoning || saved.day?.summary_version !== identity.summary_version || saved.day?.schema_hash !== identity.schema_hash || saved.day?.coverage?.status !== 'partial' || !await validReceipts(config, saved.receipts, { required: summarize === summarizeDay, day, registry: [...registry.values()], projects: saved.day.projects })) saved = null;
    }
    let result = previous || saved?.day;
    onProgress({ phase: 'organizing_local', date: day.date, completed: index, total: materials.length });
    if (!result) {
      if (!modelPrepared && selected.provider === 'codex' && summarize === summarizeDay && (!invoke || invoke === invokeModel)) { await prepareModel(config); modelPrepared = true; }
      const summarized = await summarize(config, day, [...registry.values()], { ...(invoke ? { invoke } : {}), onProgress });
      validateSourceSummary(day, [...registry.values()], summarized.projects);
      if (!await validReceipts(config, summarized.receipts || [], { required: summarize === summarizeDay, day, registry: [...registry.values()], projects: summarized.projects })) throw fail('CURSOR_SUMMARY_RECEIPT_INVALID', 'The Cursor summary lacks a valid processing receipt for the correct model and source.');
      for (const row of summarized.projects) if (!registry.has(row.project_id)) registry.set(row.project_id, { id: row.project_id, name: row.project_name, paths: [], kind: 'external' });
      const audited = summarize === summarizeDay && (!invoke || invoke === invokeModel || invoke === invokeCodex && execution.backend === 'codex-cli');
      const receiptIds = [];
      for (const file of summarized.receipts || []) {
        const receipt = await readJson(await privatePath(config, file));
        if (receipt?.id) receiptIds.push(receipt.id);
      }
      const processingProvenance = summaryProvenance(execution, audited, receiptIds);
      result = { schema_version: 1, source_id: config.sourceId, date: day.date, timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION, input_hash: day.inputHash, generated_at: new Date().toISOString(), model: selected.model, reasoning_effort: selected.reasoning, provisional: day.date === today, coverage: { ...day.coverage, summary_provenance: processingProvenance }, ...identity, projects: summarized.projects };
      await atomicJson(cacheFile, { cache_key: cacheKey, day_digest: hash(result), day: result, receipts: summarized.receipts || [] });
    }
    validateSourceSummary(day, [...registry.values()], result.projects);
    for (const row of result.projects) if (!registry.has(row.project_id)) registry.set(row.project_id, { id: row.project_id, name: row.project_name, paths: [], kind: 'external' });
    result = structuredClone(result);
    result.provisional = day.date === today;
    days.push(result); anchors[day.date] = Object.fromEntries(result.projects.map(row => [row.project_id, displayAnchor(day, row)]));
  }
  const projects = [...registry.values()].sort((a, b) => a.id.localeCompare(b.id));
  const packet = await addPacketUserMessageCounts(config, { protocol_version: 1, source: { schema_version: 1, protocol_version: 1, source_id: config.sourceId, writer_id: config.writerId, kind: config.sourceKind, label: config.sourceLabel || 'Local Cursor', timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION }, projects, days, display: { protocol_version: 1, source_id: config.sourceId, timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION, projects: projects.map((item, order) => ({ project_id: item.id, kind: 'external', membership_status: 'cursor_export', pinned: false, order, repository: item.repository || null, logical_project_id: item.logical_project_id || null })), anchors } });
  validateSourcePacket(config, packet);
  await atomicJson(await privatePath(config, path.join(inbox(config), 'prepared-packet.json')), packet);
  onProgress({ phase: 'organizing_local', completed: materials.length, total: materials.length });
  return packet;
}
/** Import an attested Cursor session artifact; downstream schema/ref checks still run. */
export async function importCursorResult(config, file, { requestHash = null } = {}) {
  return withCursorLock(config, async () => {
    const selected = modelSettings(config), execution = modelExecution(config);
    let result;
    try { result = JSON.parse(await readPrivate(config, file)); } catch (error) { if (error.code) throw error; throw fail('INVALID_GROK_EXTERNAL_RESULT', 'The external Grok result must be JSON.'); }
    if (!/^[a-f0-9]{64}$/.test(result?.prompt_hash || '')) throw fail('INVALID_GROK_EXTERNAL_RESULT', 'The Grok result lacks the genuine request prompt_hash.');
    if (requestHash && result.prompt_hash !== requestHash) throw fail('INVALID_GROK_EXTERNAL_RESULT', '--request does not match the result\'s genuine prompt_hash.');
    const requestFile = await privatePath(config, path.join(externalRoot(config), 'request-' + result.prompt_hash + '.json'));
    const request = await readJson(requestFile);
    if (execution.backend !== 'agent-session' || !request || !matchesSessionContract(request, selected) || !matchesSessionContract(result, selected) || result.source_id !== config.sourceId || result.source_id !== request.source_id || result.operation !== request.operation || result.prompt_hash !== request.prompt_hash || result.schema_hash !== request.schema_hash || result.model !== selected.model || result.reasoning_effort !== selected.reasoning || result.provenance?.kind !== execution.receiptProvider || result.provenance?.producer !== execution.producer || !timestamp(result.provenance?.generated_at) || !result.output || typeof result.output !== 'object' || Array.isArray(result.output)) throw fail('INVALID_GROK_EXTERNAL_RESULT', 'The result must match the existing request source, model, speed, operation and schema_hash, and attest the current agent as its external producer. It must not claim API authentication.');
    const target = await privatePath(config, path.join(externalRoot(config), 'result-' + result.prompt_hash + '.json'));
    await atomicJson(target, result);
    return { stored: true, schema_validated: false, prompt_hash: result.prompt_hash, result_path: target, next: 'Run cursor-prepare, push or refresh again to validate the summary and source references.' };
  });
}
export async function getCursorStatus(config) {
  const selected = modelSettings(config), execution = modelExecution(config);
  let saved;
  try { saved = applyHistoryScope(await readCursorSnapshot(config), config.historyScope); } catch (error) { if (error.code !== 'CURSOR_EXPORT_REQUIRED') throw error; }
  const pending = [];
  if (execution.backend === 'agent-session') {
    const root = await privatePath(config, externalRoot(config));
    const active = await readJson(await privatePath(config, path.join(root, 'pending.json')));
    if (active?.state === 'pending' && active.source_id === config.sourceId && /^[a-f0-9]{64}$/.test(active.prompt_hash || '')) pending.push({ prompt_hash: active.prompt_hash, operation: active.operation, request_path: path.join(root, 'request-' + active.prompt_hash + '.json'), result_path: path.join(root, 'result-' + active.prompt_hash + '.json') });
  }
  return { source_id: config.sourceId, model: selected.model, reasoning_effort: selected.reasoning, ...(selected.fast === false ? { fast: false } : {}), backend: config.processing ? execution.backend : selected.provider === 'codex' ? 'codex-luna' : config.grokBackend || 'external', records: saved?.messages.length || 0, days: saved ? materialDays(config, saved).length : 0, pending_requests: pending, state: !saved ? 'awaiting_export' : !saved.messages.length ? 'awaiting_records' : pending.length ? 'awaiting_grok' : 'ready', guidance: !saved ? 'Export genuine Cursor records to the project-private inbox, then run cursor-import.' : !saved.messages.length ? 'There are no genuine records in the selected history scope. Push after new records are available.' : pending.length ? `Use the configured ${sessionModelLabel(selected)} to process pending requests, save the corresponding result, then rerun this operation.` : selected.provider === 'codex' ? 'Push and refresh process Cursor records with local Codex Luna/high. Refresh also performs cross-source integration.' : execution.backend === 'agent-session' ? 'Push is available. Refresh creates cross-source integration requests for the current coding agent when needed.' : 'Push and refresh call the xAI API with the current model configuration.' };
}
