import path from 'node:path';
import { assertCollectorPath, prepareCollectorConfig, recordCollectorPublication } from '../../core/engine.mjs';
import { prepareSourcePacket, readPublishedSourceCollection } from '../../core/source-packet.mjs';
import { readRemoteSnapshot } from '../../core/sync.mjs';
import { collectChatGPTSnapshot } from './records.mjs';
import { timestamp } from './collection-window.mjs';

/** The collection cursor is independent of which imported records GitHub has. */
export async function planPublication(config, { remoteRoot, readRemote = readRemoteSnapshot } = {}) {
  const root = remoteRoot ?? (await readRemote(config))?.root;
  const published = root
    ? await readPublishedSourceCollection(root, config.sourceId, 'chatgpt')
    : await readPublishedSourceCollection(config.dataRoot, config.sourceId, 'chatgpt');
  const snapshot = await collectChatGPTSnapshot(config, { persist: false }).catch(error => {
    if (published && error.code === 'CHATGPT_EXPORT_REQUIRED') return { days: [] };
    throw error;
  });
  if (!published) return { initial: true, after: null, days: snapshot.days };

  const after = timestamp(published.checkpoint?.through ?? published.publishedAt);
  if (!after) throw Object.assign(new Error('The published ChatGPT source has no valid continuation timestamp.'), { code: 'CHATGPT_PUBLICATION_WINDOW_INVALID' });
  const publishedDays = new Map(published.days.map(day => [day.date, day]));
  const days = snapshot.days.filter(day => day.messages.some(message => message.timestamp > after) && day.inputHash !== publishedDays.get(day.date)?.inputHash);
  for (const day of days) {
    const old = publishedDays.get(day.date);
    if (!old) continue;
    const context = day.messages.filter(message => message.timestamp <= after);
    const refs = new Set(context.map(message => message.sessionId));
    // A late message on a published day must keep its already-published
    // context. A lost private checkpoint cannot safely replace those facts.
    if ((Number.isInteger(old.count) && context.length < old.count) || old.refs.some(ref => !refs.has(ref))) {
      throw Object.assign(new Error('The ChatGPT checkpoint lacks the earlier messages needed to extend a published day.'), { code: 'CHATGPT_PRIOR_DAY_CONTEXT_REQUIRED' });
    }
  }
  return { initial: false, after, days };
}

export async function scopedPublicationDependencies(config, plan, dependencies = {}) {
  const runtimeRoot = await assertCollectorPath(config, path.join(config.runtimeRoot, 'incremental-publication'));
  const dates = new Set(plan.days.map(day => day.date));
  const hashes = new Map(plan.days.map(day => [day.date, day.inputHash]));
  return {
    ...dependencies,
    engineDependencies: { ...dependencies.engineDependencies, partialSnapshot: true },
    // Seed from the validated public version without touching a failed
    // full-history collector or copying its unrelated summary candidates.
    prepareCollectorConfig: current => prepareCollectorConfig({ ...current, runtimeRoot, chatgptRecordsRoot: config.runtimeRoot, chatgptPublicationDates: [...dates] }),
    async prepareSourcePacket(current) {
      const packet = await prepareSourcePacket(current);
      const days = packet.days.filter(day => hashes.get(day.date) === day.input_hash);
      if (days.length !== dates.size) throw Object.assign(new Error('The ChatGPT collector did not produce the planned dates.'), { code: 'CHATGPT_PUBLICATION_WINDOW_CHANGED' });
      const anchors = Object.fromEntries(Object.entries(packet.display.anchors).filter(([date]) => dates.has(date)));
      return { ...packet, days, display: { ...packet.display, anchors } };
    },
    recordCollectorPublication: (current, publication) => recordCollectorPublication({ ...current, runtimeRoot }, publication),
  };
}
