import { isSingleDayStandaloneProject } from '../shared/project-color-model.js';

const DAY_MS = 86_400_000;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function dateNumber(date) {
  if (typeof date !== 'string' || !DATE_PATTERN.test(date)) throw new TypeError(`Invalid diary date: ${date}`);
  const value = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(value) || new Date(value).toISOString().slice(0, 10) !== date) throw new TypeError(`Invalid diary date: ${date}`);
  return value;
}

export function addDays(date, amount) {
  if (!Number.isInteger(amount)) throw new TypeError('Day offset must be an integer.');
  return new Date(dateNumber(date) + amount * DAY_MS).toISOString().slice(0, 10);
}

export function dayDistance(from, to) {
  return (dateNumber(to) - dateNumber(from)) / DAY_MS;
}

export function datesBetween(from, to) {
  const length = dayDistance(from, to) + 1;
  return length > 0 ? Array.from({ length }, (_, index) => addDays(from, index)) : [];
}

// The diary day is a local wall-clock day beginning at 04:00. Working with the
// local calendar parts also keeps this correct when the chosen timezone has DST.
export function diaryDate(now = new Date(), timeZone = undefined, boundaryHour = 4) {
  if (!Number.isInteger(boundaryHour) || boundaryHour < 0 || boundaryHour > 23) throw new TypeError('Invalid diary boundary hour.');
  const value = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(value.getTime())) throw new TypeError('Invalid timestamp.');
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
  }).formatToParts(value);
  const part = name => parts.find(entry => entry.type === name).value;
  const date = `${part('year')}-${part('month')}-${part('day')}`;
  return Number(part('hour')) < boundaryHour ? addDays(date, -1) : date;
}

/** Format an instant in the viewer's local timezone without changing archive dates. */
export function formatLocalTimestamp(value, locale = 'en', timeZone = undefined) {
  const timestamp = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(timestamp)) return null;
  return new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en-GB', {
    timeZone, month: locale === 'zh' ? 'long' : 'short', day: locale === 'zh' ? 'numeric' : '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short',
  }).format(timestamp);
}

// Near either end the same 31-day window shifts toward the available history.
// In the middle the selected day has fifteen days on each side.
export function windowAround(anchor, { firstDate, lastDate = diaryDate(), spanDays = 31 } = {}) {
  dateNumber(anchor);
  dateNumber(lastDate);
  if (!Number.isInteger(spanDays) || spanDays < 1) throw new TypeError('Window length must be a positive integer.');
  if (firstDate !== undefined) {
    dateNumber(firstDate);
    if (firstDate > lastDate) throw new RangeError('History begins after it ends.');
  }
  const selected = firstDate && anchor < firstDate ? firstDate : anchor > lastDate ? lastDate : anchor;
  let start = addDays(selected, -Math.floor((spanDays - 1) / 2));
  let end = addDays(start, spanDays - 1);
  if (end > lastDate) { end = lastDate; start = addDays(end, 1 - spanDays); }
  if (firstDate && start < firstDate) { start = firstDate; end = addDays(start, spanDays - 1); if (end > lastDate) end = lastDate; }
  return { start, end, dates: datesBetween(start, end) };
}

const PROJECT_PALETTE = [
  '#4870b7', '#be6548', '#6c8d42', '#8e66ae', '#288b89', '#c2952e', '#b65885', '#647b92',
  '#9b7044', '#5f8cbf', '#ae764e', '#638778', '#a0699d', '#7278b3', '#b77e88', '#69894a',
];

export const PROJECT_NEUTRAL_COLOR = '#999999';

function withMemory(map, name, memory) {
  Object.defineProperty(map, name, { value: memory });
  return map;
}

function projectColorIdentity(project, id) {
  const kind = typeof project === 'string' ? null : project?.kind;
  // Legacy callers supply plain directory ids; explicit non-project records and
  // topic placeholders stay gray and do not consume a real project's color.
  if ((kind && kind !== 'codex_project') || (!kind && String(id).startsWith('topic-'))) return null;
  const nativeId = typeof project === 'string' ? null : project?.codex_project_id;
  return nativeId ? `native:${nativeId}` : `directory:${id}`;
}

