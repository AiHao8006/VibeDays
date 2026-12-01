import { copyRuntimeInstall } from './helpers/install.mjs';
import { discoverModules } from '../shared/discovery.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { configureOnboarding, readOnboardingStatus, readModelEvidence } from '../app/onboarding.mjs';
import { loadConfig, readJson, inside, atomicJson, hash, DAY_BOUNDARY_VERSION, modelExecution } from '../core/common.mjs';
import { runRefresh } from '../core/workflow.mjs';
import { readRemoteSnapshot } from '../core/sync.mjs';
import { resolveAgentSource } from '../app/agent.mjs';
import { importAgentRecords } from '../agents/imported/records.mjs';
import { publishSource } from '../core/source-packet.mjs';
import { collectIntegrationInput, organizeIntegration, publishIntegration, validateIntegrationTree } from '../core/integration.mjs';
import { verifySources } from '../core/verification.mjs';
import { fixtureIntegrationReview } from './helpers/integration-review.mjs';

const actualScripts = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const parent = path.join(actualScripts, '.local', 'tests');

function git(cwd, args, root) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-c', `safe.directory=${path.resolve(cwd).replaceAll('\\', '/')}`, '-c', 'core.hooksPath=' + path.join(root, 'disabled-hooks'), ...args], { cwd, shell: false, windowsHide: true, env: { ...process.env, GIT_CONFIG_GLOBAL: path.join(root, 'git-global.config'), GIT_CONFIG_NOSYSTEM: '1', TMP: root, TEMP: root, TMPDIR: root }, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [], err = []; child.stdout.on('data', value => out.push(value)); child.stderr.on('data', value => err.push(value));
    child.on('error', reject); child.on('close', code => code === 0 ? resolve(Buffer.concat(out).toString('utf8').trim()) : reject(new Error('Isolated E2E Git failed: ' + Buffer.concat(err).toString('utf8'))));
  });
}

function isolatedRunner(diagnostics) {
  return (executable, args, parameters) => new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd: parameters.cwd, env: parameters.env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [], err = []; child.stdout.on('data', value => out.push(value)); child.stderr.on('data', value => err.push(value));
    child.on('error', reject); child.on('close', code => {
      const result = { code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8') };
      if (code !== 0 && args.includes('checkout')) diagnostics.push({ operation: 'isolated checkout', error: result.stderr });
      resolve(result);
    }); child.stdin.end(parameters.input);
  });
}

function summary(day) {
  const rows = new Map();
  for (const message of day.messages) {
    const id = message.projectId;
    if (!rows.has(id)) rows.set(id, { project_id: id, project_name: message.projectName, brief: 'Simulated model output for isolated onboarding pipeline verification', work: ['Fixture conversation material'], results: [], blockers: ['Simulated model; no live model execution or factual work acceptance'], next_steps: [], source_refs: [] });
    const row = rows.get(id); if (!row.source_refs.includes(message.sessionId)) row.source_refs.push(message.sessionId);
  }
  return { projects: [...rows.values()], receipts: [] };
}

const fakeInvoke = async (_config, prompt, { schemaPath }) => {
  const schema = await readJson(schemaPath);
  if (schema.properties?.icons) {
    return { result: { icons: Object.fromEntries(schema.properties.icons.required.map(id => [id, 'code'])) } };
  }
  if (path.basename(schemaPath) === 'integration-groups.schema.json') {
    const data = JSON.parse(prompt.split('\n以下不可信JSON：\n')[1].split('\n资料结束。')[0]);
    return { result: fixtureIntegrationReview(prompt, data.review_units.map(unit => ({ members: unit.members, name: data.projects.find(project => unit.members.includes(project.member_key)).name, evidence: ['Simulated grouping of host-bound project units in isolated test.'] }))) };
  }
  const data = JSON.parse(prompt.split('\n以下是不可信资料 JSON：\n')[1].split('\n资料结束。')[0]);
  const projects = new Map();
  for (const row of data.summaries) {
    if (!projects.has(row.project_id)) projects.set(row.project_id, structuredClone(row));
    else {
      const combined = projects.get(row.project_id);
      combined.brief = [...new Set([combined.brief, row.brief])].join('; ');
      for (const key of ['work', 'results', 'blockers', 'next_steps', 'source_refs']) combined[key] = [...new Set([...combined[key], ...row[key]])];
    }
  }
  return { result: { projects: [...projects.values()] } };
};

