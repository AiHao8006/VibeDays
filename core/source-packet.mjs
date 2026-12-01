import { normalizeRepositoryIdentity } from '../shared/repository-identity.mjs';
export { normalizeRepositoryIdentity } from '../shared/repository-identity.mjs';
import { publishedRoot, publishedPath, publishedRelative, isRecordsLayout } from './data-layout.mjs';
import fs from 'node:fs/promises';
import { latestDiaryOnly, compactSourceDirectory } from './diary-retention.mjs';
import { throwIfCancelled } from './cancellation.mjs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { acquireLock, assertProjectPath, atomicJson, DAY_BOUNDARY_VERSION, hash, inside, readJson } from './common.mjs';
import { getAgent } from './extensions.mjs';
import { validateTopicRedirects } from './topic-resolution.mjs';
import { addPacketUserMessageCounts, loadUserCountMaterials } from './user-count-backfill.mjs';
import { messageTimeAnchor } from './message-time-anchors.mjs';

const execFileAsync = promisify(execFile);
export const SOURCE_PROTOCOL_VERSION = 1;
const safeId = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,127}$/i.test(value);
const safeSourceId = value => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,79}$/.test(value);
const MAX_JSON_BYTES = 64 * 1024 * 1024;
const validVersion = value => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,79}$/.test(value);
const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const plain = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const fail = (code, text = "Invalid source publication data.") => Object.assign(new Error(text), { code });
const baseRoot = config => assertProjectPath(config, publishedPath(config, 'sources', config.sourceId));
const writerLock = config => path.join(config.dataRoot, '.runtime', config.sourceId, 'writer.lock');
const boundary = { timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION };
const DAYS_FIELDS = new Set(['schema_version', 'source_id', 'date', 'timezone', 'input_hash', 'generated_at', 'model', 'reasoning_effort', 'provisional', 'coverage', 'summary_version', 'schema_hash', 'projects', 'day_boundary_hour', 'day_boundary_version', 'topic_resolution_version', 'topic_resolution_source_input_hash', 'topic_resolution_input_hash', 'topic_resolution_schema_hash', 'resolved_at', 'topic_resolution_receipt_ids', 'topic_resolution_aliases', 'membership_repair']);
const ROW_FIELDS = new Set(['project_id', 'project_name', 'brief', 'work', 'results', 'blockers', 'next_steps', 'source_refs']);
const ROOT_FILES = new Set(['source.json', 'projects.json', 'display.json', 'migration.json', 'membership-repair.json', 'publication.json']);
function requireKeys(value, allowed) { if (!plain(value) || Object.keys(value).some(key => !allowed.has(key))) throw fail('UNEXPECTED_SOURCE_FIELD'); }
function text(value, maximum = 128) { return typeof value === 'string' && value.trim().length > 0 && [...value].length <= maximum; }
function validateCollectionCheckpoint(checkpoint) {
  requireKeys(checkpoint, new Set(['endpoint_sha256', 'through']));
  if (typeof checkpoint.endpoint_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(checkpoint.endpoint_sha256) || typeof checkpoint.through !== 'string' || !Number.isFinite(Date.parse(checkpoint.through)) || new Date(checkpoint.through).toISOString() !== checkpoint.through) throw fail('INVALID_SOURCE_COLLECTION_CHECKPOINT');
}
function validateRetiredDates(value, days) {
  if (!Array.isArray(value) || new Set(value).size !== value.length || value.some(date => !validDate(date) || days.some(day => day.date === date))) throw fail('INVALID_RETIRED_SOURCE_DATES');
  return value;
}
async function acquireSourceLock(config, kind) {
  if (!safeSourceId(config.sourceId)) throw fail('INVALID_SOURCE_IDENTITY');
  await assertNoLinks(config.workspaceRoot, writerLock(config));
  return acquireLock(config, writerLock(config), { kind, sourceId: config.sourceId });
}
function rejectPrivateMaterial(value) {
  const forbidden = new Set(['messages', 'raw_messages', 'raw_message', 'raw_history', 'prompt', 'prompt_text', 'input_prompt', 'input_text', 'snapshot', 'cache', 'auth', 'auth_json', 'tokens', 'access_token', 'refresh_token', 'api_key', 'openai_api_key', 'password', 'secret', 'credentials']);
  let count = 0;
  function visit(item, depth = 0) {
    if (++count > 250000 || depth > 64) throw fail('SOURCE_JSON_LIMIT');
    if (typeof item === 'string') {
      if (/\b(?:sk-|xai-|gh[pousr]_|github_pat_)[A-Za-z0-9_-]{16,}\b|\bBearer\s+[A-Za-z0-9._-]{16,}|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/i.test(item)) throw fail('PRIVATE_SOURCE_MATERIAL', "Publication data contains raw material or credentials. Clean the source output first.");
    } else if (item && typeof item === 'object') {
      for (const [key, child] of Object.entries(item)) {
        if (!Array.isArray(item) && forbidden.has(key.toLowerCase().replaceAll('-', '_'))) throw fail('PRIVATE_SOURCE_MATERIAL', "Publication data contains raw material or credentials. Clean the source output first.");
        visit(child, depth + 1);
      }
    }
  }
  visit(value);
}
async function readPublicJson(file, fallback = null) {
  const info = await fs.lstat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!info) return fallback;
  if (info.isSymbolicLink()) throw fail('SOURCE_SYMLINK');
  if (!info.isFile() || info.size > MAX_JSON_BYTES) throw fail('SOURCE_JSON_LIMIT');
  const value = await readJson(file, fallback);
  rejectPrivateMaterial(value);
  return value;
}

