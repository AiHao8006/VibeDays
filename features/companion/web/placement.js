const finite = (value, fallback) => Number.isFinite(value) ? value : fallback;
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

function rectangle(value) {
  const left = finite(value?.left, value?.x), top = finite(value?.top, value?.y);
  const right = finite(value?.right, left + value?.width), bottom = finite(value?.bottom, top + value?.height);
  return [left, top, right, bottom].every(Number.isFinite) && right > left && bottom > top ? { left, top, right, bottom } : null;
}
function intersect(first, second) {
  return rectangle({ left: Math.max(first.left, second.left), top: Math.max(first.top, second.top), right: Math.min(first.right, second.right), bottom: Math.min(first.bottom, second.bottom) });
}

// Protect readable diary content and controls, without treating an entire empty
// timeline lane (or another optional feature's layout wrapper) as occupied.
const obstacleSelector = '.bubble, .endpoint, .date-label, .snake-date, .timeline-overview, #empty, article, h1, h2, h3, p, time, button, input, textarea, select, a, [contenteditable], [role="button"], [role="slider"], [role="dialog"], [role="menu"]';
const controlSelector = 'button, input, textarea, select, a, [contenteditable], [role="button"], [role="slider"], [role="dialog"], [role="menu"]';

const transparent = color => color === 'transparent' || /rgba\([^)]*,\s*0(?:\.0+)?\s*\)/.test(color || '');
// Borderless transparent editors paint text, not their full flex-row width.
// Measure locally; values are never returned, retained or sent anywhere.
function editorInk(node, appearance, box, context, view) {
  if (!node.matches?.('textarea, input') || !context || !transparent(appearance?.backgroundColor) || appearance.boxShadow !== 'none') return box;
  for (const side of ['Top', 'Right', 'Bottom', 'Left']) if (parseFloat(appearance['border' + side + 'Width']) > 0 && !transparent(appearance['border' + side + 'Color'])) return box;
  if (view?.document?.activeElement === node) return box;
  const value = String(node.value || node.getAttribute?.('placeholder') || '');
  if (!value.trim()) return null;
  context.font = appearance.font || `${appearance.fontSize} ${appearance.fontFamily}`;
  const inset = (parseFloat(appearance.paddingLeft) || 0) + (parseFloat(appearance.borderLeftWidth) || 0);
  const spacing = parseFloat(appearance.letterSpacing) || 0;
  const measured = Math.max(...value.split(/\r?\n/).map(line => context.measureText(line).width + Math.max(0, [...line].length - 1) * spacing));
  const width = Math.min(box.right - box.left, inset + measured + 6);
  return { ...box, left: appearance.direction === 'rtl' ? box.right - width : box.left, right: appearance.direction === 'rtl' ? box.right : box.left + width };
}

