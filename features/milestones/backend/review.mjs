import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { acquireLock, atomicJson, hash, inside, modelExecution, modelSettings, readJson } from '../../../core/common.mjs';
import { assertUserDataPath, readPreferences } from '../../../core/preferences.mjs';
import { collectIntegrationInput, readIntegrationSnapshot } from '../../../core/integration.mjs';
import { invokeModel, prepareModel } from '../../../processing/registry.mjs';
import { invokeCodex } from '../../../processing/backends/codex-cli/index.mjs';
import { digest, failure, milestoneTrajectories } from './evidence.mjs';
import { readMilestoneDocument, saveMilestoneAssessments } from './store.mjs';
import { readUserMaintenance } from '../../../core/user-maintenance.mjs';
import { throwIfCancelled } from '../../../core/cancellation.mjs';
import { resolveProcessingModel } from '../../../processing/registry.mjs';

const SCHEMA = fileURLToPath(new URL('../schemas/review.schema.json', import.meta.url));
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const exact = (value, keys) => plain(value) && Object.keys(value).sort().join(',') === [...keys].sort().join(',');
const text = (value, maximum, blank = false) => typeof value === 'string' && [...value].length <= maximum && (blank || value.trim());
const invalid = (code, field, rule, index = null, citationIndex = null) => Object.assign(failure(code), { validator: { field, rule, assessment_index: index, evidence_index: citationIndex } });

export function validateMilestoneReview(output, targets) {
  if (!exact(output, ['assessments'])) throw invalid('MILESTONES_RESULT_INVALID', '$', 'exact_object_fields');
  if (!plain(output.assessments)) throw invalid('MILESTONES_RESULT_INVALID', 'assessments', 'object_required');
  if (!exact(output.assessments, targets.map(target => target.date))) throw invalid('MILESTONES_RESULT_INVALID', 'assessments', 'exact_target_dates');
  return targets.map((target, index) => {
    let item = output.assessments[target.date];
    const field = 'assessments[' + index + ']';
    const reject = (name, rule) => { throw invalid('MILESTONES_RESULT_INVALID', field + (name ? '.' + name : ''), rule, index); };
    if (plain(item) && item.awarded === false) {
      if (Object.hasOwn(item, 'title') && item.title !== '') reject('title', 'empty_string_if_not_awarded');
      if (Object.hasOwn(item, 'evidence') && (!Array.isArray(item.evidence) || item.evidence.length)) reject('evidence', 'empty_array_if_not_awarded');
      item = { ...item, title: '', evidence: [] };
    }
    if (!exact(item, ['awarded', 'title', 'reason', 'evidence'])) reject('', 'exact_object_fields');
    if (typeof item.awarded !== 'boolean') reject('awarded', 'boolean_required');
    if (!text(item.title, 100, !item.awarded)) reject('title', 'string_max100_nonblank_if_awarded');
    if (!text(item.reason, 600)) reject('reason', 'nonblank_string_max600');
    if (!Array.isArray(item.evidence) || item.evidence.length > 8) reject('evidence', 'array_max8');
    if (item.awarded && !item.evidence.length) reject('evidence', 'citation_required_if_awarded');
    if (!item.awarded && item.title !== '') reject('title', 'empty_string_if_not_awarded');
    if (!item.awarded && item.evidence.length) reject('evidence', 'empty_array_if_not_awarded');
    const byId = new Map(target.facts.map(fact => [fact.fact_id, fact])), seen = new Set();
    const evidence = item.evidence.map((citation, citationIndex) => {
      const citationField = field + '.evidence[' + citationIndex + ']';
      const rejectCitation = (name, rule) => { throw invalid('MILESTONES_EVIDENCE_INVALID', citationField + (name ? '.' + name : ''), rule, index, citationIndex); };
      if (!exact(citation, ['fact_id', 'quote'])) rejectCitation('', 'exact_object_fields');
      const fact = byId.get(citation?.fact_id);
      if (!fact) rejectCitation('fact_id', 'fact_from_exact_target_date');
      if (!text(citation.quote, 1200)) rejectCitation('quote', 'nonblank_string_max1200');
      if (!fact.results.some(result => typeof result === 'string' && result.includes(citation.quote))) rejectCitation('quote', 'exact_published_result_quote');
      if (seen.has(citation.fact_id + '\n' + citation.quote)) rejectCitation('', 'unique_citation');
      seen.add(citation.fact_id + '\n' + citation.quote);
      return { fact_id: fact.fact_id, date: fact.date, member_key: fact.member_key, quote: citation.quote };
    });
    return { ...item, date: target.date, fingerprint: target.fingerprint, evidence };
  });
}

