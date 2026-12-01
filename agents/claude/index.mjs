import os from 'node:os';
import path from 'node:path';

/** Claude is a record source; model execution belongs to the central processor. */
export default {
  id: 'claude', contractVersion: 1, aliases: ['claude-code'],
  recordAdapter: 'claude', sourcePrefix: 'claude', incrementalCollector: false,
  defaultPort: 4320, defaultLabel: 'Local Claude Code', refreshDisplay: false,
  documentation: new URL('./README.md', import.meta.url), settings: {},
  collectorOptions(kind, options = {}, environment = {}, existing = {}) {
    return { kind, recordRoot: options.recordRoot || existing.recordRoot || environment.claudeConfigDir || process.env.CLAUDE_CONFIG_DIR || path.join(environment.userHome || os.homedir(), '.claude'), recordAdapter: 'claude' };
  },
  configFields(local) { return { claudeHome: local.recordRoot || local.claudeHome || null }; },
  profileFields(binding) { return { claudeHome: binding.record_root }; },
  recordsConfig(_config, { endpoint }) { return { claudeHome: endpoint.recordRoot }; },
  async collectRecords(config, context = {}) {
    return (await import('./records.mjs')).collectClaudeRecords(config, context);
  },
};
