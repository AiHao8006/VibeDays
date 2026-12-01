import { publishedPath, isRecordsLayout } from './data-layout.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { hash, readJson, inside } from './common.mjs';
import { getAgent } from './extensions.mjs';
import { collectIntegrationInput, readIntegrationSnapshot } from './integration.mjs';
import { readBubbleEditsDocument } from './bubble-edits.mjs';
import { readManualRecordsDocument } from './manual-records.mjs';
import { readProjectMergesDocument } from './project-merges.mjs';
import { readProjectSeparationsDocument } from './project-separations.mjs';
import { PROJECT_DISPLAY_NAMES_VERSION } from './project-display-names.mjs';
import { endpointIdValid } from './records/identity.mjs';
import { validateMetadata } from './records/storage.mjs';

const stamp = info => info ? [info.size, info.mtimeMs, info.ctimeMs] : null;
const fileStamp = async file => stamp(await fs.stat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; }));

const directories = async root => (await fs.readdir(root, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; })).filter(entry => entry.isDirectory() && /^[a-z0-9][a-z0-9-]{0,79}$/.test(entry.name)).map(entry => entry.name).sort();

async function publishedDeviceOS(config, source, published) {
  if (!isRecordsLayout(config) || !endpointIdValid(source.sourceId) || !published?.writer_id) return null;
  const selectedRoot = path.resolve(source.dataRoot || config.dataRoot);
  const dataRoot = path.basename(selectedRoot) === 'published' ? path.dirname(selectedRoot) : selectedRoot;
  if (!inside(config.workspaceRoot, dataRoot)) return null;
  try {
    let current = path.resolve(config.workspaceRoot);
    const parts = [...path.relative(current, dataRoot).split(path.sep).filter(Boolean), 'records', source.sourceId, 'metadata.json'];
    for (const part of parts) {
      current = path.join(current, part);
      const info = await fs.lstat(current);
      if (info.isSymbolicLink()) return null;
    }
    const info = await fs.stat(current);
    if (!info.isFile() || info.size > 1024 * 1024) return null;
    const metadata = validateMetadata(JSON.parse(await fs.readFile(current, 'utf8')));
    return metadata.endpoint_id === source.sourceId && metadata.writer_id === published.writer_id ? metadata.device_os || null : null;
  } catch {
    // Optional display evidence must never relabel an unknown source or prevent
    // the last validated diary from being read. No raw body is loaded here.
    return null;
  }
}

/** Resolve immutable remote publications once; this never scans local AI history. */
export async function timelineSources(config, { root = null } = {}) {
  const selected = new Map();
  const pointer = config.publishedOnly ? null : await readJson(path.join(config.runtimeRoot, 'sync', 'read.json'));
  if (pointer) {
    if (!/^[a-f0-9]{40,64}$/.test(pointer.revision || '') || typeof pointer.root !== 'string' || !inside(config.runtimeRoot, pointer.root)) throw new Error("Invalid synchronized diary cache pointer.");
    const remoteRoot = await fs.realpath(pointer.root);
    if (!inside(await fs.realpath(config.runtimeRoot), remoteRoot)) throw new Error("The synchronized diary cache passes through a link outside this project.");
    for (const sourceId of await directories(publishedPath({ ...config, dataRoot: remoteRoot }, 'sources'))) selected.set(sourceId, { sourceId, base: publishedPath({ ...config, dataRoot: remoteRoot }, 'sources', sourceId), dataRoot: remoteRoot, remote: true, remoteRevision: pointer.revision });
  }
  for (const sourceId of await directories(publishedPath(config, 'sources'))) {
    // A records integrator publishes every endpoint, not just its main identity.
    if (isRecordsLayout(config) || sourceId === config.sourceId || !selected.has(sourceId)) selected.set(sourceId, { sourceId, base: publishedPath(config, 'sources', sourceId), dataRoot: config.dataRoot, remote: false });
  }
  if (!selected.size && !config.viewer && config.sourceId) selected.set(config.sourceId, { sourceId: config.sourceId, base: publishedPath(config, 'sources', config.sourceId), dataRoot: config.dataRoot, remote: false });
  const sources = [];
  for (const source of [...selected.values()].sort((a, b) => Number(b.sourceId === config.sourceId) - Number(a.sourceId === config.sourceId) || a.sourceId.localeCompare(b.sourceId))) {
    const active = await readJson(path.join(source.base, 'active.json'));
    if (active && (active.schema_version !== 1 || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(active.version || ''))) throw new Error("Invalid active diary version pointer.");
    const effective = source.sourceId === config.sourceId && !source.remote && (root || config.effectiveRoot) || (active ? path.join(source.base, 'versions', active.version) : source.base);
    if (!inside(config.workspaceRoot, effective)) throw new Error("The diary read path is outside this project.");
    const metadata = await readJson(path.join(effective, 'source.json'));
    const baseMetadata = effective === source.base ? metadata : await readJson(path.join(source.base, 'source.json'));
    const display = await readJson(path.join(effective, 'display.json'));
    const published = metadata || active || baseMetadata, deviceOS = await publishedDeviceOS(config, source, published);
    sources.push({ ...source, root: effective, active, metadata: deviceOS ? { ...published, device_os: deviceOS } : published, label: metadata?.label || metadata?.name || baseMetadata?.label || baseMetadata?.name || source.sourceId, display });
  }
  return sources;
}

