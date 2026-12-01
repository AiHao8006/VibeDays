import { AsyncLocalStorage } from 'node:async_hooks';
const context = new AsyncLocalStorage(), signals = new WeakMap();
export const signalFor = config => context.getStore() || signals.get(config) || config?.signal;
export const runWithCancellation = (signal, callback) => context.run(signal, callback);
/** A quit cancels computation and I/O; local commit/diagnostic cleanup is best effort. */
export const cancellationError = () => Object.assign(new Error('Work interrupted by application exit.'), { code: 'TASK_INTERRUPTED', category: 'cancelled' });
export function throwIfCancelled(config) { if (signalFor(config)?.aborted) throw cancellationError(); }
export function isCancelled(error) { return error?.code === 'TASK_INTERRUPTED' || error?.name === 'AbortError'; }
/** Keep live service options observable without modifying the caller's configuration. */
export function withCancellation(config, signal) {
  signals.set(config, signal); return config;
}
export function cancellationSignal(config, timeout) {
  const signal = signalFor(config); return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
export function cancellableDelay(config, ms) {
  throwIfCancelled(config);
  const signal = signalFor(config);
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(cancellationError()); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
    signal?.addEventListener('abort', abort, { once: true });
  });
}
