import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, acquireLock, hash, readJson, scriptsRoot, workspaceRoot, DAY_BOUNDARY_VERSION } from '../core/common.mjs';
import { capturePublishedSource, createSourceIdentity, normalizeRepositoryIdentity, prepareSourceDisplay, publishPacketFile, publishSource, validatePublishedTree, publishedSourceInputHash } from '../core/source-packet.mjs';
import { compactSourceDirectory } from '../core/diary-retention.mjs';

async function fixture(t, kind = 'cursor') {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const runtimeRoot = await fs.mkdtemp(path.join(parent, 'source-packet-'));
  t.after(() => fs.rm(runtimeRoot, { recursive: true, force: true }));
  const config = { workspaceRoot, scriptsRoot, runtimeRoot, dataRoot: path.join(runtimeRoot, 'data'), sourceId: 'cursor-test', sourceKind: kind, sourceLabel: '开发设备', writerId: 'writer-one', timezone: 'Asia/Shanghai', dayBoundaryHour: 4 };
  return { config, root: path.join(config.dataRoot, 'sources', config.sourceId) };
}
function packet(config, dates = ['2026-10-01'], extra = {}) {
  const project = { project_id: 'project-one', project_name: '同一项目', brief: '完成协议开发', work: ['实现来源发布'], results: ['验证完整数据'], blockers: [], next_steps: [], source_refs: ['session-one'] };
  const days = dates.map(date => ({ schema_version: 1, source_id: config.sourceId, date, timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION, input_hash: hash(date), generated_at: '2026-10-10T10:00:00Z', model: 'producer-selected-model', reasoning_effort: 'medium', summary_version: 'daily-facts-5', schema_hash: hash('schema'), provisional: false, coverage: { status: 'complete', errors: [] }, projects: [structuredClone(project)] }));
  return { protocol_version: 1, source: { source_id: config.sourceId, kind: config.sourceKind, label: config.sourceLabel, writer_id: config.writerId, timezone: 'Asia/Shanghai', day_boundary_hour: 4 }, projects: [{ id: 'project-one', name: '同一项目', paths: [] }], days, display: { protocol_version: 1, source_id: config.sourceId, timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION, projects: [{ project_id: 'project-one', kind: 'external', logical_project_id: null, repository: null }], anchors: Object.fromEntries(days.map(day => [day.date, { 'project-one': { summary_hash: hash(day.projects[0]), input_hash: day.input_hash, fraction: 0.2, source: 'producer', approximate: true, count: 1, kind: 'external', membership_status: 'projectless' } }])) }, ...extra };
}

async function legacyMembershipPublication(t) {
  const { config, root } = await fixture(t, 'codex');
  await atomicJson(path.join(config.dataRoot, 'preferences.json'), { schema_version: 1, diaryRetention: 'all' });
  const dates = ['2026-10-01', '2026-10-02'];
  const parent = await publishSource(config, packet(config, dates));
  const parentActive = await readJson(path.join(root, 'active.json'));
  const parentRoot = path.join(root, 'versions', parent.version);
  const version = 'membership-repair-v1', selected = path.join(root, 'versions', version);
  await fs.cp(parentRoot, selected, { recursive: true });
  await fs.rm(path.join(selected, 'publication.json'));
  const repairedDay = await readJson(path.join(selected, 'days', dates[0] + '.json'));
  const receiptId = '11111111-2222-4333-8444-555555555555';
  repairedDay.projects[0].brief = 'Synthetic historical membership correction';
  repairedDay.membership_repair = { version: 'membership-repair-1', parent_input_hash: hash('original input'), metadata_revision: 'synthetic-catalog', receipt_ids: [receiptId] };
  await atomicJson(path.join(selected, 'days', dates[0] + '.json'), repairedDay);
  const display = await readJson(path.join(selected, 'display.json'));
  display.anchors[dates[0]]['project-one'].summary_hash = hash(repairedDay.projects[0]);
  await atomicJson(path.join(selected, 'display.json'), display);
  const dayBytes = new Map(await Promise.all(dates.map(async date => [date, await fs.readFile(path.join(selected, 'days', date + '.json'))])));
  const marker = {
    schema_version: 1, version, rule_version: 'membership-repair-1', source_id: config.sourceId,
    parent_active: parentActive, dates, reviewed: true, published_at: '2026-10-10T12:00:00Z',
    metadata_revision: 'synthetic-catalog', original_snapshot_sha256: hash('synthetic original'), derived_snapshot_sha256: hash('synthetic correction'),
    candidate_hashes: Object.fromEntries([...dayBytes].map(([date, bytes]) => ['days/' + date + '.json', hash(bytes)])),
    receipts: [{ date: dates[0], id: receiptId, prompt_sha256: hash('synthetic prompt provenance') }],
  };
  await atomicJson(path.join(selected, 'membership-repair.json'), marker);
  await atomicJson(path.join(root, 'active.json'), { ...parentActive, version, published_at: marker.published_at });
  return { config, root, parentRoot, selected, version, marker, dayBytes };
}