export const usesPublishedDisplay = (config, sources) => Boolean(config.viewer || sources.length > 1 || sources.some(source => source.display || source.remote || source.sourceId !== config.sourceId));

/** A merged view is usable only for the exact published inputs currently visible.
 * This includes the local source overlay, so pending summaries cannot disappear
 * behind an older remote integration. Reading never runs a model or scans history.
 */
export async function integrationReadState(config) {
  let snapshot;
  try {
    snapshot = await readIntegrationSnapshot(config);
    if (!snapshot) return { status: { state: 'missing', usable: false }, snapshot: null, input: null };
    const input = snapshot.currentInput || await collectIntegrationInput(config);
    const manifest = snapshot.manifest;
    const usable = manifest.input_hash === input.inputHash;
    return { snapshot, input, status: {
      state: usable ? 'ready' : 'stale', usable, version: snapshot.active?.version || null,
      input_hash: manifest.input_hash, current_input_hash: input.inputHash,
      source_count: input.sources.length,
      project_count: snapshot.projects.length, day_count: snapshot.days.length,
      model: manifest.model, reasoning_effort: manifest.reasoning_effort,
      generated_at: manifest.generated_at || null,
      ...(isRecordsLayout(config) && !usable ? { pending: true, display_usable: true, display_version: manifest.version } : {}),
    } };
  } catch (error) {
    return { status: { state: 'invalid', usable: false, code: error.code || 'INVALID_INTEGRATION', error: "The integrated version is invalid. Published source diaries are displayed instead." }, snapshot: null, input: null };
  }
}

export async function integrationReadStatus(config) { return (await integrationReadState(config)).status; }

async function integrationRevision(config, state) {
  const pointer = config.publishedOnly ? null : await readJson(path.join(config.runtimeRoot, 'sync', 'read.json'));
  const roots = [config.dataRoot];
  if (pointer?.root && inside(config.runtimeRoot, pointer.root)) roots.push(pointer.root);
  const active = await Promise.all(roots.map(async root => [path.resolve(root), await fileStamp(publishedPath({ ...config, dataRoot: root }, 'integrated', 'active.json'))]));
  const snapshot = state.snapshot;
  if (!snapshot) return { status: state.status, active };
  const files = ['manifest.json', 'projects.json', 'project-map.json', ...snapshot.days.map(day => path.join('days', day.date + '.json'))];
  return { status: state.status, active, root: path.resolve(snapshot.root), pointer: snapshot.active, files: await Promise.all(files.map(async file => [file, await fileStamp(path.join(snapshot.root, file))])) };
}

