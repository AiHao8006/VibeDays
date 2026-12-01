import path from 'node:path';
import fs from 'node:fs/promises';
import { readJson, inside } from '../common.mjs';
import { endpointIdValid, platformValid, recordsError } from './identity.mjs';
import { normalizeHistoryScope } from '../history-scope.mjs';

export const RECORD_DEFAULTS = Object.freeze({ enabled: false, paused: false, intervalMs: 3600000, messageBytes: 65536, shardBytes: 1048576, uploadBytes: 8388608, outboxBytes: 134217728, retainedDays: 90, endpoints: [] });
export const recordsSettingsFile = config => path.join(config.scriptsRoot, '.local', 'records-settings.json');
export async function checkedRecordsSettingsFile(config) {
  const file = path.resolve(recordsSettingsFile(config));
  if (!inside(config.workspaceRoot, file)) throw recordsError('RECORDS_PATH_ESCAPE', 'Collector settings must remain inside the installation.');
  let current = path.resolve(config.workspaceRoot);
  for (const part of path.relative(current, file).split(path.sep)) {
    current = path.join(current, part);
    const info = await fs.lstat(current).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (info?.isSymbolicLink()) throw recordsError('RECORDS_SYMLINK', 'Collector settings cannot follow a link.');
    if (!info) break;
  }
  return file;
}
export function validateRecordsSettings(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw recordsError('RECORDS_SETTINGS_INVALID', 'Record settings must be an object.');
  const settings = { ...RECORD_DEFAULTS, ...value };
  for (const key of ['enabled', 'paused']) if (typeof settings[key] !== 'boolean') throw recordsError('RECORDS_SETTINGS_INVALID', `${key} must be a boolean.`);
  const bounds = { intervalMs: [60000, 604800000], messageBytes: [256, 65536], shardBytes: [4096, 1048576], uploadBytes: [4096, 8388608], outboxBytes: [4096, 134217728], retainedDays: [1, 365] };
  for (const [key, [minimum, maximum]] of Object.entries(bounds)) if (!Number.isSafeInteger(settings[key]) || settings[key] < minimum || settings[key] > maximum) throw recordsError('RECORDS_SETTINGS_INVALID', `${key} is outside its supported range.`);
  if (settings.messageBytes + 4096 > settings.shardBytes || settings.shardBytes > settings.uploadBytes || settings.uploadBytes > settings.outboxBytes) throw recordsError('RECORDS_SETTINGS_INVALID', 'Message, shard, upload and outbox limits must fit within each other.');
  if (!Array.isArray(settings.endpoints) || settings.endpoints.length > 100) throw recordsError('RECORDS_SETTINGS_INVALID', 'Configured endpoints must be a bounded array.');
  const seen = new Set(), bindings = new Set();
  for (const endpoint of settings.endpoints) {
    if (!endpoint || !endpointIdValid(endpoint.endpoint_id) || !platformValid(endpoint.platform) || typeof endpoint.writer_id !== 'string' || !/^[a-f0-9-]{36}$/.test(endpoint.writer_id) || !/^[a-f0-9]{32}$/.test(endpoint.device_id || '') || !endpoint.endpoint_id.startsWith(`d${endpoint.device_id}-${endpoint.platform}-`) || !Number.isSafeInteger(endpoint.slot) || endpoint.slot < 1 || endpoint.endpoint_id !== `d${endpoint.device_id}-${endpoint.platform}-${endpoint.slot}` || typeof endpoint.recordRoot !== 'string' || !path.isAbsolute(endpoint.recordRoot) || !Number.isFinite(Date.parse(endpoint.baseline_at)) || endpoint.enabled != null && typeof endpoint.enabled !== 'boolean') throw recordsError('RECORDS_ENDPOINT_INVALID', 'A configured endpoint identity or binding is invalid.');
    if (endpoint.history_scope) {
      const scope = normalizeHistoryScope(endpoint.history_scope);
      if (!['7d', '30d', 'all', 'from-now'].includes(scope.mode) && !(scope.mode === 'recent' && endpoint.baseline_origin === 'legacy-profile-history') || endpoint.baseline_origin !== 'adapter-continuity' && endpoint.baseline_at !== (scope.startAt || '1970-01-01T00:00:00.000Z')) throw recordsError('RECORDS_HISTORY_INVALID', 'The endpoint history start must match its fixed submitted scope.');
    }
    if (seen.has(endpoint.endpoint_id) || endpoint.binding_key && bindings.has(endpoint.binding_key)) throw recordsError('RECORDS_ENDPOINT_DUPLICATE', 'An endpoint or local binding was registered twice.');
    seen.add(endpoint.endpoint_id); bindings.add(endpoint.binding_key);
  }
  if (settings.repository != null && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(settings.repository)) throw recordsError('RECORDS_REPOSITORY_INVALID', 'Use a GitHub owner/repository name.');
  if (settings.branch != null && settings.branch !== 'main') throw recordsError('RECORDS_BRANCH_INVALID', 'The shared diary data branch must be main.');
  return settings;
}
export async function readRecordsSettings(config) {
  const document = await readJson(await checkedRecordsSettingsFile(config));
  if (document && document.schema_version !== 1) throw recordsError('RECORDS_SETTINGS_VERSION', 'Unsupported collector settings version.');
  return validateRecordsSettings({ ...(document?.records || {}), ...(config.records || {}) });
}
export function repositoryFromRemote(remote) {
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(remote || '');
  if (!match) throw recordsError('RECORDS_REPOSITORY_INVALID', 'The collector requires a configured GitHub repository.');
  return match[1];
}
