import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { atomicJson, dayBoundaryMetadata, hash, modelSettings, modelExecution } from '../core/common.mjs';
import { privatePath, fail, versions } from './model-common.mjs';

const DEFAULT_SCHEMA = fileURLToPath(new URL('../schemas/summary.schema.json', import.meta.url));

export async function invokeGrokBackend(config, prompt, {
  schemaPath = DEFAULT_SCHEMA, onProgress = () => {}, receiptMetadata = null,
  fetchImpl = globalThis.fetch, env = process.env,
} = {}, implementation) {
  const selected = modelSettings(config);
  const execution = modelExecution(config);
  if (selected.model !== 'grok-4.7' && !(execution.backend === 'agent-session' && selected.model === 'composer-2.5')) throw fail('GROK_SOURCE_REQUIRED');
  if (typeof prompt !== 'string' || Buffer.byteLength(prompt) > (config.maxPromptBytes ?? 131072)) {
    throw fail('PROMPT_EXCEEDS_BUDGET', 'validation');
  }
  const runtime = await privatePath(config, config.runtimeRoot);
  const schemaBytes = await fs.readFile(schemaPath), schema = JSON.parse(schemaBytes);
  const backend = execution.backend === 'xai-api' ? 'api' : 'external';
  if (!['external', 'api'].includes(backend)) throw fail('GROK_BACKEND_INVALID');
  const promptHash = hash(prompt), schemaHash = hash(schemaBytes), receiptVersions = versions(receiptMetadata);
  const context = {
    config, prompt, selected, execution, runtime, schema, promptHash, schemaHash,
    receiptVersions, onProgress, fetchImpl, env,
  };
  const state = {};

  // A missing or invalid producer result retains the handoff without creating a
  // successful invocation receipt. API attempts are recorded once they start.
  if (implementation.kind === 'external') await implementation.execute(context, state);
  const id = crypto.randomUUID(), start = new Date();
  const receipt = await privatePath(config, path.join(runtime, 'receipts', id + '.json'));
  let category = null, errorCode = null;
  try {
    if (implementation.kind === 'api') await implementation.execute(context, state);
  } catch (error) {
    category = error.category || 'process';
    errorCode = error.code || 'GROK_FAILED';
    state.result = undefined;
    throw error;
  } finally {
    const { result, status = null, responseId = null, usage = {}, externalProvenance = null, externalResultHash = null } = state;
    await atomicJson(receipt, {
      schema_version: 1, id, source_id: config.sourceId || null, source_kind: config.sourceKind || null,
      operation: receiptVersions.prompt_version, provider: execution.receiptProvider,
      authentication_verified: backend === 'api' && status === 200 && Boolean(result),
      model: selected.model, reasoning_effort: selected.reasoning,
      ...(selected.fast === false ? { fast: false } : {}),
      ...(config.dayBoundaryHour == null ? {} : dayBoundaryMetadata(config)), ...receiptVersions,
      started_at: start.toISOString(), finished_at: new Date().toISOString(), elapsed_ms: Date.now() - start.getTime(),
      success: Boolean(result), category, error_code: errorCode, http_status: status, response_id: responseId,
      prompt_bytes: Buffer.byteLength(prompt), prompt_sha256: promptHash, schema_hash: schemaHash, usage,
      ...(externalProvenance ? { provenance: externalProvenance, external_result_sha256: externalResultHash } : {}),
    });
  }
  return {
    result: state.result, receipt,
    metadata: { model: selected.model, reasoning_effort: selected.reasoning, ...(selected.fast === false ? { fast: false } : {}), provider: execution.receiptProvider, usage: state.usage || {} },
  };
}