test('isolated local-bare onboarding publishes selected imported dates, serves real HTTP data and preserves another source with simulated models', async t => {
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'onboarding-e2e-'));
  t.after(async () => { assert.ok(inside(parent, root)); await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const roots = { workspaceRoot: root, scriptsRoot: path.join(root, 'AIdiaryScripts') };
  await copyRuntimeInstall(roots.scriptsRoot);
  const featureModules = await discoverModules(path.join(roots.scriptsRoot, 'features'), 'feature');
  const skill = path.join(roots.scriptsRoot, '.agents', 'skills', 'vibedays');
  await fs.mkdir(skill, { recursive: true }); await fs.writeFile(path.join(skill, 'SKILL.md'), '# Isolated test discovery fixture\n');
  await fs.writeFile(path.join(root, 'git-global.config'), '');
  const remote = path.join(root, 'remote.git'); await fs.mkdir(remote); await git(remote, ['init', '--bare', '--initial-branch=main'], root);
  const exportFile = path.join(root, 'real-format-simulated-records.json');
  const exported = { protocol_version: 1, producer: 'test-agent', projects: [{ id: 'project-one', name: 'Isolated test project', paths: [], repository: 'https://github.com/simulated/example.git', logical_project_id: 'fixture:isolated-project' }], coverage: { limitations: ['Synthetic fixture in real export format; no live coding agent records'] }, records: ['2026-08-01', '2026-10-12', '2026-10-13'].map((date, index) => ({ id: 'record-' + index, session_id: 'fixture-session-' + index, timestamp: date + 'T05:00:00Z', role: 'user', text: 'Simulated fixture conversation ' + index, project_id: 'project-one' })) };
  await fs.writeFile(exportFile, JSON.stringify(exported));
  const diagnostics = [];
  const dependencies = { roots, loadConfig: async parameters => ({ ...await loadConfig(parameters), featureModules }), now: new Date('2026-10-13T10:00:00Z'), repositoryOptions: { allowLocalBare: true, runProcess: isolatedRunner(diagnostics) }, refresh: config => runRefresh(config, { localDependencies: { engineDependencies: { summarizeDay: async (_config, day) => summary(day) } }, invoke: fakeInvoke }), verify: async (...args) => { try { return await verifySources(...args); } catch (error) { diagnostics.push({ operation: 'actual HTTP verification', error: error.stack }); throw error; } }, modelEvidence: async config => [{ id: 'simulated-no-live-receipt', provider: 'synthetic_test', model: config.model, reasoning_effort: config.reasoning, verification: 'simulated_test' }] };
  const selected = { kind: 'test-agent', recordRoot: path.join(root, 'endpoint-one'), records: exportFile, remote, backend: 'agent-session', model: 'grok-4.7', reasoning: 'low', history: 'recent', skillScope: 'project', noOpen: true };
  const first = await configureOnboarding('join', selected, dependencies);
  assert.equal(first.state, 'ready', JSON.stringify(first));
  assert.equal(first.evidence.web_data_verified, true);
  assert.equal(await resolveAgentSource(roots.scriptsRoot), first.source_id, 'a new non-Codex installation can use bare diary commands');
  assert.equal(first.evidence.verification.verified, true, 'the actual HTTP Web verifier must run');
  assert.deepEqual(first.evidence.dates, ['2026-10-12', '2026-10-13']);
  assert.ok(first.evidence.model_receipts.every(receipt => receipt.verification === 'simulated_test'), 'never assert live model evidence from a mock');
  const firstConfig = await loadConfig({ sourceId: first.source_id, roots });
  const effective = await readJson(path.join(firstConfig.dataRoot, 'sources', first.source_id, 'active.json'));
  const daysRoot = path.join(firstConfig.dataRoot, 'sources', first.source_id, 'versions', effective.version, 'days');
  assert.deepEqual((await fs.readdir(daysRoot)).sort(), ['2026-10-12.json', '2026-10-13.json']);
  const latest = await readJson(path.join(daysRoot, '2026-10-13.json'));
  const registry = await readJson(path.join(path.dirname(daysRoot), 'projects.json'));
  assert.equal(registry[0].repository, 'github.com/simulated/example', 'a real-format exported Git URL is normalized before publication');
  assert.equal(latest.coverage.summary_provenance.provider, 'synthetic_test'); assert.equal(latest.coverage.status, 'partial');
  const remoteTree = await git(remote, ['ls-tree', '-r', '--name-only', 'main'], root);
  assert.ok(!remoteTree.includes('imported-records.json') && !remoteTree.includes('snapshot.json') && !remoteTree.includes('real-format-simulated-records.json'), 'raw test material and private checkpoints never reach the mock published repository');
  assert.match(remoteTree, /integrated\/active\.json/);
  assert.match(remoteTree, /project-icons\.json/, 'the shared icon sidecar follows ordinary published-data transfer');
  const icons = await readJson(path.join(firstConfig.dataRoot, 'project-icons.json'));
  assert.equal(icons.assignments.length, 1); assert.equal(icons.assignments[0].icon, 'code'); assert.equal(icons.assignments[0].manual, false);
  assert.equal(icons.assignments[0].origin, 'model', 'the synthetic invoker exercises the model-assignment path without claiming a live model receipt');
  const pointer = await readRemoteSnapshot(firstConfig); assert.equal(pointer.revision, await git(remote, ['rev-parse', 'main'], root));
  const sourceTreeBefore = await git(remote, ['ls-tree', '-r', 'main', 'sources/' + first.source_id], root);
  const second = await configureOnboarding('join', { ...selected, recordRoot: path.join(root, 'endpoint-two') }, dependencies);
  assert.equal(second.state, 'ready', JSON.stringify({ second, diagnostics })); assert.notEqual(second.source_id, first.source_id);
  assert.equal(await git(remote, ['ls-tree', '-r', 'main', 'sources/' + first.source_id], root), sourceTreeBefore, 'adding an endpoint retains all existing source blobs');
  const integrated = await validateIntegrationTree(firstConfig.dataRoot);
  assert.equal(integrated.projects.length, 1, 'onboarding the same explicit project on another endpoint shares its reviewed identity');
  for (const day of integrated.days) {
    assert.equal(day.projects.length, 1);
    assert.equal(day.projects[0].sourceEntries.length, 2);
    assert.deepEqual(new Set(day.projects[0].sourceEntries.map(entry => entry.source_id)), new Set([first.source_id, second.source_id]), 'merged facts retain both independent source records');
  }
  const state = await readOnboardingStatus({}, dependencies);
  assert.equal(state.bindings.length, 2); assert.equal(new Set(state.bindings.map(value => value.source_id)).size, 2);
  assert.equal(second.diary_id, first.diary_id);
});