/** Publication revision; viewer mode reads only published JSON and file metadata. */
export async function timelineRevision(config, { root = null, metadataRevision = null, sources = null, integrationState = null } = {}) {
  sources ||= await timelineSources(config, { root });
  integrationState ||= await integrationReadState(config);
  const integration = await integrationRevision(config, integrationState);
  const bubble_edits = hash(await readBubbleEditsDocument(config));
  const [records, merges, separations] = await Promise.all([readManualRecordsDocument(config), readProjectMergesDocument(config), readProjectSeparationsDocument(config)]);
  const manual_records = hash({ records, merges, separations });
  if (usesPublishedDisplay(config, sources) || integrationState.status.usable) {
    const epochs = sources.map(source => ({ source: source.sourceId, root: path.resolve(source.root), active: source.active, device_os: source.metadata?.device_os || null, boundary: source.metadata ? [source.metadata.day_boundary_hour ?? 0, source.metadata.day_boundary_version ?? null, source.metadata.timezone ?? null] : null }));
    // Raw and Luna-canonical IDs belong to different display universes. Keep
    // range caches separate when an integration becomes usable or stale.
    const source_epoch = hash({ sources: epochs, integration: integrationState.status.usable ? { version: integrationState.status.version, input_hash: integrationState.status.input_hash } : null, manual_records });
    const publications = await Promise.all(sources.map(async source => {
      const directory = path.join(source.root, 'days');
      const names = (await fs.readdir(directory).catch(error => { if (error.code === 'ENOENT') return []; throw error; })).filter(name => /^\d{4}-\d{2}-\d{2}\.json$/.test(name)).sort();
      return { source: source.sourceId, remote: source.remoteRevision || null, sourceMetadata: await fileStamp(path.join(source.root, 'source.json')), registry: await fileStamp(path.join(source.root, 'projects.json')), display: await fileStamp(path.join(source.root, 'display.json')), entries: await Promise.all(names.map(async name => [name, await fileStamp(path.join(directory, name))])) };
    }));
    return { data_revision: hash({ source_epoch, publications, projectLinks: config.projectLinks || {}, integration, bubble_edits, manual_records, project_display_names: PROJECT_DISPLAY_NAMES_VERSION }), source_epoch, integration: integrationState.status };
  }
  const base = publishedPath(config, 'sources', config.sourceId);
  const active = sources[0]?.active || await readJson(path.join(base, 'active.json'));
  if (active && !/^[a-z0-9][a-z0-9-]{0,79}$/.test(active.version || '')) throw new Error("Invalid active diary version pointer.");
  root ||= sources[0]?.root || config.effectiveRoot || (active ? path.join(base, 'versions', active.version) : base);
  const source = await readJson(path.join(root, 'source.json'));
  const source_epoch = hash({ source: config.sourceId, root: path.resolve(root), device_os: sources[0]?.metadata?.device_os || null, boundary: source ? [source.day_boundary_hour ?? 0, source.day_boundary_version ?? null, source.timezone ?? config.timezone] : null, active: path.resolve(root) === path.resolve(base, 'versions', active?.version || '_') ? active : null, manual_records });
  const directory = path.join(root, 'days');
  const names = (await fs.readdir(directory).catch(error => { if (error.code === 'ENOENT') return []; throw error; })).filter(name => /^\d{4}-\d{2}-\d{2}\.json$/.test(name)).sort();
  const entries = await Promise.all(names.map(async name => [name, await fileStamp(path.join(directory, name))]));
  const registry = await fileStamp(path.join(root, 'projects.json'));
  const catalog = metadataRevision || (await (await getAgent(config)).metadataRevision?.(config))?.revision || 'unavailable';
  const data_revision = hash({ source_epoch, entries, registry, catalog, integration, bubble_edits, manual_records, project_display_names: PROJECT_DISPLAY_NAMES_VERSION });
  return { data_revision, source_epoch, integration: integrationState.status };
}
