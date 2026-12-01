import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addDays, dayDistance, datesBetween, diaryDate, windowAround, extendProjectColors,
  assignSegmentLanes, buildDateRows, dayAnchor, bubbleRowGeometry, dateAtOffset, offsetForDate, buildSnakeCells,
  PROJECT_NEUTRAL_COLOR, TIMELINE_GEOMETRY, mainTimelineMetrics, snakeRowGeometry, chevronGeometry, boundaryChevronGeometry, snakeBoundaryChevronGeometry, endpointGeometry, snakeConnectorGeometry,
} from '../web/timeline-model.js';

const segment = (id, projectId, start, end, extra = {}) => ({ id, project_id: projectId, start, end, start_kind: 'start', end_kind: 'stop', ...extra });

test('empty runs fold to one row while every calendar date remains navigable', () => {
  const days = datesBetween('2026-10-01', '2026-10-08').map(date => ({ date, projects: ['2026-10-01','2026-10-03','2026-10-08'].includes(date) ? [{ project_id: 'a' }] : [] }));
  const layout = buildDateRows({ start: days[0].date, end: days.at(-1).date, days });
  assert.deepEqual(layout.rows.map(row => [row.type, row.date, row.endDate]), [
    ['day','2026-10-01',undefined], ['day','2026-10-02',undefined], ['day','2026-10-03',undefined],
    ['gap','2026-10-04','2026-10-07'], ['day','2026-10-08',undefined],
  ]);
  assert.equal(layout.totalHeight, 5 * TIMELINE_GEOMETRY.dayHeight);
  for (const day of days) for (const fraction of [.1,.5,.9]) {
    const anchor = { type: 'day', date: day.date, fraction };
    const restored = dateAtOffset(layout, offsetForDate(layout, anchor));
    assert.equal(restored.date, anchor.date);
    assert.ok(Math.abs(restored.fraction - fraction) < 1e-10);
  }
});

test('two-day and year-crossing empty runs fold, but unknown dates stay separate', () => {
  for (const [start,end] of [['2026-10-01','2026-10-02'],['2026-12-30','2027-01-02'],['2024-02-28','2024-03-01']]) {
    const days = datesBetween(start,end).map(date=>({date,projects:[]}));
    const layout = buildDateRows({start,end,days});
    assert.equal(layout.rows.length,1);
    assert.equal(layout.rows[0].endDate,end);
    assert.equal(layout.byDate.size,days.length);
  }
  const layout = buildDateRows({start:'2026-10-01',end:'2026-10-04',days:[{date:'2026-10-01',projects:[]},{date:'2026-10-03',projects:[]},{date:'2026-10-04',projects:[]}]});
  assert.deepEqual(layout.rows.map(row=>row.type),['day','day','gap']);
});

test('compact desktop metrics fit four full cards while reserving the floating navigation rail', () => {
  for (const viewportWidth of [1172, 1200, 1280]) {
    const metrics = mainTimelineMetrics(viewportWidth);
    assert.equal(metrics.gutter, 96);
    assert.equal(metrics.trailingGap, 84);
    assert.equal(metrics.laneGap, 32);
    assert.equal(metrics.laneWidth, metrics.bubbleWidth + metrics.laneGap);
    assert.equal(metrics.bubbleWidth, 224);
    const rightEdge = metrics.gutter + 3 * metrics.laneWidth + metrics.bubbleWidth;
    assert.ok(rightEdge + metrics.trailingGap <= viewportWidth);
  }
  assert.equal(mainTimelineMetrics(944).bubbleWidth, 224, 'smaller panes scroll rather than shrink readable cards');
  assert.equal(mainTimelineMetrics(1200).bubbleWidth, 224);
  assert.equal(mainTimelineMetrics(1280).bubbleWidth, 224);
});

test('compact metrics preserve narrow cards and permit horizontal scrolling on small desktop panes', () => {
  const narrow = mainTimelineMetrics(390, { narrow: true });
  assert.deepEqual(narrow, { gutter: 60, trailingGap: 48, laneGap: 24, bubbleWidth: 180, laneWidth: 204 });
  assert.equal(mainTimelineMetrics(1280, { narrow: true }).bubbleWidth, 180);
  const small = mainTimelineMetrics(300);
  assert.equal(small.bubbleWidth, 224);
  assert.equal(small.laneWidth, 256);
  assert.ok(small.gutter + 4 * small.laneWidth - 12 + small.trailingGap > 300);
});

