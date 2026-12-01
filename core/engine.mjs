import { assertCollectorPath } from './collector-path.mjs';
export { assertCollectorPath } from './collector-path.mjs';
import { publishedRoot, publishedPath, publishedRelative, isRecordsLayout } from './data-layout.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicJson, readJson, acquireLock, diaryDate, dayBoundaryHour, dayBoundaryMetadata, assertProjectPath, processAlive, lockIsActive, inside } from './common.mjs';
import { throwIfCancelled } from './cancellation.mjs';
import { getAgent } from './extensions.mjs';
import { summarizeDay, summaryIdentity, prepareModel, SUMMARY_REVISION_CACHE_NAMESPACE } from './summarizer.mjs';
import { resolveTopics, hasTopics, topicResolutionCurrent, validateSourceSummary, applyTopicRedirects, validateTopicRedirects, TOPIC_RESOLUTION_VERSION } from './topic-resolution.mjs';
import { timelineRevision } from './timeline-revision.mjs';
import { readRemoteSnapshot } from './sync.mjs';
import { isOpaqueProjectName, isWorkStorageProjectName } from '../shared/project-names.mjs';
import { latestDiaryOnly } from './diary-retention.mjs';
import { isLunaModel, usesLatestLuna } from '../processing/luna-policy.mjs';
import { resolveProcessingModel } from '../processing/registry.mjs';

const tasks = new Map();
const baseSourceRoot = config => publishedPath(config, 'sources', config.sourceId);
const sourceRoot = config => config.effectiveRoot || baseSourceRoot(config);
/** One pointer replacement publishes a complete date-boundary migration. */
export async function effectiveSourceRoot(config) {
  if (config.effectiveRoot) return assertProjectPath(config, config.effectiveRoot);
  const base = baseSourceRoot(config), active = await readJson(path.join(base, 'active.json'));
  if (!active) return base;
  if (active.schema_version !== 1 || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(active.version || '')) throw new Error("Invalid active diary version pointer.");
  return assertProjectPath(config, path.join(base, 'versions', active.version));
}
const statusFile = config => path.join(config.runtimeRoot, 'status.json');
const writerLockFile = config => path.join(config.writerDataRoot || config.dataRoot, '.runtime', config.sourceId, 'writer.lock');
const sourceMetadata = (config, boundary) => ({ schema_version: 1, source_id: config.sourceId, kind: config.sourceKind || 'codex-local', timezone: config.timezone, ...boundary, ...(config.writerId ? { protocol_version: 1, writer_id: config.writerId, label: config.sourceLabel || config.sourceId } : {}) });

/** Native collection keeps its resumable work out of the published tree. */
export async function prepareCollectorConfig(config) {
  if (config.timezone !== 'Asia/Shanghai' || dayBoundaryHour(config) !== 4) throw Object.assign(new Error("The public collector requires diary days starting at 04:00 Beijing time."), { code: 'SOURCE_BOUNDARY_MISMATCH' });
  const privateConfig = { ...config, dataRoot: assertProjectPath(config, path.join(config.runtimeRoot, 'collector-data')), writerDataRoot: config.dataRoot, effectiveRoot: undefined };
  const stateFile = assertProjectPath(config, path.join(config.runtimeRoot, 'collector-state.json'));
  await assertCollectorPath(config, privateConfig.dataRoot);
  await assertCollectorPath(config, stateFile);
  await assertCollectorPath(config, writerLockFile(config));
  const lock = await acquireLock(config, writerLockFile(config), { kind: 'collector-checkpoint', sourceId: config.sourceId });
  try {
    await assertUpdateWriter(config);
    const published = await effectiveSourceRoot(config), publicBase = baseSourceRoot(config);
    const active = await readJson(path.join(publicBase, 'active.json'));
    const publishedSource = await readJson(path.join(published, 'source.json'));
    const publicationKey = active?.version || (publishedSource ? 'legacy' : null);
    const saved = await readJson(stateFile);
    const privateBase = baseSourceRoot(privateConfig), privateActive = await readJson(path.join(privateBase, 'active.json'));
    // A failed model queue retains all completed private dates. Only a newly
    // published version (for example an explicit repair) reseeds the checkpoint.
    if (!privateActive || !saved || saved.publication_key !== publicationKey) {
      const version = 'collector-v1', root = assertProjectPath(config, path.join(privateBase, 'versions', version));
      await assertCollectorPath(config, root);
      await fs.rm(root, { recursive: true, force: true });
      const source = publishedSource || sourceMetadata(config, dayBoundaryMetadata(config));
      await atomicJson(path.join(root, 'source.json'), source);
      await atomicJson(path.join(privateBase, 'source.json'), source);
      await atomicJson(path.join(root, 'projects.json'), await readJson(path.join(published, 'projects.json'), []));
      const display = await readJson(path.join(published, 'display.json'));
      if (display) await atomicJson(path.join(root, 'display.json'), display);
      const daysRoot = path.join(published, 'days');
      await fs.mkdir(path.join(root, 'days'), { recursive: true });
      for (const file of await fs.readdir(daysRoot).catch(error => { if (error.code === 'ENOENT') return []; throw error; })) {
        if (/^\d{4}-\d{2}-\d{2}\.json$/.test(file)) await atomicJson(path.join(root, 'days', file), await readJson(path.join(daysRoot, file)));
      }
      await atomicJson(path.join(privateBase, 'active.json'), { schema_version: 1, version, timezone: source.timezone, day_boundary_hour: source.day_boundary_hour ?? 0 });
      await atomicJson(stateFile, { schema_version: 1, source_id: config.sourceId, publication_key: publicationKey });
    }
    return privateConfig;
  } finally { await lock.release(); }
}

