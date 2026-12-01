import test from 'node:test';
import assert from 'node:assert/strict';
import { addDays, assignSegmentLanes } from '../web/timeline-model.js';
import { TimelineStore } from '../web/timeline-store.js';

const segment = (id, projectId, start, end, extra = {}) => ({ id, project_id: projectId, start, end, ...extra });
const positions = layout => layout.segments.map(({ id, lane }) => [id, lane]);
const oracleDateCache = new Map();
function oracleDay(date) {
  if (!oracleDateCache.has(date)) oracleDateCache.set(date, Date.parse(`${date}T00:00:00Z`) / 86_400_000);
  return oracleDateCache.get(date);
}

// Keep the conflict oracle separate from the allocator: intervals occupy their
// full diary dates, and different projects need one complete empty date.
function conflict(a, b) {
  if (a.start <= b.end && b.start <= a.end) return true;
  if (a.project_id && a.project_id === b.project_id) return false;
  return a.end < b.start ? oracleDay(b.start) - oracleDay(a.end) < 2 : oracleDay(a.start) - oracleDay(b.end) < 2;
}

function assertPacked(layout) {
  const { segments, laneCount } = layout;
  assert.equal(laneCount, segments.length ? Math.max(...segments.map(value => value.lane)) + 1 : 0);
  assert.equal(layout.lanes, laneCount);
  assert.equal(new Set(segments.map(value => value.lane)).size, laneCount, 'occupied columns have no gaps');
  for (let index = 0; index < segments.length; index++) {
    const current = segments[index];
    assert.ok(Number.isInteger(current.lane) && current.lane >= 0);
    for (const preceding of segments.slice(0, index)) {
      if (preceding.lane === current.lane) assert.equal(conflict(preceding, current), false,
        `conflicting segments ${preceding.id} and ${current.id} share lane ${current.lane}`);
    }
  }
}

function priority(a, b) {
  return (oracleDay(b.end) - oracleDay(b.start)) - (oracleDay(a.end) - oracleDay(a.start)) || b.start.localeCompare(a.start)
    || String(a.project_id).localeCompare(String(b.project_id)) || a.id.localeCompare(b.id);
}

// Independently check the secondary objective: a two-column conflict component
// can move left only by moving a higher-priority task that has already won its
// position. A full pass must leave no such unguarded improvement available.
function assertPrioritySettled(layout) {
  const ordered = [...layout.segments].sort(priority);
  for (let rank = 0; rank < ordered.length; rank++) {
    const current = ordered[rank];
    for (let lower = 0; lower < current.lane; lower++) {
      const candidates = ordered.filter(value => value.lane === lower || value.lane === current.lane);
      const component = new Set([current]);
      const pending = [current];
      while (pending.length) {
        const value = pending.pop();
        for (const candidate of candidates) {
          if (!component.has(candidate) && conflict(value, candidate)) {
            component.add(candidate);
            pending.push(candidate);
          }
        }
      }
      assert.ok(ordered.slice(0, rank).some(value => component.has(value)),
        `${current.id} can move from column ${current.lane} to ${lower} without moving an earlier priority`);
    }
  }
}

// Exhaustive graph coloring is deliberately different from the production
// path-cover matcher. Small mixed-project cases prove the primary objective,
// including same-project adjacency where ordinary interval peak counts fail.
function minimumColumns(input) {
  if (!input.length) return 0;
  const ordered = [...input].sort((a, b) => input.filter(value => conflict(b, value)).length
    - input.filter(value => conflict(a, value)).length || a.id.localeCompare(b.id));
  const lanes = [];
  const fits = (index, count, used) => {
    if (index === ordered.length) return true;
    for (let lane = 0; lane < Math.min(count, used + 1); lane++) {
      if (ordered.slice(0, index).some((value, preceding) => lanes[preceding] === lane && conflict(value, ordered[index]))) continue;
      lanes[index] = lane;
      if (fits(index + 1, count, Math.max(used, lane + 1))) return true;
    }
    return false;
  };
  for (let count = 1; count <= input.length; count++) {
    if (fits(0, count, 0)) return count;
  }
  throw new Error('Small coloring oracle found no valid allocation.');
}

function seededRandom(seed) {
  let value = seed >>> 0;
  return () => {
    value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
    return value / 2 ** 32;
  };
}

function shuffled(values, random) {
  const result = [...values];
  for (let index = result.length - 1; index > 0; index--) {
    const selected = Math.floor(random() * (index + 1));
    [result[index], result[selected]] = [result[selected], result[index]];
  }
  return result;
}

