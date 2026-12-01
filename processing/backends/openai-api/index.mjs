import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { atomicJson, dayBoundaryMetadata, hash } from '../../../core/common.mjs';
import { cancellationError, cancellationSignal, signalFor, throwIfCancelled, cancellableDelay } from '../../../core/cancellation.mjs';
import { modelSettings } from '../../config.mjs';
import { boundedJson, httpCategory, privatePath, safeUsage, validateGrokOutput, versions } from '../../model-common.mjs';
import { isLunaModel, selectLatestLuna, usesLatestLuna } from '../../luna-policy.mjs';
import { validateReceipt } from '../../receipt.mjs';
import { apiError, DEFAULT_API_BASE_URL, loadApiCredentials, OPENAI_BACKEND, recordApiVerification } from './credentials.mjs';

const DEFAULT_SCHEMA = fileURLToPath(new URL('../../../schemas/summary.schema.json', import.meta.url));
const CATALOG_TTL = 60 * 60 * 1000;
const catalogRetryDelaysMs = [1000, 3000];
let catalog;

async function request(config, fetchImpl, url, key, { body, timeout, state } = {}) {
  throwIfCancelled(config);
  const timeoutSignal = AbortSignal.timeout(timeout);
  try {
    const response = await fetchImpl(url, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + key, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: cancellationSignal(config, timeoutSignal), redirect: 'error',
    });
    if (state) state.status = response.status;
    if (!response.ok) {
      const errorBody = await boundedJson(response).catch(() => null);
      const category = httpCategory(response.status, errorBody);
      const hints = {
        authentication: 'The service rejected the key or account permissions. Check that the key belongs to this provider and can access the model.',
        usage_limit: 'The provider reports a quota or billing limit. Check your API account.',
        rate_limit: 'The provider is limiting requests. Wait briefly and retry the test.',
        model_unavailable: 'The API route or requested model was not found. Check the URL and account access; use a concrete Luna model if this provider has no model catalog.',
        configuration: 'The provider did not accept the request. Check that the endpoint supports OpenAI Responses, structured output and high reasoning.',
      };
      throw apiError('OPENAI_API_HTTP_' + response.status, category, hints[category]);
    }
    try { return await boundedJson(response); }
    catch (error) {
      if (error.category === 'validation') throw apiError('OPENAI_API_RESPONSE_INVALID', 'validation');
      throw error;
    }
  } catch (error) {
    if (signalFor(config)?.aborted) throw cancellationError();
    // Fetch/HTTP errors may echo the URL, headers or request body. Never relay them.
    const failure = timeoutSignal.aborted ? apiError('OPENAI_API_TIMEOUT', 'transient')
      : error.code && error.category ? error : apiError('OPENAI_API_NETWORK_FAILED', 'transient');
    failure.operation = body ? 'model-response' : 'model-catalog';
    throw failure;
  }
}

async function requestModelCatalog(config, fetchImpl, url, key) {
  for (let retry = 0; ; retry++) {
    try { return await request(config, fetchImpl, url, key, { timeout: config.openaiApiCatalogTimeoutMs ?? 15000 }); }
    catch (error) {
      if (error.category !== 'transient' || retry === catalogRetryDelaysMs.length) throw error;
      await cancellableDelay(config, catalogRetryDelaysMs[retry]);
    }
  }
}

export async function resolveModel(config, { fetchImpl = globalThis.fetch, credentials, now = Date.now() } = {}) {
  throwIfCancelled(config);
  if (!usesLatestLuna(config)) return modelSettings(config).model;
  const { key, endpoints, credentialRevision } = credentials || await loadApiCredentials(config);
  // Credential fingerprints live only in this process and are never serialized.
  const account = credentialRevision;
  if (config.lunaOperationPinned && isLunaModel(config.resolvedLunaModel)) return config.resolvedLunaModel;
  if (!catalog || catalog.account !== account || now - catalog.at >= CATALOG_TTL) {
    const body = await requestModelCatalog(config, fetchImpl, endpoints.models, key);
    if (!Array.isArray(body?.data)) throw apiError('OPENAI_API_CATALOG_INVALID', 'validation');
    catalog = { account, at: now, model: selectLatestLuna(body.data, modelSettings(config).reasoning) };
  }
  config.resolvedLunaModel = config.model = catalog.model;
  return catalog.model;
}

export async function prepare(config) {
  await privatePath(config, config.runtimeRoot);
  const credentials = await loadApiCredentials(config);
  await resolveModel(config, { credentials });
}

