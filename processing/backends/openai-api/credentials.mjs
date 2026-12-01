import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { privatePath } from '../../model-common.mjs';
import { atomicJson } from '../../../core/common.mjs';

export const OPENAI_BACKEND = 'openai-api';
export const DEFAULT_API_BASE_URL = 'https://api.openai.com/v1';
export const apiError = (code, category = 'configuration', message = 'OpenAI API processing failed. Check the private API configuration or ask the VibeDays Agent for help.') => Object.assign(new Error(code + ': ' + message), { code, category });
export const apiCredentialsFile = config => path.join(config.scriptsRoot, '.local', 'openai-api.private.json');
const verificationFile = config => path.join(config.scriptsRoot, '.local', 'openai-api.verified.json');
const checkFile = async (config, target = apiCredentialsFile(config)) => {
  try { return await privatePath(config, target); }
  catch { throw apiError('OPENAI_API_PRIVATE_PATH_INVALID'); }
};

export function apiEndpoints(value) {
  let url;
  try {
    if (typeof value !== 'string' || value.length > 2048 || !/^https:\/\//i.test(value.trim()) || /[\s\\?#]/.test(value.trim())) throw new Error();
    url = new URL(value.trim());
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error();
  } catch { throw apiError('OPENAI_API_URL_INVALID', 'configuration', 'Supply a trusted HTTPS base URL or Responses endpoint without embedded credentials, query or fragment.'); }
  url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/responses$/, '');
  const base = url.origin + (url.pathname === '/' ? url.origin === 'https://api.openai.com' ? '/v1' : '' : url.pathname);
  return { base, responses: base + '/responses', models: base + '/models' };
}

export async function loadApiCredentials(config) {
  const file = await checkFile(config);
  let data;
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16384) throw apiError('OPENAI_API_FILE_INVALID');
    data = JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  } catch (error) {
    if (error.code === 'ENOENT') throw apiError('OPENAI_API_FILE_REQUIRED');
    throw apiError('OPENAI_API_FILE_INVALID');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).some(key => !['baseUrl', 'apiKey'].includes(key))) throw apiError('OPENAI_API_FILE_INVALID');
  const key = typeof data.apiKey === 'string' ? data.apiKey.trim() : '';
  if (!key) throw apiError('OPENAI_API_KEY_REQUIRED', 'authentication', 'Fill in apiKey in the private API settings file and try again.');
  if (!/^[!-~]{8,8192}$/.test(key)) throw apiError('OPENAI_API_KEY_INVALID', 'authentication');
  const endpoints = apiEndpoints(data.baseUrl);
  const endpointFingerprint = createHash('sha256').update(endpoints.responses).digest('hex');
  const credentialRevision = createHash('sha256').update(endpoints.responses + '\0' + key).digest('hex');
  if (config.openaiApiCredentialRevision && config.openaiApiCredentialRevision !== credentialRevision) {
    throw apiError('OPENAI_API_SETTINGS_CHANGED', 'configuration', 'The private API settings changed. Test the new settings, then restart VibeDays before model processing.');
  }
  return { key, endpoints, endpointFingerprint, credentialRevision };
}

async function readVerification(config) {
  try {
    const file = await checkFile(config, verificationFile(config)), stat = await fs.lstat(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16384) return null;
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch { return null; }
}

export async function recordApiVerification(config, credentials, selection) {
  const file = await checkFile(config, verificationFile(config));
  const current = await loadApiCredentials(config);
  if (current.credentialRevision !== credentials.credentialRevision) throw apiError('OPENAI_API_SETTINGS_CHANGED', 'configuration', 'The API settings changed during the test. Save and test them again.');
  const previous = await readVerification(config);
  const models = previous?.credentialRevision === current.credentialRevision && Array.isArray(previous.models) ? previous.models : [];
  await atomicJson(file, { credentialRevision: current.credentialRevision, models: [...new Set([selection.model, ...models])].slice(0, 20) });
}

/** No endpoint or secret content is returned through public settings/CLI output. */
export async function inspectApiCredentials(config, selection) {
  try {
    const { endpointFingerprint, credentialRevision } = await loadApiCredentials(config);
    const verification = selection?.backend === OPENAI_BACKEND ? await readVerification(config) : null;
    const verified = verification?.credentialRevision === credentialRevision && Array.isArray(verification.models) && verification.models.includes(selection.model);
    return { configured: true, endpointFingerprint, credentialRevision, verified, ...(selection && !verified ? { error_code: 'OPENAI_API_TEST_REQUIRED' } : {}) };
  }
  catch (error) { return { configured: false, error_code: error.code || 'OPENAI_API_FILE_INVALID' }; }
}

/** Create a user-editable template without touching saved credentials. */
export async function initializeApiCredentials(config) {
  const file = await checkFile(config);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    await fs.writeFile(file, JSON.stringify({ baseUrl: DEFAULT_API_BASE_URL, apiKey: '' }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  } catch (error) { if (error.code !== 'EEXIST') throw apiError('OPENAI_API_FILE_WRITE_FAILED'); }
  const state = await inspectApiCredentials(config, { backend: OPENAI_BACKEND, model: 'luna-latest' });
  return { file, configured: state.configured, ...(state.error_code ? { error_code: state.error_code } : {}), next: 'Edit baseUrl and apiKey in this local file. Use a key issued for this trusted endpoint. Do not paste either value into chat or add the file to Git. Run processing --api-test before enabling it.' };
}
