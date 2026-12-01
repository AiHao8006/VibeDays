import fs from 'node:fs/promises';
import path from 'node:path';
import { assertProjectPath, inside } from '../shared/local-files.mjs';
import { scriptsRoot as defaultScriptsRoot } from '../shared/paths.mjs';

export const XAI_RESPONSES_URL = 'https://api.x.ai/v1/responses';
export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
export const fail = (code, category = 'configuration', detail = '') => Object.assign(new Error(`Model processing failed: ${code}${detail ? `; ${detail}` : ''}`), { code, category });
const plain = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
export function validTimestamp(value) {
  const match = typeof value === 'string' && value.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|([+-])(\d{2}):(\d{2}))$/);
  if (!match || Number(match[2]) > 23 || Number(match[3]) > 59 || Number(match[4]) > 59 || Number(match[7] || 0) > 23 || Number(match[8] || 0) > 59 || !Number.isFinite(Date.parse(value))) return false;
  const localDate = new Date(match[1] + 'T00:00:00Z');
  return Number.isFinite(localDate.getTime()) && localDate.toISOString().slice(0, 10) === match[1];
}

/** Reject links and escapes before reading credentials or writing private requests. */
export async function privatePath(config, target) {
  target = assertProjectPath(config, target);
  const privateRoot = path.join(config.scriptsRoot || defaultScriptsRoot, '.local');
  if (!inside(privateRoot, target)) throw fail('GROK_PRIVATE_PATH_REQUIRED', 'configuration', 'Credentials, model requests, results and receipts must remain in the installation-private .local directory');
  const root = await fs.realpath(config.workspaceRoot);
  let ancestor = target;
  for (;;) {
    const stat = await fs.lstat(ancestor).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (stat) {
      if (stat.isSymbolicLink() || !inside(root, await fs.realpath(ancestor))) throw fail('GROK_PATH_LINK');
      break;
    }
    const parent = path.dirname(ancestor);
    if (parent === ancestor) throw fail('GROK_PATH_INVALID');
    ancestor = parent;
  }
  // A final realpath alone can hide an intermediate junction within the project.
  const relative = path.relative(path.resolve(config.workspaceRoot), target);
  let current = path.resolve(config.workspaceRoot);
  for (const part of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const stat = await fs.lstat(current).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (stat?.isSymbolicLink()) throw fail('GROK_PATH_LINK');
  }
  return target;
}

/** This local subset covers the repository's model schemas; semantic/ref coverage is checked by the caller. */
export function validateGrokOutput(value, schema, root = schema) {
  const visit = (item, rule) => {
    if (rule.$ref) {
      if (!rule.$ref.startsWith('#/')) throw fail('GROK_SCHEMA_REFERENCE_INVALID');
      rule = rule.$ref.slice(2).split('/').reduce((current, key) => current?.[key.replaceAll('~1', '/').replaceAll('~0', '~')], root);
      if (!plain(rule)) throw fail('GROK_SCHEMA_REFERENCE_INVALID');
    }
    const invalid = () => { throw fail('GROK_RESULT_SCHEMA_INVALID', 'validation'); };
    if (rule.anyOf) {
      if (!Array.isArray(rule.anyOf) || !rule.anyOf.length) throw fail('GROK_SCHEMA_REFERENCE_INVALID');
      let matched = false;
      for (const branch of rule.anyOf) {
        try { visit(item, branch); matched = true; break; }
        catch (error) { if (error.code !== 'GROK_RESULT_SCHEMA_INVALID') throw error; }
      }
      if (!matched) invalid();
    }
    if (rule.const !== undefined && JSON.stringify(item) !== JSON.stringify(rule.const)) invalid();
    if (rule.enum && !rule.enum.some(option => JSON.stringify(item) === JSON.stringify(option))) invalid();
    if (rule.type === 'object') {
      if (!plain(item)) invalid();
      if ((rule.required || []).some(key => !Object.hasOwn(item, key))) invalid();
      for (const [key, child] of Object.entries(item)) {
        if (rule.properties?.[key]) visit(child, rule.properties[key]);
        else if (rule.additionalProperties === false) invalid();
        else if (plain(rule.additionalProperties)) visit(child, rule.additionalProperties);
      }
    } else if (rule.type === 'array') {
      if (!Array.isArray(item) || item.length < (rule.minItems ?? 0) || item.length > (rule.maxItems ?? Infinity)) invalid();
      if (rule.uniqueItems && new Set(item.map(child => JSON.stringify(child))).size !== item.length) invalid();
      if (rule.items) for (const child of item) visit(child, rule.items);
    } else if (rule.type === 'string') {
      if (typeof item !== 'string' || [...item].length < (rule.minLength ?? 0) || [...item].length > (rule.maxLength ?? Infinity) || rule.pattern && !new RegExp(rule.pattern).test(item)) invalid();
    } else if (rule.type === 'number' || rule.type === 'integer') {
      if (typeof item !== 'number' || !Number.isFinite(item) || rule.type === 'integer' && !Number.isInteger(item) || item < (rule.minimum ?? -Infinity) || item > (rule.maximum ?? Infinity)) invalid();
    } else if (rule.type === 'boolean' && typeof item !== 'boolean' || rule.type === 'null' && item !== null) invalid();
  };
  visit(value, schema);
  return value;
}
export function versions(metadata) {
  return Object.fromEntries(['prompt_version', 'strategy_version'].map(key => [key, /^[a-z0-9][a-z0-9-]{0,79}$/.test(metadata?.[key] || '') ? metadata[key] : key === 'prompt_version' ? 'daily-facts-5' : 'coverage-index-1']));
}
export function safeUsage(value) {
  const result = {};
  for (const key of ['input_tokens', 'output_tokens', 'total_tokens']) if (Number.isSafeInteger(value?.[key]) && value[key] >= 0) result[key] = value[key];
  for (const [key, field] of [['cached_tokens', 'input_tokens_details'], ['reasoning_tokens', 'output_tokens_details']]) if (Number.isSafeInteger(value?.[field]?.[key]) && value[field][key] >= 0) result[key] = value[field][key];
  return result;
}
export function httpCategory(status, response) {
  const code = String(response?.error?.code || '');
  if ([401, 403].includes(status)) return 'authentication';
  if (/quota|credit|billing/i.test(code)) return 'usage_limit';
  if (status === 429) return 'rate_limit';
  if (status === 404 || /model.*(?:unavailable|not_found|unsupported)/i.test(code)) return 'model_unavailable';
  return status >= 500 ? 'transient' : 'configuration';
}
export async function boundedJson(response) {
  if (Number(response.headers?.get('content-length')) > MAX_RESPONSE_BYTES) throw fail('GROK_OUTPUT_TOO_LARGE', 'validation');
  const chunks = []; let size = 0;
  if (response.body) for await (const chunk of response.body) {
    size += chunk.length;
    if (size > MAX_RESPONSE_BYTES) throw fail('GROK_OUTPUT_TOO_LARGE', 'validation');
    chunks.push(Buffer.from(chunk));
  }
  else { const text = await response.text(); size = Buffer.byteLength(text); if (size > MAX_RESPONSE_BYTES) throw fail('GROK_OUTPUT_TOO_LARGE', 'validation'); chunks.push(Buffer.from(text)); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw fail('GROK_RESPONSE_NOT_JSON', 'validation'); }
}