test('different projects reuse the first lane at a two-day date distance across month, leap-day and year boundaries', () => {
  for (const end of ['2026-10-31', '2024-02-28', '2024-02-29', '2026-12-31']) {
    for (const distance of [0, 1, 2, 3, 40]) {
      const input = [segment('before', 'a', end, end), segment('after', 'b', addDays(end, distance), addDays(end, distance))];
      const layout = assignSegmentLanes(input);
      assert.equal(layout.laneCount, distance < 2 ? 2 : 1, `${end} + ${distance}`);
      assertPacked(layout);
    }
  }
});

test('previous visits and stale lane fields cannot reserve columns in the current window', () => {
  const stale = new Map([['current', 37], ['offscreen', 0]]);
  stale.segmentMemory = new Map([
    ['offscreen', segment('offscreen', 'history', '2026-01-01', '2026-12-31', { lane: 0 })],
  ]);
  const current = Object.freeze(segment('current', 'current-project', '2026-10-01', '2026-10-04', { lane: 37 }));
  const layout = assignSegmentLanes([current], stale);
  assert.deepEqual(positions(layout), [['current', 0]]);
  assert.equal(layout.laneCount, 1);
  assert.equal(current.lane, 37);
  assert.deepEqual(assignSegmentLanes([], stale).segments, []);
  assert.equal(assignSegmentLanes([], stale).laneCount, 0);
  assert.equal(stale.get('current'), 37);
  assert.equal(stale.segmentMemory.size, 1);
});

test('full segment dates determine conflicts even when display dates are clipped', () => {
  const input = [
    segment('long', 'a', '2026-09-01', '2026-10-05', { display_start: '2026-10-01', display_end: '2026-10-05', clipped_start: true }),
    segment('overlap', 'b', '2026-09-15', '2026-09-18'),
    segment('adjacent', 'c', '2026-10-06', '2026-10-06'),
    segment('released', 'd', '2026-10-07', '2026-10-08'),
  ];
  const layout = assignSegmentLanes(input);
  assert.deepEqual(positions(layout), [['long', 0], ['overlap', 1], ['adjacent', 1], ['released', 0]]);
  assertPacked(layout);
});

test('cache visits to other windows do not change lanes for the same current snapshot', () => {
  const store = new TimelineStore();
  const old = Array.from({ length: 12 }, (_, index) => segment(`old-${index}`, `old-project-${index}`, '2026-01-01', '2026-01-20'));
  const current = [segment('visible', 'current-project', '2026-10-01', '2026-10-05')];
  const ingest = (from, to, segments, stamp) => store.ingest({ from, to, source_epoch: 'current-source', data_revision: 'current-revision', days: [], projects: [], segments }, stamp);
  ingest('2026-10-01', '2026-10-10', current, 1);
  const initial = assignSegmentLanes(store.snapshot('2026-10-01', '2026-10-10').segments);
  ingest('2026-01-01', '2026-01-20', old, 2);
  const historical = assignSegmentLanes(store.snapshot('2026-01-01', '2026-01-20').segments);
  assert.equal(historical.laneCount, 12);
  const visited = new Map(historical.segments.map(({ id, lane }) => [id, lane]));
  visited.segmentMemory = new Map(historical.segments.map(value => [value.id, value]));
  assert.deepEqual(positions(assignSegmentLanes(store.snapshot('2026-10-01', '2026-10-10').segments, visited)), positions(initial));
  assert.equal(initial.laneCount, 1);
});

test('seeded varied project intervals stay conflict-free and priority-settled independent of input and visit order', () => {
  const random = seededRandom(0xA1D1A2);
  for (let sample = 0; sample < 250; sample++) {
    const input = Array.from({ length: 1 + Math.floor(random() * 50) }, (_, index) => {
      const offset = Math.floor(random() * 80), length = Math.floor(random() * 12);
      return segment(`sample-${sample}-${index}`, `project-${Math.floor(random() * 12)}`,
        addDays('2026-12-01', offset), addDays('2026-12-01', offset + length), { lane: Math.floor(random() * 100) });
    });
    const untouched = structuredClone(input);
    const baseline = assignSegmentLanes(input);
    assertPacked(baseline);
    assertPrioritySettled(baseline);
    assert.deepEqual(input, untouched);
    const poisoned = new Map(input.map(({ id }) => [id, 100 + Math.floor(random() * 100)]));
    poisoned.segmentMemory = new Map(input.map(value => [value.id, { ...value, lane: 0 }]));
    for (let visit = 0; visit < 3; visit++) {
      const repeated = assignSegmentLanes(shuffled(input, random), poisoned);
      assert.deepEqual(positions(repeated), positions(baseline), `sample ${sample}, visit ${visit}`);
      assertPacked(repeated);
      assertPrioritySettled(repeated);
    }
  }
});

