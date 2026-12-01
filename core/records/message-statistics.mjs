import fs from 'node:fs/promises';
import path from 'node:path';
import { acquireLock, assertProjectPath, atomicJson, readJson } from '../common.mjs';
import { publishedPath } from '../data-layout.mjs';
import { publishSource, sourcePacketInputHash } from '../source-packet.mjs';
import { collectIntegrationInput, readIntegrationSnapshot, rebindIntegrationUserMessageCounts } from '../integration.mjs';
import { addUserMessageCounts, readUserMessageCount } from '../user-message-counts.mjs';
import { addPacketTimeAnchors } from '../message-time-anchors.mjs';
import { getFeatures, isFeatureEnabled } from '../extensions.mjs';
import { readPreferences } from '../preferences.mjs';
import { readUploadedRecords } from './storage.mjs';
import { readConsumption } from './central-integration.mjs';
import { publishedRecordMaterial } from './message-materials.mjs';

/** Explicit model-free repair. Facts, raw chains, receipts and human sidecars
 * are preserved; incomplete raw snapshots never overwrite exact old counts. */
export async function repairRecordMessageStatistics(config, { integrate = false, sync = false, timeAnchors = false, repairLocalSource = null, dependencies = {} } = {}) {
  if (config.viewer || config.viewOnly) throw Object.assign(new Error('READ_ONLY'), { code: 'READ_ONLY' });
  if (!integrate) throw Object.assign(new Error('Records-v2 statistics repair requires --integrate so the accepted diary and its source counts remain consistent. This does not call a model.'), { code: 'RECORDS_STATISTICS_INTEGRATION_REQUIRED' });
  const locks = [];
  let lease;
  const synchronize = sync ? dependencies.runSync || (await import('../sync.mjs')).runSync : null;
  try {
    locks.push(await acquireLock(config, assertProjectPath(config, path.join(config.runtimeRoot, 'data-action.lock')), { kind: 'message-statistics' }));
    locks.push(await acquireLock(config, assertProjectPath(config, path.join(config.dataRoot, '.runtime/central-integration.lock')), { kind: 'message-statistics' }));
    if (sync) {
      lease = await (dependencies.acquireIntegrationLease || (await import('./main-sync.mjs')).acquireRemoteIntegrationLease)(config);
      const pulled = await synchronize(config, { pullOnly: true });
      if (pulled.state !== 'synced') throw Object.assign(new Error(pulled.error || 'SYNC_NOT_COMPLETED'), { code: pulled.code || 'SYNC_NOT_COMPLETED' });
    }
    const journalFile = assertProjectPath(config, path.join(config.runtimeRoot, 'message-statistics-repair.json'));
    const saved = integrate ? await readJson(journalFile) : null;
    const priorInput = integrate ? saved?.prior_input || await collectIntegrationInput(config) : null;
    if (integrate) {
      const reviewed = await readIntegrationSnapshot(config);
      if (!reviewed || reviewed.manifest.input_hash !== priorInput.inputHash
        || saved && (saved.schema_version !== 1 || saved.version !== reviewed.manifest.version || saved.time_anchors !== timeAnchors)
        || !saved && reviewed.stale) throw Object.assign(new Error('INTEGRATION_METADATA_BASE_UNAVAILABLE'), { code: 'INTEGRATION_METADATA_BASE_UNAVAILABLE' });
      if (!saved) await atomicJson(journalFile, { schema_version: 1, version: reviewed.manifest.version, time_anchors: timeAnchors, prior_input: priorInput });
    }
    const snapshot = await readUploadedRecords(config), preferences = await readPreferences(config);
    const report = { model_called: false, metadata_only: true, sources: [], skipped_dates: [] };
    if (repairLocalSource) report.local_source = await repairLocalSource();
    for (const raw of snapshot.sources) {
      const endpoint = raw.metadata.endpoint_id, base = publishedPath(config, 'sources', endpoint);
      const active = await readJson(path.join(base, 'active.json'));
      if (!active) continue;
      const root = path.join(base, 'versions', active.version);
      const packet = { protocol_version: 1, source: await readJson(path.join(root, 'source.json')), projects: await readJson(path.join(root, 'projects.json')), display: await readJson(path.join(root, 'display.json')), days: [] };
      if (packet.source?.writer_id !== raw.head.writer_id) throw Object.assign(new Error('SOURCE_WRITER_CONFLICT'), { code: 'SOURCE_WRITER_CONFLICT' });
      const ledger = await readConsumption(config, endpoint, raw.head.writer_id), materials = [], changes = [];
      for (const name of (await fs.readdir(path.join(root, 'days'))).sort()) {
        if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(name)) continue;
        const day = await readJson(path.join(root, 'days', name));
        const material = publishedRecordMaterial(raw, day, ledger.consumed_through_sequence);
        if (!material.completeSnapshot) { packet.days.push(day); report.skipped_dates.push({ source_id: endpoint, date: day.date }); continue; }
        materials.push(material);
        const updated = addUserMessageCounts(day, material, message => message.role === 'user' ? 'human' : 'agent');
        for (const row of day.projects) {
          const before = readUserMessageCount(day, row), after = readUserMessageCount(updated, row);
          if (before !== after) changes.push({ date: day.date, project_id: row.project_id, before, after });
        }
        packet.days.push(updated);
      }
      const sourceConfig = { ...config, sourceId: endpoint, sourceKind: packet.source.kind, writerId: packet.source.writer_id, runtimeRoot: path.join(config.runtimeRoot, 'central', endpoint) };
      const available = { days: materials, classify: message => message.role === 'user' ? 'human' : 'agent' };
      // Omit unmatched dates from anchor recomputation: absent raw must preserve
      // earlier validated means rather than replacing them with a missing mean.
      let updated = packet;
      if (timeAnchors) {
        const selected = new Set(materials.map(day => day.date));
        const anchored = addPacketTimeAnchors({ ...packet, days: packet.days.filter(day => selected.has(day.date)) }, available);
        updated = { ...packet, display: anchored.display };
      }
      // expectedInputHash belongs to the original public packet, before repair.
      const originalDays = await Promise.all(packet.days.map(day => readJson(path.join(root, 'days', day.date + '.json'))));
      await lease?.assertCurrent();
      const publication = await publishSource(sourceConfig, updated, { expectedInputHash: sourcePacketInputHash({ ...packet, days: originalDays }) });
      for (const feature of getFeatures(config)) if (feature.afterSourcePublication && isFeatureEnabled(feature, preferences)) {
        await feature.afterSourcePublication({ config: sourceConfig, publication, dependencies: { materials: available, incrementalRecords: true } });
      }
      report.sources.push({ source_id: endpoint, publication, count_changes: changes, complete_dates: materials.length });
    }
    await lease?.assertCurrent();
    if (integrate) {
      report.integration = await rebindIntegrationUserMessageCounts(config, { timeAnchors, priorInput });
      await fs.rm(journalFile, { force: true });
    }
    if (sync) {
      report.sync = await synchronize(config, { operation: 'refresh' });
      if (report.sync.state !== 'synced' || report.sync.pending) throw Object.assign(new Error(report.sync.error || 'SYNC_NOT_COMPLETED'), { code: report.sync.code || 'SYNC_NOT_COMPLETED' });
    }
    return report;
  } finally { await lease?.release(); for (const lock of locks.reverse()) await lock.release(); }
}
