// Keep panning on the stable viewport while its virtual cards are replaced.
export function installTimelinePan(scroll, onPan, view) {
  let pan = null, suppressClick = null, clickTimer = null;
  const excluded = '.bubble-detail,a,input,textarea,select,[contenteditable],button:not(.bubble-toggle)';

  function clearClick() {
    suppressClick = null;
    view.clearTimeout(clickTimer);
    clickTimer = null;
  }
  function finish(event) {
    if (!pan || event?.pointerId !== undefined && event.pointerId !== pan.pointerId) return;
    const previous = pan;
    pan = null;
    delete scroll.dataset.panning;
    if (scroll.hasPointerCapture(previous.pointerId)) scroll.releasePointerCapture(previous.pointerId);
    if (previous.active) {
      suppressClick = previous.pointerId;
      clickTimer = view.setTimeout(clearClick, 0);
    }
  }

  scroll.addEventListener('pointerdown', event => {
    clearClick();
    if (pan || event.pointerType !== 'mouse' || !event.isPrimary || event.button !== 0 ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.target.closest(excluded)) return;
    const box = scroll.getBoundingClientRect();
    const left = box.left + scroll.clientLeft, top = box.top + scroll.clientTop;
    if (event.clientX < left || event.clientX >= left + scroll.clientWidth ||
        event.clientY < top || event.clientY >= top + scroll.clientHeight) return;
    pan = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, active: false };
  });
  function move(event) {
    if (!pan || event.pointerId !== pan.pointerId) return;
    if (!(event.buttons & 1)) { finish(event); return; }
    const dx = event.clientX - pan.x, dy = event.clientY - pan.y;
    if (!pan.active) {
      if (Math.hypot(dx, dy) < 5) return;
      pan.active = true;
      scroll.setPointerCapture(event.pointerId);
      scroll.dataset.panning = 'true';
    }
    event.preventDefault();
    // Use the current offsets: loading earlier dates can move the reading anchor.
    scroll.scrollLeft -= dx;
    scroll.scrollTop -= dy;
    pan.x = event.clientX;
    pan.y = event.clientY;
    onPan();
  }
  scroll.addEventListener('pointermove', move);
  // The pointer may leave the viewport before the threshold enables capture.
  view.addEventListener('pointermove', event => {
    if (pan && !scroll.contains(event.target)) move(event);
  });
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) scroll.addEventListener(name, finish);
  for (const name of ['pointerup', 'pointercancel']) view.addEventListener(name, finish);
  view.addEventListener('blur', () => finish());
  scroll.addEventListener('click', event => {
    if (suppressClick === null || event.detail === 0 ||
        event.pointerId !== undefined && event.pointerId !== suppressClick) return;
    clearClick();
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
}