/** Identity lives in each device's ignored local config; never copy it to another writer. */
export function createSourceIdentity({ kind, label = '', sourceId = null, writerId = null } = {}) {
  if (!safeId(kind)) throw fail('INVALID_SOURCE_KIND');
  const result = { sourceId: sourceId || `${kind.replace(/-local$/, '')}-${crypto.randomUUID().slice(0, 12)}`, sourceKind: kind, sourceLabel: label || kind, writerId: writerId || crypto.randomUUID() };
  if (!safeSourceId(result.sourceId) || !safeId(result.writerId) || !text(result.sourceLabel, 100)) throw fail('INVALID_SOURCE_IDENTITY');
  return result;
}

async function assertNoLinks(root, target) {
  const absoluteRoot = path.resolve(root), absolute = path.resolve(target);
  if (!inside(absoluteRoot, absolute)) throw fail('SOURCE_PATH_ESCAPE', "The source path is outside this project.");
  const relative = path.relative(absoluteRoot, absolute);
  let current = absoluteRoot;
  for (const part of ['', ...relative.split(path.sep).filter(Boolean)]) {
    if (part) current = path.join(current, part);
    const info = await fs.lstat(current).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (info?.isSymbolicLink()) throw fail('SOURCE_SYMLINK', "The source publication directory cannot contain symbolic links.");
    if (!info) break;
    if (!inside(absoluteRoot, await fs.realpath(current))) throw fail('SOURCE_PATH_ESCAPE');
  }
}
async function checkedWrite(config, target, value) {
  throwIfCancelled(config);
  assertProjectPath(config, target);
  await assertNoLinks(config.workspaceRoot, target);
  rejectPrivateMaterial(value);
  await atomicJson(target, value);
}
async function currentRoot(base) {
  const active = await readPublicJson(path.join(base, 'active.json'));
  if (!active) return { root: base, active: null };
  if (active.schema_version !== 1 || !validVersion(active.version)) throw fail('INVALID_ACTIVE_SOURCE');
  return { root: path.join(base, 'versions', active.version), active };
}
function validateSource(source, sourceId, { legacy = false } = {}) {
  requireKeys(source, new Set(['schema_version', 'protocol_version', 'source_id', 'kind', 'label', 'writer_id', 'timezone', 'day_boundary_hour', 'day_boundary_version', 'source_binding']));
  if (!plain(source) || source.schema_version !== 1 || source.source_id !== sourceId || !safeSourceId(sourceId) || !safeId(source.kind) || source.timezone !== 'Asia/Shanghai') throw fail('INVALID_SOURCE_METADATA');
  if (source.writer_id != null && !safeId(source.writer_id)) throw fail('INVALID_WRITER_ID');
  if (source.source_binding !== undefined) {
    requireKeys(source.source_binding, new Set(['source_id', 'writer_id']));
    if (!safeSourceId(source.source_binding.source_id) || !safeId(source.source_binding.writer_id)) throw fail('INVALID_SOURCE_BINDING');
  }
  if (!legacy && (!safeId(source.writer_id) || source.protocol_version !== 1 || source.day_boundary_hour !== 4 || source.day_boundary_version !== DAY_BOUNDARY_VERSION)) throw fail('SOURCE_BOUNDARY_MISMATCH');
  if (source.day_boundary_hour != null && ![0, 4].includes(source.day_boundary_hour)) throw fail('SOURCE_BOUNDARY_MISMATCH');
  if (source.label != null && !text(source.label, 100)) throw fail('INVALID_SOURCE_LABEL');
  const rawFields = ['messages', 'auth', 'tokens', 'prompt', 'snapshot', 'cache'];
  if (rawFields.some(key => Object.hasOwn(source, key))) throw fail('UNEXPECTED_SOURCE_FIELD');
}
function validateRegistry(registry) {
  if (!Array.isArray(registry) || registry.length > 10000) throw fail('INVALID_PROJECT_REGISTRY');
  const ids = new Set();
  for (const project of registry) {
    requireKeys(project, new Set(['id', 'name', 'paths', 'kind', 'topic_redirect', 'topic_redirect_evidence', 'repository', 'logical_project_id', 'codex_project_id']));
    if (!plain(project) || !safeId(project.id) || !text(project.name, 100) || ids.has(project.id) || !Array.isArray(project.paths) || project.paths.some(item => typeof item !== 'string') || ['messages', 'prompt', 'cache', 'auth'].some(key => Object.hasOwn(project, key))) throw fail('INVALID_PROJECT_REGISTRY');
    ids.add(project.id);
    if (project.repository != null && normalizeRepositoryIdentity('https://' + project.repository) !== project.repository) throw fail('INVALID_REPOSITORY_IDENTITY');
    if (project.logical_project_id != null && !text(project.logical_project_id, 300)) throw fail('INVALID_PROJECT_LINK');
  }
  validateTopicRedirects(registry);
  return ids;
}
function validateDay(day, sourceId, registry, { legacy = false, expectedHour = 4 } = {}) {
  requireKeys(day, DAYS_FIELDS);
  if (day.schema_version !== 1 || day.source_id !== sourceId || !validDate(day.date) || day.timezone !== 'Asia/Shanghai' || !text(day.input_hash, 256) || !Number.isFinite(Date.parse(day.generated_at)) || !text(day.model, 200) || !text(day.reasoning_effort, 100) || typeof day.provisional !== 'boolean' || !plain(day.coverage) || !['complete', 'partial', 'unknown'].includes(day.coverage.status) || !Array.isArray(day.projects) || !day.projects.length) throw fail('INVALID_SOURCE_DAY');
  if (!legacy && (day.day_boundary_hour !== 4 || day.day_boundary_version !== DAY_BOUNDARY_VERSION)) throw fail('SOURCE_BOUNDARY_MISMATCH');
  if (legacy && (day.day_boundary_hour ?? 0) !== expectedHour) throw fail('SOURCE_BOUNDARY_MISMATCH');
  const ids = new Set();
  for (const row of day.projects) {
    requireKeys(row, ROW_FIELDS);
    if (!registry.has(row.project_id) || !text(row.project_name, 100) || !text(row.brief, 280) || ids.has(row.project_id)) throw fail('INVALID_SUMMARY_PROJECT');
    ids.add(row.project_id);
    for (const key of ['work', 'results', 'blockers', 'next_steps']) if (!Array.isArray(row[key]) || row[key].length > 24 || row[key].some(item => !text(item, 400))) throw fail('INVALID_SUMMARY_PROJECT');
    if (!Array.isArray(row.source_refs) || !row.source_refs.length || row.source_refs.some(item => !text(item, 128))) throw fail('INVALID_SUMMARY_PROJECT');
  }
}
const displayFields = new Set(['protocol_version', 'source_id', 'timezone', 'day_boundary_hour', 'day_boundary_version', 'projects', 'anchors']);
const displayProjectFields = new Set(['project_id', 'kind', 'codex_project_id', 'membership_status', 'pinned', 'pinned_order', 'latest_activity', 'order', 'repository', 'logical_project_id']);
const anchorFields = new Set(['summary_hash', 'input_hash', 'fraction', 'source', 'approximate', 'count', 'kind', 'membership_status']);
function validateDisplay(display, sourceId, registry, days, { partial = false } = {}) {
  requireKeys(display, displayFields);
  if (display.protocol_version !== 1 || display.source_id !== sourceId || display.timezone !== 'Asia/Shanghai' || display.day_boundary_hour !== 4 || display.day_boundary_version !== DAY_BOUNDARY_VERSION || !Array.isArray(display.projects) || !plain(display.anchors)) throw fail('INVALID_SOURCE_DISPLAY');
  const seen = new Set();
  for (const row of display.projects) {
    requireKeys(row, displayProjectFields);
    if (!registry.has(row.project_id) || seen.has(row.project_id) || !['codex_project', 'external', 'unknown'].includes(row.kind)) throw fail('INVALID_SOURCE_DISPLAY');
    seen.add(row.project_id);
    if (row.repository != null && normalizeRepositoryIdentity('https://' + row.repository) !== row.repository) throw fail('INVALID_REPOSITORY_IDENTITY');
    if (row.logical_project_id != null && !text(row.logical_project_id, 300)) throw fail('INVALID_PROJECT_LINK');
  }
  if (!partial && seen.size !== registry.size) throw fail('INCOMPLETE_SOURCE_DISPLAY');
  const byDate = new Map(days.map(day => [day.date, day]));
  for (const [date, anchors] of Object.entries(display.anchors)) {
    const day = byDate.get(date);
    if (!validDate(date) || !day || !plain(anchors)) throw fail('INVALID_DISPLAY_ANCHOR');
    for (const [projectId, anchor] of Object.entries(anchors)) {
      requireKeys(anchor, anchorFields);
      const row = day.projects.find(project => project.project_id === projectId);
      if (!row || anchor.summary_hash !== hash(row) || anchor.input_hash !== day.input_hash || !Number.isFinite(anchor.fraction) || anchor.fraction < 0 || anchor.fraction > 1 || !['missing', 'message', 'session', 'producer'].includes(anchor.source) || typeof anchor.approximate !== 'boolean' || !Number.isSafeInteger(anchor.count) || anchor.count < 0 || !['codex_project', 'external', 'unknown'].includes(anchor.kind)) throw fail('INVALID_DISPLAY_ANCHOR');
    }
  }
}

