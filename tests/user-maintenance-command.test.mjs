import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { scriptsRoot, workspaceRoot, atomicJson, readJson } from '../core/common.mjs';
import { annotateUserMaintenance } from '../app/user-maintenance.mjs';
import { copyRuntimeInstall } from './helpers/install.mjs';

const stamp = { updated_at: '2026-10-25T01:02:03.000Z', change_id: 'synthetic-change', updated_by: 'codex-test' };
const id = 'manual-11111111-1111-4111-8111-111111111111';
const edit = { project_id: 'published', date: '2026-10-25', summary: 'Human correction', work: [], results: [], blockers: [], next_steps: [], version: stamp };
async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'maintenance-command-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const config = { scriptsRoot, workspaceRoot, runtimeRoot: root, dataRoot: path.join(root, 'data'), sourceId: 'codex-test', featureModules: [] };
  await atomicJson(path.join(config.dataRoot, 'manual-records.json'), { schema_version: 1, projects: [{ id, name: 'Human project', version: stamp }], diaries: [], deleted_projects: [], deleted_diaries: [] });
  await atomicJson(path.join(config.dataRoot, 'bubble-edits.json'), { schema_version: 1, edits: [edit] });
  const source = path.join(config.dataRoot, 'sources', 'codex-test', 'days', '2026-10-25.json');
  await atomicJson(source, { evidence: 'Synthetic unchanged source bytes' });
  return { root, config, source };
}

test('explicit annotation discovers data-only feature hooks, preserves human values and is idempotent', async t => {
  const f = await fixture(t), bytes = await fs.readFile(f.source); let calls = 0;
  f.config.featureModules = [{ id: 'probe', enabledSetting: 'probeEnabled', userMaintenance: { annotate: async ({ config }) => { assert.equal(config, f.config); return { annotated: calls++ === 0 ? 2 : 0 }; } } }];
  const value = await annotateUserMaintenance(f.config);
  assert.equal(value.model_called, false); assert.equal(value.annotated, 4); assert.equal(value.changed, true);
  const manual = await readJson(path.join(f.config.dataRoot, 'manual-records.json'));
  const edits = await readJson(path.join(f.config.dataRoot, 'bubble-edits.json'));
  assert.deepEqual(manual.projects[0].version, stamp); assert.equal(manual.projects[0].name, 'Human project');
  assert.equal(manual.projects[0].maintenance.actor, 'user'); assert.deepEqual(manual.projects[0].maintenance.fields, ['name']);
  assert.deepEqual(edits.edits[0], { ...edit, source_baseline: [], maintenance: { actor: 'user', fields: ['content'], operation: 'edit' } });
  const after = await fs.readFile(path.join(f.config.dataRoot, 'manual-records.json'));
  const again = await annotateUserMaintenance(f.config);
  assert.equal(again.annotated, 0); assert.equal(again.changed, false); assert.equal(calls, 2);
  assert.deepEqual(await fs.readFile(path.join(f.config.dataRoot, 'manual-records.json')), after);
  assert.deepEqual(await fs.readFile(f.source), bytes);
});

test('annotation refuses every readonly mode before loading or writing user data', async t => {
  const f = await fixture(t), file = path.join(f.config.dataRoot, 'manual-records.json'), bytes = await fs.readFile(file);
  f.config.featureModules = [{ id: 'probe', userMaintenance: { annotate: () => assert.fail('readonly feature hook') } }];
  for (const mode of ['viewer', 'localOnly', 'readOnly']) await assert.rejects(annotateUserMaintenance({ ...f.config, [mode]: true }), { code: 'VIEW_ONLY' });
  assert.deepEqual(await fs.readFile(file), bytes);
});

test('public agent and CLI annotation operate only on an isolated configured installation without models or sync', async t => {
  const f = await fixture(t), scripts = path.join(f.root, 'AIdiaryScripts'), data = path.join(f.root, 'AIdiaryData');
  await copyRuntimeInstall(scripts); await fs.mkdir(path.join(scripts, '.local'), { recursive: true });
  await atomicJson(path.join(scripts, '.local', 'config.json'), { sourceId: 'codex-synthetic-maintenance', sourceKind: 'codex', writerId: 'synthetic-writer', syncIntervalMs: 0 });
  await atomicJson(path.join(data, 'bubble-edits.json'), { schema_version: 1, edits: [edit] });
  const run = (entry, args) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(scripts, entry), 'annotate-user-maintenance', '--source', 'codex-synthetic-maintenance', ...args], { cwd: f.root, windowsHide: true, env: { ...process.env, TMP: f.root, TEMP: f.root, TMPDIR: f.root } });
    let out = '', err = ''; child.stdout.on('data', value => out += value); child.stderr.on('data', value => err += value);
    child.on('error', reject); child.on('close', code => code === 0 ? resolve(JSON.parse(out)) : reject(new Error(err)));
  });
  const first = await run('agent.mjs', []); assert.equal(first.annotated, 1); assert.equal(first.model_called, false);
  const second = await run('cli.mjs', []); assert.equal(second.annotated, 0); assert.equal(second.changed, false);
  await assert.rejects(run('agent.mjs', ['--view-only']), /VIEW_ONLY/);
  assert.equal(await fs.stat(path.join(scripts, '.local', 'server.lock')).catch(() => null), null);
  assert.equal(await fs.stat(path.join(scripts, '.local', 'sync')).catch(() => null), null);
});
