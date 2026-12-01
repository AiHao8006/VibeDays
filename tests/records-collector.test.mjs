import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot, atomicJson, hash } from '../core/common.mjs';
import { allocateEndpoint, endpointKey, machineFingerprint, ensureDeviceIdentity } from '../core/records/identity.mjs';
import { validateRecordsSettings } from '../core/records/config.mjs';
import { configureRecordsSettings } from '../app/records-settings.mjs';
import { redactRecordText, truncateRecordText, safeMessage } from '../core/records/privacy.mjs';
import { createBatches, emptyHead, parseBatch, validateRecord } from '../core/records/batches.mjs';
import { collectorOnce, collectorWatch } from '../core/records/collector.mjs';
import { endpointMetadata, validateMetadata, readUploadedRecords } from '../core/records/storage.mjs';
import { retentionFiles } from '../core/records/retention-own.mjs';
import { createGitHubClient } from '../core/records/github-client.mjs';
import { createHash } from 'node:crypto';
import { recordSnapshotCoverage } from '../core/records/coverage.mjs';
import { boundRepository, repositoryFromConfig } from '../core/records/destination.mjs';
import { transportDiagnostics } from '../core/action-diagnostics.mjs';
import { createRecordPrefix, nativeTextHash } from '../core/records/prefix.mjs';

const device = { id: 'a'.repeat(32), label: '合成电脑' };
const localFingerprint = await machineFingerprint();
const endpoint = { endpoint_id: 'd' + 'a'.repeat(32) + '-codex-1', device_id: device.id, device_label: device.label, platform: 'codex', slot: 1, label: '合成电脑_codex_1', writer_id: '01234567-89ab-4cde-8fab-0123456789ab', recordRoot: path.resolve('synthetic-records'), baseline_at: '2026-11-20T00:00:00.000Z', created_at: '2026-11-20T00:00:00.000Z' };
const message = (id = 'native-1', timestamp = '2026-11-21T10:00:00Z', text = '合成用户正文') => ({ id, sessionId: 'session-1', role: 'user', timestamp, text, projectId: 'synthetic-project', projectName: '合成项目' });
const protocol = () => ({ schema_version: 2, epoch: 'epoch-1', maintenance: { active: false, state: 'idle' } });
function fakeClient() {
  const files = new Map([['published/protocol.json', JSON.stringify(protocol())]]), commits = [];
  let revision = 0;
  return { files, commits, loseResponse: false, fail: false, private: true,
    async getRepository() { return { private: this.private, size: 100 }; },
    async getHead() { return { sha: String(revision).padStart(40, '0'), tree: 'tree-' + revision }; },
    async readFile(relative) { return files.get(relative) ?? null; },
    async commitFiles({ base, files: changes }) {
      assert.equal(base.sha, String(revision).padStart(40, '0'));
      if (this.fail) throw Object.assign(new Error('Synthetic network failure'), { code: 'GITHUB_API_FAILED' });
      for (const file of changes) { assert.ok(file.path.startsWith(`records/${endpoint.endpoint_id}/`)); if (file.content === null) files.delete(file.path); else files.set(file.path, file.content); }
      commits.push(changes); revision++;
      if (this.loseResponse) { this.loseResponse = false; throw Object.assign(new Error('Synthetic lost acknowledgement'), { code: 'GITHUB_API_FAILED' }); }
      return this.getHead();
    },
  };
}
async function fixture(t, records = {}) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'record-upload-'));
  t.after(async () => { assert.ok(root.startsWith(parent + path.sep)); await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 }); });
  const config = { workspaceRoot: root, scriptsRoot: path.join(root, 'scripts'), dataRoot: path.join(root, 'data'), records: { enabled: true, repository: 'synthetic/private-diary', endpoints: [{ ...endpoint, recordRoot: path.join(root, 'source') }], ...records } };
  await fs.mkdir(config.scriptsRoot, { recursive: true });
  await atomicJson(path.join(config.scriptsRoot, '.local', 'records', 'device.json'), { schema_version: 1, ...device, machine_fingerprint: localFingerprint, last_slots: {} });
  return { config, root, client: fakeClient() };
}
test('device identity and canonical endpoint bindings are stable without relying on a display name', () => {
  const input = { platform: 'codex', recordRoot: path.resolve('synthetic-history') };
  const first = allocateEndpoint(device, [], input);
  assert.match(first.endpoint_id, /^da{32}-codex-1$/);
  assert.equal(first.label, '合成电脑_codex_1');
  assert.equal(allocateEndpoint(device, [first], input), first);
  assert.equal(allocateEndpoint(device, [first], { ...input, recordRoot: path.resolve('second-history') }).slot, 2);
  if (process.platform === 'win32') assert.equal(endpointKey({ platform: 'codex', recordRoot: 'C:\\Example\\History' }), endpointKey({ platform: 'codex', recordRoot: 'c:\\example\\history' }));
  else assert.notEqual(endpointKey({ platform: 'codex', recordRoot: '/home/Example/History' }), endpointKey({ platform: 'codex', recordRoot: '/home/example/history' }));
  assert.throws(() => validateRecordsSettings({ intervalMs: 1 }), { code: 'RECORDS_SETTINGS_INVALID' });
  assert.throws(() => validateRecordsSettings({ branch: 'another-diary' }), { code: 'RECORDS_BRANCH_INVALID' });
});
test('agent configuration registers explicit endpoints and does not collect or require a model', async t => {
  const f = await fixture(t); const config = { ...f.config }; delete config.records;
  const input = { platform: 'codex', history: 'from-now', recordRoot: path.join(f.root, 'source'), sourceId: 'synthetic-codex' };
  const first = await configureRecordsSettings(config, { enabled: true, repository: 'synthetic/private-diary' }, { registrations: [input], now: new Date('2026-11-20T00:00:00Z') });
  const next = await configureRecordsSettings(config, {}, { registrations: [input] });
  assert.equal(first.settings.endpoints[0].endpoint_id, next.settings.endpoints[0].endpoint_id);
  assert.equal(next.settings.endpoints.length, 1); assert.equal(next.model_called, false); assert.equal(next.restart_required, true);
  // Simulate an independently removed endpoint to retain the slot high-water
  // regression; generated endpoint lists are no longer an editable --set knob.
  const file = path.join(config.scriptsRoot, '.local', 'records-settings.json'), saved = await (await import('../core/common.mjs')).readJson(file);
  await atomicJson(file, { ...saved, records: { ...saved.records, endpoints: [] } });
  const recreated = await configureRecordsSettings(config, {}, { registrations: [input] });
  assert.equal(recreated.settings.endpoints[0].slot, 2);
});

