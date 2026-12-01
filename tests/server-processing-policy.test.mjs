import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers/server.mjs';
import { buildSkillPlan } from '../app/skill-plan.mjs';
import { describeServiceScope } from '../app/service-scope.mjs';
import { startSkill } from '../app/skill-start.mjs';
import { requestDataAction } from '../core/workflow.mjs';
import { createFrontendAction } from '../web/frontend-action.js';
import { harness } from './helpers/web-app.mjs';

const readiness = patch => ({ configured: false, autonomous: false, canAutoRefresh: false, canManualRefresh: false, reason: 'not_configured', ...patch });
const post = (url, route, fields = {}) => fetch(url + route, { method: 'POST', headers: { Origin: url, 'Content-Type': 'application/json' }, body: JSON.stringify(fields) });
const planConfig = patch => ({ sourceId: 'codex-policy', sourceKind: 'codex', writerId: 'synthetic-writer', uiLanguage: 'en', featureModules: [], syncIntervalMs: 0, processing: null, desktopProcessing: readiness(), ...patch });

test('unconfigured, invalid and session-only processors keep the Web readable and block model actions and launch tokens', async () => {
  const f = await fixture(); let requests = 0;
  f.api.requestRefresh = f.api.requestPush = () => { requests++; return { accepted: true }; };
  f.api.runSync = async () => ({ state: 'synced', pending: false });
  try {
    for (const selected of [readiness(), readiness({ reason: 'invalid_configuration' }), readiness({ configured: true, canManualRefresh: true, reason: 'agent_session_required' })]) {
      f.config.desktopProcessing = selected;
      const status = await fetch(f.service.url + '/api/status').then(r => r.json());
      assert.equal(status.auto_refresh_on_open, false); assert.equal(status.processing.agent_required, true);
      assert.equal((await fetch(f.service.url + '/')).status, 200);
      assert.equal((await fetch(f.service.url + '/api/health')).status, 200);
      for (const route of ['/api/refresh', '/api/push', '/api/update', '/api/frontend-actions']) {
        const response = await post(f.service.url, route, { action: 'refresh' });
        assert.equal(response.status, 409); const value = await response.json(); assert.equal(value.agent_required, true);
        assert.equal(value.error, selected.configured ? 'AGENT_SESSION_REQUIRED' : 'PROCESSING_NOT_CONFIGURED');
      }
    }
    assert.equal(requests, 0);
    assert.equal((await post(f.service.url, '/api/sync')).status, 202, 'model-free transfer remains explicitly available');
    await f.service.requestShutdown();
  } finally { await f.close(); }
});

test('auto-start opt-out and a stale refresh token cannot bypass current server eligibility', async () => {
  const f = await fixture();
  f.config.desktopProcessing = readiness({ configured: true, autonomous: true, canManualRefresh: true, canAutoRefresh: true, reason: null });
  f.config.processing = { backend: 'codex-cli', model: 'gpt-6-luna', reasoning: 'high' };
  f.api.requestRefresh = () => ({ accepted: true });
  try {
    assert.equal((await fetch(f.service.url + '/api/status').then(r => r.json())).auto_refresh_on_open, true);
    const issued = await post(f.service.url, '/api/frontend-actions', { action: 'refresh' }); assert.equal(issued.status, 201);
    const token = (await issued.json()).token;
    f.config.desktopProcessing.canAutoRefresh = false;
    assert.equal((await post(f.service.url, '/api/frontend-actions', { action: 'refresh' })).status, 409);
    const consumed = await post(f.service.url, '/api/frontend-actions/consume', { token }); assert.equal(consumed.status, 409);
    assert.equal((await consumed.json()).error, 'AUTO_REFRESH_DISABLED');
    assert.equal((await post(f.service.url, '/api/refresh')).status, 202, 'explicit manual click is distinct from automatic opt-out');
    assert.equal((await post(f.service.url, '/api/frontend-actions', { action: 'sync' })).status, 201);
  } finally { await f.close(); }
});

test('a configured processor with unavailable repository scope still reports that an Agent must handle it', async () => {
  const f = await fixture();
  f.config.desktopProcessing = readiness({ configured: true, autonomous: true, canManualRefresh: false, canAutoRefresh: false, reason: 'SKILL_PLAN_REMOTE_REQUIRED' });
  try {
    const status = await fetch(f.service.url + '/api/status').then(r => r.json());
    assert.equal(status.processing.configured, true); assert.equal(status.processing.agent_required, true);
    assert.equal(status.auto_refresh_on_open, false);
  } finally { await f.close(); }
});

