import test from 'node:test';
import assert from 'node:assert/strict';
import { demoActivity } from '../app/demo/activity.mjs';
import { DEMO_FROM, DEMO_TODAY, demoContent, demoPackets } from '../app/demo/seed.mjs';
import { validateSourcePacket } from '../core/source-packet.mjs';

const dayMs = 86_400_000;
const fields = ['brief', 'work', 'results', 'blockers', 'next_steps'];
const dates = Array.from({ length: 60 }, (_, index) => new Date(Date.parse(DEMO_FROM) + index * dayMs).toISOString().slice(0, 10));
const quantile = (values, probability) => [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) * probability)];
const histogram = values => values.reduce((result, value) => ({ ...result, [value]: (result[value] || 0) + 1 }), {});
const packetRows = packets => packets.flatMap(packet => packet.days.flatMap(day => day.projects.map(row => ({ packet, day, row }))));

test('frozen demo has sparse concurrency, a dominant long project and many one-day coding tasks', () => {
  const { projects, entries } = demoContent();
  assert.equal(dates.at(-1), DEMO_TODAY);
  assert.equal(projects.length, 32);
  assert.equal(entries.length, 151);
  assert.equal(new Set(entries.map(row => row.date + '/' + row.project_id)).size, entries.length);
  const dailyCounts = dates.map(date => entries.filter(row => row.date === date).length);
  assert.deepEqual(histogram(dailyCounts), { 0: 3, 1: 10, 2: 17, 3: 17, 4: 10, 5: 2, 6: 1 });
  assert.deepEqual(dates.filter((_, index) => !dailyCounts[index]), ['2026-09-07', '2026-09-08', '2026-10-17']);
  const lifetimes = projects.map(project => entries.filter(row => row.project_id === project.id).length).sort((a, b) => b - a);
  assert.equal(lifetimes[0], 41);
  assert.equal(lifetimes.filter(count => count === 1).length, 18);
  const topFourShare = lifetimes.slice(0, 4).reduce((sum, count) => sum + count, 0) / entries.length;
  assert.ok(topFourShare > .55 && topFourShare < .65, 'a few continuing projects should coexist with short tasks');
  const aidiary = entries.filter(row => row.project_id === 'aidiary');
  assert.deepEqual(aidiary.map(row => row.date), dates.filter(date => date >= '2026-10-10' && date !== '2026-10-17'));
  assert.ok(aidiary.some(row => row.coverage === 'partial'));
  assert.ok(aidiary.some(row => row.provisional));
});

test('both demo languages translate every content field without changing the schedule or field structure', () => {
  const zh = demoContent('zh'), en = demoContent('en');
  assert.deepEqual(zh.projects.map(row => row.id), en.projects.map(row => row.id));
  assert.equal(zh.projects.find(row => row.id === 'aidiary').name, 'VibeDays');
  assert.equal(en.projects.find(row => row.id === 'aidiary').name, 'VibeDays');
  assert.ok(zh.projects.every((row, index) => row.id === 'aidiary' || row.name !== en.projects[index].name));
  assert.deepEqual(zh.entries.map(({ date, project_id, coverage, provisional }) => ({ date, project_id, coverage, provisional })),
    en.entries.map(({ date, project_id, coverage, provisional }) => ({ date, project_id, coverage, provisional })));
  for (let index = 0; index < zh.entries.length; index++) {
    const original = zh.entries[index], translated = en.entries[index];
    const location = original.project_id + '/' + original.date;
    assert.ok(original.brief.trim(), location);
    assert.ok(translated.brief.trim(), location);
    for (const field of fields.slice(1)) {
      assert.ok(Array.isArray(original[field]) && Array.isArray(translated[field]), location + '/' + field);
      assert.equal(original[field].length, translated[field].length, location + '/' + field + ' loses translation items');
      assert.ok([...original[field], ...translated[field]].every(value => typeof value === 'string' && value.trim()), location + '/' + field);
    }
    assert.equal(/[\u4e00-\u9fff]/u.test(JSON.stringify(Object.fromEntries(fields.map(field => [field, translated[field]])))), false, location + ' contains untranslated Chinese');
  }
  assert.throws(() => demoContent('auto'), /DEMO_LOCALE_INVALID/);
});