async function readSourceVersion(root, sourceId, { requireManifest = false, active = false } = {}) {
  await assertNoLinks(root, root);
  const source = await readPublicJson(path.join(root, 'source.json'));
  const registry = await readPublicJson(path.join(root, 'projects.json'));
  if (!source || !registry) throw fail('SOURCE_NOT_PUBLISHED', "This source has no diaries ready for publication.");
  validateSource(source, sourceId, { legacy: true });
  const ids = validateRegistry(registry), days = [], files = [];
  for (const name of await fs.readdir(root)) {
    const target = path.join(root, name), info = await fs.lstat(target);
    if (info.isSymbolicLink()) throw fail('SOURCE_SYMLINK');
    if (name === 'days') {
      if (!info.isDirectory()) throw fail('INVALID_SOURCE_TREE');
      for (const file of (await fs.readdir(target)).sort()) {
        const dayFile = path.join(target, file), dayInfo = await fs.lstat(dayFile);
        if (dayInfo.isSymbolicLink()) throw fail('SOURCE_SYMLINK');
        if (!dayInfo.isFile() || !/^\d{4}-\d{2}-\d{2}\.json$/.test(file)) throw fail('UNEXPECTED_SOURCE_FILE');
        const day = await readPublicJson(dayFile);
        validateDay(day, sourceId, ids, { legacy: true, expectedHour: source.day_boundary_hour ?? 0 });
        if (file !== day.date + '.json') throw fail('INVALID_SOURCE_DAY');
        days.push(day); files.push(dayFile);
      }
    } else if (ROOT_FILES.has(name)) {
      if (!info.isFile()) throw fail('UNEXPECTED_SOURCE_FILE');
      const value = await readPublicJson(target);
      if (!value) throw fail('INVALID_SOURCE_TREE');
      files.push(target);
    } else if (!(['active.json', 'versions'].includes(name) && path.basename(root) === sourceId && path.basename(path.dirname(root)) === 'sources')) throw fail('UNEXPECTED_SOURCE_FILE');
  }
  if (!days.length) throw fail('SOURCE_NOT_PUBLISHED');
  const markers = await Promise.all(['publication.json', 'migration.json', 'membership-repair.json'].map(name => readPublicJson(path.join(root, name))));
  if (requireManifest && !markers.some(Boolean)) throw fail('INCOMPLETE_SOURCE_VERSION');
  for (const marker of markers.filter(Boolean)) {
    if (marker.schema_version !== 1 || marker.version !== path.basename(root) || !Number.isFinite(Date.parse(marker.published_at))) throw fail('INCOMPLETE_SOURCE_VERSION');
    if (!active && Array.isArray(marker.dates)) {
      const dates = marker.dates.map(item => typeof item === 'string' ? item : item.date);
      if (dates.some(date => !days.some(day => day.date === date))) throw fail('INCOMPLETE_SOURCE_VERSION');
    }
    if (marker.retired_dates !== undefined || marker.retirement_hash !== undefined) {
      validateRetiredDates(marker.retired_dates, days);
      if (marker.retirement_hash !== hash(marker.retired_dates)) throw fail('INVALID_RETIRED_SOURCE_DATES');
    }
    if (marker.collection_checkpoint !== undefined) validateCollectionCheckpoint(marker.collection_checkpoint);
  }
  const display = await readPublicJson(path.join(root, 'display.json'));
  if (display) {
    // The local engine may publish another day before its next display refresh.
    // Downloads/capture always validate hashes and never treat old anchors as evidence.
    validateDisplay(display, sourceId, ids, days, { partial: true });
  }
  return { root, source, registry, days, display, files, publication: markers[0] };
}

