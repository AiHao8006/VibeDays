import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicJson, readJson, hash, scriptsRoot, loadConfig } from '../core/common.mjs';
import { runRecordsOnboardingCommand, inspectRecordsOnboarding, checkoutMainRepository } from '../app/records-onboarding.mjs';
import { startSkill } from '../app/skill-start.mjs';
import { configureRecordsSettings, readRecordsSettings } from '../app/records-settings.mjs';
import { updateDesktopSettings } from '../app/desktop-settings.mjs';

const remote = 'https://github.com/synthetic-records-setup/diary.git';
const now = new Date('2026-11-22T03:00:00Z');
async function fixture(t) {
  const directory = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(directory, { recursive: true });
  const root = await fs.mkdtemp(path.join(directory, 'records-onboarding-'));
  const roots = { workspaceRoot: root, scriptsRoot: path.join(root, 'Scripts') };
  await fs.mkdir(roots.scriptsRoot);
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const calls = [], control = { pending: 0, uploadPending: false, complete: true, readable: true, failRepository: false };
  const diaryId = crypto.randomUUID();
  const dependencies = {
    roots, now, userHome: path.join(root, 'synthetic-user'),
    inspectRepository: async () => { calls.push('inspect'); return { remote, type: 'records', diary_id: diaryId, private: true, writable: true }; },
    initializeRepository: async () => { calls.push('repository'); if (control.failRepository) throw Object.assign(new Error('Synthetic authentication failure'), { code: 'GITHUB_AUTH_REQUIRED' }); return { remote, type: 'aidiary', diary_id: diaryId, head: 'a'.repeat(40) }; },
    createRepository: async () => { calls.push('create'); return { remote, diary_id: diaryId }; },
    checkout: async config => { calls.push('checkout'); await fs.mkdir(config.dataRoot, { recursive: true }); },
    bootstrap: async config => { calls.push('protocol'); await atomicJson(path.join(config.dataRoot, 'published', 'protocol.json'), { schema_version: 2, application: 'vibedays', epoch: 1, diary_id: diaryId }); return { diary_id: diaryId }; },
    configureCollector: async (_config, patch, { registrations, now, historyScope }) => { calls.push({ collector: patch, registrations, now, historyScope }); return { state: 'configured' }; },
    registerSkill: async () => ({ registered: true, scope: 'project', simulated: true }),
    sync: async (_config, options) => { calls.push(options.pullOnly ? 'pull' : 'sync'); return { state: 'synced', pending: false, revision: 'b'.repeat(40) }; },
    collectorOnce: async () => { calls.push('collector'); return { state: control.uploadPending ? 'pending' : 'completed', pending: control.uploadPending, endpoints: [] }; },
    pendingBatches: async () => control.pending,
    refresh: async () => { calls.push('refresh'); return { pending: !control.complete, integration: { version: 'verified-synthetic' } }; },
    status: async () => ({ data_action: { state: control.complete ? 'completed' : 'pending' }, sync: { state: 'synced', pending: !control.complete, revision: 'c'.repeat(40) }, integration: { usable: control.complete } }),
    verify: async () => control.readable,
    loadConfig: async () => {
      const localRoot = path.join(roots.scriptsRoot, '.local'), saved = await readJson(path.join(localRoot, 'config.json'));
      return { ...roots, ...saved, localRoot, runtimeRoot: localRoot, dataRoot: path.join(root, saved.dataDirectory), timezone: 'Asia/Shanghai', dayBoundaryHour: 4, desktopProcessing: { configured: Boolean(saved.processing), autonomous: saved.processing?.backend !== 'agent-session' }, grokExternalResultsDir: path.join(localRoot, 'agent-session') };
    },
  };
  return { root, roots, calls, control, dependencies, file: path.join(roots.scriptsRoot, '.local', 'config.json'), // Existing workflow fixtures explicitly retain their legacy from-now intent.
    run: async args => {
      const enrolled = await readJson(path.join(roots.scriptsRoot, '.local', 'onboarding', 'state.json'));
      return runRecordsOnboardingCommand(['create', 'join'].includes(args[0]) && !enrolled ? [...args,
        ...(!args.includes('--backend') ? ['--backend', 'none'] : []),
        ...(!args.includes('--upload-local') ? ['--upload-local', 'yes'] : []),
        ...(!args.includes('--history') && !args.includes('no') ? ['--history', 'from-now'] : [])] : args, dependencies);
    } };
}