test('snake rows reserve the lower third of every card and a clear date baseline', () => {
  for (const [height, expanded] of [[200, false], [410, true]]) {
    const row = { y: 200, height };
    const geometry = snakeRowGeometry(row, { expanded });
    const tallest = expanded ? 310 : 104;
    const top = geometry.trackY - tallest * 2 / 3;
    const bottom = top + tallest;
    assert.ok(top >= row.y + 40, 'the card clears the previous row');
    assert.equal(geometry.dateY - bottom, 14);
    assert.equal(geometry.dateY, row.y + height - 26);
    assert.ok(geometry.dateY + 16 < row.y + height, 'the date clears the next row');
    for (const cardHeight of expanded ? [104, 310] : [104]) {
      const cardTop = geometry.trackY - cardHeight * 2 / 3;
      assert.ok(Math.abs((geometry.trackY - cardTop) / cardHeight - 2 / 3) < 1e-12);
    }
  }
});

test('compact metrics reject invalid viewport widths', () => {
  for (const value of [0, -1, NaN, Infinity, -Infinity, undefined, null, '944']) {
    assert.throws(() => mainTimelineMetrics(value), /positive finite number/);
  }
});

test('calendar dates cross leap days and years without using the host timezone', () => {
  assert.equal(addDays('2024-02-28', 1), '2024-02-29');
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2027-01-01', -1), '2026-12-31');
  assert.equal(dayDistance('2024-02-28', '2024-03-01'), 2);
  assert.deepEqual(datesBetween('2026-12-31', '2027-01-02'), ['2026-12-31', '2027-01-01', '2027-01-02']);
  assert.throws(() => addDays('2026-02-29', 1), /Invalid diary date/);
});

test('04:00 Shanghai boundary includes the early morning in the preceding diary day', () => {
  assert.equal(diaryDate('2026-10-10T19:59:59.999Z', 'Asia/Shanghai'), '2026-10-10');
  assert.equal(diaryDate('2026-10-10T20:00:00.000Z', 'Asia/Shanghai'), '2026-10-11');
  assert.equal(diaryDate('2026-12-31T17:20:00.000Z', 'Asia/Shanghai'), '2026-12-31');
  // New York has already entered daylight saving time; the rule is wall time.
  assert.equal(diaryDate('2026-03-08T07:30:00Z', 'America/New_York'), '2026-03-07');
  assert.equal(diaryDate('2026-03-08T08:00:00Z', 'America/New_York'), '2026-03-08');
});

test('31-day windows look backward at the latest day and stay centered in history', () => {
  const bounds = { firstDate: '2026-01-01', lastDate: '2026-10-11' };
  const latest = windowAround('2026-10-11', bounds);
  assert.equal(latest.start, '2026-09-11');
  assert.equal(latest.end, '2026-10-11');
  assert.equal(latest.dates.length, 31);
  const middle = windowAround('2026-06-12', bounds);
  assert.equal(middle.start, '2026-05-28');
  assert.equal(middle.end, '2026-06-27');
  const first = windowAround('2025-12-29', bounds);
  assert.equal(first.start, '2026-01-01');
  assert.equal(first.end, '2026-01-31');
  const brief = windowAround('2026-10-11', { firstDate: '2026-10-05', lastDate: '2026-10-11' });
  assert.equal(brief.dates.length, 7);
});

test('session color registry only grows and retains colors across noncontiguous jumps', () => {
  const initial = extendProjectColors(new Map(), [{ id: 'recent' }, { id: 'shared' }]);
  const jumped = extendProjectColors(initial, [{ id: 'old' }, { id: 'shared' }]);
  assert.equal(jumped.get('shared'), initial.get('shared'));
  assert.equal(jumped.get('recent'), initial.get('recent'));
  assert.equal(initial.has('old'), false);
  assert.equal(jumped.size, 3);
  assert.deepEqual(extendProjectColors(jumped, []), jumped);
  const many = extendProjectColors(jumped, Array.from({ length: 100 }, (_, index) => `project-${index}`));
  assert.equal(new Set(many.values()).size, many.size);
});

test('native projects keep independent colors while external placeholders do not spend the palette', () => {
  const projects = [
    { id: 'topic-outside-conversation', kind: 'external', codex_project_id: null },
    { id: 'projection', kind: 'external', codex_project_id: null },
    { id: 'unknown', kind: 'unknown', codex_project_id: null },
    { id: 'directory-a', kind: 'codex_project', codex_project_id: 'native-a' },
    { id: 'directory-b', kind: 'codex_project', codex_project_id: 'native-b' },
    { id: 'fallback', kind: 'codex_project', membership_status: 'unknown', codex_project_id: null },
  ];
  const colors = extendProjectColors(new Map(), projects);
  const baseline = extendProjectColors(new Map(), projects.slice(3));
  for (const project of projects.slice(0, 3)) assert.equal(colors.get(project.id), PROJECT_NEUTRAL_COLOR);
  for (const project of projects.slice(3)) assert.equal(colors.get(project.id), baseline.get(project.id));
  assert.equal(new Set(projects.slice(3).map(project => colors.get(project.id))).size, 3);
  const jumped = extendProjectColors(colors, [
    { id: 'moved-directory-a', kind: 'codex_project', codex_project_id: 'native-a' },
    { id: 'topic-outside-older', kind: 'external' },
    { id: 'directory-c', kind: 'codex_project', codex_project_id: 'native-c' },
  ]);
  assert.equal(jumped.get('moved-directory-a'), colors.get('directory-a'));
  assert.equal(jumped.get('directory-a'), colors.get('directory-a'));
  assert.equal(colors.has('moved-directory-a'), false);
  assert.equal(jumped.identityColors.size, 4);
  assert.equal(colors.identityColors.size, 3);
  const direct = extendProjectColors(baseline, [{ id: 'directory-c', kind: 'codex_project', codex_project_id: 'native-c' }]);
  assert.equal(jumped.get('directory-c'), direct.get('directory-c'));
});

