import fs from 'node:fs/promises';
import path from 'node:path';
import { hash } from '../../core/common.mjs';
import { resolveInstallationDataRoot } from '../../shared/installation-data.mjs';
import { publishedRoot } from '../../core/data-layout.mjs';

export const DEFAULT_ENDPOINT = 'chatgpt:desktop-current-account';

export function timestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const date = new Date(value < 1e12 ? value * 1000 : value);
    if (!Number.isFinite(date.getTime())) return null;
    value = date.toISOString();
  }
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value) || !Number.isFinite(Date.parse(value))) return null;
  const date = value.slice(0, 10);
  if (new Date(date + 'T00:00:00Z').toISOString().slice(0, 10) !== date) return null;
  return new Date(value).toISOString();
}

export function validateCollectionScope(scope) {
  if (scope == null) return null; // Older private exports keep their original semantics.
  if (!['incremental', 'history'].includes(scope.mode) ||
      typeof scope.through !== 'string' || timestamp(scope.through) !== scope.through ||
      (scope.mode === 'incremental' ? typeof scope.after !== 'string' || timestamp(scope.after) !== scope.after || scope.after > scope.through : scope.after !== null)) {
    throw Object.assign(new Error('Invalid ChatGPT collection window.'), { code: 'CHATGPT_COLLECTION_WINDOW_INVALID' });
  }
  return scope;
}

export const localCollectionThrough = checkpoint => timestamp(checkpoint?.collected_through ?? checkpoint?.last_collection_at);

export async function resolveCollectionBoundary(config, { endpoint, sourceId, local, now }) {
  const { readPublishedSourceCollection } = await import('../../core/source-packet.mjs');
  const { dataRoot, exists } = await resolveInstallationDataRoot(config, { allowMissing: true });
  const localThrough = localCollectionThrough(local);
  const sourceRoot = path.join(publishedRoot({ ...config, dataRoot }), 'sources');
  const entries = exists ? await fs.readdir(sourceRoot, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  }) : [];
  const published = (await Promise.all(entries.filter(entry => !entry.name.startsWith('.') && (entry.isDirectory() || entry.isSymbolicLink())).map(entry => readPublishedSourceCollection(dataRoot, entry.name, 'chatgpt')))).filter(Boolean);
  const valid = value => {
    const at = timestamp(value);
    return at && at <= now ? at : null;
  };
  const exact = published.filter(item => item.checkpoint?.endpoint_sha256 === hash(endpoint)).map(item => valid(item.checkpoint.through)).filter(Boolean).sort().at(-1);
  if (valid(localThrough) && (!exact || localThrough >= exact)) return { after: localThrough, basis: 'local_import' };
  if (exact) return { after: exact, basis: 'published_import' };
  // Legacy publications did not carry the actual import time. A bound source
  // or the default account in this diary can resume from its publication time.
  const legacy = published.filter(item => !item.checkpoint && (item.sourceId === sourceId || !sourceId && endpoint === DEFAULT_ENDPOINT));
  const latest = legacy.map(item => valid(item.publishedAt)).filter(Boolean).sort().at(-1);
  return latest ? { after: latest, basis: 'legacy_publication' } : { after: null, basis: null };
}

export function eligibleThread(row, scope) {
  const updated = timestamp(row.updatedAt ?? row.updated_at);
  return scope?.mode !== 'incremental' || !updated || updated > scope.after;
}

/** Active history pages are returned in newest-to-oldest activity order. */
export function needsOlderListing(args, payload, scope) {
  if (!payload.nextCursor) return false;
  if (scope?.mode !== 'incremental' || args.mode !== 'history' || args.archived || args.source !== 'chatgpt') return true;
  const times = (payload.threads ?? []).map(row => timestamp(row.updatedAt ?? row.updated_at));
  return !times.length || times.some((at, index) => !at || index && at > times[index - 1]) || times.at(-1) > scope.after;
}

export function needsOlderBody(page, messageTimes, scope) {
  if (page.hasMore !== true) return false;
  return scope?.mode !== 'incremental' || page.order !== 'newest_first' ||
    !messageTimes.length || messageTimes.some(at => !at || at > scope.after);
}
