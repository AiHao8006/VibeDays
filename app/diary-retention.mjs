import { publishedPath } from '../core/data-layout.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { acquireConfigurationLock, acquireLock, hash, readJson } from '../core/common.mjs';
import { withUserDataLock, writePreferencePatch } from '../core/preferences.mjs';
import { validatePublishedTree } from '../core/source-packet.mjs';
import { integrationInputFromTree, validateIntegrationTree } from '../core/integration.mjs';
import { compactDiaryTree, discardPrivateDiaryRevisions } from '../core/diary-retention.mjs';

/** Explicit, model-free maintenance. All sources retain their own current facts. */
export async function compactDiaries(config, { apply = false } = {}) {
  const sources = await validatePublishedTree(config.dataRoot);
  const before = await integrationInputFromTree(config.dataRoot, sources);
  const integrated = await validateIntegrationTree(config.dataRoot);
  const report = { action: 'compact-diaries', policy: 'latest', source_ids: sources.sources.map(source => source.sourceId), project_days: before.days.reduce((n, day) => n + day.entries.length, 0), dates: before.days.map(day => day.date), model_called: false, applied: false };
  if (!apply) return report;
  if (config.viewer || config.readOnly || config.demoMode) throw Object.assign(new Error('VIEW_ONLY'), { code: 'VIEW_ONLY' });
  const locks = [];
  try {
    locks.push(await acquireConfigurationLock(config));
    for (const file of [path.join(config.runtimeRoot, 'data-action.lock'), path.join(config.runtimeRoot, 'sync/sync.lock'), path.join(config.runtimeRoot, 'collector.lock'), path.join(config.dataRoot, '.runtime/integrated/writer.lock'), ...report.source_ids.sort().map(id => path.join(config.dataRoot, '.runtime', id, 'writer.lock'))]) locks.push(await acquireLock(config, file, { kind: 'diary-retention' }));
    for (const source of sources.sources) {
      const active = await readJson(path.join(source.root, 'active.json'));
      if (source.effectiveRoot !== (active ? path.join(source.root, 'versions', active.version) : source.root)) throw new Error('Diary publication changed before retention migration.');
    }
    const current = await integrationInputFromTree(config.dataRoot, sources);
    if (current.inputHash !== before.inputHash) throw new Error('Diary inputs changed before retention migration.');
    const oldDays = integrated && hash(integrated.days);
    const result = await withUserDataLock(config, async () => {
      const result = await compactDiaryTree(config, config.dataRoot, { sources, snapshot: integrated });
      await writePreferencePatch(config, { diaryRetention: 'latest' });
      return result;
    });
    const after = await integrationInputFromTree(config.dataRoot), next = await validateIntegrationTree(config.dataRoot);
    if (after.inputHash !== before.inputHash || oldDays !== (next && hash(next.days))) throw new Error('Retention migration changed current diary facts.');
    const counts = {};
    for (const source of report.source_ids) counts[source] = (await fs.readdir(publishedPath(config, 'sources', source, 'versions')).catch(() => [])).length;
    const privateRevisions = await discardPrivateDiaryRevisions(config);
    return { ...report, applied: true, current_facts_unchanged: true, removed_directories: result.removed.length, removed_private_revisions: privateRevisions, source_versions: counts, integrated_versions: next ? 1 : 0 };
  } finally { for (const lock of locks.reverse()) await lock.release(); }
}