test('legacy membership-repair-only source publications validate and capture their current facts and parent chain', async t => {
  const { config, parentRoot, selected, marker, dayBytes } = await legacyMembershipPublication(t);
  assert.equal(await fs.stat(path.join(selected, 'publication.json')).catch(() => null), null);
  const validated = await validatePublishedTree(config.dataRoot);
  assert.equal(validated.sources[0].effectiveRoot, selected);
  assert.equal(validated.sources[0].writerId, config.writerId);
  assert.ok(validated.files.some(file => file.startsWith(parentRoot + path.sep)), 'the old repair marker makes its published parent reachable');
  const captured = await capturePublishedSource(config);
  const files = new Map(captured.files.map(file => [file.path, file.bytes]));
  const prefix = path.relative(config.dataRoot, selected).replaceAll('\\', '/') + '/';
  assert.deepEqual(JSON.parse(files.get(prefix + 'membership-repair.json')), marker);
  assert.equal(files.has(prefix + 'publication.json'), false);
  for (const [date, bytes] of dayBytes) assert.deepEqual(files.get(prefix + 'days/' + date + '.json'), bytes);
  assert.ok(captured.files.some(file => file.path.includes('/versions/' + path.basename(parentRoot) + '/days/')));
  await publishSource(config, packet(config, ['2026-10-03']));
  assert.ok((await validatePublishedTree(config.dataRoot)).files.includes(path.join(selected, 'membership-repair.json')), 'the repair-only marker also validates when the version becomes historical');
  assert.deepEqual((await capturePublishedSource(config)).files.find(file => file.path === prefix + 'membership-repair.json')?.bytes, files.get(prefix + 'membership-repair.json'));
});

test('latest retention severs a legacy repair parent while preserving current day bytes and all remaining marker provenance', async t => {
  const { config, root, parentRoot, selected, version, marker, dayBytes } = await legacyMembershipPublication(t);
  await atomicJson(path.join(config.dataRoot, 'preferences.json'), { schema_version: 1, diaryRetention: 'latest' });
  await validatePublishedTree(config.dataRoot);
  const activeBytes = await fs.readFile(path.join(root, 'active.json'));
  const compacted = await compactSourceDirectory(config, config.dataRoot, config.sourceId);
  assert.deepEqual(await fs.readdir(path.join(root, 'versions')), [version]);
  assert.equal(await fs.stat(parentRoot).catch(() => null), null);
  assert.equal(await fs.stat(path.join(selected, 'publication.json')).catch(() => null), null);
  assert.deepEqual(await fs.readFile(path.join(root, 'active.json')), activeBytes);
  assert.deepEqual(await readJson(path.join(selected, 'membership-repair.json')), { ...marker, parent_active: null });
  const markerPath = path.relative(config.dataRoot, path.join(selected, 'membership-repair.json')).replaceAll('\\', '/');
  assert.deepEqual(compacted.files.find(file => file.path === markerPath)?.bytes, await fs.readFile(path.join(selected, 'membership-repair.json')));
  for (const [date, bytes] of dayBytes) assert.deepEqual(await fs.readFile(path.join(selected, 'days', date + '.json')), bytes);
  assert.equal((await validatePublishedTree(config.dataRoot)).sources[0].effectiveRoot, selected);
  const captured = await capturePublishedSource(config);
  assert.deepEqual(JSON.parse(captured.files.find(file => file.path === markerPath).bytes), { ...marker, parent_active: null });
  for (const [date, bytes] of dayBytes) assert.deepEqual(captured.files.find(file => file.path.endsWith('/days/' + date + '.json')).bytes, bytes);
  assert.equal(captured.files.some(file => file.path.includes('/versions/' + path.basename(parentRoot) + '/')), false);
});

