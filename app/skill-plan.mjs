import { isRecordsLayout } from '../core/data-layout.mjs';
import { readRecordsSettings } from '../core/records/config.mjs';
import { collectorDesktopPlan } from './collector-desktop.mjs';
import { hash, modelExecution, modelSettings, normalizeSourcePath } from '../core/common.mjs';
import { LATEST_LUNA_MODEL, usesLatestLuna } from '../processing/luna-policy.mjs';
import { getFeatures, isFeatureEnabled } from '../core/extensions.mjs';
import { safeRemote } from '../core/sync.mjs';
import { normalizeHistoryScope } from '../core/history-scope.mjs';
import { describeDiaryRemote, readExistingDiaryRemote } from './onboarding-repository.mjs';
import { effectiveSkillBehavior, SKILL_BEHAVIORS } from '../shared/skill-behavior.mjs';
import { desktopSyncPolicy } from './sync-policy.mjs';
import { BACKGROUND_REFRESH_INTERVAL_MS, backgroundRefreshEnabled } from './background-refresh.mjs';

const fail = (code, message) => Object.assign(new Error(message), { code, category: 'configuration' });

function historyScopeFor(config) {
  if (config.historyScope == null) return { mode: 'all' };
  const scope = config.historyScope;
  if (scope.mode !== 'all' && scope.selectedAt == null) throw fail('HISTORY_SCOPE_INVALID', 'A limited history scope needs its saved selection timestamp.');
  const normalized = normalizeHistoryScope(scope);
  // Old all-history profiles have no selection time; inspection must not invent one.
  return scope.mode === 'all' && scope.selectedAt == null ? { mode: 'all' } : normalized;
}

function bindingEndpoint(config, collector) {
  const inspected = collector && typeof collector === 'object' && !Array.isArray(collector) ? collector : null;
  const root = inspected ? inspected.recordRoot : config.recordRoot || config.codexSessionsRoot || config.cursorUserData;
  if (typeof root !== 'string' || !root) return null;
  const kind = inspected?.kind ?? config.sourceKind;
  const adapter = inspected?.recordAdapter ?? config.recordAdapter;
  return { kind: typeof kind === 'string' ? kind : null, recordAdapter: typeof adapter === 'string' ? adapter : null, recordRoot: normalizeSourcePath(root) };
}

async function destinationFor(config, dependencies) {
  const origin = await (dependencies.readRemote || readExistingDiaryRemote)(config);
  const configured = config.dataRemote || null;
  if (!configured && !origin) throw fail('SKILL_PLAN_REMOTE_REQUIRED', 'The saved diary destination is missing. Resume repository setup before synchronization.');
  async function describe(remote) {
    if (remote === null) return null;
    try {
      const address = await safeRemote(config, remote);
      return await describeDiaryRemote(config, address, dependencies.repositoryOptions || {});
    } catch {
      // Never include a malformed saved address, which could contain credentials.
      throw fail('SKILL_PLAN_REMOTE_INVALID', 'The saved diary destination is invalid or contains credentials. Correct it before synchronization.');
    }
  }
  const selected = await describe(configured), existing = await describe(origin);
  if (selected && existing && selected.identity !== existing.identity) throw fail('SKILL_PLAN_REMOTE_MISMATCH', 'The saved diary destination and checkout origin differ. Resolve the binding before synchronization.');
  const actual = selected || existing;
  return { remote: actual.remote, origin: existing?.remote || null, identity: actual.identity, configured_matches_origin: selected && existing ? true : null, privacy: 'not_checked' };
}

