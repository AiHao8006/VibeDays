import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { reuseRemoteIntegrationDayBytes } from '../core/records/integration-day-reuse.mjs';
import { publishSource } from '../core/source-packet.mjs';
import { collectIntegrationInput, organizeIntegration, publishIntegration, validateIntegrationTree } from '../core/integration.mjs';
import { runMainSync } from '../core/records/main-sync.mjs';
import { hash } from '../core/common.mjs';
import { walkData } from '../core/records/archive.mjs';
import { recordsFixture, memoryRecordsRepository } from './helpers/records-remote.mjs';
import { packet } from './helpers/onboarding-repository.mjs';
import { fixtureIntegrationReview } from './helpers/integration-review.mjs';

const pathFor = (version = '1', date = '2026-11-29', prefix = 'luna') => `published/integrated/versions/${prefix}-${version.repeat(24)}/days/${date}.json`;
const acceptedPath = pathFor(), targetPath = pathFor('2');
const document = { schema_version: 1, date: '2026-11-29', generated_at: '2026-11-29T10:00:00Z', model: 'gpt-6-luna', coverage: { status: 'complete', errors: [] }, projects: [{ project_id: 'project-one', brief: 'Published fact', sourceEntries: [{ brief: 'Source fact', generated_at: '2026-11-29T09:00:00Z' }], user_increment: { brief: 'Human-protected increment' } }] };
const encode = value => JSON.stringify(value, null, 2) + '\n';
const next = () => ({ ...structuredClone(document), generated_at: '2026-11-30T12:00:00Z' });

test('new integrated version paths reuse exact accepted remote bytes despite only a generation-stamp change', () => {
  const bytes = JSON.stringify(Object.fromEntries(Object.entries(document).reverse()), null, 4).replaceAll('\n', '\r\n') + '\r\n';
  const remote = new Map([[acceptedPath, bytes]]), files = new Map([[targetPath, encode(next())]]);
  const normalized = reuseRemoteIntegrationDayBytes(files, remote);
  assert.equal(normalized.get(targetPath), bytes);
  assert.equal(remote.get(acceptedPath), bytes); assert.equal(files.get(targetPath), encode(next()), 'caller-owned maps remain unchanged');
});

for (const [label, change] of [
  ['coverage', day => { day.coverage.status = 'partial'; }],
  ['model', day => { day.model = 'grok-4.7'; }],
  ['prose', day => { day.projects[0].brief = 'A corrected fact'; }],
  ['source provenance', day => { day.projects[0].sourceEntries[0].brief = 'A corrected source fact'; }],
  ['nested source time', day => { day.projects[0].sourceEntries[0].generated_at = '2026-11-30T09:00:00Z'; }],
  ['human increment', day => { day.projects[0].user_increment.brief = 'A different increment'; }],
]) test(`real ${label} changes are never suppressed by timestamp recovery`, () => {
  const day = next(); change(day); const text = encode(day);
  assert.equal(reuseRemoteIntegrationDayBytes(new Map([[targetPath, text]]), new Map([[acceptedPath, encode(document)]])).get(targetPath), text);
});

test('an existing remote immutable path is never rewritten by recovery', () => {
  const text = encode(next()), remote = new Map([[acceptedPath, encode(document)], [targetPath, text]]);
  assert.equal(reuseRemoteIntegrationDayBytes(new Map([[targetPath, text]]), remote).get(targetPath), text);
});

test('source packet days, other dates and malformed day stamps never enter this integration-only normalization', () => {
  const sourcePath = 'published/sources/source/versions/packet-one/days/2026-11-29.json';
  const wrongDate = pathFor('2', '2026-11-28');
  const malformed = encode({ ...document, generated_at: 'invalid' });
  const files = new Map([[sourcePath, encode(next())], [wrongDate, encode(next())], [targetPath, malformed]]);
  assert.deepEqual(reuseRemoteIntegrationDayBytes(files, new Map([[acceptedPath, encode(document)]])), files);
});

test('remote-existing paths are not changed even when an older accepted version has equivalent facts', () => {
  const oldText = encode(document), newText = encode(next());
  const files = new Map([[targetPath, newText]]), remote = new Map([[acceptedPath, oldText], [targetPath, oldText]]);
  assert.equal(reuseRemoteIntegrationDayBytes(files, remote).get(targetPath), newText);
});

test('main sync recovers an old unpublished timestamp-churn snapshot and retains valid integration digests', async t => {
  const config = await recordsFixture(t, 'integrated-day-reuse');
  await fs.mkdir(path.join(config.dataRoot, 'published'), { recursive: true });
  await fs.writeFile(path.join(config.dataRoot, 'published', 'protocol.json'), encode({ schema_version: 2, application: 'vibedays', epoch: 1, maintenance: { active: false } }));
  const source = packet(config), first = source.days[0], second = structuredClone(first);
  second.date = '2026-10-02'; second.input_hash = hash('Synthetic second day'); source.days.push(second);
  source.display.anchors[second.date] = structuredClone(source.display.anchors[first.date]);
  source.display.anchors[second.date]['project-one'].input_hash = second.input_hash;
  await publishSource(config, source);
  const invoke = async (_config, prompt) => ({ result: fixtureIntegrationReview(prompt, [{ name: 'Synthetic product', members: (await collectIntegrationInput(config)).projects.map(project => project.member_key), evidence: ['Synthetic same-source identity.'] }]) });
  let input = await collectIntegrationInput(config), reviewed = await organizeIntegration(config, input, { invoke });
  const accepted = await publishIntegration(config, reviewed), before = await walkData(config, config.dataRoot);
  const remote = memoryRecordsRepository(Object.fromEntries(before));
  assert.equal((await runMainSync(config, { client: remote, pullOnly: true })).state, 'synced');
  const oldPath = `published/integrated/versions/${accepted.version}/days/${first.date}.json`, acceptedBytes = before.get(oldPath);
  source.days[1].projects[0].brief = 'A genuinely changed second-day fact';
  source.days[1].input_hash = hash('Changed synthetic second day');
  source.display.anchors[second.date]['project-one'].input_hash = source.days[1].input_hash;
  source.display.anchors[second.date]['project-one'].summary_hash = hash(source.days[1].projects[0]);
  await publishSource(config, source);
  input = await collectIntegrationInput(config); reviewed = await organizeIntegration(config, input, { invoke });
  reviewed.days.find(day => day.date === first.date).generated_at = '2026-11-30T12:00:00Z'; // Simulate the earlier writer's backlog.
  const pending = await publishIntegration(config, reviewed), newPath = `published/integrated/versions/${pending.version}/days/${first.date}.json`;
  assert.notEqual(await fs.readFile(path.join(config.dataRoot, newPath), 'utf8'), acceptedBytes);
  const result = await runMainSync(config, { client: remote });
  assert.equal(result.state, 'synced', JSON.stringify(result)); assert.equal(result.pending, false);
  assert.equal(remote.get(newPath), acceptedBytes);
  assert.equal(await fs.readFile(path.join(config.dataRoot, newPath), 'utf8'), acceptedBytes);
  const snapshot = await validateIntegrationTree(config.dataRoot);
  assert.equal(snapshot.manifest.version, pending.version);
  assert.equal(snapshot.days.find(day => day.date === second.date).projects[0].brief, source.days[1].projects[0].brief);
});