test('fresh setup requests a record kind without creating a default Codex binding', async t => {
  const f = await fixture(t);
  const inspection = await f.run(['inspect']);
  assert.equal(inspection.kind, null);
  assert.deepEqual(inspection.required_choices, ['kind', 'repository', 'processing', 'upload_local']);
  for (const action of ['create', 'join']) {
    const result = await f.run([action, '--remote', remote, '--backend', 'codex-cli']);
    assert.equal(result.state, 'action_required');
    assert.deepEqual(result.required_choices, ['kind']);
    assert.equal(result.model_called, false);
  }
  assert.equal(f.calls.length, 0);
  await assert.rejects(fs.access(path.join(f.roots.scriptsRoot, '.local')), { code: 'ENOENT' });
});

test('fresh main setup waits for the submitted upload range and fixes it across retries', async t => {
  const f = await fixture(t);
  await assert.rejects(runRecordsOnboardingCommand(['resume', '--kind', 'cursor', '--remote', remote], f.dependencies), { code: 'ONBOARDING_NOT_CONFIGURED' });
  assert.equal(await fs.stat(path.join(f.roots.scriptsRoot, '.local')).catch(() => null), null);
  const waiting = await runRecordsOnboardingCommand(['join', '--kind', 'cursor', '--remote', remote, '--backend', 'codex-cli', '--upload-local', 'yes'], f.dependencies);
  assert.equal(waiting.state, 'action_required'); assert.deepEqual(waiting.required_choices, ['history']);
  assert.deepEqual(waiting.history_choices.map(choice => choice.value), ['7d', '30d', 'all']);
  assert.equal(f.calls.length, 0); assert.equal(await fs.stat(path.join(f.roots.scriptsRoot, '.local')).catch(() => null), null);
  await f.run(['join', '--kind', 'cursor', '--remote', remote, '--history', '7d', '--no-open']);
  const saved = await readJson(f.file);
  assert.equal(saved.historyScope.mode, '7d'); assert.equal(saved.historyScope.startAt, '2026-11-15T03:00:00.000Z');
  assert.deepEqual(f.calls.find(call => call.collector).historyScope, saved.historyScope);
  f.dependencies.now = new Date('2026-12-20T03:00:00Z');
  await runRecordsOnboardingCommand(['join', '--remote', remote, '--no-open'], f.dependencies);
  assert.deepEqual((await readJson(f.file)).historyScope, saved.historyScope);
});

test('fresh organizer requires processor and local-upload answers before any repository work', async t => {
  const f = await fixture(t), args = ['create', '--kind', 'codex', '--owner', 'synthetic-records-setup', '--repository-name', 'diary'];
  const processor = await runRecordsOnboardingCommand(args, f.dependencies);
  assert.deepEqual(processor.required_choices, ['processing']);
  const local = await runRecordsOnboardingCommand([...args, '--backend', 'codex-cli'], f.dependencies);
  assert.deepEqual(local.required_choices, ['upload_local']);
  assert.equal(f.calls.length, 0);
  assert.equal(await fs.stat(path.join(f.roots.scriptsRoot, '.local')).catch(() => null), null);
});

test('an empty App launch template does not answer the processor question or erase an interrupted choice', async t => {
  const f = await fixture(t);
  const desktopFile = path.join(f.roots.scriptsRoot, '.local', 'desktop-settings.json');
  await atomicJson(desktopFile, { schemaVersion: 1, processing: null, browser: 'system', autoSyncOnOpen: true });
  assert.ok((await f.run(['inspect', '--kind', 'codex'])).required_choices.includes('processing'));
  f.control.failRepository = true;
  const pending = await f.run(['join', '--kind', 'codex', '--remote', remote, '--backend', 'codex-cli', '--upload-local', 'no']);
  assert.equal(pending.error, 'GITHUB_AUTH_REQUIRED');
  f.control.failRepository = false;
  const retry = await f.run(['join']);
  assert.equal(retry.state, 'configured'); assert.equal(retry.processing.backend, 'codex-cli');
  assert.equal((await readJson(f.file)).processing.backend, 'codex-cli');
  assert.equal((await loadConfig({ roots: f.roots })).desktopProcessing.configured, true);
});

test('an API credential failure after profile creation preserves the chosen processor on a plain retry', async t => {
  const f = await fixture(t);
  await atomicJson(path.join(f.roots.scriptsRoot, '.local', 'desktop-settings.json'), { schemaVersion: 1, processing: null, browser: 'system', autoSyncOnOpen: true });
  const first = await f.run(['join', '--kind', 'codex', '--remote', remote, '--backend', 'openai-api', '--upload-local', 'no']);
  assert.equal(first.state, 'action_required');
  assert.equal(first.error, 'OPENAI_API_FILE_REQUIRED');
  assert.equal((await readJson(f.file)).processing.backend, 'openai-api');
  const retry = await f.run(['join']);
  assert.equal(retry.state, 'action_required'); assert.equal(retry.error, first.error);
  assert.equal(retry.processing.backend, 'openai-api'); assert.equal(retry.processing_deferred, false);
  assert.equal((await loadConfig({ roots: f.roots })).desktopProcessing.configured, false);
});

