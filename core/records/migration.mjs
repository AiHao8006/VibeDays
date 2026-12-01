import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicJson, hash, readJson, processAlive, inside } from '../common.mjs';
import { checkedPath, recordsFault, walkData, writeDataFiles, validateProtocol } from './archive.mjs';
import { isDiaryContentFile } from '../data-layout.mjs';

const humanFiles = new Set(['preferences.json', 'bubble-edits.json', 'manual-records.json', 'project-colors.json', 'project-icons.json', 'project-merges.json', 'project-separations.json']);
function destination(relative) {
  if (isDiaryContentFile(relative)) return 'published/' + relative;
  if (relative.startsWith('sources/') || relative.startsWith('integrated/')) return 'published/' + relative;
  if (humanFiles.has(relative) || relative.startsWith('preferences/')) return 'user-behavior/' + relative;
  if (relative.startsWith('todos/')) return 'features/todo/' + relative.slice('todos/'.length);
  if (relative.startsWith('features/')) return relative;
  if (['.gitignore', '.aidiary.json', 'README.md'].includes(relative)) return null;
  return 'unattributed/legacy-files/' + relative;
}
async function legacyFiles(config, root) {
  const files = new Map();
  async function walk(relative = '') {
    const dir = relative ? await checkedPath(config, root, relative) : root;
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (!relative && ['.git', '.runtime'].includes(entry.name)) continue;
      const name = relative ? relative + '/' + entry.name : entry.name;
      if (entry.isSymbolicLink()) throw recordsFault('SOURCE_SYMLINK', 'Migration cannot follow data links.');
      if (entry.isDirectory()) await walk(name);
      else if (entry.isFile()) {
        const file = await checkedPath(config, root, name), stat = await fs.stat(file);
        if (stat.size > 16 * 1024 * 1024) throw recordsFault('RECORDS_MIGRATION_LIMIT', 'A legacy file exceeds the migration limit.');
        files.set(name, await fs.readFile(file, 'utf8'));
      } else throw recordsFault('RECORDS_MIGRATION_INVALID', 'An unsupported data entry prevents migration.');
    }
  }
  await walk(); return files;
}
const digest = files => hash([...files].sort(([a], [b]) => a.localeCompare(b)));
async function ensureStopped(config) {
  const localRoot = config.localRoot || path.join(config.scriptsRoot, '.local');
  const roots = new Set([config.runtimeRoot, localRoot]);
  for (const entry of await fs.readdir(path.join(localRoot, 'profiles'), { withFileTypes: true }).catch(() => [])) if (entry.isDirectory()) roots.add(path.join(localRoot, 'profiles', entry.name));
  for (const root of roots) {
    if (!root) continue;
    for (const name of ['server.lock', 'desktop-owner.json']) {
      const owner = await readJson(path.join(root, name));
      if (owner?.pid && (!owner.dataRoot || path.resolve(owner.dataRoot) === path.resolve(config.dataRoot)) && processAlive(owner.pid)) throw recordsFault('RECORDS_MIGRATION_SERVICE_RUNNING', 'Quit this installation from the tray before applying the data migration.');
    }
  }
}
async function viewDigest(config, root, storageVersion) {
  const { readTimelineDays, readProjectCatalog } = await import('../timeline.mjs');
  const view = { ...config, dataRoot: root, writerDataRoot: undefined, storageVersion, viewer: true, publishedOnly: true, readOnly: true, effectiveRoot: undefined };
  const days = await readTimelineDays(view), projects = await readProjectCatalog(view);
  const normalize = value => {
    if (Array.isArray(value)) return value.map(normalize);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).filter(([key]) => !['root', 'base', 'remoteRevision', 'input_hash', 'revision', 'data_revision', 'source_epoch'].includes(key)).map(([key, item]) => [key, normalize(item)]));
  };
  return { digest: hash(normalize({ days, projects })), days: days.days.length, projects: projects.projects.length };
}
/** Explicit, one-way migration. Old summaries stay summaries; no model is
 * invoked and no agent conversation history is read or uploaded. */
