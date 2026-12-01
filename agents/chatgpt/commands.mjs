import path from 'node:path';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { atomicJson, hash, readJson, loadConfig, acquireLock } from '../../core/common.mjs';
import { assertCollectorPath } from '../../core/collector-path.mjs';
import { DEFAULT_ENDPOINT, normalizeResponses, importChatGPTRecords } from './records.mjs';
import { resolveCollectionBoundary, validateCollectionScope } from './collection-window.mjs';
import { isRecordsLayout } from '../../core/data-layout.mjs';
import { uploadEndpoints, endpointProfile, readUploadInbox, importUploadInbox } from './upload-inbox.mjs';

const fail = (code, message) => Object.assign(new Error(message), { code, category: 'collection' });
const option = (options, key) => options instanceof Map ? options.get(key) : options?.[key];
const privateContext = scriptsRoot => ({ scriptsRoot, workspaceRoot: path.dirname(scriptsRoot) });
const canonical = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
async function privatePath(config, target) {
  const absolute = await assertCollectorPath(config, target), relative = path.relative(path.join(config.scriptsRoot, '.local'), absolute);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw fail('CHATGPT_PRIVATE_PATH_REQUIRED', 'Collection requests and raw responses must stay inside the scripts installation’s private .local directory.');
  return absolute;
}
async function knownProfiles(scriptsRoot) {
  const root = path.join(scriptsRoot, '.local', 'profiles'), result = [];
  for (const name of await fs.readdir(root).catch(error => { if (error.code === 'ENOENT') return []; throw error; })) {
    if (!name.endsWith('.json')) continue;
    const profile = await readJson(path.join(root, name));
    if (profile?.sourceKind === 'chatgpt') result.push(profile);
  }
  const main = await readJson(path.join(scriptsRoot, '.local', 'config.json'));
  if (main?.sourceKind === 'chatgpt') result.push(main);
  const registered = await uploadEndpoints(privateContext(scriptsRoot));
  return [...registered.map(endpoint => ({ ...endpointProfile(endpoint), legacyProfile: result.find(profile => profile.sourceId === endpoint.sourceId) })), ...result];
}
async function readRequest(context, file) {
  const config = privateContext(context.scriptsRoot), resolved = await privatePath(config, path.resolve(file));
  const request = await readJson(resolved);
  if (request?.protocol_version !== 1 || request.producer !== 'chatgpt' || typeof request.endpoint !== 'string' || typeof request.request_id !== 'string' || !Array.isArray(request.known_thread_ids)) throw fail('CHATGPT_REQUEST_INVALID', 'The private collection request is invalid.');
  validateCollectionScope(request.collection_scope);
  return { request, file: resolved };
}

