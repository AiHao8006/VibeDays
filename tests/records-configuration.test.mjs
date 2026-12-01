import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, readJson } from '../core/common.mjs';
import { fixture } from './helpers/settings.mjs';
import { configureRecordsSettings, readRecordsSettings } from '../app/records-settings.mjs';
import { exportConfiguration, checkConfiguration, applyConfiguration, configurationFile } from '../app/configuration.mjs';
import { runCollectorCommand } from '../app/records-command.mjs';
import { assertActionComplete } from '../app/agent.mjs';
import { allocateEndpoint, endpointKey } from '../core/records/identity.mjs';

test('the private configuration applies uploader intervals without model configuration or endpoint identity edits', async t => {
  const f = await fixture(t);
  await exportConfiguration(f.config);
  const file = configurationFile(f.config), document = await readJson(file);
  assert.equal(document.settings.records.intervalMs, 3600000);
  assert.deepEqual(document.reference.record_endpoints, []);
  document.settings.records.enabled = true; document.settings.records.intervalMs = 1800000;
  document.notes = { kept: 'personal note' }; await atomicJson(file, document);
  const check = await checkConfiguration(f.config);
  assert.equal(check.valid, true); assert.equal(check.restart_required, true);
  const applied = await applyConfiguration(f.config);
  assert.equal(applied.state, 'applied');
  const stored = await readRecordsSettings(f.config);
  assert.equal(stored.enabled, true); assert.equal(stored.intervalMs, 1800000);
  assert.deepEqual((await readJson(file)).notes, document.notes);
  assert.equal((await readJson(f.config.configFile)).model, f.saved.model);
});

test('a stale uploader configuration is rejected while preserving the newer interval', async t => {
  const f = await fixture(t);
  await exportConfiguration(f.config);
  const file = configurationFile(f.config), doc = await readJson(file);
  doc.settings.records.intervalMs = 120000; await atomicJson(file, doc);
  await configureRecordsSettings(f.config, { intervalMs: 240000 });
  await assert.rejects(applyConfiguration(f.config), { code: 'CONFIGURATION_CONFLICT' });
  assert.equal((await readRecordsSettings(f.config)).intervalMs, 240000);
});

test('collector-only configuration needs no diary checkout, source history, or AI', async t => {
  const f = await fixture(t), roots = { scriptsRoot: f.config.scriptsRoot, workspaceRoot: f.root };
  await fs.rm(f.config.dataRoot, { recursive: true, force: true });
  const configured = await runCollectorCommand(['configure', '--repository', 'example/private-diary', '--set', '{"enabled":true,"intervalMs":60000}'], roots);
  assert.equal(configured.model_called, false);
  const status = await runCollectorCommand(['status'], roots);
  assert.equal(status.interval_ms, 60000); assert.equal(status.model_called, false);
  assert.equal(await fs.stat(path.join(f.root, 'AIdiaryData')).catch(() => null), null);
  let calls = 0;
  const result = await runCollectorCommand(['once'], roots, { collectorOnce: async config => { calls++; assert.equal(config.records.repository, 'example/private-diary'); return { state: 'completed', model_called: false }; } });
  assert.equal(calls, 1); assert.equal(result.model_called, false);
});

test('a successful pure uploader does not require or fabricate a main synchronization result', () => {
  const status = { data_action: { action: 'push', state: 'completed', source_upload: { state: 'completed', model_called: false, pending: false, endpoints: [{ state: 'completed', pending: false }] } }, sync: { state: 'idle', pending: false } };
  assert.equal(assertActionComplete('push', status), status);
  assert.throws(() => assertActionComplete('push', { ...status, data_action: { ...status.data_action, source_upload: { ...status.data_action.source_upload, pending: true } } }));
});

test('unsupported native enrollment fails for the complete batch before allocating a device or changing settings', async t => {
  const f = await fixture(t), deviceFile = path.join(f.config.scriptsRoot, '.local', 'records', 'device.json');
  const registrations = [
    { platform: 'codex', recordRoot: path.join(f.root, 'native-codex') },
    { platform: 'uninstalled-agent', recordRoot: path.join(f.root, 'ordinary-native-history') },
  ];
  let fingerprintCalls = 0;
  await assert.rejects(configureRecordsSettings(f.config, { enabled: true }, {
    registrations, fingerprint: () => { fingerprintCalls++; return 'a'.repeat(64); },
  }), error => {
    assert.equal(error.code, 'RECORDS_NATIVE_ADAPTER_UNAVAILABLE');
    assert.match(error.message, /agents\/imported\/README\.md/);
    assert.match(error.message, /genuine export/);
    return true;
  });
  assert.equal(fingerprintCalls, 0);
  assert.equal(await fs.stat(deviceFile).catch(() => null), null);
  assert.equal(await fs.stat(path.join(f.config.scriptsRoot, '.local', 'records-settings.json')).catch(() => null), null);
});

test('explicit genuine-export enrollment and retries retain their binding, writer and baseline', async t => {
  const f = await fixture(t), recordRoot = path.join(f.config.scriptsRoot, '.local', 'genuine-exports');
  const recordsFile = path.join(recordRoot, 'original-export.json');
  await atomicJson(recordsFile, { protocol_version: 1, producer: 'uninstalled-agent', projects: [], records: [] });
  const registration = { platform: 'uninstalled-agent', history: 'from-now', recordRoot, recordAdapter: 'imported-records', recordsFile, recordsRoot: recordRoot };
  const first = await configureRecordsSettings(f.config, { enabled: true }, { registrations: [registration], fingerprint: 'a'.repeat(64), now: new Date('2026-11-20T00:00:00Z') });
  const endpoint = first.settings.endpoints[0];
  assert.equal(endpoint.recordAdapter, 'imported-records'); assert.equal(endpoint.recordsFile, recordsFile);
  const retry = await configureRecordsSettings(f.config, {}, { registrations: [registration], fingerprint: 'a'.repeat(64), now: new Date('2026-11-24T00:00:00Z') });
  assert.deepEqual(retry.settings.endpoints, [endpoint]);
  assert.equal(await fs.readFile(recordsFile, 'utf8'), JSON.stringify({ protocol_version: 1, producer: 'uninstalled-agent', projects: [], records: [] }, null, 2) + '\n');
});

test('retrying an already enrolled legacy fallback does not replace its identity or require reenrollment', async t => {
  const f = await fixture(t), device = { id: 'a'.repeat(32), label: 'Synthetic device' };
  const registration = { platform: 'legacy-agent', recordRoot: path.join(f.root, 'existing-export-root') };
  const endpoint = allocateEndpoint(device, [], registration, { now: new Date('2026-11-20T00:00:00Z') });
  assert.equal(endpoint.binding_key, endpointKey(registration));
  await atomicJson(path.join(f.config.scriptsRoot, '.local', 'records', 'device.json'), { schema_version: 1, ...device, machine_fingerprint: 'a'.repeat(64), last_slots: { 'legacy-agent': 1 } });
  await atomicJson(path.join(f.config.scriptsRoot, '.local', 'records-settings.json'), { schema_version: 1, records: { enabled: true, endpoints: [endpoint] } });
  const retry = await configureRecordsSettings(f.config, {}, { registrations: [registration], fingerprint: 'a'.repeat(64), now: new Date('2026-11-24T00:00:00Z') });
  assert.deepEqual(retry.settings.endpoints, [endpoint]);
});