test('repository identity unifies transports without leaking authentication and preserves non-GitHub path case', () => {
  assert.equal(normalizeRepositoryIdentity('git@github.com:AiHao8006/AIdiaryScripts.git'), 'github.com/aihao8006/aidiaryscripts');
  assert.equal(normalizeRepositoryIdentity('https://private-token@github.com/AiHao8006/AIdiaryScripts.git?secret=abc#frag'), 'github.com/aihao8006/aidiaryscripts');
  assert.equal(normalizeRepositoryIdentity('ssh://git@git.example.org/Owner/Repo.git'), 'git.example.org/Owner/Repo');
  for (const value of ['C:\\repo', '/repo', 'file:///repo', 'https://github.com/a/%2e%2e/b', 'https://github.com/owner/bad%40repo']) assert.equal(normalizeRepositoryIdentity(value), null);
  const identity = createSourceIdentity({ kind: 'cursor', label: '本机 Cursor' });
  assert.throws(() => createSourceIdentity(), { code: 'INVALID_SOURCE_KIND' });
  assert.match(identity.sourceId, /^cursor-/); assert.notEqual(identity.writerId, createSourceIdentity({ kind: 'cursor' }).writerId);
});

test('atomic packet upserts keep omitted dates and model metadata, with content-idempotent repeated publication', async t => {
  const { config, root } = await fixture(t);
  const initial = packet(config, ['2026-10-01', '2026-10-02']);
  const first = await publishSource(config, initial);
  assert.equal(first.changed, true);
  const repeat = await publishSource(config, initial);
  assert.equal(repeat.changed, false); assert.equal(repeat.version, first.version);
  await capturePublishedSource(config);
  assert.equal((await publishSource(config, initial)).changed, false);
  const revised = packet(config, ['2026-10-02']);
  revised.days[0].projects[0].brief = '已修订摘要';
  revised.display.anchors['2026-10-02']['project-one'].summary_hash = hash(revised.days[0].projects[0]);
  const second = await publishSource(config, revised);
  assert.notEqual(second.version, first.version);
  const active = await readJson(path.join(root, 'active.json'));
  const effective = path.join(root, 'versions', active.version);
  assert.equal((await readJson(path.join(effective, 'days', '2026-10-01.json'))).model, 'producer-selected-model');
  assert.equal((await readJson(path.join(effective, 'days', '2026-10-02.json'))).projects[0].brief, '已修订摘要');
  assert.equal((await fs.readdir(path.join(effective, 'days'))).length, 2);
  assert.equal((await validatePublishedTree(config.dataRoot)).sources[0].writerId, config.writerId);
});

test('explicit date retirements remove only selected source days and anchors and bind the publication digest', async t => {
  const { config, root } = await fixture(t);
  await publishSource(config, packet(config, ['2026-10-01', '2026-10-02']));
  const revised = packet(config, ['2026-10-03'], { retired_dates: ['2026-10-01'] });
  const publication = await publishSource(config, revised), effective = path.join(root, 'versions', publication.version);
  assert.deepEqual((await fs.readdir(path.join(effective, 'days'))).sort(), ['2026-10-02.json', '2026-10-03.json']);
  assert.equal((await readJson(path.join(effective, 'display.json'))).anchors['2026-10-01'], undefined);
  const manifest = await readJson(path.join(effective, 'publication.json'));
  assert.deepEqual(manifest.retired_dates, ['2026-10-01']); assert.equal(manifest.retirement_hash, hash(revised.retired_dates)); assert.equal(manifest.packet_digest, hash(revised));
  assert.equal((await publishSource(config, revised)).changed, false);
  for (const retired_dates of [null, '2026-10-02', ['2026-02-30'], ['2026-10-03'], ['2026-10-02', '2026-10-02'], ['../2026-10-02']]) await assert.rejects(publishSource(config, { ...revised, retired_dates }), { code: 'INVALID_RETIRED_SOURCE_DATES' });
  const foreign = { ...config, sourceId: 'cursor-other', writerId: 'writer-other' };
  await publishSource(foreign, packet(foreign, ['2026-10-01']));
  assert.ok((await validatePublishedTree(config.dataRoot)).sources.some(source => source.sourceId === foreign.sourceId));
  assert.ok(await readJson(path.join(config.dataRoot, 'sources', foreign.sourceId, 'active.json')));
  await fs.writeFile(path.join(effective, 'publication.json'), JSON.stringify({ ...manifest, retired_dates: ['2026-10-02'] }));
  await assert.rejects(validatePublishedTree(config.dataRoot), { code: 'INVALID_RETIRED_SOURCE_DATES' });
});

