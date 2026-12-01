import { isRecordsLayout } from '../core/data-layout.mjs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig, scriptsRoot, workspaceRoot } from '../core/common.mjs';
import { agentMenu, resolveMenuChoice, resolveAgentSource, openDiary, assertActionComplete, syncPublished } from './agent.mjs';
import { getStatus, runPush, runRefresh } from '../core/workflow.mjs';
import { readTimeline, readProjectHistory, readTimelineDay } from '../core/timeline.mjs';
import { readSettings, updateSettings, migrateSettings } from '../core/settings.mjs';
import { runOnboardingCommand } from './onboarding.mjs';
import { updateUserMessageCounts } from '../core/user-count-backfill.mjs';
import { getDefaultAgents, getFeatureCommands, getAgentConversationCommands, parseConversationOptions } from './modules.mjs';
import { featureCapabilities } from '../core/extensions.mjs';
import { readPreferences } from '../core/preferences.mjs';
import { migrateFeatureData } from '../core/feature-data.mjs';
import { startSkill, skillBehaviorOptions } from './skill-start.mjs';
import { updateScripts } from './script-update.mjs';
import { annotateUserMaintenance } from './user-maintenance.mjs';
import { reviseBriefs } from '../core/brief-revision.mjs';
import { readDesktopSettings, updateDesktopSettings } from './desktop-settings.mjs';
import { BROWSER_CHOICES } from './browser.mjs';
import { visualSchemeCommand } from './visual-schemes.mjs';
import { initializeApiCredentials, OPENAI_BACKEND } from '../processing/backends/openai-api/credentials.mjs';
import { isLunaBackend, LATEST_LUNA_MODEL } from '../processing/luna-policy.mjs';
import { controlDesktop, runDesktopWork, serviceMenu, SERVICE_ACTIONS } from './desktop-control.mjs';
import { loadDesktopConfig } from './collector-desktop.mjs';
import { readScriptVersionStatus } from '../core/script-version.mjs';
import { scriptVersionWarning, withScriptVersion, writeScriptVersionWarning } from './script-version-notice.mjs';

async function settingsWithBrowser(config) {
  const result = await readSettings(config), desktop = await readDesktopSettings(config);
  return { ...result, settings: { ...result.settings, browser: desktop.settings.browser }, browser_config: desktop.config,
    configuration_file: path.join(config.runtimeRoot, 'user-configuration.json'), configuration_command: 'configuration',
    browser_options: BROWSER_CHOICES.filter(row => row.platforms.includes(process.platform)), browser_valid: desktop.valid };
}

export async function runAgentCommand(args = [], dependencies = {}) {
  const result = await executeAgentCommand(args, dependencies);
  const command = resolveMenuChoice(args[0]) || args[0] || 'start';
  if (!['start', 'help', 'menu', 'open', 'status', 'push', 'refresh', 'sync', 'collector', 'service', 'update-scripts'].includes(command)) return result;
  const version = dependencies.readScriptVersionStatus ? await dependencies.readScriptVersionStatus({ scriptsRoot, workspaceRoot }) : result?.script_version || await readScriptVersionStatus({ scriptsRoot, workspaceRoot });
  const advisory = scriptVersionWarning({ ...result, script_version: version });
  return advisory ? withScriptVersion(result, advisory) : result;
}