test('retry finishes interrupted desktop selection while later explicit clearing remains authoritative', async t => {
  const f = await fixture(t), desktopFile = path.join(f.roots.scriptsRoot, '.local', 'desktop-settings.json');
  await atomicJson(desktopFile, { schemaVersion: 1, processing: null, browser: 'system', autoSyncOnOpen: true });
  f.dependencies.initializeDesktop = async () => { throw Object.assign(new Error('Synthetic interruption'), { code: 'DESKTOP_SETTINGS_BUSY' }); };
  const pending = await f.run(['join', '--kind', 'codex', '--remote', remote, '--backend', 'codex-cli', '--upload-local', 'no']);
  assert.equal(pending.error, 'DESKTOP_SETTINGS_BUSY');
  assert.equal((await readJson(f.file)).processing.backend, 'codex-cli');
  delete f.dependencies.initializeDesktop;
  assert.equal((await f.run(['join'])).state, 'configured');
  assert.equal((await loadConfig({ roots: f.roots })).desktopProcessing.configured, true);
  const desktop = await readJson(desktopFile);
  await atomicJson(desktopFile, { ...desktop, processing: null });
  const cleared = await f.run(['join']);
  assert.equal(cleared.processing_deferred, true);
  assert.equal((await loadConfig({ roots: f.roots })).desktopProcessing.configured, false);
});

test('explicitly clearing an already empty template overrides the interrupted setup processor', async t => {
  const f = await fixture(t), desktopFile = path.join(f.roots.scriptsRoot, '.local', 'desktop-settings.json');
  await atomicJson(desktopFile, { schemaVersion: 1, processing: null, browser: 'system', autoSyncOnOpen: true });
  f.dependencies.initializeDesktop = async () => { throw Object.assign(new Error('Synthetic interruption'), { code: 'DESKTOP_SETTINGS_BUSY' }); };
  assert.equal((await f.run(['join', '--kind', 'codex', '--remote', remote, '--backend', 'codex-cli', '--upload-local', 'no'])).error, 'DESKTOP_SETTINGS_BUSY');
  const active = await loadConfig({ roots: f.roots });
  assert.equal((await updateDesktopSettings(active, { processing: null })).settings.processing, null);
  delete f.dependencies.initializeDesktop;
  const retry = await f.run(['join']);
  assert.equal(retry.state, 'configured'); assert.equal(retry.processing_deferred, true);
  assert.equal(retry.processing, null); assert.equal((await readJson(desktopFile)).processing, null);
  assert.equal((await loadConfig({ roots: f.roots })).desktopProcessing.configured, false);
});

test('an explicit clear also supersedes processor intent before repository authentication creates the profile', async t => {
  const f = await fixture(t), desktopFile = path.join(f.roots.scriptsRoot, '.local', 'desktop-settings.json');
  await atomicJson(desktopFile, { schemaVersion: 1, processing: null, browser: 'system', autoSyncOnOpen: true });
  f.control.failRepository = true;
  assert.equal((await f.run(['join', '--kind', 'codex', '--remote', remote, '--backend', 'codex-cli', '--upload-local', 'no'])).error, 'GITHUB_AUTH_REQUIRED');
  assert.equal(await readJson(f.file), null);
  await updateDesktopSettings(await loadConfig({ roots: f.roots, readOnly: true }), { processing: null });
  assert.equal(await readJson(f.file), null);
  f.control.failRepository = false;
  const retry = await f.run(['join']);
  assert.equal(retry.state, 'configured'); assert.equal(retry.processing_deferred, true);
  assert.equal(retry.processing, null); assert.equal((await readJson(desktopFile)).processing, null);
});

