import fs from 'node:fs/promises';
import path from 'node:path';
import { modelSettings } from '../../../core/common.mjs';
import { privatePath, fail, validateGrokOutput, XAI_RESPONSES_URL, boundedJson, httpCategory, safeUsage } from '../../model-common.mjs';
import { invokeGrokBackend } from '../../session-api-runtime.mjs';
import { validateReceipt } from '../../receipt.mjs';
import { throwIfCancelled, cancellationSignal, cancellationError, signalFor } from '../../../core/cancellation.mjs';

export async function loadXaiKey(config, { env = process.env } = {}) {
  const file = await privatePath(config, config.xaiApiKeyFile || path.join(config.runtimeRoot, 'xai-key.txt'));
  let key = env.XAI_API_KEY;
  if (!key) {
    const stat = await fs.stat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (stat && (!stat.isFile() || stat.size > 16384)) throw fail('XAI_KEY_FILE_INVALID', 'authentication');
    key = stat ? await fs.readFile(file, 'utf8') : null;
  }
  if (typeof key !== 'string' || !key.trim()) throw fail('XAI_API_KEY_REQUIRED', 'authentication', 'Set XAI_API_KEY or a project-private key file, or select the external backend');
  key = key.trim();
  if (/\s/.test(key) || key.length > 8192) throw fail('XAI_API_KEY_INVALID', 'authentication');
  return key;
}
export async function hasXaiCredentials(config, options) {
  try { await loadXaiKey(config, options); return true; }
  catch (error) { if (['XAI_API_KEY_REQUIRED', 'XAI_API_KEY_INVALID', 'XAI_KEY_FILE_INVALID'].includes(error.code)) return false; throw error; }
}

export async function prepare(config) {
  modelSettings(config);
  await privatePath(config, config.runtimeRoot);
  await loadXaiKey(config);
}

async function execute(context, state) {
  const { config, prompt, selected, schema, onProgress, fetchImpl, env } = context;
  throwIfCancelled(config);
  let result, status = null, responseId = null, usage = {};
  const key = await loadXaiKey(config, { env }), controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.grokTimeoutMs ?? 900000);
  onProgress({ phase: 'model', event: 'turn.started', provider: 'xai' });
  try {
    const response = await fetchImpl(XAI_RESPONSES_URL, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }, body: JSON.stringify({ model: selected.model, reasoning: { effort: selected.reasoning }, input: [{ role: 'user', content: prompt }], text: { format: { type: 'json_schema', name: 'aidiary_result', strict: true, schema } }, store: false, stream: false }), signal: cancellationSignal(config, controller.signal), redirect: 'error' });
    state.status = status = response.status;
    const body = await boundedJson(response);
    if (!response.ok) throw fail(`GROK_HTTP_${status}`, httpCategory(status, body));
    if (typeof body.model !== 'string' || body.model !== selected.model && !body.model.startsWith(selected.model + '-')) throw fail('GROK_RESPONSE_MODEL_MISMATCH', 'model_unavailable');
    if (body.status !== 'completed') throw fail('GROK_RESPONSE_INCOMPLETE', 'validation');
    if (typeof body.id !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(body.id)) throw fail('GROK_RESPONSE_ID_MISSING', 'validation');
    state.responseId = responseId = body.id;
    const texts = (body.output || []).filter(item => item.type === 'message' && item.role === 'assistant').flatMap(item => item.content || []);
    if (texts.some(item => item.type === 'refusal')) throw fail('GROK_RESPONSE_REFUSED', 'validation');
    const text = texts.filter(item => item.type === 'output_text').map(item => item.text).join('');
    try { result = JSON.parse(text); } catch { throw fail('MODEL_RESULT_NOT_JSON', 'validation'); }
    validateGrokOutput(result, schema);
    usage = safeUsage(body.usage);
    Object.assign(state, { result, usage });
    onProgress({ phase: 'model', event: 'turn.completed', provider: 'xai' });
  } catch (error) {
    if (signalFor(config)?.aborted) throw cancellationError();
    if (error.code && error.category) throw error;
    throw fail(controller.signal.aborted ? 'GROK_TIMEOUT' : 'GROK_NETWORK_FAILED', 'transient');
  } finally { clearTimeout(timer); }
}

export const invokeXaiApi = (config, prompt, options) => invokeGrokBackend(config, prompt, options, { kind: 'api', execute });
export default { id: 'xai-api', contractVersion: 1, prepare, invoke: invokeXaiApi, validateReceipt };
