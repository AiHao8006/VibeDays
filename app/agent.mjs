import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { getAgents, getFeatures, featureCapabilities } from '../core/extensions.mjs';
import { APPLICATION_VERSION, readJson, validSourceId } from '../core/common.mjs';
import { assertCollectorPath } from '../core/engine.mjs';
export { syncPublished } from './published-sync.mjs';
import { resolveLocale } from '../shared/i18n.js';
import { systemLanguageOptions } from '../shared/system-language.mjs';
import { getConversationCommands, getMenuAgents, isCoreConversationSelection } from './modules.mjs';
import { localViewConfig, serviceLockFile } from './service-mode.mjs';
import { isRecordsLayout } from '../core/data-layout.mjs';
export { openConfiguredBrowser as openDefaultBrowser } from './browser.mjs';
import { openConfiguredBrowser as openDefaultBrowser } from './browser.mjs';

const coreCapabilities = [
  { number: 1, name: '打开日记', action: 'open', description: '启动或复用 Web，用设置中选择的浏览器查看日记；未选择时使用系统默认浏览器。' },
  { number: 2, name: '读取日记', action: 'read', description: '在对话中查看最近 31 日日记；也可以指定日期、日期区间或项目，读取摘要及完整历史。' },
  { number: 3, name: '推送', action: 'push', description: '仅用固定程序采集、脱敏并上传本机已配置端口的原始文字，不调用模型。' },
  { number: 4, name: '同步', action: 'refresh', description: '先无模型上传本机记录，再拉取各端原文、集中整理合并项目、发布日记并同步用户行为；会调用模型。' },
  { number: 5, name: '查看状态', action: 'status', description: '检查当前整理阶段、同步结果、失败原因，以及各端整合是否可用。' },
  { number: 6, name: '设置', action: 'settings', description: '查看或修改打开浏览器、界面语言、服务与已安装扩展的设置；指定值后再修改。' },
  { number: 7, name: '只同步已发布数据', action: 'sync', description: '只拉取和上传已经生成的日记，不重新采集或调用模型；不会重新生成整合日记。' },
];

const englishCapabilities = [
  { number: 1, name: 'Open diary', action: 'open', description: 'Start or reuse the Web service and view the diary in the selected browser, using the system default unless configured.' },
  { number: 2, name: 'Read diary', action: 'read', description: 'Read the last 31 days in this conversation, or select a date, date range or project to read summaries and full history.' },
  { number: 3, name: 'Push', action: 'push', description: 'Collect, redact and upload original text from this device’s configured endpoints without a model.' },
  { number: 4, name: 'Synchronize', action: 'refresh', description: 'Upload local original text without a model, pull all endpoints, centrally organize and merge projects, publish diaries and synchronize user data. Calls the model.' },
  { number: 5, name: 'View status', action: 'status', description: 'Check the current processing stage, sync result, failures and whether the integrated diary is usable.' },
  { number: 6, name: 'Settings', action: 'settings', description: 'View or change opening browser, interface language, service and installed extension preferences. Provide a value to change a setting.' },
  { number: 7, name: 'Sync published data only', action: 'sync', description: 'Pull and upload diaries that are already published, without collecting records, calling a model or regenerating the integrated diary.' },
];

