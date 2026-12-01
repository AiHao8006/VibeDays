import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, hash, readJson } from '../core/common.mjs';
import { runMainSync } from '../core/records/main-sync.mjs';
import { maintainRecords } from '../core/records/maintenance.mjs';
import { publishSource } from '../core/source-packet.mjs';
import { collectIntegrationInput, organizeIntegration, publishIntegration, readIntegrationSnapshot } from '../core/integration.mjs';
import { readTimelineDays } from '../core/timeline.mjs';
import { compactDiaries } from '../app/diary-retention.mjs';
import { recordsFixture, memoryRecordsRepository } from './helpers/records-remote.mjs';
import { packet } from './helpers/onboarding-repository.mjs';
import { fixtureIntegrationReview } from './helpers/integration-review.mjs';

const encode = value => JSON.stringify(value, null, 2) + '\n';
const now = new Date('2026-11-22T06:00:00.000Z');

async function seedLatest(t) {
  const config = { ...await recordsFixture(t, 'records-safety'), maxPromptBytes: 131072, retryDelayMs: 0 };
  await atomicJson(path.join(config.dataRoot, 'published', 'protocol.json'), { schema_version: 2, application: 'vibedays', epoch: 1, maintenance: { active: false } });
  await atomicJson(path.join(config.dataRoot, 'user-behavior', 'preferences.json'), { schema_version: 1, field_versions: {}, diaryRetention: 'latest' });
  return config;
}

function nextPacket(config, generation) {
  const value = packet(config), day = value.days[0], row = day.projects[0];
  row.work = ['Synthetic accepted source fact ' + generation];
  day.input_hash = hash(['synthetic-safety', generation]);
  const anchor = value.display.anchors[day.date][row.project_id];
  anchor.input_hash = day.input_hash; anchor.summary_hash = hash(row);
  return value;
}

async function publishCentral(config) {
  const input = await collectIntegrationInput(config);
  const candidate = await organizeIntegration(config, input, { invoke: async (_selected, prompt, { schemaPath }) => {
    assert.equal(path.basename(schemaPath), 'integration-groups.schema.json');
    return { result: fixtureIntegrationReview(prompt, input.projects.map(project => ({ members: [project.member_key], name: project.name, evidence: ['Independent synthetic safety fixture.'] }))) };
  } });
  return publishIntegration(config, candidate);
}

for (const mode of ['viewer', 'readOnly']) test(`v2 ${mode} synchronization never uploads local human edits`, async t => {
  const config = await recordsFixture(t, 'records-readonly'), client = memoryRecordsRepository();
  assert.equal((await runMainSync(config, { client })).state, 'synced');
  const file = path.join(config.dataRoot, 'user-behavior', 'preferences.json');
  await atomicJson(file, { ...await readJson(file), uiLanguage: 'zh' });
  const before = await client.getHead(), commits = client.commits.length;
  await runMainSync({ ...config, [mode]: true }, { client });
  assert.equal(client.commits.length, commits, 'a read-only configuration must not create a remote commit');
  assert.equal((await client.getHead()).sha, before.sha);
  assert.equal(JSON.parse(client.get('user-behavior/preferences.json')).uiLanguage, 'en');
  assert.equal((await readJson(file)).uiLanguage, 'zh', 'a pending local human edit must survive a read-only pull');
});

test('v2 local-only synchronization performs no remote operation', async t => {
  const config = await recordsFixture(t, 'records-localonly'), client = memoryRecordsRepository();
  let reads = 0;
  client.getHead = async () => { reads++; throw new Error('A local-only view must not contact GitHub.'); };
  await runMainSync({ ...config, localOnly: true }, { client });
  assert.equal(reads, 0);
  assert.equal(client.commits.length, 0);
});

for (const mode of ['viewer', 'readOnly', 'localOnly']) test(`v2 ${mode} cannot perform cross-source maintenance`, async t => {
  const config = await recordsFixture(t, 'records-maintenance-readonly'), client = memoryRecordsRepository();
  const before = await client.getHead();
  await maintainRecords({ ...config, [mode]: true }, { client, compact: true, runGit: async () => assert.fail('read-only mode cannot rewrite Git history') }).catch(error => {
    assert.equal(typeof error.code, 'string', 'a rejected maintenance request must report a classified error');
  });
  assert.equal(client.commits.length, 0);
  assert.equal((await client.getHead()).sha, before.sha);
});