/** This command prepares a private handoff only. No browser or model is called. */
export async function prepareCollectionRequest(context) {
  const { scriptsRoot, options = {} } = context, config = privateContext(scriptsRoot);
  const requested = option(options, '--request');
  if (requested && await readJson(await privatePath(config, path.resolve(requested)))) {
    const existing = await readRequest(context, requested);
    if (option(options, '--endpoint') && option(options, '--endpoint') !== existing.request.endpoint || option(options, '--record-root') && canonical(option(options, '--record-root')) !== canonical(existing.request.record_root) || option(options, '--source') && option(options, '--source') !== existing.request.source_id) throw fail('CHATGPT_IDENTITY_CONFLICT', 'Resume options do not match this request’s endpoint and source.');
    if (option(options, '--full-history') && existing.request.collection_scope?.mode === 'incremental') throw fail('CHATGPT_COLLECTION_WINDOW_CONFLICT', 'Start a new request to change an incremental request to full history.');
    return { state: 'awaiting_collection', ...existing.request, request_file: existing.file, reused_request: true, guidance: 'Resume this request with actual desktop tool responses; do not invent or rewrite response bodies.' };
  }
  const endpoint = option(options, '--endpoint') || DEFAULT_ENDPOINT;
  if (typeof endpoint !== 'string' || !endpoint.trim() || endpoint.length > 1000) throw fail('CHATGPT_ENDPOINT_INVALID', 'An endpoint must be a stable, nonempty private label.');
  const recordRoot = await privatePath(config, path.resolve(option(options, '--record-root') || path.join(scriptsRoot, '.local', 'chatgpt', 'endpoints', hash(endpoint).slice(0, 24))));
  const profiles = await knownProfiles(scriptsRoot), sourceId = option(options, '--source');
  const profile = sourceId ? profiles.find(item => item.sourceId === sourceId || item.legacySourceId === sourceId) : profiles.find(item => canonical(item.recordRoot || '') === canonical(recordRoot));
  if (sourceId && !profile) throw fail('CHATGPT_SOURCE_INVALID', 'The requested ChatGPT source profile does not exist.');
  if (profile && canonical(profile.recordRoot) !== canonical(recordRoot)) throw fail('CHATGPT_IDENTITY_CONFLICT', 'The selected source belongs to another record endpoint.');
  const sourceConfig = profile?.uploadEndpoint ? { ...config, ...profile, recordEndpointId: profile.sourceId } : profile ? await loadConfig({ sourceId: profile.sourceId, readOnly: true, roots: { scriptsRoot, workspaceRoot: config.workspaceRoot } }) : null;
  let checkpoint = profile?.uploadEndpoint ? await readUploadInbox(sourceConfig) : sourceConfig ? await readJson(await assertCollectorPath(sourceConfig, path.join(sourceConfig.runtimeRoot, 'chatgpt-records.json'))) : null;
  if (checkpoint && profile.uploadEndpoint) checkpoint = { ...checkpoint, source_id: profile.sourceId, writer_id: profile.writerId, last_collection_at: checkpoint.collected_through };
  else if (!checkpoint && profile?.uploadEndpoint) checkpoint = { source_id: profile.sourceId, writer_id: profile.writerId, endpoint, sessions: [], collected_through: profile.uploadEndpoint.baseline_at, last_collection_at: profile.uploadEndpoint.baseline_at };
  if (checkpoint && (checkpoint.source_id !== profile.sourceId || checkpoint.writer_id !== profile.writerId || checkpoint.endpoint !== endpoint)) throw fail('CHATGPT_IDENTITY_CONFLICT', 'The local checkpoint belongs to another source, writer or endpoint.');
  const createdAt = new Date().toISOString();
  const boundary = await resolveCollectionBoundary(config, { endpoint, sourceId: profile?.sourceId, local: checkpoint, now: createdAt });
  const incremental = Boolean(boundary.after && !option(options, '--full-history'));
  const scope = { mode: incremental ? 'incremental' : 'history', after: incremental ? boundary.after : null, through: createdAt };
  const requestId = randomUUID(), root = path.join(scriptsRoot, '.local', 'chatgpt', 'requests', requestId);
  const requestFile = await privatePath(config, requested ? path.resolve(requested) : path.join(root, 'request.json'));
  const responsesFile = await privatePath(config, path.join(path.dirname(requestFile), 'responses.json'));
  const request = {
    protocol_version: 1, producer: 'chatgpt', request_id: requestId, endpoint, record_root: recordRoot,
    source_id: profile?.sourceId || null, writer_id: profile?.writerId || null, created_at: createdAt,
    known_thread_ids: incremental ? [] : (checkpoint?.sessions || []).map(item => item.id).sort(),
    last_collection_at: checkpoint?.last_collection_at || null, collection_scope: scope, boundary_basis: boundary.basis,
    responses_file: responsesFile, collection: 'manual_codex_skill_only', coverage_scope: 'current_available_records',
    account_coverage: 'unknown', required_tools: ['list_threads', 'list_archived_threads', 'list_projects', 'read_thread'],
    instructions: incremental
      ? 'Use collection_scope (after, through]. Read only chats updated after after or with unknown activity time, and stop pagination at the documented cutoff. Keep fetched raw envelopes unchanged. See agents/chatgpt/COLLECTION.md.'
      : 'Capture actual tool envelopes for available ChatGPT history, including known threads and declared continuations. Keep raw envelopes unchanged. See agents/chatgpt/COLLECTION.md.',
  };
  await atomicJson(requestFile, request);
  return { state: 'awaiting_collection', ...request, request_file: requestFile, reused_source: Boolean(profile), next: 'chatgpt-import --request <request_file> --responses <responses_file>' };
}

