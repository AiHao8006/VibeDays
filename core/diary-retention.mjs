import { publishedRoot, userDataPath } from './data-layout.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { assertProjectPath, atomicJson, inside, readJson } from './common.mjs';
import { readPreferences } from './preferences.mjs';

export async function latestDiaryOnly(config) { return (await readPreferences(config)).diaryRetention === 'latest'; }

async function checked(config, base, target) {
  assertProjectPath(config, target);
  if (target === base || !inside(base, target)) throw new Error('Invalid diary retention path.');
  let current = base;
  for (const part of path.relative(base, target).split(path.sep)) {
    current = path.join(current, part);
    const stat = await fs.lstat(current).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (stat?.isSymbolicLink()) throw new Error('Diary retention cannot follow links.');
  }
  return target;
}

/** These routines are called under publication/transfer ownership, after tree validation.
 * Current diary bytes and identities stay unchanged. Only superseded copies go.
 */
export async function compactSourceDirectory(config, root, sourceId) {
  root = publishedRoot({ ...config, dataRoot: root });
  const base = await checked(config, root, path.join(root, 'sources', sourceId));
  const active = await readJson(path.join(base, 'active.json'));
  if (!active) return { files: [], removed: [] }; // Read legacy unversioned sources until their next publication.
  if (!/^[a-z0-9][a-z0-9-]{0,99}$/.test(active.version || '')) throw new Error('Invalid source retention version.');
  const selected = await checked(config, base, path.join(base, 'versions', active.version));
  const marker = path.join(selected, 'publication.json');
  const publication = await readJson(marker);
  const files = [], removed = [];
  if (publication?.parent_version) {
    publication.parent_version = null;
    await atomicJson(marker, publication);
    files.push({ path: path.relative(root, marker).replaceAll('\\', '/'), bytes: await fs.readFile(marker) });
  }
  // Migration/repair publications can use a different parent marker. Retain
  // their current provenance but sever the obsolete snapshot dependency.
  for (const name of ['migration.json', 'membership-repair.json']) {
    const file = path.join(selected, name), value = await readJson(file);
    if (value?.parent_active) { value.parent_active = null; await atomicJson(file, value); files.push({ path: path.relative(root, file).replaceAll('\\', '/'), bytes: await fs.readFile(file) }); }
  }
  for (const entry of await fs.readdir(path.join(base, 'versions'), { withFileTypes: true })) {
    if (entry.name === active.version) continue;
    const target = await checked(config, base, path.join(base, 'versions', entry.name));
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('Invalid source archive directory.');
    removed.push(path.relative(root, target).replaceAll('\\', '/'));
    await fs.rm(target, { recursive: true, force: true });
  }
  for (const name of ['days', 'projects.json', 'display.json', 'publication.json', 'migration.json', 'membership-repair.json']) {
    const target = await checked(config, base, path.join(base, name));
    if (!await fs.stat(target).catch(error => { if (error.code === 'ENOENT') return null; throw error; })) continue;
    removed.push(path.relative(root, target).replaceAll('\\', '/'));
    await fs.rm(target, { recursive: true, force: true });
  }
  return { files, removed };
}

export function referenceDescriptors(snapshot) {
  if (!snapshot) return [];
  const versions = new Map((snapshot.versions || []).map(version => [version.manifest.version, version]));
  versions.set(snapshot.manifest.version, snapshot);
  const descriptors = new Map(), seen = new Set(), pending = [snapshot.manifest.version];
  while (pending.length) {
    const id = pending.shift(); if (seen.has(id)) continue; seen.add(id);
    const version = versions.get(id); if (!version) continue;
    for (const project of [...version.projects, ...(version.manifest.reference_projects || [])]) {
      const value = { id: project.id, name: project.name, kind: project.kind, members: [...project.members].sort() };
      const key = JSON.stringify([value.id, value.members]);
      if (!descriptors.has(key)) descriptors.set(key, value);
    }
    pending.push(...version.manifest.parent_versions);
  }
  return [...descriptors.values()];
}