test('real collector registration preserves the selected account and export across interrupted setup and retries', async t => {
  const f = await fixture(t), recordRoot = path.join(f.root, 'selected-claude-account'), records = path.join(recordRoot, 'genuine-export.json');
  await atomicJson(records, { records: [] });
  f.dependencies.configureCollector = (config, patch, options) => configureRecordsSettings(config, patch, { ...options, fingerprint: 'a'.repeat(64) });
  f.control.failRepository = true;
  const interrupted = await f.run(['join', '--kind', 'claude', '--remote', remote, '--record-root', recordRoot, '--records', records, '--backend', 'codex-cli', '--history', '30d']);
  assert.equal(interrupted.error, 'GITHUB_AUTH_REQUIRED');
  f.control.failRepository = false;
  assert.equal((await f.run(['join'])).state, 'configured');
  const config = { ...f.roots, dataRoot: path.join(f.root, 'VibeDaysData') };
  const before = await readRecordsSettings(config);
  assert.equal(before.endpoints.length, 1);
  assert.equal(before.endpoints[0].recordRoot, recordRoot);
  assert.equal(before.endpoints[0].recordsFile, records);
  assert.equal((await f.run(['join'])).state, 'configured');
  assert.deepEqual(await readRecordsSettings(config), before);
  for (const tail of [['--record-root', path.join(f.root, 'other-account')], ['--records', path.join(recordRoot, 'other.json')]]) {
    await assert.rejects(f.run(['join', ...tail]), { code: 'ONBOARDING_RECORD_ROOT_ALREADY_BOUND' });
  }
  assert.deepEqual(await readRecordsSettings(config), before);
});

test('an organizer can create its private diary without uploading local records or selecting history', async t => {
  const f = await fixture(t);
  const result = await f.run(['create', '--kind', 'codex', '--owner', 'synthetic-records-setup', '--repository-name', 'diary', '--backend', 'codex-cli', '--upload-local', 'no', '--no-open']);
  assert.equal(result.state, 'configured'); assert.equal(result.upload_local, false);
  assert.equal(result.processing_deferred, false); assert.equal(result.collector_configured, false);
  assert.equal(f.calls.includes('create'), true);
  const collector = f.calls.find(call => call.collector);
  assert.deepEqual(collector.registrations, []); assert.equal(collector.collector.enabled, false);
  assert.equal((await readJson(f.file)).historyScope, null);
  assert.equal((await f.run(['inspect'])).upload_local, false);
  assert.deepEqual((await f.run(['inspect'])).required_choices, []);
  const before = await fs.readFile(f.file, 'utf8');
  await assert.rejects(f.run(['join', '--upload-local', 'yes', '--history', '7d']), { code: 'ONBOARDING_UPLOAD_ALREADY_BOUND' });
  assert.equal(await fs.readFile(f.file, 'utf8'), before);
});

test('explicit processing deferral is reported and local-upload decline survives an interrupted repository setup', async t => {
  const f = await fixture(t);
  f.control.failRepository = true;
  const first = await f.run(['join', '--kind', 'codex', '--remote', remote, '--backend', 'none', '--upload-local', 'no']);
  assert.equal(first.processing_deferred, true); assert.equal(first.upload_local, false);
  assert.equal(first.error, 'GITHUB_AUTH_REQUIRED');
  f.control.failRepository = false;
  const retry = await f.run(['join']);
  assert.equal(retry.state, 'configured'); assert.equal(retry.upload_local, false);
  assert.equal(retry.processing_deferred, true); assert.match(retry.next, /explicitly deferred/);
  assert.equal(retry.source_id, first.source_id);
  assert.deepEqual(f.calls.find(call => call.collector).registrations, []);
});

test('declining upload rejects contradictory roots/history and invalid choices without writes', async t => {
  const f = await fixture(t), args = ['join', '--kind', 'codex', '--remote', remote, '--backend', 'codex-cli'];
  for (const tail of [['--upload-local', 'maybe'], ['--upload-local', 'no', '--history', '7d'], ['--upload-local', 'no', '--record-root', f.root]]) {
    await assert.rejects(runRecordsOnboardingCommand([...args, ...tail], f.dependencies), { code: 'ONBOARDING_UPLOAD_INVALID' });
  }
  assert.equal(f.calls.length, 0);
});

test('a selected Claude source retains its identity with a Codex processor and kind-free retry', async t => {
  const f = await fixture(t), recordRoot = path.join(f.root, 'claude-account');
  const result = await f.run(['join', '--kind', 'claude', '--record-root', recordRoot, '--remote', remote, '--backend', 'codex-cli', '--no-open']);
  assert.equal(result.kind, 'claude');
  assert.equal(result.processing.backend, 'codex-cli');
  const saved = await readJson(f.file);
  assert.equal(saved.sourceKind, 'claude');
  const registration = f.calls.find(call => call.collector).registrations[0];
  assert.equal(registration.platform, 'claude');
  assert.equal(registration.recordRoot, recordRoot);
  const retry = await f.run(['join', '--remote', remote, '--no-open']);
  assert.equal(retry.kind, 'claude');
  assert.equal(retry.source_id, saved.sourceId);
  assert.equal((await readJson(f.file)).writerId, saved.writerId);
});