export const capabilities = getCapabilities('en');
export function getCapabilities(locale = 'en', settings = {}, config = {}) {
  const management = locale === 'zh' ? [
    { name: '重设 skill 默认行为', action: 'skill-behavior', description: '选择只使用 skill 时的默认流程；先展示行为选项与解释，选择后保存，下次使用生效。' },
    { name: '更新脚本仓库', action: 'update-scripts', description: '从当前脚本仓库的上游拉取最新更新，仅在工作区干净且可以快进时更新；保留本地配置和日记。' },
    { name: '更改视觉方案', action: 'visual-scheme', description: '查看当前和已安装的视觉方案，选定后保存；日记页面会自动采用新方案。' },
    { name: '服务控制', action: 'service', description: '打开托盘功能分区：打开日记或配置、暂停、恢复、重启、退出，并核验执行结果。' },
  ] : [
    { name: 'Reset skill default behavior', action: 'skill-behavior', description: 'Show and explain the available bare-skill workflows, then save your choice for the next invocation.' },
    { name: 'Update script repository', action: 'update-scripts', description: 'Fetch the configured script upstream and update a clean checkout by fast-forward only, preserving local configuration and diaries.' },
    { name: 'Change visual scheme', action: 'visual-scheme', description: 'Show the current and installed visual schemes, then save the chosen scheme. Diary pages pick up the change automatically.' },
    { name: 'Service controls', action: 'service', description: 'Open tray controls: open diary or configuration, pause, resume, restart and quit, with verified results.' },
  ];
  const commands = getConversationCommands(config);
  const core = (locale === 'zh' ? coreCapabilities : englishCapabilities).map(row => ({ ...row }));
  const features = getFeatures(config).flatMap(feature => feature.menu?.({ locale, settings }) || []).map(row => ({ ...row }));
  const agents = getMenuAgents(config).flatMap(agent => agent.menu?.({ locale, settings }) || []).map(row => ({ ...row }));
  const fail = () => Object.assign(new Error('Conflicting or invalid module menu.'), { code: 'MODULE_MENU_CONFLICT' });
  const numbers = new Set(core.map(row => row.number));
  // Legacy feature numbers remain stable. Agent actions and management always follow them.
  for (const row of features) if (row.number != null) {
    if (!Number.isInteger(row.number) || row.number < 8 || numbers.has(row.number)) throw fail();
    numbers.add(row.number);
  }
  let next = 8;
  for (const row of features) if (row.number == null) { while (numbers.has(next)) next++; row.number = next; numbers.add(next++); }
  features.sort((a, b) => a.number - b.number);
  next = Math.max(7, ...numbers) + 1;
  for (const row of agents) {
    if (row.number != null) throw fail();
    row.number = next++;
  }
  for (const row of management) row.number = next++;
  const rows = [...core, ...features, ...agents, ...management], actions = new Set(), names = new Set();
  const aliasOwners = new Map(Object.entries(commands).flatMap(([action, command]) => [action, ...(command.aliases || [])].map(alias => [alias.trim().toLocaleLowerCase('en'), action])));
  for (const row of rows) {
    const name = typeof row.name === 'string' ? row.name.trim().toLocaleLowerCase('en') : '';
    if (!name || typeof row.description !== 'string' || !row.description || actions.has(row.action) || names.has(name) || !core.some(item => item.action === row.action) && !management.some(item => item.action === row.action) && !commands[row.action]) throw fail();
    if ((features.includes(row) || agents.includes(row)) && (isCoreConversationSelection(name) || aliasOwners.has(name) && aliasOwners.get(name) !== row.action)) throw fail();
    actions.add(row.action); names.add(name);
  }
  for (const row of rows) row.section = core.includes(row) ? 'diary' : features.includes(row) ? 'features' : agents.includes(row) ? 'sources' : row.action === 'service' ? 'service' : 'management';
  return rows;
}
function groupedMenu(rows, locale) {
  const names = locale === 'zh' ? { diary: '日记与同步', features: '扩展功能', sources: '记录来源', management: '设置与维护', service: '服务控制（托盘）' } : { diary: 'Diary and synchronization', features: 'Installed features', sources: 'Record sources', management: 'Settings and maintenance', service: 'Service controls (tray)' };
  const sections = Object.entries(names).map(([id, name]) => ({ id, name, actions: rows.filter(row => row.section === id).map(row => row.number) })).filter(section => section.actions.length);
  return { sections, menu_text: sections.map(section => section.name + '\n' + rows.filter(row => row.section === section.id).map(row => row.number + '. ' + row.name + (locale === 'zh' ? '：' : ': ') + row.description).join('\n')).join('\n\n') };
}
export const menuText = (locale = resolveLocale('auto', [Intl.DateTimeFormat().resolvedOptions().locale], systemLanguageOptions())) => groupedMenu(getCapabilities(locale), locale).menu_text;
export function agentMenu(uiLanguage = 'auto', systemLanguages = [Intl.DateTimeFormat().resolvedOptions().locale], preferences = false, config = {}, languageOptions = systemLanguageOptions()) {
  const locale = resolveLocale(uiLanguage, systemLanguages, languageOptions);
  const settings = typeof preferences === 'boolean' ? Object.assign({}, ...getFeatures(config).map(feature => feature.legacyMenuSettings?.(preferences) || {})) : preferences;
  const rows = getCapabilities(locale, settings, config);
  return { ui_language: locale, extensions: featureCapabilities(settings, config), ...Object.assign({}, ...getFeatures(config).map(feature => feature.menuState?.(settings) || {})), capabilities: rows, ...groupedMenu(rows, locale) };
}
/** Exact menu selections only; free-form requests remain the agent's responsibility. */
export function resolveMenuChoice(value, config = {}) {
  const commands = getConversationCommands(config);
  if (typeof value !== 'string') return null;
  const choice = value.trim().replace(/[。.!！、]$/, '').trim();
  const selected = [...getCapabilities('zh', {}, config), ...getCapabilities('en', {}, config)].find(row => String(row.number) === choice || row.name.toLocaleLowerCase('en') === choice.toLocaleLowerCase('en'));
  if (selected) return selected.action;
  const aliases = { 查看日记: 'open', 读日记: 'read', 刷新: 'refresh', 刷新合并: 'refresh', 状态: 'status', 修改设置: 'settings', 同步已发布数据: 'sync' };
  if (Object.hasOwn(aliases, choice)) return aliases[choice];
  for (const [action, command] of Object.entries(commands)) if (command.aliases?.some(alias => alias.toLocaleLowerCase('en') === choice.toLocaleLowerCase('en'))) return action;
  return null;
}