async function executeAgentCommand(args = [], { status = getStatus, push = runPush, refresh = runRefresh, messageCounts = updateUserMessageCounts, briefRevision = reviseBriefs, onboarding = {}, skillStart = {}, scriptsUpdate = updateScripts, desktopControl = controlDesktop, onProgress = () => {}, agentCommands = {} } = {}) {
  if (args[0] === 'service' && SERVICE_ACTIONS.includes(args[1])) args = ['service', '--choice', args[1], ...args.slice(2)];
  const command = resolveMenuChoice(args[0]) || args[0] || 'start';
  if (command === 'demo') return (await import('./demo/launch.mjs')).runDemoCommand(args.slice(1));
  if (command === 'collector') return (await import('./records-command.mjs')).runCollectorCommand(args.slice(1), { scriptsRoot, workspaceRoot });
  if (command === 'setup') {
    if (args[1] === 'features' || Object.keys(onboarding).length) return runOnboardingCommand(args.slice(1), onboarding);
    return (await import('./records-onboarding.mjs')).runRecordsOnboardingCommand(args.slice(1));
  }
  const agentCommand = getAgentConversationCommands()[command];
  if (agentCommand) return agentCommand.run({ scriptsRoot, args, options: parseConversationOptions(args, agentCommand), onProgress, dependencies: agentCommands });
  const allowed = new Set(['--source', '--kind', '--plan', '--plan-id', '--stage', '--choice', '--check', '--apply', '--export', '--file', '--from', '--to', '--date', '--project', '--set', '--clear', '--migrate', '--no-open', '--pull-only', '--view-only', '--local-only', '--anchors', '--integrate', '--sync', '--api-init', '--api-test', '--model', '--use']);
  const flags = new Set(['--plan', '--check', '--apply', '--export', '--clear', '--migrate', '--no-open', '--pull-only', '--view-only', '--local-only', '--anchors', '--integrate', '--sync', '--api-init', '--api-test']);
  const options = new Map();
  for (let index = 1; index < args.length; index++) {
    const key = args[index];
    if (!allowed.has(key) || options.has(key)) throw new Error('Unknown or duplicate parameter: ' + key);
    if (flags.has(key)) options.set(key, true);
    else {
      const value = args[++index];
      if (!value || value.startsWith('--')) throw new Error(key + ' requires an explicit value.');
      options.set(key, value);
    }
  }
  if (command === 'start') {
    for (const key of options.keys()) if (!['--source', '--kind', '--no-open', '--plan', '--plan-id', '--stage'].includes(key)) throw new Error(command + ' does not support parameter ' + key);
    if (options.has('--plan') && options.has('--plan-id')) throw new Error('--plan cannot be combined with --plan-id.');
    if (options.has('--plan-id') && !/^[a-f0-9]{64}$/.test(options.get('--plan-id'))) throw new Error('--plan-id requires the fingerprint returned by start --plan.');
    if (options.has('--stage') && !['all', 'open', 'data'].includes(options.get('--stage'))) throw new Error('--stage requires all, open or data.');
    if (options.has('--plan') && options.has('--stage')) throw new Error('--plan cannot be combined with --stage.');
    const source = options.get('--source');
    return startSkill({ kind: options.get('--kind'), source: source && source !== 'default' ? await resolveAgentSource(scriptsRoot, source) : undefined, noOpen: Boolean(options.get('--no-open')), plan: Boolean(options.get('--plan')), planId: options.get('--plan-id'), stage: options.get('--stage') || 'all' }, { refresh, status, onboarding, ...skillStart });
  }
  if (command === 'help' || command === 'menu') {
    for (const key of options.keys()) if (key !== '--source') throw new Error(command + ' does not support parameter ' + key);
    const sourceId = await resolveAgentSource(scriptsRoot, options.get('--source') || 'default');
    const config = await loadDesktopConfig({ sourceId, readOnly: true });
    const menu = agentMenu(config.uiLanguage, undefined, config, config);
    const sources = getDefaultAgents().filter(adapter => !adapter.fallback).map(adapter => adapter.id);
    return { skill: 'vibedays', ...menu, sources: menu.ui_language === 'zh' ? ['default（本安装默认来源）', ...sources, '已初始化的来源 ID'] : ['default (this installation’s configured source)', ...sources, 'an initialized source ID'] };
  }
  const extensionCommands = getFeatureCommands();
  if (!['service', 'open', 'status', 'read', 'push', 'refresh', 'sync', 'settings', 'processing', 'configuration', 'desktop-migrate', 'extensions', 'message-counts', 'revise-briefs', 'skill-behavior', 'update-scripts', 'visual-scheme', 'annotate-user-maintenance', 'compact-diaries', 'migrate-records', 'maintain-records'].includes(command) && !extensionCommands[command]) throw new Error('Unknown command. Use help to list installed actions.');
  const commandOptions = {
    open: ['--no-open'], status: ['--view-only'], read: ['--from', '--to', '--date', '--project', '--view-only'],
    push: [], refresh: [], sync: ['--pull-only', '--view-only'], settings: ['--set', '--migrate'], processing: ['--set', '--clear', '--api-init', '--api-test', '--model', '--use'], 'desktop-migrate': ['--apply'], extensions: ['--migrate'], 'message-counts': ['--anchors', '--integrate', '--sync'],
    configuration: ['--export', '--check', '--apply', '--file'],
    service: ['--choice'],
    'skill-behavior': ['--choice'], 'update-scripts': ['--check'], 'visual-scheme': ['--set'], 'annotate-user-maintenance': ['--view-only'], 'revise-briefs': ['--from', '--to', '--sync'], 'compact-diaries': ['--apply'], 'migrate-records': ['--apply'], 'maintain-records': [],
    ...Object.fromEntries(Object.keys(extensionCommands).map(name => [name, []])),
  };
  for (const key of options.keys()) if (key !== '--source' && !commandOptions[command].includes(key)) throw new Error(command + ' does not support parameter ' + key);
  if (command === 'processing') {
    if (['--set', '--clear', '--api-init', '--api-test', '--use'].filter(key => options.has(key)).length > 1) throw new Error('Processing modes --set, --clear, --api-init, --api-test and --use cannot be combined.');
    if (options.has('--model') && !options.has('--api-test') && !options.has('--use')) throw new Error('--model requires processing --api-test or --use.');
    // Credentials are installation-wide; first-use testing needs no source,
    // diary repository, saved profile, conversation history or open service.
    const apiConfig = { scriptsRoot, workspaceRoot, runtimeRoot: path.join(scriptsRoot, '.local') };
    if (options.has('--api-init')) return initializeApiCredentials(apiConfig);
    if (options.has('--api-test')) {
      const { testApiConnection } = await import('../processing/backends/openai-api/index.mjs');
      const processing = { backend: OPENAI_BACKEND, model: options.get('--model') || LATEST_LUNA_MODEL, reasoning: 'high' };
      return testApiConnection({ ...apiConfig, processing });
    }
  }
  const sourceId = await resolveAgentSource(scriptsRoot, options.get('--source') || 'default');
  if (command === 'service') {
    const config = await loadDesktopConfig({ sourceId, readOnly: true });
    if (!options.has('--choice')) return serviceMenu(agentMenu(config.uiLanguage, undefined, config, config).ui_language);
    const choice = options.get('--choice'), action = SERVICE_ACTIONS[Number(choice) - 1] || choice;
    if (action === 'open' && desktopControl === controlDesktop) return openDiary(await loadDesktopConfig({ sourceId }), { openBrowser: true });
    return desktopControl(config, action);
  }
  if (command === 'open' && ['win32', 'darwin'].includes(process.platform)) {
    const config = await loadDesktopConfig({ sourceId });
    return openDiary(config, { openBrowser: !options.get('--no-open') });
  }
  const viewer = Boolean(options.get('--view-only') || options.get('--local-only'));
  if (viewer && ['push', 'refresh'].includes(command) || viewer && options.has('--set')) throw new Error('View-only mode cannot organize records or change settings.');
  if (!viewer && ['push', 'refresh', 'sync'].includes(command) && push === runPush && refresh === runRefresh && status === getStatus && ['win32', 'darwin'].includes(process.platform)) {
    const active = await loadDesktopConfig({ sourceId });
    if (command === 'push') return runDesktopWork(active, 'upload');
    if (command === 'refresh') return assertActionComplete('refresh', await runDesktopWork(active, 'refresh'));
    return runDesktopWork(active, 'sync', { pullOnly: Boolean(options.get('--pull-only')) });
  }
  if (command === 'visual-scheme') {
    // Use the selected data binding without initializing an Agent or collector.
    const config = await loadConfig({ sourceId, readOnly: true, viewer: true });
    return visualSchemeCommand({ ...config, viewer: !config.writerId }, options.get('--set'));
  }
  const config = await loadConfig({ sourceId, ...(['processing', 'configuration', 'desktop-migrate'].includes(command) ? { readOnly: true } : {}), viewer: viewer || ['settings', 'read', 'extensions', 'skill-behavior', 'update-scripts'].includes(command) || Boolean(extensionCommands[command] && !extensionCommands[command].write) });
  if (command === 'configuration') {
    const modes = ['--export', '--check', '--apply'].filter(key => options.has(key));
    if (modes.length > 1 || options.has('--file') && !options.has('--check') && !options.has('--apply')) throw new Error('Use configuration with one of --export, --check or --apply; --file selects a private check/apply document.');
    const commands = await import('./configuration.mjs');
    if (options.has('--export')) return commands.exportConfiguration(config);
    if (options.has('--check')) return commands.checkConfiguration(config, { file: options.get('--file') });
    if (options.has('--apply')) return commands.applyConfiguration(config, { file: options.get('--file') });
    return commands.readConfiguration(config);
  }
  if (command === 'migrate-records') return (await import('../core/records/migration.mjs')).migrateRecords(config, { apply: Boolean(options.get('--apply')) });
  if (command === 'maintain-records') return (await import('../core/records/maintenance.mjs')).maintainRecords(config);
  if (command === 'desktop-migrate') return (await import('./desktop-migrate.mjs')).migrateLegacyService({ ...config, viewer: false }, { apply: options.has('--apply') });
  if (command === 'processing') {
    if (options.has('--clear')) return updateDesktopSettings(config, { processing: null });
    if (options.has('--use')) {
      const backend = options.get('--use');
      if (!isLunaBackend(backend)) throw new Error('Use --use codex-cli or --use openai-api for Luna; use --set for other supported models.');
      return updateDesktopSettings(config, { processing: { backend, model: options.get('--model') || LATEST_LUNA_MODEL, reasoning: 'high' } });
    }
    if (!options.has('--set')) return readDesktopSettings(config);
    let patch;
    try { patch = JSON.parse(options.get('--set')); } catch { throw new Error('--set requires a JSON object containing processing and/or autoSyncOnOpen.'); }
    return updateDesktopSettings(config, patch);
  }
  if (command === 'skill-behavior') return skillBehaviorOptions(config, options.get('--choice'));
  if (command === 'annotate-user-maintenance') return annotateUserMaintenance(config);
  if (command === 'compact-diaries') return (await import('./diary-retention.mjs')).compactDiaries(config, { apply: Boolean(options.get('--apply')) });
  if (command === 'revise-briefs') {
    const maintenanceOptions = { from: options.get('--from'), to: options.get('--to'), sync: Boolean(options.get('--sync')) };
    if (briefRevision === reviseBriefs && ['win32', 'darwin'].includes(process.platform)) return runDesktopWork(config, 'revise-briefs', { maintenanceOptions });
    return briefRevision(config, maintenanceOptions, { onProgress });
  }
  if (command === 'update-scripts') return scriptsUpdate(config, { check: Boolean(options.get('--check')) });
  if (command === 'extensions') return { extensions: featureCapabilities(await readPreferences(config), config), ...(options.has('--migrate') ? await migrateFeatureData(config) : {}) };
  if (extensionCommands[command]) {
    const menuSelection = /^(\d+)[.!。！]?$/.exec(args[0]?.trim() || '');
    const selectedAction = menuSelection ? agentMenu(config.uiLanguage, undefined, config, config).capabilities.find(row => row.number === Number(menuSelection[1]))?.action : command;
    const extension = extensionCommands[selectedAction];
    if (!extension) throw new Error('Installed action is unavailable.');
    if (extension.run) {
      if (extension.enabledSetting && !extension.allowWhenDisabled && (await readPreferences(config))[extension.enabledSetting] !== true) return { state: 'disabled', enabled: false, feature: extension.featureId };
      return extension.run({ config, options, onProgress });
    }
    const patch = extension.settingPatch;
    const changed = await updateSettings(config, patch);
    const fresh = (await readSettings(config)).settings;
    return { ...changed, verified: Object.entries(patch).every(([key, value]) => fresh[key] === value) };
  }
  if (command === 'open') return openDiary(config, { openBrowser: !options.get('--no-open') });
  if (command === 'status') return status(config);
  if (command === 'message-counts') {
    const maintenanceOptions = { integrate: Boolean(options.get('--integrate')), sync: Boolean(options.get('--sync')), ...(options.get('--anchors') ? { timeAnchors: true } : {}) };
    if (messageCounts === updateUserMessageCounts && ['win32', 'darwin'].includes(process.platform) && (maintenanceOptions.integrate || maintenanceOptions.sync)) return runDesktopWork(config, 'message-counts', { maintenanceOptions });
    return messageCounts(config, maintenanceOptions);
  }
  if (command === 'settings') {
    if (options.has('--migrate')) {
      if (options.has('--set')) throw new Error('--migrate cannot be combined with --set.');
      return migrateSettings(config);
    }
    if (!options.has('--set')) return settingsWithBrowser(config);
    let patch;
    try { patch = JSON.parse(options.get('--set')); } catch { throw new Error('--set requires a valid JSON object.'); }
    if (patch && typeof patch === 'object' && Object.hasOwn(patch, 'browser')) {
      if (Object.keys(patch).length !== 1) throw new Error('Change the local browser separately from shared preferences. Use settings --set with only browser.');
      const changed = await updateDesktopSettings(config, patch);
      return { ...await settingsWithBrowser(config), changed_keys: changed.changed_keys, restart_required: changed.restart_required, restart_notice: changed.restart_notice };
    }
    return updateSettings(config, patch);
  }
  if (command === 'read') {
    if (options.has('--project') && options.has('--date')) throw new Error('Select either a project or a date, not both.');
    if ((options.has('--project') || options.has('--date')) && (options.has('--from') || options.has('--to'))) throw new Error('A project or date selection cannot be combined with a date range.');
    const value = options.has('--project') ? await readProjectHistory(config, options.get('--project')) : options.has('--date') ? await readTimelineDay(config, options.get('--date')) : await readTimeline(config, { from: options.get('--from'), to: options.get('--to') });
    if (!value) throw new Error('No published diary was found for the selected project or date.');
    return value;
  }
  if (command === 'sync') {
    return syncPublished(config, { pullOnly: viewer || Boolean(options.get('--pull-only')) });
  }
  if (config.desktopProcessing && !config.desktopProcessing.canManualRefresh && (command !== 'push' || !isRecordsLayout(config))) throw Object.assign(new Error('No usable processing AI is configured. Invoke the VibeDays skill to configure it; published diaries remain readable.'), { code: 'PROCESSING_CONFIGURATION_REQUIRED' });
  if (!['push', 'refresh'].includes(command)) throw new Error('Unknown command. Use help to list installed actions.');
  await (command === 'push' ? push : refresh)(config);
  return assertActionComplete(command, await status(config));
}

export async function runAgentCli(args = process.argv.slice(2)) {
  try { const result = await runAgentCommand(args); writeScriptVersionWarning(result); process.stdout.write(JSON.stringify(result, null, 2) + '\n'); }
  catch (error) {
    const message = error instanceof SyntaxError ? 'A project JSON file is invalid. Check the corresponding configuration or published data.' : String(error?.message || 'The operation failed.');
    process.stderr.write(/(?:gh[pousr]_|github_pat_|sk-[a-z0-9]|bearer\s|eyJ[A-Za-z0-9])/i.test(message) ? 'The operation failed. Check the project runtime status.\n' : message.slice(0, 1000) + '\n');
    process.exitCode = 1;
  }
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) await runAgentCli();