export async function migrateRecords(config, { apply = false, targetRoot = null, now = new Date(), compareView = true } = {}) {
  if (apply && (config.viewer || config.readOnly || config.localOnly || config.demoMode)) throw recordsFault('RECORDS_READ_ONLY', 'This mode cannot apply a data migration.');
  const protocolFile = path.join(config.dataRoot, 'published', 'protocol.json');
  const existing = await readJson(protocolFile);
  if (existing) { validateProtocol(existing); return { state: 'already_migrated', storage_version: 2, changed: false }; }
  if (apply) await ensureStopped(config);
  const input = await legacyFiles(config, config.dataRoot);
  const stamp = crypto.randomUUID();
  const work = path.join(config.localRoot || path.join(config.scriptsRoot, '.local'), 'records-migrations', stamp);
  const candidate = targetRoot || path.join(work, 'candidate');
  if (!inside(config.workspaceRoot, candidate) || path.resolve(candidate) === path.resolve(config.dataRoot)) throw recordsFault('RECORDS_MIGRATION_TARGET_INVALID', 'Migration staging must use a separate directory inside this workspace.');
  const output = new Map();
  for (const [relative, content] of input) {
    const mapped = destination(relative);
    if (!mapped) continue;
    if (output.has(mapped) && output.get(mapped) !== content) throw recordsFault('RECORDS_MIGRATION_COLLISION', 'Legacy data paths collide. Ask the Agent to preserve both versions before migration.');
    output.set(mapped, content);
  }
  output.set('published/protocol.json', JSON.stringify({ schema_version: 2, application: 'vibedays', epoch: 1, diary_id: JSON.parse(input.get('.aidiary.json') || 'null')?.diary_id || config.diaryId || crypto.randomUUID(), created_at: new Date(now).toISOString(), retention: { record_days: 90, budget_bytes: 1073741824, warning_fraction: 0.75, pressure_fraction: 0.9, emergency_discard_unprocessed: true, history_interval_days: 30 }, maintenance: { active: false }, migration: { kind: 'historical_summaries', input_digest: digest(input) } }, null, 2) + '\n');
  output.set('unattributed/migration.json', JSON.stringify({ schema_version: 1, kind: 'migration_provenance', historical_material: 'published summaries, not original chat messages', migrated_at: new Date(now).toISOString(), source_ids: [...new Set([...input.keys()].filter(name => name.startsWith('sources/')).map(name => name.split('/')[1]))].sort(), input_digest: digest(input) }, null, 2) + '\n');
  await writeDataFiles(config, candidate, output);
  const [{ validatePublishedTree }, { validateIntegrationTree }] = await Promise.all([import('../source-packet.mjs'), import('../integration.mjs')]);
  await validatePublishedTree(candidate); await validateIntegrationTree(candidate);
  const before = compareView ? await viewDigest(config, config.dataRoot, 1) : null;
  const after = compareView ? await viewDigest(config, candidate, 2) : null;
  if (before && before.digest !== after.digest) throw recordsFault('RECORDS_MIGRATION_VIEW_CHANGED', 'Migration changed the effective diary view. Keep the original data and inspect the staging directory.');
  if (digest(await legacyFiles(config, config.dataRoot)) !== digest(input)) throw recordsFault('RECORDS_MIGRATION_INPUT_CHANGED', 'Diary data changed during migration rehearsal. Stop the owner and retry against the latest data.');
  const report = { schema_version: 1, state: apply ? 'applying' : 'ready', input_digest: digest(input), output_digest: digest(output), input_files: input.size, output_files: output.size, ...(before ? { view: before } : {}), staging: candidate, backup: path.join(work, 'backup'), model_called: false };
  await atomicJson(path.join(work, 'report.json'), report);
  if (!apply) return report;
  const backup = path.join(work, 'backup');
  for (const [relative, content] of input) {
    const file = await checkedPath(config, backup, relative); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, content, { mode: 0o600 });
  }
  try {
    // Protocol marker goes last, so readers never select an incomplete v2 tree.
    const ordered = new Map([...output].filter(([relative]) => relative !== 'published/protocol.json'));
    await writeDataFiles(config, config.dataRoot, ordered);
    for (const relative of input.keys()) if (destination(relative) && destination(relative) !== relative) await fs.rm(await checkedPath(config, config.dataRoot, relative), { force: true });
    await atomicJson(protocolFile, JSON.parse(output.get('published/protocol.json')));
    const localConfigFile = config.configFile || path.join(config.scriptsRoot, '.local', 'config.json');
    const local = await readJson(localConfigFile);
    if (local) await atomicJson(localConfigFile, { ...local, storageVersion: 2, diaryId: local.diaryId || JSON.parse(output.get('published/protocol.json')).diary_id });
    report.state = 'completed'; report.completed_at = new Date().toISOString();
    await atomicJson(path.join(work, 'report.json'), report);
    return { ...report, storage_version: 2, changed: true };
  } catch (error) {
    for (const [relative, content] of input) { const file = await checkedPath(config, config.dataRoot, relative); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, content, { mode: 0o600 }); }
    for (const relative of output.keys()) if (!input.has(relative)) await fs.rm(await checkedPath(config, config.dataRoot, relative), { force: true }).catch(() => {});
    await atomicJson(path.join(work, 'report.json'), { ...report, state: 'rolled_back', code: error.code || 'MIGRATION_FAILED' });
    throw error;
  }
}