// A fresh Map makes this function usable in tests and render code without
// mutating session state. Only a page reload should create an empty registry.
export function extendProjectColors(previous = new Map(), projects = []) {
  const colors = previous instanceof Map ? new Map(previous) : new Map(Object.entries(previous));
  const identities = new Map(previous?.identityColors || []);
  const used = new Set([...colors.values(), ...identities.values()].filter(color => color !== PROJECT_NEUTRAL_COLOR));
  // Recover legacy registries without treating neutral aliases as colors.
  if (!previous?.identityColors) for (const [id, color] of colors) {
    if (color !== PROJECT_NEUTRAL_COLOR) identities.set(`directory:${id}`, color);
  }
  for (const project of projects) {
    const id = typeof project === 'string' ? project : project?.id ?? project?.project_id;
    if (!id) continue;
    const identity = projectColorIdentity(project, id);
    if (!identity) { colors.set(id, PROJECT_NEUTRAL_COLOR); continue; }
    // When native membership arrives after a directory fallback, preserve its
    // visible color while promoting the identity to the native project UUID.
    const remembered = identities.get(identity) || (colors.get(id) !== PROJECT_NEUTRAL_COLOR ? colors.get(id) : null);
    if (remembered) {
      colors.set(id, remembered);
      identities.delete(`directory:${id}`);
      identities.set(identity, remembered);
      continue;
    }
    let index = used.size;
    let color;
    do {
      color = index < PROJECT_PALETTE.length ? PROJECT_PALETTE[index] : `hsl(${((index * 137.508) % 360).toFixed(3)} 55% 42%)`;
      index++;
    } while (used.has(color));
    colors.set(id, color);
    identities.set(identity, color);
    used.add(color);
  }
  return withMemory(colors, 'identityColors', identities);
}

