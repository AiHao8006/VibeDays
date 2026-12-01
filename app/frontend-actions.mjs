import { randomBytes } from 'node:crypto';

/** Browser launches carry an expiring, server-issued intent, never a raw action. */
export function createFrontendActions({ now = Date.now, lifetimeMs = 5 * 60_000 } = {}) {
  const pending = new Map();
  const prune = () => { for (const [token, intent] of pending) if (intent.expires <= now()) pending.delete(token); };
  return {
    issue(action) {
      if (!['refresh', 'sync', 'none'].includes(action)) throw Object.assign(new Error('Invalid frontend action.'), { code: 'INVALID_FRONTEND_ACTION' });
      prune();
      if (pending.size >= 16) pending.delete(pending.keys().next().value);
      const token = randomBytes(32).toString('hex'), expires = now() + lifetimeMs;
      pending.set(token, { action, expires });
      return { token, action, expires_at: new Date(expires).toISOString() };
    },
    consume(token) {
      prune();
      const intent = pending.get(token);
      // Delete synchronously before any status read or asynchronous dispatch.
      pending.delete(token);
      return intent ? { action: intent.action } : null;
    },
  };
}