export async function invokeOpenaiApi(config, prompt, { schemaPath = DEFAULT_SCHEMA, onProgress = () => {}, receiptMetadata, fetchImpl = globalThis.fetch } = {}) {
  throwIfCancelled(config);
  if (typeof prompt !== 'string' || Buffer.byteLength(prompt) > (config.maxPromptBytes ?? 131072)) throw apiError('PROMPT_EXCEEDS_BUDGET', 'validation');
  const credentials = await loadApiCredentials(config);
  await resolveModel(config, { credentials, fetchImpl });
  const selected = modelSettings(config);
  const id = randomUUID(), start = new Date(), state = {};
  const receipt = await privatePath(config, path.join(config.runtimeRoot, 'receipts', id + '.json'));
  const schemaBytes = await fs.readFile(schemaPath);
  const schema = JSON.parse(schemaBytes);
  const { $schema, ...wireSchema } = schema;
  const receiptVersions = versions(receiptMetadata);
  let result, responseModel, usage = {}, category = null, errorCode = null;
  onProgress({ phase: 'model', event: 'turn.started', provider: 'openai' });
  try {
    const body = await request(config, fetchImpl, credentials.endpoints.responses, credentials.key, {
      body: {
        model: selected.model, reasoning: { effort: selected.reasoning }, input: prompt,
        text: { format: { type: 'json_schema', name: 'vibedays_result', strict: true, schema: wireSchema } },
        stream: false, store: false,
      },
      timeout: config.openaiApiTimeoutMs ?? 900000, state,
    });
    if (body?.model !== selected.model && !(typeof body?.model === 'string' && !/-\d{4}-\d{2}-\d{2}$/.test(selected.model) && body.model.startsWith(selected.model + '-') && /^\d{4}-\d{2}-\d{2}$/.test(body.model.slice(selected.model.length + 1)))) {
      throw apiError('OPENAI_API_MODEL_MISMATCH', 'model_unavailable');
    }
    responseModel = body.model;
    if (body.status !== 'completed' || !Array.isArray(body.output)) throw apiError('OPENAI_API_RESPONSE_INCOMPLETE', 'validation');
    const parts = body.output.filter(item => item?.type === 'message' && item.role === 'assistant' && Array.isArray(item.content)).flatMap(item => item.content);
    if (parts.some(item => item?.type === 'refusal')) throw apiError('OPENAI_API_REFUSED', 'validation');
    try {
      const parsed = JSON.parse(parts.filter(item => item?.type === 'output_text' && typeof item.text === 'string').map(item => item.text).join(''));
      const secrets = [credentials.key, ...(credentials.endpoints.base === DEFAULT_API_BASE_URL ? [] : [credentials.endpoints.base])];
      const containsPrivateValue = value => typeof value === 'string' ? secrets.some(secret => value.includes(secret))
        : value !== null && typeof value === 'object' && Object.entries(value).some(([key, child]) => containsPrivateValue(key) || containsPrivateValue(child));
      if (containsPrivateValue(parsed)) throw apiError('OPENAI_API_PRIVATE_VALUE_IN_OUTPUT', 'validation');
      result = validateGrokOutput(parsed, schema);
    } catch (error) {
      if (error.code === 'OPENAI_API_PRIVATE_VALUE_IN_OUTPUT') throw error;
      throw apiError('OPENAI_API_RESULT_SCHEMA_INVALID', 'validation');
    }
    throwIfCancelled(config);
    usage = safeUsage(body.usage);
    onProgress({ phase: 'model', event: 'turn.completed', provider: 'openai' });
  } catch (error) {
    result = undefined;
    category = error.category || 'process';
    errorCode = error.code || 'OPENAI_API_FAILED';
    throw error;
  } finally {
    await atomicJson(receipt, {
      schema_version: 1, id, source_id: config.sourceId || null, source_kind: config.sourceKind || 'codex',
      operation: receiptVersions.prompt_version, provider: 'openai',
      authentication_verified: result !== undefined, model: selected.model, reasoning_effort: selected.reasoning,
      ...(responseModel ? { response_model: responseModel } : {}),
      ...(config.dayBoundaryHour == null ? {} : dayBoundaryMetadata(config)), ...receiptVersions,
      started_at: start.toISOString(), finished_at: new Date().toISOString(), elapsed_ms: Date.now() - start.getTime(),
      success: result !== undefined, category, error_code: errorCode, http_status: state.status ?? null,
      prompt_bytes: Buffer.byteLength(prompt), prompt_sha256: hash(prompt), schema_hash: hash(schemaBytes), usage,
    });
  }
  return { result, receipt, metadata: { model: selected.model, reasoning_effort: selected.reasoning, provider: 'openai', usage } };
}

export default { id: OPENAI_BACKEND, contractVersion: 1, prepare, invoke: invokeOpenaiApi, validateReceipt, resolveModel };

/** The workflow only enables real-history processing after this synthetic test. */
export async function testApiConnection(config, { fetchImpl } = {}) {
  modelSettings(config);
  const credentials = await loadApiCredentials(config);
  const { result, metadata } = await invokeOpenaiApi({ ...config, openaiApiCredentialRevision: credentials.credentialRevision, openaiApiTimeoutMs: 60000 }, 'This is a connection test. Return an empty projects array.', { fetchImpl, receiptMetadata: { prompt_version: 'api-connection-test', strategy_version: 'api-connection-test' } });
  if (result.projects.length) throw apiError('OPENAI_API_SAMPLE_INVALID', 'validation', 'The API did not return the expected empty sample.');
  await recordApiVerification(config, credentials, config.processing);
  return { verified: true, backend: OPENAI_BACKEND, model: metadata.model, reasoning: metadata.reasoning_effort, history_sent: false };
}
