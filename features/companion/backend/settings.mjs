import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { acquireConfigurationLock, atomicJson, inside } from '../../../core/common.mjs';
import { LATEST_LUNA_MODEL, LUNA_MODEL_PATTERN, isLunaModel } from '../../../processing/luna-policy.mjs';

const fail = code => Object.assign(new Error(code), { code, category: 'configuration' });
const plain = value => value && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const defaults = () => ({ model: LATEST_LUNA_MODEL, reasoning: 'low', codexHome: null, codexExecutable: null, timeoutMs: 90000, maxPromptBytes: 131072 });
const stable = value => Array.isArray(value) ? '[' + value.map(stable).join(',') + ']' : plain(value) ? '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}' : JSON.stringify(value);
const equal = (one, two) => stable(one) === stable(two);

function json(value, depth = 0) {
  if (depth > 12) return false;
  if (value === null || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) return true;
  if (typeof value === 'string') return value.length <= 32768;
  if (Array.isArray(value)) return value.length <= 1024 && value.every(item => json(item, depth + 1));
  return plain(value) && Object.keys(value).length <= 256 && Object.entries(value).every(([key, item]) => !['__proto__', 'constructor', 'prototype'].includes(key) && json(item, depth + 1));
}

/** Configuration reads and writes reject links, including links inside the installation. */
export async function companionPrivatePath(config, target) {
  if (!config.workspaceRoot || !inside(config.workspaceRoot, target)) throw fail('COMPANION_SETTINGS_PATH_INVALID');
  const absolute = path.resolve(target);
  let current = path.resolve(config.workspaceRoot);
  for (const part of ['', ...path.relative(current, absolute).split(path.sep).filter(Boolean)]) {
    if (part) current = path.join(current, part);
    const info = await fs.lstat(current).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (info?.isSymbolicLink()) throw fail('COMPANION_SETTINGS_PATH_INVALID');
    if (!info) break;
  }
  return absolute;
}

export function companionSettingsFile(config) {
  const runtime = config.runtimeRoot || config.localRoot || path.join(config.scriptsRoot || config.workspaceRoot, '.local');
  return path.join(runtime, 'features', 'companion', 'settings.json');
}

export function validateCompanionSettings(value) {
  if (!plain(value) || !json(value) || Buffer.byteLength(JSON.stringify(value)) > 65536) throw fail('COMPANION_SETTINGS_INVALID');
  const result = { ...defaults(), ...value };
  if (result.model !== LATEST_LUNA_MODEL && !isLunaModel(result.model) || !['low', 'high'].includes(result.reasoning)) throw fail('COMPANION_SETTINGS_INVALID');
  for (const key of ['codexHome', 'codexExecutable']) {
    const reference = result[key];
    if (reference !== null && (typeof reference !== 'string' || !reference || reference.length > 4096 || /[\u0000-\u001f]/.test(reference) || !path.isAbsolute(reference))) throw fail('COMPANION_SETTINGS_INVALID');
  }
  if (result.codexExecutable && /\.(?:cmd|bat)$/i.test(result.codexExecutable)) throw fail('COMPANION_SETTINGS_INVALID');
  if (!Number.isInteger(result.timeoutMs) || result.timeoutMs < 1000 || result.timeoutMs > 900000
    || !Number.isInteger(result.maxPromptBytes) || result.maxPromptBytes < 4096 || result.maxPromptBytes > 131072) throw fail('COMPANION_SETTINGS_INVALID');
  return structuredClone(result);
}

async function document(config) {
  const file = await companionPrivatePath(config, companionSettingsFile(config));
  const info = await fs.stat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!info) return { file, saved: null, settings: defaults() };
  if (!info.isFile() || info.size > 65536) throw fail('COMPANION_SETTINGS_INVALID');
  let saved;
  try { saved = JSON.parse(await fs.readFile(file, 'utf8')); } catch { throw fail('COMPANION_SETTINGS_INVALID'); }
  if (!plain(saved) || !json(saved)) throw fail('COMPANION_SETTINGS_INVALID');
  if (saved.schemaVersion !== 1) throw fail('COMPANION_SETTINGS_VERSION_UNSUPPORTED');
  return { file, saved, settings: validateCompanionSettings(saved.settings) };
}

