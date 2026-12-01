import { loadConfig } from '../core/common.mjs';
import { readSettings, updateSettings } from '../core/settings.mjs';
import { runRefresh, getStatus } from '../core/workflow.mjs';
import { inspectRecordsOnboarding } from './records-onboarding.mjs';
import { agentMenu, assertActionComplete, openDiary, syncPublished } from './agent.mjs';
import { resolveLocale } from '../shared/i18n.js';
import { systemLanguageOptions } from '../shared/system-language.mjs';
import { DEFAULT_SKILL_BEHAVIOR, SKILL_BEHAVIORS, effectiveSkillBehavior } from '../shared/skill-behavior.mjs';
import { buildSkillPlan } from './skill-plan.mjs';
import { describeServiceScope } from './service-scope.mjs';
import { loadDesktopConfig, collectorDesktopPlan } from './collector-desktop.mjs';
import { runDesktopWork } from './desktop-control.mjs';

export async function skillBehaviorOptions(config, choice) {
  const offered = SKILL_BEHAVIORS.filter(row => !row.legacy);
  if (choice !== undefined) {
    const selected = offered.find((row, index) => row.id === (choice === 'open' ? DEFAULT_SKILL_BEHAVIOR : choice) || String(index + 1) === choice);
    if (!selected) throw Object.assign(new Error('Choose a returned behavior number or ID.'), { code: 'SKILL_BEHAVIOR_INVALID' });
    await updateSettings(config, { skillDefaultBehavior: selected.id }, { persistDefaults: true });
  }
  const { settings } = await readSettings(config);
  const locale = resolveLocale(settings.uiLanguage, [Intl.DateTimeFormat().resolvedOptions().locale], systemLanguageOptions());
  const current = effectiveSkillBehavior(settings.skillDefaultBehavior);
  const options = offered.map((row, index) => ({ number: index + 1, id: row.id, name: row[locale][0], description: row[locale][1], selected: row.id === current }));
  return { current, default: DEFAULT_SKILL_BEHAVIOR, saved: choice !== undefined, options,
    menu_text: options.map(row => `${row.number}. ${row.name}${locale === 'zh' ? '：' : ': '}${row.description}`).join('\n') };
}

