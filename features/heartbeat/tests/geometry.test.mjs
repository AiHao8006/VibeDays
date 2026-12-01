import test from 'node:test';
import assert from 'node:assert/strict';
import { heartbeatCurve } from '../web/geometry.js';

const maximum = curve => Math.max(...curve.samples.map(point => point.height));
const near = (actual, expected, tolerance = 1e-10) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} differs from ${expected}`);

function pathSegments(path) {
  const commands = [...path.matchAll(/([MC])([^MC]+)/g)];
  const numbers = value => value.match(/-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/gi).map(Number);
  const initial = numbers(commands[0][2]);
  const segments = []; let previous = initial;
  for (const [, command, value] of commands.slice(1)) {
    assert.equal(command, 'C');
    const values = numbers(value); assert.equal(values.length, 6);
    const points = [previous, values.slice(0, 2), values.slice(2, 4), values.slice(4, 6)];
    segments.push(points); previous = points[3];
  }
  return segments;
}
function bezier(values, t) {
  const inverse = 1 - t;
  return inverse ** 3 * values[0] + 3 * inverse ** 2 * t * values[1] + 3 * inverse * t ** 2 * values[2] + t ** 3 * values[3];
}

test('empty and invalid observations create no curve or fill', () => {
  const empty = { strokePath: '', fillPath: '', samples: [] };
  assert.deepEqual(heartbeatCurve([]), empty);
  assert.deepEqual(heartbeatCurve(null), empty);
  assert.deepEqual(heartbeatCurve([{ x: NaN, height: .5 }, { x: .5, height: 0 }, { x: -1, height: .5 }, { x: 2, height: .5 }, { x: .5, height: Infinity }]), empty);
});

test('a sparse message forms a local smooth peak at its original logarithmic height', () => {
  const curve = heartbeatCurve([{ x: .5, height: .35 }], { samples: 257 });
  assert.equal(curve.samples.length, 257);
  near(curve.samples[128].height, .35);
  near(curve.samples[120].height, curve.samples[136].height);
  assert.equal(curve.samples[0].height, 0); assert.equal(curve.samples.at(-1).height, 0);
  const activeSamples = curve.samples.filter(point => point.height > 0).length;
  assert.ok(activeSamples > 80 && activeSamples < 90);
  const narrow = heartbeatCurve([{ x: .5, height: .35 }], { samples: 257, sigma: 1 / 48 });
  assert.ok(narrow.samples.filter(point => point.height > 0).length < activeSamples * .55);
  assert.match(curve.strokePath, /^M0,100C/);
  assert.ok(curve.fillPath.startsWith(curve.strokePath));
  assert.ok(curve.fillPath.endsWith('L100,100L0,100Z'));
});

test('overlapping messages average their pulse heights without saturation or per-bubble rescaling', () => {
  const first = heartbeatCurve([{ x: .5, height: .35 }], { samples: 257 });
  const overlap = heartbeatCurve([{ x: .5, height: .35 }, { x: .5, height: .35 }], { samples: 257 });
  near(maximum(overlap), maximum(first));
  const repeated = heartbeatCurve(Array.from({ length: 50 }, () => ({ x: .5, height: .35 })), { samples: 257 });
  near(maximum(repeated), .35);
  for (let index = 0; index < first.samples.length; index++) near(repeated.samples[index].height, first.samples[index].height);
  const mixed = heartbeatCurve([{ x: .5, height: .07 }, { x: .5, height: .35 }], { samples: 257 });
  near(maximum(mixed), .21);
  const weak = heartbeatCurve([{ x: .5, height: .07 }], { samples: 257 });
  near(maximum(weak), .07); assert.ok(maximum(weak) < maximum(first) / 4);
  const remote = heartbeatCurve([{ x: .5, height: .35 }, { x: .9, height: .65 }], { samples: 257 });
  near(remote.samples[128].height, first.samples[128].height);
});

test('the day edges retain observed activity without wrapping it into the opposite edge', () => {
  const start = heartbeatCurve([{ x: 0, height: .4 }]);
  const end = heartbeatCurve([{ x: 1, height: .4 }]);
  near(start.samples[0].height, .4); assert.equal(start.samples.at(-1).height, 0);
  near(end.samples.at(-1).height, .4); assert.equal(end.samples[0].height, 0);
  for (let index = 0; index < start.samples.length; index++) near(start.samples[index].height, end.samples.at(-1 - index).height);
  assert.match(start.strokePath, /^M0,60C/);
  assert.ok(end.strokePath.endsWith('100,60'));
});

test('dense clusters average bounded contributions while inactive hours return to zero', () => {
  const points = Array.from({ length: 500 }, (_, index) => ({ x: .45 + index % 20 / 2000, height: index % 2 ? .35 : 9 }));
  const curve = heartbeatCurve(points);
  assert.equal(curve.samples.length, 256);
  assert.ok(curve.samples.every(point => point.height >= 0 && point.height <= .7));
  assert.ok(maximum(curve) > .5 && maximum(curve) < .53);
  assert.ok(curve.samples.filter(point => point.x < .28 || point.x > .63).every(point => point.height === 0));
});

test('cubic interpolation never overshoots a segment or the global height cap', () => {
  const points = [
    { x: 0, height: .7 }, { x: .12, height: .02 }, { x: .13, height: .65 },
    { x: .16, height: .7 }, { x: .45, height: .25 }, { x: .45, height: .4 },
    { x: .5, height: .7 }, { x: .51, height: .7 }, { x: 1, height: .7 },
  ];
  const curve = heartbeatCurve(points);
  const segments = pathSegments(curve.strokePath);
  assert.equal(segments.length, 255);
  for (const segment of segments) {
    const xs = segment.map(point => point[0]), ys = segment.map(point => point[1]);
    const low = Math.min(ys[0], ys[3]), high = Math.max(ys[0], ys[3]);
    assert.ok(xs.every((value, index) => !index || value >= xs[index - 1]));
    for (let step = 0; step <= 30; step++) {
      const y = bezier(ys, step / 30);
      assert.ok(y >= low - 1e-10 && y <= high + 1e-10);
      assert.ok(y >= 30 - 1e-10 && y <= 100 + 1e-10);
    }
  }
  // Shared endpoint derivatives are continuous up to SVG decimal rounding.
  for (let index = 0; index < segments.length - 1; index++) {
    const left = segments[index], right = segments[index + 1];
    near(3 * (left[3][1] - left[2][1]), 3 * (right[1][1] - right[0][1]), 0.000061);
  }
});

test('geometry options reject non-finite or unsafe sampling and preserve the fixed upper bound', () => {
  const points = [{ x: .5, height: .4 }];
  for (const options of [{ samples: 0 }, { samples: 3.5 }, { samples: Infinity }, { sigma: 0 }, { sigma: NaN }, { maxHeight: 0 }, { maxHeight: .8 }]) assert.throws(() => heartbeatCurve(points, options), RangeError);
  const lower = heartbeatCurve(points, { samples: 65, maxHeight: .5 });
  near(maximum(lower), .4); assert.equal(lower.samples.length, 65);
});