export async function resolveAgentSource(scriptsRoot, source = 'default') {
  if (source === 'default') {
    const main = await readJson(path.join(scriptsRoot, '.local', 'config.json'));
    if (main && !validSourceId(main.sourceId)) throw new Error('The default source configuration is invalid.');
    return main?.sourceId || null;
  }
  const adapters = await getAgents();
  const adapter = adapters.find(item => !item.fallback && (item.id === source || item.aliases?.includes(source)));
  if (adapter) {
    if (adapter.resolveSource) return adapter.resolveSource(scriptsRoot);
    const main = await readJson(path.join(scriptsRoot, '.local', 'config.json'));
    const matches = value => value && (value.sourceKind === adapter.id || adapter.aliases?.includes(value.sourceKind) || adapter.matches?.(value.sourceKind || 'codex'));
    if (matches(main)) return main.sourceId;
    if (!main && adapter.id === adapters.find(item => !item.fallback)?.id) return null;
    const directory = path.join(scriptsRoot, '.local', 'profiles'), candidates = [];
    for (const file of await fs.readdir(directory).catch(error => { if (error.code === 'ENOENT') return []; throw error; })) {
      if (!file.endsWith('.json')) continue;
      const value = await readJson(path.join(directory, file));
      if (matches(value) && validSourceId(value.sourceId)) candidates.push(value.sourceId);
    }
    if (candidates.length !== 1) throw new Error('This agent has no source or multiple candidates. Specify an initialized source ID.');
    return candidates[0];
  }
  if (!validSourceId(source)) throw new Error('The source must be an installed agent name or an initialized source ID.');
  return source;
}

function samePath(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const normalize = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  return normalize(a) === normalize(b);
}

