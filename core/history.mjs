import fs from 'node:fs/promises';
import path from 'node:path';
import { readTimelineDays, diaryToday } from './timeline.mjs';
import { getFeatures, isFeatureEnabled } from './extensions.mjs';
import { readPreferences } from './preferences.mjs';
import { resolveLocale } from '../shared/i18n.js';
import { systemLanguageOptions } from '../shared/system-language.mjs';
import { workspaceRoot } from '../shared/paths.mjs';
import { resolvePublishedDataRoot } from '../shared/installation-data.mjs';

const DAY = 86400000;
const projectPattern = /^[a-z0-9][a-z0-9_-]{0,127}$/i;
const validDate = value => /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const shiftDate = (value, count) => new Date(Date.parse(value) + count * DAY).toISOString().slice(0, 10);
const fail = (code, message) => Object.assign(new Error(message), { code });
export const projectHistoryId = id => 'p:' + id;
export const bubbleHistoryId = (id, date) => 'b:' + id + '@' + date;

/** Dates with no recorded work always break a period; these are not work hours. */
export function consecutivePeriods(dates) {
  const periods = [];
  for (const date of [...new Set(dates)].sort()) {
    const previous = periods.at(-1);
    if (previous && shiftDate(previous.to, 1) === date) previous.to = date;
    else periods.push({ from: date, to: date });
  }
  return periods;
}

async function annotations(config, catalog, date, preferences, preferencesError) {
  const features = getFeatures(config);
  const results = await Promise.all(features.filter(feature => typeof feature.historyAnnotations === 'function').map(async feature => {
    const base = { feature: feature.id, projects: {} };
    if (preferencesError) return { ...base, state: 'unavailable', code: 'PREFERENCES_INVALID' };
    if (!isFeatureEnabled(feature, preferences)) return { ...base, state: 'disabled' };
    try {
      const result = await feature.historyAnnotations({ config, catalog, date });
      if (!['ready', 'disabled'].includes(result?.state) || !result.projects || typeof result.projects !== 'object' || Array.isArray(result.projects)) throw fail('HISTORY_ANNOTATIONS_INVALID', 'Invalid history annotations.');
      return { ...result, feature: feature.id };
    } catch { return { ...base, state: 'unavailable', code: 'HISTORY_ANNOTATIONS_UNAVAILABLE' }; }
  }));
  // No installed provider is different from a confirmed empty result.
  if (!results.length) results.push({ feature: 'annotations', state: 'not_installed', projects: {} });
  return results;
}

