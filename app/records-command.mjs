import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { readJson } from '../core/common.mjs';
import { readRecordsSettings } from '../core/records/config.mjs';
import { configureRecordsSettings } from './records-settings.mjs';
import { getAgent } from '../core/extensions.mjs';
import { collectorOnce, collectorWatch } from '../core/records/collector.mjs';
import { endpointLogPaths, readEndpointWatcher } from '../core/records/endpoint-log.mjs';
import { recordHistoryScope, readHistoryImport, requestHistoryImport, describeRecordHistory } from '../core/records/history.mjs';
import { assertPrivateRecordPath, privateRecordsRoot } from '../core/records/identity.mjs';
import { validateRecordCoverage } from '../core/records/coverage.mjs';
import { readScriptVersionStatus } from '../core/script-version.mjs';
import { writeScriptVersionWarning } from './script-version-notice.mjs';

/** Collector-only installations require neither a data clone nor an AI. */
export async function loadCollectorConfig({ scriptsRoot, workspaceRoot }) {
  const localRoot = path.join(scriptsRoot, '.local'), saved = await readJson(path.join(localRoot, 'config.json'), {});
  if (saved.dataDirectory != null && !['AIdiaryData', 'VibeDaysData'].includes(saved.dataDirectory)) throw new Error('The saved data-directory binding is invalid. Ask the Agent to inspect it.');
  const config = { ...saved, scriptsRoot, workspaceRoot, localRoot, runtimeRoot: localRoot, dataRoot: path.join(workspaceRoot, saved.dataDirectory || 'AIdiaryData'), sourceId: saved.sourceId || 'collector', sourceKind: saved.sourceKind || 'codex', storageVersion: 2, configFile: path.join(localRoot, 'config.json'), timezone: 'Asia/Shanghai', dayBoundaryHour: 4 };
  config.records = await readRecordsSettings(config);
  return config;
}
export async function existingSourceRegistrations(config) {
  const local = path.join(config.scriptsRoot, '.local'), primary = await readJson(path.join(local, 'config.json'), {});
  const profiles = [primary];
  for (const name of await fs.readdir(path.join(local, 'profiles')).catch(error => { if (error.code === 'ENOENT') return []; throw error; })) if (name.endsWith('.json')) {
    const profile = await readJson(path.join(local, 'profiles', name)); if (profile?.sourceId) profiles.push(profile);
  }
  const registrations = [];
  for (const profile of profiles) {
    const adapter = await getAgent({ ...config, ...profile, sourceKind: profile.sourceKind || 'codex' });
    const platform = adapter.id;
    const collector = await adapter.collectorOptions?.(profile.sourceKind || adapter.id, {}, { scriptsRoot: config.scriptsRoot, userHome: os.homedir(), appData: process.env.APPDATA }, profile);
    if (!profile.sourceId || !adapter.collectRecords || !collector?.recordRoot || !path.isAbsolute(collector.recordRoot)) continue;
    registrations.push({ platform, sourceId: profile.sourceId, recordRoot: collector.recordRoot, ...(collector.recordAdapter ? { recordAdapter: collector.recordAdapter } : {}) });
  }
  return registrations;
}
export async function runCollectorCommand(args = [], roots, dependencies = {}) {
  const command = args[0] || 'status', options = new Map();
  if (!['status', 'configure', 'once', 'watch', 'import-history'].includes(command)) throw new Error('Use collector status, configure, once, watch or import-history.');
  for (let index = 1; index < args.length; index++) {
    const key = args[index];
    if (!['--set', '--register', '--repository', '--existing-sources', '--source', '--history'].includes(key) || options.has(key)) throw new Error('Unknown or duplicate collector parameter: ' + key);
    if (key === '--existing-sources') options.set(key, true);
    else { const value = args[++index]; if (!value || value.startsWith('--')) throw new Error(key + ' requires a value.'); options.set(key, value); }
  }
  const config = dependencies.config || await loadCollectorConfig(roots);
  if (command === 'configure') {
    const patch = options.has('--set') ? JSON.parse(options.get('--set')) : {};
    if (options.has('--repository')) patch.repository = options.get('--repository');
    let registrations = options.has('--register') ? JSON.parse(options.get('--register')) : [];
    if (!Array.isArray(registrations)) registrations = [registrations];
    if (options.has('--existing-sources')) registrations.push(...await existingSourceRegistrations(config));
    if (options.has('--history') && !registrations.length) throw Object.assign(new Error('Select a new registration for --history, or use import-history --source ID for an existing endpoint.'), { code: 'RECORDS_HISTORY_SOURCE_REQUIRED' });
    // The stored document, rather than an earlier in-memory settings snapshot,
    // is authoritative for the configuration writer's conflict check.
    return configureRecordsSettings({ ...config, records: undefined }, patch, { registrations, history: options.get('--history'), ...(dependencies.now ? { now: dependencies.now } : {}) });
  }
  if ([...options.keys()].some(key => key !== '--source' && !(command === 'import-history' && key === '--history'))) throw new Error('Configuration parameters require collector configure; history recovery uses import-history --source ID --history 7d|30d|all.');
  const historyChoice = command === 'import-history' ? options.get('--history') : null;
  if (command === 'import-history') {
    recordHistoryScope(historyChoice, { now: dependencies.now || new Date(), allowFromNow: false });
    if (!options.has('--source')) throw Object.assign(new Error('Select one owned endpoint using --source for historical import.'), { code: 'RECORDS_HISTORY_SOURCE_REQUIRED' });
  }
  if (options.has('--source')) {
    config.records = { ...config.records, endpoints: config.records.endpoints.filter(endpoint => endpoint.endpoint_id === options.get('--source') || endpoint.sourceId === options.get('--source')) };
    if (!config.records.endpoints.length) throw new Error('The selected endpoint is not owned by this installation.');
  }
  if (command === 'import-history' && (config.records.endpoints.length !== 1 || config.records.endpoints[0].enabled === false)) throw Object.assign(new Error('Select exactly one enabled endpoint for historical import.'), { code: 'RECORDS_HISTORY_SOURCE_REQUIRED' });
  if (command === 'import-history') {
    const endpoint = config.records.endpoints[0];
    const receipt = await requestHistoryImport(config, endpoint, historyChoice, { now: dependencies.now || new Date(), fingerprint: dependencies.fingerprint });
    if (!config.records.enabled || config.records.paused) return { state: 'disabled', model_called: false, pending: true, endpoints: [{ endpoint_id: endpoint.endpoint_id, state: 'disabled', pending: true, history: describeRecordHistory(endpoint, receipt) }] };
  }
  if (command === 'status') return { state: config.records.enabled ? 'configured' : 'disabled', model_called: false, script_version: await (dependencies.readScriptVersionStatus || readScriptVersionStatus)(config), interval_ms: config.records.intervalMs, endpoints: await Promise.all(config.records.endpoints.map(async endpoint => {
    const checkpoint = await readJson(await assertPrivateRecordPath(config, path.join(privateRecordsRoot(config), 'endpoints', endpoint.endpoint_id, 'checkpoint.json')));
    return { endpoint_id: endpoint.endpoint_id, label: endpoint.label, platform: endpoint.platform, enabled: endpoint.enabled !== false, baseline_at: endpoint.baseline_at, created_at: endpoint.created_at, history: describeRecordHistory(endpoint, await readHistoryImport(config, endpoint)), ...(checkpoint?.coverage ? { coverage: validateRecordCoverage(checkpoint.coverage) } : {}), logs: endpointLogPaths(config, endpoint.endpoint_id), watcher: await readEndpointWatcher(config, endpoint.endpoint_id) };
  })) };
  if (['win32', 'darwin'].includes(dependencies.platform || process.platform)) {
    if (command === 'watch' && !dependencies.collectorWatch) throw Object.assign(new Error('Windows/macOS uploads are owned by the VibeDays tray. Use open, then service status/pause/quit; do not start collector watch.'), { code: 'DESKTOP_TRAY_REQUIRED' });
    if (['once', 'import-history'].includes(command) && config.records.enabled && !dependencies.collectorOnce) {
      const desktop = await (await import('./collector-desktop.mjs')).loadDesktopConfig({ roots });
      return (dependencies.desktopWork || (await import('./desktop-control.mjs')).runDesktopWork)(desktop, 'upload', { endpointIds: config.records.endpoints.map(row => row.endpoint_id), ...(historyChoice ? { historyChoice } : {}) });
    }
  }
  if (['once', 'import-history'].includes(command)) return (dependencies.collectorOnce || collectorOnce)(config, { ...dependencies, ...(historyChoice ? { historyChoice } : {}) });
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  try { return await (dependencies.collectorWatch || collectorWatch)(config, { ...dependencies, signal: dependencies.signal || controller.signal, onResult: async result => { writeScriptVersionWarning(result, dependencies.writeWarning); return dependencies.onResult ? dependencies.onResult(result) : process.stdout.write(JSON.stringify(result) + '\n'); } }); }
  finally { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); }
}
