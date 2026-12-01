import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, readJson } from '../core/common.mjs';
import { userDataPath, userDataRelative } from '../core/data-layout.mjs';
import { readManualRecordsDocument } from '../core/manual-records.mjs';
import { runMainSync } from '../core/records/main-sync.mjs';
import { migrateRecords } from '../core/records/migration.mjs';
import { compactDiaryTree } from '../core/diary-retention.mjs';
import { recordsFixture, memoryRecordsRepository } from './helpers/records-remote.mjs';

const encode = value => JSON.stringify(value, null, 2) + '\n';
const stamp = index => ({ updated_at: `2026-11-23T00:00:0${index}.000Z`, change_id: 'change-' + index, updated_by: 'main' });
const edit = (date, summary, index = 0) => ({ project_id: 'alpha', date, summary, work: [], results: [], blockers: [], next_steps: [], version: stamp(index) });
const edits = rows => ({ schema_version: 1, edits: rows });
const manual = rows => ({ schema_version: 2, projects: [], project_names: [], diaries: rows, deleted_projects: [], deleted_diaries: [] });
const canonical = 'published/bubble-edits.json', legacy = 'user-behavior/bubble-edits.json';

test('v2 stores human diary content with published summaries while other user data stays in its scope', () => {
  const config = { storageVersion: 2, dataRoot: path.resolve('synthetic-data') };
  for (const file of ['bubble-edits.json', 'manual-records.json']) {
    assert.equal(userDataPath(config, file), path.join(config.dataRoot, 'published', file));
    assert.equal(userDataRelative(config, file), 'published/' + file);
  }
  assert.equal(userDataRelative(config, 'preferences.json'), 'user-behavior/preferences.json');
  assert.equal(userDataRelative({ ...config, storageVersion: 1 }, 'bubble-edits.json'), 'bubble-edits.json');
});

test('manual diary readers merge legacy and canonical locations without losing stamped rows', async t => {
  const config = await recordsFixture(t, 'manual-summary-location');
  const old = edit('2026-11-20', 'Earlier human diary'), newer = edit('2026-11-20', 'Updated human diary', 1), other = edit('2026-11-21', 'Another diary', 2);
  await atomicJson(path.join(config.dataRoot, 'user-behavior', 'manual-records.json'), manual([old]));
  assert.equal((await readManualRecordsDocument(config)).diaries[0].summary, old.summary);
  await atomicJson(userDataPath(config, 'manual-records.json'), manual([newer, other]));
  assert.deepEqual((await readManualRecordsDocument(config)).diaries.map(row => row.summary), [newer.summary, other.summary]);
});

test('model-free sync moves legacy human summaries to published and retains their exact content', async t => {
  const config = await recordsFixture(t, 'legacy-summary-sync'), document = edits([edit('2026-11-20', 'Human text stays exact')]);
  const client = memoryRecordsRepository({ [legacy]: encode(document) });
  const result = await runMainSync(config, { client });
  assert.equal(result.state, 'synced'); assert.equal(result.pending, false);
  assert.deepEqual(JSON.parse(client.get(canonical)), document); assert.equal(client.get(legacy), undefined);
  assert.deepEqual(await readJson(path.join(config.dataRoot, canonical)), document);
  await assert.rejects(fs.stat(path.join(config.dataRoot, legacy)), { code: 'ENOENT' });
});

test('summary path migration uses the same baseline when another client still edits the legacy location', async t => {
  const config = await recordsFixture(t, 'mixed-summary-sync'), first = edit('2026-11-20', 'First day'), second = edit('2026-11-21', 'Second day');
  const client = memoryRecordsRepository({ [legacy]: encode(edits([first, second])) });
  assert.equal((await runMainSync(config, { client, pullOnly: true })).state, 'synced');
  await atomicJson(userDataPath(config, 'bubble-edits.json'), edits([{ ...first, summary: 'Local human correction', version: stamp(1) }, second]));
  client.put(legacy, encode(edits([first, { ...second, summary: 'Remote human correction', version: stamp(2) }])));
  const result = await runMainSync(config, { client });
  assert.equal(result.state, 'synced'); assert.equal(client.get(legacy), undefined);
  assert.deepEqual(JSON.parse(client.get(canonical)).edits.map(row => row.summary), ['Local human correction', 'Remote human correction']);
});