// Minimize columns before placing today's established projects, other established
// projects, then one-day standalone topics. Full-history catalog metadata keeps
// a resumed project out of the standalone tier even when its visible work is tiny.
// Duration and recency break ties; drawing clips and past visits reserve no lanes.
export function assignSegmentLanes(segments = [], { today, projects = [], days = [] } = {}) {
  const ordered = segments.map(segment => {
    dateNumber(segment.start);
    dateNumber(segment.end);
    if (segment.end < segment.start) throw new RangeError('Segment ends before it begins.');
    if (!segment.id) throw new TypeError('A segment needs a stable id.');
    return { ...segment };
  }).sort((a, b) => a.start.localeCompare(b.start) || String(a.project_id).localeCompare(String(b.project_id)) || a.id.localeCompare(b.id));
  const starts = ordered.map(segment => dateNumber(segment.start) / DAY_MS);
  const ends = ordered.map(segment => dateNumber(segment.end) / DAY_MS);
  const following = ordered.map(() => []), conflicts = ordered.map(() => []);
  for (let before = 0; before < ordered.length; before++) {
    for (let after = before + 1; after < ordered.length; after++) {
      const gap = starts[after] - ends[before];
      const sameProject = ordered[before].project_id && ordered[before].project_id === ordered[after].project_id;
      // Different projects need a full blank calendar date, including across
      // year separators. Adjacent nonoverlapping parts of one project may join.
      if (gap > 0 && (sameProject || gap >= 2)) following[before].push(after);
      else { conflicts[before].push(after); conflicts[after].push(before); }
    }
  }

  // Each lane is a chronological path in this transitive compatibility DAG.
  // Its minimum path cover has n - maximumMatching paths. First-fit cannot
  // guarantee this when same-project adjacency exempts the blank-date rule.
  const next = Array(ordered.length).fill(-1), previous = Array(ordered.length).fill(-1);
  for (let root = 0; root < ordered.length; root++) {
    const queue = [root], seen = new Set(queue), parent = Array(ordered.length).fill(-1);
    let free = -1;
    for (let head = 0; head < queue.length && free === -1; head++) {
      const before = queue[head];
      for (const after of following[before]) {
        if (parent[after] !== -1) continue;
        parent[after] = before;
        if (previous[after] === -1) { free = after; break; }
        if (!seen.has(previous[after])) { seen.add(previous[after]); queue.push(previous[after]); }
      }
    }
    // Reverse the alternating path without recursion or a call-stack limit.
    while (free !== -1) {
      const before = parent[free], displaced = next[before];
      next[before] = free; previous[free] = before; free = displaced;
    }
  }
  let laneCount = 0;
  for (let root = 0; root < ordered.length; root++) {
    if (previous[root] !== -1) continue;
    for (let index = root; index !== -1; index = next[index]) ordered[index].lane = laneCount;
    laneCount++;
  }

  const catalog = new Map(projects.map(project => [project.id ?? project.project_id, project]));
  const activeToday = new Set(days.filter(day => day.date === today).flatMap(day => (day.projects || []).map(project => project.project_id)));
  if (today) {
    dateNumber(today);
    for (const project of catalog.values()) if (project.last_active_day === today) activeToday.add(project.id ?? project.project_id);
    for (const segment of ordered) if (segment.last_active === today || segment.end === today) activeToday.add(segment.project_id);
  }
  const tier = segment => {
    if (!today) return 0;
    const standalone = isSingleDayStandaloneProject(catalog.get(segment.project_id) || {});
    return (standalone ? 2 : 0) + Number(!activeToday.has(segment.project_id));
  };
  const priority = ordered.map((_, index) => index).sort((a, b) =>
    tier(ordered[a]) - tier(ordered[b]) ||
    (ends[b] - starts[b]) - (ends[a] - starts[a]) || starts[b] - starts[a] ||
    String(ordered[a].project_id).localeCompare(String(ordered[b].project_id)) || ordered[a].id.localeCompare(ordered[b].id));
  const ranks = Array(ordered.length);
  priority.forEach((index, rank) => { ranks[index] = rank; });
  // Put the chain containing the strongest task first before local refinement.
  const laneOrder = [...new Set(priority.map(index => ordered[index].lane))];
  const renumber = new Map(laneOrder.map((lane, index) => [lane, index]));
  for (const segment of ordered) segment.lane = renumber.get(segment.lane);

  // Swap a whole connected component between two columns, preserving every
  // conflict and the exact minimum column count. Earlier priorities stay fixed.
  // Later swaps can open an earlier opportunity; repeat with a deterministic
  // bound to keep synchronous rendering responsive on dense loaded history.
  for (let pass = 0; pass < 8; pass++) {
    let changed = false;
    for (const index of priority) {
      const current = ordered[index].lane;
      if (current === 0) continue;
      const fixedLanes = new Set(conflicts[index].filter(neighbor => ranks[neighbor] < ranks[index])
        .map(neighbor => ordered[neighbor].lane));
      for (let target = 0; target < current; target++) {
        if (fixedLanes.has(target)) continue;
        const component = [index], seen = new Set(component);
        let blocked = false;
        for (let head = 0; head < component.length && !blocked; head++) {
          for (const neighbor of conflicts[component[head]]) {
            const lane = ordered[neighbor].lane;
            if ((lane !== current && lane !== target) || seen.has(neighbor)) continue;
            if (ranks[neighbor] < ranks[index]) { blocked = true; break; }
            seen.add(neighbor); component.push(neighbor);
          }
        }
        if (blocked) continue;
        for (const member of component) ordered[member].lane = ordered[member].lane === current ? target : current;
        changed = true;
        break;
      }
    }
    if (!changed) break;
  }
  return { segments: ordered, lanes: laneCount, laneCount };
}

export const TIMELINE_GEOMETRY = Object.freeze({
  normalCardHeight: 104, expandedCardHeight: 310, dayHeight: 156,
  trackWidth: 1.5, pointRadius: 8, chevronWidth: 10, chevronDepth: 3, chevronStroke: 1.4,
  boundaryChevronOffset: 8,
  // Keep endpoint outlines beyond the day while docking dots clear the boundary.
  endpointBoundaryOffset: 6,
  endpointStroke: 1.5, pauseStroke: 1.2, pauseDash: '4 5', pauseColor: '#b7b7b7',
});