export async function recordCollectorPublication(config, publication) {
  await atomicJson(await assertCollectorPath(config, path.join(config.runtimeRoot, 'collector-state.json')), { schema_version: 1, source_id: config.sourceId, publication_key: publication.version, published_at: new Date().toISOString() });
}

/** Called before the scanner writes caches or a model can receive any input. */
export async function assertUpdateWriter(config, dependencies = {}) {
  if (config.demoMode) throw Object.assign(new Error('Demo data is frozen.'), { code: 'DEMO_FROZEN' });
  const roots = [baseSourceRoot(config), await effectiveSourceRoot(config)];
  const remote = await (dependencies.readRemoteSnapshot || readRemoteSnapshot)(config);
  if (remote?.root) {
    assertProjectPath(config, remote.root);
    const remoteConfig = { ...config, dataRoot: remote.root, effectiveRoot: undefined };
    roots.push(baseSourceRoot(remoteConfig), await effectiveSourceRoot(remoteConfig));
  }
  for (const root of new Set(roots)) {
    const metadata = await readJson(path.join(root, 'source.json'));
    if (metadata?.writer_id && metadata.writer_id !== config.writerId) throw Object.assign(new Error("Another device owns this source ID. Initialize a separate source for this device."), { code: 'SOURCE_WRITER_CONFLICT' });
  }
}
const defaults = { state: 'idle', phase: '', date: null, completed: 0, total: 0, chunk: 0, chunks: 0, error: null, last_success: null, mode: 'local' };
export async function getStatus(config, { includeRevision = true } = {}) {
  const revision = includeRevision ? await timelineRevision(config, { root: await effectiveSourceRoot(config) }).then(value => ({ timeline_revision: value.data_revision, source_epoch: value.source_epoch })).catch(() => ({ timeline_revision: null, source_epoch: null })) : {};
  let state;
  try { state = await readJson(statusFile(config), defaults); }
  catch { return { ...defaults, ...revision, state: 'failed', phase: 'status_error', error: "Cannot read update status. Published diaries remain available." }; }
  const result = { ...defaults, ...state, ...revision };
  if (!['scanning', 'running'].includes(result.state)) return result;
  const owner = await readJson(writerLockFile(config)).catch(() => null);
  const matching = !result.writer || (owner?.instanceId === result.writer.instanceId && owner?.pid === result.writer.pid);
  if (!matching || !await lockIsActive(config, writerLockFile(config), owner)) {
    return {
      ...result, state: 'failed', phase: 'interrupted', interrupted: true,
      error: "The previous update process exited. Completed diaries are preserved; retry to resume unfinished dates.",
    };
  }
  return result;
}
export async function readDay(config, date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  return readJson(path.join(await effectiveSourceRoot(config), 'days', date + '.json'));
}
export async function readDays(config) {
  const root = path.join(await effectiveSourceRoot(config), 'days');
  const files = await fs.readdir(root).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  const days = [];
  const projects = new Map();
  for (const file of files.sort()) {
    if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(file)) continue;
    const day = await readJson(path.join(root, file));
    days.push({ date: day.date, provisional: day.provisional, coverage: day.coverage, projects: day.projects });
    for (const project of day.projects || []) projects.set(project.project_id, { id: project.project_id, name: project.project_name });
  }
  return { days, projects: [...projects.values()] };
}
export function requestUpdate(config, dependencies = {}) {
  const key = path.resolve(config.dataRoot) + ':' + config.sourceId;
  if (tasks.has(key)) { tasks.get(key).pending = true; return { accepted: false, reason: 'running' }; }
  const entry = { pending: false, promise: null };
  entry.promise = (async () => {
    let result;
    do {
      entry.pending = false;
      result = await executeUpdate(config, dependencies);
    } while (entry.pending);
    return result;
  })().finally(() => tasks.delete(key));
  tasks.set(key, entry);
  entry.promise.catch(() => {});
  return { accepted: true };
}
export async function runUpdate(config, dependencies = {}) {
  requestUpdate(config, dependencies);
  const key = path.resolve(config.dataRoot) + ':' + config.sourceId;
  return tasks.get(key)?.promise;
}
export async function waitForUpdate(config) {
  const key = path.resolve(config.dataRoot) + ':' + config.sourceId;
  return tasks.get(key)?.promise;
}

