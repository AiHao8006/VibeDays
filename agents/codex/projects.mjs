import fs from 'node:fs/promises';
import path from 'node:path';
import { hash, inside, readJson, normalizeSourcePath } from '../../core/common.mjs';
import { normalizeRepositoryIdentity } from '../../shared/repository-identity.mjs';
import { isOpaqueProjectName } from '../../shared/project-names.mjs';

const normalize = value => normalizeSourcePath(value);
const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const array = value => Array.isArray(value) ? value : [];
const catalogs = new Map();
const globalSelections = new Map();
const projectId = root => 'project-' + hash(normalize(root)).slice(0, 12);
const evidence = (source, extra = {}) => ({ source, ...extra });
const statKey = stat => stat ? `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}` : null;

/** Work stores cloud projects in these virtual roots; their IDs are not names. */
export function workProjectDirectory(value) {
  if (typeof value !== 'string') return null;
  const unprefixed = value.replace(/^\\\\\?\\/, '').replaceAll('\\', '/');
  const match = unprefixed.match(/^(.*(?:^|\/)\.chatgpt-projects\/g-p-[0-9a-f]{32})(?:\/|$)/i);
  return match ? match[1] : null;
}

const nativeProjectName = (name, paths) => isOpaqueProjectName(name) && paths.some(workProjectDirectory) ? null : name;

/** Read only local Git metadata; never invoke a command in a historical project. */
async function workingDirectoryProject(cwd) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return null;
  const workRoot = workProjectDirectory(cwd);
  if (workRoot) return { root: workRoot, common: null, repository: null, contentNamed: true };
  const original = path.resolve(cwd);
  if (!(await fs.stat(original).catch(() => null))?.isDirectory()) return null;
  let directory = original;
  for (let depth = 0; depth < 64; depth++) {
    const dotGit = path.join(directory, '.git');
    const stat = await fs.lstat(dotGit).catch(() => null);
    let gitDirectory = stat?.isDirectory() ? dotGit : null;
    if (stat?.isFile()) {
      const match = (await fs.readFile(dotGit, 'utf8').catch(() => '')).match(/^gitdir:\s*(.+)\s*$/m);
      if (match) gitDirectory = path.resolve(directory, match[1].trim());
    }
    if (gitDirectory) {
      const common = (await fs.readFile(path.join(gitDirectory, 'commondir'), 'utf8').catch(() => '')).trim();
      if (common) gitDirectory = path.resolve(gitDirectory, common);
      const text = await fs.readFile(path.join(gitDirectory, 'config'), 'utf8').catch(() => '');
      let section = '', remote = null;
      for (const line of text.split(/\r?\n/)) {
        const header = line.match(/^\s*\[([^\]]+)\]\s*$/);
        if (header) section = header[1];
        if (/^remote\s+"origin"$/i.test(section)) {
          const url = line.match(/^\s*url\s*=\s*(.*?)\s*$/i);
          if (url) remote = normalizeRepositoryIdentity(url[1].replace(/^"(.*)"$/, '$1'));
        }
      }
      return { root: directory, common: normalize(await fs.realpath(gitDirectory).catch(() => gitDirectory)), repository: remote };
    }
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return { root: original, common: null, repository: null };
}

/** Only file metadata is read here; status polling never copies or scans a database. */
export async function codexMetadataRevision(config) {
  if (!config.codexHome) return { revision: 'unavailable', databases: [] };
  const databases = (await fs.readdir(config.codexHome).catch(() => [])).filter(name => /^state_\d+\.sqlite$/.test(name)).sort((a, b) => Number(b.match(/\d+/)[0]) - Number(a.match(/\d+/)[0]));
  const files = databases.flatMap(name => [name, name + '-wal']);
  const states = await Promise.all(files.map(async name => [name, statKey(await fs.stat(path.join(config.codexHome, name)).catch(() => null))]));
  return { revision: hash({ states, global: await selectedGlobal(config) }), databases };
}

async function selectedGlobal(config) {
  if (!config.codexHome) return {};
  const file = path.join(config.codexHome, '.codex-global-state.json');
  const stamp = statKey(await fs.stat(file).catch(() => null));
  if (globalSelections.get(file)?.stamp === stamp) return globalSelections.get(file).selected;
  let value;
  try { value = await readJson(file, {}); } catch { return {}; }
  const selected = {};
  for (const key of ['local-projects', 'pinned-project-ids', 'project-order', 'thread-project-assignments', 'projectless-thread-ids', 'thread-project-membership-host-ids', 'app-server-project-id-by-legacy-project-id-by-host', 'app-server-projects-migration-by-host', 'sidebar-project-thread-orders']) selected[key] = value[key];
  const atoms = object(value['electron-persisted-atom-state']);
  selected.atoms = Object.fromEntries(['flat-project-sidebar-preferences-v1', 'unified-sidebar-project-order-v1', 'unified-sidebar-pinned-order-v1'].map(key => [key, atoms[key]]));
  globalSelections.set(file, { stamp, selected });
  return selected;
}

