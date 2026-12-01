import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { readJson } from './common.mjs';
import { timelineSources, integrationReadStatus } from './timeline-revision.mjs';
import { startServer } from '../app/server.mjs';
import { validateTopicRedirects } from './topic-resolution.mjs';

const addDays = (date, amount) => new Date(Date.parse(date + 'T00:00:00Z') + amount * 86400000).toISOString().slice(0, 10);

/** Exercise the real shared Web with public data only, including every date. */
export async function verifySources(config, { expectedSources = [] } = {}) {
  assert.equal(config.viewer, true, 'Verification requires a view-only configuration.');
  assert.equal(config.codexHome, null);
  assert.equal(config.codexExe, null);
  const sources = await timelineSources(config), report = [], integration = await integrationReadStatus(config), integrated = integration.usable;
  const expected = new Map(), evidence = new Map();
  const rawEvidence = new Map();
  const factsFields = ['work', 'results', 'blockers', 'next_steps', 'source_refs'];
  for (const source of sources) {
    const redirects = validateTopicRedirects(await readJson(path.join(source.root, 'projects.json'), []));
    const files = (await fs.readdir(path.join(source.root, 'days'))).filter(file => /^\d{4}-\d{2}-\d{2}\.json$/.test(file)).sort();
    assert.ok(files.length, 'This source has no published diaries: ' + source.sourceId);
    for (const file of files) {
      const day = await readJson(path.join(source.root, 'days', file));
      assert.equal(day.source_id, source.sourceId);
      assert.equal(day.timezone, 'Asia/Shanghai');
      assert.equal(day.day_boundary_hour, 4);
      assert.equal(day.day_boundary_version, 'asia-shanghai-0400-v1');
      const canonicalIds = new Set();
      for (const row of day.projects) {
        const rawKey = `${source.sourceId}/${day.date}/${row.project_id}`;
        assert.equal(rawEvidence.has(rawKey), false, 'Published diaries contain a duplicate original project: ' + rawKey);
        rawEvidence.set(rawKey, { row, day });
        const canonical = redirects.get(row.project_id) || row.project_id;
        canonicalIds.add(canonical);
        const key = `${source.sourceId}/${day.date}/${canonical}`;
        if (!evidence.has(key)) evidence.set(key, { briefs: new Set(), ...Object.fromEntries(factsFields.map(field => [field, new Set()])) });
        const facts = evidence.get(key);
        facts.briefs.add(row.brief);
        for (const field of factsFields) for (const value of row[field] || []) facts[field].add(value);
      }
      expected.set(source.sourceId + '/' + day.date, integrated ? day.projects.length : canonicalIds.size);
    }
    report.push({ source_id: source.sourceId, label: source.label, kind: source.metadata?.kind, days: files.length, dates: files.map(file => file.slice(0, 10)), first: files[0].slice(0, 10), last: files.at(-1).slice(0, 10), version: source.active?.version || null });
  }
  for (const id of expectedSources) assert.ok(report.some(source => source.source_id === id), 'An expected source has not been uploaded: ' + id);
  assert.ok(report.length, 'No synchronized sources are available.');
  const server = await startServer({ ...config, port: 0, syncIntervalMs: 0 }, { openBrowser: false, update: false });
  const seen = new Map(), seenEvidence = new Set();
  const canonicalProjects = new Map();
  let windows = 0, entries = 0, sharedProjects = 0;
  try {
    const get = async route => {
      const response = await fetch(server.url + route, { signal: AbortSignal.timeout(15000) });
      assert.equal(response.status, 200, route);
      return response.json();
    };
    const health = await get('/api/health');
    assert.equal(health.viewOnly, true);
    const home = await fetch(server.url + '/');
    assert.equal(home.status, 200);
    assert.match(await home.text(), /<html/i);
    const first = report.map(row => row.first).sort()[0], last = report.map(row => row.last).sort().at(-1);
    for (let from = first; from <= last; from = addDays(from, 31)) {
      const to = addDays(from, 30) < last ? addDays(from, 30) : last;
      const value = await get(`/api/timeline?from=${from}&to=${to}`);
      assert.equal(value.day_boundary_hour, 4);
      assert.equal(Boolean(value.integration?.usable), Boolean(integrated), 'Integration read status must match the verification input.');
      windows++;
      for (const day of value.days) {
        const detail = await get('/api/days/' + day.date);
        // A day endpoint has no timeline segment placement. Compare all facts
        // and source evidence, leaving only that window-specific field aside.
        const facts = projects => projects.map(({ segment_id, ...row }) => row);
        assert.deepEqual(facts(detail.projects), facts(day.projects));
        for (const project of day.projects) {
          assert.equal(Boolean(project.integrated), Boolean(integrated));
          if (!canonicalProjects.has(project.project_id)) canonicalProjects.set(project.project_id, new Map());
          canonicalProjects.get(project.project_id).set(day.date, { ...project, segment_id: null });
          if (new Set(project.sourceEntries.map(entry => entry.source_id)).size > 1) sharedProjects++;
          for (const entry of project.sourceEntries) {
            const key = entry.source_id + '/' + day.date;
            seen.set(key, (seen.get(key) || 0) + 1);
            entries++;
            assert.ok(entry.model && entry.reasoning_effort && entry.coverage?.status);
            const evidenceKey = `${entry.source_id}/${day.date}/${entry.project_id}`, original = integrated ? rawEvidence.get(evidenceKey) : evidence.get(evidenceKey);
            assert.ok(original, 'The Web contains an unpublished source entry: ' + evidenceKey);
            assert.equal(seenEvidence.has(evidenceKey), false, 'The Web displays a duplicate source entry: ' + evidenceKey);
            seenEvidence.add(evidenceKey);
            if (integrated) {
              // Luna may restate merged facts; sourceEntries are the authoritative
              // original summaries and must remain complete, exact and source scoped.
              for (const field of ['project_name', 'brief', ...factsFields]) assert.deepEqual(entry[field], original.row[field], 'Integration must preserve original source facts: ' + evidenceKey + '/' + field);
              for (const field of ['coverage', 'model', 'reasoning_effort', 'generated_at']) assert.deepEqual(entry[field], original.day[field], 'Integration must preserve source coverage and producer identity: ' + evidenceKey + '/' + field);
              assert.equal(Boolean(entry.provisional), Boolean(original.day.provisional));
            } else {
              for (const field of factsFields) assert.deepEqual(new Set(entry[field] || []), original[field], 'The Web must preserve source facts and references: ' + evidenceKey + '/' + field);
              for (const brief of original.briefs) assert.ok(entry.brief.includes(brief), 'The Web must preserve source summaries: ' + evidenceKey);
            }
          }
        }
      }
    }
    assert.deepEqual([...seen].sort(), [...expected].sort(), 'The Web must preserve every daily project entry from every source.');
    assert.deepEqual([...seenEvidence].sort(), [...(integrated ? rawEvidence : evidence).keys()].sort(), 'The Web must preserve every canonical project entry from every source.');
    for (const [id, projectDays] of canonicalProjects) {
      const history = await get('/api/projects/' + encodeURIComponent(id) + '/history');
      assert.equal(history.project.id, id);
      assert.deepEqual(history.days.map(day => day.date).sort(), [...projectDays.keys()].sort(), 'Project history must contain all dates: ' + id);
      for (const day of history.days) {
        assert.equal(day.projects.length, 1);
        assert.deepEqual({ ...day.projects[0], segment_id: null }, projectDays.get(day.date), 'History and daily details must use the same facts: ' + id + '/' + day.date);
      }
    }
    const status = await get('/api/status');
    assert.equal(status.view_only, true);
    return { verified: true, mode: 'view_only', display: integrated ? 'integrated' : 'sources', integration, codex_home: null, codex_executable: null, sources: report, windows, source_entries: entries, canonical_projects: canonicalProjects.size, merged_canonical_projects: [...canonicalProjects.values()].filter(days => [...days.values()].some(project => project.sourceEntries.length > 1)).length, shared_project_days: sharedProjects, sync: status.sync };
  } finally { await server.close(); }
}