/** Explicit repairs read the saved source snapshot, never remap raw history. */
export async function runTopicResolution(config, dates, dependencies = {}) {
  if (!Array.isArray(dates) || !dates.length || dates.some(date => !/^\d{4}-\d{2}-\d{2}$/.test(date)) || new Set(dates).size !== dates.length) throw Object.assign(new Error("Invalid topic revision dates."), { code: 'INVALID_RESOLUTION_DATES' });
  const key = path.resolve(config.dataRoot) + ':' + config.sourceId;
  if (tasks.has(key)) throw Object.assign(new Error("A diary update is running. Wait for the current write before revising."), { code: 'LOCKED' });
  const collectSaved = async () => {
    const snapshot = await readJson(path.join(config.runtimeRoot, 'snapshot.json'));
    if (!snapshot || !Array.isArray(snapshot.days) || !Array.isArray(snapshot.projects)) throw Object.assign(new Error("A verified source snapshot is required before revision."), { code: 'TOPIC_SNAPSHOT_MISSING' });
    return snapshot;
  };
  return runUpdate(config, { ...dependencies, collectSnapshot: dependencies.collectSnapshot ?? collectSaved, topicResolutionOnly: true, topicResolutionDates: [...dates].sort() });
}

/** Explicit source reviews remap selected saved dates without rescanning Codex. */
export async function runSummaryRevision(config, dates, dependencies = {}) {
  if (!Array.isArray(dates) || !dates.length || dates.some(date => typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) || new Set(dates).size !== dates.length) throw Object.assign(new Error("Invalid summary revision dates."), { code: 'INVALID_SUMMARY_REVISION_DATES' });
  const key = path.resolve(config.dataRoot) + ':' + config.sourceId;
  if (tasks.has(key)) throw Object.assign(new Error("A diary update is running. Wait for the current write before revising."), { code: 'LOCKED' });
  const notes = dependencies.summaryReviewNotes ?? config.reviewNotes_by_date ?? '';
  let notesByDate;
  if (typeof notes === 'string') notesByDate = Object.fromEntries(dates.map(date => [date, notes]));
  else if (notes && typeof notes === 'object' && !Array.isArray(notes) && [Object.prototype, null].includes(Object.getPrototypeOf(notes)) && Object.entries(notes).every(([date, value]) => /^\d{4}-\d{2}-\d{2}$/.test(date) && typeof value === 'string')) notesByDate = Object.fromEntries(dates.map(date => [date, notes[date] ?? '']));
  else throw Object.assign(new Error("Invalid summary source review notes."), { code: 'INVALID_SUMMARY_REVIEW_NOTES' });
  const collectSaved = async () => {
    const snapshot = await readJson(path.join(config.runtimeRoot, 'snapshot.json'));
    if (!snapshot || !Array.isArray(snapshot.days) || !Array.isArray(snapshot.projects)) throw Object.assign(new Error("A verified source snapshot is required before revision."), { code: 'SUMMARY_SNAPSHOT_MISSING' });
    return snapshot;
  };
  return runUpdate(config, { ...dependencies, collectSnapshot: collectSaved, topicResolutionOnly: false, summaryRevisionOnly: true, summaryRevisionDates: [...dates].sort(), summaryReviewNotes: notesByDate });
}