test('simulated activity includes single messages, short bursts, separated sessions and heavy-tailed message lengths', () => {
  const samples = packetRows(demoPackets()).map(({ packet, day, row }) => demoActivity(row.project_id, day.date, packet.source.source_id));
  const counts = samples.map(sample => sample.observations.length);
  const lengths = samples.flatMap(sample => sample.observations.map(row => row.characters));
  assert.ok(quantile(counts, .5) >= 4 && quantile(counts, .5) <= 8);
  assert.ok(counts.filter(count => count === 1).length / counts.length >= .10, 'small real-like sessions must remain visible');
  assert.ok(quantile(lengths, .5) >= 40 && quantile(lengths, .5) <= 120);
  assert.ok(quantile(lengths, .95) >= 900 && quantile(lengths, .95) <= 2500);
  assert.ok(lengths.some(length => length > 5000), 'long messages should occur occasionally');
  assert.ok(lengths.filter(length => length > 5000).length / lengths.length < .05);
  const spans = samples.filter(sample => sample.observations.length > 1).map(sample => Date.parse(sample.observations.at(-1).timestamp) - Date.parse(sample.observations[0].timestamp));
  assert.ok(spans.filter(span => span < 3_600_000).length >= 10, 'not every wave should span a whole workday');
  assert.ok(spans.filter(span => span > 8 * 3_600_000).length >= 10, 'some days should contain separated work sessions');
  // Ignore translation, absolute time and span. Equal-count samples should
  // still differ in their relative gaps, rather than translating one template.
  const comparable = samples.filter(sample => sample.observations.length >= 4 && sample.observations.length <= 15);
  const signatures = comparable.map(sample => {
    const timestamps = sample.observations.map(row => Date.parse(row.timestamp));
    const span = timestamps.at(-1) - timestamps[0];
    return timestamps.slice(1).map((timestamp, index) => ((timestamp - timestamps[index]) / span).toFixed(3)).join(',');
  });
  assert.ok(new Set(signatures).size / signatures.length > .90, 'normalized wave spacing should vary between dates and projects');
  assert.ok(comparable.filter(sample => {
    const times = sample.observations.map(row => Date.parse(row.timestamp));
    const gaps = times.slice(1).map((time, index) => time - times[index]);
    return Math.max(...gaps) > Math.min(...gaps) * 2;
  }).length / comparable.length > .80, 'message gaps should be irregular');
});

test('normal source packets bind counts, anchors and latest activity to the same locale-independent observations', () => {
  const zhPackets = demoPackets('zh'), enPackets = demoPackets('en');
  const ownership = new Map(), observedIds = new Set();
  assert.ok(zhPackets.length >= 2);
  assert.deepEqual(new Set(zhPackets.map(packet => packet.source.kind)), new Set(['codex', 'cursor']));
  for (let index = 0; index < zhPackets.length; index++) {
    const packet = zhPackets[index], english = enPackets[index];
    assert.equal(validateSourcePacket({ sourceId: packet.source.source_id, writerId: packet.source.writer_id }, packet), packet);
    assert.equal(validateSourcePacket({ sourceId: english.source.source_id, writerId: english.source.writer_id }, english), english);
    assert.equal(english.source.source_id, packet.source.source_id);
    assert.deepEqual(english.projects.map(project => [project.id, project.logical_project_id]), packet.projects.map(project => [project.id, project.logical_project_id]));
    assert.deepEqual(english.days.map(day => [day.date, day.projects.map(row => row.project_id)]), packet.days.map(day => [day.date, day.projects.map(row => row.project_id)]));
    const latest = new Map();
    for (const day of packet.days) for (const row of day.projects) {
      const sample = demoActivity(row.project_id, day.date, packet.source.source_id);
      assert.deepEqual(sample, demoActivity(row.project_id, day.date, packet.source.source_id), 'frozen activity is deterministic');
      const start = Date.parse(day.date + 'T04:00:00+08:00');
      const times = sample.observations.map(observation => {
        assert.ok(!observedIds.has(observation.id), 'observation identities cannot collide across sources or projects');
        observedIds.add(observation.id);
        const timestamp = Date.parse(observation.timestamp);
        assert.ok(timestamp >= start && timestamp < start + dayMs, 'observations stay within their 04:00 diary day');
        assert.ok(Number.isInteger(observation.characters) && observation.characters > 0);
        return timestamp;
      });
      assert.deepEqual(times, [...times].sort((a, b) => a - b));
      const anchor = packet.display.anchors[day.date][row.project_id];
      const englishAnchor = english.display.anchors[day.date][row.project_id];
      assert.equal(day.coverage.user_message_counts.projects[row.project_id].count, times.length);
      assert.equal(anchor.count, times.length);
      const measuredFraction = times.reduce((sum, timestamp) => sum + (timestamp - start) / dayMs, 0) / times.length;
      assert.ok(Math.abs(anchor.fraction - measuredFraction) < 1e-12, 'anchor is the message-count-weighted timestamp mean');
      assert.equal(englishAnchor.fraction, anchor.fraction);
      assert.equal(englishAnchor.count, anchor.count);
      latest.set(row.project_id, Math.max(latest.get(row.project_id) || 0, ...times));
      const key = row.project_id + '/' + day.date;
      const sources = ownership.get(key) || [];
      sources.push(packet.source.source_id); ownership.set(key, sources);
    }
    for (const project of packet.display.projects) assert.equal(project.latest_activity, latest.get(project.project_id), 'last activity uses actual observations, including projects completed before today');
    assert.ok(new Set(packet.display.projects.map(project => new Date(project.latest_activity).toISOString().slice(0, 10))).size > 1);
  }
  const shared = [...ownership.values()].filter(sources => sources.length > 1).length / ownership.size;
  assert.ok(shared > .05 && shared < .30, 'occasional multi-source work should coexist with source affinity');
  for (const project of demoContent().projects) {
    const days = [...ownership].filter(([key]) => key.startsWith(project.id + '/')).map(([, sources]) => sources);
    if (days.length < 10) continue;
    const sourceCounts = histogram(days.flat());
    assert.ok(Math.max(...Object.values(sourceCounts)) / days.length >= .70, 'continuing projects retain a preferred source');
  }
});