test('late native membership preserves a directory color and aliases reuse it on a later visit', () => {
  const fallback = extendProjectColors(new Map(), [{ id: 'directory', kind: 'codex_project' }]);
  const native = extendProjectColors(fallback, [{ id: 'directory', kind: 'codex_project', codex_project_id: 'uuid' }]);
  const alias = extendProjectColors(native, [{ id: 'renamed', kind: 'codex_project', codex_project_id: 'uuid' }]);
  assert.equal(native.get('directory'), fallback.get('directory'));
  assert.equal(alias.get('renamed'), fallback.get('directory'));
  assert.equal(native.identityColors.size, 1);
  assert.equal(alias.identityColors.size, 1);
  assert.equal(fallback.identityColors.has('native:uuid'), false);
  assert.equal(extendProjectColors(new Map(), ['topic-outside-old']).get('topic-outside-old'), PROJECT_NEUTRAL_COLOR);
});

test('nonoverlapping segments reuse released lanes instead of owning a permanent project column', () => {
  const input = [
    segment('a-1', 'a', '2026-10-01', '2026-10-03', { end_kind: 'pause' }),
    segment('b-1', 'b', '2026-10-02', '2026-10-04'),
    segment('c-1', 'c', '2026-10-05', '2026-10-05'),
    segment('a-2', 'a', '2026-10-06', '2026-10-08', { start_kind: 'resume' }),
  ];
  const layout = assignSegmentLanes(input);
  assert.deepEqual(layout.segments.map(value => [value.id, value.lane]), [['a-1', 1], ['b-1', 0], ['c-1', 1], ['a-2', 0]]);
  assert.equal(layout.lanes, 2);
  assert.equal(input[0].lane, undefined);
  assert.equal(layout.segments[0].end_kind, 'pause');
  assert.equal(layout.segments[3].start_kind, 'resume');
});

test('a longer historical task stays left ahead of a shorter newer task', () => {
  const existing = segment('seen', 'b', '2026-10-04', '2026-10-09');
  const moved = assignSegmentLanes([
    segment('new', 'a', '2026-10-01', '2026-10-07'), existing,
    segment('after', 'c', '2026-10-10', '2026-10-11'),
  ]);
  assert.equal(moved.segments.find(value => value.id === 'seen').lane, 1);
  assert.equal(moved.segments.find(value => value.id === 'new').lane, 0);
  assert.equal(moved.segments.find(value => value.id === 'after').lane, 0);
  assert.equal(assignSegmentLanes([existing]).segments[0].lane, 0);
});

test('lane reuse leaves one entire calendar day blank even across a half-day year separator', () => {
  const adjacent = assignSegmentLanes([
    segment('december', 'a', '2026-12-31', '2026-12-31'),
    segment('january', 'b', '2027-01-01', '2027-01-01'),
  ]);
  assert.equal(adjacent.laneCount, 2);
  assert.notEqual(adjacent.segments[0].lane, adjacent.segments[1].lane);
  const blankDay = assignSegmentLanes([
    segment('december', 'a', '2026-12-30', '2026-12-30'),
    segment('january', 'b', '2027-01-01', '2027-01-01'),
  ]);
  assert.equal(blankDay.laneCount, 1);
  const rows = buildDateRows({ start: '2026-12-30', end: '2027-01-01' });
  assert.equal(rows.byDate.get('2026-12-31').height, 156);
  assert.equal(rows.rows.find(row => row.type === 'year').height, 78);
});

test('full intervals govern conflicts even when their drawing is clipped to a window', () => {
  const next = assignSegmentLanes([
    segment('seen', 'p', '2026-09-01', '2026-10-05', { display_start: '2026-10-01', display_end: '2026-10-05' }),
    segment('overlap', 'q', '2026-09-02', '2026-09-03'),
    segment('adjacent', 'r', '2026-10-06', '2026-10-06'),
    segment('released', 's', '2026-10-07', '2026-10-07'),
  ]);
  assert.equal(next.segments.find(value => value.id === 'overlap').lane, 1);
  assert.equal(next.segments.find(value => value.id === 'adjacent').lane, 1);
  assert.equal(next.segments.find(value => value.id === 'released').lane, 0);
  assert.equal(next.segments.find(value => value.id === 'seen').start, '2026-09-01');
  const returnVisit = assignSegmentLanes([segment('seen', 'p', '2026-09-01', '2026-10-05')]);
  assert.equal(returnVisit.segments[0].lane, 0);
  assert.equal(returnVisit.segments.length, 1);
});

