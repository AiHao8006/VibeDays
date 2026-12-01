/** A persistent desktop rail and an overlay on small screens share one control. */
export function createSidebar({ document, view, storage, translate, beforeResize, afterResize }) {
  const sidebar = document.getElementById('sidebar'), toggle = document.getElementById('sidebar-toggle'), scrim = document.getElementById('sidebar-scrim');
  const search = document.getElementById('search'), projects = document.getElementById('projects');
  const narrow = () => view.innerWidth <= 700;
  let saved = null, collapsed;
  try { saved = storage?.getItem('vibedays-sidebar-collapsed') ?? null; } catch {}
  collapsed = saved === null ? narrow() : saved === 'true';
  function label() {
    toggle.setAttribute('aria-label', translate(collapsed ? 'expandProjects' : 'collapseProjects'));
    toggle.setAttribute('aria-expanded', String(!collapsed));
    scrim.setAttribute('aria-label', translate('collapseProjects'));
  }
  function paint() {
    sidebar.classList.toggle('sidebar-collapsed', collapsed);
    document.getElementById('project-search').hidden = collapsed; projects.hidden = collapsed;
    scrim.hidden = !narrow() || collapsed; label();
    const journal = document.getElementById('journal'), overlay = narrow() && !collapsed;
    journal.inert = overlay;
    if (overlay) journal.setAttribute('aria-hidden', 'true'); else journal.removeAttribute('aria-hidden');
    if (overlay && journal.contains(document.activeElement)) toggle.focus({preventScroll:true});
  }
  function set(value, persist = true) {
    if (collapsed === value) return;
    const anchor = beforeResize?.(); collapsed = value; paint();
    if (persist) try { storage?.setItem('vibedays-sidebar-collapsed', String(collapsed)); } catch {}
    toggle.focus({ preventScroll: true }); afterResize?.(anchor);
  }
  toggle.addEventListener('click', () => set(!collapsed));
  scrim.addEventListener('click', () => set(true));
  sidebar.addEventListener('keydown', event => {
    if (!narrow() || collapsed || event.defaultPrevented) return;
    if (event.key === 'Escape') { event.preventDefault(); set(true); }
    if (event.key === 'Tab') {
      const items = [toggle, document.getElementById('sync'), search, ...projects.querySelectorAll('button')].filter(node => !node.disabled && !node.hidden);
      const first = items[0], last = items.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
  });
  view.addEventListener('resize', paint); paint();
  return { label, closeOnSelection() { if (narrow()) set(true, false); }, get collapsed() { return collapsed; } };
}