test('machine fingerprints reject copied device configurations without exposing native machine identifiers', async t => {
  const f = await fixture(t);
  const same = await ensureDeviceIdentity(f.config, { fingerprint: localFingerprint, label: 'renamed host' });
  assert.equal(same.id, device.id); assert.equal(same.label, device.label);
  await assert.rejects(ensureDeviceIdentity(f.config, { fingerprint: 'f'.repeat(64) }), { code: 'RECORDS_DEVICE_MISMATCH' });
  const outcome = await collectorOnce(f.config, { client: f.client, fingerprint: 'f'.repeat(64), collect: () => { throw new Error('must not collect'); } });
  assert.equal(outcome.endpoints[0].error, 'RECORDS_DEVICE_MISMATCH'); assert.equal(f.client.commits.length, 0);
  const linux = await machineFingerprint({ platform: 'linux', readFile: async () => '0123456789abcdef0123456789abcdef\n' });
  assert.match(linux, /^[a-f0-9]{64}$/); assert.notEqual(linux, '0123456789abcdef0123456789abcdef');
});

test('a bound main repository cannot be redirected by uploader settings, API options or a conflicting checkout origin', async t => {
  const f = await fixture(t), bound = { ...f.config, dataRemote: 'https://github.com/Owner/Diary.git', records: { repository: 'owner/diary' } };
  assert.equal(boundRepository(bound), 'Owner/Diary'); assert.equal(repositoryFromConfig(bound), 'Owner/Diary');
  assert.throws(() => repositoryFromConfig({ ...bound, records: { repository: 'elsewhere/other' } }), { code: 'RECORDS_REPOSITORY_BINDING_CONFLICT' });
  assert.throws(() => createGitHubClient(bound, { repository: 'elsewhere/other', run: () => { throw new Error('must not call'); } }), { code: 'RECORDS_REPOSITORY_BINDING_CONFLICT' });
  await assert.rejects(configureRecordsSettings({ ...bound, records: undefined }, { repository: 'elsewhere/other' }), { code: 'RECORDS_REPOSITORY_BINDING_CONFLICT' });
  await assert.rejects(fs.stat(path.join(f.config.scriptsRoot, '.local', 'records-settings.json')), { code: 'ENOENT' });
  await fs.mkdir(path.join(f.config.dataRoot, '.git'), { recursive: true }); await fs.writeFile(path.join(f.config.dataRoot, '.git', 'config'), '[remote "origin"]\n url = https://github.com/Other/Diary.git\n');
  assert.throws(() => repositoryFromConfig(bound), { code: 'RECORDS_REPOSITORY_BINDING_CONFLICT' });
  for (const remote of ['https://user:secret@github.com/Owner/Diary.git', 'https://github.com/Owner/Diary.git?token=secret', 'ext::arbitrary-command']) assert.throws(() => boundRepository({ ...f.config, dataRemote: remote }), { code: 'RECORDS_REPOSITORY_INVALID' });
});
test('privacy filtering handles short named passwords, known keys, random tokens and nontext data before UTF-8 head/tail truncation', () => {
  const token = 'aB7Qk2M9vZ4x8L0r6W3t5Y1u';
  const cleaned = redactRecordText(`密码=1234 api_key="tiny" Bearer abcdefghijklmno ${token} sk-abcdefghijklmnopqrstuvwxyz123456\n-----BEGIN PRIVATE KEY-----\nprivate body\n-----END PRIVATE KEY-----`);
  for (const secret of ['1234', 'tiny', token, 'abcdefghijklmno', 'private body']) assert.ok(!cleaned.text.includes(secret));
  assert.ok(cleaned.count >= 6);
  const truncated = truncateRecordText('开头'.repeat(20000) + '结尾'.repeat(20000));
  assert.ok(Buffer.byteLength(truncated.text) <= 65536); assert.ok(!truncated.text.includes('\uFFFD')); assert.ok(truncated.text.startsWith('开头')); assert.ok(truncated.text.endsWith('结尾')); assert.equal(truncated.truncation.original_bytes, 240000);
  const safe = safeMessage({ ...message(), cwd: 'C:\\PRIVATE', title: 'SECRET_TITLE', attachments: ['PRIVATE_IMAGE'] }, endpoint);
  assert.ok(!JSON.stringify(safe).includes('PRIVATE')); assert.ok(!JSON.stringify(safe).includes('SECRET_TITLE'));
  for (const repository of ['synthetic/project', 'github.com/synthetic/project', 'gitlab.example:8443/group/sub/project']) {
    const prepared = safeMessage({ ...message(), repository }, endpoint);
    assert.equal(prepared.project.repository, repository); assert.deepEqual(safeMessage(prepared, endpoint), prepared);
    const batch = createBatches([prepared], endpoint).batches[0]; assert.equal(parseBatch(batch.content, { endpoint, relative: batch.path }).messages[0].project.repository, repository);
  }
  for (const repository of ['https://user:synthetic-secret@github.com/owner/repo', 'github.com/owner/repo?token=synthetic-secret', '../secret', 'C:\\PRIVATE', '/absolute/secret', 'github.com/../repo', 'github.com:99999/group/repo']) assert.equal(safeMessage({ ...message(), repository }, endpoint).project.repository, undefined);
  const native = safeMessage({ ...message(), codex_project_id: '01a126d8-169d-75b1-a19d-d33a83c34bdf' }, endpoint);
  assert.equal(native.project.codex_project_id, '01a126d8-169d-75b1-a19d-d33a83c34bdf'); assert.deepEqual(safeMessage(native, endpoint), native);
  assert.throws(() => safeMessage(native, { ...endpoint, platform: 'cursor' }), { code: 'RECORDS_PROJECT_INVALID' });
  for (const codex_project_id of ['C:\\PRIVATE', '/private/path', '../parent', 'https://private.example/project']) assert.throws(() => safeMessage({ ...message(), codex_project_id }, endpoint), { code: 'RECORDS_PROJECT_INVALID' });
});
test('batches have stable native keys, single diary dates, sequence/hash chains and bounded JSONL files', () => {
  const rows = [safeMessage(message(), endpoint), safeMessage(message('native-2', '2026-11-22T10:00:00Z'), endpoint)];
  const result = createBatches(rows, endpoint);
  assert.equal(result.batches.length, 2); assert.equal(result.head.sequence, 2);
  assert.equal(result.batches[1].manifest.previous_hash, result.batches[0].manifest.hash);
  const parsed = parseBatch(result.batches[0].content, { endpoint, relative: result.batches[0].path });
  assert.equal(parsed.messages[0].native_key, hash(['session-1', 'native-1']));
  assert.throws(() => parseBatch(result.batches[0].content.replace('合成用户正文', '篡改正文'), { endpoint }), { code: 'RECORDS_BATCH_INVALID' });
});