export async function importCollectionResponses(context) {
  const { scriptsRoot, options = {} } = context, config = privateContext(scriptsRoot);
  const requestFile = option(options, '--request'), responsesFile = option(options, '--responses') || option(options, '--records');
  if (!requestFile || !responsesFile) throw fail('CHATGPT_IMPORT_ARGUMENTS', 'chatgpt-import needs --request <private request.json> and --responses <actual responses.json>.');
  const { request, file } = await readRequest(context, requestFile);
  const rawFile = await privatePath(config, path.resolve(responsesFile)), raw = await readJson(rawFile);
  if (raw?.request_id !== request.request_id || raw?.endpoint !== request.endpoint) throw fail('CHATGPT_IDENTITY_CONFLICT', 'Responses do not belong to this collection request and endpoint.');
  if (raw.collection_scope !== undefined || raw.acquisition_complete !== undefined) throw fail('CHATGPT_COLLECTION_WINDOW_CONFLICT', 'The request supplies the collection scope; keep the response envelope unchanged.');
  const scope = request.collection_scope;
  const input = scope ? { ...raw, collection_scope: scope } : raw;
  const selectedSource = option(options, '--source') || request.source_id;
  const registered = (await uploadEndpoints(config)).find(endpoint => (endpoint.endpoint_id === selectedSource || endpoint.sourceId === selectedSource || !selectedSource && canonical(endpoint.recordRoot) === canonical(request.record_root)) && canonical(endpoint.recordRoot) === canonical(request.record_root));
  const normalized = normalizeResponses(input, { retainCapturedOlderMessages: Boolean(registered) });
  const pendingPages = normalized.evidence.filter(item => item.kind === 'page_unread').map(item => ({ threadId: item.session_id, cursor: item.cursor }));
  const discovered = scope?.mode === 'incremental' ? normalized.discovered_thread_ids : normalized.sessions.map(item => item.id);
  const knownThreadIds = [...new Set([...request.known_thread_ids, ...discovered])].sort();
  const successfullyReadThreadIds = [...new Set(normalized.pages.filter(item => !item.cursor).map(item => item.session_id))].sort();
  const rootReads = new Set(successfullyReadThreadIds);
  const unreadThreads = knownThreadIds.filter(id => !rootReads.has(id));
  const complete = Boolean(normalized.listings_complete && !unreadThreads.length && !pendingPages.length);
  // A resumed request can contain additional pages without replaying every old
  // native ID. Keep each verified input immutable while its manifest refers to it.
  const savedInput = scope ? { ...input, acquisition_complete: complete } : input;
  const recordsFile = await privatePath(config, path.join(path.dirname(file), `records-${hash(savedInput)}.json`));
  await atomicJson(recordsFile, savedInput);
  let imported = null;
  if (registered) {
    if (request.source_id && request.source_id !== registered.endpoint_id || request.writer_id && request.writer_id !== registered.writer_id) throw fail('CHATGPT_IDENTITY_CONFLICT', 'This request belongs to another registered upload endpoint.');
    imported = await importUploadInbox(config, registered, normalized, { request, complete, recordsFile });
  } else if (selectedSource) {
    const selected = await loadConfig({ sourceId: selectedSource, readOnly: true, roots: { scriptsRoot, workspaceRoot: config.workspaceRoot } });
    if (selected.sourceKind !== 'chatgpt' || canonical(selected.recordRoot) !== canonical(request.record_root) || request.source_id && request.source_id !== selected.sourceId || request.writer_id && request.writer_id !== selected.writerId) throw fail('CHATGPT_IDENTITY_CONFLICT', 'The request is bound to a different source, writer or endpoint.');
    const lock = await acquireLock(selected, await assertCollectorPath(selected, path.join(selected.runtimeRoot, 'collector.lock')), { kind: 'chatgpt-import' });
    try { imported = await importChatGPTRecords(selected, recordsFile); } finally { await lock.release(); }
  }
  // This audits the desktop bridge's remaining acquisition work, independently
  // of coverage. A listed conversation without a body is not missing history.
  const noNewRecords = scope?.mode === 'incremental' && !normalized.messages.length;
  const next = registered ? `collector once --source ${registered.endpoint_id}` : selectedSource ? `chatgpt-publish --source ${selectedSource}${scope?.mode === 'incremental' ? '' : ' --full-history'}`
    : noNewRecords ? null : 'Register this record_root and records_file through collector configure --register, then run collector once. No per-source model is required.';
  const status = { state: 'validated', request_id: request.request_id, endpoint: request.endpoint, records_file: recordsFile, record_root: request.record_root, source_id: registered?.endpoint_id || selectedSource || null, records: normalized.messages.length, undated_records: normalized.undated_messages.length, known_thread_ids: knownThreadIds, successfully_read_thread_ids: successfullyReadThreadIds, successfully_read_thread_count: successfullyReadThreadIds.length, unread_thread_ids: unreadThreads, captured_pages: normalized.pages.length, pending_pages: pendingPages, imported, ...(scope ? { collection_scope: scope, listings_complete: normalized.listings_complete, acquisition_complete: complete, no_new_records: noNewRecords } : {}), next, model_work_performed: false };
  await atomicJson(await privatePath(config, path.join(path.dirname(file), 'import-status.json')), status);
  return status;
}

