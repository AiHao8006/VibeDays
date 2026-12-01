import { hash } from '../../core/common.mjs';

// Fixed, independently sampled message metadata. The authoring profile uses
// anonymous aggregate statistics of published diaries, never private timelines
// or conversation records. Keep this seed stable: opening a demo is not a new
// data-generation run. These observations also supply core counts and anchors.
const version = 'demo-activity-v2';
const counts = [[0, 1], [.16, 1], [.48, 5], [.70, 10], [.90, 20], [.99, 36], [1, 53]];
const lengths = [[0, 1], [.1, 13], [.25, 30], [.5, 72], [.75, 295], [.9, 637], [.95, 1643], [.99, 8722], [1, 18000]];
const millisecondsPerDay = 86_400_000;

function randomFor(key) {
  let state = parseInt(hash([version, key]).slice(0, 8), 16);
  return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296; };
}
function quantile(table, probability, logarithmic = false) {
  const high = table.findIndex(point => point[0] >= probability);
  if (high <= 0) return table[0][1];
  const [p0, value0] = table[high - 1], [p1, value1] = table[high];
  const weight = (probability - p0) / (p1 - p0);
  return logarithmic ? Math.exp(Math.log(value0) + weight * Math.log(value1 / value0)) : value0 + weight * (value1 - value0);
}

/** Stable project source affinity, with occasional handovers and parallel work. */
export function demoSourceIndexes(projectId, date, sourceCount, canSplit = true) {
  const random = randomFor(['sources', projectId, date]);
  const preferred = { 'paper-notes': 0, 'morning-habits': 1, 'graph-lab': 2, 'pixel-studio': 3, portfolio: 3, aidiary: 0 };
  const primary = (preferred[projectId] ?? parseInt(hash(projectId).slice(0, 4), 16)) % sourceCount;
  const secondary = (primary + 1 + Math.floor(random() * (sourceCount - 1))) % sourceCount;
  const roll = random();
  if (canSplit && roll < .09) return [primary, secondary];
  return [roll > .93 ? secondary : primary];
}

/** Anonymous observations within the Beijing 04:00 diary day. No message body. */
export function demoActivity(projectId, date, sourceId) {
  const random = randomFor([projectId, date, sourceId]);
  const count = Math.max(1, Math.round(quantile(counts, random())));
  const roll = random();
  const thresholds = count <= 5 ? [.765, 1, 1] : count <= 10 ? [.40, .80, .95] : count <= 20 ? [.10, .40, .92] : [.05, .35, .92];
  const clusterCount = Math.min(count, roll < thresholds[0] ? 1 : roll < thresholds[1] ? 2 : roll < thresholds[2] ? 3 : 4);
  const centers = [];
  for (let cluster = 0; cluster < clusterCount; cluster++) {
    const separation = random() < .2 ? 2 : 3.4;
    let center;
    for (let attempt = 0; attempt < 80; attempt++) {
      const window = random();
      // Most work occurs in the afternoon or after midnight; morning and
      // evening work still occur. Values are hours after the 04:00 boundary.
      center = window < .57 ? 8.5 + random() * 5 : window < .71 ? 20 + random() * 2.5 : window < .90 ? 15 + random() * 4 : 4.5 + random() * 4;
      if (centers.every(previous => Math.abs(previous - center) > separation)) break;
    }
    centers.push(center);
  }
  centers.sort((a, b) => a - b);
  const allocations = Array(clusterCount).fill(1);
  for (let index = clusterCount; index < count; index++) allocations[Math.floor(random() * clusterCount)]++;
  const start = Date.parse(date + 'T04:00:00+08:00');
  const observations = [];
  centers.forEach((center, cluster) => {
    const size = allocations[cluster];
    // Uneven short gaps form bursts instead of evenly spanning a fixed day.
    const gaps = Array.from({ length: size - 1 }, () => {
      const probability = random();
      return probability < .21 ? .15 + random() * .85 : probability < .50 ? 1 + random() * 4 : probability < .79 ? 5 + random() * 10 : 15 + random() * 45;
    });
    const positions = [0]; for (const gap of gaps) positions.push(positions.at(-1) + gap);
    const total = positions.at(-1);
    const maximumSpan = clusterCount > 1 ? 1 + random() * 2.5 : 3 + random() * 3;
    const scale = total > maximumSpan * 60 ? maximumSpan * 60 / total : 1;
    const span = total * scale / 60;
    const beginning = Math.max(.03, Math.min(23.94 - span, center - span / 2));
    for (const position of positions) {
      const fraction = (beginning + position * scale / 60) / 24;
      observations.push({ id: hash([version, sourceId, date, projectId, cluster, position]),
        timestamp: new Date(start + Math.round(fraction * millisecondsPerDay)).toISOString(),
        characters: Math.max(1, Math.round(quantile(lengths, random(), true))) });
    }
  });
  observations.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const fraction = observations.reduce((sum, row) => sum + (Date.parse(row.timestamp) - start) / millisecondsPerDay, 0) / count;
  return { observations, count, fraction };
}
