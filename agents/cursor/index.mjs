import path from 'node:path';
import os from 'node:os';

export default {
  id: 'cursor', contractVersion: 1, aliases: [], matches: kind => kind === 'cursor' || kind?.startsWith('cursor-'),
  documentation: 'agents/cursor/README.md',
  incrementalCollector: false, recordAdapter: 'cursor', sourcePrefix: 'cursor',
  defaultPort: 4319, defaultLabel: 'Local Cursor', refreshDisplay: false,
  defaultSessionProcessing: { backend: 'agent-session', model: 'composer-2.5', reasoning: 'default', fast: false },
  settings: { cursorAutoExport: { type: 'boolean', default: false, scope: 'source' } },
  collectorOptions(kind, options = {}, environment = {}, existing = {}) {
    const legacy = existing?.cursorDatabasePath && path.dirname(path.dirname(existing.cursorDatabasePath));
    const platform = environment.platform || process.platform, home = environment.userHome || os.homedir();
    const base = environment.appData || (platform === 'win32' ? process.env.APPDATA : null) || path.join(home, ...(platform === 'darwin' ? ['Library', 'Application Support'] : ['.config']));
    return { kind, recordRoot: options.recordRoot || existing?.recordRoot || legacy || path.join(base, 'Cursor', 'User'), recordAdapter: 'cursor' };
  },
  configFields(local) {
    return { cursorAutoExport: Boolean(local.cursorAutoExport), cursorDatabasePath: local.cursorDatabasePath || null, cursorWorkspaceStorageRoot: local.cursorWorkspaceStorageRoot || null };
  },
  profileFields(binding, old = {}, options = {}) {
    return { cursorAutoExport: old.cursorAutoExport ?? (process.platform === 'win32' && !options.records), cursorDatabasePath: old.cursorDatabasePath || path.join(binding.record_root, 'globalStorage', 'state.vscdb'), cursorWorkspaceStorageRoot: old.cursorWorkspaceStorageRoot || path.join(binding.record_root, 'workspaceStorage') };
  },
  recordsConfig(config, { endpoint }) {
    return { cursorDatabasePath: endpoint.cursorDatabasePath || config.cursorDatabasePath || path.join(endpoint.recordRoot, 'globalStorage', 'state.vscdb'), cursorWorkspaceStorageRoot: endpoint.cursorWorkspaceStorageRoot || config.cursorWorkspaceStorageRoot || path.join(endpoint.recordRoot, 'workspaceStorage') };
  },
  async afterConfigure(base, profile, file) {
    const { atomicJson } = await import('../../core/common.mjs');
    const { assertCollectorPath } = await import('../../core/collector-path.mjs');
    await atomicJson(await assertCollectorPath(base, path.join(base.scriptsRoot, '.local', 'cursor-profile.json')), { schema_version: 1, sourceId: profile.sourceId, config: file });
  },
  async resolveSource(scriptsRoot) {
    const { readJson, validSourceId } = await import('../../core/common.mjs');
    const pointer = await readJson(path.join(scriptsRoot, '.local', 'cursor-profile.json'));
    if (!validSourceId(pointer?.sourceId)) throw new Error('The local Cursor source has not been initialized.');
    return pointer.sourceId;
  },
  async collect(config, context = {}) {
    const records = await import('./records.mjs');
    if (context.records) await records.importCursorRecords(config, context.records, { heldLock: context.heldLock });
    else if (config.cursorAutoExport) {
      const exported = await (await import('./export.mjs')).exportCursorRecords(config);
      await records.importCursorRecords(config, exported.file, { heldLock: context.heldLock });
    }
    const { applyHistoryScope } = await import('../../core/history-scope.mjs');
    const snapshot = applyHistoryScope(await records.readCursorSnapshot(config), config.historyScope), days = records.materialDays(config, snapshot);
    return { projects: snapshot.projects, days, errors: [], stats: { messages: snapshot.messages.length, activeDays: days.length }, evidenceCoverage: 'partial' };
  },
  async collectRecords(config, context = {}) {
    if (!config.cursorAutoExport && !config.cursorDatabasePath) {
      const saved = await (await import('./checkpoint.mjs')).readCursorSnapshot(config);
      return { messages: saved.messages, coverage: { status: 'partial', scope: 'imported_visible_text' } };
    }
    const { hash } = await import('../../core/common.mjs');
    const { isKnownRecord } = await import('../../core/records/prefix.mjs');
    const transform = message => {
      const normalized = { ...message, sessionId: message.session_id, project: { id: 'cursor-project-' + hash(message.project.key).slice(0, 24), name: message.project.name, ...(message.project.repository ? { repository: message.project.repository } : {}) } };
      const prepared = context.transform ? context.transform(normalized) : normalized;
      if (prepared?.native_key) {
        const confirmed = context.knownRecords?.[prepared.native_key];
        // This callback runs inside the native DB iterator, before its retained
        // message budget. Confirmed history must not consume a new scan's quota.
        if (isKnownRecord(confirmed, prepared)) return null;
      }
      return prepared;
    };
    const cleanupSnapshots = async () => {
      const fs = await import('node:fs/promises'), { inside } = await import('../../core/common.mjs');
      const temporary = path.resolve(config.runtimeRoot, 'cursor-db-snapshots');
      if (!inside(config.workspaceRoot, temporary) || !inside(config.runtimeRoot, temporary)) throw new Error('The Cursor snapshot cleanup path is invalid.');
      const info = await fs.lstat(temporary).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
      if (info?.isSymbolicLink()) throw new Error('Cursor snapshot cleanup cannot follow a link.');
      if (info) { if (!inside(await fs.realpath(config.workspaceRoot), await fs.realpath(temporary))) throw new Error('The Cursor snapshot cleanup path leaves the workspace.'); await fs.rm(temporary, { recursive: true, force: true }); }
    };
    await cleanupSnapshots();
    try { return await (await import('./export.mjs')).exportCursorRecords(config, { recordsOnly: true, after: context.baselineAt, transform, maximumBytes: context.maximumBytes }); }
    finally { await cleanupSnapshots(); }
  },
  async hasNewLocalRecords(config, window) {
    const { hasLocalRecordsInWindow } = await import('../../shared/local-record-activity.js');
    if (config.cursorAutoExport) {
      try {
        const exported = await (await import('./export.mjs')).exportCursorRecords(config, { reuseStableSnapshot: true });
        const { readJson } = await import('../../core/common.mjs');
        return hasLocalRecordsInWindow((await readJson(exported.file)).messages, window, config.historyScope);
      } catch (error) { if (error.code === 'CURSOR_EXPORT_EMPTY') return false; throw error; }
    }
    try { return hasLocalRecordsInWindow((await (await import('./records.mjs')).readCursorSnapshot(config)).messages, window, config.historyScope); }
    catch (error) { if (error.code === 'CURSOR_EXPORT_REQUIRED') return false; throw error; }
  },
  async beforePrepare(config, context) {
    if (!config.cursorAutoExport) return;
    const dependencies = context.dependencies || {};
    const exported = await (dependencies.exportCursorRecords || (await import('./export.mjs')).exportCursorRecords)(config);
    const imported = await (dependencies.importCursorRecords || (await import('./records.mjs')).importCursorRecords)(config, exported.file, { heldLock: context.collectorLock });
    await context.save({ collected_records: imported.total, imported_records: imported.imported, export_cutoff: exported.report?.exported_at });
  },
  async prepareLocalPacket(config, context) {
    const dependencies = context.dependencies || {};
    const { assertUpdateWriter } = await import('../../core/engine.mjs');
    const { publishedSourceInputHash } = await import('../../core/source-packet.mjs');
    await (dependencies.assertUpdateWriter || assertUpdateWriter)(config);
    const expectedInputHash = await (dependencies.publishedSourceInputHash || publishedSourceInputHash)(config);
    await context.stage('organizing_local', { local_retry: context.attempt });
    const packet = await (dependencies.prepareCursorPacket || (await import('./records.mjs')).prepareCursorPacket)(config, { invoke: dependencies.invoke, onProgress: context.onProgress });
    return { packet, expectedInputHash };
  },
  async inputFingerprint(config) {
    const records = await import('./records.mjs');
    const { applyHistoryScope } = await import('../../core/history-scope.mjs');
    const { hash } = await import('../../core/common.mjs');
    try { return hash(records.materialDays(config, applyHistoryScope(await records.readCursorSnapshot(config), config.historyScope)).map(day => [day.date, day.inputHash])); }
    catch (error) { if (error.code === 'CURSOR_EXPORT_REQUIRED') return null; throw error; }
  },
  async publicationReceipts(config, { sourceRoot, selected }) {
    const fs = await import('node:fs/promises');
    const { readJson } = await import('../../core/common.mjs');
    const days = (await fs.readdir(path.join(sourceRoot, 'days'))).filter(name => /^\d{4}-\d{2}-\d{2}\.json$/.test(name)).sort();
    const latest = days.length ? await readJson(path.join(sourceRoot, 'days', days.at(-1))) : null;
    const ids = latest?.coverage?.summary_provenance?.receipt_ids;
    return latest?.model === selected.model && latest.reasoning_effort === selected.reasoning && Array.isArray(ids) && ids.length
      ? ids.map(id => path.join(config.runtimeRoot, 'receipts', id + '.json')) : [];
  },
  async getStatus(config) {
    return { cursor: await (await import('./records.mjs')).getCursorStatus(config).catch(() => ({ state: 'invalid', guidance: 'The Cursor export checkpoint is unavailable. Check the private inbox.' })) };
  },
  health(config) { return { backend: config.processingBackend || config.grokBackend || 'external', autoCollect: Boolean(config.cursorAutoExport) }; },
  async readUserCountMaterials(config) { return (await import('./counts.mjs')).readUserCountMaterials(config); },
  errorGuidance(error) {
    if (error.code === 'GROK_EXTERNAL_REQUIRED') return 'Use Cursor with Grok 4.7 at the lowest reasoning setting to complete pending requests, save the corresponding results, then resume this operation.';
    if (error.code === 'CURSOR_EXPORT_REQUIRED') return 'No genuine Cursor records are available. Export them to the project-private inbox and run cursor-import first.';
    return null;
  },
  commands: ['init-cursor', 'cursor-export', 'cursor-import', 'cursor-result', 'cursor-requests', 'cursor-prepare', 'cursor-publish'],
  async runCommand(context) { return (await import('./commands.mjs')).runCommand(context); },
};