/** Read a source's active collection cursor without using its private writer state. */
export async function readPublishedSourceCollection(dataRoot, sourceId, kind) {
  if (!safeSourceId(sourceId)) return null;
  const base = publishedPath({ dataRoot }, 'sources', sourceId);
  await assertNoLinks(dataRoot, base);
  const identity = await readPublicJson(path.join(base, 'source.json'));
  if (identity?.kind !== kind) return null;
  const { root, active } = await currentRoot(base);
  await assertNoLinks(dataRoot, root);
  let version;
  try { version = await readSourceVersion(root, sourceId, { active: true, requireManifest: Boolean(active) }); }
  catch (error) { if (!active && error.code === 'SOURCE_NOT_PUBLISHED') return null; throw error; }
  if (version.source.kind !== kind || version.source.writer_id !== identity.writer_id) throw fail('SOURCE_WRITER_CONFLICT');
  const publishedAt = version.publication?.published_at ?? active?.published_at ?? version.days.map(day => day.generated_at).sort().at(-1);
  return {
    sourceId, checkpoint: version.publication?.collection_checkpoint ?? null, publishedAt,
    days: version.days.map(day => ({ date: day.date, inputHash: day.input_hash, count: day.coverage.record_count, refs: [...new Set(day.projects.flatMap(project => project.source_refs))] })),
  };
}