/** Configuration-free, published-data-only read. No private runtime is opened. */
export async function loadHistory({ dataRoot, now = new Date(), featureModules, timeline = readTimelineDays, preferencesReader = readPreferences } = {}) {
  dataRoot = await resolvePublishedDataRoot(workspaceRoot, dataRoot);
  const root = await fs.realpath(path.resolve(dataRoot)).catch(error => {
    if (error.code === 'ENOENT') throw fail('HISTORY_DATA_NOT_FOUND', 'Data directory does not exist. Use --data-root <directory>.');
    throw error;
  });
  if (!(await fs.stat(root)).isDirectory()) throw fail('HISTORY_DATA_NOT_FOUND', 'Data path must be a directory.');
  const config = { workspaceRoot: root, dataRoot: root, sourceId: 'viewer', viewer: true, publishedOnly: true, readOnly: true, timezone: 'Asia/Shanghai', dayBoundaryHour: 4, projectLinks: {}, ...(featureModules ? { featureModules } : {}) };
  let preferencesError = false;
  const [published, preferences] = await Promise.all([
    timeline(config),
    preferencesReader(config).catch(() => { preferencesError = true; return { uiLanguage: 'auto' }; }),
  ]);
  const catalog = { projects: published.projects || [], aliases: published.aliases || {}, reference_projects: published.reference_projects || [] };
  const today = diaryToday(config, now, 4);
  const notes = await annotations(config, catalog, today, preferences, preferencesError);
  const projects = new Map(catalog.projects.map(project => [project.id, { id: projectHistoryId(project.id), project_id: project.id, name: project.name, dates: [], periods: [], annotations: notes.map(note => ({ feature: note.feature, state: note.state, ...(note.state === 'ready' ? { ...note.projects[project.id], ...(note.unresolved ? { unresolved: note.unresolved } : {}) } : {}), ...(note.code ? { code: note.code } : {}) })) }]));
  const bubbles = new Map();
  for (const day of [...published.days].sort((a, b) => a.date.localeCompare(b.date))) for (const row of day.projects) {
    const project = projects.get(row.project_id);
    if (!project) continue;
    const bubble = {
      id: bubbleHistoryId(row.project_id, day.date), project_id: project.project_id, project_history_id: project.id, project_name: project.name, date: day.date,
      brief: row.brief || '', coverage: row.coverage || day.coverage || { status: 'unknown' },
      provisional: Boolean(row.provisional ?? day.provisional), edited: Boolean(row.edited),
      ...Object.fromEntries(['work', 'results', 'blockers', 'next_steps'].map(field => [field, row[field] || []])),
      sources: row.sourceEntries || row.sources || [], source_refs: row.source_refs || [],
    };
    bubbles.set(bubble.id, bubble);
    project.dates.push(day.date);
  }
  for (const [id, project] of projects) {
    if (!project.dates.length && !catalog.projects.find(row => row.id === id)?.manual) { projects.delete(id); continue; }
    project.dates = [...new Set(project.dates)].sort();
    project.periods = consecutivePeriods(project.dates);
  }
  return {
    metadata: { schema_version: 1, data_root: root, today, recent_range: { from: shiftDate(today, -2), to: today }, timezone: 'Asia/Shanghai', day_boundary_hour: 4, published_day_boundary_hour: published.day_boundary_hour ?? 4, data_revision: published.data_revision, integration: published.integration || { state: 'missing', usable: false }, annotations: notes.map(({ projects: _, ...note }) => note), ...(preferencesError ? { preferences_state: 'unavailable' } : {}) },
    locale: resolveLocale(preferences.uiLanguage, [Intl.DateTimeFormat().resolvedOptions().locale], systemLanguageOptions()), projects, bubbles, aliases: catalog.aliases,
  };
}

const briefBubble = ({ work, results, blockers, next_steps, sources, source_refs, ...bubble }) => ({ ...bubble, coverage: { status: bubble.coverage.status || 'unknown' } });
const publicProject = ({ dates, ...project }) => project;

/** All navigation uses this loaded snapshot and verified identity aliases only. */
export function historyView(snapshot, selection = '') {
  if (!selection) {
    const { from, to } = snapshot.metadata.recent_range;
    return { ...snapshot.metadata, view: 'overview', recent: [...snapshot.bubbles.values()].filter(bubble => bubble.date >= from && bubble.date <= to).sort((a, b) => b.date.localeCompare(a.date) || a.project_id.localeCompare(b.project_id)).map(briefBubble), projects: [...snapshot.projects.values()].map(publicProject) };
  }
  let id, date;
  if (selection.startsWith('p:')) id = selection.slice(2);
  else if (selection.startsWith('b:')) {
    const match = /^b:([^@]+)@(\d{4}-\d{2}-\d{2})$/.exec(selection);
    if (match) [, id, date] = match;
    if (!date || !validDate(date)) throw fail('HISTORY_INVALID_ID', 'Invalid bubble ID. Copy an ID from the overview or project history.');
  } else id = selection;
  if (!projectPattern.test(id || '')) throw fail('HISTORY_INVALID_ID', 'Invalid ID. Copy a project or bubble ID from the reader.');
  id = snapshot.projects.has(id) ? id : snapshot.aliases[id];
  const project = snapshot.projects.get(id);
  if (!project) throw fail('HISTORY_NOT_FOUND', 'Project not found or its old identity is ambiguous. Read the overview again.');
  if (date) {
    const bubble = snapshot.bubbles.get(bubbleHistoryId(id, date));
    if (!bubble) throw fail('HISTORY_NOT_FOUND', 'No published bubble for this project and date.');
    return { ...snapshot.metadata, view: 'bubble', project: publicProject(project), bubble };
  }
  return { ...snapshot.metadata, view: 'project', project: publicProject(project), timeline: [...snapshot.bubbles.values()].filter(bubble => bubble.project_id === project.project_id).map(briefBubble) };
}
