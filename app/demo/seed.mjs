import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, hash, DAY_BOUNDARY_VERSION, inside } from '../../core/common.mjs';
import { publishSource, validateSourcePacket } from '../../core/source-packet.mjs';
import { getFeatures } from '../../core/extensions.mjs';
import { readProjectCatalog } from '../../core/timeline.mjs';
import { writeProjectIconsDocument } from '../../core/project-icons.mjs';
import { projectColorMembers } from '../../shared/project-color-model.js';
import { fictionalProjects, fictionalEntries } from './corpus.mjs';
import { aidiaryEntries } from './aidiary.mjs';
import { demoActivity, demoSourceIndexes } from './activity.mjs';

export const DEMO_ID = 'local-demo-v2';
export const DEMO_TODAY = '2026-10-25';
export const DEMO_FROM = '2026-08-27';
const boundary = { timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION };
const fields = ['brief', 'work', 'results', 'blockers', 'next_steps'];
export const demoManifest = Object.freeze({
  id: DEMO_ID, from: DEMO_FROM, to: DEMO_TODAY, today: DEMO_TODAY, languages: ['zh', 'en'],
  frozen: true, simulated: true,
  provenance: 'AIdiary development notes are selected real summaries with privacy edits and English translations. All other projects, source identities, message statistics, heartbeats, medals and todos are simulated. No conversation records or model receipts are included.',
});

/** Frozen authoring data, never fetched from a personal diary at startup. */
export function demoContent(locale = 'en') {
  if (!['zh', 'en'].includes(locale)) throw new Error('DEMO_LOCALE_INVALID');
  const projects = [{ id: 'aidiary', name: 'VibeDays', en_name: 'VibeDays' }, ...fictionalProjects]
    .map(project => ({ id: project.id, name: locale === 'en' ? project.en_name : project.name }));
  const entries = [...aidiaryEntries, ...fictionalEntries].map(entry => {
    const content = locale === 'en' ? entry.en : entry;
    if (!content || fields.some(field => content[field] === undefined)) throw new Error(`DEMO_TRANSLATION_MISSING: ${entry.project_id}/${entry.date}`);
    return { date: entry.date, project_id: entry.project_id, coverage: entry.coverage || 'complete', provisional: entry.provisional || false,
      ...Object.fromEntries(fields.map(field => [field, structuredClone(content[field])])) };
  }).sort((a, b) => a.date.localeCompare(b.date) || a.project_id.localeCompare(b.project_id));
  const keys = new Set();
  for (const entry of entries) {
    const key = entry.project_id + '/' + entry.date;
    if (keys.has(key) || entry.date < DEMO_FROM || entry.date > DEMO_TODAY || !projects.some(project => project.id === entry.project_id)) throw new Error('DEMO_CONTENT_INVALID: ' + key);
    keys.add(key);
  }
  return { projects, entries };
}

export function demoPackets(locale = 'en') {
  const { projects, entries } = demoContent(locale);
  const sources = [
    { id: 'demo-codex-laptop', kind: 'codex', name: locale === 'en' ? 'Codex · Demo laptop' : 'Codex · 演示笔记本' },
    { id: 'demo-codex-desktop', kind: 'codex', name: locale === 'en' ? 'Codex · Demo desktop' : 'Codex · 演示工作站' },
    { id: 'demo-codex-lab', kind: 'codex', name: locale === 'en' ? 'Codex · Demo workspace' : 'Codex · 演示开发环境' },
    { id: 'demo-cursor-desktop', kind: 'cursor', name: locale === 'en' ? 'Cursor · Demo desktop' : 'Cursor · 演示工作站' },
  ];
  return sources.map((source, sourceIndex) => {
    const kind = source.kind === 'cursor' ? 'external' : 'codex_project';
    const indexes = entry => demoSourceIndexes(entry.project_id, entry.date, sources.length, entry.work.length > 1);
    const selected = entries.filter(entry => indexes(entry).includes(sourceIndex));
    const owned = projects.filter(project => selected.some(entry => entry.project_id === project.id));
    const packet = {
      protocol_version: 1,
      source: { schema_version: 1, protocol_version: 1, source_id: source.id, kind: source.kind, label: source.name, writer_id: 'demo-writer', ...boundary },
      projects: owned.map(project => ({ ...project, paths: [], logical_project_id: 'demo:' + project.id })),
      days: [],
      display: { protocol_version: 1, source_id: source.id, ...boundary,
        projects: owned.map((project, order) => ({ project_id: project.id, kind, logical_project_id: 'demo:' + project.id,
          latest_activity: Math.max(...selected.filter(entry => entry.project_id === project.id).map(entry => Date.parse(demoActivity(entry.project_id, entry.date, source.id).observations.at(-1).timestamp))), order })), anchors: {} },
    };
    for (const date of [...new Set(selected.map(entry => entry.date))].sort()) {
      const originals = selected.filter(entry => entry.date === date);
      const rows = originals.map(entry => {
        const participants = indexes(entry), splitIndex = participants.indexOf(sourceIndex), duplicated = participants.length > 1;
        const work = duplicated ? entry.work.filter((_, index) => index % participants.length === splitIndex) : entry.work;
        return { project_id: entry.project_id, project_name: owned.find(project => project.id === entry.project_id).name,
          brief: entry.brief, work, results: duplicated && splitIndex ? [] : entry.results,
          blockers: duplicated && splitIndex ? [] : entry.blockers, next_steps: entry.next_steps,
          source_refs: [`demo-${sourceIndex}-${entry.project_id}-${date}`] };
      });
      const input_hash = hash({ demo: DEMO_ID, source: source.id, date, rows });
      const counts = Object.fromEntries(rows.map(row => [row.project_id, { count: demoActivity(row.project_id, date, source.id).count, input_hash, summary_hash: hash(row) }]));
      packet.days.push({ schema_version: 1, source_id: source.id, date, ...boundary, input_hash,
        generated_at: new Date(Date.parse(date + 'T04:00:00+08:00') + 86_700_000).toISOString(), model: 'simulated-demo', reasoning_effort: 'not-applicable',
        provisional: originals.some(entry => entry.provisional),
        coverage: { status: originals.some(entry => entry.coverage === 'partial') ? 'partial' : 'complete', user_message_counts: { version: 1, projects: counts } }, projects: rows });
      packet.display.anchors[date] = Object.fromEntries(rows.map(row => [row.project_id, { input_hash, summary_hash: hash(row),
        fraction: demoActivity(row.project_id, date, source.id).fraction,
        source: 'message', approximate: false, kind, count: counts[row.project_id].count }]));
    }
    return packet;
  });
}