test('native membership evidence survives privacy and batching while old records stay valid and unproven', () => {
  for (const membership_status of ['project', 'projectless', 'unknown']) {
    const safe = safeMessage({ ...message(), membership_status }, endpoint);
    assert.equal(safe.project.membership_status, membership_status);
    assert.deepEqual(safeMessage(safe, endpoint), safe);
    const batch = createBatches([safe], endpoint).batches[0];
    assert.equal(parseBatch(batch.content, { endpoint }).messages[0].project.membership_status, membership_status);
    assert.throws(() => validateRecord({ ...safe, sequence: 1, project: { ...safe.project, membership_status: 'directory_fallback' } }, { endpoint }), { code: 'RECORDS_PROJECT_INVALID' });
  }
  assert.throws(() => safeMessage({ ...message(), membership_status: 'C:\\PRIVATE' }, endpoint), { code: 'RECORDS_PROJECT_INVALID' });
  const legacy = safeMessage(message(), endpoint);
  delete legacy.project.membership_status;
  const { revision, ...material } = legacy; legacy.revision = hash(material);
  const batch = createBatches([legacy], endpoint).batches[0];
  assert.equal(parseBatch(batch.content, { endpoint }).messages[0].project.membership_status, undefined);
});

test('64 KiB truncation stays idempotent at every head and tail placeholder cut with ASCII and multibyte text', () => {
  const maximum = 65536, marker = '\n[TRUNCATED]\n', headBytes = Math.floor((maximum - Buffer.byteLength(marker)) * .75), tailBytes = maximum - Buffer.byteLength(marker) - headBytes;
  const pad = (bytes, multibyte) => multibyte ? '汉'.repeat(Math.floor(bytes / 3)) + '!'.repeat(bytes % 3) : '!'.repeat(bytes);
  const placeholders = [
    { raw: 'password=synthetic-secret', before: 'password=', clean: '[REDACTED]' },
    { raw: 'data:image/png;base64,synthetic', before: '', clean: '[OMITTED_NON_TEXT]' },
    ...['[REDACTED_SECRET]', '[REDACTED_TOKEN]', '[TRUNCATED]'].map(value => ({ raw: value, before: '', clean: value })),
  ];
  for (const multibyte of [false, true]) for (const placeholder of placeholders) for (let cut = 0; cut <= placeholder.clean.length; cut++) for (const boundary of ['head', 'tail']) {
    const text = boundary === 'head'
      ? pad(headBytes - cut - placeholder.before.length - 1, multibyte) + ' ' + placeholder.raw + ' ' + pad(maximum, multibyte)
      : pad(maximum, multibyte) + ' ' + placeholder.raw + ' ' + pad(tailBytes - (placeholder.clean.length - cut) - 1, multibyte);
    const first = safeMessage(message('boundary', undefined, text), endpoint), second = safeMessage(first, endpoint);
    assert.deepEqual(second, first, `${boundary}/${placeholder.clean}/${cut}/${multibyte}`);
    assert.ok(first.text.includes(marker)); assert.ok(!first.text.includes('synthetic-secret')); assert.ok(!first.text.includes('\uFFFD'));
    assert.ok(Buffer.byteLength(first.text) <= maximum); assert.equal(first.truncation.retained_bytes, Buffer.byteLength(first.text));
  }
});