/** Only visible geometry is returned. Text measurement stays local to the page. */
export function collectCompanionObstacles(journal, view) {
  const origin = rectangle(journal?.getBoundingClientRect?.());
  if (!origin || !journal.querySelectorAll) return [];
  const viewport = intersect(origin, { left: 0, top: 0, right: finite(view?.innerWidth, origin.right), bottom: finite(view?.innerHeight, origin.bottom) });
  if (!viewport) return [];
  const style = node => view?.getComputedStyle?.(node);
  const document = journal.ownerDocument;
  const context = document?.createElement?.('canvas').getContext?.('2d');
  const entries = [];
  for (const node of journal.querySelectorAll(obstacleSelector)) {
    if (node.closest?.('.companion-root, [hidden], [aria-hidden="true"]')) continue;
    const appearance = style(node);
    if (appearance?.display === 'none' || appearance?.visibility === 'hidden' || appearance?.visibility === 'collapse' || appearance?.opacity === '0') continue;
    let box = rectangle(node.getBoundingClientRect?.());
    if (!box) continue;
    box = editorInk(node, appearance, box, context, view);
    if (!box) continue;
    box = intersect(box, viewport);
    // Off-screen timeline content and overflowing descendants are not obstacles.
    for (let parent = node.parentElement; box && parent && parent !== journal; parent = parent.parentElement) {
      const computed = style(parent);
      if (parent.hidden || computed?.display === 'none' || computed?.visibility === 'hidden' || computed?.opacity === '0') { box = null; break; }
      const clipX = /hidden|clip|scroll|auto/.test(computed?.overflowX || computed?.overflow || '');
      const clipY = /hidden|clip|scroll|auto/.test(computed?.overflowY || computed?.overflow || '');
      if (!clipX && !clipY) continue;
      const bounds = rectangle(parent.getBoundingClientRect?.());
      if (bounds) box = intersect(box, { left: clipX ? bounds.left : -Infinity, right: clipX ? bounds.right : Infinity, top: clipY ? bounds.top : -Infinity, bottom: clipY ? bounds.bottom : Infinity });
    }
    if (!box) continue;
    const weight = node.matches?.(controlSelector) ? 3 : 1;
    // A selected parent already accounts for ordinary text descendants. Controls
    // retain extra protection even when enclosed by a diary bubble.
    if (weight === 1 && entries.some(entry => entry.node.contains?.(node))) continue;
    entries.push({ node, left: box.left - origin.left, top: box.top - origin.top, right: box.right - origin.left, bottom: box.bottom - origin.top, weight });
  }
  // Inline hints and labels outside cards/editors have no opaque container.
  // Range geometry protects their actual lines without blocking empty sections.
  if (document?.createTreeWalker && document?.createRange) {
    const solidEntries = entries.slice();
    const walker = document.createTreeWalker(journal, 4), range = document.createRange();
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      const node = text.parentElement;
      if (!node || !text.nodeValue?.trim() || node.closest?.('.companion-root, [hidden], [aria-hidden="true"], script, style, textarea, input') || solidEntries.some(entry => entry.node.contains?.(node))) continue;
      const appearance = style(node);
      if (appearance?.visibility === 'hidden' || appearance?.display === 'none' || appearance?.opacity === '0') continue;
      range.selectNodeContents(text);
      for (const value of range.getClientRects()) {
        let box = rectangle(value);
        if (box) box = intersect(box, viewport);
        for (let parent = node; box && parent && parent !== journal; parent = parent.parentElement) {
          const computed = style(parent);
          if (computed?.visibility === 'hidden' || computed?.display === 'none' || computed?.opacity === '0') { box = null; break; }
          const clipX = /hidden|clip|scroll|auto/.test(computed?.overflowX || computed?.overflow || ''), clipY = /hidden|clip|scroll|auto/.test(computed?.overflowY || computed?.overflow || '');
          const bounds = rectangle(parent.getBoundingClientRect?.());
          if (bounds && (clipX || clipY)) box = intersect(box, { left: clipX ? bounds.left : -Infinity, right: clipX ? bounds.right : Infinity, top: clipY ? bounds.top : -Infinity, bottom: clipY ? bounds.bottom : Infinity });
        }
        if (box) entries.push({ node, left: box.left - origin.left, top: box.top - origin.top, right: box.right - origin.left, bottom: box.bottom - origin.top, weight: 1 });
      }
    }
  }
  return entries.map(({ node, ...box }) => box);
}

function coordinates(low, high, preferred, obstacles, start, end, size) {
  const values = new Set([low, high, clamp(preferred, low, high)]);
  // A regular mesh still covers gaps when a crowded page has many edge values.
  for (let at = 1; at < 12; at++) values.add(low + (high - low) * at / 12);
  for (const box of obstacles) for (const value of [box[start] - size, box[start], box[end] - size, box[end]]) values.add(clamp(value, low, high));
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length <= 96) return sorted;
  const bounded = new Set([low, high, clamp(preferred, low, high)]);
  for (let at = 0; at < 93; at++) bounded.add(sorted[Math.round(at * (sorted.length - 1) / 92)]);
  return [...bounded];
}

function rectangleDistance(x, y, width, height, box) {
  return Math.hypot(Math.max(box.left - x - width, x - box.right, 0), Math.max(box.top - y - height, y - box.bottom, 0));
}

/**
 * Maximize the visible frame's nearest distance to actual content AND borders.
 * A hidden conversation is reserved as an overlap-free constraint, not treated
 * as visible pet artwork. There is no fixed clearance cap or rectangle-area goal.
 */