test('refreshed and empty windows cannot retain ghost columns', () => {
  const refreshed = assignSegmentLanes([
    segment('new-start', 'p', '2026-09-29', '2026-10-03'),
    segment('other', 'q', '2026-10-05', '2026-10-06'),
  ]);
  assert.equal(refreshed.segments[0].lane, 0);
  assert.equal(refreshed.segments[1].lane, 0);
  const empty = assignSegmentLanes([]);
  assert.equal(empty.segments.length, 0);
  assert.equal(empty.laneCount, 0);
});

test('range-edge padding preserves date spacing and calendar offsets', () => {
  const layout=buildDateRows({start:'2026-12-31',end:'2027-01-01',topPadding:16,bottomPadding:16});
  assert.equal(layout.byDate.get('2026-12-31').y,16);
  assert.equal(layout.byDate.get('2027-01-01').y,16+156+78);
  assert.equal(layout.totalHeight,32+2*156+78);
  assert.equal(dateAtOffset(layout,0).fraction,0);
  assert.equal(dateAtOffset(layout,layout.totalHeight).fraction,1);
  assert.equal(offsetForDate(layout,{date:'2027-01-01',fraction:.5}),16+156+78+78);
  assert.throws(()=>buildDateRows({start:'2026-10-01',end:'2026-10-02',topPadding:-1}),/Edge padding/);
});

test('year separators use half a day and an expanded day pushes later dates down', () => {
  const base = buildDateRows({ start: '2026-12-30', end: '2027-01-02' });
  const expanded = buildDateRows({ start: '2026-12-30', end: '2027-01-02', expandedDate: '2026-12-31' });
  assert.equal(base.initialYear, 2026);
  assert.deepEqual(base.rows.map(row => [row.type, row.y, row.height]), [
    ['day', 0, 156], ['day', 156, 156], ['year', 312, 78], ['day', 390, 156], ['day', 546, 156],
  ]);
  assert.equal(expanded.byDate.get('2026-12-31').height, 360);
  assert.equal(expanded.byDate.get('2027-01-01').y - base.byDate.get('2027-01-01').y, 204);
  assert.equal(expanded.totalHeight - base.totalHeight, 204);
  const row = expanded.byDate.get('2026-12-31');
  assert.equal(dayAnchor(row, -1), row.y + 11.2);
  assert.equal(dayAnchor(row, { fraction: 3 }), row.bottom - 11.2);
  assert.equal(dayAnchor(row, null), row.y + 180);
});

test('scroll restoration preserves date and intra-day position after bubble expansion', () => {
  const base = buildDateRows({ start: '2026-12-30', end: '2027-01-02' });
  const expanded = buildDateRows({ start: '2026-12-30', end: '2027-01-02', expandedDate: '2026-12-31' });
  const anchor = dateAtOffset(base, 585);
  assert.deepEqual(anchor, { type: 'day', date: '2027-01-02', fraction: 0.25 });
  assert.equal(offsetForDate(expanded, anchor), 789);
  assert.deepEqual(dateAtOffset(expanded, 789), anchor);
  const yearAnchor = dateAtOffset(base, 351);
  assert.deepEqual(yearAnchor, { type: 'year', date: '2027-01-01', fraction: 0.5 });
  assert.equal(offsetForDate(expanded, yearAnchor), 555);
});

test('compact main date rows leave half a normal card between consecutive days', () => {
  const layout = buildDateRows({ start: '2026-09-11', end: '2026-10-11' });
  assert.equal(layout.byDate.size, 31);
  assert.equal(layout.dayHeight, 156);
  assert.equal(layout.totalHeight, 4836);
  const cards = layout.rows.map(row => bubbleRowGeometry(row));
  for (let index = 1; index < cards.length; index++) {
    assert.equal(cards[index].height, 104);
    assert.equal(cards[index].y - (cards[index - 1].y + cards[index - 1].height), 52);
  }
  const expanded = buildDateRows({ start: '2026-10-09', end: '2026-10-11', expandedDate: '2026-10-10', expandedHeight: 360 });
  const before = bubbleRowGeometry(expanded.byDate.get('2026-10-09'));
  const detail = bubbleRowGeometry(expanded.byDate.get('2026-10-10'), .5, { expanded: true });
  const after = bubbleRowGeometry(expanded.byDate.get('2026-10-11'));
  assert.equal(detail.height, 310);
  assert.equal(detail.y - (before.y + before.height), 51);
  assert.equal(after.y - (detail.y + detail.height), 51);
});

