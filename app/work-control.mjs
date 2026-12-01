/** Session-only supervision for computation/network work; local edits keep running. */
export function createWorkControl(parentSignal) {
  let paused = false, stopped = false, controller = new AbortController();
  const abort = () => controller.abort(Object.assign(new Error('Background work interrupted.'), { code: 'TASK_INTERRUPTED' }));
  const stop = () => { stopped = true; abort(); };
  parentSignal?.addEventListener('abort', stop, { once: true });
  if (parentSignal?.aborted) stop();
  return {
    get signal() { return controller.signal; },
    snapshot: () => ({ paused, stopped }),
    setPaused(value) {
      if (typeof value !== 'boolean') throw new TypeError('Pause state must be a boolean.');
      if (stopped || value === paused) return { paused, stopped };
      paused = value;
      if (paused) abort();
      else controller = new AbortController();
      return { paused, stopped };
    },
    stop() { stop(); parentSignal?.removeEventListener('abort', stop); },
  };
}