function retryPrompt(base, targets, error, attempt) {
  const dataStart = base.lastIndexOf('\n');
  // Only validator-created field/rule/index strings and exact required target
  // identities become instructions. Never echo rejected model/source text here.
  const feedback = { attempt, attempt_total: 3, error_code: error.code, failed_validation: error.validator, required_targets: targets.map(({ date }) => ({ date })) };
  return base.slice(0, dataStart) + '\nThe previous response failed strict application validation. Return a fresh complete response, correcting the trusted validation failure below. Use every fixed target date key in the schema. All original evidence and schema constraints still apply.\n' + JSON.stringify({ trusted_validation_feedback: feedback }) + base.slice(dataStart);
}

function compactRetryPrompt(base, { validator }, attempt, limit) {
  const body = base.slice(base.indexOf('\n'));
  const instruction = `Retry ${attempt}: fix ${validator.field}`;
  const detailed = `${instruction} (${validator.rule}). Return schema JSON.${body}`;
  if (Buffer.byteLength(detailed) <= limit) return detailed;
  const shorter = `${instruction}. Return schema JSON.${body}`;
  if (Buffer.byteLength(shorter) <= limit) return shorter;
  // This instruction is shorter than the original introduction. The body
  // still contains all dates, fingerprints and source evidence.
  const minimal = `Retry ${attempt}: return the complete schema JSON.${body}`;
  return Buffer.byteLength(minimal) <= limit ? minimal : null;
}

async function receiptMetadata(config, response, prompt, audited, promptVersion, strategyVersion, schemaPath) {
  if (!response.receipt) {
    if (audited) throw failure('MILESTONES_RECEIPT_MISSING');
    return { provider: 'synthetic_test', authentication_verified: false, receipt_id: null };
  }
  const file = await assertUserDataPath(config, response.receipt);
  if (!inside(path.join(config.runtimeRoot, 'receipts'), file) || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json$/i.test(path.basename(file))) throw failure('MILESTONES_RECEIPT_INVALID');
  const receipt = await readJson(file), selected = modelSettings(config), execution = modelExecution(config);
  if (receipt?.id !== path.basename(file, '.json') || receipt.success !== true || receipt.source_id !== config.sourceId || receipt.model !== selected.model || receipt.reasoning_effort !== selected.reasoning || receipt.provider !== execution.receiptProvider || receipt.authentication_verified !== execution.authenticationVerified || receipt.prompt_sha256 !== hash(prompt) || receipt.schema_hash !== hash(await fs.readFile(schemaPath)) || receipt.prompt_version !== promptVersion || receipt.strategy_version !== strategyVersion) throw failure('MILESTONES_RECEIPT_INVALID');
  return { provider: receipt.provider, authentication_verified: receipt.authentication_verified, receipt_id: receipt.id };
}

function coverage(target) {
  if (target.facts.some(fact => fact.provisional || fact.coverage.status === 'partial')) return 'partial';
  return target.facts.every(fact => fact.coverage.status === 'complete') ? 'complete' : 'unknown';
}

/** Called only by full refresh or an explicit agent backfill. Plain sync never
 * imports this module or invokes a model. Negative assessments are cached too. */
