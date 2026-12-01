import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot, readJson } from '../core/common.mjs';
import { configureRecordsSettings } from '../app/records-settings.mjs';
import { loadDesktopConfig } from '../app/collector-desktop.mjs';
import { runDesktopController } from '../app/desktop-controller.mjs';
import { collectorOnce, collectorWatch } from '../core/records/collector.mjs';
import { requestHistoryImport } from '../core/records/history.mjs';
import { memoryRecordsRepository } from './helpers/records-remote.mjs';

const selectedAt = new Date('2026-11-25T10:00:00Z'), fingerprint = 'f'.repeat(64);
const interval = 60000, oldTime = '2026-11-24T10:00:00Z';
const native = (id, text, { role = 'user', time = oldTime, final = false } = {}) => ({
  timestamp: time, type: 'response_item',
  payload: { type: 'message', id, role, ...(final ? { phase: 'final_answer' } : {}), content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] },
});
const rows = client => [...client.snapshot()].filter(([file]) => file.endsWith('.jsonl')).flatMap(([, text]) => text.trim().split('\n').slice(1).map(JSON.parse));
function clock(time = selectedAt.getTime()) {
  const timers = new Map();
  return {
    now: () => time,
    options: {
      now: () => time,
      schedule(callback, delay) { const token = { unref() {} }; timers.set(token, { callback, at: time + delay }); return token; },
      cancel: token => timers.delete(token),
    },
    async advance(ms) {
      time += ms;
      for (;;) {
        const entry = [...timers].find(([, timer]) => timer.at <= time);
        if (!entry) break;
        timers.delete(entry[0]); await entry[1].callback();
      }
    },
    size: () => timers.size,
  };
}
async function fixture(t, history) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'history-scheduling-'));
  const roots = { scriptsRoot: path.join(root, 'scripts'), workspaceRoot: root };
  await fs.mkdir(roots.scriptsRoot); await fs.cp(path.join(scriptsRoot, 'web'), path.join(roots.scriptsRoot, 'web'), { recursive: true });
  const config = { ...roots, dataRoot: path.join(root, 'data') }, recordRoot = path.join(root, 'native');
  const registered = await configureRecordsSettings(config, { enabled: true, repository: 'example/diary', intervalMs: interval }, { registrations: [{ platform: 'codex', recordRoot, history }], now: selectedAt, fingerprint });
  const endpoint = registered.settings.endpoints[0], file = path.join(recordRoot, 'sessions', 'native.jsonl');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify({ type: 'session_meta', payload: { id: 'synthetic-history-session', cwd: path.join(root, 'project'), timestamp: oldTime } }) + '\n');
  const append = entries => fs.appendFile(file, entries.map(JSON.stringify).join('\n') + '\n');
  const client = memoryRecordsRepository(), owners = [];
  t.after(async () => {
    for (const owner of owners.reverse()) await owner.requestShutdown();
    assert.ok(root.startsWith(parent + path.sep));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return { config, roots, endpoint, append, client, owners };
}

test('Linux watcher restarts preserve the selected history and recover delayed native records without an explicit import action', async t => {
  const f = await fixture(t, '7d');
  await f.append([native('known', 'Already present'), native('reply', 'Still awaiting formal completion', { role: 'assistant' }), native('excluded', 'Outside selected scope', { time: '2026-01-01T10:00:00Z' })]);
  const round = async now => {
    const controller = new AbortController(); let observed;
    const result = await collectorWatch(f.config, { client: f.client, fingerprint, now, signal: controller.signal, onResult(value) { observed = value; controller.abort(); } });
    assert.equal(result.state, 'stopped'); return observed;
  };
  assert.equal((await round(selectedAt)).endpoints[0].uploaded, 1);
  await f.append([native('late', 'Discovered later with an original timestamp', { time: '2026-11-23T10:00:00Z' }), native('reply', 'Now a completed formal answer', { role: 'assistant', final: true })]);
  const muchLater = new Date('2027-01-25T10:00:00Z');
  assert.equal((await round(muchLater)).endpoints[0].uploaded, 2);
  assert.equal((await round(muchLater)).endpoints[0].uploaded, 0);
  assert.deepEqual(rows(f.client).map(row => row.id).sort(), ['known', 'late', 'reply']);
  const saved = await readJson(path.join(f.config.scriptsRoot, '.local', 'records', 'endpoints', f.endpoint.endpoint_id, 'checkpoint.json'));
  assert.equal(saved.baseline_at, f.endpoint.baseline_at); assert.equal(saved.writer_id, f.endpoint.writer_id);
});

test('the shared Windows/macOS tray timer rechecks saved scopes after completion, pause and restart', async t => {
  for (const [history, organizer, widened] of [['7d', false, false], ['30d', false, false], ['all', false, false], ['7d', true, false], ['from-now', false, true]]) {
    await t.test(widened ? 'saved wider scope on an existing endpoint' : `${history}, ${organizer ? 'organizer' : 'upload only'}`, async subtest => {
      const f = await fixture(subtest, history), observed = [];
      if (widened) await requestHistoryImport(f.config, f.endpoint, '30d', { now: selectedAt, fingerprint });
      await f.append([native('known', 'Initial human prompt'), native('reply', 'Waiting for final evidence', { role: 'assistant' }), native('older', 'Available older history', { time: '2026-01-01T10:00:00Z' })]);
      const start = async c => {
        let config = await loadDesktopConfig({ roots: f.roots });
        if (organizer) config = { ...config, collectorOnly: false, setupRequired: false, sourceKind: 'codex', sourceId: 'main', writerId: 'synthetic-main-writer' };
        const owner = await runDesktopController({ config, request: { openBrowser: false }, pollMs: 0, describeScope: async () => ({ fingerprint: '1'.repeat(64), syncReady: false }), browser: () => assert.fail('No browser is needed for upload'), serverOptions: {
          recordsSettings: config.records, collectorClock: c.options,
          api: { getStatus: async () => ({ state: 'idle' }), requestRefresh: () => assert.fail('History checking must not invoke a model') },
          collector: async (active, options) => {
            assert.equal(options.historyChoice, undefined, 'Automatic ticks reuse saved state without another explicit import request');
            const value = await collectorOnce(active, { ...options, client: f.client, fingerprint, now: new Date(c.now()) });
            observed.push({ value, signal: options.signal }); return value;
          },
        } });
        f.owners.push(owner); return owner;
      };
      const c = clock(), owner = await start(c);
      assert.equal(observed.length, 0, 'No manual work or page request starts collection');
      await c.advance(interval);
      assert.equal(observed.at(-1).value.endpoints[0].uploaded, history === 'all' ? 2 : 1);
      await f.append([native('late', 'A previously unavailable human prompt', { time: '2026-11-23T10:00:00Z' }), native('reply', 'Formal completion with its original timestamp', { role: 'assistant', final: true })]);
      await c.advance(Date.parse('2027-01-25T10:00:00Z') - c.now());
      assert.equal(observed.at(-1).value.endpoints[0].uploaded, 2);
      assert.equal(observed.at(-1).value.pending, false);
      await c.advance(interval);
      assert.equal(observed.at(-1).value.endpoints[0].uploaded, 0);
      owner.setPaused(true); const pausedCount = observed.length;
      await f.append([native('known', 'A real edit to the previously confirmed prompt')]);
      await c.advance(interval * 2); assert.equal(observed.length, pausedCount);
      owner.setPaused(false); await c.advance(0);
      assert.equal(observed.at(-1).value.endpoints[0].uploaded, 1);
      const known = rows(f.client).filter(row => row.id === 'known');
      assert.equal(known.length, 2); assert.equal(known[1].supersedes_revision, known[0].revision);
      const completed = observed.length;
      await owner.requestShutdown(); assert.equal(c.size(), 0); assert.equal(observed.at(-1).signal.aborted, true);
      await f.append([native('after-quit', 'Late native record discovered after reopening', { time: '2026-11-22T10:00:00Z' })]);
      await c.advance(interval); assert.equal(observed.length, completed, 'A stopped tray cannot dispatch uploads');
      const restartedClock = clock(c.now());
      await start(restartedClock); await restartedClock.advance(interval);
      assert.equal(observed.at(-1).value.endpoints[0].uploaded, 1);
      await restartedClock.advance(interval); assert.equal(observed.at(-1).value.endpoints[0].uploaded, 0);
      const uploaded = rows(f.client);
      for (const id of ['late', 'reply', 'after-quit']) assert.equal(uploaded.filter(row => row.id === id).length, 1);
      assert.equal(uploaded.filter(row => row.id === 'older').length, history === 'all' ? 1 : 0);
      const saved = await readJson(path.join(f.config.scriptsRoot, '.local', 'records', 'endpoints', f.endpoint.endpoint_id, 'checkpoint.json'));
      assert.equal(saved.baseline_at, f.endpoint.baseline_at); assert.equal(saved.writer_id, f.endpoint.writer_id);
    });
  }
});