function missingAnchor(day, row, classification = {}) {
  return { summary_hash: hash(row), input_hash: day.input_hash, fraction: 0.5, source: 'missing', approximate: false, count: 0, kind: classification.kind || 'unknown', membership_status: classification.membership_status || 'unknown' };
}
function fromSnapshot(day, row, saved, classification, classify) {
  const result = missingAnchor(day, row, classification);
  return { ...result, ...messageTimeAnchor(day, row, saved, classify) };
}
async function repositoryForProject(config, project) {
  const supplied = project.repository && (normalizeRepositoryIdentity(project.repository) || normalizeRepositoryIdentity('https://' + project.repository));
  if (supplied) return supplied;
  for (const directory of project.paths || []) {
    if (typeof directory !== 'string' || !path.isAbsolute(directory) || !(await fs.stat(directory).catch(() => null))?.isDirectory()) continue;
    try {
      const { stdout } = await execFileAsync('git', ['-c', `safe.directory=${directory.replaceAll('\\', '/')}`, '-C', directory, 'config', '--get', 'remote.origin.url'], { windowsHide: true, timeout: 5000, maxBuffer: 8192, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(config.runtimeRoot, 'unused-git-global') } });
      const identity = normalizeRepositoryIdentity(stdout.trim());
      if (identity) return identity;
    } catch { /* Missing/ambiguous remote remains unlinked. No fetch is performed. */ }
  }
  return null;
}
async function displayFor(config, version) {
  const adapter = await getAgent(config);
  const { catalog = null } = !config.viewer && !config.viewOnly && adapter.readDisplayContext ? await adapter.readDisplayContext(config).catch(() => ({})) : {};
  const available = await loadUserCountMaterials(config);
  const saved = new Map(available.days.map(day => [day.date, day]));
  const previous = version.display, projects = [], anchors = {};
  for (const project of version.registry) {
    const rows = version.days.flatMap(day => day.projects.filter(row => row.project_id === project.id));
    const refs = [...new Set(rows.flatMap(row => row.source_refs))];
    const old = previous?.projects?.find(row => row.project_id === project.id);
    const classified = catalog?.classifyProjectRow({ project_id: project.id, source_refs: refs }) || old || { kind: project.kind || 'unknown', membership_status: 'unknown' };
    const repository = await repositoryForProject(config, project);
    const logical = config.projectLinks?.[`${config.sourceId}/${project.id}`] || config.projectLinks?.[project.id] || project.logical_project_id || (repository ? 'repo:' + repository : null) || old?.logical_project_id || null;
    projects.push({ project_id: project.id, kind: ['codex_project', 'external', 'unknown'].includes(classified.kind) ? classified.kind : 'unknown', codex_project_id: classified.codex_project_id || null, membership_status: classified.membership_status || 'unknown', pinned: Boolean(classified.pinned), pinned_order: Number.isFinite(classified.pinned_order) ? classified.pinned_order : null, latest_activity: Number.isFinite(classified.latest_activity) ? classified.latest_activity : null, order: Number.isFinite(classified.order) ? classified.order : Number.MAX_SAFE_INTEGER, repository: repository || old?.repository || null, logical_project_id: logical });
  }
  for (const day of version.days) {
    anchors[day.date] = {};
    for (const row of day.projects) {
      const classified = catalog?.classifyProjectRow(row) || projects.find(project => project.project_id === row.project_id);
      const old = previous?.anchors?.[day.date]?.[row.project_id];
      const computed = fromSnapshot(day, row, saved.get(day.date), classified, available.classify);
      anchors[day.date][row.project_id] = computed.count > 0 || adapter.readUserCountMaterials ? computed : old?.summary_hash === hash(row) && old?.input_hash === day.input_hash ? { ...old, kind: classified.kind, membership_status: classified.membership_status } : computed;
    }
  }
  return { protocol_version: 1, source_id: config.sourceId, ...boundary, projects, anchors };
}
function sourceMetadata(config, old = {}) {
  if (!safeSourceId(config.sourceId) || !safeId(config.writerId)) throw fail('INVALID_SOURCE_IDENTITY', "The device source or writer identity is missing.");
  if (old.writer_id && old.writer_id !== config.writerId) throw fail('SOURCE_WRITER_CONFLICT', "Another device owns this source ID. Initialize a separate source.");
  return { ...old, schema_version: 1, protocol_version: 1, source_id: config.sourceId, writer_id: config.writerId, label: config.sourceLabel || old.label || config.sourceId, kind: config.sourceKind || old.kind || 'codex-local', ...boundary };
}
async function prepareDisplayUnlocked(config) {
  const base = baseRoot(config);
  await assertNoLinks(config.workspaceRoot, base);
  const { root } = await currentRoot(base);
  const baseIdentity = await readPublicJson(path.join(base, 'source.json'));
  if (baseIdentity?.writer_id && baseIdentity.writer_id !== config.writerId) throw fail('SOURCE_WRITER_CONFLICT');
  // Ignore stale sidecars during refresh; only matching old anchors are reused.
  const displayFile = path.join(root, 'display.json');
  const oldDisplay = await readPublicJson(displayFile);
  const version = await readSourceVersion(root, config.sourceId, { active: true }).catch(async error => {
    if (error.code !== 'INVALID_DISPLAY_ANCHOR') throw error;
    const source = await readPublicJson(path.join(root, 'source.json')), registry = await readPublicJson(path.join(root, 'projects.json'));
    const ids = validateRegistry(registry), days = [];
    for (const name of (await fs.readdir(path.join(root, 'days'))).sort()) { const day = await readPublicJson(path.join(root, 'days', name)); validateDay(day, config.sourceId, ids, { legacy: true, expectedHour: source.day_boundary_hour ?? 0 }); days.push(day); }
    return { root, source, registry, days, display: oldDisplay };
  });
  const identity = sourceMetadata(config, version.source);
  // External producers own their display evidence. Canonical metadata refresh
  // is reserved for the native local Codex collector.
  const completeDisplay = version.display && Object.keys(version.display.anchors).every(date => version.days.some(day => day.date === date)) && version.days.every(day => day.projects.every(row => version.display.anchors?.[day.date]?.[row.project_id]?.summary_hash === hash(row) && version.display.anchors[day.date][row.project_id].input_hash === day.input_hash));
  const adapter = await getAgent(config);
  const display = completeDisplay && !adapter.refreshDisplay ? version.display : await displayFor(config, version);
  validateDisplay(display, config.sourceId, validateRegistry(version.registry), version.days);
  if (hash(display) !== hash(oldDisplay)) await checkedWrite(config, displayFile, display);
  if (hash(identity) !== hash(version.source)) await checkedWrite(config, path.join(root, 'source.json'), identity);
  // Keep legacy midnight metadata unchanged except device identity fields.
  const baseUpdated = root === base ? identity : { ...baseIdentity, schema_version: 1, source_id: config.sourceId, kind: identity.kind, timezone: identity.timezone, writer_id: identity.writer_id, label: identity.label, protocol_version: 1 };
  if (hash(baseUpdated) !== hash(baseIdentity)) await checkedWrite(config, path.join(base, 'source.json'), baseUpdated);
  return display;
}
export async function prepareSourceDisplay(config) {
  const lock = await acquireSourceLock(config, 'source-display');
  try { return await prepareDisplayUnlocked(config); } finally { await lock.release(); }
}

