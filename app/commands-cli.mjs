import { isRecordsLayout } from '../core/data-layout.mjs';
import { writeScriptVersionWarning } from './script-version-notice.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { loadConfig, acquireLock, acquireConfigurationLock, atomicJson, readJson, scriptsRoot, workspaceRoot, validSourceId } from '../core/common.mjs';
import { getAgent, getAgents, notifySynchronization } from '../core/extensions.mjs';
import { randomUUID } from 'node:crypto';
import { getStatus, runPush, runRefresh } from '../core/workflow.mjs';
import { startServer } from './server.mjs';
import { createSourceIdentity, publishPacketFile } from '../core/source-packet.mjs';
import { runSync, getSyncStatus } from '../core/sync.mjs';
import { verifySources } from '../core/verification.mjs';
import { assertCollectorPath } from '../core/engine.mjs';
import { prepareModel } from '../core/summarizer.mjs';
import { readSettings, updateSettings, migrateSettings } from '../core/settings.mjs';
import { updateUserMessageCounts } from '../core/user-count-backfill.mjs';
import { initializePreferences } from '../core/preferences.mjs';
import { verifyServiceScope } from './service-scope.mjs';
import { localViewConfig } from './service-mode.mjs';
import { annotateUserMaintenance } from './user-maintenance.mjs';
import { reviseBriefs } from '../core/brief-revision.mjs';
import { resolveInstallationDataRoot } from '../shared/installation-data.mjs';
import { getAgentConversationCommands, parseConversationOptions } from './modules.mjs';