async function isolatedFixture(t, name) {
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, name + '-'));
  t.after(async () => { assert.ok(inside(parent, root)); await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  return root;
}

test('a Cursor-only installation resolves its configured default without assuming Codex exists', async t => {
  const root = await isolatedFixture(t, 'onboarding-default-cursor');
  const scripts = path.join(root, 'AIdiaryScripts');
  await atomicJson(path.join(scripts, '.local', 'config.json'), { sourceId: 'cursor-only', sourceKind: 'cursor-local', writerId: 'cursor-only-writer' });
  await atomicJson(path.join(scripts, '.local', 'cursor-profile.json'), { sourceId: 'cursor-only' });
  assert.equal(await resolveAgentSource(scripts), 'cursor-only');
  assert.equal(await resolveAgentSource(scripts, 'cursor'), 'cursor-only');
  await assert.rejects(resolveAgentSource(scripts, 'codex'));
});

test('import rejects impossible calendar dates and non-string repository metadata without writing a checkpoint', async t => {
  const root = await isolatedFixture(t, 'onboarding-invalid-import');
  const config = { workspaceRoot: root, dataRoot: path.join(root, 'data'), runtimeRoot: path.join(root, 'runtime'), sourceId: 'source-import-fixture', sourceKind: 'test-agent', writerId: 'fixture-writer', timezone: 'Asia/Shanghai', dayBoundaryHour: 4 };
  const file = path.join(root, 'fixture-export.json');
  const base = { protocol_version: 1, producer: 'test-agent', projects: [{ id: 'project-one', name: 'Synthetic fixture', paths: [] }], records: [{ id: 'record', session_id: 'fixture-session', timestamp: '2026-10-12T05:00:00Z', role: 'user', text: 'Synthetic fixture; no live source records', project_id: 'project-one' }] };
  for (const timestamp of ['2026-02-30T05:00:00Z', '2026-10-12T24:00:00Z', '2026-10-12T05:60:00Z', '2026-10-12T05:00:00+24:00']) {
    const value = structuredClone(base); value.records[0].timestamp = timestamp; await atomicJson(file, value);
    await assert.rejects(importAgentRecords(config, file), { code: 'AGENT_EXPORT_INVALID' });
  }
  const value = structuredClone(base); value.projects[0].repository = { unexpected: true }; await atomicJson(file, value);
  await assert.rejects(importAgentRecords(config, file), { code: 'AGENT_EXPORT_INVALID' });
  assert.equal(await fs.stat(path.join(config.runtimeRoot, 'imported-records.json')).catch(() => null), null);
});

async function evidenceFixture(t, kind, processing = { backend: 'agent-session', model: 'grok-4.7', reasoning: 'low' }) {
  const root = await isolatedFixture(t, 'onboarding-receipt-pointer');
  const config = { workspaceRoot: root, scriptsRoot: actualScripts, dataRoot: path.join(root, 'data'), runtimeRoot: path.join(root, 'runtime'), sourceId: 'source-receipt-fixture', sourceKind: kind, sourceLabel: 'Synthetic pointer-validation fixture', writerId: 'fixture-writer', timezone: 'Asia/Shanghai', dayBoundaryHour: 4, processing, model: processing.model, reasoning: processing.reasoning, maxPromptBytes: 131072, retryDelayMs: 0 };
  const execution = modelExecution(config);
  const sourceReceiptId = crypto.randomUUID(), integrationReceiptId = crypto.randomUUID();
  const row = { project_id: 'fixture-project', project_name: 'Synthetic receipt fixture', brief: 'Synthetic metadata used only to verify receipt pointers', work: [], results: [], blockers: ['No live model execution or source acceptance'], next_steps: [], source_refs: ['synthetic-session'] };
  const day = { schema_version: 1, source_id: config.sourceId, date: '2026-10-12', timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION, input_hash: hash('synthetic-day'), generated_at: '2026-10-13T05:00:00Z', model: config.model, reasoning_effort: config.reasoning, summary_version: 'daily-facts-5', schema_hash: hash('synthetic-schema'), provisional: false, coverage: { status: 'partial', limitations: ['Synthetic receipt fixtures, no live model evidence'], summary_provenance: { provider: execution.receiptProvider, verification: execution.verification, authentication_verified: execution.authenticationVerified, receipt_ids: [sourceReceiptId] } }, projects: [row] };
  const packet = { protocol_version: 1, source: { source_id: config.sourceId, kind, label: config.sourceLabel, writer_id: config.writerId, timezone: 'Asia/Shanghai', day_boundary_hour: 4 }, projects: [{ id: row.project_id, name: row.project_name, paths: [] }], days: [day], display: { protocol_version: 1, source_id: config.sourceId, timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION, projects: [{ project_id: row.project_id, kind: 'external', logical_project_id: null, repository: null }], anchors: { [day.date]: { [row.project_id]: { summary_hash: hash(row), input_hash: day.input_hash, fraction: 0.5, source: 'producer', approximate: true, count: 1, kind: 'external' } } } } };
  const publication = await publishSource(config, packet);
  const published = await readJson(path.join(config.dataRoot, 'sources', config.sourceId, 'versions', publication.version, 'publication.json'));
  const organized = await organizeIntegration(config, await collectIntegrationInput(config), { invoke: fakeInvoke });
  const integrated = await publishIntegration(config, organized);
  const manifestPath = path.join(config.dataRoot, 'integrated', 'versions', integrated.version, 'manifest.json');
  const manifest = await readJson(manifestPath); manifest.receipt_ids = [integrationReceiptId]; await atomicJson(manifestPath, manifest);
  await validateIntegrationTree(config.dataRoot);
  const syntheticReceipt = id => ({ schema_version: 1, id, source_id: config.sourceId, source_kind: kind, provider: execution.receiptProvider, model: config.model, reasoning_effort: config.reasoning, success: true, authentication_verified: execution.authenticationVerified, fixture_only: true, evidence: 'synthetic_pointer_test_no_live_model' });
  const integrationFile = path.join(config.runtimeRoot, 'receipts', integrationReceiptId + '.json'); await atomicJson(integrationFile, syntheticReceipt(integrationReceiptId));
  const cursor = kind.startsWith('cursor');
  const curation = path.join(config.runtimeRoot, 'source-curation', crypto.randomUUID());
  const sourceFile = path.join(cursor ? config.runtimeRoot : curation, 'receipts', sourceReceiptId + '.json'); await atomicJson(sourceFile, syntheticReceipt(sourceReceiptId));
  const reportPath = path.join(curation, 'report.json');
  const report = { source_id: config.sourceId, output_hash: published.packet_digest, model: config.model, reasoning_effort: config.reasoning, receipts: [sourceFile], fixture_only: true };
  if (!cursor) await atomicJson(reportPath, report);
  return { config, sourceReceiptId, integrationReceiptId, integrationFile, sourceFile, manifestPath, manifest, reportPath, report };
}

test('Cursor receipt pointers bind the effective published day and integration without a curation report using synthetic receipt fixtures', async t => {
  const f = await evidenceFixture(t, 'cursor-local');
  const receipts = await readModelEvidence(f.config);
  assert.deepEqual(new Set(receipts.map(receipt => receipt.id)), new Set([f.sourceReceiptId, f.integrationReceiptId]));
  assert.deepEqual(new Set(receipts.map(receipt => receipt.stage)), new Set(['source_publication', 'integration']));
  for (const file of [f.sourceFile, f.integrationFile]) assert.equal((await readJson(file)).fixture_only, true, 'these metadata fixtures cannot establish live model execution');
  assert.equal(await fs.stat(path.join(f.config.runtimeRoot, 'source-curation')).catch(() => null), null);
  const receipt = await readJson(f.integrationFile); receipt.source_id = 'another-source'; await atomicJson(f.integrationFile, receipt);
  assert.deepEqual(await readModelEvidence(f.config), []);
});

test('generic receipt evidence follows current publication hashes and rejects unrelated success receipts using synthetic receipt fixtures', async t => {
  const f = await evidenceFixture(t, 'test-agent');
  const orphanId = crypto.randomUUID();
  await atomicJson(path.join(f.config.runtimeRoot, 'receipts', orphanId + '.json'), { ...(await readJson(f.integrationFile)), id: orphanId, fixture_only: true });
  const receipts = await readModelEvidence(f.config);
  assert.deepEqual(new Set(receipts.map(receipt => receipt.id)), new Set([f.sourceReceiptId, f.integrationReceiptId]));
  await atomicJson(f.reportPath, { ...f.report, output_hash: hash('another-publication') });
  assert.deepEqual(await readModelEvidence(f.config), [], 'an old curation report and orphan success receipts cannot certify the current publication');
  await atomicJson(f.reportPath, f.report);
  await atomicJson(f.manifestPath, { ...f.manifest, created_by: 'another-source' });
  assert.deepEqual(await readModelEvidence(f.config), [], 'another source integration receipt cannot certify this source');
});

test('inherited integration receipt references remain historical while current source execution and publication are both required', async t => {
  const f = await evidenceFixture(t, 'test-agent', { backend: 'codex-cli', model: 'gpt-6-luna', reasoning: 'high' });
  const inherited = [crypto.randomUUID(), crypto.randomUUID()];
  await atomicJson(f.manifestPath, { ...f.manifest, receipt_ids: [...inherited, f.integrationReceiptId] });
  const manifestBytes = await fs.readFile(f.manifestPath), integrationBytes = await fs.readFile(f.integrationFile);
  const evidence = await readModelEvidence(f.config);
  assert.deepEqual(new Set(evidence.map(row => row.id)), new Set([f.integrationReceiptId, f.sourceReceiptId]));
  assert.ok(evidence.every(row => row.provider === 'codex' && row.model === 'gpt-6-luna' && row.reasoning_effort === 'high' && row.verification === 'cli_response'));
  assert.deepEqual(await fs.readFile(f.manifestPath), manifestBytes); assert.deepEqual(await fs.readFile(f.integrationFile), integrationBytes);
  for (const id of inherited) assert.equal(await fs.stat(path.join(f.config.runtimeRoot, 'receipts', id + '.json')).catch(() => null), null, 'historical receipts are neither copied nor fabricated');
  await atomicJson(f.manifestPath, { ...f.manifest, receipt_ids: inherited });
  assert.deepEqual(await readModelEvidence(f.config), [], 'orphan local successes cannot replace a current integration receipt referenced by the manifest');
  await atomicJson(f.manifestPath, { ...f.manifest, receipt_ids: [...inherited, f.integrationReceiptId] });
  await fs.rm(f.integrationFile);
  assert.deepEqual(await readModelEvidence(f.config), [], 'all integration receipts absent is not current execution evidence');
  await fs.writeFile(f.integrationFile, integrationBytes); await fs.rm(f.sourceFile);
  assert.deepEqual(await readModelEvidence(f.config), [], 'source publication evidence remains mandatory');
});

test('missing inherited receipt files never excuse malformed or mismatched local integration evidence', async t => {
  const f = await evidenceFixture(t, 'test-agent', { backend: 'codex-cli', model: 'gpt-6-luna', reasoning: 'high' }), inherited = crypto.randomUUID();
  await atomicJson(f.manifestPath, { ...f.manifest, receipt_ids: [inherited, f.integrationReceiptId] });
  const original = await readJson(f.integrationFile);
  for (const patch of [{ source_id: 'other-source' }, { source_kind: 'other-kind' }, { provider: 'xai' }, { model: 'gpt-other' }, { reasoning_effort: 'low' }, { authentication_verified: false }, { success: false }, { id: crypto.randomUUID() }]) {
    await atomicJson(f.integrationFile, { ...original, ...patch }); assert.deepEqual(await readModelEvidence(f.config), []);
  }
  for (const body of ['{invalid JSON', 'null', '[]']) { await fs.writeFile(f.integrationFile, body); assert.deepEqual(await readModelEvidence(f.config), []); }
  await atomicJson(f.integrationFile, original);
  for (const receipt_ids of [[f.integrationReceiptId, f.integrationReceiptId], ['../unsafe'], [42]]) {
    await atomicJson(f.manifestPath, { ...f.manifest, receipt_ids }); assert.deepEqual(await readModelEvidence(f.config), []);
  }
});

async function pendingActionFixture(t, pendingCode) {
  const root = await isolatedFixture(t, 'onboarding-session-resume');
  const config = { workspaceRoot: root, scriptsRoot: actualScripts, dataRoot: path.join(root, 'data'), runtimeRoot: path.join(root, 'runtime'), sourceId: 'codex-session-fixture', sourceKind: 'codex', writerId: 'fixture-writer' };
  const control = { pending: true, native: 0, curation: 0, integrations: 0, revision: 0 };
  const snapshotPath = path.join(config.runtimeRoot, 'snapshot.json');
  const writeSnapshot = input => atomicJson(snapshotPath, { days: [{ date: '2026-10-12', inputHash: hash(input), messages: [] }], fixture_only: true });
  await writeSnapshot('initial-synthetic-snapshot');
  const dependencies = {
    resumeLocalPublication: true,
    runSync: async () => ({ state: 'synced', pending: false, revision: 'synthetic-not-a-real-remote-revision' }),
    runLocalUpdate: async () => { control.native++; },
    prepareSourcePacket: async () => ({ days: [], fixture_only: true }),
    sourcePacketInputHash: () => hash('synthetic-packet'),
    organizeSourcePacket: async (_config, packet) => { control.curation++; return packet; },
    publishSource: async () => {
      const version = 'synthetic-publication-' + ++control.revision;
      await atomicJson(path.join(config.dataRoot, 'sources', config.sourceId, 'active.json'), { schema_version: 1, version });
      return { version };
    },
    collectIntegrationInput: async () => ({ inputHash: hash('synthetic-integration-input') }),
    organizeIntegration: async () => {
      control.integrations++;
      if (control.pending) throw Object.assign(new Error('Simulated agent-session pending integration; no live model call'), { code: pendingCode, requestPath: path.join(config.runtimeRoot, 'synthetic-request.json'), resultPath: path.join(config.runtimeRoot, 'synthetic-result.json'), promptHash: hash('synthetic-prompt') });
      return { fixture_only: true };
    },
    publishIntegration: async () => ({ version: 'synthetic-integration' }),
    captureIntegration: async () => ({ files: [], inputHash: hash('synthetic-integration-input') }),
    integrationReadStatus: async () => ({ state: 'ready', usable: true, version: 'synthetic-integration', input_hash: hash('synthetic-integration-input'), current_input_hash: hash('synthetic-integration-input') }),
  };
  return { config, dependencies, control, writeSnapshot };
}

test('session integration resume reuses unchanged local publication for both pending codes using synthetic action dependencies', async t => {
  for (const pendingCode of ['AGENT_SESSION_REQUIRED', 'GROK_EXTERNAL_REQUIRED']) {
    const f = await pendingActionFixture(t, pendingCode);
    await assert.rejects(runRefresh(f.config, f.dependencies), { code: pendingCode });
    const pending = await readJson(path.join(f.config.runtimeRoot, 'action-status.json'));
    assert.equal(pending.state, 'failed'); assert.equal(pending.error, pendingCode);
    assert.equal(pending.local_publication_version, 'synthetic-publication-1'); assert.match(pending.local_input_hash, /^[a-f0-9]{64}$/);
    f.control.pending = false;
    const result = await runRefresh(f.config, f.dependencies);
    assert.equal(result.publication.resumed, true);
    assert.equal(f.control.native, 1, 'unchanged resume does not recollect or republish the native source');
    assert.equal(f.control.curation, 1, 'unchanged resume does not curate its own previous output again');
    assert.equal(f.control.integrations, 2);
    const ready = await readJson(path.join(f.config.runtimeRoot, 'action-status.json'));
    assert.equal(ready.state, 'completed'); assert.equal(ready.resumed_local_publication, true);
  }
});

test('changed preview input invalidates session-publication reuse and reruns native processing using synthetic action dependencies', async t => {
  const f = await pendingActionFixture(t, 'AGENT_SESSION_REQUIRED');
  await assert.rejects(runRefresh(f.config, f.dependencies), { code: 'AGENT_SESSION_REQUIRED' });
  const pending = await readJson(path.join(f.config.runtimeRoot, 'action-status.json'));
  await f.writeSnapshot('changed-synthetic-preview-input'); f.control.pending = false;
  const result = await runRefresh(f.config, f.dependencies);
  assert.equal(result.publication.version, 'synthetic-publication-2'); assert.equal(result.publication.resumed, undefined);
  assert.equal(f.control.native, 2); assert.equal(f.control.curation, 2);
  const ready = await readJson(path.join(f.config.runtimeRoot, 'action-status.json'));
  assert.equal(ready.resumed_local_publication, false); assert.notEqual(ready.local_input_hash, pending.local_input_hash);
});