test('a truncated credential marker cannot occupy each future source prefix and starve the next unconfirmed message', async t => {
  for (const offset of [-19, -10]) {
    const f = await fixture(t, { messageBytes: 256, shardBytes: 8192, uploadBytes: 8192, outboxBytes: 16384 });
    const raw = [message('first', undefined, '!'.repeat(182 + offset) + ' password=synthetic-secret ' + '?'.repeat(512)), message('next', undefined, 'The next genuine prompt.')];
    const maximumBytes = Buffer.byteLength(JSON.stringify(safeMessage(raw[0], endpoint, { messageBytes: 256 }))) + 1;
    const collect = async (_config, context) => { const prefix = createRecordPrefix({ ...context, maximumBytes }); for (const row of raw) if (prefix.offer(row) === 'full') break; return { messages: prefix.messages, has_more: prefix.has_more }; };
    const first = await collectorOnce(f.config, { client: f.client, collect }); assert.equal(first.endpoints[0].uploaded, 1); assert.equal(first.pending, true);
    const next = await collectorOnce(f.config, { client: f.client, collect }); assert.equal(next.endpoints[0].uploaded, 1); assert.equal(next.pending, false);
    assert.equal((await collectorOnce(f.config, { client: f.client, collect })).endpoints[0].uploaded, 0);
    const published = [...f.client.files].filter(([relative]) => relative.endsWith('.jsonl')).flatMap(([relative, content]) => parseBatch(content, { endpoint, relative }).messages);
    assert.deepEqual(published.map(row => row.id).sort(), ['first', 'next']);
  }
});
test('collector ignores pre-cutover records and uploads unchanged material once without any full tree or model API', async t => {
  const f = await fixture(t), collect = async () => ({ messages: [message('old', '2026-11-19T10:00:00Z'), message()] });
  const first = await collectorOnce(f.config, { client: f.client, collect });
  assert.equal(first.state, 'completed'); assert.equal(first.model_called, false); assert.equal(first.endpoints[0].uploaded, 1);
  const logged = (await fs.readFile(first.endpoints[0].logs.upload, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(logged.map(row => row.event), ['round-started', 'round-finished']);
  assert.equal(logged[1].uploaded, 1); assert.equal(logged[1].sequence, 1); assert.equal(logged[1].pending, false); assert.equal(logged[1].pid, process.pid);
  const count = f.client.commits.length;
  assert.equal((await collectorOnce(f.config, { client: f.client, collect })).state, 'completed'); assert.equal(f.client.commits.length, count);
  assert.equal(JSON.parse(f.client.files.get(`records/${endpoint.endpoint_id}/head.json`)).sequence, 1);
});

test('only the owning uploader records its actual OS and can add missing OS evidence without uploading chat text', async t => {
  const f = await fixture(t), collect = async () => ({ messages: [] });
  const metadataPath = `records/${endpoint.endpoint_id}/metadata.json`;
  assert.equal((await collectorOnce(f.config, { client: f.client, collect })).endpoints[0].uploaded, 0);
  const first = JSON.parse(f.client.files.get(metadataPath)); assert.equal(first.device_os, process.platform); validateMetadata(first);
  const legacy = { ...first }; delete legacy.device_os; validateMetadata(legacy); f.client.files.set(metadataPath, JSON.stringify(legacy));
  const commits = f.client.commits.length;
  assert.equal((await collectorOnce(f.config, { client: f.client, collect })).endpoints[0].uploaded, 0);
  assert.equal(f.client.commits.length, commits + 1); assert.deepEqual(f.client.commits.at(-1).map(file => file.path), [metadataPath]);
  assert.equal(JSON.parse(f.client.files.get(metadataPath)).device_os, process.platform);
  const repeat = f.client.commits.length; await collectorOnce(f.config, { client: f.client, collect }); assert.equal(f.client.commits.length, repeat);
  assert.throws(() => validateMetadata({ ...first, device_os: 'display-machine' }), { code: 'RECORDS_METADATA_INVALID' });
});

test('shared source bindings use the enrolled original profile writer rather than the new endpoint writer', async t => {
  const f = await fixture(t), enrolled = f.config.records.endpoints[0]; enrolled.sourceId = 'old-codex-profile';
  const profile = path.join(f.config.scriptsRoot, '.local', 'profiles', enrolled.sourceId + '.json');
  await atomicJson(profile, { sourceId: enrolled.sourceId, sourceKind: 'codex', writerId: 'original-writer', codexHome: enrolled.recordRoot });
  const collect = async () => ({ messages: [] }), metadataPath = `records/${endpoint.endpoint_id}/metadata.json`;
  assert.equal((await collectorOnce(f.config, { client: f.client, collect })).state, 'completed');
  const metadata = JSON.parse(f.client.files.get(metadataPath)); assert.deepEqual(metadata.source_binding, { source_id: enrolled.sourceId, writer_id: 'original-writer' }); assert.notEqual(metadata.source_binding.writer_id, enrolled.writer_id); validateMetadata(metadata);
  assert.throws(() => validateMetadata({ ...metadata, source_binding: { source_id: enrolled.sourceId, writer_id: 'original-writer', path: 'private' } }), { code: 'RECORDS_METADATA_INVALID' });
  const commits = f.client.commits.length; await collectorOnce(f.config, { client: f.client, collect }); assert.equal(f.client.commits.length, commits);
  await atomicJson(profile, { sourceId: enrolled.sourceId, sourceKind: 'codex', writerId: 'changed-writer', codexHome: enrolled.recordRoot });
  const conflict = await collectorOnce(f.config, { client: f.client, collect }); assert.equal(conflict.endpoints[0].error, 'RECORDS_SOURCE_BINDING_CONFLICT'); assert.equal(f.client.commits.length, commits);
});

test('an adapter cannot bypass shared redaction by claiming a message is already sanitized', async t => {
  const f = await fixture(t), secret = 'sk-abcdefghijklmnopqrstuvwxyz123456';
  const claimed = { ...safeMessage(message(), endpoint), text: 'password=short ' + secret, privacy_version: 1 };
  await collectorOnce(f.config, { client: f.client, collect: async () => ({ messages: [claimed] }) });
  const uploaded = [...f.client.files].filter(([relative]) => relative.endsWith('.jsonl')).map(([, content]) => content).join('');
  assert.ok(!uploaded.includes(secret)); assert.ok(!uploaded.includes('password=short')); assert.ok(uploaded.includes('[REDACTED]'));
});
test('a lost GitHub acknowledgement is reconciled by the exact remote head and does not duplicate a message', async t => {
  const f = await fixture(t), collect = async () => ({ messages: [message()] }); f.client.loseResponse = true;
  assert.equal((await collectorOnce(f.config, { client: f.client, collect })).pending, true);
  assert.equal((await collectorOnce(f.config, { client: f.client, collect })).state, 'completed');
  assert.equal(f.client.commits.length, 1);
});
test('a competing branch commit is reread with the durable queue and uploads each native message once', async t => {
  const f = await fixture(t), commit = f.client.commitFiles.bind(f.client);
  let attempts = 0;
  f.client.commitFiles = async request => {
    if (++attempts === 1) {
      await commit({ base: request.base, files: [] }); // Another device advanced the branch.
      throw Object.assign(new Error('Synthetic competing commit'), { code: 'RECORDS_REMOTE_CONFLICT' });
    }
    return commit(request);
  };
  const collect = async () => ({ messages: [message()] });
  const outcome = await collectorOnce(f.config, { client: f.client, collect });
  assert.equal(outcome.state, 'completed'); assert.equal(outcome.endpoints[0].uploaded, 1);
  assert.equal(attempts, 2);
  const batches = [...f.client.files].filter(([relative]) => relative.endsWith('.jsonl')).flatMap(([relative, content]) => parseBatch(content, { endpoint, relative }).messages);
  assert.equal(batches.length, 1); assert.equal(batches[0].sequence, 1);
  assert.equal((await collectorOnce(f.config, { client: f.client, collect })).endpoints[0].uploaded, 0);
});

test('branch-race recovery counts uploads accepted before and after the retry across multiple commits', async t => {
  const f = await fixture(t, { messageBytes: 256, shardBytes: 8192, uploadBytes: 16384, outboxBytes: 65536 });
  const commit = f.client.commitFiles.bind(f.client); let attempts = 0;
  f.client.commitFiles = async request => {
    if (++attempts === 2) {
      await commit({ base: request.base, files: [] });
      throw Object.assign(new Error('Synthetic race after first accepted shard'), { code: 'RECORDS_REMOTE_CONFLICT' });
    }
    return commit(request);
  };
  const outcome = await collectorOnce(f.config, { client: f.client, collect: async () => ({ messages: Array.from({ length: 20 }, (_, i) => message('n' + i, undefined, '正文'.repeat(50))) }) });
  assert.equal(outcome.state, 'completed'); assert.equal(outcome.endpoints[0].uploaded, 20);
  const published = [...f.client.files].filter(([relative]) => relative.endsWith('.jsonl')).flatMap(([relative, content]) => parseBatch(content, { endpoint, relative }).messages);
  assert.equal(published.length, 20); assert.equal(new Set(published.map(row => row.native_key)).size, 20);
  assert.ok(attempts >= 3);
});

test('repeated branch races stop at three attempts and preserve the pending queue for recovery', async t => {
  const f = await fixture(t); let attempts = 0;
  f.client.commitFiles = async () => { attempts++; throw Object.assign(new Error('Synthetic repeated race'), { code: 'RECORDS_REMOTE_CONFLICT' }); };
  const outcome = await collectorOnce(f.config, { client: f.client, collect: async () => ({ messages: [message()] }) });
  assert.equal(outcome.state, 'conflict'); assert.equal(attempts, 3);
  const file = path.join(f.config.scriptsRoot, '.local', 'records', 'endpoints', endpoint.endpoint_id, 'checkpoint.json');
  const checkpoint = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(checkpoint.pending.length, 1); assert.equal(checkpoint.confirmed_head.sequence, 0);
  assert.equal(f.client.commits.length, 0);
});

test('another writer or an independently changed endpoint head is never overwritten by branch-race retries', async t => {
  for (const writerConflict of [true, false]) {
    const f = await fixture(t), collect = async () => ({ messages: [message()] });
    await collectorOnce(f.config, { client: f.client, collect });
    const prefix = `records/${endpoint.endpoint_id}/`, relative = prefix + (writerConflict ? 'metadata.json' : 'head.json');
    const original = JSON.parse(f.client.files.get(relative));
    f.client.files.set(relative, JSON.stringify(writerConflict ? { ...original, writer_id: '11111111-1111-4111-8111-111111111111' } : { ...original, sequence: original.sequence + 1, hash: 'f'.repeat(64) }));
    const commits = f.client.commits.length;
    const result = await collectorOnce(f.config, { client: f.client, collect: () => assert.fail('conflicting source must not be scanned') });
    assert.equal(result.state, 'conflict'); assert.equal(result.pending, true);
    assert.equal(result.endpoints[0].error, writerConflict ? 'RECORDS_WRITER_CONFLICT' : 'RECORDS_REMOTE_CONFLICT');
    assert.equal(f.client.commits.length, commits);
  }
});

test('a read-only repository is rejected before a no-new-input scan can claim success', async t => {
  const f = await fixture(t);
  f.client.getRepository = async () => ({ private: true, size: 100, permissions: { push: false } });
  const outcome = await collectorOnce(f.config, { client: f.client, collect: () => assert.fail('read-only access must fail before collection') });
  assert.equal(outcome.pending, true); assert.equal(outcome.endpoints[0].error, 'RECORDS_REPOSITORY_READ_ONLY');
  assert.equal(f.client.commits.length, 0);
});

test('message revisions keep native identity, describe their superseded revision, and settle after retry', async t => {
  const f = await fixture(t); let text = '第一版'; const collect = async () => ({ messages: [message('native-1', undefined, text)] });
  await collectorOnce(f.config, { client: f.client, collect }); text = '修订后的正文';
  await collectorOnce(f.config, { client: f.client, collect });
  const batches = [...f.client.files].filter(([relative]) => relative.endsWith('.jsonl')).map(([relative, content]) => parseBatch(content, { endpoint, relative }));
  assert.equal(batches.length, 2); assert.equal(batches[1].messages[0].native_key, batches[0].messages[0].native_key); assert.equal(batches[1].messages[0].supersedes_revision, batches[0].messages[0].revision);
  const count = f.client.commits.length;
  await collectorOnce(f.config, { client: f.client, collect }); assert.equal(f.client.commits.length, count);
});

test('full-content source acknowledgements retain project-only edits and bootstrap old digest fields once without repeated publication', async t => {
  const f = await fixture(t); let current = message(), previousRevision;
  const collect = async (_config, context) => { const prefix = createRecordPrefix(context); prefix.offer(current); return { messages: prefix.messages, has_more: prefix.has_more }; };
  const upload = async () => (await collectorOnce(f.config, { client: f.client, collect })).endpoints[0].uploaded;
  assert.equal(await upload(), 1); assert.equal(await upload(), 0);
  for (const patch of [{ projectName: 'Renamed native project' }, { projectId: 'moved-native-project' }, { repository: 'github.com/synthetic/engineering' }, { codex_project_id: '01a126d8-169d-75b1-a19d-d33a83c34bdf' }]) {
    current = { ...current, ...patch };
    assert.equal(await upload(), 1); assert.equal(await upload(), 0);
  }
  const published = [...f.client.files].filter(([relative]) => relative.endsWith('.jsonl')).flatMap(([relative, content]) => parseBatch(content, { endpoint, relative }).messages).sort((a, b) => a.sequence - b.sequence);
  assert.equal(published.length, 5); assert.equal(new Set(published.map(row => row.native_key)).size, 1); assert.equal(new Set(published.map(row => row.text)).size, 1);
  for (const row of published) { if (previousRevision) assert.equal(row.supersedes_revision, previousRevision); previousRevision = row.revision; }
  assert.equal(published.at(-1).project.repository, 'github.com/synthetic/engineering');
  const checkpoint = path.join(f.config.scriptsRoot, '.local', 'records', 'endpoints', endpoint.endpoint_id, 'checkpoint.json'), saved = JSON.parse(await fs.readFile(checkpoint, 'utf8'));
  const known = saved.seen[published[0].native_key]; delete known.content_revision; assert.equal(known.native_text_hash, nativeTextHash(published.at(-1))); await atomicJson(checkpoint, saved);
  // A lineage-bearing old revision cannot prove full equality, so it is
  // conservatively re-attested once rather than trusting its text-only digest.
  assert.equal(await upload(), 1); assert.equal(await upload(), 0);
});
test('network failure, bounded outbox, public destinations and repository maintenance preserve retryable checkpoints', async t => {
  const f = await fixture(t); f.client.fail = true;
  assert.equal((await collectorOnce(f.config, { client: f.client, collect: async () => ({ messages: [message()] }) })).state, 'pending');
  f.client.fail = false; assert.equal((await collectorOnce(f.config, { client: f.client, collect: async () => ({ messages: [message()] }) })).state, 'completed');
  f.client.private = false; assert.equal((await collectorOnce(f.config, { client: f.client })).endpoints[0].error, 'RECORDS_PRIVATE_REPOSITORY_REQUIRED');
  f.client.private = true; f.client.files.set('published/protocol.json', JSON.stringify({ ...protocol(), maintenance: { active: true, state: 'running' } }));
  const paused = await collectorOnce(f.config, { client: f.client, collect: () => { throw new Error('must not collect'); } }); assert.equal(paused.endpoints[0].state, 'paused');
  const small = await fixture(t, { messageBytes: 256, shardBytes: 8192, uploadBytes: 16384, outboxBytes: 16384 });
  const full = await collectorOnce(small.config, { client: small.client, collect: async () => ({ messages: Array.from({ length: 100 }, (_, i) => message('native-' + i, undefined, '合成正文'.repeat(100))) }) });
  assert.equal(full.endpoints[0].state, 'pending'); assert.ok(full.endpoints[0].uploaded > 0); assert.ok(small.client.commits.length > 0);
});

test('uploader endpoint failures retain safe transport metadata without the original process material', async t => {
  const f = await fixture(t), canary = 'PRIVATE_UPLOADER_PROCESS_CANARY';
  const fields = { http_status: null, failure_kind: 'connection', request_method: 'GET', request_class: 'blob', request_attempt: 3, exit_code: 1, stdout_bytes: 0, stderr_bytes: 113 };
  f.client.getRepository = async () => { throw Object.assign(new Error('Fixed transport failure.'), { code: 'GITHUB_API_FAILED', ...fields, stderr: canary, args: [canary], cause: { token: canary } }); };
  const result = await collectorOnce(f.config, { client: f.client });
  assert.equal(result.pending, true); assert.equal(result.endpoints[0].error, 'GITHUB_API_FAILED');
  assert.deepEqual(transportDiagnostics(result.endpoints[0]), fields); assert.ok(!JSON.stringify(result).includes(canary));
});

test('known repository size and the next candidate stop uploads even when the main capacity marker is stale normal', async t => {
  const full = await fixture(t); full.client.getRepository = async () => ({ private: true, size: 1048576 });
  const stopped = await collectorOnce(full.config, { client: full.client, collect: () => { throw new Error('must not collect'); } });
  assert.equal(stopped.endpoints[0].state, 'capacity_exceeded'); assert.equal(full.client.commits.length, 0);
  const small = await fixture(t);
  small.client.files.set('published/protocol.json', JSON.stringify({ ...protocol(), capacity: { state: 'normal' }, retention: { budget_bytes: 120 * 1024 } }));
  const candidate = await collectorOnce(small.config, { client: small.client, collect: async () => ({ messages: [message('big', undefined, '合成正文'.repeat(12000))] }) });
  assert.equal(candidate.endpoints[0].error, 'RECORDS_STORAGE_LIMIT'); assert.equal(small.client.commits.length, 0);
});
test('epoch changes resume automatically when the same writer/hash chain survives maintenance', async t => {
  const f = await fixture(t), collect = async () => ({ messages: [message()] });
  await collectorOnce(f.config, { client: f.client, collect });
  f.client.files.set('published/protocol.json', JSON.stringify({ ...protocol(), epoch: 'epoch-2' }));
  assert.equal((await collectorOnce(f.config, { client: f.client, collect })).state, 'completed');
  assert.equal(f.client.commits.length, 1);
});

test('deferred-answer coverage is metadata-only, baseline-scoped, persisted without new accepted text and stable on repeat', async t => {
  const f = await fixture(t); let deferred = [];
  const collect = async () => ({ messages: [message()], deferred_records: deferred, coverage: { status: deferred.length ? 'partial' : 'complete' } });
  await collectorOnce(f.config, { client: f.client, collect });
  deferred = [{ id: 'PRIVATE_DEFERRED_ID', timestamp: '2026-11-21T11:00:00Z', reason: 'final_state_unknown', text: 'PRIVATE_BODY' }, { id: 'BEFORE_CUTOVER', timestamp: '2026-11-19T00:00:00Z', reason: 'final_state_unknown' }];
  await collectorOnce(f.config, { client: f.client, collect });
  assert.equal(f.client.commits.length, 2); assert.deepEqual(f.client.commits[1].map(file => file.path), [`records/${endpoint.endpoint_id}/metadata.json`]);
  const text = f.client.files.get(`records/${endpoint.endpoint_id}/metadata.json`), metadata = JSON.parse(text);
  assert.equal(metadata.coverage.days['2026-11-21'].deferred_assistant_records, 1); assert.equal(metadata.coverage.days['2026-11-19'], undefined); assert.ok(!text.includes('PRIVATE')); assert.ok(!text.includes('BEFORE_CUTOVER'));
  await collectorOnce(f.config, { client: f.client, collect }); assert.equal(f.client.commits.length, 2);
  for (const [relative, content] of f.client.files) { const file = path.join(f.config.dataRoot, relative); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, content); }
  assert.equal((await readUploadedRecords(f.config)).sources[0].days[0].coverage.status, 'partial');
  deferred = []; await collectorOnce(f.config, { client: f.client, collect });
  assert.equal(f.client.commits.length, 3); assert.deepEqual(JSON.parse(f.client.files.get(`records/${endpoint.endpoint_id}/metadata.json`)).coverage.days, {});
  const many = recordSnapshotCoverage({ deferred_records: Array.from({ length: 200 }, (_, index) => ({ id: 'd' + index, timestamp: new Date(Date.UTC(2027, 0, 1 + index)).toISOString(), reason: 'unfinished' })) }, endpoint.baseline_at);
  assert.equal(Object.keys(many.days).length, 180); assert.equal(many.overflow_days, 20); assert.equal(many.source.status, 'partial'); assert.ok(Buffer.byteLength(JSON.stringify(many)) < 65536);
});

test('collector configuration compares disk settings under its lock and preserves unrelated concurrent choices', async t => {
  const f = await fixture(t), config = { ...f.config, records: undefined }; let checked = 0;
  await configureRecordsSettings(config, { intervalMs: 120000 });
  await assert.rejects(configureRecordsSettings({ ...config, records: { intervalMs: 3600000 } }, { intervalMs: 180000 }, { expected: { intervalMs: 3600000 }, assertContext() { checked++; } }), { code: 'RECORDS_SETTINGS_CONFLICT' });
  assert.equal(checked, 1);
  const result = await configureRecordsSettings(config, { intervalMs: 120000 }, { expected: { intervalMs: 3600000 } });
  assert.equal(result.settings.intervalMs, 120000);
});

test('the queue limit applies to all endpoint checkpoints on this device rather than separately per endpoint', async t => {
  const f = await fixture(t, { messageBytes: 256, shardBytes: 8192, uploadBytes: 16384, outboxBytes: 16384 });
  const other = path.join(f.config.scriptsRoot, '.local', 'records', 'endpoints', 'older-endpoint', 'checkpoint.json');
  await atomicJson(other, { synthetic: 'x'.repeat(15500) });
  const collect = async () => ({ messages: [message()] });
  const result = await collectorOnce(f.config, { client: f.client, collect });
  assert.equal(result.endpoints[0].state, 'capacity_exceeded'); assert.equal(result.endpoints[0].error, 'RECORDS_OUTBOX_FULL'); assert.equal(f.client.commits.length, 0);
  await assert.rejects(fs.stat(path.join(path.dirname(other), '..', endpoint.endpoint_id, 'checkpoint.json')), { code: 'ENOENT' });
  await fs.unlink(other);
  const resumed = await collectorOnce(f.config, { client: f.client, collect });
  assert.equal(resumed.endpoints[0].uploaded, 1); assert.equal(resumed.state, 'completed');
});

test('escaped pending JSON is prefix-packed against the actual shared budget and resumes after an offline retry', async t => {
  const f = await fixture(t, { messageBytes: 256, shardBytes: 8192, uploadBytes: 16384, outboxBytes: 16384 });
  const other = path.join(f.config.scriptsRoot, '.local', 'records', 'endpoints', 'older-endpoint', 'checkpoint.json');
  await atomicJson(other, { synthetic: 'x'.repeat(4096) });
  const records = Array.from({ length: 20 }, (_, index) => message('escaped-' + index, undefined, ('"\\\n合成').repeat(100)));
  const original = hash(records), collect = async () => ({ messages: records });
  f.client.fail = true;
  assert.equal((await collectorOnce(f.config, { client: f.client, collect })).pending, true);
  const checkpoint = path.join(f.config.scriptsRoot, '.local', 'records', 'endpoints', endpoint.endpoint_id, 'checkpoint.json');
  const pending = JSON.parse(await fs.readFile(checkpoint, 'utf8'));
  assert.ok(pending.pending.length > 0); assert.ok(Object.keys(pending.seen).length < records.length);
  assert.ok((await fs.stat(checkpoint)).size + (await fs.stat(other)).size <= 16384);
  f.client.fail = false;
  let result;
  for (let attempt = 0; attempt < 30; attempt++) {
    result = await collectorOnce(f.config, { client: f.client, collect });
    assert.ok((await fs.stat(checkpoint)).size + (await fs.stat(other)).size <= 16384);
    if (!result.pending) break;
    assert.ok(result.endpoints[0].uploaded > 0);
  }
  assert.equal(result.state, 'completed'); assert.equal(hash(records), original);
  const published = [...f.client.files].filter(([relative]) => relative.endsWith('.jsonl')).flatMap(([relative, content]) => parseBatch(content, { endpoint, relative }).messages);
  assert.equal(published.length, records.length); assert.equal(new Set(published.map(row => row.native_key)).size, records.length);
});
test('readers accept exact consumed deletion proofs for non-prefix gaps and reject an unproved missing batch', async t => {
  const f = await fixture(t);
  const first = createBatches([safeMessage(message('n1', '2026-11-21T10:00:00Z'), endpoint)], endpoint);
  const second = createBatches([safeMessage(message('n2', '2026-11-22T10:00:00Z'), endpoint)], endpoint, first.head);
  const third = createBatches([safeMessage(message('n3', '2026-11-21T11:00:00Z'), endpoint)], endpoint, second.head);
  const write = async (relative, content) => { const file = path.join(f.config.dataRoot, relative); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, content); };
  await write(`records/${endpoint.endpoint_id}/metadata.json`, JSON.stringify(endpointMetadata(endpoint)));
  await write(`records/${endpoint.endpoint_id}/head.json`, JSON.stringify(third.head));
  for (const batch of [...first.batches, ...third.batches]) await write(batch.path, batch.content);
  await assert.rejects(readUploadedRecords(f.config), { code: 'RECORDS_CHAIN_INVALID' });
  const middle = second.batches[0];
  await write(`published/consumption/${endpoint.endpoint_id}.json`, JSON.stringify({ schema_version: 1, endpoint_id: endpoint.endpoint_id, writer_id: endpoint.writer_id, batches: [{ ...middle.manifest, path: middle.path }] }));
  const read = await readUploadedRecords(f.config); assert.equal(read.sources[0].days.length, 1); assert.equal(read.sources[0].days[0].messages.length, 2);
});
test('retention requires exact main-process authorization and retains the newest configured record days', async () => {
  const client = fakeClient(), created = createBatches([safeMessage(message('n1', '2026-11-21T10:00:00Z'), endpoint), safeMessage(message('n2', '2026-11-22T10:00:00Z'), endpoint)], endpoint);
  const proofs = created.batches.map(batch => ({ ...batch.manifest, path: batch.path }));
  for (const batch of created.batches) client.files.set(batch.path, batch.content);
  client.files.set(`published/consumption/${endpoint.endpoint_id}.json`, JSON.stringify({ schema_version: 1, endpoint_id: endpoint.endpoint_id, writer_id: endpoint.writer_id, batches: proofs }));
  assert.deepEqual(await retentionFiles(client, endpoint, await client.getHead(), { retainedDays: 1 }), []);
  client.files.set(`published/retention/${endpoint.endpoint_id}.json`, JSON.stringify({ schema_version: 1, endpoint_id: endpoint.endpoint_id, writer_id: endpoint.writer_id, deletions: proofs }));
  assert.deepEqual(await retentionFiles(client, endpoint, await client.getHead(), { retainedDays: 1 }), [{ path: created.batches[0].path, content: null }]);
});
test('GitHub API commits enforce path ownership and non-forced ref updates without cloning or per-file blob calls', async () => {
  const calls = [], run = async (args, input) => { calls.push({ args, input }); const route = args[args.indexOf('--method') + 2]; if (route.includes('git/ref/')) return { object: { sha: 'a'.repeat(40) } }; if (route.endsWith('git/trees')) return { sha: 'tree' }; if (route.endsWith('git/commits')) return { sha: 'b'.repeat(40) }; return {}; };
  const client = createGitHubClient({ scriptsRoot, records: { repository: 'synthetic/private' } }, { run, allowedPaths: [`records/${endpoint.endpoint_id}/`] });
  await assert.rejects(client.commitFiles({ base: { sha: 'a'.repeat(40), tree: 'tree0' }, files: [{ path: 'published/evil.json', content: '{}' }] }), { code: 'RECORDS_WRITE_SCOPE' });
  await client.commitFiles({ base: { sha: 'a'.repeat(40), tree: 'tree0' }, files: [{ path: `records/${endpoint.endpoint_id}/head.json`, content: '{}' }] });
  assert.equal(calls.at(-1).input.force, false); assert.ok(!calls.some(call => call.args.join(' ').includes('git/blobs'))); assert.equal(calls.find(call => call.args.includes('--input') && call.input.tree)?.input.tree[0].content, '{}');
});