/** Build the public protocol packet from a native collector's private checkpoint. */
export async function prepareSourcePacket(config) {
  const lock = await acquireSourceLock(config, 'collector-packet');
  try {
    const display = await prepareDisplayUnlocked(config);
    const { root } = await currentRoot(baseRoot(config));
    const version = await readSourceVersion(root, config.sourceId, { active: true });
    const retirementFile = assertProjectPath(config, path.join(config.runtimeRoot, 'collector-retirements.json'));
    await assertNoLinks(config.workspaceRoot, retirementFile);
    const retirement = await readJson(retirementFile);
    let retired = {};
    if (retirement && config.writerDataRoot && path.resolve(config.writerDataRoot) !== path.resolve(config.dataRoot)) {
      const samePath = (one, two) => process.platform === 'win32' ? path.resolve(one).toLowerCase() === path.resolve(two).toLowerCase() : path.resolve(one) === path.resolve(two);
      if (retirement.schema_version !== 1 || retirement.source_id !== config.sourceId || retirement.writer_id !== config.writerId || typeof retirement.collector_root !== 'string' || !inside(config.runtimeRoot, root) || !samePath(retirement.collector_root, root)) throw fail('INVALID_COLLECTOR_RETIREMENT');
      const dates = validateRetiredDates(retirement.retired_dates, version.days);
      if (dates.length) retired = { retired_dates: dates };
    }
    const checkpoint = await (await getAgent(config)).sourceCollectionCheckpoint?.(config);
    const packet = await addPacketUserMessageCounts(config, { protocol_version: SOURCE_PROTOCOL_VERSION, source: version.source, projects: version.registry, days: version.days, display, ...retired, ...(checkpoint ? { collection_checkpoint: checkpoint } : {}) });
    return validateSourcePacket(config, packet);
  } finally { await lock.release(); }
}

