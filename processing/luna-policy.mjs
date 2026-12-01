/** The saved policy is distinct from the concrete model recorded in receipts. */
export const LATEST_LUNA_MODEL = 'luna-latest';
export const DEFAULT_LUNA_MODEL = 'gpt-6-luna';
export const LUNA_MODEL_PATTERN = '^gpt-[0-9]+(?:\\.[0-9]+)*-luna(?:-[0-9]{4}-[0-9]{2}-[0-9]{2})?$';
export const isLunaModel = value => typeof value === 'string' && new RegExp(LUNA_MODEL_PATTERN).test(value);
export const isLunaBackend = backend => backend === 'codex-cli' || backend === 'openai-api';
export const usesLatestLuna = config => isLunaBackend(config?.processing?.backend) && config.processing.model === LATEST_LUNA_MODEL;

/** Stable version aliases outrank dated snapshots of the same release. */
export function selectLatestLuna(models, reasoning = 'high') {
  const candidates = (Array.isArray(models) ? models : []).filter(row => row && isLunaModel(row.model || row.slug || row.id) && row.hidden !== true && row.visibility !== 'hide' && row.availability !== 'unavailable');
  const id = row => row.model || row.slug || row.id;
  const version = row => id(row).match(/^gpt-([0-9.]+)-luna/)[1].split('.').map(Number);
  candidates.sort((one, two) => {
    const a = version(one), b = version(two);
    for (let at = 0; at < Math.max(a.length, b.length); at++) if ((a[at] || 0) !== (b[at] || 0)) return (b[at] || 0) - (a[at] || 0);
    const alias = value => /-luna$/.test(id(value));
    return Number(alias(two)) - Number(alias(one)) || id(two).localeCompare(id(one));
  });
  if (!candidates.length) throw Object.assign(new Error('No available Luna model was found.'), { code: 'LUNA_MODEL_UNAVAILABLE', category: 'model_unavailable' });
  const selected = candidates[0], efforts = selected.supportedReasoningEfforts || selected.supported_reasoning_levels;
  if (Array.isArray(efforts) && !efforts.some(row => (typeof row === 'string' ? row : row.reasoningEffort || row.effort) === reasoning)) throw Object.assign(new Error('The latest Luna model does not support the required reasoning effort.'), { code: 'LUNA_REASONING_UNAVAILABLE', category: 'configuration' });
  return id(selected);
}
