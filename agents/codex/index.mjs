import path from 'node:path';
import os from 'node:os';

/** Metadata stays dependency-free so configuration can discover sources safely. */
export default {
  id: 'codex', contractVersion: 1, aliases: ['codex-local'],
  matches: kind => kind === 'codex' || kind === 'codex-local',
  incrementalCollector: true, recordAdapter: 'codex', sourcePrefix: 'codex',
  preferredBackend: 'codex-cli',
  processingHome: collector => collector.recordRoot,
  defaultPort: 4318, defaultLabel: 'Local Codex', settings: {}, refreshDisplay: true,
  collectorOptions(kind, options = {}, environment = {}, existing = {}) {
    return { kind, recordRoot: options.recordRoot || existing?.recordRoot || existing?.codexHome || environment.codexHome || process.env.CODEX_HOME || path.join(environment.userHome || os.homedir(), '.codex'), recordAdapter: 'codex' };
  },
  configFields(local, { viewer = false, userHome = os.homedir() } = {}) {
    return { codexHome: viewer ? null : local.codexHome || local.recordRoot || path.join(userHome, '.codex') };
  },
  profileFields(binding) { return { codexHome: binding.record_root }; },
  recordsConfig(config, { endpoint }) { return { codexHome: endpoint.recordRoot }; },
  async collect(config, context = {}) {
    const { collectSnapshot } = await import('./scanner.mjs');
    return { ...await collectSnapshot(config, { onProgress: context.onProgress }), evidenceCoverage: 'observed' };
  },
  async collectRecords(config, context = {}) {
    return (await import('./scanner.mjs')).collectRecordPrefix(config, context);
  },
  async hasNewLocalRecords(config, window) { return (await import('./scanner.mjs')).hasNewLocalRecords(config, window); },
  async prepareLocalPacket(config, context) {
    const dependencies = context.dependencies || {};
    if (!context.attempt) await (dependencies.runLocalUpdate || context.runLocalUpdate)(config, {
      ...(dependencies.localDependencies || {}), onProgress: context.onProgress,
      acquireCollectorLock: async () => ({ release: async () => {} }), runSync: async () => ({ state: 'local' }),
    });
    const source = await import('../../core/source-packet.mjs');
    const { organizeSourcePacket } = await import('../../core/source-organizer.mjs');
    const packet = await (dependencies.prepareSourcePacket || source.prepareSourcePacket)(config);
    const expectedInputHash = (dependencies.sourcePacketInputHash || source.sourcePacketInputHash)(packet);
    await context.stage('organizing_local', { local_retry: context.attempt });
    const packetResult = await (dependencies.organizeSourcePacket || organizeSourcePacket)(config, packet, { invoke: dependencies.invoke, onProgress: context.onProgress });
    return { packet: packetResult, expectedInputHash };
  },
  async readUserCountMaterials(config) { return (await import('./counts.mjs')).readUserCountMaterials(config); },
  async readDisplayContext(config) {
    const { readCodexProjects } = await import('./projects.mjs');
    const { readJson } = await import('../../core/common.mjs');
    return { catalog: await readCodexProjects(config), snapshot: !config.viewer && !config.viewOnly ? await readJson(path.join(config.runtimeRoot, 'snapshot.json')).catch(() => null) : null };
  },
  async metadataRevision(config) { return (await import('./projects.mjs')).codexMetadataRevision(config); },
};
