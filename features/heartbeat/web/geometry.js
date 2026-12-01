const DAY = 86400000;
export function heartbeatPoint(date, observation) {
  const start = Date.parse(date + 'T04:00:00+08:00'), timestamp = Date.parse(observation.timestamp), count = observation.characters;
  if (!Number.isFinite(start) || !Number.isFinite(timestamp) || timestamp < start || timestamp >= start + DAY || !Number.isSafeInteger(count) || count <= 0) return null;
  return { x: (timestamp - start) / DAY, height: Math.min(1, Math.log1p(count) / Math.log1p(10000)) * 0.7 };
}

/** Only source identity deduplicates. Similar text across devices never does. */
export function bubbleHeartbeat(date, project, rows) {
  const entries = project.sourceEntries?.length ? project.sourceEntries : project.source_id ? [project] : [];
  const selected = new Map(rows.filter(row => row.date === date).map(row => [`${row.source_id}/${row.project_id}`, row]));
  const points = [], seen = new Set(); let partial = !entries.length;
  for (const entry of entries) {
    const row = selected.get(`${entry.source_id}/${entry.project_id}`);
    if (!row || row.coverage !== 'complete') partial = true;
    for (const observation of row?.observations || []) {
      const identity = entry.source_id + '/' + observation.id;
      if (seen.has(identity)) continue;
      seen.add(identity);
      const point = heartbeatPoint(date, observation);
      if (point) points.push(point); else partial = true;
    }
  }
  return { points, partial };
}

const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
const coordinate = value => String(Number(value.toFixed(5)));

/** Gaussian pulse with a smooth, finite tail: untouched hours are exactly zero.
 * The taper has zero derivative at both ends, preserving the Gaussian body. */
function gaussianPulse(distance) {
  const offset = Math.abs(distance);
  if (offset >= 4) return 0;
  const gaussian = Math.exp(-0.5 * offset * offset);
  if (offset <= 3) return gaussian;
  const tail = 4 - offset;
  return gaussian * tail * tail * (3 - 2 * tail);
}

/** Harmonic tangents preserve extrema and connect neighboring segments with
 * one shared derivative. Bounded Bezier controls prevent any interpolation
 * overshoot, including long zero regions and saturated plateaus. */
function smoothBoundary(samples) {
  const last = samples.length - 1, gap = 1 / last;
  const secants = samples.slice(0, -1).map((point, index) => (samples[index + 1].height - point.height) / gap);
  const tangents = samples.map((_, index) => {
    if (!index) return secants[0];
    if (index === last) return secants[last - 1];
    const before = secants[index - 1], after = secants[index];
    return before * after <= 0 ? 0 : 2 / (1 / before + 1 / after);
  });
  const position = (x, height) => `${coordinate(x * 100)},${coordinate((1 - height) * 100)}`;
  let boundary = 'M' + position(samples[0].x, samples[0].height);
  for (let index = 0; index < last; index++) {
    const first = samples[index], next = samples[index + 1];
    const low = Math.min(first.height, next.height), high = Math.max(first.height, next.height);
    const firstControl = clamp(first.height + tangents[index] * gap / 3, low, high);
    const nextControl = clamp(next.height - tangents[index + 1] * gap / 3, low, high);
    boundary += 'C' + position(first.x + gap / 3, firstControl) + ' ' + position(next.x - gap / 3, nextControl) + ' ' + position(next.x, next.height);
  }
  return boundary;
}

/** A daily intensity curve in the SVG's 0..100 coordinate space.
 *
 * Each message contributes its fixed logarithmic height through a 60-minute
 * Gaussian pulse. Kernel-averaging those pulse contributions gives
 * h(x) = sum(h_i * G_i * G_i) / sum(G_i), or zero without active kernels.
 * A lone peak retains its scale; repeated equal messages keep the same height
 * instead of saturating into a plateau. No per-bubble maximum normalization.
 */
export function heartbeatCurve(points, { samples: sampleCount = 256, sigma = 1 / 24, maxHeight = 0.7 } = {}) {
  if (!Number.isInteger(sampleCount) || sampleCount < 4 || sampleCount > 4096 || !Number.isFinite(sigma) || sigma <= 0 || sigma > 1 || !Number.isFinite(maxHeight) || maxHeight <= 0 || maxHeight > 0.7) throw new RangeError('Invalid heartbeat curve geometry.');
  const valid = (Array.isArray(points) ? points : []).filter(point => Number.isFinite(point?.x) && point.x >= 0 && point.x <= 1 && Number.isFinite(point.height) && point.height > 0);
  if (!valid.length) return { strokePath: '', fillPath: '', samples: [] };
  const weighted = Array(sampleCount).fill(0), weights = Array(sampleCount).fill(0), last = sampleCount - 1;
  for (const point of valid) {
    const height = Math.min(maxHeight, point.height);
    const from = Math.max(0, Math.ceil((point.x - 4 * sigma) * last));
    const to = Math.min(last, Math.floor((point.x + 4 * sigma) * last));
    for (let index = from; index <= to; index++) {
      const weight = gaussianPulse((index / last - point.x) / sigma);
      weighted[index] += height * weight * weight;
      weights[index] += weight;
    }
  }
  const samples = weighted.map((value, index) => ({ x: index / last, height: weights[index] ? clamp(value / weights[index], 0, maxHeight) : 0 }));
  const strokePath = smoothBoundary(samples);
  return { strokePath, fillPath: strokePath + 'L100,100L0,100Z', samples };
}