// Cards cover their own shaft at one third of their width. Removing the side
// connector recovers room between lanes; the trailing space lets the last lane
// scroll clear of the floating navigation rail.
export function mainTimelineMetrics(viewportWidth, { narrow = false } = {}) {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) throw new TypeError('Timeline viewport width must be a positive finite number.');
  const gutter = narrow ? 60 : 96;
  const trailingGap = narrow ? 48 : 84;
  const laneGap = narrow ? 24 : 32;
  const bubbleWidth = narrow ? 180 : 224;
  return { gutter, trailingGap, laneGap, bubbleWidth, laneWidth: bubbleWidth + laneGap };
}

// All cells in a snake row share a shaft and date baseline. An expanded row
// reserves its tallest card's lower third before the date, so a 310px detail
// never runs into the next row. Each card covers the shaft at two thirds down.
export function snakeRowGeometry(row, { expanded = false } = {}) {
  const cardHeight = expanded ? TIMELINE_GEOMETRY.expandedCardHeight : TIMELINE_GEOMETRY.normalCardHeight;
  const trackY = row.y + row.height - cardHeight / 3 - 40;
  return { trackY, dateY: trackY + cardHeight / 3 + 14 };
}

function flowVector(direction) {
  if (direction === 'down') return { x: 0, y: 1 };
  if (direction === 'right') return { x: 1, y: 0 };
  if (direction === 'left') return { x: -1, y: 0 };
  throw new TypeError(`Invalid timeline direction: ${direction}`);
}

function finitePoint(point) {
  if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y)) throw new TypeError('A geometry point needs finite coordinates.');
}

function pointBounds(points, padding = 0) {
  return {
    left: Math.min(...points.map(point => point.x)) - padding,
    right: Math.max(...points.map(point => point.x)) + padding,
    top: Math.min(...points.map(point => point.y)) - padding,
    bottom: Math.max(...points.map(point => point.y)) + padding,
  };
}

// The V is centered on the shaft. Callers choose its center independently from
// the calendar boundary so a cut never appears to sit on that boundary.
export function chevronGeometry(x, y, direction = 'down') {
  finitePoint({ x, y });
  const flow = flowVector(direction);
  const side = { x: flow.y, y: -flow.x };
  const halfWidth = TIMELINE_GEOMETRY.chevronWidth / 2;
  const halfDepth = TIMELINE_GEOMETRY.chevronDepth / 2;
  const point = (across, along) => ({ x: x + side.x * across + flow.x * along, y: y + side.y * across + flow.y * along });
  const points = [point(-halfWidth, -halfDepth), point(0, halfDepth), point(halfWidth, -halfDepth)];
  return {
    d: `M ${points[0].x} ${points[0].y} L ${points[1].x} ${points[1].y} L ${points[2].x} ${points[2].y}`,
    points, center: { x, y }, direction, strokeWidth: TIMELINE_GEOMETRY.chevronStroke,
    bounds: pointBounds(points, TIMELINE_GEOMETRY.chevronStroke / 2),
  };
}

export function boundaryChevronGeometry(x, y, direction = 'down') {
  const flow = flowVector(direction), offset = TIMELINE_GEOMETRY.boundaryChevronOffset;
  return chevronGeometry(x + flow.x * offset, y + flow.y * offset, direction);
}

// entry/exit are the upstream/downstream OUTER painted perimeter used by the
// thin dashed pause connection. Pause triangles follow chronological flow:
// down in the main view and left/right along each snake cell. Their flat bases
// align with the broad shaft edge, while receivers retain the original square.
export function endpointGeometry(kind, x, y, direction = 'down') {
  finitePoint({ x, y });
  const flow = flowVector(direction);
  const side = { x: flow.y, y: -flow.x };
  const halfStroke = TIMELINE_GEOMETRY.endpointStroke / 2;
  let tag, attributes, points, entryDistance, exitDistance;
  if (kind === 'pause') {
    const point = (across, along) => ({ x: x + side.x * across + flow.x * along, y: y + side.y * across + flow.y * along });
    points = [point(-5, -4), point(5, -4), point(0, 5)];
    tag = 'polygon';
    attributes = { points: points.map(point => `${point.x},${point.y}`).join(' '), 'stroke-linejoin': 'round' };
    entryDistance = 4 + halfStroke;
    exitDistance = 5 + halfStroke;
  } else if (kind === 'resume') {
    tag = 'rect';
    attributes = { x: x - 4.5, y: y - 4.5, width: 9, height: 9, 'stroke-linejoin': 'round' };
    points = [{ x: x - 4.5, y: y - 4.5 }, { x: x + 4.5, y: y + 4.5 }];
    entryDistance = exitDistance = 4.5 + halfStroke;
  } else if (kind === 'start' || kind === 'stop') {
    tag = 'circle';
    attributes = { cx: x, cy: y, r: 5 };
    points = [{ x: x - 5, y: y - 5 }, { x: x + 5, y: y + 5 }];
    entryDistance = exitDistance = 5 + halfStroke;
  } else throw new TypeError(`Invalid timeline endpoint: ${kind}`);
  const trackDistance = kind === 'pause' ? -4 : 0;
  const trackJoin = { x: x + flow.x * trackDistance, y: y + flow.y * trackDistance };
  const bounds = pointBounds(points, halfStroke);
  return {
    tag, attributes, direction, strokeWidth: TIMELINE_GEOMETRY.endpointStroke,
    entry: { x: x - flow.x * entryDistance, y: y - flow.y * entryDistance },
    exit: { x: x + flow.x * exitDistance, y: y + flow.y * exitDistance },
    trackEntry: { ...trackJoin }, trackExit: { ...trackJoin },
    bounds,
  };
}