test('snake history retains one blank day, compresses a true pause, and inserts a year cell', () => {
  const projects = date => ({ date, projects: [{ project_id: 'a', brief: date }] });
  const history = [projects('2026-12-29'), projects('2026-12-31'), projects('2027-01-03')];
  const segments = [
    segment('first', 'a', '2026-12-29', '2026-12-31', { end_kind: 'pause', next: { date: '2027-01-03', segment_id: 'next' } }),
    segment('next', 'a', '2027-01-03', '2027-01-04', { start_kind: 'resume', end_kind: 'open', open: true }),
  ];
  const snake = buildSnakeCells(history, segments, { columns: 4 });
  assert.equal(snake.initialYear, 2026);
  assert.deepEqual(snake.cells.map(cell => [cell.type, cell.date]), [
    ['day', '2026-12-29'], ['day', '2026-12-30'], ['day', '2026-12-31'], ['pause', '2027-01-02'],
    ['year', '2027-01-01'], ['day', '2027-01-03'], ['day', '2027-01-04'],
  ]);
  assert.equal(snake.cells[1].project, null);
  assert.equal(snake.cells[2].end_kind, 'pause');
  assert.equal(snake.cells[5].start_kind, 'resume');
  assert.equal(snake.cells[6].end_kind, 'open');
  assert.equal(snake.cells[3].from, '2027-01-01');
  assert.equal(snake.cells[3].to, '2027-01-02');
  assert.equal(snake.cells[3].next_date, '2027-01-03');
  assert.equal(snake.cells[5].project.brief, '2027-01-03');
  assert.deepEqual(snake.cells.map(cell => [cell.row, cell.column, cell.direction]), [
    [0, 0, 'right'], [0, 1, 'right'], [0, 2, 'right'], [0, 3, 'right'],
    [1, 3, 'left'], [1, 2, 'left'], [1, 1, 'left'],
  ]);
});

test('empty history has no cells and long pauses occupy one cell', () => {
  assert.deepEqual(buildSnakeCells().cells, []);
  const snake = buildSnakeCells([], [
    segment('before', 'p', '2024-12-31', '2024-12-31'),
    segment('after', 'p', '2026-03-10', '2026-03-10'),
  ]);
  assert.equal(snake.cells.filter(cell => cell.type === 'pause').length, 1);
  assert.deepEqual(snake.cells.filter(cell => cell.type === 'year').map(cell => cell.year), [2025, 2026]);
  assert.equal(snake.cells.filter(cell => cell.type === 'day').length, 2);
});

test('fine chevrons are centered on the shaft and point with chronological flow', () => {
  const vectors = { down: { x: 0, y: 1 }, right: { x: 1, y: 0 }, left: { x: -1, y: 0 } };
  for (const [direction, flow] of Object.entries(vectors)) {
    const geometry = chevronGeometry(60, 80, direction);
    const [first, tip, last] = geometry.points;
    const base = { x: (first.x + last.x) / 2, y: (first.y + last.y) / 2 };
    assert.equal((tip.x - base.x) * flow.x + (tip.y - base.y) * flow.y, 3);
    assert.equal((first.x + last.x) / 2, 60 - flow.x * 1.5);
    assert.equal((first.y + last.y) / 2, 80 - flow.y * 1.5);
    const across = direction === 'down' ? [geometry.bounds.left - 60, geometry.bounds.right - 60] : [geometry.bounds.top - 80, geometry.bounds.bottom - 80];
    assert.ok(across[0] < -TIMELINE_GEOMETRY.trackWidth / 2);
    assert.ok(across[1] > TIMELINE_GEOMETRY.trackWidth / 2);
    assert.ok(Math.abs(across[1] - across[0] - 11.4) < 1e-10);
    assert.equal(geometry.strokeWidth, 1.4);
  }
  assert.throws(() => chevronGeometry(0, 0, 'up'), /Invalid timeline direction/);
});

test('daily chevrons sit eight pixels after date boundaries and remain centered on the track', () => {
  for (const [direction, flow] of Object.entries({ down: { x: 0, y: 1 }, right: { x: 1, y: 0 }, left: { x: -1, y: 0 } })) {
    const mark = boundaryChevronGeometry(60, 80, direction);
    assert.deepEqual(mark.center, { x: 60 + 8 * flow.x, y: 80 + 8 * flow.y });
    const across = point => (point.x - 60) * flow.y - (point.y - 80) * flow.x;
    assert.equal(across(mark.center), 0);
    for (const point of mark.points) {
      const afterBoundary = (point.x - 60) * flow.x + (point.y - 80) * flow.y;
      assert.ok(afterBoundary - mark.strokeWidth / 2 > 0, 'the complete painted V clears the date boundary');
    }
  }
  const layout = buildDateRows({ start: '2026-12-31', end: '2027-01-01' });
  const nextDay = layout.byDate.get('2027-01-01');
  assert.equal(boundaryChevronGeometry(60, nextDay.y).center.y, nextDay.y + 8, 'a year separator does not move the arrow into the year label');
});