export function findCompanionPosition({ width, height, petWidth = 112, petHeight = 128, chatWidth = 0, visibleChatWidth = chatWidth, padding = 18, margin = 24, obstacles = [], preferred } = {}) {
  width = Math.max(1, finite(width, 1)); height = Math.max(1, finite(height, 1));
  padding = Math.max(0, finite(padding, 18)); margin = Math.max(0, finite(margin, 24));
  const reservedChat = Math.max(0, finite(chatWidth, 0));
  const frameWidth = Math.max(1, finite(petWidth, 112)) + reservedChat + padding * 2;
  const visibleWidth = frameWidth - reservedChat + clamp(finite(visibleChatWidth, reservedChat), 0, reservedChat);
  const frameHeight = Math.max(1, finite(petHeight, 128)) + padding * 2;
  const marginX = Math.min(margin, Math.max(0, (width - frameWidth) / 2)), marginY = Math.min(margin, Math.max(0, (height - frameHeight) / 2));
  const highX = Math.max(marginX, width - frameWidth - marginX), highY = Math.max(marginY, height - frameHeight - marginY);
  const target = { x: clamp(finite(preferred?.x, (width - visibleWidth) / 2 + padding) - padding, marginX, highX), y: clamp(finite(preferred?.y, (height - frameHeight) / 2 + padding) - padding, marginY, highY) };
  const viewport = { left: 0, top: 0, right: width, bottom: height };
  const boxes = (Array.isArray(obstacles) ? obstacles : []).flatMap(value => {
    const original = rectangle(value), box = original && intersect(original, viewport), weight = Math.max(0, finite(value?.weight, 1));
    return box && weight > 0 ? [{ ...box, weight }] : [];
  });
  const precision = .5;
  let best = null, fallback = null, greatestGap = -Infinity;
  function sample(x, y) {
    const borders = [x, width - x - visibleWidth, y, height - y - frameHeight];
    let gap = Math.max(0, Math.min(...borders)), density = borders.reduce((sum, distance) => sum + 1 / (Math.max(0, distance) + 1) ** 2, 0), coverage = 0;
    for (const box of boxes) {
      const distance = rectangleDistance(x, y, visibleWidth, frameHeight, box);
      gap = Math.min(gap, distance); density += box.weight / (distance + 1) ** 2;
      coverage += Math.max(0, Math.min(x + frameWidth, box.right) - Math.max(x, box.left)) * Math.max(0, Math.min(y + frameHeight, box.bottom) - Math.max(y, box.top)) * box.weight;
    }
    const distance = (x - target.x) ** 2 + (y - target.y) ** 2;
    const point = { x, y, gap, density, coverage, distance };
    if (!fallback || coverage < fallback.coverage - 1e-7 || Math.abs(coverage - fallback.coverage) <= 1e-7 && (density < fallback.density - 1e-12 || Math.abs(density - fallback.density) <= 1e-12 && distance < fallback.distance)) fallback = point;
    if (coverage < 1e-7) {
      greatestGap = Math.max(greatestGap, gap);
      if (!best || best.gap < greatestGap - precision || gap >= greatestGap - precision && (density < best.density - 1e-12 || Math.abs(density - best.density) <= 1e-12 && distance < best.distance)) best = point;
    }
    return point;
  }
  // Edge candidates retain exact narrow gaps and the least-overlap fallback.
  const xs = coordinates(marginX, highX, target.x, boxes, 'left', 'right', frameWidth);
  const ys = coordinates(marginY, highY, target.y, boxes, 'top', 'bottom', frameHeight);
  for (const x of xs) for (const y of ys) sample(x, y);
  sample(clamp((width - visibleWidth) / 2, marginX, highX), clamp((height - frameHeight) / 2, marginY, highY));

  // Best-first branch-and-bound. Distance is 1-Lipschitz, so center distance
  // plus half-diagonal bounds every possible placement inside a search cell.
  // Bound work on crowded pages; normal layouts refine to half a CSS pixel.
  const heap = [];
  function push(cell) {
    let at = heap.length; heap.push(cell);
    while (at) { const parent = (at - 1) >>> 1; if (heap[parent].upper >= cell.upper) break; heap[at] = heap[parent]; at = parent; }
    heap[at] = cell;
  }
  function pop() {
    const first = heap[0], last = heap.pop();
    if (heap.length) {
      let at = 0;
      while (at * 2 + 1 < heap.length) { let child = at * 2 + 1; if (child + 1 < heap.length && heap[child + 1].upper > heap[child].upper) child++; if (heap[child].upper <= last.upper) break; heap[at] = heap[child]; at = child; }
      heap[at] = last;
    }
    return first;
  }
  function cell(left, top, right, bottom) {
    // A single obstacle covering this entire origin-cell rules out every
    // reserved conversation footprint, including when the pet itself is clear.
    if (boxes.some(box => left > box.left - frameWidth && right < box.right && top > box.top - frameHeight && bottom < box.bottom)) return;
    const x = (left + right) / 2, y = (top + bottom) / 2, point = sample(x, y);
    const upper = Math.min(point.gap + Math.hypot(right - left, bottom - top) / 2, x + (right - left) / 2, width - visibleWidth - x + (right - left) / 2, y + (bottom - top) / 2, height - frameHeight - y + (bottom - top) / 2);
    if (upper >= greatestGap - precision && Math.max(right - left, bottom - top) > precision) push({ left, top, right, bottom, upper });
  }
  cell(marginX, marginY, highX, highY);
  for (let work = 0; heap.length && work < 8192; work++) {
    const next = pop(); if (next.upper < greatestGap - precision) continue;
    const { left, top, right, bottom } = next;
    if (right - left >= bottom - top) { const mid = (left + right) / 2; cell(left, top, mid, bottom); cell(mid, top, right, bottom); }
    else { const mid = (top + bottom) / 2; cell(left, top, right, mid); cell(left, mid, right, bottom); }
  }
  const result = best || fallback;
  return { x: result.x + padding, y: result.y + padding };
}