test('another operating Agent cannot relabel an existing main profile or enroll records under its source ID', async t => {
  const f = await fixture(t);
  await f.run(['join', '--kind', 'cursor', '--remote', remote, '--no-open']);
  const before = await fs.readFile(f.file, 'utf8');
  assert.equal((await f.run(['inspect', '--kind', 'claude'])).kind, 'cursor');
  const calls = f.calls.length;
  await assert.rejects(f.run(['join', '--kind', 'claude', '--remote', remote, '--no-open']), { code: 'ONBOARDING_BINDING_CONFLICT' });
  assert.equal(await fs.readFile(f.file, 'utf8'), before);
  assert.equal(f.calls.length, calls);
});

test('v2 inspection requests the missing history selection without per-source processing or state writes', async t => {
  const f = await fixture(t);
  const result = await f.run(['inspect', '--kind', 'cursor']);
  assert.deepEqual(result.required_choices, ['repository', 'processing', 'upload_local']);
  assert.equal(result.processing_optional, true);
  assert.equal(result.collector_only.requires_model, false);
  assert.equal(result.collector_only.requires_clone, false);
  assert.equal(f.calls.length, 0);
  await assert.rejects(fs.access(path.join(f.roots.scriptsRoot, '.local')), { code: 'ENOENT' });
});

test('joining a main frontend configures a model-free from-now collector without executing a model', async t => {
  const f = await fixture(t), result = await f.run(['join', '--kind', 'cursor', '--remote', remote, '--record-root', path.join(f.root, 'Cursor', 'User'), '--no-open']);
  assert.equal(result.state, 'configured');
  assert.equal(result.model_called, false);
  assert.equal(result.processing, null);
  const saved = await readJson(f.file);
  assert.equal(saved.storageVersion, 2);
  assert.equal(saved.dataDirectory, 'VibeDaysData');
  assert.equal(saved.historyScope.mode, 'from-now');
  assert.equal(saved.historyScope.selectedAt, now.toISOString());
  assert.equal(saved.historyScope.startAt, now.toISOString());
  const realConfig = await loadConfig({ roots: f.roots });
  assert.equal(realConfig.historyScope.selectedAt, now.toISOString());
  assert.equal(realConfig.desktopProcessing.configured, false);
  const registration = f.calls.find(call => call.collector);
  assert.equal(registration.registrations[0].platform, 'cursor');
  assert.equal(registration.now, now);
  assert.equal(f.calls.includes('refresh'), false);
  assert.equal((await f.run(['status'])).first_integration_verified, false);
});

test('fresh v2 setup selects latest publication versions and preserves a joined diary explicit all preference', async t => {
  const fresh = await fixture(t);
  assert.equal((await fresh.run(['join', '--kind', 'cursor', '--remote', remote, '--no-open'])).state, 'configured');
  assert.equal((await readJson(path.join(fresh.root, 'VibeDaysData', 'user-behavior', 'preferences.json'))).diaryRetention, 'latest');
  const joined = await fixture(t), checkout = joined.dependencies.checkout;
  joined.dependencies.checkout = async config => {
    await checkout(config);
    await atomicJson(path.join(config.dataRoot, 'user-behavior', 'preferences.json'), { schema_version: 1, field_versions: {}, diaryRetention: 'all' });
  };
  assert.equal((await joined.run(['join', '--kind', 'cursor', '--remote', remote, '--no-open'])).state, 'configured');
  assert.equal((await readJson(path.join(joined.root, 'VibeDaysData', 'user-behavior', 'preferences.json'))).diaryRetention, 'all');
});

test('a selected main processor does not require old-history scans or a first model call to configure uploads', async t => {
  const f = await fixture(t);
  const result = await f.run(['create', '--kind', 'cursor', '--owner', 'synthetic-records-setup', '--repository-name', 'diary', '--backend', 'codex-cli', '--no-open']);
  assert.equal(result.state, 'configured');
  assert.deepEqual(result.processing, { backend: 'codex-cli', model: 'luna-latest', reasoning: 'high' });
  assert.equal(f.calls.includes('create'), true);
  assert.equal(f.calls.includes('refresh'), false);
  const empty = await f.run(['resume', '--no-open']);
  assert.equal(empty.state, 'configured_empty');
  assert.equal(empty.first_integration_verified, false);
  assert.equal(empty.model_called, false);
  assert.equal(f.calls.includes('refresh'), false);
});