async function databaseMetadata(config, names) {
  const empty = { projects: [], threads: new Map(), parents: new Map() };
  if (!names.length) return empty;
  const runtime = path.resolve(config.runtimeRoot), workspace = await fs.realpath(config.workspaceRoot);
  if (!inside(workspace, runtime) || inside(path.resolve(config.codexHome), runtime)) throw new Error('The project metadata cache must remain inside this project.');
  // Verify the closest existing ancestor before creating the cache directory.
  let ancestor = runtime;
  for (;;) { try { ancestor = await fs.realpath(ancestor); break; } catch (error) { if (error.code !== 'ENOENT') throw error; ancestor = path.dirname(ancestor); } }
  if (!inside(workspace, ancestor)) throw new Error('The project metadata cache traverses a link outside the project.');
  const scratchRoot = path.join(runtime, 'project-metadata');
  await fs.mkdir(scratchRoot, { recursive: true });
  if (!inside(workspace, await fs.realpath(scratchRoot))) throw new Error('The project metadata cache traverses a link outside the project.');
  const { DatabaseSync } = await import('node:sqlite');
  for (const name of names) for (let attempt = 0; attempt < 2; attempt++) {
    const scratch = await fs.mkdtemp(path.join(scratchRoot, 'snapshot-'));
    let database;
    try {
      const original = path.join(config.codexHome, name), copied = path.join(scratch, 'state.sqlite');
      const before = await fs.stat(original), walBefore = await fs.stat(original + '-wal').catch(() => null);
      await fs.copyFile(original, copied);
      try { await fs.copyFile(original + '-wal', copied + '-wal'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      const after = await fs.stat(original), walAfter = await fs.stat(original + '-wal').catch(() => null);
      if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || Boolean(walBefore) !== Boolean(walAfter) || walBefore && (walBefore.ino !== walAfter.ino || walBefore.size !== walAfter.size || walBefore.mtimeMs !== walAfter.mtimeMs)) throw new Error('The project database changed while it was being copied.');
      database = new DatabaseSync(copied, { readOnly: true, enableForeignKeyConstraints: false, allowExtension: false });
      database.exec('PRAGMA query_only=ON');
      const tables = new Set(database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
      const result = { projects: [], threads: new Map(), parents: new Map() };
      if (tables.has('projects') && tables.has('project_roots')) {
        const columns = new Set(database.prepare('PRAGMA table_info(projects)').all().map(row => row.name));
        const selected = ['id', 'name', 'position', 'created_at_ms', 'updated_at_ms'].filter(column => columns.has(column));
        const roots = database.prepare('SELECT project_id,path,position FROM project_roots ORDER BY position').all();
        for (const row of database.prepare('SELECT ' + selected.join(',') + ' FROM projects').all()) result.projects.push({ id: row.id, codex_project_id: row.id, name: row.name, paths: roots.filter(root => root.project_id === row.id).map(root => root.path), order: row.position, latest_activity: row.updated_at_ms });
      }
      if (tables.has('threads')) {
        const columns = new Set(database.prepare('PRAGMA table_info(threads)').all().map(row => row.name));
        const selected = ['id', 'cwd', 'project_id', 'source', 'recency_at_ms', 'updated_at_ms', 'updated_at', 'recency_at'].filter(column => columns.has(column));
        for (const row of database.prepare('SELECT ' + selected.join(',') + ' FROM threads').all()) {
          let source; try { source = JSON.parse(row.source || '{}'); } catch { source = {}; }
          result.threads.set(row.id, { id: row.id, cwd: row.cwd, projectId: row.project_id, hasProjectColumn: columns.has('project_id'), parentId: source?.subagent?.thread_spawn?.parent_thread_id, recencyAt: row.recency_at_ms ?? row.updated_at_ms ?? (row.recency_at ?? row.updated_at) * 1000 });
        }
      }
      if (tables.has('thread_spawn_edges')) for (const row of database.prepare('SELECT parent_thread_id,child_thread_id FROM thread_spawn_edges').all()) result.parents.set(row.child_thread_id, row.parent_thread_id);
      return result;
    } catch { /* Retry a busy copy; incomplete metadata remains unknown. */ }
    finally {
      database?.close();
      if (!inside(runtime, scratch) || !path.basename(scratch).startsWith('snapshot-')) throw new Error('The project metadata cleanup path is invalid.');
      await fs.rm(scratch, { recursive: true, force: true });
    }
  }
  return empty;
}

function localHostObject(value, config) {
  const hosts = Object.entries(object(value));
  const exact = hosts.find(([key]) => key.startsWith('local:') && normalize(key.slice(6)) === normalize(config.codexHome));
  return object(exact?.[1] || hosts.find(([key]) => key === 'local')?.[1]);
}
const unifiedIds = value => array(value).map(item => typeof item === 'string' ? item.replace(/^codex:project:/, '') : '').filter(Boolean);

/** A shared, read-only membership adapter for scanning, repairs and rendering. */
export async function readCodexProjects(config, { metadata = null } = {}) {
  const fingerprint = await codexMetadataRevision(config);
  const cacheKey = path.resolve(config.codexHome || config.runtimeRoot);
  if (!metadata && catalogs.get(cacheKey)?.fingerprint === fingerprint.revision) return catalogs.get(cacheKey).catalog;
  const global = await selectedGlobal(config);
  const native = metadata || await databaseMetadata(config, fingerprint.databases);
  const mappings = localHostObject(global['app-server-project-id-by-legacy-project-id-by-host'], config);
  const migration = localHostObject(global['app-server-projects-migration-by-host'], config);
  const legacy = object(global['local-projects']);
  const excluded = new Set(Object.entries(mappings).filter(([id]) => id.startsWith('g-p-')).map(([, id]) => id));
  const projections = new Set((native.projects || []).filter(row => excluded.has(row.codex_project_id || row.id)).flatMap(row => [row.id, row.codex_project_id, ...array(row.paths).map(projectId)]));
  const byIdentity = new Map(), projects = [];
  const pinnedOrder = unifiedIds(object(global.atoms)['unified-sidebar-pinned-order-v1']);
  const pinned = [...new Set([...pinnedOrder, ...array(global['pinned-project-ids'])])];
  const order = [...new Set([...unifiedIds(object(global.atoms)['unified-sidebar-project-order-v1']), ...array(global['project-order'])])];
  for (const raw of native.projects || []) {
    const nativeId = raw.codex_project_id || raw.id;
    if (excluded.has(nativeId) || !array(raw.paths).length) continue;
    const legacyId = Object.entries(mappings).find(([, id]) => id === nativeId)?.[0];
    const row = { id: projectId(raw.paths[0]), name: nativeProjectName(raw.name || legacy[legacyId]?.name || 'Codex project', raw.paths), paths: [...raw.paths], kind: 'codex_project', codex_project_id: nativeId, legacy_project_id: legacyId || null, pinned: pinned.includes(legacyId) || pinned.includes(nativeId), pinned_order: Math.min(...[legacyId, nativeId].map(id => pinned.indexOf(id)).filter(index => index >= 0), Infinity), latest_activity: null, order: order.includes(legacyId) ? order.indexOf(legacyId) : raw.order ?? projects.length };
    projects.push(row); for (const id of [row.id, nativeId, legacyId].filter(Boolean)) byIdentity.set(id, row);
  }
  for (const [legacyId, raw] of Object.entries(legacy)) {
    const paths = array(raw.rootPaths || raw.paths), nativeId = mappings[legacyId];
    if (legacyId.startsWith('g-p-') || !paths.length) continue;
    const existing = byIdentity.get(nativeId) || byIdentity.get(projectId(paths[0]));
    if (existing) { byIdentity.set(legacyId, existing); continue; }
    const row = { id: projectId(paths[0]), name: nativeProjectName(raw.name || 'Codex project', paths), paths, kind: 'codex_project', codex_project_id: nativeId || null, legacy_project_id: legacyId, pinned: pinned.includes(legacyId), pinned_order: pinned.includes(legacyId) ? pinned.indexOf(legacyId) : Infinity, latest_activity: null, order: order.includes(legacyId) ? order.indexOf(legacyId) : projects.length };
    projects.push(row); for (const id of [row.id, nativeId, legacyId].filter(Boolean)) byIdentity.set(id, row);
  }
  const externalIds = new Set(array(global['projectless-thread-ids']));
  const assignments = object(global['thread-project-assignments']);
  const parents = native.parents || new Map(), threads = native.threads || new Map();
  const directories = new Map(), repositories = new Map(), commonDirectories = new Map();
  const inspectDirectory = async cwd => {
    const key = normalize(cwd);
    if (!directories.has(key)) directories.set(key, await workingDirectoryProject(cwd));
    return directories.get(key);
  };
  for (const row of projects) {
    const identities = await Promise.all(row.paths.map(inspectDirectory));
    const remotes = [...new Set(identities.map(item => item?.repository).filter(Boolean))];
    if (remotes.length === 1) { row.repository = remotes[0]; repositories.set(row.repository, row); }
    for (const item of identities) if (item?.common && !commonDirectories.has(item.common)) commonDirectories.set(item.common, row);
  }
  // The Linux CLI can have projects/project_roots tables with zero rows. Its
  // explicit cwd still identifies a workspace; preserve unknown native membership
  // and associate roots only through Git metadata or an exact directory prefix.
  const cliDirectories = [...new Set([...threads.values()].filter(thread => !thread.guardianReview && thread.threadSource !== 'guardian_review' && !externalIds.has(thread.id) && !(assignments[thread.id]?.projectKind && assignments[thread.id].projectKind !== 'local')).map(thread => thread.cwd).filter(value => typeof value === 'string' && value))].sort((a, b) => normalize(a).localeCompare(normalize(b)));
  for (const cwd of cliDirectories) {
    const normalized = normalize(cwd);
    // A default home cwd does not establish a project, even when an enclosing
    // directory happens to be a Git checkout (as in isolated source fixtures).
    if (normalized === normalize(path.dirname(config.codexHome))) continue;
    const found = await inspectDirectory(cwd);
    if (!found || !found.common && (normalize(found.root) === normalize(path.dirname(config.codexHome)) || found.root === path.parse(found.root).root)) continue;
    const covered = projects.find(row => row.paths.some(root => normalized === normalize(root) || normalized.startsWith(normalize(root) + '/')));
    if (covered && (!covered.directory_only || !found.common || commonDirectories.get(found.common) === covered)) continue;
    const existing = found.repository && repositories.get(found.repository) || found.common && commonDirectories.get(found.common);
    if (existing) {
      if (!existing.paths.some(root => normalize(root) === normalize(found.root))) existing.paths.push(found.root);
      continue;
    }
    const id = projectId(found.root);
    const row = { id, name: found.contentNamed ? null : path.basename(found.root).slice(0, 100) || 'CLI project', paths: [found.root], kind: 'codex_project', codex_project_id: null, legacy_project_id: null, pinned: false, pinned_order: Infinity, latest_activity: null, order: projects.length, directory_only: true, ...(found.repository ? { repository: found.repository } : {}) };
    projects.push(row); byIdentity.set(id, row);
    if (found.repository) repositories.set(found.repository, row);
    if (found.common) commonDirectories.set(found.common, row);
  }
  function resolveMembership(sessionId, { cwd = '', projectId: originalId = null, parentId = null, directoryProject = null } = {}, seen = new Set()) {
    if (seen.has(sessionId)) return { status: 'unknown', evidence: [evidence('parent_cycle')] };
    seen.add(sessionId);
    const official = threads.get(sessionId);
    if (externalIds.has(sessionId)) return { status: 'projectless', evidence: [evidence('explicit_projectless', { session_id: sessionId })] };
    const nativeId = official?.projectId;
    const nativeProject = byIdentity.get(nativeId);
    if (nativeProject) return { status: 'project', project_id: nativeProject.id, codex_project_id: nativeProject.codex_project_id, evidence: [evidence('native_thread_project', { session_id: sessionId, codex_project_id: nativeId })] };
    const assignment = assignments[sessionId], legacyProject = assignment?.projectKind === 'local' ? byIdentity.get(assignment.projectId) : null;
    if (legacyProject) return { status: 'project', project_id: legacyProject.id, codex_project_id: legacyProject.codex_project_id, evidence: [evidence('legacy_thread_assignment', { session_id: sessionId, legacy_project_id: assignment.projectId })] };
    if (nativeId && excluded.has(nativeId) || assignment && assignment.projectKind && assignment.projectKind !== 'local') return { status: 'projectless', evidence: [evidence('nonlocal_project_membership', { session_id: sessionId })] };
    const parent = parentId || parents.get(sessionId) || official?.parentId;
    if (parent) {
      const inherited = resolveMembership(parent, { cwd, projectId: originalId, directoryProject }, seen);
      if (inherited.status !== 'unknown' || inherited.project_id) return { ...inherited, evidence: [...inherited.evidence, evidence('parent_membership', { session_id: sessionId, parent_id: parent })] };
    }
    if (migration.threadAssignmentsMigrated === true && official?.hasProjectColumn && nativeId === null && !assignment) return { status: 'projectless', evidence: [evidence('native_null_after_migration', { session_id: sessionId })] };
    const directory = cwd || official?.cwd || '';
    const byDirectory = directoryProject && byIdentity.get(directoryProject.id) || byIdentity.get(originalId) || projects.filter(row => row.paths.some(root => normalize(directory) === normalize(root) || normalize(directory).startsWith(normalize(root) + '/'))).sort((a, b) => Math.max(...b.paths.map(root => normalize(root).length)) - Math.max(...a.paths.map(root => normalize(root).length)))[0];
    return { status: 'unknown', ...(byDirectory ? { project_id: byDirectory.id, codex_project_id: byDirectory.codex_project_id } : {}), evidence: [evidence(byDirectory ? 'directory_fallback' : 'membership_missing', { session_id: sessionId, ...(byDirectory ? { project_id: byDirectory.id } : {}) })] };
  }
  const rootSession = id => { const seen = new Set(); let current = id; while (!seen.has(current)) { seen.add(current); const parent = parents.get(current) || threads.get(current)?.parentId; if (!parent) break; current = parent; } return current; };
  function classifyProjectRow(row) {
    const id = row.project_id || row.id, actual = byIdentity.get(id);
    const refs = array(row.source_refs), memberships = refs.map(sessionId => resolveMembership(sessionId, { projectId: actual?.id }));
    const hasExternal = memberships.some(item => item.status === 'projectless'), hasActual = memberships.some(item => item.status === 'project' && item.project_id === actual?.id), unknown = memberships.some(item => item.status === 'unknown');
    let status = hasExternal && actual && hasActual ? 'mixed' : hasExternal && (!actual || !hasActual) ? 'projectless' : hasActual && !unknown ? 'project' : 'unknown';
    if (hasActual && unknown) status = 'mixed';
    const sources = memberships.flatMap(item => item.evidence);
    if (actual && !refs.length) sources.push(evidence('directory_fallback', { project_id: actual.id }));
    if (projections.has(id)) sources.push(evidence('chatgpt_projection'));
    return { kind: actual && status !== 'projectless' ? 'codex_project' : actual || projections.has(id) || id?.startsWith('topic-') ? 'external' : 'unknown', codex_project_id: actual && status !== 'projectless' ? actual.codex_project_id : null, membership_status: status, evidence: sources, pinned: Boolean(actual?.pinned && status !== 'projectless'), pinned_order: actual?.pinned_order ?? null, latest_activity: actual?.latest_activity ?? null, order: actual?.order ?? Number.MAX_SAFE_INTEGER };
  }
  for (const [sessionId, thread] of threads) {
    const member = resolveMembership(sessionId), actual = byIdentity.get(member.project_id);
    if (actual && Number.isFinite(thread.recencyAt)) actual.latest_activity = Math.max(actual.latest_activity || 0, thread.recencyAt);
  }
  const catalog = { projects, revision: fingerprint.revision, membership_migration_complete: migration.threadAssignmentsMigrated === true, resolveMembership, classifyProjectRow, rootSession, byIdentity };
  catalog.assignMessageProject = (message, options) => assignMessageProject(catalog, message, options);
  if (!metadata) catalogs.set(cacheKey, { fingerprint: fingerprint.revision, catalog });
  return catalog;
}

/** Only existing hashed fields are changed. Membership evidence lives beside messages. */
export function assignMessageProject(catalog, message, { directoryProject = null, parentId = null, externalProject = null } = {}) {
  const membership = catalog.resolveMembership(message.sessionId, { cwd: message.cwd, projectId: message.projectId, directoryProject, parentId });
  if (membership.status === 'projectless') {
    const id = externalProject?.id || 'topic-outside-' + hash(catalog.rootSession(message.sessionId)).slice(0, 20);
    const name = externalProject?.name || (typeof message.title === 'string' && message.title.trim() ? message.title.trim().slice(0, 100) : 'Standalone conversation');
    return { ...message, projectId: id, projectName: name };
  }
  if (membership.project_id) {
    const project = catalog.byIdentity.get(membership.project_id);
    return { ...message, projectId: project.id, projectName: project.name };
  }
  return { ...message, projectId: null, projectName: null };
}

export function sortDiaryProjects(projects) {
  return projects.sort((a, b) => Number(b.kind === 'codex_project') - Number(a.kind === 'codex_project') || Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || (b.latest_activity || 0) - (a.latest_activity || 0) || (a.pinned && b.pinned ? (a.pinned_order ?? Infinity) - (b.pinned_order ?? Infinity) : 0) || (a.order ?? Infinity) - (b.order ?? Infinity) || a.id.localeCompare(b.id));
}