/** Materialize ONLY into a new sandbox owned by the demo session manager. */
export async function materializeDemo(config) {
  const locale = config.demoLocale || (['en', 'zh'].includes(config.uiLanguage) ? config.uiLanguage : 'en');
  if (!config.demoMode || !inside(path.join(config.scriptsRoot, '.local'), config.dataRoot) || path.resolve(config.dataRoot) === path.resolve(config.scriptsRoot, '.local')) throw new Error('DEMO_SANDBOX_REQUIRED');
  const files = await fs.readdir(config.dataRoot).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  if (files.length) throw new Error('DEMO_SANDBOX_NOT_EMPTY');
  const packets = demoPackets(locale);
  for (const packet of packets) {
    const sourceConfig = { ...config, sourceId: packet.source.source_id, sourceKind: packet.source.kind, writerId: packet.source.writer_id };
    validateSourcePacket(sourceConfig, packet);
    await publishSource(sourceConfig, packet);
  }
  const features = getFeatures(config);
  for (const feature of features) if (feature.browser && typeof feature.demo?.initialize !== 'function') throw new Error('DEMO_FEATURE_UNSUPPORTED: ' + feature.id);
  await atomicJson(path.join(config.dataRoot, 'preferences.json'), { schema_version: 1, field_versions: {}, uiLanguage: locale,
    ...Object.fromEntries(features.filter(feature => feature.demo && feature.enabledSetting).map(feature => [feature.enabledSetting, feature.demo.defaultEnabled !== false])) });
  const catalog = await readProjectCatalog(config);
  // Explicit simulated selections: demo startup never invokes a model.
  const demoIcons = { aidiary: 'notebook', 'paper-notes': 'book', 'morning-habits': 'activity', 'city-walks': 'server', 'graph-lab': 'network', 'pixel-studio': 'pen', 'course-helper': 'checklist', portfolio: 'globe', 'api-retry': 'circuit', 'sqlite-migration': 'database', 'websocket-console': 'terminal', 'python-packaging': 'briefcase', 'cache-consistency': 'layers', 'portable-paths': 'compass', 'git-hooks': 'wrench', 'docker-cache': 'server', 'type-declarations': 'code', 'utf8-files': 'document', 'json-schema': 'shield', 'dependency-upgrade': 'trend', 'process-exit': 'settings', 'cli-parser': 'terminal', 'http-cancel': 'network', 'file-watch': 'clock', 'test-clock': 'clock', 'ci-matrix': 'checklist', 'benchmark-runner': 'chart', 'css-cascade': 'palette', 'sql-index': 'database', 'log-redaction': 'lock', 'archive-export': 'folder', 'error-localization': 'globe' };
  await writeProjectIconsDocument(config, { schema_version: 1, assignments: catalog.projects.map(project => {
    const members = projectColorMembers(project), key = members.map(member => member.split('/')[1]).find(id => demoIcons[id]);
    return { project_id: project.id, icon: demoIcons[key] || 'code', manual: false, origin: 'model', ...(members.length ? { members } : {}), version: { updated_at: '2026-10-25T04:00:00.000Z', change_id: 'simulated-demo-icons-' + project.id, updated_by: config.sourceId } };
  }) });
  for (const feature of features) if (feature.demo?.initialize) await feature.demo.initialize({ config, packets, catalog, today: DEMO_TODAY, locale, activity: demoActivity });
  await atomicJson(path.join(config.dataRoot, 'demo-manifest.json'), { ...demoManifest, locale });
  return { ...demoManifest, locale };
}