test('main model authentication failure leaves the independent collector registration available', async t => {
  const f = await fixture(t);
  f.dependencies.initializeDesktop = async () => { throw Object.assign(new Error('Synthetic private API credentials needed'), { code: 'OPENAI_API_CREDENTIALS_REQUIRED' }); };
  const result = await f.run(['join', '--kind', 'cursor', '--remote', remote, '--backend', 'openai-api', '--no-open']);
  assert.equal(result.state, 'action_required');
  assert.equal(result.error, 'OPENAI_API_CREDENTIALS_REQUIRED');
  assert.equal(result.collector_configured, true);
  assert.equal(f.calls.some(call => call.collector), true);
  assert.equal(f.calls.includes('refresh'), false);
});

test('only real new inputs and a complete readable central publication can finish first-run verification', async t => {
  const f = await fixture(t);
  await f.run(['join', '--kind', 'cursor', '--remote', remote, '--backend', 'codex-cli', '--no-open']);
  f.control.pending = 1; f.control.readable = false;
  const incomplete = await f.run(['resume', '--no-open']);
  assert.equal(incomplete.state, 'action_required');
  assert.equal(incomplete.error, 'ONBOARDING_FIRST_RUN_INCOMPLETE');
  f.control.readable = true;
  const done = await f.run(['resume', '--no-open']);
  assert.equal(done.state, 'ready');
  assert.equal(done.first_integration_verified, true);
  assert.equal(done.evidence.real_input_batches, 1);
  assert.equal(done.evidence.published_data_verified, true);
});

test('failed endpoint upload does not masquerade as empty or hide the processing of received inputs', async t => {
  const f = await fixture(t);
  await f.run(['join', '--kind', 'cursor', '--remote', remote, '--backend', 'codex-cli', '--no-open']);
  f.control.uploadPending = true;
  assert.equal((await f.run(['resume', '--no-open'])).error, 'RECORDS_UPLOAD_PENDING');
  f.control.pending = 1;
  const result = await f.run(['resume', '--no-open']);
  assert.equal(result.first_integration_verified, false);
  assert.equal(result.error, 'ONBOARDING_FIRST_RUN_INCOMPLETE');
  assert.equal(f.calls.includes('refresh'), true);
});

test('desktop first-run verification executes upload, pull and refresh through its tray owner', async t => {
  const f = await fixture(t);
  await f.run(['join', '--kind', 'cursor', '--remote', remote, '--backend', 'codex-cli', '--no-open']);
  f.control.pending = 1;
  f.calls.length = 0;
  f.dependencies.runDesktopWork = async (_config, action, options) => {
    f.calls.push({ owned: action, pullOnly: options?.pullOnly });
    if (action === 'upload') return { state: 'completed', pending: false, endpoints: [] };
    if (action === 'sync') return { state: 'synced', pending: false };
    return { pending: false, integration: { version: 'verified-synthetic' } };
  };
  const result = await f.run(['resume', '--no-open']);
  assert.equal(result.state, 'ready');
  assert.deepEqual(f.calls.filter(value => value.owned), [
    { owned: 'upload', pullOnly: undefined }, { owned: 'sync', pullOnly: true }, { owned: 'refresh', pullOnly: undefined },
  ]);
  assert.equal(f.calls.some(value => ['collector', 'pull', 'refresh'].includes(value)), false);
});

test('resuming an uploader with no main processor keeps uploads independent and asks only for integration configuration', async t => {
  const f = await fixture(t);
  await f.run(['join', '--kind', 'cursor', '--remote', remote, '--no-open']);
  f.control.pending = 1;
  const result = await f.run(['resume', '--no-open']);
  assert.equal(result.state, 'action_required');
  assert.equal(result.error, 'PROCESSING_NOT_CONFIGURED');
  assert.equal(f.calls.includes('collector'), true);
  assert.equal(f.calls.includes('refresh'), false);
});

test('retrying setup preserves identity, baseline and repository and rejects historical enrollment', async t => {
  const f = await fixture(t);
  await f.run(['join', '--kind', 'cursor', '--remote', remote, '--no-open']);
  const before = await readJson(f.file);
  await f.run(['join', '--kind', 'cursor', '--remote', remote, '--no-open']);
  const after = await readJson(f.file);
  assert.equal(after.sourceId, before.sourceId);
  assert.equal(after.writerId, before.writerId);
  assert.deepEqual(after.historyScope, before.historyScope);
  assert.equal(f.calls.filter(call => call === 'checkout').length, 1);
  await assert.rejects(f.run(['join', '--kind', 'cursor', '--remote', remote, '--history', 'recent']), { code: 'ONBOARDING_HISTORY_INVALID' });
  await assert.rejects(f.run(['join', '--kind', 'cursor', '--remote', 'https://github.com/another-owner/other.git']), { code: 'ONBOARDING_BINDING_CONFLICT' });
});