export function validateSourcePacket(config, packet) {
  if (Buffer.byteLength(JSON.stringify(packet) || '', 'utf8') > MAX_JSON_BYTES) throw fail('SOURCE_JSON_LIMIT');
  rejectPrivateMaterial(packet);
  requireKeys(packet, new Set(['protocol_version', 'source', 'projects', 'days', 'display', 'retired_dates', 'collection_checkpoint']));
  if (packet.protocol_version !== 1) throw fail('UNSUPPORTED_SOURCE_PROTOCOL');
  validateSource({ ...packet.source, schema_version: 1, protocol_version: 1, day_boundary_version: packet.source?.day_boundary_version || DAY_BOUNDARY_VERSION }, config.sourceId);
  if (packet.source.writer_id !== config.writerId) throw fail('SOURCE_WRITER_CONFLICT');
  const ids = validateRegistry(packet.projects);
  if (!Array.isArray(packet.days) || !packet.days.length || new Set(packet.days.map(day => day.date)).size !== packet.days.length) throw fail('INVALID_PACKET_DATES');
  if (packet.retired_dates !== undefined) validateRetiredDates(packet.retired_dates, packet.days);
  if (packet.collection_checkpoint !== undefined) validateCollectionCheckpoint(packet.collection_checkpoint);
  for (const day of packet.days) validateDay(day, config.sourceId, ids);
  validateDisplay(packet.display, config.sourceId, ids, packet.days, { partial: true });
  return packet;
}
export async function publishPacketFile(config, file) {
  const target = assertProjectPath(config, path.resolve(file));
  await assertNoLinks(config.workspaceRoot, target);
  const info = await fs.stat(target);
  if (!info.isFile() || info.size > 64 * 1024 * 1024) throw fail('INVALID_PACKET_FILE');
  return publishSource(config, await readJson(target));
}
export function sourcePacketInputHash(packet) {
  return hash({ source: { schema_version: 1, protocol_version: 1, ...packet.source, day_boundary_version: packet.source?.day_boundary_version || DAY_BOUNDARY_VERSION }, projects: packet.projects, days: packet.days, display: packet.display });
}
export async function publishedSourceInputHash(config) {
  const lock = await acquireSourceLock(config, 'source-input');
  try {
    const { root } = await currentRoot(baseRoot(config));
    try {
      const version = await readSourceVersion(root, config.sourceId, { active: true });
      return sourcePacketInputHash({ source: version.source, projects: version.registry, days: version.days, display: version.display });
    } catch (error) { if (error.code === 'SOURCE_NOT_PUBLISHED') return null; throw error; }
  } finally { await lock.release(); }
}
export async function publishSource(config, input, { expectedInputHash } = {}) {
  // Clone before waiting for writer ownership: callers cannot change a packet in flight.
  const packet = structuredClone(input);
  validateSourcePacket(config, packet);
  const lock = await acquireSourceLock(config, 'source-publish');
  try {
    const base = baseRoot(config); await assertNoLinks(config.workspaceRoot, base);
    const { root, active } = await currentRoot(base);
    const oldIdentity = await readPublicJson(path.join(base, 'source.json'));
    sourceMetadata(config, oldIdentity || {});
    let previous = null;
    try { previous = await readSourceVersion(root, config.sourceId, { active: true }); }
    catch (error) { if (error.code !== 'SOURCE_NOT_PUBLISHED') throw error; }
    if (expectedInputHash !== undefined) {
      const actual = previous && sourcePacketInputHash({ source: previous.source, projects: previous.registry, days: previous.days, display: previous.display });
      if (actual !== expectedInputHash) throw fail('SOURCE_INPUT_CHANGED', "New source content was published during organization. Read it again and retry.");
    }
    if (previous && previous.source.day_boundary_hour !== 4) throw fail('SOURCE_BOUNDARY_MISMATCH');
    const previousPublication = previous?.publication;
    const oldCheckpoint = previousPublication?.collection_checkpoint;
    const incomingCheckpoint = packet.collection_checkpoint;
    if (oldCheckpoint && incomingCheckpoint && oldCheckpoint.endpoint_sha256 !== incomingCheckpoint.endpoint_sha256) throw fail('SOURCE_COLLECTION_ENDPOINT_CONFLICT');
    const checkpoint = !oldCheckpoint || incomingCheckpoint?.through > oldCheckpoint.through ? incomingCheckpoint : oldCheckpoint;
    if (previousPublication?.packet_digest === hash(packet) && hash(previous.registry) === hash(packet.projects) && packet.days.every(day => previous.days.some(old => old.date === day.date && hash(old) === hash(day))) && (packet.retired_dates || []).every(date => !previous.days.some(day => day.date === date))) return { changed: false, version: active?.version || null, digest: previousPublication.digest, dates: packet.days.map(day => day.date) };
    const days = new Map((previous?.days || []).map(day => [day.date, day]));
    for (const date of packet.retired_dates || []) days.delete(date);
    for (const day of packet.days) days.set(day.date, day);
    const completeDays = [...days.values()].sort((a, b) => a.date.localeCompare(b.date));
    const ids = validateRegistry(packet.projects);
    for (const day of completeDays) validateDay(day, config.sourceId, ids);
    const display = { ...packet.display, anchors: { ...(previous?.display?.anchors || {}), ...packet.display.anchors } };
    for (const date of packet.retired_dates || []) delete display.anchors[date];
    for (const day of completeDays) {
      display.anchors[day.date] ||= {};
      for (const [id, anchor] of Object.entries(display.anchors[day.date])) if (!day.projects.some(row => row.project_id === id && hash(row) === anchor.summary_hash && day.input_hash === anchor.input_hash)) delete display.anchors[day.date][id];
      for (const row of day.projects) display.anchors[day.date][row.project_id] ||= missingAnchor(day, row, display.projects.find(project => project.project_id === row.project_id));
    }
    for (const project of packet.projects) if (!display.projects.some(row => row.project_id === project.id)) display.projects.push({ project_id: project.id, kind: 'unknown', repository: null, logical_project_id: project.logical_project_id || null });
    validateDisplay(display, config.sourceId, ids, completeDays);
    const source = { schema_version: 1, protocol_version: 1, ...packet.source, day_boundary_version: DAY_BOUNDARY_VERSION };
    const digest = hash({ source, projects: packet.projects, days: completeDays, display, ...(checkpoint ? { collection_checkpoint: checkpoint } : {}) });
    const previousDigest = previous && hash({ source: previous.source, projects: previous.registry, days: previous.days, display: previous.display, ...(oldCheckpoint ? { collection_checkpoint: oldCheckpoint } : {}) });
    if (digest === previousDigest) return { changed: false, version: active?.version || null, digest, dates: packet.days.map(day => day.date) };
    const version = 'packet-' + digest.slice(0, 32), candidate = path.join(base, 'versions', version);
    await assertNoLinks(config.workspaceRoot, candidate);
    // A content-addressed complete version is never exposed until active.json is replaced.
    await checkedWrite(config, path.join(candidate, 'source.json'), source);
    await checkedWrite(config, path.join(candidate, 'projects.json'), packet.projects);
    for (const day of completeDays) await checkedWrite(config, path.join(candidate, 'days', day.date + '.json'), day);
    await checkedWrite(config, path.join(candidate, 'display.json'), display);
    await checkedWrite(config, path.join(candidate, 'publication.json'), { schema_version: 1, protocol_version: 1, version, source_id: config.sourceId, digest, packet_digest: hash(packet), dates: completeDays.map(day => day.date), ...(packet.retired_dates?.length ? { retired_dates: packet.retired_dates, retirement_hash: hash(packet.retired_dates) } : {}), ...(checkpoint ? { collection_checkpoint: checkpoint } : {}), published_at: new Date().toISOString(), parent_version: active?.version || null });
    await readSourceVersion(candidate, config.sourceId, { requireManifest: true });
    const baseSource = oldIdentity ? { ...oldIdentity, writer_id: source.writer_id, label: source.label, protocol_version: 1 } : source;
    await checkedWrite(config, path.join(base, 'source.json'), baseSource);
    await checkedWrite(config, path.join(base, 'active.json'), { schema_version: 1, version, ...boundary, published_at: new Date().toISOString() });
    if (await latestDiaryOnly(config)) await compactSourceDirectory(config, config.dataRoot, config.sourceId);
    return { changed: true, version, digest, dates: packet.days.map(day => day.date) };
  } finally { await lock.release(); }
}

