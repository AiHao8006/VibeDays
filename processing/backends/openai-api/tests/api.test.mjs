import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { hash, scriptsRoot } from '../../../../core/common.mjs';
import { loadApiCredentials, initializeApiCredentials, apiCredentialsFile } from '../credentials.mjs';
import { invokeOpenaiApi, resolveModel, testApiConnection } from '../index.mjs';
import { discoverProcessingBackends, invokeModel, resolveProcessingModel } from '../../../index.mjs';
import { modelExecution } from '../../../config.mjs';
import { readDesktopSettings, updateDesktopSettings } from '../../../../app/desktop-settings.mjs';

const model = 'gpt-6.10-luna';
const response = body => Response.json(body);
const success = (selected = model, content = { projects: [] }) => ({
  model: selected, status: 'completed',
  output: [{ type: 'reasoning' }, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(content) }] }],
  usage: { input_tokens: 17, output_tokens: 4, input_tokens_details: { cached_tokens: 0 } },
});

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'openai-api-'));
  t.after(() => { assert.ok(root.startsWith(parent + path.sep)); return fs.rm(root, { recursive: true, force: true }); });
  const cfg = { workspaceRoot: root, scriptsRoot: root, localRoot: path.join(root, '.local'), runtimeRoot: path.join(root, '.local'), sourceId: 'cursor-fixture', sourceKind: 'cursor', processing: { backend: 'openai-api', model: 'luna-latest', reasoning: 'high' } };
  const key = 'fixture-bearer-' + path.basename(root), baseUrl = 'https://provider.invalid/private/tenant/v1/responses/';
  const save = (patch = {}) => fs.writeFile(apiCredentialsFile(cfg), JSON.stringify({ baseUrl, apiKey: key, ...patch }));
  return { cfg, key, baseUrl, save };
}

test('private configuration is created deliberately and existing values are preserved; selecting other processors needs no API key', async t => {
  const { cfg, key, baseUrl, save } = await fixture(t);
  const init = await initializeApiCredentials(cfg);
  assert.equal(init.configured, false);
  assert.equal(init.error_code, 'OPENAI_API_KEY_REQUIRED');
  await assert.rejects(updateDesktopSettings(cfg, { processing: cfg.processing }), { code: 'OPENAI_API_KEY_REQUIRED' });
  await save();
  const again = await initializeApiCredentials(cfg);
  assert.equal(again.configured, true);
  assert.ok(!JSON.stringify(again).includes(key) && !JSON.stringify(again).includes(baseUrl));
  assert.equal((await loadApiCredentials(cfg)).key, key);
  await assert.rejects(updateDesktopSettings({ ...cfg, processing: null }, { processing: cfg.processing }), { code: 'OPENAI_API_TEST_REQUIRED' });
  await testApiConnection(cfg, { fetchImpl: async (_url, args) => response(args.method === 'GET' ? { data: [{ id: model }] } : success()) });
  const changed = await updateDesktopSettings({ ...cfg, processing: null }, { processing: cfg.processing });
  assert.equal(changed.restart_required, true);
  assert.equal(changed.readiness.canAutoRefresh, true);
  assert.ok(!JSON.stringify(changed).includes(key) && !JSON.stringify(changed).includes(baseUrl));
  const revision = (await loadApiCredentials(cfg)).credentialRevision;
  await save({ baseUrl: 'https://different.invalid/v1' });
  await assert.rejects(loadApiCredentials({ ...cfg, openaiApiCredentialRevision: revision }), { code: 'OPENAI_API_SETTINGS_CHANGED' });
  assert.equal((await readDesktopSettings(cfg)).readiness.errorCode, 'OPENAI_API_TEST_REQUIRED');
  await fs.unlink(init.file);
  const unavailable = await readDesktopSettings(cfg);
  assert.deepEqual(unavailable.settings.processing, cfg.processing);
  assert.equal(unavailable.readiness.canAutoRefresh, false);
  for (const processing of [{ backend: 'codex-cli', model: 'luna-latest', reasoning: 'high' }, { backend: 'agent-session', model: 'composer-2.5', reasoning: 'default', fast: false }]) {
    assert.deepEqual((await updateDesktopSettings(cfg, { processing })).settings.processing, processing);
  }
});

