import path from 'node:path';
import os from 'node:os';

/** Compatibility for genuine exports from sources without a native collector. */
export default {
  id: 'imported', contractVersion: 1, aliases: ['imported-records'], fallback: true,
  incrementalCollector: true, recordAdapter: 'imported-records', sourcePrefix: 'source',
  defaultPort: 4318, defaultLabel: 'Coding agent', settings: {}, refreshDisplay: false,
  collectorOptions(kind, options = {}, environment = {}, existing = {}) {
    return { kind, recordRoot: options.recordRoot || existing?.recordRoot || path.join(environment.userHome || os.homedir(), '.' + kind), recordAdapter: 'imported-records' };
  },
  configFields() { return {}; }, profileFields() { return {}; },
  recordsConfig(config, { endpoint, originalRuntime }) { return { importedRecordsRoot: endpoint.recordsRoot || originalRuntime }; },
  async collect(config, context = {}) {
    const records = await import('./records.mjs');
    if (context.records) await records.importAgentRecords(config, context.records);
    return { ...await records.collectImportedSnapshot(config), evidenceCoverage: 'partial' };
  },
  async collectRecords(config) {
    const snapshot = await (await import('./records.mjs')).collectImportedSnapshot({ ...config, runtimeRoot: config.importedRecordsRoot || config.runtimeRoot }, { persist: false });
    return { messages: snapshot.days.flatMap(day => day.messages), coverage: { status: 'partial', scope: 'genuine_imported_visible_text' } };
  },
  async hasNewLocalRecords(config, window) {
    const { hasLocalRecordsInWindow } = await import('../../shared/local-record-activity.js');
    try { return hasLocalRecordsInWindow((await (await import('./records.mjs')).collectImportedSnapshot(config, { persist: false })).days.flatMap(day => day.messages), window, config.historyScope); }
    catch (error) { if (error.code === 'AGENT_EXPORT_REQUIRED') return false; throw error; }
  },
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
    return { packet: await (dependencies.organizeSourcePacket || organizeSourcePacket)(config, packet, { invoke: dependencies.invoke, onProgress: context.onProgress }), expectedInputHash };
  },
};