test('snake turn arrows follow the actual curve and tangent below the next row boundary', () => {
  for (const direction of ['right', 'left']) for (const expanded of [false, true]) {
    const rowHeight = expanded ? 410 : 200;
    const fromY = snakeRowGeometry({ y: 0, height: rowHeight }, { expanded }).trackY;
    const toY = snakeRowGeometry({ y: rowHeight, height: 200 }).trackY;
    const route = snakeConnectorGeometry({ x: direction === 'right' ? 480 : 40, y: fromY, row: 0, direction }, { x: direction === 'right' ? 470 : 50, y: toY, row: 1 }, { stageWidth: 536 });
    const mark = snakeBoundaryChevronGeometry(route, rowHeight);
    assert.ok(Math.abs(mark.center.y - (rowHeight + 8)) < 1e-9);
    const part = route.sections[0];
    const yFraction = (mark.center.y - fromY) / (toY - fromY);
    let low = 0, high = 1;
    for (let step = 0; step < 50; step++) {
      const t = (low + high) / 2;
      if (3 * t * t - 2 * t * t * t < yFraction) low = t; else high = t;
    }
    const t = (low + high) / 2;
    const x = (1 - t) ** 3 * part.from.x + 3 * (1 - t) ** 2 * t * part.first.x + 3 * (1 - t) * t * t * part.second.x + t ** 3 * part.to.x;
    assert.ok(Math.abs(mark.center.x - x) < 1e-9, 'the narrow track passes through the arrow center');
    const dx = 3 * (1 - t) ** 2 * (part.first.x - part.from.x) + 6 * (1 - t) * t * (part.second.x - part.first.x) + 3 * t * t * (part.to.x - part.second.x);
    const dy = 6 * t * (1 - t) * (toY - fromY);
    const angle = mark.rotation * Math.PI / 180;
    assert.ok(Math.abs(-Math.sin(angle) - dx / Math.hypot(dx, dy)) < 1e-9);
    assert.ok(Math.abs(Math.cos(angle) - dy / Math.hypot(dx, dy)) < 1e-9, 'the V follows time through both left and right bends');
  }
});

test('starts and stops are circles, pauses follow chronological flow, and receivers are the original hollow squares', () => {
  const vectors = { down: { x: 0, y: 1 }, right: { x: 1, y: 0 }, left: { x: -1, y: 0 } };
  for (const [direction, flow] of Object.entries(vectors)) {
    const pause = endpointGeometry('pause', 12, 12, direction);
    const resume = endpointGeometry('resume', 12, 12, direction);
    const stop = endpointGeometry('stop', 12, 12, direction);
    const start = endpointGeometry('start', 12, 12, direction);
    assert.equal(start.tag, 'circle');
    assert.deepEqual(start.attributes, stop.attributes);
    assert.equal(resume.tag, 'rect');
    assert.equal(resume.attributes.width,9);
    assert.equal(resume.attributes.height,9);
    const along = point => (point.x - 12) * flow.x + (point.y - 12) * flow.y;
    assert.equal(along(pause.entry), -4.75);
    assert.equal(along(pause.exit), 5.75);
    assert.equal(along(resume.entry), -5.25);
    assert.equal(along(resume.exit), 5.25);
    assert.equal(along(resume.trackExit), 0);
    assert.equal(along(pause.trackEntry), -4);
    assert.equal(along(stop.entry), -5.75);
    assert.equal(along(stop.exit), 5.75);
    const triangle = pause.attributes.points.split(' ').map(value => { const [x, y] = value.split(',').map(Number); return { x, y }; });
    assert.equal(along(triangle[2]), 5,'pause triangle follows down/right/left chronological flow');
    assert.equal(along(triangle[0]), -4);
    for (const marker of [start, pause, resume, stop]) {
      assert.ok(marker.bounds.left >= 0 && marker.bounds.top >= 0 && marker.bounds.right <= 24 && marker.bounds.bottom <= 24);
    }
    if (direction === 'down') assert.equal(pause.entry.y, pause.bounds.top);
    if (direction === 'right') assert.equal(pause.entry.x, pause.bounds.left);
    if (direction === 'left') assert.equal(pause.entry.x, pause.bounds.right);
  }
  assert.throws(() => endpointGeometry('unknown', 12, 12), /Invalid timeline endpoint/);
});