test('damaged packets never replace published facts and identity collisions fail', async t => {
  const { config, root } = await fixture(t);
  await publishSource(config, packet(config));
  const before = await fs.readFile(path.join(root, 'active.json'), 'utf8');
  for (const mutate of [p => { p.days[0].date = '2026-02-31'; }, p => { p.days[0].source_id = 'cursor-other'; }, p => { p.days[0].day_boundary_hour = 0; }, p => { p.days[0].projects[0].project_id = 'unknown'; }, p => { p.days.push(p.days[0]); }, p => { p.display.anchors['2026-10-01']['project-one'].summary_hash = hash('wrong'); }, p => { p.days[0].messages = ['raw material']; }, p => { p.projects[0].snapshot = 'raw'; }]) {
    const bad = packet(config); mutate(bad); await assert.rejects(publishSource(config, bad));
    assert.equal(await fs.readFile(path.join(root, 'active.json'), 'utf8'), before);
  }
  await assert.rejects(publishSource({ ...config, writerId: 'another-device' }, packet({ ...config, writerId: 'another-device' })), { code: 'SOURCE_WRITER_CONFLICT' });
});
test('compare-and-swap rejects a late curation packet after another complete publication',async t=>{
  const {config,root}=await fixture(t);
  const original=packet(config);await publishSource(config,original);
  const expectedInputHash=await publishedSourceInputHash(config);
  const newer=packet(config);newer.days[0].projects[0].brief='new facts from another publisher';
  newer.display.anchors[newer.days[0].date]['project-one'].summary_hash=hash(newer.days[0].projects[0]);
  await publishSource(config,newer);
  const activeBefore=await fs.readFile(path.join(root,'active.json'),'utf8');
  await assert.rejects(publishSource(config,original,{expectedInputHash}),{code:'SOURCE_INPUT_CHANGED'});
  assert.equal(await fs.readFile(path.join(root,'active.json'),'utf8'),activeBefore);
  const current=await publishedSourceInputHash(config);
  assert.equal((await publishSource(config,newer,{expectedInputHash:current})).changed,false);
});

test('packet files must stay inside this workspace and writer lock serializes publication and capture', async t => {
  const { config, root } = await fixture(t);
  await assert.rejects(publishPacketFile(config, path.join(path.dirname(workspaceRoot), 'outside-packet.json')), /outside this project/);
  const file = path.join(config.runtimeRoot, 'packet.json'); await atomicJson(file, packet(config));
  await publishPacketFile(config, file);
  const lock = await acquireLock(config, path.join(config.dataRoot, '.runtime', config.sourceId, 'writer.lock'));
  try {
    await assert.rejects(publishSource(config, packet(config)), { code: 'LOCKED' });
    await assert.rejects(capturePublishedSource(config), { code: 'LOCKED' });
  } finally { await lock.release(); }
  const capture = await capturePublishedSource(config);
  assert.equal(capture.writerId, config.writerId);
  assert.ok(capture.files.every(item => item.path.startsWith('sources/' + config.sourceId + '/')));
  assert.ok(capture.files.every(item => !item.path.includes('.runtime')));
  assert.equal((await readJson(path.join(root, 'source.json'))).writer_id, config.writerId);
});

