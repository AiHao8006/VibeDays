import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { inside, scriptsRoot as installedScriptsRoot, workspaceRoot as installedWorkspaceRoot } from '../../core/common.mjs';
import { assertUserDataPath } from '../../core/preferences.mjs';
import { clearUserUndo } from '../../core/user-undo.mjs';
import { readTimeline, readProjectHistory } from '../../core/timeline.mjs';
import { startServer } from '../server.mjs';
import { DEMO_ID, DEMO_TODAY, materializeDemo } from './seed.mjs';

const fail = code => Object.assign(new Error(code), { code });
const frozenNow = () => new Date(DEMO_TODAY + 'T12:00:00+08:00');

/** This configuration is independent of the installed diary and onboarding. */
export function createDemoConfig({ scriptsRoot = installedScriptsRoot, workspaceRoot = installedWorkspaceRoot, runtimeRoot = path.join(scriptsRoot, '.local', 'demo'), port = 0, featureModules } = {}) {
  scriptsRoot = path.resolve(scriptsRoot);
  runtimeRoot = path.resolve(runtimeRoot);
  if (!inside(path.join(scriptsRoot, '.local'), runtimeRoot) || !path.relative(path.join(scriptsRoot, '.local'), runtimeRoot)) throw fail('DEMO_RUNTIME_INVALID');
  return {
    workspaceRoot: path.resolve(workspaceRoot), scriptsRoot, runtimeRoot,
    dataRoot: path.join(runtimeRoot, 'service-data'), localRoot: runtimeRoot,
    sourceId: 'demo-codex-laptop', sourceKind: 'codex', writerId: 'demo-writer',
    timezone: 'Asia/Shanghai', dayBoundaryHour: 4, host: '127.0.0.1', port,
    publishedOnly: true, viewer: false, localOnly: false, readOnly: false,
    demoMode: true, demoDatasetId: DEMO_ID, syncIntervalMs: 0,
    serviceScope: 'demo:' + DEMO_ID,
    ...(featureModules ? { featureModules } : {}),
  };
}