function sameBase(existing, config, day, identity) {
  const sameModel = existing?.model === config.model || usesLatestLuna(config) && isLunaModel(existing?.model);
  return existing && existing.date === day.date && existing.source_id === config.sourceId && existing.timezone === config.timezone && existing.input_hash === day.inputHash && sameModel && existing.reasoning_effort === config.reasoning && existing.summary_version === identity.summary_version && existing.schema_hash === identity.schema_hash;
}
async function saveRevision(config, existing) {
  if (await latestDiaryOnly(config)) return;
  const encoded = JSON.stringify(existing);
  const fingerprint = crypto.createHash('sha256').update(encoded).digest('hex');
  const destination = assertProjectPath(config, path.join(config.runtimeRoot, 'revisions', existing.date, fingerprint + '.json'));
  await atomicJson(destination, existing);
}
async function saveRegistryRevision(config, registry) {
  if (await latestDiaryOnly(config)) return;
  const fingerprint = crypto.createHash('sha256').update(JSON.stringify(registry)).digest('hex');
  const destination = assertProjectPath(config, path.join(config.runtimeRoot, 'revisions', 'registry', fingerprint + '.json'));
  await atomicJson(destination, registry);
}
function retireStaleTopicRedirects(registry, sourceDays, partialSnapshot) {
  let changed = false;
  const sourceHashes = new Map(sourceDays.map(day => [day.date, day.inputHash]));
  for (const project of registry) {
    if (project.topic_redirect == null) continue;
    const evidence = project.topic_redirect_evidence;
    if (partialSnapshot && !sourceHashes.has(evidence?.date)) continue;
    if (!sourceHashes.has(evidence?.date) || evidence?.source_input_hash !== sourceHashes.get(evidence.date)) {
      delete project.topic_redirect;
      delete project.topic_redirect_evidence;
      changed = true;
    }
  }
  return changed;
}
function retireReviewedTopicRedirects(registry, date) {
  let changed = false;
  for (const project of registry) {
    if (project.topic_redirect != null && project.topic_redirect_evidence?.date === date) {
      delete project.topic_redirect;
      delete project.topic_redirect_evidence;
      changed = true;
    }
  }
  return changed;
}
function resolutionMetadata(value, day) {
  if (!value || value.topic_resolution_version !== TOPIC_RESOLUTION_VERSION || value.topic_resolution_source_input_hash !== day.inputHash || !/^[0-9a-f]{64}$/.test(value.topic_resolution_input_hash ?? '') || !/^[0-9a-f]{64}$/.test(value.topic_resolution_schema_hash ?? '') || !Number.isFinite(Date.parse(value.resolved_at)) || !Array.isArray(value.topic_resolution_receipt_ids) || value.topic_resolution_receipt_ids.some(id => !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) || (value.topic_resolution_aliases != null && !Array.isArray(value.topic_resolution_aliases))) throw Object.assign(new Error("Invalid topic association evidence."), { code: 'INVALID_TOPIC_RESOLUTION_METADATA' });
  return { ...Object.fromEntries(['topic_resolution_version', 'topic_resolution_source_input_hash', 'topic_resolution_input_hash', 'topic_resolution_schema_hash', 'resolved_at', 'topic_resolution_receipt_ids'].map(key => [key, value[key]])), topic_resolution_aliases: value.topic_resolution_aliases ?? [] };
}
function applyPublishedAliases(registry, metadata, day) {
  applyTopicRedirects(registry, metadata.topic_resolution_aliases, { date: day.date, version: metadata.topic_resolution_version, source_input_hash: day.inputHash, summary_input_hash: metadata.topic_resolution_input_hash, receipt_ids: metadata.topic_resolution_receipt_ids });
}
/** An adapter may explicitly retire dates emptied by a verified record correction. */
function retiredSourceDates(snapshot) {
  const dates = snapshot.retired_dates === undefined ? [] : snapshot.retired_dates;
  const active = new Set(snapshot.days.map(day => day.date));
  if (!Array.isArray(dates) || new Set(dates).size !== dates.length || dates.some(date => typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date || active.has(date))) throw Object.assign(new Error("Retired diary dates are invalid or still contain records in the source snapshot."), { code: 'INVALID_RETIRED_SOURCE_DATES' });
  return [...dates].sort();
}
async function executeUpdate(config, dependencies) {
  let lock;
  let status = { ...defaults, ...(await getStatus(config)), error: null, completed: 0, chunk: 0, chunks: 0 };
  let statusWrites = Promise.resolve();
  const publishStatus = async patch => {
    status = { ...status, ...patch, updated_at: new Date().toISOString() };
    const snapshot = structuredClone(status);
    statusWrites = statusWrites.catch(() => {}).then(() => atomicJson(statusFile(config), snapshot));
    await statusWrites;
    // Explicit full refresh forwards this collection's measured counters/activity.
    // A reporting failure must not discard a resumable native update.
    if (dependencies.onProgress) await Promise.resolve().then(() => dependencies.onProgress(snapshot)).catch(() => {});
  };
  try {
    lock = await acquireLock(config, writerLockFile(config), { kind: 'diary-writer', sourceId: config.sourceId });
    await assertUpdateWriter(config, dependencies);
    if (!dependencies.summarizeDay) await resolveProcessingModel(config, { refresh: true });
    await publishStatus({ state: 'scanning', phase: 'scan', date: null, interrupted: false, scope: dependencies.summaryRevisionOnly ? { kind: 'summary-revision', dates: dependencies.summaryRevisionDates } : dependencies.topicResolutionOnly ? { kind: 'topic-resolution', dates: dependencies.topicResolutionDates } : null, writer: { pid: lock.pid, instanceId: lock.instanceId }, scan: { phase: 'scanning', completed: 0, total: 0 } });
    let lastScanWrite = 0;
    const snapshot = await (dependencies.collectSnapshot || (await getAgent(config)).collect)(config, { onProgress: progress => {
      status = { ...status, scan: progress, updated_at: new Date().toISOString() };
      if (Date.now() - lastScanWrite >= 250 || progress.completed === progress.total) {
        lastScanWrite = Date.now();
        return publishStatus({ scan: progress });
      }
    } });
    const retiredDates = retiredSourceDates(snapshot);
    if (!snapshot.days.length && snapshot.errors?.length) throw new Error("Source history could not be read completely. No diary was generated.");
    const boundary = dayBoundaryMetadata(config), publishedRoot = await effectiveSourceRoot(config);
    const baseRoot = baseSourceRoot(config), active = await readJson(path.join(baseRoot, 'active.json'));
    const publishedBoundary = active?.day_boundary_hour ?? 0;
    const migration = publishedBoundary !== boundary.day_boundary_hour || Boolean(active && active.timezone !== config.timezone);
    if (snapshot.day_boundary_hour != null && snapshot.day_boundary_hour !== boundary.day_boundary_hour) throw Object.assign(new Error("The source snapshot day boundary differs from the current configuration."), { code: 'SNAPSHOT_BOUNDARY_MISMATCH' });
    if (migration && (dependencies.summaryRevisionOnly || dependencies.topicResolutionOnly)) throw Object.assign(new Error("Complete the day boundary migration before revising individual dates."), { code: 'BOUNDARY_MIGRATION_REQUIRED' });
    const version = boundary.day_boundary_hour === 4 && config.timezone === 'Asia/Shanghai' ? 'day-0400-v1' : `day-${String(boundary.day_boundary_hour).padStart(2, '0')}00-v1`;
    const writeRoot = migration ? assertProjectPath(config, path.join(baseRoot, 'versions', version)) : publishedRoot;
    const applyRetirement = retiredDates.length && !dependencies.summaryRevisionOnly && !dependencies.topicResolutionOnly;
    if (applyRetirement && !inside(config.runtimeRoot, writeRoot)) throw Object.assign(new Error("Date retirement can only update private collector checkpoints. Publish public diaries through the publication workflow."), { code: 'SOURCE_RETIREMENT_REQUIRES_PRIVATE_COLLECTOR' });
    config = { ...config, effectiveRoot: writeRoot, lunaOperationPinned: true };
    if (migration) await publishStatus({ scope: { kind: 'day-boundary-migration', ...boundary }, migration: { version, state: 'candidate', reused: 0, recomputed: 0 } });
    const identity = await summaryIdentity(config);
    await atomicJson(path.join(config.runtimeRoot, 'scan-report.json'), { ...snapshot.stats, errors: snapshot.errors, scanned_at: new Date().toISOString() });
    const registryFile = path.join(sourceRoot(config), 'projects.json');
    const previousRegistry = await readJson(registryFile, await readJson(path.join(publishedRoot, 'projects.json'), []));
    const registry = structuredClone(previousRegistry);
    let sourceDays = [...snapshot.days].sort((a, b) => a.date.localeCompare(b.date));
    if (new Set(sourceDays.map(day => day.date)).size !== sourceDays.length) throw Object.assign(new Error("The source snapshot contains duplicate dates."), { code: 'DUPLICATE_SOURCE_DATE' });
    const selectedDates = dependencies.summaryRevisionOnly ? dependencies.summaryRevisionDates : dependencies.topicResolutionOnly ? dependencies.topicResolutionDates : null;
    if (selectedDates?.some(date => !sourceDays.some(day => day.date === date))) throw Object.assign(new Error("The revision date is absent from the verified source snapshot."), { code: dependencies.summaryRevisionOnly ? 'SUMMARY_DATE_NOT_FOUND' : 'TOPIC_DATE_NOT_FOUND' });
    const retiredRedirects = retireStaleTopicRedirects(registry, sourceDays, dependencies.partialSnapshot);
    const nameableProjectIds = new Set(sourceDays.filter(day => !selectedDates || selectedDates.includes(day.date)).flatMap(day => (day.messages || []).map(message => message.projectId)));
    for (const project of snapshot.projects) {
      if (project.name === null && !nameableProjectIds.has(project.id)) continue;
      const existing = registry.find(item => item.id === project.id);
      if (!existing) registry.push(project);
      else {
        existing.paths = [...new Set([...(existing.paths || []), ...(project.paths || [])])];
        // Only a confirmed Work storage name is obsolete. Preserve this same
        // project's readable diary name; otherwise prefer its native readable
        // name, or let the configured summarizer name an unnamed virtual root.
        if (nameableProjectIds.has(project.id) && isWorkStorageProjectName(existing.name, project.paths) &&
          (project.name === null || (typeof project.name === 'string' && project.name.trim() && !isOpaqueProjectName(project.name)))) existing.name = project.name;
      }
    }
    validateTopicRedirects(registry);
    if (retiredRedirects) {
      // The writer lock is held. Save the exact old registry before retiring
      // hints derived from a changed source, including when later models fail.
      await saveRegistryRevision(config, previousRegistry);
      await atomicJson(registryFile, registry);
    }
    const today = diaryDate(new Date(), config.timezone, dayBoundaryHour(config));
    const pending = [];
    let alreadyDone = 0;
    if (selectedDates) {
      const selected = new Set(selectedDates);
      sourceDays = sourceDays.filter(day => selected.has(day.date));
    }
    for (const day of sourceDays) {
      let existing = await readDay(config, day.date);
      if (migration && !sameBase(existing, config, day, identity)) existing = await readJson(path.join(publishedRoot, 'days', day.date + '.json'));
      if (existing) for (const project of existing.projects || []) {
        const registered = registry.find(item => item.id === project.project_id);
        if (!registered) registry.push({ id: project.project_id, name: project.project_name, paths: [] });
        else if (registered.name === null && !isOpaqueProjectName(project.project_name)) registered.name = project.project_name;
      }
      if (dependencies.summaryRevisionOnly) {
        pending.push({ day, existing, kind: 'summarize' });
        continue;
      }
      let matches = sameBase(existing, config, day, identity);
      if (matches) {
        try { validateSourceSummary(day, registry, existing.projects); }
        catch { matches = false; }
      }
      if (matches && topicResolutionCurrent(existing, day)) applyPublishedAliases(registry, resolutionMetadata(existing, day), day);
      if (matches && hasTopics(existing.projects,day) && !topicResolutionCurrent(existing, day)) {
        pending.push({ day, existing, kind: 'resolve-topics' });
      } else if (matches) {
        alreadyDone++;
        if (migration || existing.provisional !== (day.date === today) || JSON.stringify(existing.coverage) !== JSON.stringify(day.coverage) || (existing.day_boundary_hour ?? 0) !== boundary.day_boundary_hour) {
          await saveRevision(config, existing);
          existing.provisional = day.date === today;
          existing.coverage = day.coverage;
          Object.assign(existing, boundary);
          await atomicJson(path.join(sourceRoot(config), 'days', day.date + '.json'), existing);
        }
      } else pending.push({ day, existing, kind: dependencies.topicResolutionOnly ? 'invalid-base' : 'summarize' });
    }
    if (!dependencies.summaryRevisionOnly) await atomicJson(registryFile, registry);
    await publishStatus({ state: pending.length ? 'running' : 'completed', phase: pending.length ? 'summarize' : 'done', completed: alreadyDone, total: sourceDays.length, snapshot: snapshot.stats, errors: snapshot.errors, ...(migration ? { migration: { version, state: 'candidate', reused: alreadyDone, recomputed: pending.filter(task => task.kind === 'summarize').length } } : {}) });
    let prepared = false;
    const prepare = async () => { if (!prepared) { await prepareModel(config); prepared = true; } };
    const onProgress = progress => { publishStatus(progress).catch(() => {}); };
    for (const task of pending) {
      const { day, existing, kind } = task;
      await publishStatus({ state: 'running', phase: kind === 'resolve-topics' ? 'resolving_topics' : 'summarize', date: day.date, chunk: 0, chunks: 0 });
      if (kind === 'invalid-base') throw Object.assign(new Error("The published diary does not match the source snapshot or summary identity. No revision was applied."), { code: 'TOPIC_RESOLUTION_BASE_MISMATCH' });
      const taskConfig = dependencies.summaryRevisionOnly ? { ...config, summaryCacheNamespace: SUMMARY_REVISION_CACHE_NAMESPACE, summaryReviewNotes: dependencies.summaryReviewNotes[day.date] ?? '' } : config;
      const workingRegistry = dependencies.summaryRevisionOnly ? structuredClone(registry) : registry;
      // A same-source explicit review must not inherit its own old topic judgment.
      // Keep its public registry intact until every model and validator succeeds.
      const reviewedRedirects = dependencies.summaryRevisionOnly && retireReviewedTopicRedirects(workingRegistry, day.date);
      let result;
      if (kind === 'resolve-topics') result = { projects: structuredClone(existing.projects), receipts: [] };
      else {
        if (!dependencies.summarizeDay) await prepare();
        result = await (dependencies.summarizeDay || summarizeDay)(taskConfig, day, workingRegistry, { onProgress, ...(dependencies.summaryRevisionOnly ? { reviewNotes: taskConfig.summaryReviewNotes } : {}) });
      }
      if (!Array.isArray(result.projects) || !result.projects.length) throw new Error("The daily summary produced no valid projects.");
      validateSourceSummary(day, workingRegistry, result.projects);
      let topicMetadata = null;
      if (hasTopics(result.projects,day)) {
        if (!dependencies.resolveTopics) await prepare();
        result = await (dependencies.resolveTopics || resolveTopics)(taskConfig, day, result.projects, workingRegistry, { onProgress });
        topicMetadata = resolutionMetadata(result.topicResolution, day);
        validateSourceSummary(day, workingRegistry, result.projects);
      }
      const nextRegistry = structuredClone(workingRegistry);
      for (const project of result.projects) {
        const existingProject = nextRegistry.find(item => item.id === project.project_id);
        if (!existingProject) nextRegistry.push({ id: project.project_id, name: project.project_name, paths: [] });
        else if (existingProject.name == null) existingProject.name = project.project_name;
      }
      if (topicMetadata) applyPublishedAliases(nextRegistry, topicMetadata, day);
      const finalDay = kind === 'resolve-topics' ? {
        ...existing, provisional: day.date === today, coverage: day.coverage, projects: result.projects, ...topicMetadata, ...boundary,
      } : {
        schema_version: 1, source_id: config.sourceId, date: day.date, timezone: config.timezone,
        input_hash: day.inputHash, generated_at: new Date().toISOString(), model: config.model, reasoning_effort: config.reasoning,
        provisional: day.date === today, coverage: day.coverage, ...identity, projects: result.projects, ...topicMetadata, ...boundary,
      };
      throwIfCancelled(config);
      const destination = assertProjectPath(config, path.join(sourceRoot(config), 'days', day.date + '.json'));
      if (reviewedRedirects) await saveRegistryRevision(config, await readJson(registryFile, []));
      if (existing) await saveRevision(config, existing);
      await atomicJson(destination, finalDay);
      await atomicJson(registryFile, nextRegistry);
      registry.splice(0, registry.length, ...nextRegistry);
      await atomicJson(path.join(sourceRoot(config), 'source.json'), sourceMetadata(config, boundary));
      await publishStatus({ completed: status.completed + 1, last_success: new Date().toISOString(), chunk: 0, chunks: 0 });
    }
    if (migration) {
      // Never expose mixed midnight/04:00 results. A failed queue keeps the old
      // pointer; completed candidates remain private and reusable on restart.
      for (const day of sourceDays) {
        const saved = await readDay(config, day.date);
        if (!sameBase(saved, config, day, identity) || saved.day_boundary_hour !== boundary.day_boundary_hour) throw Object.assign(new Error("The candidate diary version is incomplete. The previous active version is preserved."), { code: 'INCOMPLETE_BOUNDARY_CANDIDATE' });
        validateSourceSummary(day, registry, saved.projects);
        if (hasTopics(saved.projects,day) && !topicResolutionCurrent(saved, day)) throw Object.assign(new Error("Topic association in the candidate diary is incomplete."), { code: 'INCOMPLETE_BOUNDARY_CANDIDATE' });
      }
      const liveDates = new Set(sourceDays.map(day => day.date));
      const candidateDays = path.join(writeRoot, 'days');
      for (const file of await fs.readdir(candidateDays).catch(error => { if (error.code === 'ENOENT') return []; throw error; })) {
        if (/^\d{4}-\d{2}-\d{2}\.json$/.test(file) && !liveDates.has(file.slice(0, -5))) await fs.rm(assertProjectPath(config, path.join(candidateDays, file)));
      }
      await atomicJson(path.join(writeRoot, 'source.json'), sourceMetadata(config, boundary));
      await atomicJson(path.join(writeRoot, 'migration.json'), { schema_version: 1, version, ...boundary, timezone: config.timezone, published_at: new Date().toISOString(), total: sourceDays.length, reused: alreadyDone, dates: sourceDays.map(day => ({ date: day.date, input_hash: day.inputHash })) });
      await atomicJson(path.join(baseRoot, 'active.json'), { schema_version: 1, version, timezone: config.timezone, ...boundary, published_at: new Date().toISOString() });
      await publishStatus({ migration: { ...status.migration, state: 'published' } });
    }
    // Keep old dates available until every replacement date and validator has
    // succeeded. Partial snapshots never imply deletion of other unseen dates.
    if (applyRetirement) for (const date of retiredDates) {
      throwIfCancelled(config);
      const file = await assertCollectorPath(config, path.join(writeRoot, 'days', date + '.json'));
      const existing = await readJson(file);
      if (existing) await saveRevision(config, existing);
      await fs.rm(file, { force: true });
    }
    if (!dependencies.summaryRevisionOnly && !dependencies.topicResolutionOnly) {
      const receiptFile = await assertCollectorPath(config, path.join(config.runtimeRoot, 'collector-retirements.json'));
      if (snapshot.retired_dates !== undefined || await readJson(receiptFile)) await atomicJson(receiptFile, { schema_version: 1, source_id: config.sourceId, writer_id: config.writerId || null, collector_root: writeRoot, retired_dates: retiredDates });
    }
    await publishStatus({ state: 'completed', phase: 'done', date: null, chunk: 0, chunks: 0 });
    return status;
  } catch (error) {
    if (error.code !== 'LOCKED') {
      const context = { ...status };
      let statusError = null;
      try { await publishStatus({ state: 'failed', phase: 'error', error: safeError(error) }); }
      catch (failure) { statusError = failure; }
      await recordUpdateError(config, error, context, statusError);
    }
    throw error;
  } finally { await statusWrites.catch(() => {}); if (lock) await lock.release(); }
}
function safeError(error) {
  const message = String(error?.message || "Update failed.");
  if (/token|bearer|sk-|eyJ[A-Za-z0-9]/i.test(message)) return "The model call failed. Check the local runtime status.";
  return message.slice(0, 600);
}

