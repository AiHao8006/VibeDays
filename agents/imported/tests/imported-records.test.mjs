import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot, readJson } from '../../../core/common.mjs';
import { importAgentRecords, collectImportedSnapshot } from '../records.mjs';
import { normalizeHistoryScope } from '../../../core/history-scope.mjs';

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'imported-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = { workspaceRoot: root, runtimeRoot: path.join(root, 'runtime'), sourceId: 'source-fixture', sourceKind: 'fixture-agent', writerId: 'fixture-writer', timezone: 'Asia/Shanghai', dayBoundaryHour: 4 };
  const input = { protocol_version: 1, producer: 'fixture-agent', projects: [{ id: 'project-one', name: 'Fixture', paths: [], repository: 'git@github.com:Fixture/Test.git' }], records: [{ id: 'one', session_id: 'fixture-session', timestamp: '2026-10-13T03:59:59+08:00', role: 'user', text: 'Synthetic test material', project_id: 'project-one' }] };
  const file = path.join(root, 'fixture-export.json');
  return { config, input, file, write: () => fs.writeFile(file, JSON.stringify(input)) };
}

test('a genuine-format fixture export keeps producer, repository identity, diary-day timestamps and partial coverage', async t => {
  const f = await fixture(t); await f.write(); await importAgentRecords(f.config, f.file);
  const snapshot = await collectImportedSnapshot(f.config);
  assert.equal(snapshot.days[0].date, '2026-10-12');
  assert.equal(snapshot.projects[0].repository, 'github.com/fixture/test');
  assert.equal(snapshot.days[0].coverage.status, 'partial');
  assert.equal(snapshot.days[0].coverage.producer, 'fixture-agent');
});

test('invalid source, unsupported roles, false dates and conflicting IDs fail before storing a checkpoint', async t => {
  for (const mutate of [input => { input.producer = 'other-agent'; }, input => { input.records[0].role = 'tool'; }, input => { input.records[0].timestamp = '2026-02-30T05:00:00Z'; }, input => { input.records.push({ ...input.records[0], text: 'different conflicting fixture' }); }]) {
    const f = await fixture(t); mutate(f.input); await f.write();
    await assert.rejects(importAgentRecords(f.config, f.file), { code: 'AGENT_EXPORT_INVALID' });
    assert.equal(await readJson(path.join(f.config.runtimeRoot, 'imported-records.json')), null);
  }
});

test('importing overlapping fixture exports deduplicates records and observes actual edits incrementally', async t => {
  const f = await fixture(t); await f.write(); await importAgentRecords(f.config, f.file);
  const first = await collectImportedSnapshot(f.config);
  await importAgentRecords(f.config, f.file); assert.equal((await collectImportedSnapshot(f.config)).stats.messages, 1);
  f.input.records[0].text = 'Edited synthetic fixture'; await f.write(); await importAgentRecords(f.config, f.file);
  const next = await collectImportedSnapshot(f.config);
  assert.equal(next.stats.messages, 1); assert.notEqual(next.days[0].inputHash, first.days[0].inputHash);
});

test('scope limits imported model material and keeps the fixed from-now cutoff on later imports', async t => {
  const f = await fixture(t); f.config.historyScope = normalizeHistoryScope('from-now', { now: new Date('2026-10-13T04:00:00+08:00') });
  await f.write(); await importAgentRecords(f.config, f.file);
  assert.equal((await collectImportedSnapshot(f.config)).stats.messages, 0);
  f.input.records.push({ ...f.input.records[0], id: 'two', timestamp: '2026-10-13T04:00:00+08:00' });
  await f.write(); await importAgentRecords(f.config, f.file);
  const snapshot = await collectImportedSnapshot(f.config);
  assert.equal(snapshot.stats.messages, 1); assert.equal(snapshot.days[0].date, '2026-10-13');
});

test('private checkpoints reject another writer and exports outside the installation', async t => {
  const f = await fixture(t); await f.write(); await importAgentRecords(f.config, f.file);
  await assert.rejects(importAgentRecords({ ...f.config, writerId: 'different-writer' }, f.file), { code: 'AGENT_EXPORT_IDENTITY_CONFLICT' });
  await assert.rejects(importAgentRecords(f.config, path.join(scriptsRoot, 'package.json')));
});