test('conflicting human summary edits preserve both variants after the path move', async t => {
  const config = await recordsFixture(t, 'summary-conflict'), before = edit('2026-11-20', 'Original');
  const client = memoryRecordsRepository({ [legacy]: encode(edits([before])) });
  await runMainSync(config, { client, pullOnly: true });
  await atomicJson(userDataPath(config, 'bubble-edits.json'), edits([{ ...before, summary: 'Local correction', version: stamp(1) }]));
  client.put(legacy, encode(edits([{ ...before, summary: 'Remote correction', version: stamp(2) }])));
  const result = await runMainSync(config, { client });
  assert.equal(result.code, 'SYNC_USER_CONFLICT'); assert.equal(client.commits.length, 0);
  const conflict = await readJson(path.join(config.runtimeRoot, 'conflicts', result.conflict_id + '.json'));
  assert.equal(JSON.parse(conflict.local).edits[0].summary, 'Local correction');
  assert.equal(JSON.parse(conflict.remote).edits[0].summary, 'Remote correction');
});

test('published human summary files receive schema validation before any local replacement', async t => {
  const config = await recordsFixture(t, 'invalid-summary-sync'), client = memoryRecordsRepository({ [canonical]: encode({ schema_version: 1, edits: [{ invalid: true }] }) });
  const result = await runMainSync(config, { client, pullOnly: true });
  assert.equal(result.code, 'BUBBLE_EDITS_INVALID'); assert.equal(client.commits.length, 0);
  await assert.rejects(fs.stat(path.join(config.dataRoot, canonical)), { code: 'ENOENT' });
});

test('one-way legacy migration routes human diary content into the summary directory', async t => {
  const config = await recordsFixture(t, 'summary-migration'); config.storageVersion = 1;
  config.localRoot = path.join(path.dirname(config.dataRoot), 'local');
  await atomicJson(path.join(config.dataRoot, 'bubble-edits.json'), edits([edit('2026-11-20', 'Kept manual correction')]));
  await atomicJson(path.join(config.dataRoot, 'manual-records.json'), manual([edit('2026-11-21', 'Kept manual diary')]));
  const result = await migrateRecords(config, { compareView: false });
  assert.equal(result.state, 'ready');
  assert.equal((await readJson(path.join(result.staging, 'published', 'bubble-edits.json'))).edits[0].summary, 'Kept manual correction');
  assert.equal((await readJson(path.join(result.staging, 'published', 'manual-records.json'))).diaries[0].summary, 'Kept manual diary');
  await assert.rejects(fs.stat(path.join(result.staging, 'user-behavior', 'bubble-edits.json')), { code: 'ENOENT' });
});

test('compaction anchors legacy manual diary text in its canonical file before old publication bodies disappear', async t => {
  const config = await recordsFixture(t, 'summary-compaction'), document = manual([edit('2026-11-20', 'Human baseline stays readable')]);
  await atomicJson(path.join(config.dataRoot, 'published', 'protocol.json'), { schema_version: 2, application: 'vibedays', epoch: 1 });
  const oldFile = path.join(config.dataRoot, 'user-behavior', 'manual-records.json');
  await atomicJson(oldFile, document);
  const result = await compactDiaryTree(config, config.dataRoot);
  const saved = await readJson(userDataPath(config, 'manual-records.json'));
  assert.equal(saved.diaries[0].summary, document.diaries[0].summary);
  assert.deepEqual(saved.diaries[0].source_baseline, []);
  assert.ok(result.files.some(file => file.path === 'published/manual-records.json'));
  assert.deepEqual(await readJson(oldFile), document, 'compatibility readers can retain the old stamped document until synchronized');
});
