import fs from 'node:fs/promises';
import path from 'node:path';
import { acquireLock, readJson } from './common.mjs';
import { assertCollectorPath, effectiveSourceRoot } from './engine.mjs';
import { getAgent, getFeatures, isFeatureEnabled } from './extensions.mjs';
import { readPreferences } from './preferences.mjs';
import { addUserMessageCounts, readUserMessageCount } from './user-message-counts.mjs';
import { addPacketTimeAnchors } from './message-time-anchors.mjs';

const fail = code => Object.assign(new Error(code), { code });
async function privateJson(config, file) { return readJson(await assertCollectorPath(config, file)); }

/** Read only authentic project-local checkpoints and provenance. No scan or model call. */
export async function loadUserCountMaterials(config) {
  if (config.viewer || config.viewOnly) return { days: [], classify: () => null };
  const adapter = await getAgent(config);
  return adapter.readUserCountMaterials ? adapter.readUserCountMaterials(config) : { days: [], classify: () => null };
}

export async function addPacketUserMessageCounts(config, packet, materials = null) {
  const available = materials || await loadUserCountMaterials(config), byDate = new Map(available.days.map(day => [day.date, day]));
  const result = structuredClone(packet);
  result.days = result.days.map(day => addUserMessageCounts(day, byDate.get(day.date), available.classify));
  return result;
}

/** Publish count metadata through the normal writer/CAS path, preserving all facts. */
async function backfillUnlocked(config, { timeAnchors = false } = {}) {
  if (config.viewer || config.viewOnly) throw fail('READ_ONLY');
  const { publishSource, sourcePacketInputHash, validateSourcePacket } = await import('./source-packet.mjs');
  const root = await effectiveSourceRoot(config), source = await privateJson(config, path.join(root, 'source.json'));
  if (!source) throw fail('SOURCE_NOT_PUBLISHED');
  const packet = { protocol_version: 1, source, projects: await privateJson(config, path.join(root, 'projects.json')), display: await privateJson(config, path.join(root, 'display.json')), days: [] };
  for (const name of (await fs.readdir(await assertCollectorPath(config, path.join(root, 'days')))).sort()) if (/^\d{4}-\d{2}-\d{2}\.json$/.test(name)) packet.days.push(await privateJson(config, path.join(root, 'days', name)));
  validateSourcePacket(config, packet);
  const expectedInputHash = sourcePacketInputHash(packet), available = await loadUserCountMaterials(config);
  let updated = await addPacketUserMessageCounts(config, packet, available);
  if (timeAnchors) updated = addPacketTimeAnchors(updated, available);
  const projectDays = updated.days.flatMap(day => day.projects.map(row => ({ date: day.date, project_id: row.project_id, count: readUserMessageCount(day, row) })));
  const publication = await publishSource(config, updated, { expectedInputHash });
  return { operation: 'user-message-counts-v1', source_id: config.sourceId, model_called: false, publication, ...(timeAnchors ? { time_anchors: true } : {}), exact_project_days: projectDays.filter(row => row.count !== null).length, fallback_project_days: projectDays.filter(row => row.count === null).length, user_messages: projectDays.reduce((sum, row) => sum + (row.count || 0), 0), project_days: projectDays };
}

async function withCountMaintenance(config, operation) {
  if (config.viewer || config.viewOnly) throw fail('READ_ONLY');
  const actionLock = await acquireLock(config, await assertCollectorPath(config, path.join(config.runtimeRoot, 'data-action.lock')), { kind: 'data-action', action: 'message-counts', sourceId: config.sourceId });
  let collectorLock;
  try {
    collectorLock = await acquireLock(config, await assertCollectorPath(config, path.join(config.runtimeRoot, 'collector.lock')), { kind: 'user-message-counts', sourceId: config.sourceId });
    return await operation();
  } finally { await collectorLock?.release(); await actionLock.release(); }
}

export async function backfillUserMessageCounts(config) {
  return withCountMaintenance(config, () => backfillUnlocked(config));
}

/** Explicit optional publication sync. Integration only rebinds validated count metadata. */
export async function updateUserMessageCounts(config, { integrate = false, sync = false, timeAnchors = false } = {}) {
  if (config.storageVersion === 2) return (await import('./records/message-statistics.mjs')).repairRecordMessageStatistics(config, { integrate, sync, timeAnchors, repairLocalSource: async () => {
    const materials = await loadUserCountMaterials(config);
    if (!materials.days.length) return { state: 'unavailable', model_called: false };
    let result;
    try { result = await backfillUnlocked(config, { timeAnchors }); }
    catch (error) { if (error.code === 'SOURCE_NOT_PUBLISHED') return { state: 'unavailable', model_called: false }; throw error; }
    const preferences = await readPreferences(config);
    for (const feature of getFeatures(config)) if (feature.afterSourcePublication && isFeatureEnabled(feature, preferences)) await feature.afterSourcePublication({ config, publication: result.publication, dependencies: { materials } });
    return result;
  } });
  return withCountMaintenance(config, async () => {
    const result = await backfillUnlocked(config, { timeAnchors });
    let integrationCapture;
    if (integrate) {
      const { rebindIntegrationUserMessageCounts, captureIntegration } = await import('./integration.mjs');
      result.integration = await rebindIntegrationUserMessageCounts(config, { timeAnchors });
      if (sync) integrationCapture = await captureIntegration(config);
    }
    if (sync) {
      const { runSync } = await import('./sync.mjs');
      result.sync = await runSync(config, integrationCapture ? { operation: 'refresh', integrationCapture } : {});
    }
    return result;
  });
}