test('seeded distinct-project intervals use only the peak number of simultaneously occupied lanes', () => {
  const random = seededRandom(0xC01A1);
  for (let sample = 0; sample < 200; sample++) {
    const input = Array.from({ length: 1 + Math.floor(random() * 45) }, (_, index) => {
      const start = addDays('2024-02-01', Math.floor(random() * 60));
      return segment(`unique-${sample}-${index}`, `unique-project-${index}`, start, addDays(start, Math.floor(random() * 15)));
    });
    // A different project's occupied interval includes the following date; a
    // new project at end + 2 may share that lane. Peak occupancy is a lower
    // bound and is achievable for these chronological interval inputs.
    const peak = Math.max(...input.map(({ start }) => input.filter(value => value.start <= start && addDays(value.end, 1) >= start).length));
    const layout = assignSegmentLanes(shuffled(input, random));
    assertPacked(layout);
    assertPrioritySettled(layout);
    assert.equal(layout.laneCount, peak, `sample ${sample}`);
  }
});

test('same-project adjacency needs only two columns where chronological first-fit would use three', () => {
  const input = [
    segment('early', 'p2', '2026-10-04', '2026-10-06'),
    segment('middle', 'p0', '2026-10-05', '2026-10-08'),
    segment('late', 'p1', '2026-10-09', '2026-10-12'),
    segment('resume', 'p0', '2026-10-09', '2026-10-09'),
  ];
  const layout = assignSegmentLanes(input);
  assert.equal(layout.laneCount, 2);
  assert.equal(layout.laneCount, minimumColumns(input));
  assertPacked(layout);
  assertPrioritySettled(layout);
});

test('column minimization wins when simple duration-and-recency first-fit would use three columns', () => {
  const input = [
    segment('long', 'p0', '2026-10-04', '2026-10-06'),
    segment('old-part', 'p1', '2026-10-07', '2026-10-08'),
    segment('middle', 'p2', '2026-10-09', '2026-10-10'),
    segment('new-part', 'p1', '2026-10-10', '2026-10-11'),
  ];
  const layout = assignSegmentLanes(input);
  assert.equal(layout.laneCount, 2);
  assert.equal(layout.laneCount, minimumColumns(input));
  assert.equal(layout.segments.find(value => value.id === 'long').lane, 0);
  assertPacked(layout);
  assertPrioritySettled(layout);
});

test('a later-starting long task takes the leftmost column ahead of earlier short tasks', () => {
  const layout = assignSegmentLanes([
    segment('early-a', 'a', '2026-10-01', '2026-10-04'),
    segment('early-b', 'b', '2026-10-01', '2026-10-04'),
    segment('long', 'z', '2026-10-02', '2026-10-20'),
  ]);
  assert.equal(layout.laneCount, 3);
  assert.equal(layout.segments.find(value => value.id === 'long').lane, 0);
  assertPacked(layout);
  assertPrioritySettled(layout);
});

test('equal-duration newer tasks move left, with stable identity ties', () => {
  const layout = assignSegmentLanes([
    segment('old', 'old', '2026-10-01', '2026-10-05'),
    segment('new-z', 'z', '2026-10-03', '2026-10-07'),
    segment('new-a-2', 'a', '2026-10-03', '2026-10-07'),
    segment('new-a-1', 'a', '2026-10-03', '2026-10-07'),
  ]);
  assert.deepEqual(positions(layout), [['old', 3], ['new-a-1', 0], ['new-a-2', 1], ['new-z', 2]]);
  assertPacked(layout);
  assertPrioritySettled(layout);
});

test('local component changes improve low-priority tasks while protecting the longest task', () => {
  const input = [
    segment('highest', 'a', '2026-10-01', '2026-10-08'),
    segment('newer', 'b', '2026-10-07', '2026-10-09'),
    segment('older', 'c', '2026-10-02', '2026-10-04'),
    segment('disconnected', 'd', '2026-10-12', '2026-10-13'),
  ];
  const layout = assignSegmentLanes(input);
  assert.equal(layout.laneCount, 2);
  assert.equal(layout.segments.find(value => value.id === 'highest').lane, 0);
  assert.equal(layout.segments.find(value => value.id === 'newer').lane, 1, 'the top-priority conflict keeps its column');
  assert.equal(layout.segments.find(value => value.id === 'disconnected').lane, 0, 'an independent component can improve without moving the top task');
  assertPacked(layout);
  assertPrioritySettled(layout);
});

