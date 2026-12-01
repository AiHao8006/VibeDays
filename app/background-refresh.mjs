export const BACKGROUND_REFRESH_INTERVAL_MS = 60 * 60 * 1000;
const BUSY_RETRY_MS = 30 * 1000;

/** Browser opening and the published-data transfer timer have separate policies. */
export function backgroundRefreshEnabled(config) {
  const processing = config.desktopProcessing;
  return !config.setupRequired && !config.viewer && !config.readOnly && !config.localOnly && !config.demoMode
    && processing?.configured === true && processing.autonomous === true && processing.canManualRefresh === true
    && config.desktopGitReady !== false && (config.desktopGitReady === true || Boolean(config.dataRemote));
}

/** Keep one overdue refresh while busy, including after system sleep. */
export function createBackgroundTask(request, { enabled = true, intervalMs = BACKGROUND_REFRESH_INTERVAL_MS, errorCode = 'BACKGROUND_REFRESH_FAILED', now = Date.now, schedule = setTimeout, cancel = clearTimeout } = {}) {
  if (!Number.isInteger(intervalMs) || intervalMs < 1000 || intervalMs > 604800000) throw new RangeError('Invalid background interval.');
  let stopped = false, paused = false, timer = null, pending = null, checkedThrough = now(), generation = 0;
  const state = {
    enabled, interval_ms: intervalMs,
    state: enabled ? 'scheduled' : 'disabled',
    next_run_at: enabled ? new Date(now() + intervalMs).toISOString() : null,
    last_started_at: null, last_action_id: null, last_error: null,
    last_checked_at: null, last_skipped_at: null, skip_reason: null,
  };
  function arm(delay) {
    if (stopped || paused || !enabled) return;
    timer = schedule(tick, delay);
    timer?.unref?.();
  }
  async function tick() {
    timer = null;
    if (stopped || paused || pending) return;
    // Wall-clock check also handles an early timer and a clock adjustment.
    const remaining = Date.parse(state.next_run_at) - now();
    if (remaining > 0) { arm(remaining); return; }
    let retry = false;
    const epoch = generation;
    pending = Promise.resolve().then(async () => {
      if (stopped || paused || epoch !== generation) return;
      const until = now();
      const result = await request({ since: new Date(checkedThrough).toISOString(), until: new Date(until).toISOString() });
      if (stopped || paused || epoch !== generation) return;
      state.last_checked_at = new Date(until).toISOString();
      if (result?.skipped === true) {
        checkedThrough = until;
        state.state = 'scheduled';
        state.last_skipped_at = state.last_checked_at;
        state.skip_reason = /^[a-z][a-z0-9_]{0,63}$/.test(result.reason || '') ? result.reason : 'no_new_records';
        state.last_error = null;
        return;
      }
      if (!result?.accepted) {
        retry = true;
        state.state = 'waiting';
        state.last_error = /^[A-Z][A-Z0-9_]{0,79}$/.test(result?.error || '') ? result.error : null;
        return;
      }
      state.state = 'scheduled';
      checkedThrough = until;
      state.skip_reason = null;
      state.last_started_at = new Date(now()).toISOString();
      state.last_action_id = result.action_id || null;
      state.last_error = null;
    }).catch(error => {
      if (stopped || paused || epoch !== generation) return;
      state.state = 'failed';
      state.last_error = /^[A-Z][A-Z0-9_]{0,79}$/.test(error?.code || '') ? error.code : errorCode;
    });
    await pending;
    pending = null;
    if (stopped || paused) return;
    if (epoch !== generation) { arm(Math.max(0, Date.parse(state.next_run_at) - now())); return; }
    if (!retry) state.next_run_at = new Date(now() + intervalMs).toISOString();
    arm(retry ? BUSY_RETRY_MS : intervalMs);
  }
  arm(intervalMs);
  return {
    snapshot: () => ({ ...state }),
    wait: () => pending || Promise.resolve(),
    setPaused(value) {
      if (stopped || !enabled || value === paused) return;
      paused = value === true;
      generation++;
      cancel(timer); timer = null;
      state.state = paused ? 'paused' : 'scheduled';
      if (!paused && !pending) arm(Math.max(0, Date.parse(state.next_run_at) - now()));
    },
    stop() {
      stopped = true;
      cancel(timer);
      state.enabled = false;
      state.state = 'stopped';
      state.next_run_at = null;
    },
  };
}

export function createBackgroundRefresh(config, request, clock = {}) {
  return createBackgroundTask(request, { ...clock, enabled: backgroundRefreshEnabled(config) });
}

/** Upload scheduling deliberately has no processing/model eligibility gate. */
export function createBackgroundCollector(config, settings, request, clock = {}) {
  const enabled = settings?.enabled === true && settings.paused !== true && (!config.setupRequired || config.collectorOnly) && !config.viewer && !config.readOnly && !config.localOnly && !config.demoMode;
  return createBackgroundTask(request, { ...clock, enabled, intervalMs: settings?.intervalMs || BACKGROUND_REFRESH_INTERVAL_MS, errorCode: 'BACKGROUND_UPLOAD_FAILED' });
}
