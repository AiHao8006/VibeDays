/** Grok v1 artifacts remain byte-compatible; Composer v2 explicitly attests Fast off.
 * `default` records model-managed effort, not an invented Composer LOW setting.
 * Session settings are producer-attested, never API/runtime verification.
 */
export const sessionContract = selected => selected.model === 'composer-2.5'
  ? { protocol_version: 2, fast: false }
  : { protocol_version: 1 };

export const matchesSessionContract = (artifact, selected) => artifact?.model === selected.model
  && artifact.reasoning_effort === selected.reasoning && Object.entries(sessionContract(selected))
  .every(([key, value]) => artifact?.[key] === value);

export const sessionModelLabel = selected => selected.model === 'composer-2.5'
  ? 'Composer 2.5 standard (Fast off; model-managed reasoning)'
  : `${selected.model} / ${selected.reasoning}`;
