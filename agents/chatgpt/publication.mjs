import fs from 'node:fs/promises';
import path from 'node:path';
import { hash, readJson } from '../../core/common.mjs';
import { assertCollectorPath } from '../../core/collector-path.mjs';
import { readSummaryPublicationReceipts } from '../../core/summarizer.mjs';
import { collectChatGPTSnapshot } from './records.mjs';

/** First-seen metadata proposes the pre-day registry; exact existing cache keys,
 * receipt hashes and published facts alone decide whether it is valid proof. */
export async function publicationReceipts(config, { sourceRoot, selected }) {
  const daysRoot = await assertCollectorPath(config, path.join(sourceRoot, 'days'));
  const files = (await fs.readdir(daysRoot).catch(error => { if (error.code === 'ENOENT') return []; throw error; })).filter(name => /^\d{4}-\d{2}-\d{2}\.json$/.test(name)).sort();
  if (!files.length) return [];
  const published = await readJson(await assertCollectorPath(config, path.join(daysRoot, files.at(-1))));
  if (published?.model !== selected.model || published.reasoning_effort !== selected.reasoning) return [];
  const registry = await readJson(await assertCollectorPath(config, path.join(sourceRoot, 'projects.json')));
  if (!Array.isArray(registry)) return [];
  const snapshot = await collectChatGPTSnapshot(config, { persist: false }), material = snapshot.days.find(day => day.date === published.date);
  const complete = await readSummaryPublicationReceipts(config, { material, registry, published });
  if (complete.length || !material) return complete;
  const beforeIds = new Set();
  for (const file of files.slice(0, -1)) {
    const previous = await readJson(await assertCollectorPath(config, path.join(daysRoot, file)));
    for (const row of previous?.projects || []) beforeIds.add(row.project_id);
    for (const alias of previous?.topic_resolution_aliases || []) for (const id of alias.member_topic_ids || []) beforeIds.add(id);
  }
  for (const project of registry) if (project.topic_redirect_evidence?.date < published.date) {
    beforeIds.add(project.id);
    for (const id of project.topic_redirect_evidence.member_topic_ids || []) beforeIds.add(id);
  }
  const nativeIds = new Set(snapshot.projects.map(project => project.id));
  const originalRedirects = project => {
    if (project.topic_redirect_evidence?.date !== published.date) return project;
    const { topic_redirect, topic_redirect_evidence, ...original } = project;
    return original;
  };
  const stripped = registry.map(originalRedirects), beforeDay = stripped.filter(project => !project.id.startsWith('topic-') || nativeIds.has(project.id) || beforeIds.has(project.id));
  const tried = new Set([hash(registry)]);
  for (const candidate of [stripped, beforeDay]) {
    const key = hash(candidate); if (tried.has(key)) continue; tried.add(key);
    const receipts = await readSummaryPublicationReceipts(config, { material, registry: candidate, published });
    if (receipts.length) return receipts;
  }
  return [];
}
