import path from 'node:path';
import { loadConfig, acquireLock, acquireConfigurationLock, atomicJson, modelSettings, readJson, scriptsRoot, workspaceRoot, validSourceId, normalizeSourcePath } from '../../core/common.mjs';
import { assertCollectorPath, assertUpdateWriter } from '../../core/engine.mjs';
import { initializePreferences } from '../../core/preferences.mjs';
import { importCursorRecords, importCursorResult, prepareCursorPacket, getCursorStatus, withCursorLock } from './records.mjs';
import { exportCursorRecords } from './export.mjs';
import { createSourceIdentity } from '../../core/source-packet.mjs';
import { getStatus, runPush } from '../../core/workflow.mjs';
import { resolveInstallationDataRoot } from '../../shared/installation-data.mjs';
import { isRecordsLayout } from '../../core/data-layout.mjs';
import { loadCollectorConfig, runCollectorCommand } from '../../app/records-command.mjs';

export async function runCommand({ command, flag, option, portOption, output }, dependencies = {}) {
  const roots = dependencies.roots || { scriptsRoot, workspaceRoot };
  if (command === 'init-cursor') {
    const installation = await resolveInstallationDataRoot({ workspaceRoot, scriptsRoot }, { allowMissing: true });
    const configurationLock = await acquireConfigurationLock();
    try {
    await resolveInstallationDataRoot({ workspaceRoot, scriptsRoot }, { dataDirectory: installation.dataDirectory, allowMissing: true });
    const pointerFile = path.join(scriptsRoot, '.local', 'cursor-profile.json');
    await assertCollectorPath({ workspaceRoot }, pointerFile);
    const initLock = await acquireLock({ workspaceRoot }, await assertCollectorPath({ workspaceRoot }, path.join(scriptsRoot, '.local', 'cursor-init.lock')), { kind: 'cursor-init' });
    try {
    const pointer = await readJson(pointerFile), suppliedId = option('--id');
    const sourceId = suppliedId || pointer?.sourceId || null;
    if (sourceId && !validSourceId(sourceId)) throw new Error('The Cursor source ID is invalid.');
    const existingFile = sourceId && path.join(scriptsRoot, '.local', 'profiles', sourceId + '.json');
    if (existingFile) await assertCollectorPath({ workspaceRoot }, existingFile);
    const existing = existingFile && await readJson(existingFile);
    if (existing && existing.sourceKind !== 'cursor' && !existing.sourceKind?.startsWith('cursor-')) throw new Error('This source already belongs to another collector. Use a separate Cursor source.');
    if (pointer?.sourceId && !suppliedId && !existing) throw new Error('The Cursor pointer configuration is missing. Restore it while preserving the writer identity.');
    const identity = createSourceIdentity({ kind: 'cursor', label: option('--label', existing?.sourceLabel || 'Local Cursor'), sourceId: sourceId || undefined, writerId: existing?.writerId });
    const backend = option('--backend', existing?.grokBackend || 'external');
    if (!['external', 'api'].includes(backend)) throw new Error('--backend supports external or api only.');
    const file = path.join(scriptsRoot, '.local', 'profiles', identity.sourceId + '.json');
    await assertCollectorPath({ workspaceRoot }, file);
    const main = await readJson(path.join(scriptsRoot, '.local', 'config.json'));
    const processingBackend = option('--processing-backend', existing?.processingBackend || 'grok');
    if (!['grok', 'codex-luna'].includes(processingBackend)) throw new Error('--processing-backend supports grok or codex-luna only.');
    const selected = modelSettings({ sourceKind: 'cursor', processingBackend: processingBackend === 'grok' ? null : processingBackend });
    const local = { ...existing, ...(!existing?.sourceId ? { dataDirectory: installation.dataDirectory } : {}), ...identity, runtimeMode: 'profile', runtimeProfile: identity.sourceId, port: portOption() ?? existing?.port ?? 4319, grokBackend: backend, processingBackend: processingBackend === 'grok' ? null : processingBackend, cursorAutoExport: flag('--no-auto-export') ? false : flag('--auto-export') ? true : existing?.cursorAutoExport ?? false, model: selected.model, reasoning: selected.reasoning, dataRemote: existing?.dataRemote || main?.dataRemote || null };
    const initialized = await initializePreferences({ workspaceRoot, scriptsRoot, dataRoot: installation.dataRoot }, local, { ...(portOption() != null ? { port: portOption() } : {}), ...(flag('--no-auto-export') || flag('--auto-export') ? { cursorAutoExport: !flag('--no-auto-export') } : {}) });
    await atomicJson(file, initialized.local);
    await atomicJson(pointerFile, { schema_version: 1, sourceId: identity.sourceId, config: file });
    output({ source_id: identity.sourceId, config: file, port: initialized.settings.port, backend: local.processingBackend || backend, auto_export: initialized.settings.cursorAutoExport, model: local.model, reasoning_effort: local.reasoning, reused: Boolean(existing) });
    } finally { await initLock.release(); }
    } finally { await configurationLock.release(); }
    return;
  }
  const pointer = await readJson(path.join(roots.scriptsRoot, '.local', 'cursor-profile.json'));
  const sourceId = option('--source', pointer?.sourceId || null);
  if (!sourceId) throw new Error('Run init-cursor to initialize a separate Cursor source first.');
  const inspected = await loadConfig({ roots, sourceId, readOnly: true, port: portOption() });
  if (!isRecordsLayout(inspected) && ['win32', 'darwin'].includes(dependencies.collectorDependencies?.platform || process.platform) && ['cursor-publish', 'cursor-prepare'].includes(command)) throw Object.assign(new Error('Migrate this diary to records v2 before uploading or organizing it through the unified tray.'), { code: 'CURSOR_MIGRATION_REQUIRED' });
  if (isRecordsLayout(inspected) && ['cursor-publish', 'cursor-prepare'].includes(command)) {
    if (flag('--view-only')) throw new Error('A read-only view cannot upload records.');
    const collector = await loadCollectorConfig(roots);
    const candidates = collector.records.endpoints.filter(endpoint => endpoint.platform === 'cursor');
    const bound = candidates.filter(endpoint => endpoint.sourceId === sourceId || endpoint.endpoint_id === sourceId);
    const root = inspected.cursorDatabasePath && path.dirname(path.dirname(inspected.cursorDatabasePath));
    const matching = bound.length ? bound : candidates.filter(endpoint => root && normalizeSourcePath(endpoint.recordRoot) === normalizeSourcePath(root));
    if (!matching.length) throw Object.assign(new Error('Register this Cursor record root with collector configure before uploading it.'), { code: 'RECORDS_ENDPOINT_REQUIRED' });
    const selection = bound.length ? sourceId : matching[0].endpoint_id;
    output(await (dependencies.runCollectorCommand || runCollectorCommand)(['once', '--source', selection], roots, dependencies.collectorDependencies || {}));
    return;
  }
  if (isRecordsLayout(inspected) && command === 'cursor-result') throw new Error('Per-source model processing is retired. Run the central diary refresh to process uploaded records.');
  const config = isRecordsLayout(inspected) ? { ...inspected, viewer: flag('--view-only'), readOnly: false } : await loadConfig({ roots, sourceId, viewer: flag('--view-only'), port: portOption() });
  if (command === 'cursor-export') {
      output(await withCursorLock(config, async lock => {
        const exported = await exportCursorRecords(config);
        const imported = await importCursorRecords(config, exported.file, { heldLock: lock });
        return { export: exported.report, import: imported };
      }));
    } else if (command === 'cursor-import') {
      const records = option('--records');
      if (!records) throw new Error('cursor-import requires --records <genuine-export-file-inside-project>.');
      output(await importCursorRecords(config, path.resolve(records)));
    } else if (command === 'cursor-result') {
      const result = option('--result'), requestHash = option('--request');
      if (!result) throw new Error('cursor-result requires --result <result-file-inside-project>.');
      if (requestHash && !/^[a-f0-9]{64}$/.test(requestHash)) throw new Error('--request must be the genuine request\'s 64-character prompt_hash.');
      output(await importCursorResult(config, path.resolve(result), { requestHash }));
    } else if (command === 'cursor-requests') output(await getCursorStatus(config));
    else if (command === 'cursor-prepare') {
      let ready = false;
      try {
        const packet = await withCursorLock(config, async lock => {
          await assertUpdateWriter(config);
          if (config.cursorAutoExport) {
            const exported = await exportCursorRecords(config);
            await importCursorRecords(config, exported.file, { heldLock: lock });
          }
          return prepareCursorPacket(config);
        });
        ready = true;
        output({ ready, state: 'prepared', dates: packet.days.map(day => day.date), next: 'cursor-publish', cursor: await getCursorStatus(config) });
      } catch (error) {
        if (error.code !== 'GROK_EXTERNAL_REQUIRED') throw error;
        output({ ready, state: 'awaiting_grok', cursor: await getCursorStatus(config) });
      }

  } else if (command === 'cursor-publish') {
    await runPush(config); output(await getStatus(config));
  } else throw new Error('Unsupported Cursor command.');
}