test('capture excludes unpublished candidates; downloaded trees reject half completed versions and symlinks', async t => {
  const { config, root } = await fixture(t);
  await assert.rejects(capturePublishedSource(config), { code: 'SOURCE_NOT_PUBLISHED' });
  await publishSource(config, packet(config));
  await atomicJson(path.join(root, 'versions', 'unfinished', 'source.json'), { schema_version: 1, source_id: config.sourceId });
  const captured = await capturePublishedSource(config);
  assert.ok(captured.files.every(item => !item.path.includes('/unfinished/')));
  await assert.rejects(validatePublishedTree(config.dataRoot), { code: 'INCOMPLETE_SOURCE_VERSION' });
  await fs.rm(path.join(root, 'versions', 'unfinished'), { recursive: true, force: true });
  const active = await readJson(path.join(root, 'active.json'));
  const completeCandidate = path.join(root, 'versions', 'not-activated');
  await fs.cp(path.join(root, 'versions', active.version), completeCandidate, { recursive: true });
  const receipt = await readJson(path.join(completeCandidate, 'publication.json'));
  await atomicJson(path.join(completeCandidate, 'publication.json'), { ...receipt, version: 'not-activated', parent_version: active.version });
  assert.ok((await capturePublishedSource(config)).files.every(file => !file.path.includes('not-activated')));
  await assert.rejects(validatePublishedTree(config.dataRoot), { code: 'INCOMPLETE_SOURCE_VERSION' });
  await fs.rm(completeCandidate, { recursive: true, force: true });
  const dayFile = path.join(root, 'versions', active.version, 'days', '2026-10-01.json');
  await fs.writeFile(dayFile, '{broken'); await assert.rejects(validatePublishedTree(config.dataRoot));
  await atomicJson(dayFile, packet(config).days[0]);
  await fs.mkdir(path.join(config.runtimeRoot, 'outside-source'));
  try { await fs.symlink(path.join(config.runtimeRoot, 'outside-source'), path.join(root, 'versions', 'linked'), 'junction'); }
  catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) return; throw error; }
  await assert.rejects(capturePublishedSource(config), /link|version/);
});

test('display sidecar carries matching saved time anchors without raw messages or a model call', async t => {
  const { config, root } = await fixture(t, 'codex');
  config.codexHome = path.join(config.runtimeRoot, 'missing-history');
  const p = packet(config), messages = [{ id: 'sent-message', role: 'user', sessionId: 'session-one', projectId: 'project-one', timestamp: '2026-10-01T08:00:00Z', text: 'THIS_RAW_TEXT_MUST_REMAIN_LOCAL' }], coverage = p.days[0].coverage;
  await atomicJson(path.join(config.runtimeRoot, 'source-cache', 'one.json'), { header: { id: 'session-one', threadSource: 'user' } });
  p.days[0].input_hash = hash({ version: 4, messages, coverage });
  p.display.anchors['2026-10-01']['project-one'].input_hash = p.days[0].input_hash;
  p.display.anchors['2026-10-01']['project-one'].source = 'missing'; p.display.anchors['2026-10-01']['project-one'].count = 0;
  await publishSource(config, p);
  await atomicJson(path.join(config.runtimeRoot, 'snapshot.json'), { day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION, days: [{ date: '2026-10-01', inputHash: p.days[0].input_hash, coverage, messages }] });
  const display = await prepareSourceDisplay(config);
  assert.equal(display.anchors['2026-10-01']['project-one'].fraction, 0.5);
  assert.equal(display.anchors['2026-10-01']['project-one'].source, 'message');
  assert.equal(display.anchors['2026-10-01']['project-one'].count, 1);
  const captured = await capturePublishedSource(config);
  assert.ok(captured.files.every(item => !item.bytes.toString().includes('THIS_RAW_TEXT_MUST_REMAIN_LOCAL')));
  assert.equal((await readJson(path.join(root, 'active.json'))).version.startsWith('packet-'), true);
  await atomicJson(path.join(config.runtimeRoot, 'source-cache', 'one.json'), { header: { id: 'session-one', threadSource: 'exec' } });
  const unknown = (await prepareSourceDisplay(config)).anchors['2026-10-01']['project-one'];
  assert.equal(unknown.source, 'missing', 'a legacy time value never substitutes for unavailable human provenance');
  assert.equal(unknown.count, 0);
});

test('active and later historical publications accept real subsequent incremental days without stale manifest failures', async t => {
  const { config, root } = await fixture(t);
  const first = await publishSource(config, packet(config));
  const versionRoot = path.join(root, 'versions', first.version);
  // The collector updates a published version in place; its original receipt
  // still certifies only the first date, which must not invalidate the new day.
  await atomicJson(path.join(versionRoot, 'days', '2026-10-02.json'), packet(config, ['2026-10-02']).days[0]);
  const display = await prepareSourceDisplay(config);
  assert.ok(display.anchors['2026-10-02']['project-one']);
  await capturePublishedSource(config);
  const next = await publishSource(config, packet(config, ['2026-10-03']));
  assert.notEqual(next.version, first.version);
  const valid = await validatePublishedTree(config.dataRoot);
  assert.ok(valid.sources[0].files.some(file => file.includes(first.version) && file.endsWith('2026-10-02.json')));
});