/** Describe saved startup scope. A plan is neither execution nor an authorization token. */
export async function buildSkillPlan(config, { legacy = false, noOpen = false, collector = null } = {}, dependencies = {}) {
  if (config.collectorOnly) return collectorDesktopPlan(config);
  const recordsMode = isRecordsLayout(config);
  const records = recordsMode ? await readRecordsSettings(config) : null;
  const behavior = effectiveSkillBehavior(config.skillDefaultBehavior);
  if (!SKILL_BEHAVIORS.some(row => row.id === behavior)) throw fail('SKILL_BEHAVIOR_INVALID', 'The saved skill startup behavior is invalid.');
  const opens = ['refresh-open', 'open', 'sync-open'].includes(behavior);
  const policy = desktopSyncPolicy(config);
  const wantsRefresh = ['refresh-open', 'refresh'].includes(behavior);
  if (wantsRefresh && !opens && policy && config.desktopProcessing.canManualRefresh !== true) throw fail('PROCESSING_NOT_CONFIGURED', 'Invoke the VibeDays skill to configure a processing AI before refreshing.');
  let refresh = wantsRefresh && (!policy || (opens ? policy.auto_refresh : config.desktopProcessing.canManualRefresh === true));
  let transfer = refresh || behavior === 'sync-open';
  const syncIntervalMs = config.syncIntervalMs ?? 300000;
  const service = {
    will_start_or_reuse: opens,
    background_sync: { enabled: opens && !config.setupRequired && syncIntervalMs > 0, interval_ms: syncIntervalMs, model_calls: false },
    background_refresh: { enabled: false, interval_ms: BACKGROUND_REFRESH_INTERVAL_MS, model_calls: true },
  };
  const historyScope = historyScopeFor(config);
  // This identifies onboarding's binding, which can differ from execution-specific profile paths.
  const endpoint = bindingEndpoint(config, collector);
  const profileFingerprint = config.profileFingerprint ?? null;
  if (profileFingerprint !== null && (typeof profileFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(profileFingerprint))) throw fail('SKILL_PLAN_PROFILE_INVALID', 'The saved profile fingerprint is invalid.');
  const selected = !policy || policy.configured ? modelSettings(config) : null;
  const execution = selected ? modelExecution(config) : null;
  const processing = selected ? { backend: execution.backend, model: usesLatestLuna(config) ? LATEST_LUNA_MODEL : selected.model, reasoning: selected.reasoning } : null;
  const enabledFeatures = getFeatures(config).filter(feature => isFeatureEnabled(feature, config)).map(feature => ({ id: feature.id, processing_hook: Boolean(feature.afterSourcePublication || feature.afterIntegration), user_data_sync: Boolean(feature.userDataSync) })).sort((a, b) => a.id.localeCompare(b.id));
  let destination = null, destinationIssue = null;
  if (transfer || service.background_sync.enabled || policy && opens) {
    try { destination = await destinationFor(config, dependencies); }
    catch (error) {
      // Missing AI or repository choices cannot prevent reading published notes.
      // Explicit foreground/model-free synchronization still reports its blocker.
      if (!policy || !opens || behavior === 'sync-open') throw error;
      destinationIssue = error.code || 'SKILL_PLAN_REMOTE_INVALID';
      refresh = false; transfer = false;
    }
  }
  if (policy) service.background_sync.enabled = service.background_sync.enabled && Boolean(destination);
  // Read-only loading marks its snapshot as a viewer, but ordinary opening
  // describes the future actionable service, not that inspection snapshot.
  service.background_refresh.enabled = opens && Boolean(destination) && backgroundRefreshEnabled({ ...config, viewer: false, readOnly: false, dataRemote: destination?.remote });
  const modelWork = refresh || service.background_refresh.enabled;
  const transfersData = transfer || service.background_sync.enabled || service.background_refresh.enabled;
  const readiness = policy ? { ...policy, auto_refresh: refresh, reason: destinationIssue || policy.reason, destination_ready: Boolean(destination), agent_required: Boolean(destinationIssue || policy.agent_required) } : null;
  const plan = {
    version: 1, state: 'planned', read_only: true, source_id: config.sourceId,
    source_kind: config.sourceKind, source_label: config.sourceLabel || config.sourceKind,
    behavior, planned_actions: [...(opens ? ['open'] : []), ...(refresh ? ['refresh'] : transfer ? ['sync'] : [])],
    profile_fingerprint: profileFingerprint,
    collection: { enabled: modelWork, history_scope: historyScope, binding_endpoint: endpoint },
    processing: modelWork ? processing : null, destination, enabled_features: enabledFeatures,
    ...(readiness ? { processing_readiness: readiness } : {}),
    data_flow: {
      model_inputs: modelWork ? ['Selected local conversation records within the saved history scope.', 'Published diary summaries from synchronized sources for cross-source integration.', ...(enabledFeatures.some(feature => feature.processing_hook) ? ['Saved materials required by enabled feature processing hooks.'] : [])] : [],
      git_upload_paths: transfersData ? [`sources/${config.sourceId}/`, ...(modelWork ? ['integrated/'] : []), 'preferences.json', `preferences/sources/${config.sourceId}.json`, 'bubble-edits.json', 'manual-records.json', 'project-colors.json', 'project-icons.json', 'project-merges.json', 'project-separations.json', 'Declared shared feature user data.'] : [],
      excluded_from_git: ['Raw conversation history.', 'Private .local/ state, credentials, model requests/results and caches.'],
    },
    service,
    execution_stages: {
      open: { service_mode: 'actions', frontend_action: opens && transfer && !noOpen ? refresh ? 'refresh' : 'sync' : null, model_calls: false, git_transfer: false },
      data: { owner: opens && transfer ? 'frontend' : transfer ? 'foreground' : null, wait_for_completion: !opens && transfer, deferred: opens && transfer && noOpen, service_start: false, browser_request: false },
    },
    browser: { selection: config.desktopSettings?.browser ?? 'system', system_default: !config.desktopSettings?.browser || config.desktopSettings.browser === 'system', embedded: false, requested: false, will_request: opens && !noOpen, will_request_on_service_start: !opens && transfer && !noOpen && ['win32', 'darwin'].includes(process.platform) },
  };
  if (recordsMode) {
    const uploads = Boolean(records.enabled && (opens || refresh));
    service.background_upload = { enabled: opens && records.enabled && !config.setupRequired, interval_ms: records.intervalMs, model_calls: false, settings_fingerprint: hash(records), endpoint_ids: records.endpoints.filter(row => row.enabled !== false).map(row => row.endpoint_id) };
    plan.collection = { enabled: uploads, model_calls: false, history_scope: { mode: 'from_registration' }, binding_endpoints: records.endpoints.filter(row => row.enabled !== false).map(row => ({ id: row.endpoint_id, kind: row.platform, recordRoot: row.recordRoot, baseline_at: row.baseline_at })) };
    plan.data_flow = { model_inputs: modelWork ? ['Sanitized original text uploaded to the private diary repository by configured endpoints.', 'Current published facts, project identities and human decisions.', ...(enabledFeatures.some(feature => feature.processing_hook) ? ['Materials required by enabled feature processing hooks.'] : [])] : [], git_upload_paths: [...(uploads ? records.endpoints.filter(row => row.enabled !== false).map(row => 'records/' + row.endpoint_id + '/') : []), ...(transfersData ? ['published/', 'user-behavior/', 'unattributed/', 'Declared feature data under features/<id>/.'] : [])], excluded_from_git: ['Unfiltered source history, images and attachments.', 'Private .local/ state, source bindings, credentials, model requests/results and caches.'] };
  }
  return { ...plan, plan_id: hash({ version: 1, frontend_handoff: 1, browser_on_service_start: plan.browser.will_request_on_service_start, source_id: config.sourceId, source_kind: config.sourceKind, profile_fingerprint: profileFingerprint, behavior, processing, ...(readiness ? { processing_readiness: readiness } : {}), history_scope: historyScope, binding_endpoint: endpoint, configured_remote: config.dataRemote || null, destination, enabled_features: enabledFeatures, git_upload_paths: plan.data_flow.git_upload_paths, service, no_open: Boolean(noOpen), legacy: Boolean(legacy) }) };
}