/** Page tokens are memory-only capabilities; no client value becomes a path. */
export function createDemoSessions(config, { sessionTtlMs = 6 * 60 * 60 * 1000, maxSessions = 32, cleanupIntervalMs = 60_000, now = Date.now, materialize = materializeDemo } = {}) {
  if (!Number.isFinite(sessionTtlMs) || sessionTtlMs <= 0 || !Number.isInteger(maxSessions) || maxSessions < 1 || !Number.isFinite(cleanupIntervalMs) || cleanupIntervalMs < 1) throw fail('DEMO_SESSION_CONFIG_INVALID');
  const root = path.join(config.runtimeRoot, 'sessions');
  const sessions = new Map(), pending = new Set();
  let timer = null, started = false, closed = false;
  const remove = async session => {
    if (session.removal) return session.removal;
    session.removal = (async () => {
      // Only generated immediate children of this service's session directory.
      if (!inside(root, session.root) || path.dirname(session.root) !== root) throw fail('DEMO_RUNTIME_INVALID');
      await assertUserDataPath(config, session.root);
      clearUserUndo(session.config);
      await fs.rm(session.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    })();
    try { return await session.removal; }
    catch (error) { session.removal = null; throw error; }
  };
  const cleanup = async () => {
    for (const [token, session] of sessions) {
      if (session.inflight || !session.retiring && now() - session.lastUsed < sessionTtlMs) continue;
      session.retiring = true;
      await remove(session);
      sessions.delete(token);
    }
  };
  return {
    async start() {
      if (started) return;
      await assertUserDataPath(config, root);
      await fs.mkdir(root, { recursive: true });
      // The server lock has been acquired before start. These are abandoned
      // sandboxes from an earlier owner, never another live service's data.
      for (const entry of await fs.readdir(root, { withFileTypes: true })) {
        if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(entry.name) || !entry.isDirectory() || entry.isSymbolicLink()) continue;
        await remove({ root: path.join(root, entry.name), config: { dataRoot: path.join(root, entry.name, 'data') } });
      }
      started = true;
      timer = setInterval(() => cleanup().catch(() => {}), cleanupIntervalMs);
      timer.unref();
    },
    async create({ locale = 'en' } = {}) {
      if (!started || closed) throw fail('DEMO_UNAVAILABLE');
      if (!['en', 'zh'].includes(locale)) throw fail('DEMO_LOCALE_INVALID');
      await cleanup();
      if (closed) throw fail('DEMO_UNAVAILABLE');
      const activeCount = [...sessions.values()].filter(session => !session.retiring).length;
      // A leaving page frees its active slot immediately. Keep a separate
      // bounded allowance while retired pages finish existing write handlers.
      if (activeCount + pending.size >= maxSessions || sessions.size + pending.size >= maxSessions * 4) throw fail('DEMO_SESSION_LIMIT');
      const sessionRoot = path.join(root, randomUUID());
      const sessionConfig = { ...config, runtimeRoot: path.join(sessionRoot, 'runtime'), localRoot: path.join(sessionRoot, 'runtime'), dataRoot: path.join(sessionRoot, 'data'), uiLanguage: locale, demoLocale: locale };
      const session = { root: sessionRoot, config: sessionConfig, lastUsed: now(), inflight: 0 };
      const task = (async () => {
        try {
          await assertUserDataPath(config, sessionRoot);
          await fs.mkdir(sessionConfig.runtimeRoot, { recursive: true });
          await materialize(sessionConfig);
          if (closed) throw fail('DEMO_UNAVAILABLE');
          const token = randomBytes(32).toString('hex');
          session.lastUsed = now();
          sessions.set(token, session);
          return { token, today: DEMO_TODAY, dataset_id: DEMO_ID, locale };
        } catch (error) { await remove(session); throw error; }
      })();
      pending.add(task);
      try { return await task; }
      finally { pending.delete(task); }
    },
    acquire(token) {
      if (closed || typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return null;
      const session = sessions.get(token);
      if (!session || session.retiring || now() - session.lastUsed >= sessionTtlMs) return null;
      session.lastUsed = now();
      session.inflight++;
      let released = false;
      return { config: session.config, release() {
        if (released) return;
        released = true; session.inflight--;
        if (!session.inflight) {
          session.onIdle?.();
          if (session.retiring && !closed) cleanup().catch(() => {});
        }
      } };
    },
    async retire(token) {
      if (closed || typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return false;
      const session = sessions.get(token);
      if (!session) return false;
      session.retiring = true;
      await cleanup();
      return true;
    },
    cleanup,
    async close() {
      if (!started || closed) return;
      closed = true;
      clearInterval(timer);
      await Promise.allSettled([...pending]);
      await Promise.all([...sessions.values()].filter(session => session.inflight).map(session => new Promise(resolve => { session.onIdle = resolve; })));
      for (const session of sessions.values()) await remove(session);
      sessions.clear();
    },
  };
}

export async function startDemoServer({ openBrowser = false, ...options } = {}) {
  const config = createDemoConfig(options);
  // Validate before startServer writes its ordinary lock and runtime state.
  await assertUserDataPath(config, config.runtimeRoot);
  const sessions = createDemoSessions(config, options);
  const api = {
    getStatus: async activeConfig => ({ ...await (await import('../../core/workflow.mjs')).getStatus(activeConfig), mode: 'demo', demo: true, frozen: true, today: DEMO_TODAY, dataset_id: DEMO_ID, actions: false, frontendActions: false, auto_refresh_on_open: false }),
    readTimeline: (activeConfig, query) => readTimeline(activeConfig, { ...query, now: frozenNow() }),
    readProjectHistory: (activeConfig, id) => readProjectHistory(activeConfig, id, { now: frozenNow() }),
  };
  return startServer(config, { openBrowser, update: false, updateOnStart: false, api, demoSessions: sessions });
}