// Adjacent snake rows bend at the side reached by their chronological flow.
// A pause uses the same route, but is a gray dashed arrow into the resume marker.
export function snakeConnectorGeometry(from, to, { stageWidth, pause = false, rowTracks = [] } = {}) {
  finitePoint(from);
  finitePoint(to);
  const direction = from.direction || 'right';
  if (direction !== 'right' && direction !== 'left') throw new TypeError('Snake connectors need a horizontal direction.');
  const strokeWidth = pause ? TIMELINE_GEOMETRY.pauseStroke : TIMELINE_GEOMETRY.trackWidth;
  const sameRow = Number.isInteger(from.row) && Number.isInteger(to.row) ? from.row === to.row : from.y === to.y;
  let d, controls = [from, to], sections = [];
  if (sameRow) {
    d = `M ${from.x} ${from.y} L ${to.x} ${to.y}`;
  } else {
    if (!Number.isFinite(stageWidth) || stageWidth <= TIMELINE_GEOMETRY.trackWidth * 2) throw new TypeError('A snake turn needs a valid stage width.');
    const inset = TIMELINE_GEOMETRY.trackWidth / 2 + 4;
    let point = from, flow = direction;
    d = `M ${from.x} ${from.y}`;
    const rows = Number.isInteger(from.row) && Number.isInteger(to.row) && to.row > from.row + 1
      ? rowTracks.slice(from.row + 1, to.row).map((y, index) => ({ y, row: from.row + index + 1 })) : [];
    for (const target of [...rows, to]) {
      finitePoint({ x: to.x, y: target.y });
      const bend = flow === 'right' ? stageWidth - inset : inset;
      const end = target === to ? to : { x: flow === 'right' ? stageWidth - 28 : 28, y: target.y };
      const first = { x: bend, y: point.y }, second = { x: bend, y: end.y };
      sections.push({ from: point, first, second, to: end });
      controls.push(point, first, second, end);
      d += ` C ${first.x} ${first.y} ${second.x} ${second.y} ${end.x} ${end.y}`;
      flow = flow === 'right' ? 'left' : 'right';
      point = end;
      if (target !== to) {
        point = { x: flow === 'right' ? stageWidth - 28 : 28, y: end.y };
        controls.push(point);
        d += ` L ${point.x} ${point.y}`;
      }
    }
  }
  return {
    d, strokeWidth, dasharray: pause ? TIMELINE_GEOMETRY.pauseDash : null,
    color: pause ? TIMELINE_GEOMETRY.pauseColor : null, arrowEnd: pause,
    bounds: pointBounds(controls, strokeWidth / 2), sections,
  };
}