function errorMetadata(error) {
  const code = /^[A-Z][A-Z0-9_]{1,63}$/.test(String(error?.code || '')) ? error.code : 'UPDATE_FAILED';
  const filesystem = ['EACCES', 'EPERM', 'EBUSY', 'ENOENT', 'EIO', 'ENOSPC', 'EROFS'].includes(code);
  const allowed = ['transient', 'permanent', 'configuration', 'authentication', 'model_unavailable', 'usage_limit', 'process', 'schema'];
  const category = filesystem ? 'filesystem' : allowed.includes(error?.category) ? error.category : 'update';
  // Deliberately omit exception messages and stacks: either can embed source text.
  return { code, category, message: filesystem ? 'Local file operation failed.' : 'Update execution failed.' };
}

async function recordUpdateError(config, error, status, statusError = null) {
  const diagnostic = {
    schema_version: 1, source_id: config.sourceId, recorded_at: new Date().toISOString(), pid: process.pid,
    phase: /^[a-z_]{1,40}$/.test(String(status.phase || '')) ? status.phase : 'update',
    date: /^\d{4}-\d{2}-\d{2}$/.test(String(status.date || '')) ? status.date : null,
    completed: Number.isSafeInteger(status.completed) ? status.completed : 0,
    total: Number.isSafeInteger(status.total) ? status.total : 0,
    error: errorMetadata(error), status_write_failed: Boolean(statusError),
    status_error: statusError ? errorMetadata(statusError) : null,
  };
  try {
    const directory = assertProjectPath(config, path.join(config.runtimeRoot, 'update-errors'));
    await fs.mkdir(directory, { recursive: true });
    // Immutable, unique files avoid replacing the locked status filename.
    await fs.writeFile(path.join(directory, crypto.randomUUID() + '.json'), JSON.stringify(diagnostic, null, 2) + '\n', { flag: 'wx', encoding: 'utf8', mode: 0o600 });
  } catch (failure) {
    try { process.stderr.write(JSON.stringify({ application: 'aidiary', diagnostic, diagnostic_write_error: errorMetadata(failure) }) + '\n'); }
    catch { /* Diagnostics must never replace the original update exception. */ }
  }
}
