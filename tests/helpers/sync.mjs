import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { inside, hash } from '../../core/common.mjs';
import { withUserDataLock, writePreferencePatch } from '../../core/preferences.mjs';

const scriptsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const workspaceRoot = path.dirname(scriptsRoot);
const fixturesRoot = path.join(scriptsRoot, '.local', 'sync-tests');

function git(cwd, args, temporary) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-c', 'safe.directory=' + path.resolve(cwd).replaceAll('\\', '/'), '-c', 'user.name=Sync tests', '-c', 'user.email=tests@localhost', '-c', 'commit.gpgSign=false', ...args], { cwd, shell: false, windowsHide: true, env: { ...process.env, TMP: temporary || cwd, TEMP: temporary || cwd, TMPDIR: temporary || cwd }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', errors = ''; child.stdout.on('data', value => output += value); child.stderr.on('data', value => errors += value);
    child.on('error', reject); child.on('close', code => code === 0 ? resolve(output.trim()) : reject(new Error('Fixture Git failed: ' + errors)));
  });
}

async function fixture(t) {
  await fs.mkdir(fixturesRoot, { recursive: true });
  const root = await fs.mkdtemp(path.join(fixturesRoot, 'case-'));
  t.after(async () => {
    assert.ok(inside(fixturesRoot, root));
    // Windows can briefly retain a directory handle after Git has exited.
    // Retry only teardown inside this test's verified project-local fixture.
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const remote = path.join(root, 'remote.git'), seed = path.join(root, 'seed');
  await fs.mkdir(remote); await fs.mkdir(seed);
  await git(remote, ['init', '--bare', '--initial-branch=main'], root);
  await git(seed, ['init', '--initial-branch=main'], root);
  await fs.writeFile(path.join(seed, 'README.md'), 'Test data repository\n');
  await git(seed, ['add', 'README.md'], root); await git(seed, ['commit', '-m', 'Initialize test repository'], root);
  await git(seed, ['remote', 'add', 'origin', remote], root); await git(seed, ['push', 'origin', 'main'], root);
  const config = async (sourceId, suffix = sourceId) => {
    const dataRoot = path.join(root, suffix, 'data'), runtimeRoot = path.join(root, suffix, 'runtime');
    await fs.mkdir(dataRoot, { recursive: true }); await fs.mkdir(runtimeRoot, { recursive: true });
    return { workspaceRoot, scriptsRoot, dataRoot, runtimeRoot, sourceId, writerId: sourceId + '-writer', timezone: 'Asia/Shanghai', dayBoundaryHour: 4, dataRemote: remote };
  };
  return { root, remote, seed, config, head: () => git(remote, ['rev-parse', 'main'], root), count: () => git(remote, ['rev-list', '--count', 'main'], root) };
}

const encode = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
function snapshot(config, text = 'A summary') {
  const prefix = 'sources/' + config.sourceId + '/';
  const files = [
    { path: prefix + 'source.json', bytes: encode({ schema_version: 1, source_id: config.sourceId, writer_id: config.writerId }) },
    { path: prefix + 'projects.json', bytes: encode([{ id: 'project-test', name: 'Test' }]) },
    { path: prefix + 'days/2026-10-01.json', bytes: encode({ date: '2026-10-01', source_id: config.sourceId, summary: text }) },
  ];
  return { sourceId: config.sourceId, writerId: config.writerId, digest: crypto.createHash('sha256').update(Buffer.concat(files.map(file => file.bytes))).digest('hex'), files };
}

async function validateTree(root) {
  const sources = path.join(root, 'sources');
  for (const id of await fs.readdir(sources).catch(error => error.code === 'ENOENT' ? [] : Promise.reject(error))) {
    const metadata = JSON.parse(await fs.readFile(path.join(sources, id, 'source.json'), 'utf8'));
    assert.equal(metadata.source_id, id);
    const days = path.join(sources, id, 'days');
    for (const name of await fs.readdir(days)) JSON.parse(await fs.readFile(path.join(days, name), 'utf8'));
  }
}

const options = (config, patch = {}) => ({ capturePublishedSource: async () => snapshot(config), captureIsCurrent: async () => true, validatePublishedTree: validateTree, ...patch });

async function fixtureIntegrationInput(root, overlay = null) {
  const sourceDigests = {};
  for (const id of (await fs.readdir(path.join(root, 'sources')).catch(error => error.code === 'ENOENT' ? [] : Promise.reject(error))).sort()) {
    const source = path.join(root, 'sources', id);
    const files = ['source.json', 'projects.json', 'days/2026-10-01.json'];
    sourceDigests[id] = hash(await Promise.all(files.map(file => fs.readFile(path.join(source, file), 'utf8'))));
  }
  if (overlay) sourceDigests[overlay.sourceId] = hash(overlay.files.map(file => file.bytes.toString('utf8')));
  const sorted = Object.fromEntries(Object.entries(sourceDigests).sort(([first], [second]) => first.localeCompare(second)));
  return { inputHash: hash(sorted), sourceDigests: sorted };
}

function integrationSnapshot(input, label = 'merged') {
  const version = 'luna-' + hash([input.inputHash, label]).slice(0, 24);
  const manifest = { schema_version: 1, input_hash: input.inputHash, source_digests: input.sourceDigests, label };
  const files = [
    { path: 'integrated/active.json', bytes: encode({ schema_version: 1, version, input_hash: input.inputHash }) },
    { path: 'integrated/versions/' + version + '/manifest.json', bytes: encode(manifest) },
    { path: 'integrated/versions/' + version + '/merged.json', bytes: encode({ text: label }) },
  ];
  return { ...input, files, digest: hash(files.map(file => [file.path, file.bytes.toString('utf8')])), version };
}

async function validateFixtureIntegration(root) {
  const directory = path.join(root, 'integrated');
  const active = await fs.readFile(path.join(directory, 'active.json'), 'utf8').catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
  if (!active) {
    assert.equal(await fs.stat(directory).catch(() => null), null, 'incomplete integration directory is rejected');
    return null;
  }
  const pointer = JSON.parse(active), versions = path.join(directory, 'versions');
  assert.match(pointer.version, /^luna-[0-9a-f]{24}$/);
  for (const version of await fs.readdir(versions)) {
    JSON.parse(await fs.readFile(path.join(versions, version, 'manifest.json'), 'utf8'));
    JSON.parse(await fs.readFile(path.join(versions, version, 'merged.json'), 'utf8'));
  }
  const manifest = JSON.parse(await fs.readFile(path.join(versions, pointer.version, 'manifest.json'), 'utf8'));
  assert.equal(pointer.input_hash, manifest.input_hash);
  return { active: pointer, manifest };
}

const integrationOptions = (config, patch = {}) => options(config, { validateIntegrationTree: validateFixtureIntegration, integrationInputFromTree: fixtureIntegrationInput, validateIntegrationAgainstInput: () => {}, ...patch });

const userOptions = (patch = {}) => ({ capturePublishedSource: async () => { throw Object.assign(new Error('No source in shared data fixture'), { code: 'SOURCE_NOT_PUBLISHED' }); }, validatePublishedTree: validateTree, ...patch });
const setPreferences = (config, patch) => withUserDataLock(config, () => writePreferencePatch(config, patch));

export { scriptsRoot, workspaceRoot, fixturesRoot, git, fixture, encode, canonical, snapshot, validateTree, options, fixtureIntegrationInput, integrationSnapshot, validateFixtureIntegration, integrationOptions, userOptions, setPreferences };