// A turn's center is sampled on its actual Bézier curve, just below the next
// row's date boundary. Its V rotates with the tangent instead of drifting off
// a narrow curved shaft when rows have different expanded heights.
export function snakeBoundaryChevronGeometry(route, boundaryY) {
  const targetY = boundaryY + TIMELINE_GEOMETRY.boundaryChevronOffset;
  const section = route.sections?.find(part => targetY >= part.from.y && targetY <= part.to.y);
  if (!section) throw new RangeError('The snake boundary must cross a connector turn.');
  const { from, first, second, to } = section;
  const at = (key, amount) => (1 - amount) ** 3 * from[key] + 3 * (1 - amount) ** 2 * amount * first[key] + 3 * (1 - amount) * amount ** 2 * second[key] + amount ** 3 * to[key];
  let low = 0, high = 1;
  for (let step = 0; step < 48; step++) {
    const middle = (low + high) / 2;
    if (at('y', middle) < targetY) low = middle; else high = middle;
  }
  const amount = (low + high) / 2, x = at('x', amount), y = at('y', amount);
  const derivative = key => 3 * (1 - amount) ** 2 * (first[key] - from[key]) + 6 * (1 - amount) * amount * (second[key] - first[key]) + 3 * amount ** 2 * (to[key] - second[key]);
  return { ...chevronGeometry(x, y), rotation: -Math.atan2(derivative('x'), derivative('y')) * 180 / Math.PI };
}

// A 104px collapsed card leaves 52px (half a card) between adjacent days.
export function buildDateRows({ start, end, days = [], dayHeight = TIMELINE_GEOMETRY.dayHeight, expandedDate = null, expandedHeight = 360, yearHeight = dayHeight / 2, topPadding = 0, bottomPadding = 0 } = {}) {
  for (const height of [dayHeight, expandedHeight, yearHeight]) if (!Number.isFinite(height) || height <= 0) throw new TypeError('Row height must be positive.');
  for (const padding of [topPadding, bottomPadding]) if (!Number.isFinite(padding) || padding < 0) throw new TypeError('Edge padding must be nonnegative.');
  const rows = [];
  const byDate = new Map();
  let y = topPadding;
  let previousYear = null;
  const dates = datesBetween(start, end);
  // Only loaded, explicitly empty days may fold. Search and unloaded dates
  // must never turn existing work into an empty interval.
  const empty = new Set(days.filter(day => Array.isArray(day.projects) && !day.projects.length).map(day => day.date));
  for (let index = 0; index < dates.length; index++) {
    const date = dates[index];
    const year = Number(date.slice(0, 4));
    if (previousYear !== null && year !== previousYear) {
      rows.push({ type: 'year', year, date, y, top: y, height: yearHeight, bottom: y + yearHeight });
      y += yearHeight;
    }
    let last = index;
    if (empty.has(date)) while (last + 1 < dates.length && empty.has(dates[last + 1])) last++;
    const folded = last > index;
    const height = !folded && date === expandedDate ? Math.max(dayHeight, expandedHeight) : dayHeight;
    const row = { type: folded ? 'gap' : 'day', date, year, y, top: y, height, bottom: y + height, ...(folded ? { endDate: dates[last], dayCount: last - index + 1 } : {}) };
    rows.push(row);
    if (folded) {
      for (let part = index; part <= last; part++) {
        const top = y + height * (part - index) / row.dayCount;
        const bottom = y + height * (part - index + 1) / row.dayCount;
        byDate.set(dates[part], { type: 'day', date: dates[part], year: Number(dates[part].slice(0, 4)), y: top, top, height: bottom - top, bottom });
      }
    } else byDate.set(date, row);
    y += height;
    previousYear = Number(dates[last].slice(0, 4));
    index = last;
  }
  return { rows, byDate, totalHeight: y + bottomPadding, initialYear: Number(start.slice(0, 4)), dayHeight };
}

export function dayAnchor(row, fraction = 0.5) {
  const supplied = typeof fraction === 'object' && fraction !== null ? fraction.fraction : fraction;
  const clamped = Number.isFinite(supplied) ? Math.min(1, Math.max(0, supplied)) : 0.5;
  // Preserve the time mean everywhere except the few pixels needed for the
  // complete dot to clear the painted boundary V (including a one-pixel gap).
  const inset = Math.min(row.height / 2, TIMELINE_GEOMETRY.pointRadius + TIMELINE_GEOMETRY.chevronDepth / 2 + TIMELINE_GEOMETRY.chevronStroke / 2 + 1);
  return row.y + Math.min(row.height - inset, Math.max(inset, row.height * clamped));
}