export async function serviceHealth(config, port, instanceId = null) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, { redirect: 'error', signal: AbortSignal.timeout(1000) });
    if (!response.ok) return null;
    const value = await response.json();
    if (value.application !== 'aidiary' || !samePath(value.dataRoot, config.dataRoot) || Boolean(value.viewOnly) !== Boolean(config.viewer) || instanceId && value.instanceId !== instanceId) return null;
    if (value.sourceId !== config.sourceId) {
      if (isRecordsLayout(config) && !config.viewer && !config.localOnly && !config.demoMode) throw Object.assign(new Error('Another profile already owns this installation. Restart through the Agent to change its integration processor.'), { code: 'SERVICE_RESTART_REQUIRED', category: 'configuration' });
      return null;
    }
    if (Boolean(value.localOnly) !== Boolean(config.localOnly)) return null;
    if (value.applicationVersion !== APPLICATION_VERSION) throw Object.assign(new Error('SERVICE_RESTART_REQUIRED: The diary service is running an older version. Wait for this source to become idle, verify the project lock, process command line and service identity, then restart it to load the update.'), { code: 'SERVICE_RESTART_REQUIRED', category: 'configuration' });
    if (config.expectedServiceScope && value.startupScope !== config.expectedServiceScope) throw Object.assign(new Error('SERVICE_RESTART_REQUIRED: The service startup configuration does not match the current plan. Verify its identity and idle state before restarting.'), { code: 'SERVICE_RESTART_REQUIRED', category: 'configuration' });
    return value;
  } catch (error) { if (error.code === 'SERVICE_RESTART_REQUIRED') throw error; return null; }
}

/** User-facing Windows/macOS opens always invoke the native tray application. */
export async function openDiary(config, options = {}) {
  if (['win32', 'darwin'].includes(process.platform) && !config.viewer && !config.localOnly && !options.localOnly) return (await import('./desktop-client.mjs')).launchDesktop(config, options);
  return openDiaryService(config, options);
}

