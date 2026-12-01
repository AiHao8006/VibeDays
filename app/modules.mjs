// Composition entrypoint for installed modules. Contracts live below the app.
export { getAgent, getAgents, getDefaultAgents, getFeatures, extensionSettings } from '../core/extensions.mjs';
export { discoverModules } from '../shared/discovery.mjs';
import { getDefaultAgents, getFeatures } from '../core/extensions.mjs';

const coreCommands = new Set(['service', 'setup', 'help', 'menu', 'start', 'demo', 'skill-behavior', 'update-scripts', 'visual-scheme', 'open', 'status', 'read', 'push', 'refresh', 'sync', 'settings', 'processing', 'configuration', 'desktop-migrate', 'extensions', 'message-counts', 'revise-briefs', 'annotate-user-maintenance', 'compact-diaries', 'init-source', 'scan', 'update', 'backfill-user-counts', 'sync-status', 'verify-sources', 'publish-source', 'doctor']);
const coreAliases = ['服务控制', 'Service controls', '打开日记', '读取日记', '推送', '同步', '查看状态', '设置', '只同步已发布数据', '重设 skill 默认行为', '更新脚本仓库', '更改视觉方案', '查看日记', '读日记', '刷新', '刷新合并', '状态', '修改设置', '同步已发布数据', 'Open diary', 'Read diary', 'Push', 'Synchronize', 'View status', 'Settings', 'Sync published data only', 'Reset skill default behavior', 'Update script repository', 'Change visual scheme'];
const normalized = value => String(value).trim().toLocaleLowerCase('en');
const conflict = value => Object.assign(new Error(`Conflicting module command or alias: ${value}`), { code: 'MODULE_COMMAND_CONFLICT' });
export const getMenuAgents = (config = {}) => config.agentModules || getDefaultAgents();
export const isCoreConversationSelection = value => coreCommands.has(normalized(value)) || coreAliases.some(alias => normalized(alias) === normalized(value));

/** Conversation actions are discovered independently of a selected source profile. */
export function getConversationCommands(config = {}) {
  const commands = Object.create(null), claimed = new Map([...coreCommands, ...coreAliases].map(value => [normalized(value), 'core']));
  for (const agent of getMenuAgents(config)) for (const name of agent.commands || []) {
    if (typeof name !== 'string' || !/^[a-z][a-z0-9-]*$/.test(name) || claimed.has(normalized(name))) throw conflict(name);
    claimed.set(normalized(name), agent.id);
  }
  const declarations = [
    ...getFeatures(config).flatMap(feature => Object.entries(feature.commands || {}).map(([name, definition]) => ({ name, definition, feature }))),
    ...getMenuAgents(config).flatMap(agent => Object.entries(agent.conversationCommands || {}).map(([name, definition]) => ({ name, definition, agent }))),
  ];
  // Reserve every canonical name first, so an earlier alias cannot capture a later command.
  for (const { name, definition, agent } of declarations) {
    if (!/^[a-z][a-z0-9-]*$/.test(name) || claimed.has(normalized(name))) throw conflict(name);
    if (!definition || typeof definition !== 'object' || Array.isArray(definition) || agent && typeof definition.run !== 'function') throw Object.assign(new Error(`Invalid conversation command: ${name}`), { code: 'MODULE_COMMAND_INVALID' });
    claimed.set(normalized(name), name);
  }
  for (const { name, definition, feature, agent } of declarations) {
    if (definition.aliases != null && !Array.isArray(definition.aliases)) throw Object.assign(new Error(`Invalid command aliases: ${name}`), { code: 'MODULE_COMMAND_INVALID' });
    for (const alias of definition.aliases || []) {
      if (typeof alias !== 'string' || !alias.trim() || /^\d+[.!。！]?$/.test(alias.trim()) || claimed.has(normalized(alias))) throw conflict(alias);
      claimed.set(normalized(alias), name);
    }
    if (agent) for (const key of ['options', 'flags']) {
      if (definition[key] != null && (!Array.isArray(definition[key]) || definition[key].some(value => typeof value !== 'string' || !/^--[a-z][a-z0-9-]*$/.test(value)) || new Set(definition[key]).size !== definition[key].length)) throw Object.assign(new Error(`Invalid command ${key}: ${name}`), { code: 'MODULE_COMMAND_INVALID' });
    }
    if (agent && (definition.flags || []).some(flag => !(definition.options || []).includes(flag))) throw Object.assign(new Error(`Command flags must be declared options: ${name}`), { code: 'MODULE_COMMAND_INVALID' });
    commands[name] = { ...definition, ...(feature ? { featureId: feature.id, enabledSetting: feature.enabledSetting } : { agentId: agent.id }) };
  }
  return commands;
}

export function getFeatureCommands(config = {}) {
  return Object.assign(Object.create(null), Object.fromEntries(Object.entries(getConversationCommands(config)).filter(([, command]) => !command.agentId)));
}
export function getAgentConversationCommands(config = {}) {
  return Object.assign(Object.create(null), Object.fromEntries(Object.entries(getConversationCommands(config)).filter(([, command]) => command.agentId)));
}

export function parseConversationOptions(args, definition) {
  const options = new Map(), allowed = new Set(definition.options || []), flags = new Set(definition.flags || []);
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
  return options;
}