// The work-time anchor moves along the day while every collapsed bubble in the
// same date stays aligned. Expanding one bubble keeps the other cards centered
// in the shared taller row without changing their normal size.
export function bubbleRowGeometry(row, fraction = 0.5, { expanded = false } = {}) {
  const height = expanded ? TIMELINE_GEOMETRY.expandedCardHeight : TIMELINE_GEOMETRY.normalCardHeight;
  return { anchorY: dayAnchor(row, fraction), y: row.y + (row.height - height) / 2, height };
}

// Preserve a calendar position, including the intra-day fraction, when expanding
// a bubble changes row heights. A year separator itself remains a year anchor.
export function dateAtOffset(layout, offset) {
  if (!layout.rows.length) return null;
  const y = Math.min(Math.max(Number.isFinite(offset) ? offset : 0, 0), Math.max(0, layout.totalHeight - Number.EPSILON));
  let row = layout.rows.find(candidate => y < candidate.bottom) || layout.rows.at(-1);
  if (row.type === 'gap') {
    const part = Math.min(row.dayCount - 1, Math.max(0, Math.floor((y - row.y) / row.height * row.dayCount)));
    row = layout.byDate.get(addDays(row.date, part));
  }
  return { type: row.type, date: row.date, fraction: Math.min(1, Math.max(0, (y - row.y) / row.height)) };
}

export function offsetForDate(layout, anchor) {
  if (!anchor) return 0;
  const row = anchor.type === 'year' ? layout.rows.find(candidate => candidate.type === 'year' && candidate.date === anchor.date) : layout.byDate.get(anchor.date);
  if (!row) return anchor.date < layout.rows[0]?.date ? 0 : layout.totalHeight;
  const fraction = Number.isFinite(anchor.fraction) ? Math.min(1, Math.max(0, anchor.fraction)) : 0.5;
  return row.y + row.height * fraction;
}

export function buildSnakeCells(days = [], segments = [], { columns = 4, projectId } = {}) {
  if (!Number.isInteger(columns) || columns < 1) throw new TypeError('Snake columns must be a positive integer.');
  const ordered = [...segments].sort((a, b) => a.start.localeCompare(b.start) || a.id.localeCompare(b.id));
  const id = projectId || ordered[0]?.project_id;
  const dayProjects = new Map(days.map(day => [day.date, day.project || day.projects?.find(project => !id || project.project_id === id) || null]));
  const cells = [];
  let lastDate = null;
  let lastYear = null;
  const yearsBefore = date => {
    const year = Number(date.slice(0, 4));
    if (lastYear !== null) for (let next = lastYear + 1; next <= year; next++) cells.push({ type: 'year', year: next, date: `${next}-01-01` });
    lastYear = year;
  };
  for (const segment of ordered) {
    dateNumber(segment.start);
    dateNumber(segment.end);
    if (lastDate !== null && dayDistance(lastDate, segment.start) > 1) {
      // A true pause occupies one cell irrespective of the number of absent days.
      cells.push({ type: 'pause', date: addDays(segment.start, -1), from: addDays(lastDate, 1), to: addDays(segment.start, -1), previous_date: lastDate, next_date: segment.start, segment_id: segment.id });
    }
    for (const date of datesBetween(segment.start, segment.end)) {
      yearsBefore(date);
      cells.push({
        type: 'day', date, project: dayProjects.get(date) || null, segment_id: segment.id, segment,
        start_kind: date === segment.start ? segment.start_kind : null,
        end_kind: date === segment.end ? segment.end_kind : null,
      });
      lastDate = date;
    }
  }
  const rows = [];
  cells.forEach((cell, index) => {
    const row = Math.floor(index / columns);
    const logicalColumn = index % columns;
    const direction = row % 2 === 0 ? 'right' : 'left';
    Object.assign(cell, { index, row, logicalColumn, column: direction === 'right' ? logicalColumn : columns - 1 - logicalColumn, direction });
    if (!rows[row]) rows[row] = { index: row, direction, cells: [] };
    rows[row].cells.push(cell);
  });
  return { cells, rows, columns, initialYear: ordered.length ? Number(ordered[0].start.slice(0, 4)) : null };
}