test('endpoint fills fully cover the fine shaft and pause bases face the departing flow', () => {
  const vectors = { down: { x: 0, y: 1 }, right: { x: 1, y: 0 }, left: { x: -1, y: 0 } };
  const halfWidth = TIMELINE_GEOMETRY.trackWidth / 2;
  for (const [direction, flow] of Object.entries(vectors)) {
    const along = point => (point.x - 20) * flow.x + (point.y - 20) * flow.y;
    for (const kind of ['start', 'stop', 'pause', 'resume']) {
      const marker = endpointGeometry(kind, 20, 20, direction);
      assert.deepEqual(marker.trackEntry, marker.trackExit);
      const end = along(marker.trackEntry);
      for (const across of [-halfWidth, 0, halfWidth]) {
        // Both corners of the butt-capped shaft must be within the filled
        // polygon/circle, so the opaque surface hides its end.
        if (kind === 'start' || kind === 'stop') assert.ok(end ** 2 + across ** 2 < 5 ** 2);
        if (kind === 'pause') {
          assert.equal(end,-4);
          assert.ok(Math.abs(across)<5,'the entire shaft fits against the 10px triangle base');
        }
        if (kind === 'resume') assert.ok(Math.abs(end)<4.5&&Math.abs(across)<4.5,'the square covers both shaft corners');
      }
    }
    const circle = endpointGeometry('stop', 20, 20, direction);
    const tangentGap = along(circle.entry) + Math.sqrt((5 + circle.strokeWidth / 2) ** 2 - halfWidth ** 2);
    assert.ok(tangentGap < 0, 'a tangent endpoint would detach even the fine shaft corners');
  }
});

test('daily docking dots preserve raw times and clear boundary paint using only a pixel inset', () => {
  const layout = buildDateRows({ start: '2026-12-31', end: '2027-01-02', expandedDate: '2027-01-01' });
  for (const row of layout.rows.filter(value => value.type === 'day')) {
    for (const fraction of [-2, 0, 0.099, 0.1, 0.35, 0.9, 0.901, 1, 5, NaN, undefined, null, Infinity, -Infinity, { source: 'missing' }, { fraction: 4 }]) {
      const { anchorY } = bubbleRowGeometry(row, fraction);
      assert.ok(anchorY >= row.y + 11.2);
      assert.ok(anchorY <= row.bottom - 11.2);
      const before = chevronGeometry(60, row.y), after = chevronGeometry(60, row.bottom);
      assert.ok(anchorY - TIMELINE_GEOMETRY.pointRadius > before.bounds.bottom);
      assert.ok(anchorY + TIMELINE_GEOMETRY.pointRadius < after.bounds.top);
    }
  }
  assert.equal(dayAnchor({ y: 10, height: 160 }, { fraction: 0.2 }), 42);
  assert.equal(dayAnchor({ y: 10, height: 160 }, .08), 22.8, 'ordinary early means are no longer clipped to ten percent');
  assert.equal(dayAnchor({ y: 10, height: 350 }, .05), 27.5, 'expanding a day never turns its pixel inset into ten percent');
  assert.equal(dayAnchor({ y: 10, height: 160 }, 0), 21.2);
  assert.equal(dayAnchor({ y: 10, height: 160 }, 1), 158.8);
});

test('same-day bubble positions and regular sizes are independent from individual work-time anchors', () => {
  for (const row of [{ y: 320, height: 160 }, { y: 640, height: 350 }]) {
    const early = bubbleRowGeometry(row, 0), late = bubbleRowGeometry(row, 1);
    assert.equal(early.y, row.y + (row.height - 104) / 2);
    assert.equal(late.y, early.y);
    assert.equal(early.height, 104);
    assert.equal(late.height, 104);
    assert.notEqual(early.anchorY, late.anchorY);
    const expanded = bubbleRowGeometry(row, 0, { expanded: true });
    assert.equal(expanded.height, 310);
    assert.equal(expanded.y, row.y + (row.height - 310) / 2);
    assert.equal(expanded.anchorY, early.anchorY);
  }
});

test('boundary endpoint overlays do not touch extreme docking dots on normal or expanded days', () => {
  const x = 60, offset = TIMELINE_GEOMETRY.endpointBoundaryOffset;
  assert.equal(offset, 6);
  for (const height of [132, 160, 350, 360]) {
    const row = { y: 320, height, bottom: 320 + height };
    const firstDot = dayAnchor(row, 0.1), lastDot = dayAnchor(row, 0.9);
    for (const kind of ['start', 'resume']) {
      const started = endpointGeometry(kind, x, row.y - offset);
      assert.ok(started.bounds.bottom < firstDot - TIMELINE_GEOMETRY.pointRadius);
    }
    for (const kind of ['stop', 'pause']) {
      const endpoint = endpointGeometry(kind, x, row.bottom + offset);
      assert.ok(endpoint.bounds.top > lastDot + TIMELINE_GEOMETRY.pointRadius);
    }
    const before = chevronGeometry(x, row.y), after = chevronGeometry(x, row.bottom);
    assert.ok(before.bounds.bottom < firstDot - TIMELINE_GEOMETRY.pointRadius);
    assert.ok(after.bounds.top > lastDot + TIMELINE_GEOMETRY.pointRadius);
  }
});