test('catalog selection and structured request remain on the chosen endpoint through the registry', async t => {
  const { cfg, key, baseUrl, save } = await fixture(t);
  await initializeApiCredentials(cfg); await save();
  const calls = [], prompt = 'Synthetic input. Return zero projects.';
  const fetchImpl = async (url, args) => {
    calls.push({ url, method: args.method });
    assert.equal(args.headers.Authorization, 'Bearer ' + key);
    assert.equal(args.redirect, 'error');
    if (args.method === 'GET') return response({ data: [ { id: 'gpt-6.9-luna' }, { id: model + '-2026-01-01' }, { id: model }, { id: 'gpt-9-astra' } ] });
    const request = JSON.parse(args.body);
    assert.equal(request.model, model);
    assert.deepEqual(request.reasoning, { effort: 'high' });
    assert.equal(request.input, prompt);
    assert.equal(request.store, false);
    assert.equal(request.text.format.strict, true);
    assert.equal(request.text.format.schema.additionalProperties, false);
    assert.equal(request.tools, undefined);
    return response(success(model + '-2026-01-01'));
  };
  await resolveProcessingModel(cfg, { fetchImpl });
  const run = await invokeModel(cfg, prompt, { fetchImpl });
  assert.deepEqual(run.result, { projects: [] });
  const base = baseUrl.replace(/\/responses\/$/, '');
  assert.deepEqual(calls, [{ url: base + '/models', method: 'GET' }, { url: base + '/responses', method: 'POST' }]);
  const encoded = await fs.readFile(run.receipt, 'utf8'), receipt = JSON.parse(encoded);
  assert.ok(!encoded.includes(key) && !encoded.includes(base) && !encoded.includes(prompt));
  const backend = (await discoverProcessingBackends()).get('openai-api');
  backend.validateReceipt(cfg, receipt, { source_id: cfg.sourceId, source_kind: 'cursor', prompt_sha256: hash(prompt), provider: 'openai' });
  assert.equal(receipt.response_model, model + '-2026-01-01');
  assert.equal(modelExecution(cfg).verification, 'api_response');
});

test('transient model catalog failures retry on the same endpoint within one resolution', async t => {
  const { cfg, save } = await fixture(t);
  await initializeApiCredentials(cfg); await save();
  const failures = [504, 502], urls = [];
  const resolved = await resolveModel(cfg, { fetchImpl: async (url, args) => {
    assert.equal(args.method, 'GET');
    const status = failures[urls.length];
    urls.push(url);
    return status ? new Response(null, { status }) : response({ data: [{ id: model }] });
  } });
  assert.equal(resolved, model);
  assert.equal(urls.length, 3);
  assert.ok(urls.every(url => url === urls[0] && url.endsWith('/models')));
});

test('catalog authentication errors and gateway errors on inference are surfaced without replay', async t => {
  const { cfg, save } = await fixture(t);
  await initializeApiCredentials(cfg); await save();
  const calls = [];
  const fetchImpl = async (_url, args) => {
    calls.push(args.method);
    return new Response(null, { status: args.method === 'GET' ? 401 : 504 });
  };
  await assert.rejects(resolveModel(cfg, { fetchImpl }), { code: 'OPENAI_API_HTTP_401', operation: 'model-catalog' });
  const pinned = { ...cfg, processing: { ...cfg.processing, model } };
  await assert.rejects(invokeOpenaiApi(pinned, 'synthetic', { fetchImpl }), { code: 'OPENAI_API_HTTP_504', operation: 'model-response' });
  assert.deepEqual(calls, ['GET', 'POST']);
});

test('bad API destinations, missing Luna, refused output and credential echoes fail closed', async t => {
  const { cfg, key, save } = await fixture(t);
  await initializeApiCredentials(cfg);
  for (const baseUrl of ['http://provider.invalid', 'https:provider.invalid', 'https://user:secret@provider.invalid', 'https://provider.invalid/v1?key=secret', 'https://provider.invalid/#fragment']) {
    await save({ baseUrl });
    await assert.rejects(loadApiCredentials(cfg), { code: 'OPENAI_API_URL_INVALID' });
  }
  await save();
  await assert.rejects(resolveModel(cfg, { fetchImpl: async () => response({ data: [{ id: 'gpt-6-astra' }] }) }), { code: 'LUNA_MODEL_UNAVAILABLE' });
  const pinned = { ...cfg, processing: { ...cfg.processing, model } };
  for (const [body, code] of [
    [success('gpt-6.9-luna'), 'OPENAI_API_MODEL_MISMATCH'],
    [{ ...success(), status: 'incomplete' }, 'OPENAI_API_RESPONSE_INCOMPLETE'],
    [{ ...success(), output: [{ type: 'message', role: 'assistant', content: [{ type: 'refusal' }] }] }, 'OPENAI_API_REFUSED'],
    [success(model, { projects: 'wrong' }), 'OPENAI_API_RESULT_SCHEMA_INVALID'],
    [success(model, { projects: [], echoed: key }), 'OPENAI_API_PRIVATE_VALUE_IN_OUTPUT'],
  ]) {
    await assert.rejects(invokeOpenaiApi(pinned, 'synthetic', { fetchImpl: async (_url, args) => {
      assert.equal(args.method, 'POST'); return response(body);
    } }), { code });
  }
  await assert.rejects(invokeOpenaiApi(pinned, 'synthetic', { fetchImpl: async () => Response.json({ error: { message: key } }, { status: 401 }) }),
    error => error.code === 'OPENAI_API_HTTP_401' && error.category === 'authentication' && !String(error).includes(key));
  const receiptDir = path.join(cfg.runtimeRoot, 'receipts');
  for (const name of await fs.readdir(receiptDir)) {
    const saved = await fs.readFile(path.join(receiptDir, name), 'utf8');
    assert.equal(JSON.parse(saved).success, false);
    assert.ok(!saved.includes(key));
  }
});
