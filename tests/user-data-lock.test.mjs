import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot, acquireLock } from '../core/common.mjs';
import { withUserDataLock } from '../core/preferences.mjs';

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'user-data-lock-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { workspaceRoot: root, scriptsRoot: root, dataRoot: path.join(root, 'Data'), sourceId: 'synthetic-lock-test' };
}
const hold = config => acquireLock(config, path.join(config.dataRoot, '.runtime', 'shared', 'user-data.lock'), { kind: 'synthetic-short-commit' });

test('the default user-data lock preserves immediate busy behavior and never calls the callback', async t => {
  const config = await fixture(t), held = await hold(config); let callbacks = 0;
  try {
    await assert.rejects(withUserDataLock(config, () => { callbacks++; }), error => error.code === 'USER_DATA_BUSY' && error.category === 'configuration');
    assert.equal(callbacks, 0);
  } finally { await held.release(); }
});

test('opt-in admission waits for a real held lock and reads fresh state exactly once', async t => {
  const config = await fixture(t), held = await hold(config), marker = path.join(config.dataRoot, 'synthetic-state.txt');
  let callbacks = 0, settled = false;
  const pending = withUserDataLock(config, async () => { callbacks++; return fs.readFile(marker, 'utf8'); }, { waitMs: 2000, pollMs: 10 }).finally(() => { settled = true; });
  try {
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(settled, false); assert.equal(callbacks, 0);
    await fs.writeFile(marker, 'fresh state committed before admission');
  } finally { await held.release(); }
  assert.equal(await pending, 'fresh state committed before admission');
  assert.equal(callbacks, 1);
});

test('opt-in lock wait expires as transient without executing a callback', async t => {
  const config = await fixture(t), held = await hold(config); let callbacks = 0;
  try {
    await assert.rejects(withUserDataLock(config, () => { callbacks++; }, { waitMs: 30, pollMs: 10 }), error => error.code === 'USER_DATA_BUSY' && error.category === 'transient');
    assert.equal(callbacks, 0);
  } finally { await held.release(); }
});

test('cancellation interrupts pending admission and leaves the existing owner alone', async t => {
  const config = await fixture(t), held = await hold(config), controller = new AbortController(); let callbacks = 0;
  const pending = withUserDataLock({ ...config, signal: controller.signal }, () => { callbacks++; }, { waitMs: 2000, pollMs: 10 });
  try {
    const rejection = assert.rejects(pending, { code: 'TASK_INTERRUPTED' });
    controller.abort(); await rejection;
    assert.equal(callbacks, 0);
    await assert.rejects(withUserDataLock(config, () => {}), { code: 'USER_DATA_BUSY' });
  } finally { await held.release(); }
});

test('an admitted callback is not replayed and invalid wait bounds never acquire a lock', async t => {
  const config = await fixture(t); let callbacks = 0;
  await assert.rejects(withUserDataLock(config, () => { callbacks++; throw Object.assign(new Error('Synthetic callback failure'), { code: 'USER_DATA_BUSY' }); }, { waitMs: 100 }), { code: 'USER_DATA_BUSY' });
  assert.equal(callbacks, 1);
  for (const options of [{ waitMs: -1 }, { waitMs: 30001 }, { waitMs: Infinity }, { pollMs: 0 }]) await assert.rejects(withUserDataLock(config, () => { callbacks++; }, options), { code: 'USER_DATA_LOCK_OPTIONS_INVALID' });
  assert.equal(callbacks, 1);
  assert.equal(await withUserDataLock(config, () => 'released'), 'released');
});