test('nested raw material and credential values are blocked without reporting their contents; hash receipts remain allowed', async t => {
  const { config, root } = await fixture(t);
  const initial = packet(config); initial.days[0].coverage.prompt_sha256 = hash('a private prompt');
  await publishSource(config, initial);
  const before = await fs.readFile(path.join(root, 'active.json'), 'utf8');
  for (const field of ['messages', 'auth', 'tokens', 'prompt', 'snapshot', 'access_token']) {
    const bad = packet(config); bad.days[0].coverage.details = { [field]: 'PRIVATE_TEST_VALUE' };
    await assert.rejects(publishSource(config, bad), error => error.code === 'PRIVATE_SOURCE_MATERIAL' && !error.message.includes('PRIVATE_TEST_VALUE'));
  }
  const bad = packet(config); bad.days[0].projects[0].brief = 'Bearer abcdefghijklmnopqrstuvwxyz123456';
  await assert.rejects(publishSource(config, bad), { code: 'PRIVATE_SOURCE_MATERIAL' });
  for (const prefix of ['xai-', 'ghp_', 'github_pat_']) {
    const leaked = packet(config); leaked.days[0].projects[0].brief = prefix + 'abcdefghijklmnopqrstuvwxyz123456';
    await assert.rejects(publishSource(config, leaked), error => error.code === 'PRIVATE_SOURCE_MATERIAL' && !error.message.includes('abcdefghijklmnopqrstuvwxyz'));
  }
  assert.equal(await fs.readFile(path.join(root, 'active.json'), 'utf8'), before);
  const active = await readJson(path.join(root, 'active.json'));
  const dayFile = path.join(root, 'versions', active.version, 'days', '2026-10-01.json');
  const day = await readJson(dayFile); day.coverage.secret = 'PRIVATE_TEST_VALUE'; await atomicJson(dayFile, day);
  await assert.rejects(validatePublishedTree(config.dataRoot), { code: 'PRIVATE_SOURCE_MATERIAL' });
});

test('capture uses only published bytes and remains stable when native catalog/history/snapshot changes', async t => {
  const { config } = await fixture(t, 'codex');
  config.codexHome = path.join(config.runtimeRoot, 'native-history');
  await publishSource(config, packet(config));
  const before = await capturePublishedSource(config);
  await atomicJson(path.join(config.codexHome, '.codex-global-state.json'), { 'local-projects': { changed: { name: '新的本机项目', rootPaths: [config.runtimeRoot] } } });
  await atomicJson(path.join(config.runtimeRoot, 'snapshot.json'), { messages: ['raw changes that must never be read during sync'] });
  const forbidden = [path.resolve(config.codexHome), path.resolve(config.runtimeRoot, 'snapshot.json'), path.resolve(config.runtimeRoot, 'project-metadata')];
  const counts = { reads: 0, directories: 0 };
  const readFile = fs.readFile, readdir = fs.readdir;
  function blocked(file) { const target = path.resolve(String(file)); return forbidden.some(root => target === root || target.startsWith(root + path.sep)); }
  t.mock.method(fs, 'readFile', async (...args) => { if (blocked(args[0])) { counts.reads++; throw new Error('raw source read during capture'); } return readFile(...args); });
  t.mock.method(fs, 'readdir', async (...args) => { if (blocked(args[0])) { counts.directories++; throw new Error('raw source enumeration during capture'); } return readdir(...args); });
  const after = await capturePublishedSource(config);
  assert.equal(after.digest, before.digest);
  assert.deepEqual(after.files, before.files);
  assert.deepEqual(counts, { reads: 0, directories: 0 });
});

test('capture never prepares a missing sidecar implicitly', async t => {
  const { config, root } = await fixture(t);
  await publishSource(config, packet(config));
  const active = await readJson(path.join(root, 'active.json'));
  const displayFile = path.join(root, 'versions', active.version, 'display.json');
  await fs.rm(displayFile);
  await assert.rejects(capturePublishedSource(config), { code: 'SOURCE_DISPLAY_REQUIRED' });
  assert.equal(await fs.stat(displayFile).catch(() => null), null);
  await prepareSourceDisplay(config);
  assert.ok((await capturePublishedSource(config)).files.some(file => file.path.endsWith('/display.json')));
});