test('GitHub repository metadata uses its canonical endpoint without a trailing slash', async () => {
  const calls = [], run = async args => { calls.push(args); return { private: true, size: 42 }; };
  const client = createGitHubClient({ scriptsRoot, records: { repository: 'synthetic/private' } }, { run });
  assert.equal((await client.getRepository()).private, true);
  assert.equal(calls[0][calls[0].indexOf('--method') + 2], 'repos/synthetic/private');
});
test('watcher requires cancellation ownership and stops without starting another cycle after abort', async t => {
  const f = await fixture(t, { enabled: false }), controller = new AbortController(); let cycles = 0;
  const watched = await collectorWatch(f.config, { signal: controller.signal, onResult() { cycles++; controller.abort(); } });
  assert.equal(watched.state, 'stopped'); assert.equal(cycles, 1);
});

test('watcher exits when cancellation arrives while reloading settings before its interval', { timeout: 5000 }, async t => {
  const f = await fixture(t, { enabled: false }), controller = new AbortController();
  const settings = f.config.records;
  let reads = 0, cycles = 0;
  Object.defineProperty(f.config, 'records', { get() { if (++reads === 3) controller.abort(); return settings; } });
  const watched = await collectorWatch(f.config, { signal: controller.signal, onResult() { cycles++; } });
  assert.equal(watched.state, 'stopped'); assert.equal(cycles, 1); assert.equal(reads, 3);
});

