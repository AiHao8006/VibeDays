import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { initializeDiaryRepository, inspectDiaryRepository } from '../../../app/onboarding-repository.mjs';
import { publishSource } from '../../../core/source-packet.mjs';
import { withUserDataLock, writePreferencePatch } from '../../../core/preferences.mjs';
import { publicTodos, updateTodos } from '../backend/store.mjs';
import { fixture, packet, options, filesystemDigest } from '../../../tests/helpers/onboarding-repository.mjs';

test('valid shared preferences and todos remain compatible with read-only inspection and repeated joining', async t => {
  const f = await fixture(t), diaryId = crypto.randomUUID(), config = { ...f.config, dataRoot: f.seed };
  await publishSource(config, packet(f.config));
  await fs.writeFile(path.join(f.seed, '.aidiary.json'), JSON.stringify({ schema_version: 1, application: 'aidiary', diary_id: diaryId }));
  await withUserDataLock(config, () => writePreferencePatch(config, { uiLanguage: 'zh', todoEnabled: true, port: 4411, syncIntervalMs: 300000 }));
  const board = await publicTodos(config, '2026-10-14');
  await updateTodos(config, { date: board.date, revision: board.revision, operations: [{ type: 'upsert', entry: { id: 'fixture-task', project_id: 'project-one', project_name: 'Real fixture protocol', text: 'Finish fixture validation' } }] });
  await f.commit(['sources', '.aidiary.json', 'preferences.json', 'preferences', 'todos']);
  const before = await filesystemDigest(f.root), head = await f.head();
  const inspected = await inspectDiaryRepository(f.config, { ...options, remote: f.remote });
  assert.equal(inspected.type, 'aidiary'); assert.equal(inspected.diary_id, diaryId);
  assert.equal(await filesystemDigest(f.root), before);
  const initialized = await initializeDiaryRepository(f.config, { ...options, remote: f.remote });
  assert.equal(initialized.head, head); assert.equal(await f.head(), head);
  assert.equal(JSON.parse(await f.show('preferences.json')).todoEnabled, true);
  assert.equal(JSON.parse(await f.show('todos/2026-10-14.json')).entries[0].id, 'fixture-task');
});

test('shared malformed preferences and todo paths cannot bless a marked diary or receive uploads', async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.seed, '.aidiary.json'), JSON.stringify({ schema_version: 1, application: 'aidiary', diary_id: crypto.randomUUID() }));
  await fs.writeFile(path.join(f.seed, 'preferences.json'), JSON.stringify({ schema_version: 1, uiLanguage: 'zh', todoEnabled: 'yes' }));
  await f.commit(['.aidiary.json', 'preferences.json']);
  let before = await filesystemDigest(f.root), head = await f.head();
  await assert.rejects(inspectDiaryRepository(f.config, { ...options, remote: f.remote }), { code: 'ONBOARDING_REPOSITORY_INCOMPATIBLE' });
  await assert.rejects(initializeDiaryRepository(f.config, { ...options, remote: f.remote }), { code: 'ONBOARDING_REPOSITORY_INCOMPATIBLE' });
  assert.equal(await f.head(), head); assert.equal(await filesystemDigest(f.root), before);
  await fs.writeFile(path.join(f.seed, 'preferences.json'), JSON.stringify({ schema_version: 1, uiLanguage: 'auto', todoEnabled: false }));
  await fs.mkdir(path.join(f.seed, 'todos'), { recursive: true });
  await fs.writeFile(path.join(f.seed, 'todos', '2026-10-14.json'), JSON.stringify({ schema_version: 1, date: '2026-10-13', revision: 0, entries: [], tombstones: [] }));
  await f.commit(['preferences.json', 'todos']); before = await filesystemDigest(f.root);
  await assert.rejects(inspectDiaryRepository(f.config, { ...options, remote: f.remote }), { code: 'ONBOARDING_REPOSITORY_INCOMPATIBLE' });
  assert.equal(await filesystemDigest(f.root), before);
});