test('an interrupted configuration keeps its repository identity before a profile exists', async t => {
  const f = await fixture(t);
  f.control.failRepository = true;
  const blocked = await f.run(['join', '--kind', 'cursor', '--remote', remote, '--no-open']);
  assert.equal(blocked.state, 'action_required');
  const stateFile = path.join(f.roots.scriptsRoot, '.local', 'onboarding', 'state.json'), before = await readJson(stateFile);
  await assert.rejects(f.run(['join', '--kind', 'cursor', '--remote', 'https://github.com/other/diary.git']), { code: 'ONBOARDING_BINDING_CONFLICT' });
  assert.deepEqual(await readJson(stateFile), before);
  f.control.failRepository = false;
  const resumed = await f.run(['join', '--kind', 'cursor', '--remote', remote, '--no-open']);
  assert.equal(resumed.source_id, blocked.source_id);
});

test('an explicit main model can be selected after model-free enrollment without leaving an empty desktop override', async t => {
  const f = await fixture(t);
  await f.run(['join', '--kind', 'cursor', '--remote', remote, '--no-open']);
  const result = await f.run(['join', '--kind', 'cursor', '--remote', remote, '--backend', 'codex-cli', '--no-open']);
  assert.equal(result.state, 'configured');
  const config = await loadConfig({ roots: f.roots });
  assert.equal(config.processing.backend, 'codex-cli');
  assert.equal(config.desktopProcessing.configured, true);
  assert.equal(f.calls.includes('refresh'), false);
});

test('a migrated main profile needs no old onboarding binding to open locally or verify later new records', async t => {
  const f = await fixture(t);
  await f.run(['join', '--kind', 'cursor', '--remote', remote, '--no-open']);
  const stateFile = path.join(f.roots.scriptsRoot, '.local', 'onboarding', 'state.json');
  await fs.rm(stateFile);
  const status = await f.run(['status']);
  assert.equal(status.state, 'configured');
  assert.equal(status.first_integration_verified, false);
  const callsBefore = f.calls.length, inspection = await inspectRecordsOnboarding({}, f.dependencies);
  assert.equal(inspection.runtime_ready, true);
  assert.equal(inspection.first_integration_verified, false);
  assert.deepEqual(inspection.required_choices, []);
  assert.equal(f.calls.length, callsBefore);
  const plan = await startSkill({ plan: true }, { onboarding: f.dependencies, plan: async config => ({ state: 'planned', source_id: config.sourceId, configured: config.desktopProcessing.configured }) });
  assert.equal(plan.state, 'planned');
  assert.equal(plan.configured, false);
  const empty = await f.run(['resume', '--no-open']);
  assert.equal(empty.state, 'configured_empty');
  assert.equal(empty.first_integration_verified, false);
  assert.equal(Object.values((await readJson(stateFile)).bindings).length, 1);
});

test('an existing collector repository cannot be rebound by setting up a new main frontend', async t => {
  const f = await fixture(t);
  await atomicJson(path.join(f.roots.scriptsRoot, '.local', 'records-settings.json'), { schema_version: 1, records: { repository: 'original/diary', enabled: true } });
  await assert.rejects(f.run(['join', '--kind', 'cursor', '--remote', remote]), { code: 'ONBOARDING_BINDING_CONFLICT' });
  assert.equal(await readJson(f.file), null);
});

test('upgrading a shared onboarding binding does not duplicate the main source for feature continuation', async t => {
  const f = await fixture(t);
  await f.run(['join', '--kind', 'cursor', '--remote', remote, '--no-open']);
  const stateFile = path.join(f.roots.scriptsRoot, '.local', 'onboarding', 'state.json'), saved = await readJson(f.file), state = await readJson(stateFile);
  delete state.bindings['records-main:' + saved.sourceId];
  state.bindings.legacy = { source_id: saved.sourceId, writer_id: saved.writerId, kind: saved.sourceKind, history_scope: saved.historyScope };
  await atomicJson(stateFile, state);
  await f.run(['join', '--kind', 'cursor', '--remote', remote, '--no-open']);
  const bindings = Object.values((await readJson(stateFile)).bindings);
  assert.equal(bindings.filter(value => value.source_id === saved.sourceId).length, 1);
  assert.equal(bindings[0].role, 'main');
});