test('repeated preference passes revisit a longer task after a later component swap opens its left column', () => {
  const input = [
    segment('highest', 'p0', '2026-10-10', '2026-10-16'),
    segment('bridge', 'p3', '2026-10-08', '2026-10-08'),
    segment('second', 'p3', '2026-10-09', '2026-10-15'),
    segment('earlier-long', 'p4', '2026-10-02', '2026-10-07'),
    segment('newer-short', 'p2', '2026-10-09', '2026-10-12'),
    segment('older-short', 'p2', '2026-10-05', '2026-10-07'),
  ];
  const layout = assignSegmentLanes(input);
  assert.equal(layout.laneCount, 3);
  assert.equal(layout.laneCount, minimumColumns(input));
  assert.equal(layout.segments.find(value => value.id === 'highest').lane, 0);
  assert.equal(layout.segments.find(value => value.id === 'second').lane, 1);
  assert.equal(layout.segments.find(value => value.id === 'earlier-long').lane, 0);
  assertPacked(layout);
  assertPrioritySettled(layout);
});

test('seeded small mixed-project intervals match exhaustive minimum coloring and settle left preferences', () => {
  const random = seededRandom(0x5141A);
  for (let sample = 0; sample < 350; sample++) {
    const input = Array.from({ length: 1 + Math.floor(random() * 9) }, (_, index) => {
      const offset = Math.floor(random() * 12), length = Math.floor(random() * 4);
      return segment(`mixed-${sample}-${index}`, `project-${Math.floor(random() * 3)}`,
        addDays('2026-12-26', offset), addDays('2026-12-26', offset + length));
    });
    const layout = assignSegmentLanes(shuffled(input, random));
    assert.equal(layout.laneCount, minimumColumns(input), `mixed sample ${sample}`);
    assertPacked(layout);
    assertPrioritySettled(layout);
  }
});

test('empty input and invalid dates or segment identities retain their validation contract', () => {
  assert.deepEqual(assignSegmentLanes(), { segments: [], lanes: 0, laneCount: 0 });
  assert.throws(() => assignSegmentLanes([segment('invalid', 'p', '2026-02-30', '2026-03-01')]), TypeError);
  assert.throws(() => assignSegmentLanes([segment('reversed', 'p', '2026-10-02', '2026-10-01')]), RangeError);
  assert.throws(() => assignSegmentLanes([segment('', 'p', '2026-10-01', '2026-10-01')]), TypeError);
});

test('today work in a resumed project outranks a longer idle project, which still outranks a one-off topic', () => {
  const today = '2026-11-07';
  const input = [
    segment('idle', 'long-idle', '2026-09-01', '2026-11-06'),
    segment('short-today', 'resumed', today, today),
    segment('one-off', 'topic', today, today),
  ];
  const projects = [
    { id: 'long-idle', kind: 'codex_project', activity_day_count: 50, first_active_day: '2026-09-01', last_active_day: '2026-11-06' },
    { id: 'resumed', kind: 'external', activity_day_count: 2, first_active_day: '2026-08-01', last_active_day: today },
    { id: 'topic', kind: 'external', activity_day_count: 1, first_active_day: today, last_active_day: today },
  ];
  for (let seed = 1; seed <= 8; seed++) {
    const layout = assignSegmentLanes(shuffled(input, seededRandom(seed)), { today, projects });
    assert.equal(layout.segments.find(value => value.id === 'short-today').lane, 0);
    assert.equal(layout.segments.find(value => value.id === 'idle').lane, 1);
    assert.equal(layout.segments.find(value => value.id === 'one-off').lane, 2);
    assert.equal(layout.laneCount, minimumColumns(input));
    assertPacked(layout);
  }
});

test('catalog activity gives historical windows the same today priority without mistaking interval gaps for work', () => {
  const input = [
    segment('idle', 'idle', '2026-10-01', '2026-10-30'),
    segment('active-old-part', 'active', '2026-10-20', '2026-10-21'),
  ];
  const layout = assignSegmentLanes(input, {
    today: '2026-11-07', days: [], projects: [
      { id: 'idle', kind: 'codex_project', last_active_day: '2026-11-06' },
      { id: 'active', kind: 'codex_project', last_active_day: '2026-11-07' },
    ],
  });
  assert.equal(layout.segments.find(value => value.project_id === 'active').lane, 0);
  assertPacked(layout);
});

test('new named and user-created projects count as projects and activity duration never weakens today priority', () => {
  for (const currentProject of [
    { id: 'current', kind: 'codex_project' },
    { id: 'current', kind: 'external', user_created: true, activity_day_count: 1, first_active_day: '2026-11-07', last_active_day: '2026-11-07' },
  ]) {
    const layout = assignSegmentLanes([
      segment('idle', 'idle', '2026-10-01', '2026-11-06'),
      segment('current', 'current', '2026-11-07', '2026-11-07'),
    ], { today: '2026-11-07', projects: [currentProject], days: [{ date: '2026-11-07', projects: [{ project_id: 'current', work: ['Tiny change'] }] }] });
    assert.equal(layout.segments.find(value => value.id === 'current').lane, 0);
    assertPacked(layout);
  }
});