/** Internal service transport for the tray owner, Linux and isolated tests. */
export async function openDiaryService(config, { openBrowser = true, browser = openDefaultBrowser, timeoutMs = 15000, expectedScope = null, localOnly = false, frontendAction = null } = {}) {
  if (frontendAction && !['refresh', 'sync', 'none'].includes(frontendAction)) throw Object.assign(new Error('Unknown frontend action.'), { code: 'INVALID_FRONTEND_ACTION' });
  if (localOnly || config.localOnly) config = localViewConfig(config);
  if (expectedScope) config = { ...config, expectedServiceScope: expectedScope };
  await assertCollectorPath(config, config.runtimeRoot);
  await fs.mkdir(config.runtimeRoot, { recursive: true });
  const lockFile = serviceLockFile(config);
  await assertCollectorPath(config, lockFile);
  await assertCollectorPath(config, lockFile + '.recovery');
  const known = await readJson(lockFile);
  let port = known?.port || config.port;
  let health = await serviceHealth(config, port, known?.instanceId);
  const reused = Boolean(health);
  let log = null;
  if (!health) {
    if (['win32', 'darwin'].includes(process.platform) && !config.viewer && !config.localOnly) throw Object.assign(new Error('Open VibeDays through its native tray application before dispatching service work.'), { code: 'DESKTOP_TRAY_REQUIRED' });
    port = config.port;
    const id = crypto.randomUUID();
    log = await assertCollectorPath(config, path.join(config.runtimeRoot, `agent-service-${id}.log`));
    const errorLog = await assertCollectorPath(config, path.join(config.runtimeRoot, `agent-service-${id}.error.log`));
    const temp = await assertCollectorPath(config, path.join(config.runtimeRoot, 'tmp'));
    await fs.mkdir(temp, { recursive: true });
    const output = await fs.open(log, 'a'), errors = await fs.open(errorLog, 'a');
    try {
      const args = [path.join(config.scriptsRoot, 'cli.mjs'), 'start', '--no-open', '--source', config.sourceId, '--port', String(config.port)];
      if (config.viewer) args.push('--view-only');
      if (config.localOnly) args.push('--local-only');
      if (expectedScope) args.push('--expected-scope', expectedScope);
      const child = spawn(process.execPath, args, { cwd: config.scriptsRoot, env: { ...process.env, TMP: temp, TEMP: temp, TMPDIR: temp }, detached: true, windowsHide: true, stdio: ['ignore', output.fd, errors.fd] });
      await new Promise((resolve, reject) => { child.once('error', reject); child.once('spawn', resolve); });
      child.unref();
    } finally { await output.close(); await errors.close(); }
    const deadline = Date.now() + timeoutMs;
    do {
      const owner = await readJson(lockFile);
      port = owner?.port || config.port;
      health = await serviceHealth(config, port, owner?.instanceId);
      if (health) break;
      await new Promise(resolve => setTimeout(resolve, 150));
    } while (Date.now() < deadline);
    if (!health) throw new Error(`The diary service is not ready. Check the project log: ${errorLog}. An existing service may own the port; preserve unidentified processes.`);
  }
  const url = `http://127.0.0.1:${port}/`;
  let launchUrl = url, frontend = null;
  if (frontendAction) {
    const reason = !openBrowser ? 'browser_not_requested' : config.localOnly ? 'local_only' : config.viewer ? 'view_only' : null;
    if (reason) frontend = { state: 'skipped', action: frontendAction, reason };
    else {
      try {
        const response = await fetch(url + 'api/frontend-actions', { method: 'POST', headers: { Origin: url.slice(0, -1), 'Content-Type': 'application/json' }, body: JSON.stringify({ action: frontendAction }), signal: AbortSignal.timeout(5000), redirect: 'error' });
        const intent = await response.json();
        if (!response.ok || !/^[0-9a-f]{64}$/.test(intent.token || '') || intent.action !== frontendAction) throw Object.assign(new Error('The running diary service cannot hand off the requested frontend action; verify its identity and restart it when idle.'), { code: response.status === 404 ? 'SERVICE_RESTART_REQUIRED' : intent.error || 'FRONTEND_HANDOFF_UNAVAILABLE' });
        launchUrl += '#aidiary-action=' + intent.token;
        frontend = { state: 'pending', action: frontendAction, expires_at: intent.expires_at };
      } catch (error) { frontend = { state: 'failed', action: frontendAction, code: error.code || 'FRONTEND_HANDOFF_UNAVAILABLE', error: error.message }; }
    }
  }
  let browserRequested = false, browserError = null;
  if (openBrowser) {
    try { await browser(launchUrl, config); browserRequested = true; }
    catch (error) { browserError = error.message; }
  }
  // This reports the OS launch request; an agent with browser tools can verify the rendered page.
  const result = { ready: true, url, reused, source_id: config.sourceId, view_only: Boolean(config.viewer), local_only: Boolean(config.localOnly), browser_requested: browserRequested, browser_error: browserError, ...(frontend ? { frontend_action: frontend } : {}), ...(log ? { log } : {}), ...agentMenu(config.uiLanguage, undefined, config, config) };
  return (await import('./onboarding-features.mjs')).recordOptionalFeatureOpen(config, result);
}

export function assertActionComplete(action, status) {
  if (action === 'push' && status?.data_action?.source_upload?.model_called === false) {
    const upload = status.data_action.source_upload;
    if (status.data_action.state !== 'completed' || status.data_action.action !== action || upload.state !== 'completed' || upload.pending !== false || upload.endpoints?.some(row => row.pending || row.state !== 'completed')) throw new Error('Original-text upload is incomplete. Inspect the collector status and retain its queue.');
    return status;
  }
  if (status?.data_action?.state !== 'completed' || status.data_action.action !== action || status.sync?.pending !== false || status.sync?.state !== 'synced' || action === 'refresh' && status.integration?.usable !== true) {
    throw new Error('The operation is incomplete. Check status and retain its checkpoint; startup or local publication does not establish successful synchronization.');
  }
  return status;
}