/** No defaults are persisted and no credentials, prompts or model runtime are loaded. */
export async function readCompanionSettings(config) { return (await document(config)).settings; }

const metadata = [
  { key: 'model', type: 'string', default: LATEST_LUNA_MODEL, pattern: `^(?:luna-latest|${LUNA_MODEL_PATTERN.slice(1, -1)})$`, help: 'Independent chat model: latest stable account-available Luna, or a concrete stable Luna pin. Never changes diary processing.' },
  { key: 'reasoning', type: 'string', default: 'low', enum: ['low', 'high'], help: 'Chat-only reasoning effort. Unsupported account/model combinations fail without substitution.' },
  { key: 'codexHome', type: 'string', nullable: true, default: null, format: 'absolute-directory-path', help: 'Read-only source of the existing ChatGPT login. Null inherits the existing companion/diary login path, then the user Codex home.' },
  { key: 'codexExecutable', type: 'string', nullable: true, default: null, format: 'absolute-file-path', help: 'Native Codex CLI executable; command/batch scripts are rejected. Null inherits existing executable discovery.' },
  { key: 'timeoutMs', type: 'integer', default: 90000, minimum: 1000, maximum: 900000, help: 'Deadline for one chat invocation in milliseconds; application/request cancellation remains effective.' },
  { key: 'maxPromptBytes', type: 'integer', default: 131072, minimum: 4096, maximum: 131072, help: 'Maximum prompt bytes, also bounded by the host budget. Compaction never changes saved conversation messages.' },
];

export async function describeCompanionSettings(config) {
  const current = await document(config);
  const effective = { ...current.settings,
    codexHome: current.settings.codexHome || config.companionCodexHome || config.codexHome || path.join(process.env.USERPROFILE || os.homedir(), '.codex'),
    codexExecutable: current.settings.codexExecutable || config.companionCodexExe || config.codexExe || process.env.AIDIARY_CODEX_EXE || null,
    maxPromptBytes: Math.min(config.maxPromptBytes || 131072, current.settings.maxPromptBytes) };
  return { settings: current.settings, fields: Object.fromEntries(metadata.map(field => [field.key, { ...field, value: current.settings[field.key], effective: effective[field.key] }])), file: current.file, restart_required: false };
}

export async function applyCompanionSettings(config, value, { expected, assertContext } = {}) {
  const settings = validateCompanionSettings(value);
  if (expected !== undefined) validateCompanionSettings(expected);
  const lock = await acquireConfigurationLock(config);
  try {
    await assertContext?.();
    const current = await document(config);
    // Keep unknown wrapper/setting fields for future versions and absent producers.
    const patch = Object.fromEntries(Object.keys(value).filter(key => expected === undefined || !equal(settings[key], expected[key])).map(key => [key, settings[key]]));
    if (expected !== undefined && Object.entries(patch).some(([key, desired]) => !equal(current.settings[key], expected[key]) && !equal(current.settings[key], desired))) throw fail('COMPANION_SETTINGS_CONFLICT');
    const merged = validateCompanionSettings({ ...current.settings, ...patch });
    const changed = !equal(current.settings, merged);
    if (changed) {
      const saved = { ...current.saved, schemaVersion: 1, settings: merged };
      if (Buffer.byteLength(JSON.stringify(saved)) > 65536) throw fail('COMPANION_SETTINGS_INVALID');
      await atomicJson(await companionPrivatePath(config, current.file), saved);
    }
    return { changed, restart_required: false, file: current.file, settings: merged };
  } finally { await lock.release(); }
}