export async function compactIntegrationDirectory(config, root, snapshot) {
  root = publishedRoot({ ...config, dataRoot: root });
  if (!snapshot) return { files: [], removed: [] };
  const base = await checked(config, root, path.join(root, 'integrated'));
  const version = snapshot.manifest.version;
  const selected = await checked(config, base, path.join(base, 'versions', version));
  const file = path.join(selected, 'manifest.json');
  const { integrationInputFromTree, reviewedWorkspaceGroups } = await import('./integration.mjs');
  const input = await integrationInputFromTree(root);
  const previous = await fs.readFile(file), manifest = { ...snapshot.manifest, parent_versions: [], reference_projects: referenceDescriptors(snapshot), reviewed_workspace_groups: reviewedWorkspaceGroups(input, snapshot) };
  const bytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
  const files = [], removed = [];
  if (!previous.equals(bytes)) { await atomicJson(file, manifest); files.push({ path: path.relative(root, file).replaceAll('\\', '/'), bytes }); }
  for (const entry of await fs.readdir(path.join(base, 'versions'), { withFileTypes: true })) {
    if (entry.name === version) continue;
    const target = await checked(config, base, path.join(base, 'versions', entry.name));
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('Invalid integration archive directory.');
    removed.push(path.relative(root, target).replaceAll('\\', '/'));
    await fs.rm(target, { recursive: true, force: true });
  }
  return { files, removed };
}

/** Explicit migration or a validated transfer applies the shared latest-only
 * policy to every source without changing any current source diary fact.
 */
export async function compactDiaryTree(config, root, validated = null) {
  const { validatePublishedTree } = await import('./source-packet.mjs');
  const { validateIntegrationTree } = await import('./integration.mjs');
  const sources = validated?.sources || await validatePublishedTree(root), snapshot = validated ? validated.snapshot : await validateIntegrationTree(root);
  const files = [], removed = [];
  // Legacy human edits must carry their existing-fact baseline before the old
  // integration bodies disappear. Preserve text and original change stamps.
  const { recoverSourceBaseline } = await import('./diary-increments.mjs');
  const [{ readBubbleEditsDocument }, { readManualRecordsDocument }] = await Promise.all([import('./bubble-edits.mjs'), import('./manual-records.mjs')]);
  for (const [name, collection] of [['bubble-edits.json', 'edits'], ['manual-records.json', 'diaries']]) {
    const file = userDataPath({ ...config, dataRoot: root }, name);
    const document = await (name === 'bubble-edits.json' ? readBubbleEditsDocument : readManualRecordsDocument)(config, root);
    let changed = Boolean(document && !await readJson(file));
    for (const row of document?.[collection] || []) if (!Object.hasOwn(row, 'source_baseline')) {
      row.source_baseline = await recoverSourceBaseline({ ...config, dataRoot: root, writerDataRoot: root, publishedOnly: true }, row); changed = true;
    }
    if (changed) { await atomicJson(file, document); files.push({ path: path.relative(root, file).replaceAll('\\', '/'), bytes: await fs.readFile(file) }); }
  }
  for (const source of sources.sources) {
    const result = await compactSourceDirectory(config, root, source.sourceId);
    files.push(...result.files); removed.push(...result.removed);
  }
  const integration = await compactIntegrationDirectory(config, root, snapshot);
  files.push(...integration.files); removed.push(...integration.removed);
  await validatePublishedTree(root); await validateIntegrationTree(root);
  return { files, removed };
}

export async function discardPrivateDiaryRevisions(config) {
  const base = await checked(config, config.runtimeRoot, path.join(config.runtimeRoot, 'revisions'));
  let removed = 0;
  for (const directory of await fs.readdir(base, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; })) {
    if (!directory.isDirectory() || directory.isSymbolicLink() || !/^(?:registry|\d{4}-\d{2}-\d{2})$/.test(directory.name)) continue;
    const parent = await checked(config, base, path.join(base, directory.name));
    for (const entry of await fs.readdir(parent, { withFileTypes: true })) {
      if (!entry.isFile() || entry.isSymbolicLink() || !/^[0-9a-f]{64}\.json$/.test(entry.name)) continue;
      await fs.unlink(await checked(config, base, path.join(parent, entry.name))); removed++;
    }
    if (!(await fs.readdir(parent)).length) await fs.rmdir(parent);
  }
  return removed;
}