test('compacted deletion bridges require a resolved-prefix receipt and preserve the exact chain endpoints', async t => {
  const f = await fixture(t), first = createBatches([safeMessage(message('n1'), endpoint)], endpoint), second = createBatches([safeMessage(message('n2'), endpoint)], endpoint, first.head);
  const base = path.join(f.config.dataRoot, 'records', endpoint.endpoint_id); await fs.mkdir(base, { recursive: true });
  await atomicJson(path.join(base, 'metadata.json'), endpointMetadata(endpoint)); await atomicJson(path.join(base, 'head.json'), second.head);
  const bridge = { first_sequence: 1, last_sequence: 2, first_batch_sequence: 1, batch_sequence: 2, previous_hash: first.batches[0].manifest.previous_hash, hash: second.head.hash, reason: 'capacity_unprocessed' };
  await atomicJson(path.join(f.config.dataRoot, 'published', 'retention', endpoint.endpoint_id + '.json'), { schema_version: 1, endpoint_id: endpoint.endpoint_id, writer_id: endpoint.writer_id, bridges: [bridge], deleted: [] });
  await assert.rejects(readUploadedRecords(f.config), { code: 'RECORDS_PROOF_INVALID' });
  await atomicJson(path.join(f.config.dataRoot, 'published', 'consumption', endpoint.endpoint_id + '.json'), { schema_version: 1, endpoint_id: endpoint.endpoint_id, writer_id: endpoint.writer_id, consumed_through_sequence: 0, resolved_through_sequence: 2, resolved_head_hash: second.head.hash, batches: [] });
  const read = await readUploadedRecords(f.config); assert.equal(read.sources[0].days.length, 0); assert.equal(read.sources[0].dispositions[0].reason, 'capacity_unprocessed');
});
test('atomic GitHub commits reuse tree-known blob identities instead of retransmitting large unchanged bodies', async () => {
  const content = 'x'.repeat(9 * 1024 * 1024), sha = createHash('sha1').update(`blob ${Buffer.byteLength(content)}\0`).update(content).digest('hex');
  const calls = [], run = async (args, input) => { const route = args[args.indexOf('--method') + 2]; calls.push({ route, input }); if (route.includes('git/ref/')) return { object: { sha: 'a'.repeat(40) } }; if (route.includes('git/trees/tree0')) return { truncated: false, tree: [{ type: 'blob', path: 'published/old.json', sha }] }; if (route.endsWith('git/trees')) return { sha: 'tree1' }; if (route.endsWith('git/commits')) return { sha: 'b'.repeat(40) }; return {}; };
  const client = createGitHubClient({ scriptsRoot, records: { repository: 'synthetic/private' } }, { run, allowedPaths: ['published/'] });
  await client.readTree('tree0');
  await client.commitFiles({ base: { sha: 'a'.repeat(40), tree: 'tree0' }, files: [{ path: 'published/new.json', content }] });
  const tree = calls.find(call => call.route.endsWith('git/trees') && call.input); assert.equal(tree.input.tree[0].sha, sha); assert.equal(tree.input.tree[0].content, undefined);
});

test('a maximum-sized raw text shard can be read through its own Git blob when Contents omits base64', async () => {
  const content = 'x'.repeat(1048576), sha = createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
  const calls = [], run = async args => { const route = args[args.indexOf('--method') + 2]; calls.push(route); return route.includes('contents/') ? { type: 'file', size: content.length, encoding: 'none', sha } : { size: content.length, encoding: 'base64', content: Buffer.from(content).toString('base64') }; };
  const client = createGitHubClient({ scriptsRoot, records: { repository: 'synthetic/private' } }, { run });
  assert.equal(await client.readFile(`records/${endpoint.endpoint_id}/batches/2026-11-21/example.jsonl`, 'a'.repeat(40)), content);
  assert.equal(calls.length, 2); assert.ok(calls[1].includes('git/blobs/'));
});
