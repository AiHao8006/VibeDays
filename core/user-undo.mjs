import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { withUserDataLock } from './preferences.mjs';

// Tokens are private capabilities for this running service. Neither deleted
// content nor inverse commands are accepted from the browser or synchronized.
const stores = new Map();
const lifetime = 12 * 60 * 60 * 1000;
const limit = 300;
const fail = code => Object.assign(new Error(code), { code });
const scope = config => path.resolve(config.writerDataRoot || config.dataRoot);
/** Dispose capabilities when an isolated data sandbox is removed. */
export function clearUserUndo(config) { stores.delete(scope(config)); }
function receipts(config) {
  const key = scope(config);
  if (!stores.has(key)) stores.set(key, new Map());
  const result = stores.get(key), now = Date.now();
  for (const [token, receipt] of result) if (now - receipt.created > lifetime) result.delete(token);
  while (result.size > limit) result.delete(result.keys().next().value);
  return result;
}

/** Capture related receipt guards while the caller holds the shared data lock. */
export async function captureUserUndoStates(config, keys, tokens = null) {
  const result = {};
  for (const [token, receipt] of receipts(config)) {
    if (receipt.result || tokens && !Object.hasOwn(tokens, token) || !Object.keys(receipt.after).some(key => keys.includes(key))) continue;
    result[token] = await receipt.read(config);
  }
  return result;
}

/** Register a completed write. read/restore run under the shared data lock. */
export function registerUserUndo(config, { kind, before, after, read, restore, previousStates = null }) {
  const token = randomBytes(32).toString('hex');
  const store = receipts(config);
  store.set(token, { kind, before: structuredClone(before), after: structuredClone(after), read, restore, previousStates, created: Date.now(), result: null });
  while (store.size > limit) store.delete(store.keys().next().value);
  return token;
}

export async function undoUserAction(config, input) {
  if (config.viewer || config.localOnly || config.readOnly) throw fail('VIEW_ONLY');
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).join(',') !== 'token' || !/^[a-f0-9]{64}$/.test(input.token || '')) throw fail('UNDO_INVALID');
  const store = receipts(config), receipt = store.get(input.token);
  if (!receipt) throw fail('UNDO_EXPIRED');
  return withUserDataLock(config, async () => {
    if (receipt.result) return structuredClone(receipt.result);
    const current = await receipt.read(config);
    if (Object.keys(receipt.after).some(key => current[key] !== receipt.after[key])) throw fail('UNDO_CONFLICT');
    const rebases = [], snapshotRebases = [];
    for (const [token, states] of Object.entries(receipt.previousStates || {})) {
      const prior = store.get(token);
      if (!prior || prior.result) continue;
      const actual = await prior.read(config);
      if (!Object.keys(prior.after).every(key => actual[key] === states.after[key])) continue;
      if (Object.keys(prior.after).every(key => prior.after[key] === states.before[key])) rebases.push(prior);
      for (const pending of store.values()) {
        const snapshot = pending.previousStates?.[token];
        if (pending !== receipt && !pending.result && snapshot && Object.keys(prior.after).every(key => snapshot.after[key] === states.before[key])) snapshotRebases.push({ prior, snapshot });
      }
    }
    const result = await receipt.restore(config);
    const restored = await receipt.read(config);
    // A compensating write gets a new version. Rebase only receipts which
    // expected the exact state that this action originally replaced; unrelated
    // edits, including identical text with a different stamp, never qualify.
    for (const prior of store.values()) if (prior !== receipt && !prior.result) {
      for (const key of Object.keys(receipt.before)) if (Object.hasOwn(prior.after, key) && prior.after[key] === receipt.before[key]) prior.after[key] = restored[key];
    }
    // Captured full guards let aggregate dependencies follow a compensating
    // write, including tombstones left by undoing a newly created diary. Both
    // snapshots must still match so a concurrent independent edit is retained.
    for (const prior of rebases) prior.after = await prior.read(config);
    for (const { prior, snapshot } of snapshotRebases) snapshot.after = await prior.read(config);
    receipt.result = { kind: receipt.kind, ...result, undone: true };
    receipt.restore = null;
    return structuredClone(receipt.result);
  });
}