test('snake turns stay inside stage bounds and paused links are gray dashed arrows into the receiving square', () => {
  const paused = endpointGeometry('pause', 230, 100, 'right');
  const resumed = endpointGeometry('resume', 230, 300, 'left');
  const from = { ...paused.exit, row: 0, direction: 'right' };
  const to = { ...resumed.entry, row: 1, direction: 'left' };
  const pause = snakeConnectorGeometry(from, to, { stageWidth: 280, pause: true });
  assert.ok(pause.d.startsWith(`M ${paused.exit.x} ${paused.exit.y}`));
  assert.ok(pause.d.endsWith(`${resumed.entry.x} ${resumed.entry.y}`));
  assert.match(pause.d, / C 275.25 100 275.25 300 /);
  assert.equal(pause.color, TIMELINE_GEOMETRY.pauseColor);
  assert.equal(pause.dasharray, '4 5');
  assert.equal(pause.arrowEnd, true);
  assert.equal(pause.strokeWidth, 1.2);
  assert.ok(pause.bounds.left >= 0 && pause.bounds.right <= 280);
  const left = snakeConnectorGeometry({ x: 50, y: 300, row: 1, direction: 'left' }, { x: 50, y: 500, row: 2, direction: 'right' }, { stageWidth: 280 });
  assert.match(left.d, / C 4.75 300 4.75 500 /);
  assert.ok(left.bounds.left >= 0 && left.bounds.right <= 280);
  assert.equal(left.dasharray, null);
  assert.equal(left.arrowEnd, false);
  assert.equal(left.strokeWidth, 1.5);
  const straight = snakeConnectorGeometry({ x: 200, y: 100, row: 0, direction: 'left' }, { x: 70, y: 100, row: 0, direction: 'left' }, { pause: true });
  assert.equal(straight.d, 'M 200 100 L 70 100');
  assert.equal(straight.arrowEnd, true);
  assert.throws(() => snakeConnectorGeometry(from, to), /valid stage width/);
});

test('pause and year cells at a snake turn preserve logical direction for the marker connection', () => {
  const snake = buildSnakeCells([], [
    segment('before', 'p', '2026-12-30', '2026-12-31', { end_kind: 'pause' }),
    segment('after', 'p', '2027-01-03', '2027-01-03', { start_kind: 'resume' }),
  ], { columns: 3 });
  assert.deepEqual(snake.cells.map(cell => [cell.type, cell.row, cell.direction]), [
    ['day', 0, 'right'], ['day', 0, 'right'], ['pause', 0, 'right'], ['year', 1, 'left'], ['day', 1, 'left'],
  ]);
  const before = snake.cells[1], after = snake.cells[4];
  const pause = endpointGeometry(before.end_kind, 100, 100, before.direction);
  const resume = endpointGeometry(after.start_kind, 200, 300, after.direction);
  const connection = snakeConnectorGeometry({ ...pause.exit, row: before.row, direction: before.direction }, { ...resume.entry, row: after.row, direction: after.direction }, { stageWidth: 320, pause: true });
  assert.equal(connection.arrowEnd, true);
  assert.match(connection.d, / C 315.25 100 315.25 300 /);
});

test('a multi-year pause follows every intermediate snake row instead of cutting across year cells', () => {
  const snake = buildSnakeCells([], [
    segment('before', 'p', '2023-12-31', '2023-12-31', { end_kind: 'pause' }),
    segment('after', 'p', '2028-01-03', '2028-01-03', { start_kind: 'resume' }),
  ], { columns: 2 });
  const from = snake.cells.find(cell => cell.date === '2023-12-31');
  const to = snake.cells.find(cell => cell.type === 'day' && cell.date === '2028-01-03');
  assert.equal(from.row, 0);
  assert.equal(to.row, 3);
  const rowTracks = snake.rows.map((row, index) => snakeRowGeometry({ y: index * 200, height: 200 }).trackY);
  const route = snakeConnectorGeometry({ x: 240, y: rowTracks[from.row], row: from.row, direction: from.direction }, { x: 240, y: rowTracks[to.row], row: to.row, direction: to.direction }, { stageWidth: 484, pause: true, rowTracks });
  assert.equal(route.sections.length, 3, 'each transition follows the chronological snake side');
  assert.deepEqual(route.sections.map(part => part.first.x), [479.25, 4.75, 479.25]);
  assert.deepEqual(route.sections.map(part => part.to.y), rowTracks.slice(1));
  assert.ok(route.bounds.left >= 0 && route.bounds.right <= 484);
  assert.equal(route.arrowEnd, true);
  assert.equal(route.dasharray, '4 5');
});
