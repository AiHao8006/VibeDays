import { DEFAULT_LUNA_MODEL, isLunaBackend, isLunaModel, usesLatestLuna } from './luna-policy.mjs';
/** Source identity and model processing are separate. A Cursor takeover is explicit. */
export function modelSettings(config = {}) {
  if (config.processing != null) {
    const selected = config.processing;
    if (!selected || typeof selected !== 'object' || Array.isArray(selected) || Object.keys(selected).some(key => !['backend', 'model', 'reasoning', 'fast'].includes(key))) {
      throw Object.assign(new Error('The processing configuration must include a supported backend, model and reasoning setting.'), { code: 'PROCESSING_CONFIG_INVALID', category: 'configuration' });
    }
    if (!isLunaBackend(selected.backend) && !['xai-api', 'agent-session'].includes(selected.backend)) {
      throw Object.assign(new Error('The processing backend is unsupported. Choose codex-cli, openai-api, xai-api or agent-session.'), { code: 'PROCESSING_BACKEND_UNSUPPORTED', category: 'configuration' });
    }
    if (selected.backend === 'agent-session' && selected.model === 'composer-2.5') {
      if (selected.reasoning !== 'default' || selected.fast !== false) {
        throw Object.assign(new Error('Composer 2.5 supports standard mode only: reasoning=default and fast=false. Turn Fast off in Cursor.'), { code: 'PROCESSING_MODEL_UNSUPPORTED', category: 'configuration' });
      }
      return { model: selected.model, reasoning: 'default', provider: 'cursor', fast: false };
    }
    if (Object.hasOwn(selected, 'fast')) throw Object.assign(new Error('The fast field is supported only for Composer 2.5 standard mode.'), { code: 'PROCESSING_MODEL_UNSUPPORTED', category: 'configuration' });
    const luna = isLunaBackend(selected.backend), automatic = usesLatestLuna(config);
    const model = luna ? automatic ? (isLunaModel(config.resolvedLunaModel) ? config.resolvedLunaModel : DEFAULT_LUNA_MODEL) : selected.model : 'grok-4.7';
    const reasoning = luna ? 'high' : 'low';
    if ((luna ? !automatic && !isLunaModel(selected.model) : selected.model !== model) || selected.reasoning !== reasoning) {
      throw Object.assign(new Error(`This backend supports ${model}/${reasoning} only. The model has not been changed or downgraded.`), { code: 'PROCESSING_MODEL_UNSUPPORTED', category: 'configuration' });
    }
    return { model, reasoning, provider: selected.backend === 'codex-cli' ? 'codex' : selected.backend === 'openai-api' ? 'openai' : 'xai' };
  }
  const cursor = config.sourceKind === 'cursor' || config.sourceKind?.startsWith('cursor-');
  if (config.processingBackend != null && (config.processingBackend !== 'codex-luna' || !cursor)) {
    throw Object.assign(new Error('The processing backend configuration is invalid. codex-luna takeover is supported only for Cursor sources.'), { code: 'PROCESSING_BACKEND_INVALID', category: 'configuration' });
  }
  const settings = cursor && config.processingBackend !== 'codex-luna' ? { model: 'grok-4.7', reasoning: 'low', provider: 'xai' } : { model: 'gpt-6-luna', reasoning: 'high', provider: 'codex' };
  if (config.model != null && config.model !== settings.model || config.reasoning != null && config.reasoning !== settings.reasoning) {
    throw Object.assign(new Error('The source model configuration does not match the requested model or reasoning setting.'), { code: 'MODEL_CONFIG_MISMATCH', category: 'configuration' });
  }
  return settings;
}
/** Execution and evidence are independent of the record collector's identity. */
export function modelExecution(config = {}) {
  const selected = modelSettings(config);
  const backend = config.processing?.backend || (selected.provider === 'codex' ? 'codex-cli' : config.grokBackend === 'api' ? 'xai-api' : 'agent-session');
  const external = backend === 'agent-session';
  return {
    backend,
    receiptProvider: backend === 'codex-cli' ? 'codex' : backend === 'openai-api' ? 'openai' : external ? config.processing ? 'agent_session' : 'cursor_external' : 'xai',
    verification: backend === 'codex-cli' ? 'cli_response' : external ? 'producer_attested' : 'api_response',
    authenticationVerified: !external,
    producer: config.sourceKind || 'codex',
  };
}

export function summaryProvenance(execution, audited, receiptIds) {
  const { backend, receiptProvider, verification, authenticationVerified } = execution;
  const provider = backend === 'codex-cli' ? 'codex_cli' : backend === 'xai-api' ? 'xai_api' : backend === 'openai-api' ? 'openai_api' : receiptProvider;
  return {
    provider: audited ? provider : 'synthetic_test', verification: audited ? verification : 'synthetic',
    authentication_verified: audited && authenticationVerified,
    ...(backend === 'codex-cli' ? { model_verification: audited ? 'cli_requested' : 'synthetic' } : {}),
    receipt_ids: receiptIds,
  };
}