test('main checkout preserves dirty files instead of resetting them while joining', async t => {
  const f = await fixture(t), dataRoot = path.join(f.root, 'VibeDaysData');
  await fs.mkdir(path.join(dataRoot, '.git'), { recursive: true });
  const calls = [];
  await assert.rejects(checkoutMainRepository({ ...f.roots, runtimeRoot: path.join(f.roots.scriptsRoot, '.local'), dataRoot }, remote, {}, { git: async args => { calls.push(args); return { code: 0, stdout: Buffer.from(' M personal.json\n') }; } }), { code: 'ONBOARDING_DATA_DIRTY' });
  assert.equal(calls.some(args => args.includes('checkout')), false);
});

test('main checkout preserves clean unpushed commits instead of replacing its branch', async t => {
  const f = await fixture(t), dataRoot = path.join(f.root, 'VibeDaysData');
  await fs.mkdir(path.join(dataRoot, '.git'), { recursive: true });
  const calls = [];
  await assert.rejects(checkoutMainRepository({ ...f.roots, runtimeRoot: path.join(f.roots.scriptsRoot, '.local'), dataRoot }, remote, {}, { git: async args => {
    calls.push(args);
    return { code: args[0] === 'merge-base' ? 1 : 0, stdout: Buffer.from(args[0] === 'remote' ? remote : args[0] === 'status' ? '' : 'a'.repeat(40)) };
  } }), { code: 'ONBOARDING_DATA_DIVERGED' });
  assert.equal(calls.some(args => args.includes('checkout')), false);
});

test('central session results bind to the main installation and endpoint writer without an endpoint profile', async t => {
  const f = await fixture(t);
  await f.run(['join', '--kind', 'cursor', '--remote', remote, '--backend', 'agent-session', '--model', 'grok-4.7', '--no-open']);
  const config = await f.dependencies.loadConfig(), endpoint = 'd' + 'a'.repeat(32) + '-cursor-1', writer = crypto.randomUUID();
  await atomicJson(path.join(config.dataRoot, 'records', endpoint, 'metadata.json'), { endpoint_id: endpoint, platform: 'cursor', writer_id: writer });
  const directory = path.join(config.runtimeRoot, 'central', endpoint, 'agent-session'), prompt = 'Synthetic endpoint evidence.', promptHash = hash(prompt), schemaHash = hash('synthetic schema bytes');
  const requestPath = path.join(directory, 'request-' + promptHash + '.json'), resultPath = path.join(directory, 'result-' + promptHash + '.json');
  const request = { protocol_version: 1, source_id: endpoint, main_source_id: config.sourceId, source_kind: 'cursor', writer_id: writer, execution_backend: 'agent-session', producer: 'cursor', model: 'grok-4.7', reasoning_effort: 'low', input_prompt: prompt, prompt_hash: promptHash, schema_hash: schemaHash, operation: 'synthetic-central', schema: { type: 'object', additionalProperties: false, required: ['ok'], properties: { ok: { type: 'boolean' } } } };
  await atomicJson(requestPath, request);
  await atomicJson(path.join(directory, 'pending.json'), { source_id: endpoint, main_source_id: config.sourceId, writer_id: writer, source_kind: 'cursor', prompt_hash: promptHash, schema_hash: schemaHash, operation: request.operation, request_path: requestPath, result_path: resultPath, state: 'pending' });
  const input = path.join(config.runtimeRoot, 'candidate-result.json'), result = { protocol_version: 1, source_id: endpoint, model: 'grok-4.7', reasoning_effort: 'low', operation: request.operation, prompt_hash: promptHash, schema_hash: schemaHash, provenance: { kind: 'agent_session', producer: 'cursor', generated_at: now.toISOString() }, output: { ok: true } };
  await atomicJson(input, result);
  const imported = await f.run(['result', '--source', endpoint, '--request', requestPath, '--result', input]);
  assert.equal(imported.stored, true);
  assert.equal(imported.evidence, 'producer_attested');
  assert.equal(imported.main_source_id, config.sourceId);
  assert.deepEqual(await readJson(resultPath), result);
  await atomicJson(input, { ...result, output: { ok: false } });
  await assert.rejects(f.run(['result', '--request', requestPath, '--result', input]), { code: 'AGENT_SESSION_RESULT_CONFLICT' });
  await atomicJson(input, { ...result, source_id: config.sourceId });
  await assert.rejects(f.run(['result', '--request', requestPath, '--result', input]), { code: 'AGENT_SESSION_RESULT_INVALID' });
  await atomicJson(path.join(config.dataRoot, 'records', endpoint, 'metadata.json'), { platform: 'cursor', writer_id: crypto.randomUUID() });
  await assert.rejects(f.run(['result', '--request', requestPath, '--result', input]), { code: 'AGENT_SESSION_RESULT_INVALID' });
});