/** Pull the active Web profile even on an empty import. A failed source
 * publication can be retried from the saved raw checkpoint without reacquiring it. */
export async function publishPendingCollection({ scriptsRoot, options = {}, dependencies = {} }) {
  const { resolveAgentSource, assertActionComplete } = await import('../../app/agent.mjs');
  const { syncPublished } = await import('../../app/published-sync.mjs');
  const { readRemoteSnapshot } = await import('../../core/sync.mjs');
  const { runRefresh, getStatus } = await import('../../core/workflow.mjs');
  const { planPublication } = await import('./publication-window.mjs');
  const roots = privateContext(scriptsRoot);
  const desktop = ['win32', 'darwin'].includes(dependencies.platform || process.platform);
  const upload = async config => {
    if (desktop && !dependencies.collectorOnce) {
      const active = await (await import('../../app/collector-desktop.mjs')).loadDesktopConfig({ roots });
      return (dependencies.desktopWork || (await import('../../app/desktop-control.mjs')).runDesktopWork)(active, 'upload', { endpointIds: config.records?.endpoints?.map(endpoint => endpoint.endpoint_id) || null });
    }
    return (dependencies.collectorOnce || (await import('../../core/records/collector.mjs')).collectorOnce)(config);
  };
  const registered = await uploadEndpoints(roots), requested = option(options, '--source');
  const uploadEndpoint = registered.find(endpoint => endpoint.endpoint_id === requested || endpoint.sourceId === requested) || (!requested && registered.length === 1 ? registered[0] : null);
  if (uploadEndpoint) {
    const configured = await (await import('../../app/records-command.mjs')).loadCollectorConfig(roots);
    configured.records = { ...configured.records, endpoints: [uploadEndpoint] };
    return upload(configured);
  }
  const sourceId = await resolveAgentSource(scriptsRoot, option(options, '--source') || 'chatgpt');
  const inspected = await loadConfig({ roots, sourceId, readOnly: true });
  if (isRecordsLayout(inspected)) {
    return upload({ ...inspected, viewer: false, viewOnly: false, readOnly: false });
  }
  if (desktop && !dependencies.runRefresh && !dependencies.syncPublished) throw fail('CHATGPT_MIGRATION_REQUIRED', 'Migrate this legacy diary to records v2 before publishing through the native tray. Imported records and existing diaries are preserved.');
  const config = await loadConfig({ roots, sourceId });
  if (config.sourceKind !== 'chatgpt') throw fail('CHATGPT_SOURCE_INVALID', 'Select a ChatGPT source to publish imported messages.');
  const defaultId = await resolveAgentSource(scriptsRoot, 'default') || sourceId;
  const web = defaultId === sourceId ? config : await loadConfig({ roots, sourceId: defaultId });
  const pull = () => (dependencies.syncPublished || syncPublished)(web, { pullOnly: true });
  const before = await pull();
  const pointer = await (dependencies.readRemoteSnapshot || readRemoteSnapshot)(web);
  const full = Boolean(option(options, '--full-history'));
  const plan = full ? null : await (dependencies.planPublication || planPublication)(config, { remoteRoot: pointer?.root });
  if (!full && !plan.days.length) return { state: 'no_pending_publication', source_id: sourceId, web_sync: before, model_work_performed: false };

  await (dependencies.runRefresh || runRefresh)(config, { chatgptFullHistory: full });
  const status = assertActionComplete('refresh', await (dependencies.getStatus || getStatus)(config));
  const view = defaultId === sourceId ? status.sync : await pull();
  return { state: 'completed', source_id: sourceId, dates: plan?.days.map(day => day.date) ?? null, data_action: status.data_action, sync: status.sync, integration: status.integration, web_sync: view };
}