async function publishedVersions(base, sourceId, { strict = false } = {}) {
  const { root, active } = await currentRoot(base), selected = [];
  const baseHasDays = (await fs.stat(path.join(base, 'days')).catch(() => null))?.isDirectory();
  if (baseHasDays) selected.push(await readSourceVersion(base, sourceId, { active: root === base }));
  else if (strict) for (const name of await fs.readdir(base)) if (!['source.json', 'active.json', 'versions'].includes(name)) throw fail('UNEXPECTED_SOURCE_FILE');
  const directories = await fs.readdir(path.join(base, 'versions'), { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  const candidates = new Map();
  for (const item of directories) {
    if (item.isSymbolicLink()) throw fail('SOURCE_SYMLINK', "The source publication directory cannot contain symbolic links.");
    if (!item.isDirectory() || !validVersion(item.name)) throw fail('INVALID_SOURCE_VERSION');
    const candidate = path.join(base, 'versions', item.name);
    const markers = await Promise.all(['publication.json', 'migration.json', 'membership-repair.json'].map(name => readPublicJson(path.join(candidate, name))));
    candidates.set(item.name, { root: candidate, markers });
  }
  // A manifest can exist before the final pointer replacement fails. Only the
  // active publication and its recorded ancestry were actually published.
  const reachable = new Set();
  let version = active?.version;
  while (version) {
    if (!validVersion(version) || reachable.has(version)) throw fail('INVALID_SOURCE_VERSION_CHAIN');
    const candidate = candidates.get(version);
    if (!candidate) throw fail('INCOMPLETE_SOURCE_VERSION');
    reachable.add(version);
    const marker = candidate.markers.find(Boolean);
    version = marker?.parent_version || marker?.parent_active?.version || null;
  }
  for (const [version, candidate] of candidates) {
    if (!reachable.has(version)) { if (strict) throw fail('INCOMPLETE_SOURCE_VERSION'); continue; }
    selected.push(await readSourceVersion(candidate.root, sourceId, { requireManifest: root !== candidate.root, active: root === candidate.root }));
  }
  if (!selected.some(version => version.root === root)) throw fail('SOURCE_NOT_PUBLISHED');
  return { selected, active, effectiveRoot: root };
}

/** Reject malformed sources before a fetched immutable tree becomes the web's cache. */
export async function validatePublishedTree(root) {
  const sourcesRoot = publishedPath({ dataRoot: root }, 'sources');
  await assertNoLinks(root, sourcesRoot);
  const entries = await fs.readdir(sourcesRoot, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  const sources = [], allFiles = [];
  for (const entry of entries) {
    if (!safeSourceId(entry.name) || !entry.isDirectory() || entry.isSymbolicLink()) throw fail('INVALID_SOURCE_TREE');
    const base = path.join(sourcesRoot, entry.name);
    for (const item of await fs.readdir(base)) if (!ROOT_FILES.has(item) && !['active.json', 'days', 'versions'].includes(item)) throw fail('UNEXPECTED_SOURCE_FILE');
    const published = await publishedVersions(base, entry.name, { strict: true });
    const identity = await readPublicJson(path.join(base, 'source.json'));
    validateSource(identity, entry.name, { legacy: true });
    const files = [...new Set([path.join(base, 'source.json'), ...(published.active ? [path.join(base, 'active.json')] : []), ...published.selected.flatMap(version => version.files)])];
    for (const file of files) { await assertNoLinks(root, file); if (published.selected.some(version => version.source.writer_id && identity.writer_id && version.source.writer_id !== identity.writer_id)) throw fail('SOURCE_WRITER_CONFLICT'); }
    sources.push({ sourceId: entry.name, writerId: identity.writer_id || null, root: base, effectiveRoot: published.effectiveRoot, files }); allFiles.push(...files);
  }
  return { sources, files: allFiles };
}

/** The engine and publishers use this same lock; every returned Buffer is a coherent immutable snapshot. */
export async function capturePublishedSource(config) {
  const lock = await acquireSourceLock(config, 'source-capture');
  try {
    if (await latestDiaryOnly(config)) await compactSourceDirectory(config, config.dataRoot, config.sourceId);
    const base = baseRoot(config), published = await publishedVersions(base, config.sourceId);
    const effective = published.selected.find(version => version.root === published.effectiveRoot);
    if (!effective?.display) throw fail('SOURCE_DISPLAY_REQUIRED', "Prepare display metadata for the published summaries before synchronization.");
    const identity = await readPublicJson(path.join(base, 'source.json'));
    if (!safeId(config.writerId) || identity.writer_id !== config.writerId || published.selected.some(version => version.source.writer_id && version.source.writer_id !== config.writerId)) throw fail('SOURCE_WRITER_CONFLICT');
    const paths = [...new Set([path.join(base, 'source.json'), ...(published.active ? [path.join(base, 'active.json')] : []), ...published.selected.flatMap(version => version.files)])].sort();
    const files = [];
    for (const file of paths) {
      await assertNoLinks(config.workspaceRoot, file);
      const relative = path.relative(config.dataRoot, file).replaceAll('\\', '/');
      if (!relative.startsWith(publishedRelative(config, 'sources', config.sourceId) + '/')) throw fail('SOURCE_PATH_ESCAPE');
      files.push({ path: relative, bytes: await fs.readFile(file) });
    }
    return { sourceId: config.sourceId, files, writerId: config.writerId, digest: hash(files.map(file => [file.path, hash(file.bytes)])) };
  } finally { await lock.release(); }
}