export async function reviewMilestones(config, input, { integrated, invoke = invokeModel, currentInputReader = collectIntegrationInput, onProgress = () => {}, readPreferences: preferences = readPreferences, prepare = prepareModel } = {}) {
  if (config.viewer || !(await preferences(config)).milestonesEnabled) return { state: 'disabled', checked: 0, awarded: 0, cached: 0 };
  if (invoke === invokeModel || invoke === invokeCodex) await resolveProcessingModel(config);
  config = { ...config, lunaOperationPinned: true };
  // Import prompt text only after the explicit persisted opt-in check.
  const { milestonePrompt, MILESTONES_PROMPT_VERSION, MILESTONES_STRATEGY_VERSION } = await import('./prompt.mjs');
  const trajectories = milestoneTrajectories(input, integrated), selected = modelSettings(config), audited = invoke === invokeModel || invoke === invokeCodex;
  const maintenance = await readUserMaintenance(config, { snapshot: integrated });
  const queue = await Promise.all(trajectories.map(async project => {
    const document = await readMilestoneDocument(config, project), manualDates = new Set((document.manual || []).map(item => item.date));
    const protectedDates = new Set(project.days.filter(day => manualDates.has(day.date) || maintenance.contentProtected(project.project_id, day.date)).map(day => day.date));
    return { project, document, protectedDates, eligible: project.days.filter(day => !protectedDates.has(day.date) && day.facts.some(fact => fact.results.length)) };
  }));
  const total = queue.reduce((count, item) => count + item.eligible.length, 0);
  let checked = 0, awarded = 0, cached = 0, calls = 0, prepared = false;
  for (const { project, document, protectedDates, eligible } of queue) {
    const existing = new Map(document.assessments.map(item => [item.date, item]));
    const pending = eligible.filter(day => {
      const item = existing.get(day.date), reusable = item?.fingerprint === day.fingerprint && item.review.prompt_version === MILESTONES_PROMPT_VERSION && item.review.strategy_version === MILESTONES_STRATEGY_VERSION;
      if (reusable) { cached++; checked++; awarded += Number(item.awarded); }
      return !reusable;
    });
    while (pending.length) {
      let size = Math.min(24, pending.length), targets, context, prompt, contextComplete;
      for (;;) {
        targets = pending.slice(0, size);
        const targetDates = new Set(targets.map(day => day.date));
        context = project.days.filter(day => day.date <= targets.at(-1).date && !targetDates.has(day.date) && !protectedDates.has(day.date)).map(({ date, facts }) => ({ date, facts }));
        contextComplete = ![...protectedDates].some(date => date <= targets.at(-1).date);
        prompt = milestonePrompt(project, context, targets, contextComplete);
        const limit = config.maxPromptBytes ?? 131072;
        while (context.length && Buffer.byteLength(prompt) > limit) {
          context.shift(); contextComplete = false; prompt = milestonePrompt(project, context, targets, contextComplete);
        }
        if (Buffer.byteLength(prompt) <= limit) break;
        if (size === 1) throw failure('MILESTONES_PROMPT_EXCEEDS_BUDGET');
        size--;
      }
      const schema = await readJson(SCHEMA), dates = targets.map(target => target.date);
      schema.properties.assessments.required = dates;
      schema.properties.assessments.properties = Object.fromEntries(dates.map(date => [date, { $ref: '#/$defs/assessment' }]));
      const schemaPath = await assertUserDataPath(config, path.join(config.runtimeRoot, 'features', 'milestones', 'schemas', digest(schema) + '.json'));
      await atomicJson(schemaPath, schema);
      if (audited && !prepared) { await prepare(config); prepared = true; }
      let decisions, receipt;
      for (let attempt = 1; attempt <= 3; attempt++) {
        throwIfCancelled(config);
        await onProgress({ phase: 'reviewing_milestones', completed: checked, total, project_id: project.project_id, date: targets[0].date, attempt, attempt_total: 3 });
        let response;
        try {
          response = await invoke(config, prompt, { schemaPath, onProgress, receiptMetadata: { prompt_version: MILESTONES_PROMPT_VERSION, strategy_version: MILESTONES_STRATEGY_VERSION } });
        } catch (error) {
          throwIfCancelled(config);
          // A session provider may reject the output schema before exposing a
          // candidate. Use a fresh request key without recording a rejection.
          if (attempt === 3 || error.code !== 'GROK_RESULT_SCHEMA_INVALID' || modelExecution(config).backend !== 'agent-session') throw error;
          const validation = { validator: { field: '$', rule: 'output_must_match_schema' } };
          const retry = compactRetryPrompt(milestonePrompt(project, context, targets, contextComplete), validation, attempt + 1, config.maxPromptBytes ?? 131072);
          if (!retry) throw error;
          prompt = retry;
          continue;
        }
        calls++;
        throwIfCancelled(config);
        // Never retry a receipt or input failure.
        receipt = await receiptMetadata(config, response, prompt, audited, MILESTONES_PROMPT_VERSION, MILESTONES_STRATEGY_VERSION, schemaPath);
        const current = await currentInputReader(config);
        if (typeof input.inputHash !== 'string' || current?.inputHash !== input.inputHash) throw failure('INTEGRATION_INPUT_CHANGED');
        try { decisions = validateMilestoneReview(response.result, targets); break; }
        catch (error) {
          if (!['MILESTONES_RESULT_INVALID', 'MILESTONES_EVIDENCE_INVALID'].includes(error.code) || !error.validator) throw error;
          const rejection = await assertUserDataPath(config, path.join(config.runtimeRoot, 'features', 'milestones', 'rejections', crypto.randomUUID() + '.json'));
          await atomicJson(rejection, { operation: MILESTONES_PROMPT_VERSION, project_id: project.project_id, attempt, attempt_total: 3, rejected_at: new Date().toISOString(), targets: targets.map(({ date, fingerprint }) => ({ date, fingerprint })), error_code: error.code, validation: error.validator, prompt_hash: hash(prompt), result_hash: digest(response.result ?? null), receipt_id: receipt.receipt_id, receipt_hash: response.receipt ? hash(await fs.readFile(response.receipt)) : null, result: response.result ?? null });
          if (attempt === 3) throw Object.assign(error, { attempts: attempt, rejectionReport: rejection });
          prompt = retryPrompt(milestonePrompt(project, context, targets, contextComplete), targets, error, attempt + 1);
          const limit = config.maxPromptBytes ?? 131072;
          if (Buffer.byteLength(prompt) > limit) prompt = compactRetryPrompt(milestonePrompt(project, context, targets, contextComplete), error, attempt + 1, limit);
          if (!prompt) throw error;
        }
      }
      const review = { reviewed_at: new Date().toISOString(), model: selected.model, reasoning_effort: selected.reasoning, ...receipt, source_input_hash: input.inputHash, prompt_version: MILESTONES_PROMPT_VERSION, strategy_version: MILESTONES_STRATEGY_VERSION };
      const report = await assertUserDataPath(config, path.join(config.runtimeRoot, 'features', 'milestones', 'reviews', crypto.randomUUID() + '.json'));
      await atomicJson(report, { operation: MILESTONES_PROMPT_VERSION, project_id: project.project_id, prompt_hash: hash(prompt), evidence_hash: digest({ context, targets }), context_complete: contextComplete, decisions, review });
      await saveMilestoneAssessments(config, project, decisions.map((item, index) => ({ ...item, context_complete: contextComplete, coverage: coverage(targets[index]), review })));
      checked += targets.length; awarded += decisions.filter(item => item.awarded).length; pending.splice(0, targets.length);
    }
  }
  await onProgress({ phase: 'reviewing_milestones', completed: checked, total });
  return { state: total ? 'completed' : 'empty', checked, awarded, cached, model_calls: calls, projects: trajectories.length };
}

export async function backfillMilestones(config, options = {}) {
  if (config.viewer || !(await readPreferences(config)).milestonesEnabled) return { state: 'disabled', checked: 0, awarded: 0, cached: 0 };
  const action = await acquireLock(config, await assertUserDataPath(config, path.join(config.runtimeRoot, 'data-action.lock')), { kind: 'data-action', action: 'milestones-backfill', sourceId: config.sourceId });
  let collector;
  try {
    collector = await acquireLock(config, await assertUserDataPath(config, path.join(config.runtimeRoot, 'collector.lock')), { kind: 'milestones-backfill', sourceId: config.sourceId });
    const snapshot = await readIntegrationSnapshot(config);
    if (!snapshot && options.allowEmpty === true) {
      const input = await (options.currentInputReader || collectIntegrationInput)(config);
      if (Array.isArray(input?.days) && input.days.length === 0) return { state: 'empty', checked: 0, awarded: 0, cached: 0, model_calls: 0, projects: 0 };
    }
    if (!snapshot || snapshot.stale) throw failure('MILESTONES_CURRENT_INTEGRATION_REQUIRED');
    return await reviewMilestones(config, snapshot.currentInput, { ...options, integrated: snapshot });
  } finally { await collector?.release(); await action.release(); }
}
