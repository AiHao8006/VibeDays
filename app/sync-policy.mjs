/** Loaded desktop settings are authoritative; raw internal fixtures retain their legacy policy. */
export function desktopSyncPolicy(config) {
  const selected = config.desktopProcessing;
  if (!selected) return null;
  return {
    configured: selected.configured === true,
    autonomous: selected.autonomous === true,
    auto_refresh: selected.canAutoRefresh === true && !config.setupRequired,
    manual_refresh: selected.canManualRefresh === true && selected.autonomous === true && !config.setupRequired,
    reason: config.setupRequired ? 'setup_required' : selected.reason || null,
    agent_required: Boolean(config.setupRequired || selected.configured !== true || selected.autonomous !== true || selected.canManualRefresh !== true),
  };
}

export function modelActionBlock(config) {
  const policy = desktopSyncPolicy(config);
  if (!policy || policy.manual_refresh) return null;
  return { error: config.setupRequired ? 'AGENT_SETUP_REQUIRED' : policy.configured && !policy.autonomous ? 'AGENT_SESSION_REQUIRED' : 'PROCESSING_NOT_CONFIGURED', reason: policy.reason || 'processing_required', agent_required: true, message: 'Invoke the VibeDays skill in your agent to configure or continue processing.' };
}

export function automaticModelActionBlock(config) {
  const blocked = modelActionBlock(config);
  if (blocked) return blocked;
  const policy = desktopSyncPolicy(config);
  return policy && !policy.auto_refresh ? { error: 'AUTO_REFRESH_DISABLED', reason: 'auto_sync_disabled', agent_required: false } : null;
}
