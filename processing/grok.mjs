// Compatibility facade. API authentication and agent attestation stay separate.
import { modelExecution } from '../core/common.mjs';
import api from './backends/xai-api/index.mjs';
import session from './backends/agent-session/index.mjs';

export { XAI_RESPONSES_URL, validateGrokOutput } from './model-common.mjs';
export { loadXaiKey, hasXaiCredentials } from './backends/xai-api/index.mjs';

const backend = config => modelExecution(config).backend === 'xai-api' ? api : session;
export async function prepareGrok(config) {
  return backend(config).prepare(config);
}
export async function invokeGrok(config, prompt, options) {
  return backend(config).invoke(config, prompt, options);
}
