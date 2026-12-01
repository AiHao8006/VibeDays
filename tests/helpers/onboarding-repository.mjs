import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DAY_BOUNDARY_VERSION, hash, inside } from '../../core/common.mjs';

const scriptsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const fixturesRoot = path.join(scriptsRoot, '.local', 'onboarding-repository-tests');
const options = { allowLocalBare: true };

function git(cwd, args, root = cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-c', `safe.directory=${path.resolve(cwd).replaceAll('\\', '/')}`, '-c', 'user.name=Onboarding tests', '-c', 'user.email=tests@localhost', '-c', 'core.hooksPath=' + path.join(root, 'no-hooks'), '-c', 'commit.gpgSign=false', ...args], { cwd, shell: false, windowsHide: true, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, 'git-global.config'), TMP: root, TEMP: root, TMPDIR: root }, stdio: ['ignore', 'pipe', 'pipe'] });
    const output = [], errors = [];
    child.stdout.on('data', chunk => output.push(chunk)); child.stderr.on('data', chunk => errors.push(chunk));
    child.on('error', reject); child.on('close', code => code === 0 ? resolve(Buffer.concat(output).toString('utf8').trim()) : reject(new Error('Fixture Git failed: ' + Buffer.concat(errors).toString('utf8'))));
  });
}

async function fixture(t) {
  await fs.mkdir(fixturesRoot, { recursive: true });
  const root = await fs.mkdtemp(path.join(fixturesRoot, 'case-'));
  t.after(async () => { assert.ok(inside(fixturesRoot, root)); await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const remote = path.join(root, 'remote.git'), seed = path.join(root, 'seed');
  await fs.mkdir(remote); await fs.mkdir(seed); await fs.writeFile(path.join(root, 'git-global.config'), '');
  await git(remote, ['init', '--bare', '--initial-branch=main'], root);
  await git(seed, ['init', '--initial-branch=main'], root); await git(seed, ['remote', 'add', 'origin', remote], root);
  const config = { workspaceRoot: root, scriptsRoot, dataRoot: path.join(root, 'data'), runtimeRoot: path.join(root, 'runtime'), sourceId: 'codex-test', writerId: 'test-writer', sourceKind: 'codex', sourceLabel: 'Test Codex', timezone: 'Asia/Shanghai', dayBoundaryHour: 4 };
  return { root, remote, seed, config, commit: async files => { await git(seed, ['add', ...files], root); await git(seed, ['commit', '-m', 'Seed fixture'], root); await git(seed, ['push', 'origin', 'main'], root); }, head: () => git(remote, ['rev-parse', 'main'], root), show: file => git(remote, ['show', 'main:' + file], root) };
}

async function filesystemDigest(root) {
  const values = [];
  async function visit(current) {
    for (const entry of (await fs.readdir(current, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const absolute = path.join(current, entry.name), relative = path.relative(root, absolute);
      if (entry.isDirectory()) { values.push(['directory', relative]); await visit(absolute); }
      else values.push(['file', relative, hash(await fs.readFile(absolute))]);
    }
  }
  await visit(root); return hash(values);
}

function packet(config) {
  const row = { project_id: 'project-one', project_name: 'Real fixture protocol', brief: 'Protocol validation', work: ['A fixture'], results: [], blockers: [], next_steps: [], source_refs: ['fixture-session'] };
  const day = { schema_version: 1, source_id: config.sourceId, date: '2026-10-01', timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION, input_hash: hash('fixture'), generated_at: '2026-10-10T10:00:00Z', model: 'fixture-model', reasoning_effort: 'medium', summary_version: 'daily-facts-5', schema_hash: hash('schema'), provisional: false, coverage: { status: 'complete', errors: [] }, projects: [row] };
  return { protocol_version: 1, source: { source_id: config.sourceId, kind: config.sourceKind, label: config.sourceLabel, writer_id: config.writerId, timezone: 'Asia/Shanghai', day_boundary_hour: 4 }, projects: [{ id: 'project-one', name: 'Real fixture protocol', paths: [] }], days: [day], display: { protocol_version: 1, source_id: config.sourceId, timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION, projects: [{ project_id: 'project-one', kind: 'external', logical_project_id: null, repository: null }], anchors: { [day.date]: { 'project-one': { summary_hash: hash(row), input_hash: day.input_hash, fraction: 0.5, source: 'producer', approximate: true, count: 1, kind: 'external', membership_status: 'projectless' } } } } };
}


export { scriptsRoot, fixturesRoot, options, git, fixture, filesystemDigest, packet };
