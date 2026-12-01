import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { assertProjectPath, atomicJson } from '../../../core/common.mjs';
import { signalFor, throwIfCancelled, cancellationError } from '../../../core/cancellation.mjs';
import { DEFAULT_LUNA_MODEL, isLunaModel, selectLatestLuna, usesLatestLuna } from '../../luna-policy.mjs';
import { prepareCodexHome } from './runtime.mjs';
import { buildCodexEnvironment } from './index.mjs';

const failure = code => Object.assign(new Error(code), { code, category: 'configuration' });
const CATALOG_TTL = 60 * 60 * 1000;

/** Only initialization and the official model-list RPC are sent. No thread or turn is created. */
export async function listCodexModels(config) {
  throwIfCancelled(config);
  if (!config.codexExe || /\.(cmd|bat)$/i.test(config.codexExe)) throw failure('CODEX_EXE_REQUIRED');
  const env = buildCodexEnvironment(config, { executionProfile: 'chat-only' });
  await Promise.all([fs.mkdir(env.TEMP, { recursive: true }), fs.mkdir(env.XDG_CACHE_HOME, { recursive: true })]);
  return new Promise((resolve, reject) => {
    const child = spawn(config.codexExe, ['-a', 'never', 'app-server'], { cwd: assertProjectPath(config, config.runtimeRoot), env, windowsHide: true, shell: false, signal: signalFor(config), stdio: ['pipe', 'pipe', 'pipe'] });
    let settled = false, pending = '', total = 0, page = 0, requestId = 2;
    const rows = [], cursors = new Set();
    const finish = (error, result) => { if (settled) return; settled = true; clearTimeout(timer); child.stdin.end(); child.kill(); error ? reject(error) : resolve(result); };
    const timer = setTimeout(() => finish(failure('LUNA_CATALOG_TIMEOUT')), config.lunaCatalogTimeoutMs || 15000);
    const send = value => child.stdin.write(JSON.stringify(value) + '\n');
    const list = cursor => { page++; send({ id: requestId, method: 'model/list', params: { limit: 100, includeHidden: false, ...(cursor ? { cursor } : {}) } }); };
    child.stdout.setEncoding('utf8'); child.stderr.resume();
    child.stdout.on('data', data => {
      total += Buffer.byteLength(data);
      if (total > 2 * 1024 * 1024) { finish(failure('LUNA_CATALOG_TOO_LARGE')); return; }
      pending += data;
      let newline;
      while ((newline = pending.indexOf('\n')) >= 0 && !settled) {
        const line = pending.slice(0, newline); pending = pending.slice(newline + 1);
        let message; try { message = JSON.parse(line); } catch { continue; }
        if (message.id === 1) {
          if (message.error) { finish(failure('LUNA_CATALOG_INITIALIZE_FAILED')); return; }
          send({ method: 'initialized', params: {} }); list();
        } else if (message.id === requestId) {
          if (message.error || !Array.isArray(message.result?.data)) { finish(failure('LUNA_CATALOG_LIST_FAILED')); return; }
          rows.push(...message.result.data);
          const cursor = message.result.nextCursor;
          if (!cursor) { finish(null, rows); return; }
          if (typeof cursor !== 'string' || cursors.has(cursor) || page >= 20) { finish(failure('LUNA_CATALOG_PAGINATION_INVALID')); return; }
          cursors.add(cursor); requestId++; list(cursor);
        }
      }
    });
    child.on('error', () => finish(signalFor(config)?.aborted ? cancellationError() : failure('LUNA_CATALOG_SPAWN_FAILED')));
    child.on('close', () => finish(signalFor(config)?.aborted ? cancellationError() : failure('LUNA_CATALOG_CLOSED')));
    child.stdin.on('error', () => {});
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'vibedays-luna-catalog', title: 'VibeDays Luna catalog', version: '1.0.0' }, capabilities: {} } });
  });
}

async function readCatalog(file) {
  if (!file) return null;
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return null;
    const value = JSON.parse(await fs.readFile(file, 'utf8'));
    const models = value.models || value.data;
    if (!Array.isArray(models)) return null;
    const fetched = Date.parse(value.fetched_at || value.fetchedAt || '');
    return { models, fetched: Number.isFinite(fetched) ? fetched : stat.mtimeMs, account: value.account_fingerprint || null };
  } catch { return null; }
}

/** Pin one concrete Luna per operation, so caches, receipts and publication agree. */
export async function resolveLunaModel(config, { listModels = listCodexModels, now = Date.now(), reasoning = 'high', refresh = false } = {}) {
  throwIfCancelled(config);
  if (config.processing?.backend !== 'codex-cli' || !usesLatestLuna(config)) return config.processing?.model || config.model || DEFAULT_LUNA_MODEL;
  const resolvedAt = Date.parse(config.lunaModelResolution?.resolved_at || '');
  if (!refresh && isLunaModel(config.resolvedLunaModel) && (config.lunaOperationPinned || resolvedAt <= now && now - resolvedAt < CATALOG_TTL)) return config.resolvedLunaModel;
  const file = assertProjectPath(config, path.join(config.runtimeRoot, 'luna-model-catalog.json'));
  const authPath = path.join(config.codexHome || config.isolatedCodexHome, 'auth.json');
  const authStat = await fs.stat(authPath);
  const auth = JSON.parse(await fs.readFile(authPath, 'utf8'));
  const account = createHash('sha256').update(String(auth.tokens?.account_id || auth.chatgpt_account_id || auth.tokens?.id_token || auth.tokens?.access_token || '')).digest('hex');
  const catalogs = (await Promise.all([readCatalog(file), readCatalog(config.codexHome && path.join(config.codexHome, 'models_cache.json')), readCatalog(config.isolatedCodexHome && path.join(config.isolatedCodexHome, 'models_cache.json'))])).filter(value => value && (value.account ? value.account === account : value.fetched >= authStat.mtimeMs)).sort((one, two) => two.fetched - one.fetched);
  let models, source = 'catalog', cached = catalogs[0];
  if (cached && cached.fetched <= now && now - cached.fetched < CATALOG_TTL) { models = cached.models; source = 'cached_catalog'; }
  else {
    await prepareCodexHome(config);
    try {
      models = await listModels(config);
      throwIfCancelled(config);
      // Keep only non-sensitive model metadata in this private cache.
      await atomicJson(file, { fetched_at: new Date(now).toISOString(), account_fingerprint: account, models: models.map(row => ({ model: row.model || row.slug || row.id, hidden: row.hidden === true || row.visibility === 'hide', availability: row.availability, supportedReasoningEfforts: row.supportedReasoningEfforts || row.supported_reasoning_levels })) });
    } catch (error) {
      throwIfCancelled(config);
      if (!cached) throw error;
      models = cached.models; source = 'offline_cached_catalog';
    }
  }
  const model = selectLatestLuna(models, reasoning);
  config.resolvedLunaModel = model;
  config.model = model;
  config.lunaModelResolution = { policy: 'luna-latest', model, source, resolved_at: new Date(now).toISOString() };
  return model;
}