test('latest-only v2 source publication removes superseded payloads in published/sources', async t => {
  const config = await seedLatest(t);
  await publishSource(config, nextPacket(config, 1));
  await publishSource(config, nextPacket(config, 2));
  const root = path.join(config.dataRoot, 'published', 'sources', config.sourceId), active = await readJson(path.join(root, 'active.json'));
  assert.deepEqual(await fs.readdir(path.join(root, 'versions')), [active.version]);
  assert.equal(await readJson(path.join(config.dataRoot, 'sources', config.sourceId, 'active.json')), null);
});

test('latest-only v2 central publication and explicit compaction preserve the effective diary', async t => {
  const config = await seedLatest(t);
  await publishSource(config, nextPacket(config, 1));
  await publishCentral(config);
  await publishSource(config, nextPacket(config, 2));
  await publishCentral(config);
  const snapshot = await readIntegrationSnapshot(config), before = await readTimelineDays(config);
  const integrated = path.join(config.dataRoot, 'published', 'integrated');
  assert.deepEqual(await fs.readdir(path.join(integrated, 'versions')), [snapshot.manifest.version]);
  const result = await compactDiaries(config, { apply: true });
  assert.equal(result.current_facts_unchanged, true);
  assert.deepEqual(await readTimelineDays(config), before);
  assert.equal(await readJson(path.join(config.dataRoot, 'integrated', 'active.json')), null);
});

test('the main process recovers an expired foreign maintenance fence without changing preserved content', async t => {
  const config = await recordsFixture(t, 'records-stale-fence'), protocol = { schema_version: 2, application: 'vibedays', epoch: 3, maintenance: { active: true, state: 'running', id: 'expired-foreign-fence', owner: 'other-main', started_at: '2026-11-22T04:00:00.000Z', expires_at: '2026-11-22T04:30:00.000Z' } };
  const client = memoryRecordsRepository({ 'published/protocol.json': encode(protocol), 'unattributed/preserved.json': encode({ value: 'Keep every retained byte.' }) });
  const result = await maintainRecords(config, { client, compact: false, now });
  assert.equal(result.state, 'completed');
  assert.equal(JSON.parse(client.get('published/protocol.json')).maintenance.active, false);
  assert.equal(JSON.parse(client.get('published/protocol.json')).epoch, 3, 'fence recovery alone is not a new history epoch');
  assert.equal(client.get('unattributed/preserved.json'), encode({ value: 'Keep every retained byte.' }));
  assert.ok(client.commits.every(commit => commit.files.every(file => !file.path.startsWith('records/'))));
});

test('an unexpired foreign maintenance fence remains reserved for its current owner', async t => {
  const config = await recordsFixture(t, 'records-live-fence'), protocol = { schema_version: 2, application: 'vibedays', epoch: 3, maintenance: { active: true, state: 'running', id: 'live-foreign-fence', owner: 'other-main', started_at: now.toISOString(), expires_at: '2026-11-22T06:30:00.000Z' } };
  const client = memoryRecordsRepository({ 'published/protocol.json': encode(protocol) });
  const result = await maintainRecords(config, { client, compact: false, now });
  assert.equal(result.state, 'pending');
  assert.equal(JSON.parse(client.get('published/protocol.json')).maintenance.id, protocol.maintenance.id);
  assert.equal(JSON.parse(client.get('published/protocol.json')).maintenance.active, true);
  assert.equal(client.commits.length, 0);
});

test('the original main installation immediately recovers its interrupted receipt without waiting thirty minutes', async t => {
  const config = await recordsFixture(t, 'records-local-fence'), maintenanceId = 'interrupted-local-fence';
  const protocol = { schema_version: 2, application: 'vibedays', epoch: 4, maintenance: { active: true, state: 'running', id: maintenanceId, owner: config.sourceId, started_at: now.toISOString(), expires_at: '2026-11-22T06:30:00.000Z' } };
  const client = memoryRecordsRepository({ 'published/protocol.json': encode(protocol), 'unattributed/preserved.json': encode({ value: 'Keep local interrupted work.' }) });
  await atomicJson(path.join(config.runtimeRoot, 'history-maintenance', '11111111-1111-4111-8111-111111111111', 'receipt.json'), { schema_version: 1, state: 'interrupted', maintenance_id: maintenanceId, process_id: process.pid, repository: client.repository, branch: client.branch, epoch: 4, code: 'TASK_INTERRUPTED', started_at: now.toISOString() });
  const result = await maintainRecords(config, { client, compact: false, now });
  assert.equal(result.state, 'completed');
  assert.equal(JSON.parse(client.get('published/protocol.json')).maintenance.active, false);
  assert.equal(JSON.parse(client.get('published/protocol.json')).epoch, 4);
  assert.equal(client.get('unattributed/preserved.json'), encode({ value: 'Keep local interrupted work.' }));
  assert.ok(client.commits.every(commit => commit.files.every(file => !file.path.startsWith('records/'))));
});
