import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, hash, modelSettings, readJson } from '../../../core/common.mjs';
import { privatePath, fail, validateGrokOutput, MAX_RESPONSE_BYTES, validTimestamp } from '../../model-common.mjs';
import { invokeGrokBackend } from '../../session-api-runtime.mjs';
import { validateReceipt } from '../../receipt.mjs';
import { matchesSessionContract, sessionContract, sessionModelLabel } from './protocol.mjs';

export async function prepare(config) {
  modelSettings(config);
  await privatePath(config, config.runtimeRoot);
  await privatePath(config, config.grokExternalResultsDir || config.grokExternalRoot
    || path.join(config.runtimeRoot, config.processing ? 'agent-session' : 'grok-external'));
}

async function execute(context, state) {
  const { config, prompt, selected, execution, runtime, schema, promptHash, schemaHash, receiptVersions, onProgress } = context;
  let result, externalProvenance = null, externalResultHash = null;
  const directory = await privatePath(config, config.grokExternalResultsDir || config.grokExternalRoot || path.join(runtime, config.processing ? 'agent-session' : 'grok-external'));
  const requestPath = await privatePath(config, path.join(directory, `request-${promptHash}.json`));
  const resultPath = await privatePath(config, path.join(directory, `result-${promptHash}.json`));
  const request = { ...sessionContract(selected), source_id: config.sourceId, model: selected.model, reasoning_effort: selected.reasoning, prompt_hash: promptHash, schema_hash: schemaHash, operation: receiptVersions.prompt_version, schema, input_prompt: prompt, receipt_metadata: receiptVersions, ...(config.processing ? { execution_backend: execution.backend, producer: execution.producer } : {}) };
  if (config.storageVersion === 2) Object.assign(request, { main_source_id: config.mainSourceId || config.sourceId, writer_id: config.writerId, source_kind: config.sourceKind });
  const prior = await readJson(requestPath);
  if (prior && hash(prior) !== hash(request)) throw fail('GROK_EXTERNAL_REQUEST_CONFLICT');
  if (!prior) await atomicJson(requestPath, request);
  const stat = await fs.stat(resultPath).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!stat) {
    const pointerPath = await privatePath(config, path.join(directory, 'pending.json'));
    await atomicJson(pointerPath, { source_id: config.sourceId, prompt_hash: promptHash, schema_hash: schemaHash, operation: request.operation, request_path: requestPath, result_path: resultPath, state: 'pending', ...(config.storageVersion === 2 ? { main_source_id: request.main_source_id, writer_id: request.writer_id, source_kind: request.source_kind } : {}) });
    const error = fail(config.processing ? 'AGENT_SESSION_REQUIRED' : 'GROK_EXTERNAL_REQUIRED', 'configuration', `In a usable ${execution.producer} session, select ${sessionModelLabel(selected)}, read ${requestPath}, save ${resultPath}, then rerun the original command. The result must accurately attest the requested model and settings`);
    Object.assign(error, { requestPath, resultPath, promptHash });
    onProgress({ phase: config.processing ? 'awaiting_agent_result' : 'awaiting_grok', requestPath, resultPath, promptHash });
    throw error;
  }
  if (!stat.isFile() || stat.size > MAX_RESPONSE_BYTES) throw fail('GROK_EXTERNAL_RESULT_INVALID', 'validation');
  let response;
  try { response = await readJson(resultPath); } catch { throw fail('GROK_EXTERNAL_RESULT_NOT_JSON', 'validation'); }
  const provenance = response?.provenance;
  const matchedProducer = config.processing ? provenance?.kind === 'agent_session' && provenance.producer === execution.producer : provenance?.kind === 'cursor_external' && provenance.producer === 'cursor';
  if (!matchesSessionContract(response, selected) || response.source_id !== config.sourceId || response.operation !== request.operation || response.prompt_hash !== promptHash || response.schema_hash !== schemaHash || response.model !== selected.model || response.reasoning_effort !== selected.reasoning || !matchedProducer || !validTimestamp(provenance.generated_at)) throw fail('GROK_EXTERNAL_RESULT_INVALID', 'validation');
  result = validateGrokOutput(response.output, schema);
  externalProvenance = { kind: provenance.kind, producer: provenance.producer, generated_at: provenance.generated_at };
  externalResultHash = hash(response);
  const pointerPath = await privatePath(config, path.join(directory, 'pending.json')), pointer = await readJson(pointerPath);
  if (pointer?.source_id === config.sourceId && pointer.prompt_hash === promptHash && pointer.schema_hash === schemaHash && pointer.operation === request.operation) await atomicJson(pointerPath, { ...pointer, state: 'completed', completed_at: new Date().toISOString() });
  Object.assign(state, { result, externalProvenance, externalResultHash });
}

export const invokeAgentSession = (config, prompt, options) => invokeGrokBackend(config, prompt, options, { kind: 'external', execute });
export default { id: 'agent-session', contractVersion: 1, prepare, invoke: invokeAgentSession, validateReceipt };
