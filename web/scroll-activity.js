// One capture listener covers the timeline and scrollable controls mounted later.
// Keep scrollbar geometry in CSS unchanged; only the thumb's color follows this state.
export function installScrollActivity(document, view = document.defaultView, { idleMs = 650 } = {}) {
  const active = new Map();
  let disposed = false;

  function clear() {
    for (const [target, timer] of active) {
      view.clearTimeout(timer);
      delete target.dataset.scrolling;
    }
    active.clear();
  }

  function scrolled(event) {
    if (disposed || document.hidden) return;
    const target = event.target === document || event.target === view
      ? document.scrollingElement || document.documentElement
      : event.target;
    if (!target?.dataset) return;
    if (active.has(target)) view.clearTimeout(active.get(target));
    target.dataset.scrolling = 'true';
    active.set(target, view.setTimeout(() => {
      active.delete(target);
      delete target.dataset.scrolling;
    }, idleMs));
  }

  function visibilityChanged() {
    if (document.hidden) clear();
  }

  document.addEventListener('scroll', scrolled, { capture: true, passive: true });
  document.addEventListener('visibilitychange', visibilityChanged);
  // Clear transient state on navigation while retaining listeners for bfcache return.
  view.addEventListener('pagehide', clear);

  return function dispose() {
    if (disposed) return;
    disposed = true;
    document.removeEventListener('scroll', scrolled, true);
    document.removeEventListener('visibilitychange', visibilityChanged);
    view.removeEventListener('pagehide', clear);
    clear();
  };
}
