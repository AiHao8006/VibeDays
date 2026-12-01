import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { scriptsRoot, workspaceRoot, hash, readJson, DAY_BOUNDARY_VERSION } from '../core/common.mjs';
import { getAgent, getAgents } from '../core/extensions.mjs';
import { runPush } from '../core/workflow.mjs';
import { copyRuntimeInstall } from './helpers/install.mjs';

test('adding one adapter directory makes public setup and configuration use its hooks and defaults', async t => {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'agent-setup-contract-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const roots = { workspaceRoot: root, scriptsRoot: path.join(root, 'AIdiaryScripts') };
  await copyRuntimeInstall(roots.scriptsRoot);
  const recordRoot = path.join(root, 'fixture-history'), directory = path.join(roots.scriptsRoot, 'agents', 'probe-agent');
  await fs.mkdir(directory);
  await fs.writeFile(path.join(directory, 'index.mjs'), `export default {
    id:'probe-agent', contractVersion:1, aliases:['probe-alias'], defaultPort:4377,
    defaultLabel:'Synthetic probe', sourcePrefix:'probe', recordAdapter:'probe-agent', incrementalCollector:false,
    collectorOptions(kind, options){return {kind, recordRoot:options.recordRoot || ${JSON.stringify(recordRoot)}, recordAdapter:'probe-agent', fixtureMarker:'collector-hook'};},
    profileFields(){return {probeChoice:'fixture-profile-hook'};},
    configFields(local){return {probeHistory:local.recordRoot, probeChoice:local.probeChoice};},
    collect:async()=>({days:[],projects:[],errors:[],stats:{messages:0},evidenceCoverage:'partial'}),
    prepareLocalPacket:async()=>{throw new Error('No model or publication is authorized by this fixture');}
  };\n`);
  const onboarding = await import(pathToFileURL(path.join(roots.scriptsRoot, 'app', 'onboarding.mjs')));
  const configuration = await import(pathToFileURL(path.join(roots.scriptsRoot, 'core', 'common.mjs')));
  const dependencies = {
    roots, userHome: path.join(root, 'fixture-home'), findCodexExecutable: async () => null,
    initializeRepository: async (_config, options) => ({ remote: options.remote, diary_id: 'synthetic-probe-diary' }),
    sync: async () => ({ state: 'synced', pending: false, revision: 'synthetic-no-git-revision' }),
    registerSkill: async () => ({ registered: true, scope: 'synthetic-no-global-link' }),
  };
  const inspection = await onboarding.inspectOnboarding({ kind: 'probe-agent', recordRoot }, dependencies);
  assert.equal(inspection.collector.recordAdapter, 'probe-agent');
  assert.equal(inspection.collector.fixtureMarker, 'collector-hook');
  assert.equal(inspection.collector.recordRoot.toLowerCase(), recordRoot.toLowerCase());
  assert.equal(await fs.stat(path.join(roots.scriptsRoot, '.local')).catch(() => null), null, 'inspection remains read-only');
  const configured = await onboarding.configureOnboarding('join', {
    kind: 'probe-agent', recordRoot, remote: 'https://github.com/synthetic-probe/diary.git',
    backend: 'agent-session', model: 'grok-4.7', reasoning: 'low', history: 'all', noOpen: true,
  }, dependencies);
  assert.equal(configured.state, 'configured_empty', JSON.stringify(configured));
  assert.equal(configured.evidence.model_chain_verified, false);
  assert.match(configured.source_id, /^probe-/);
  const config = await configuration.loadConfig({ sourceId: configured.source_id, roots, viewer: true });
  assert.equal(config.sourceKind, 'probe-agent');
  assert.equal(config.recordAdapter, 'probe-agent');
  assert.equal(config.incrementalCollector, false);
  assert.equal(config.port, 4377);
  assert.equal(config.probeChoice, 'fixture-profile-hook');
  assert.equal(config.probeHistory, inspection.collector.recordRoot);
  assert.equal(await fs.stat(path.join(root, 'AIdiaryData', 'sources')).catch(() => null), null, 'empty setup publishes no fabricated diary');
});

test('a directory-installed third adapter uses shared locks, publication and transfer without a registry edit', async t => {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'agent-contract-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const modules = path.join(root, 'agents'), directory = path.join(modules, 'fixture-agent');
  await fs.mkdir(directory, { recursive: true });
  const row = { project_id: 'fixture-project', project_name: 'Fixture', brief: 'Recorded a fixture task.', work: ['Discussed a fixture task'], results: [], blockers: [], next_steps: [], source_refs: ['fixture-session'] };
  const boundary = { timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION };
  const template = {
    protocol_version: 1,
    source: { schema_version: 1, protocol_version: 1, source_id: 'fixture-source', writer_id: 'fixture-writer', kind: 'fixture-agent', label: 'Fixture', ...boundary },
    projects: [{ id: row.project_id, name: row.project_name, paths: [] }],
    days: [{ schema_version: 1, source_id: 'fixture-source', date: '2026-10-13', ...boundary, input_hash: 'fixture-input', generated_at: '2026-10-13T10:00:00Z', model: 'fixture-only', reasoning_effort: 'none', provisional: false, coverage: { status: 'partial' }, summary_version: 'fixture-v1', schema_hash: 'fixture-schema', projects: [row] }],
    display: { protocol_version: 1, source_id: 'fixture-source', ...boundary, projects: [{ project_id: row.project_id, kind: 'external' }], anchors: { '2026-10-13': { [row.project_id]: { summary_hash: hash(row), input_hash: 'fixture-input', fraction: 0.5, source: 'missing', count: 0, approximate: false, kind: 'external' } } } },
  };
  await fs.writeFile(path.join(directory, 'index.mjs'), `export default {
    id:'fixture-agent', contractVersion:1, aliases:['fixture-alias'], defaultPort:4320,
    collectorOptions(kind, options){return {kind, recordRoot:options.recordRoot, recordAdapter:'fixture-agent'};},
    collect:async()=>({days:[],projects:[],errors:[],stats:{messages:0}}),
    async prepareLocalPacket(config, context){
      if(!context.collectorLock?.instanceId) throw new Error('shared collector lock required');
      await context.stage('organizing_local');
      return {packet:${JSON.stringify(template)}, expectedInputHash:null};
    }
  };\n`);
  const installed = await getAgents(modules);
  assert.deepEqual(installed.map(adapter => adapter.id), ['fixture-agent']);
  const config = { workspaceRoot, scriptsRoot, runtimeRoot: path.join(root, 'runtime'), dataRoot: path.join(root, 'data'), sourceId: 'fixture-source', sourceKind: 'fixture-agent', writerId: 'fixture-writer', agentModulesRoot: modules, featureModules: [] };
  assert.equal((await getAgent(config)).id, 'fixture-agent');
  assert.equal((await getAgent({ ...config, sourceKind: 'fixture-alias' })).id, 'fixture-agent');
  const transfers = [];
  const result = await runPush(config, { runSync: async (_, options) => { transfers.push(options.operation); return { state: 'synced', pending: false }; } });
  assert.deepEqual(transfers, ['push']);
  const pointer = await readJson(path.join(config.dataRoot, 'sources', config.sourceId, 'active.json'));
  assert.equal(pointer.version, result.publication.version);
  assert.equal((await readJson(path.join(config.runtimeRoot, 'action-status.json'))).state, 'completed');
  assert.equal(await readJson(path.join(config.dataRoot, 'project-icons.json')), null, 'prepared-packet publication does not configure or invoke an implicit icon model');
});