test('an ordinary opening without a configured processor or destination needs neither a model nor a transfer plan', async () => {
  const config = planConfig(), before = structuredClone(config);
  const plan = await buildSkillPlan(config, {}, { readRemote: async () => null });
  assert.deepEqual(plan.planned_actions, ['open']); assert.equal(plan.processing, null); assert.equal(plan.destination, null);
  assert.equal(plan.execution_stages.open.frontend_action, null); assert.equal(plan.service.background_sync.enabled, false);
  assert.equal(plan.processing_readiness.agent_required, true); assert.equal(plan.data_flow.model_inputs.length, 0);
  const scope = await describeServiceScope(config, { readRemote: async () => null });
  assert.match(scope.fingerprint, /^[0-9a-f]{64}$/); assert.equal(scope.syncReady, false); assert.equal(scope.remote, null);
  assert.deepEqual(config, before);
  await assert.rejects(buildSkillPlan({ ...config, skillDefaultBehavior: 'refresh' }, {}, { readRemote: async () => null }), { code: 'PROCESSING_NOT_CONFIGURED' });
});

test('valid configured destination retains the timer when AI is absent and malformed destination only blocks synchronization', async () => {
  const remote = 'https://github.com/synthetic-test/diary.git', dependencies = { readRemote: async () => null };
  const plan = await buildSkillPlan(planConfig({ syncIntervalMs: 1000, dataRemote: remote }), {}, dependencies);
  assert.equal(plan.service.background_sync.enabled, true); assert.equal(plan.destination.remote, remote);
  assert.deepEqual(plan.planned_actions, ['open']); assert.equal(plan.processing, null);
  const malformed = await buildSkillPlan(planConfig({ syncIntervalMs: 1000, dataRemote: 'https://secret@github.com/synthetic-test/diary.git' }), {}, dependencies);
  assert.deepEqual(malformed.planned_actions, ['open']); assert.equal(malformed.service.background_sync.enabled, false);
  assert.equal(malformed.processing_readiness.reason, 'SKILL_PLAN_REMOTE_INVALID'); assert.equal(JSON.stringify(malformed).includes('secret@'), false);
});

test('Skill opens an unconfigured-processor diary without inventing a pending refresh handoff', async () => {
  const config = planConfig(), calls = [];
  const dependencies = {
    inspect: async () => ({ state: 'ready', source_id: config.sourceId }),
    load: async options => ({ ...config, viewer: Boolean(options.viewer) }),
    plan: (value, options) => buildSkillPlan(value, options, { readRemote: async () => null }),
    open: async (_, options) => { calls.push(options); return { ready: true, browser_requested: true }; },
    refresh: () => assert.fail('No model invocation'), status: () => assert.fail('No completion polling'),
  };
  const result = await startSkill({}, dependencies);
  assert.equal(result.state, 'completed'); assert.deepEqual(result.completed_actions, ['open']); assert.deepEqual(result.pending_actions, []);
  assert.equal(result.automatic_refresh.state, 'disabled'); assert.equal(calls[0].frontendAction, undefined);
});

test('frontend stale intent and core model entry cannot bypass missing processing configuration', async () => {
  for (const config of [planConfig(), planConfig({ desktopProcessing: readiness({ reason: 'invalid_configuration' }) })]) {
    const before = JSON.stringify(config), accepted = requestDataAction(config, 'refresh');
    assert.equal(accepted.accepted, false); assert.equal(accepted.reason, 'processing_required'); assert.equal(JSON.stringify(config), before);
    const view = { location: { hash: '#aidiary-action=' + 'a'.repeat(64), pathname: '/', search: '' }, history: { replaceState() {} } };
    const launch = createFrontendAction({ view, request: async () => ({ ok: true, json: async () => ({ action: 'refresh' }) }), synchronize: () => assert.fail('No model action') });
    assert.equal((await launch({ state: 'idle', processing: { auto_refresh: false, reason: config.desktopProcessing.reason } })).state, 'skipped');
  }
});

test('unconfigured and session-only pages show an Agent hint without starting the sync spinner, including manual clicks', async () => {
  for (const processing of [
    { configured: false, autonomous: false, auto_refresh: false, manual_refresh: false, agent_required: true, reason: 'not_configured' },
    { configured: false, autonomous: false, auto_refresh: false, manual_refresh: false, agent_required: true, reason: 'invalid_configuration' },
    { configured: true, autonomous: false, auto_refresh: false, manual_refresh: false, agent_required: true, reason: 'agent_required' },
  ]) {
    const f = await harness({ initialStatus: { state: 'idle', timeline_revision: 'one', source_epoch: 'four', auto_refresh_on_open: false, processing } });
    try {
      assert.ok(f.session.timeline); assert.equal(f.calls.includes('/api/refresh'), false);
      assert.equal(f.nodes.get('sync').attributes['aria-busy'], 'false');
      await f.nodes.get('sync').click();
      assert.equal(f.calls.includes('/api/refresh'), false); assert.equal(f.nodes.get('sync').attributes['aria-busy'], 'false');
      assert.equal(f.nodes.get('status-content').hidden, false);
      assert.match(f.nodes.get('status-detail').textContent, /VibeDays Skill/);
    } finally { f.pagehide(); }
  }
});