/** Inspect before loadConfig: a first invocation must not create a source or process history. */
export async function startSkill(options = {}, dependencies = {}) {
  const stage = options.stage || 'all';
  if (!['all', 'open', 'data'].includes(stage)) throw Object.assign(new Error('Choose startup stage all, open or data.'), { code: 'SKILL_STAGE_INVALID' });
  if (stage !== 'all' && !options.planId) throw Object.assign(new Error('A separate startup stage requires the fingerprint returned by start --plan.'), { code: 'SKILL_STAGE_PLAN_REQUIRED' });
  const inspect = dependencies.inspect || inspectRecordsOnboarding;
  const inspection = await inspect({ ...(options.kind ? { kind: options.kind } : {}), ...(options.source ? { source: options.source } : {}) }, dependencies.onboarding || {});
  // Legacy configured installations predate onboarding bindings; explicit pending bindings still resume setup.
  const legacy = inspection.state === 'not_configured' && inspection.existing_sources?.length === 1 && (inspection.required_choices || []).length === 0;
  const runtimeReady = value => value.storage_version === 2 && value.runtime_ready === true;
  const sourceId = inspection.source_id || (legacy ? inspection.existing_sources[0].source_id : null);
  if (options.source && sourceId && sourceId !== options.source) return { state: 'onboarding_required', code: 'ONBOARDING_SOURCE_MISMATCH', source_id: options.source, bound_source_id: sourceId, setup: inspection, next: 'The requested source differs from the saved binding for this record endpoint. Resolve that binding explicitly before running ordinary skill actions.' };
  if (!sourceId || inspection.state !== 'ready' && !legacy && !runtimeReady(inspection)) {
    if (inspection.collector_only?.configured && ['win32', 'darwin'].includes(dependencies.platform || process.platform)) {
      const roots = dependencies.onboarding?.roots ? { roots: dependencies.onboarding.roots } : {};
      const desktopLoad = dependencies.desktopLoad || loadDesktopConfig;
      const config = await desktopLoad({ readOnly: true, ...roots });
      if (config.collectorOnly) {
        const plan = collectorDesktopPlan(config);
        if (options.plan) return plan;
        if (options.planId && options.planId !== plan.plan_id) throw Object.assign(new Error('Startup configuration changed. Read start --plan again before executing.'), { code: 'SKILL_PLAN_CHANGED' });
        const active = await desktopLoad(roots);
        const diary = stage === 'data' ? null : await (dependencies.open || openDiary)(active, { openBrowser: false, expectedScope: (await (dependencies.serviceScope || describeServiceScope)(active)).fingerprint });
        return { state: 'completed', role: 'upload-only', ...(diary ? { diary } : {}), completed_actions: diary ? ['open'] : [], ...agentMenu(config.uiLanguage, undefined, config, config) };
      }
    }
    return { state: 'onboarding_required', setup: inspection, next: 'Follow the setup guide; inspect and resume existing bindings before ordinary skill actions.' };
  }
  const load = dependencies.load || loadConfig;
  const roots = dependencies.onboarding?.roots ? { roots: dependencies.onboarding.roots } : {};
  const config = await load({ sourceId, viewer: true, ...(options.plan || options.planId ? { readOnly: true } : {}), ...roots });
  if (!config.writerId) return { state: 'onboarding_required', setup: inspection, next: 'Finish source setup before ordinary skill actions.' };
  const behavior = effectiveSkillBehavior(config.skillDefaultBehavior);
  if (!SKILL_BEHAVIORS.some(row => row.id === behavior)) throw new Error('Invalid skillDefaultBehavior.');
  const describe = dependencies.plan || buildSkillPlan;
  const planOptions = { legacy, noOpen: Boolean(options.noOpen), collector: inspection.collector || null };
  let startupPlan = null;
  if (options.plan || options.planId) {
    const plan = await describe(config, planOptions);
    startupPlan = plan;
    if (options.plan) return plan;
    if (plan.plan_id !== options.planId) throw Object.assign(new Error('Startup configuration changed. Read start --plan again before executing.'), { code: 'SKILL_PLAN_CHANGED' });
  }
  if (config.desktopProcessing && !startupPlan) startupPlan = await describe(config, planOptions);
  let writableConfig;
  const writable = async () => {
    if (!writableConfig) {
      writableConfig = await load({ sourceId, ...roots });
      if (options.planId) {
        const current = await inspect({ ...(options.kind ? { kind: options.kind } : {}), ...(options.source ? { source: options.source } : {}) }, dependencies.onboarding || {});
        const currentLegacy = current.state === 'not_configured' && current.existing_sources?.length === 1 && (current.required_choices || []).length === 0;
        const currentSource = current.source_id || (currentLegacy ? current.existing_sources[0].source_id : null);
        if (currentSource !== sourceId || !currentLegacy && current.state !== 'ready' && !runtimeReady(current) || (await describe(writableConfig, { ...planOptions, legacy: currentLegacy, collector: current.collector || null })).plan_id !== options.planId) throw Object.assign(new Error('Startup configuration changed. Read start --plan again before executing.'), { code: 'SKILL_PLAN_CHANGED' });
        if (startupPlan.destination?.remote) writableConfig.dataRemote = startupPlan.destination.remote;
      }
    }
    return writableConfig;
  };
  const dataAction = ['refresh-open', 'refresh'].includes(behavior) ? 'refresh' : behavior === 'sync-open' ? 'sync' : null;
  const opens = ['refresh-open', 'open', 'sync-open'].includes(behavior);
  // Browser-based defaults never fall back to running model work in the chat.
  // Keep the legacy stage argument explicit so an older skill cannot silently
  // resume the obsolete foreground half of a browser startup.
  if (stage === 'data' && opens && dataAction) throw Object.assign(new Error('This startup action belongs to the frontend. Open the pinned startup, or explicitly select refresh/sync for a foreground operation.'), { code: 'SKILL_FRONTEND_REQUIRED' });
  const plannedOpen = startupPlan?.execution_stages?.open;
  const eligibleRefresh = !config.desktopProcessing || config.desktopProcessing.canAutoRefresh === true;
  let frontendAction = opens && (dataAction !== 'refresh' || eligibleRefresh) ? dataAction : null;
  if (opens && !options.noOpen && plannedOpen && Object.hasOwn(plannedOpen, 'frontend_action')) frontendAction = plannedOpen.frontend_action;
  const foregroundAction = opens ? null : dataAction;
  const result = { state: 'completed', stage, behavior, source_id: sourceId, completed_actions: [], failed_actions: [], errors: [], pending_actions: frontendAction ? [frontendAction] : stage === 'open' && foregroundAction ? [foregroundAction] : [], ...(options.planId ? { plan_id: options.planId, plan_verified: true } : {}) };
  if (opens && dataAction === 'refresh' && !frontendAction && config.desktopProcessing) result.automatic_refresh = { state: 'disabled', reason: startupPlan?.processing_readiness?.reason || config.desktopProcessing.reason || 'processing_required', agent_required: startupPlan?.processing_readiness?.agent_required ?? (!config.desktopProcessing.configured || !config.desktopProcessing.autonomous) };
  // Validate the shared execution scope before launching or processing. A stale
  // plan must not be converted into an operational failure and then continued.
  if ((opens && stage !== 'data') || (foregroundAction && stage !== 'open')) await writable();
  const recordFailure = (action, error) => {
    if (error?.code === 'SKILL_PLAN_CHANGED') throw error;
    const message = String(error?.message || 'The startup action failed.');
    // Operational errors are returned as JSON, so retain the CLI's credential guard.
    const safeMessage = /(?:gh[pousr]_|github_pat_|sk-[a-z0-9]|bearer\s|eyJ[A-Za-z0-9]|https?:\/\/[^\s/]+@)/i.test(message) ? 'The startup action failed. Inspect the project-local runtime status.' : message.slice(0, 1000);
    result.failed_actions.push(action);
    result.errors.push({ action, message: safeMessage, ...(typeof error?.code === 'string' ? { code: error.code } : {}), ...(typeof error?.category === 'string' ? { category: error.category } : {}) });
  };
  // The default browser receives a one-use intent. Its page clicks the sync
  // control after initialization; this command returns without awaiting data.
  if (opens && stage !== 'data') {
    try {
      const config = await writable();
      const expectedServiceScope = options.planId ? (await (dependencies.serviceScope || describeServiceScope)(config)).fingerprint : null;
      result.diary = await (dependencies.open || openDiary)(config, { openBrowser: !options.noOpen, ...(frontendAction && !options.noOpen ? { frontendAction } : {}), ...(expectedServiceScope ? { expectedScope: expectedServiceScope } : {}) });
      if (result.diary?.ready !== true) throw Object.assign(new Error('The diary service is not ready.'), { code: 'SKILL_OPEN_INCOMPLETE' });
      if (!options.noOpen && result.diary.browser_error) throw Object.assign(new Error(result.diary.browser_error), { code: 'SKILL_BROWSER_OPEN_FAILED' });
      result.completed_actions.push('open');
      if (frontendAction) {
        result.handoff = { action: frontendAction, owner: 'frontend', state: options.noOpen ? 'deferred' : result.diary.frontend_action?.state || 'unconfirmed', wait_for_completion: false };
        if (!options.noOpen && result.diary.browser_requested && result.diary.frontend_action?.state === 'pending') result.handoff.state = 'handed_off';
        else if (!options.noOpen) throw Object.assign(new Error('The frontend synchronization handoff was not confirmed. Inspect the returned diary URL and browser result.'), { code: 'SKILL_HANDOFF_INCOMPLETE' });
      }
    } catch (error) { recordFailure(result.completed_actions.includes('open') && frontendAction ? 'handoff' : 'open', error); }
  }
  if (foregroundAction && stage !== 'open') {
    try {
      const config = await writable();
      if (foregroundAction === 'refresh') {
        if ((!dependencies.refresh || dependencies.refresh === runRefresh) && ['win32', 'darwin'].includes(process.platform)) result.synchronization = await runDesktopWork(config, 'refresh', options.noOpen ? { openBrowserOnStart: false } : undefined);
        else { await (dependencies.refresh || runRefresh)(config); result.synchronization = await (dependencies.status || getStatus)(config); }
        assertActionComplete('refresh', result.synchronization);
      } else result.synchronization = !dependencies.sync && ['win32', 'darwin'].includes(process.platform) ? await runDesktopWork(config, 'sync', options.noOpen ? { openBrowserOnStart: false } : undefined) : await (dependencies.sync || syncPublished)(config);
      result.completed_actions.push(foregroundAction);
    } catch (error) { recordFailure(foregroundAction, error); }
  }
  // Foreground actions may have brought newer preferences; handoffs never poll.
  let menuConfig = config;
  try { menuConfig = await load({ sourceId, viewer: true, ...roots }); }
  catch (error) { recordFailure('menu', error); }
  result.state = result.failed_actions.length ? 'partial' : result.handoff?.state === 'handed_off' ? 'handed_off' : result.pending_actions.length ? 'pending' : 'completed';
  return { ...result, ...agentMenu(menuConfig.uiLanguage, undefined, menuConfig, menuConfig) };
}