const args = process.argv.slice(2), command = args[0] || 'start';
const flag = name => args.includes(name);
function option(name, fallback = null) {
  const at = args.indexOf(name);
  if (at === -1) return fallback;
  if (args.indexOf(name, at + 1) !== -1 || !args[at + 1] || args[at + 1].startsWith('--')) throw new Error(`${name} requires an explicit value.`);
  return args[at + 1];
}
function portOption() {
  const value = option('--port');
  if (value == null) return null;
  const port = Number(value);
  if (!Number.isInteger(port) || port < (command === 'start' && flag('--local-only') ? 0 : 1) || port > 65535) throw new Error('The port must be between 1 and 65535. Local offline viewing can use 0 for automatic allocation.');
  return port;
}
const output = value => { writeScriptVersionWarning(value); process.stdout.write(JSON.stringify(value, null, 2) + '\n'); };
let configurationLock, installation;
try {
  const conversationCommand = getAgentConversationCommands()[command];
  if (command === 'init-source') {
    installation = await resolveInstallationDataRoot({ workspaceRoot, scriptsRoot }, { allowMissing: true });
    configurationLock = await acquireConfigurationLock();
    installation = await resolveInstallationDataRoot({ workspaceRoot, scriptsRoot }, { dataDirectory: installation.dataDirectory, allowMissing: true });
  }
  const extension = (await getAgents()).find(adapter => adapter.commands?.includes(command));
  if (command === 'collector') output(await (await import('./records-command.mjs')).runCollectorCommand(args.slice(1), { scriptsRoot, workspaceRoot }));
  else if (conversationCommand) output(await conversationCommand.run({ scriptsRoot, args, options: parseConversationOptions(args, conversationCommand), onProgress: () => {}, dependencies: {} }));
  else if (extension) await extension.runCommand({ command, args, flag, option, portOption, output });
  else if (command === 'init-source') {
    const directory = path.join(scriptsRoot, '.local'), defaultFile = path.join(directory, 'config.json');
    const current = await readJson(defaultFile);
    const suppliedId = option('--id');
    if (suppliedId && !validSourceId(suppliedId)) throw new Error('The source ID is invalid.');
    let file = suppliedId && suppliedId === current?.sourceId ? defaultFile : suppliedId ? path.join(directory, 'profiles', suppliedId + '.json') : null;
    const existing = file ? await readJson(file) : null;
    // A persisted pre-kind profile retains its legacy identity; new sources require a choice.
    const kind = option('--kind', existing ? existing.sourceKind || 'codex' : null);
    if (!kind) throw Object.assign(new Error('Provide the actual selected record platform using --kind.'), { code: 'SOURCE_KIND_REQUIRED' });
    const adapter = await getAgent({ sourceKind: kind });
    const identity = createSourceIdentity({ kind, label: option('--label', existing?.sourceLabel || adapter.defaultLabel || kind), sourceId: suppliedId || undefined, writerId: option('--writer-id', existing?.writerId || undefined) });
    if (existing?.writerId && identity.writerId !== existing.writerId) throw new Error('The writer identity of an existing source cannot be replaced.');
    const local = { ...existing, ...(!existing?.sourceId ? { dataDirectory: installation.dataDirectory } : {}), ...identity, port: portOption() ?? existing?.port ?? adapter.defaultPort ?? 4318 };
    file ||= path.join(directory, 'profiles', identity.sourceId + '.json');
    local.runtimeMode = existing?.runtimeMode || (existing?.runtimeProfile || file !== defaultFile ? 'profile' : 'root');
    local.runtimeProfile = local.runtimeMode === 'profile' ? identity.sourceId : null;
    const initialized = await initializePreferences({ workspaceRoot, scriptsRoot, dataRoot: installation.dataRoot }, local, portOption() != null ? { port: portOption() } : {});
    await atomicJson(file, initialized.local);
    if (flag('--default') && current && current.sourceId !== identity.sourceId) {
      if (!validSourceId(current.sourceId)) throw new Error('The existing default source ID is invalid.');
      const previous = await initializePreferences({ workspaceRoot, scriptsRoot, dataRoot: installation.dataRoot }, current);
      await atomicJson(path.join(directory, 'profiles', current.sourceId + '.json'), { ...previous.local, runtimeMode: current.runtimeMode || (current.runtimeProfile ? 'profile' : 'root') });
    }
    if (file === defaultFile) await atomicJson(path.join(directory, 'profiles', identity.sourceId + '.json'), initialized.local);
    if (!current || flag('--default')) await atomicJson(defaultFile, initialized.local);
    await adapter.afterConfigure?.({ workspaceRoot, scriptsRoot, dataRoot: installation.dataRoot }, initialized.local, file);
    output({ source_id: identity.sourceId, kind: identity.sourceKind, label: identity.sourceLabel, writer_id: identity.writerId, config: file, default: !current || flag('--default') || file === defaultFile });
  } else {
    if (flag('--local-only') && command !== 'start') throw new Error('--local-only is supported only by start.');
    const viewer = flag('--view-only') || flag('--local-only') || command === 'verify-sources' || command === 'settings' || command === 'start' && flag('--no-update');
    const sourceId = option('--source');
    let config = await (['start', 'push', 'update', 'refresh', 'sync'].includes(command) && !viewer && ['win32', 'darwin'].includes(process.platform) ? (await import('./collector-desktop.mjs')).loadDesktopConfig : loadConfig)({ sourceId, viewer, port: portOption() });
    if (command === 'start') {
      if (flag('--local-only')) config = localViewConfig(config);
      const expectedScope = option('--expected-scope');
      if (expectedScope) {
        const scope = await verifyServiceScope(config, expectedScope);
        config.serviceScope = scope.fingerprint;
        if (scope.remote) config.dataRemote = scope.remote;
      }
      const desktop = ['win32', 'darwin'].includes(process.platform) && !viewer;
      const result = desktop ? await (await import('./agent.mjs')).openDiary(config, { openBrowser: !flag('--no-open') }) : await startServer(config, { openBrowser: !flag('--no-open') && process.platform !== 'linux', update: !viewer });
      process.stdout.write(result.url + '\n');
    } else if (command === 'scan') {
      const scanLock = await acquireLock(config, await assertCollectorPath(config, path.join(config.runtimeRoot, 'collector.lock')), { kind: 'scan', sourceId: config.sourceId });
      try {
        const snapshot = await (await getAgent(config)).collect(config, { heldLock: scanLock });
        output({ ...snapshot.stats, errors: snapshot.errors });
      } finally { await scanLock.release(); }
    } else if (command === 'update' || command === 'refresh' || command === 'push') {
      if (['win32', 'darwin'].includes(process.platform) && !viewer) output(await (await import('./desktop-control.mjs')).runDesktopWork(config, command === 'push' ? 'upload' : 'refresh'));
      else { await (command === 'push' ? runPush : runRefresh)(config); output(await getStatus(config)); }
    } else if (command === 'revise-briefs') {
      const maintenanceOptions = { from: option('--from'), to: option('--to'), sync: flag('--sync') };
      output(await (['win32', 'darwin'].includes(process.platform) && !viewer ? (await import('./desktop-control.mjs')).runDesktopWork(config, 'revise-briefs', { maintenanceOptions }) : reviseBriefs(config, maintenanceOptions)));
    } else if (command === 'backfill-user-counts') {
      const maintenanceOptions = { integrate: flag('--integrate'), sync: flag('--sync') };
      output(await (['win32', 'darwin'].includes(process.platform) && !viewer && (maintenanceOptions.integrate || maintenanceOptions.sync) ? (await import('./desktop-control.mjs')).runDesktopWork(config, 'message-counts', { maintenanceOptions }) : updateUserMessageCounts(config, maintenanceOptions)));
    }
    else if (command === 'settings') {
      const patch = option('--set');
      if (flag('--migrate')) {
        if (patch != null) throw new Error('--migrate cannot be combined with --set.');
        output(await migrateSettings(config));
      } else if (patch == null) output(await readSettings(config));
      else {
        let parsed;
        try { parsed = JSON.parse(patch); } catch { throw new Error('--set requires a valid JSON object.'); }
        output(await updateSettings(config, parsed));
      }
    } else if (command === 'annotate-user-maintenance') output(await annotateUserMaintenance(config));
    else if (command === 'status') output(await getStatus(config));
    else if (command === 'sync-status') output(await getSyncStatus(config));
    else if (command === 'verify-sources') output(await verifySources(config, { expectedSources: (option('--expect-source', '') || '').split(',').filter(Boolean) }));
    else if (command === 'sync') {
      const result = ['win32', 'darwin'].includes(process.platform) && !viewer ? await (await import('./desktop-control.mjs')).runDesktopWork(config, 'sync', { pullOnly: flag('--pull-only') }) : await runSync(config, { pullOnly: flag('--pull-only') });
      if (!flag('--pull-only') && result?.state === 'synced' && result.pending === false && !result.code && !result.busy) await notifySynchronization(config, { id: result.sync_id || randomUUID(), kind: 'sync', origin: 'foreground', completedAt: result.completed_at || new Date().toISOString() });
      output(result);
    } else if (command === 'publish-source') {
      if (isRecordsLayout(config)) throw Object.assign(new Error('The records architecture publishes source facts only inside central refresh. Use collector once to upload original text, or refresh to integrate it.'), { code: 'CENTRAL_PUBLICATION_ONLY' });
      const packet = option('--packet');
      if (!packet) throw new Error('publish-source requires --packet.');
      const published = await publishPacketFile(config, path.resolve(packet));
      let synced;
      try { synced = await runSync(config); } catch { synced = await getSyncStatus(config); }
      if (synced?.state === 'synced' && synced.pending === false && !synced.code && !synced.busy) await notifySynchronization(config, { id: synced.sync_id || randomUUID(), kind: 'push', origin: 'foreground', completedAt: synced.completed_at || new Date().toISOString() });
      output({ publication: published, sync: synced });
    } else if (command === 'doctor') {
      if (!config.viewer) await prepareModel(config);
      process.stdout.write('The local source and project runtime directories are ready.\n');
    } else throw new Error('Available commands: start / push / refresh / revise-briefs / update / scan / status / settings / doctor / init-source / publish-source / backfill-user-counts / sync / sync-status / verify-sources / ' + (await getAgents()).flatMap(adapter => adapter.commands || []).join(' / '));
  }
} catch (error) {
  const message = command === 'settings' && error instanceof SyntaxError ? 'The local settings file is not valid JSON. Check the project configuration.' : String(error?.message || 'The operation failed.');
  process.stderr.write(/(?:gh[pousr]_|github_pat_|sk-[a-z0-9]|bearer\s|eyJ[A-Za-z0-9])/i.test(message) ? 'The operation failed. Check the project runtime status.\n' : message.slice(0, 600) + '\n');
  process.exitCode = 1;
} finally { await configurationLock?.release(); }
