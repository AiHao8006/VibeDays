import test from 'node:test';
import assert from 'node:assert/strict';
import { scriptVersionWarning, withScriptVersion, writeScriptVersionWarning } from '../app/script-version-notice.mjs';
import { runCollectorCommand } from '../app/records-command.mjs';
import { runAgentCommand } from '../app/commands-agent.mjs';
import { harness } from './helpers/web-app.mjs';

const warning = { schema_version: 1, state: 'warning', warning: true, code: 'SCRIPT_VERSION_BEHIND', local_revision: 'a'.repeat(40), required_revisions: ['b'.repeat(40)], agent_action: 'ask_user_to_update', update_action: 'update-scripts' };

test('version warnings preserve accepted upload results and expose a concrete Agent question', async () => {
  const accepted = { state: 'completed', pending: false, uploaded: 2 };
  const result = withScriptVersion(accepted, warning);
  assert.equal(result.state, 'completed'); assert.equal(result.pending, false); assert.equal(result.uploaded, 2);
  assert.equal(result.agent_action, 'ask_user_to_update'); assert.match(result.agent_prompt, /Would you like to update/);
  const output = [];
  writeScriptVersionWarning({ sync: result }, text => output.push(text));
  assert.equal(output.length, 1); assert.match(output[0], /\[WARNING\].*Uploads continue/);
  assert.equal(scriptVersionWarning({ upload: result }), warning);
  assert.equal(scriptVersionWarning({ script_version: { warning: false }, upload: result, sync: result }), null);
  writeScriptVersionWarning({ script_version: { warning: false } }, text => output.push(text));
  assert.equal(output.length, 1);
});

test('collector status and Linux watcher retain warning state independently of transfer success', async () => {
  const config = { records: { enabled: true, intervalMs: 5000, endpoints: [] } };
  const status = await runCollectorCommand(['status'], {}, { config, readScriptVersionStatus: async () => warning });
  assert.equal(status.state, 'configured'); assert.equal(status.script_version, warning);
  const observed = [], notices = [];
  const result = await runCollectorCommand(['watch'], {}, { config, platform: 'linux', writeWarning: text => notices.push(text), onResult: value => observed.push(value), collectorWatch: async (selected, dependencies) => {
    assert.equal(selected, config);
    await dependencies.onResult({ state: 'completed', pending: false, script_version: warning });
    return { state: 'stopped' };
  } });
  assert.equal(result.state, 'stopped'); assert.equal(observed[0].state, 'completed'); assert.equal(observed[0].pending, false);
  assert.equal(notices.length, 1); assert.match(notices[0], /\[WARNING\]/);
});

test('an unpersisted warning survives until a newer successful check proves every required commit', () => {
  const failed = { ...warning, persistence_error: true, checked_at: '2026-11-26T12:00:00.000Z' };
  const live = { state: 'current', warning: false, check_available: true, checked_at: '2026-11-26T11:59:00.000Z' };
  const result = { state: 'completed', pending: false, script_version: live, upload: { script_version: failed } };
  assert.equal(scriptVersionWarning(result), failed);
  for (const checked_at of [undefined, 'invalid', failed.checked_at]) assert.equal(scriptVersionWarning({ ...result, script_version: { ...live, checked_at } }), failed);
  const newer = { ...live, checked_at: '2026-11-26T12:01:00.000Z' };
  assert.equal(scriptVersionWarning({ ...result, script_version: { ...newer, check_available: false } }), failed);
  assert.equal(scriptVersionWarning({ ...result, script_version: { ...newer, persistence_error: true } }), failed);
  assert.equal(scriptVersionWarning({ ...result, script_version: newer }), failed);
  const proved = { ...newer, contained_revisions: [...failed.required_revisions] };
  assert.equal(scriptVersionWarning({ ...result, script_version: proved }), null);
  assert.equal(scriptVersionWarning({ ...result, script_version: { ...newer, local_revision: failed.required_revisions[0] } }), null);
  const partiallyProven = { ...failed, required_revisions: [...failed.required_revisions, 'c'.repeat(40)] };
  assert.equal(scriptVersionWarning({ ...result, script_version: proved, upload: { script_version: partiallyProven } }), partiallyProven);
  const untimed = { ...failed, checked_at: undefined };
  assert.equal(scriptVersionWarning({ ...result, script_version: proved, upload: { script_version: untimed } }), untimed);
});

test('Agent collector interaction carries persistent warning and update question without changing status', async () => {
  const result = await runAgentCommand(['collector', 'status'], { readScriptVersionStatus: async () => warning });
  assert.equal(result.agent_action, 'ask_user_to_update'); assert.match(result.agent_prompt, /update.*now\?/);
  assert.equal(result.script_version.warning, true);
});

test('Agent service results ask about unpersisted nested warnings until a newer check proves containment', async () => {
  const failed = { ...warning, persistence_error: true, checked_at: '2026-11-26T12:00:00.000Z' };
  const live = { state: 'current', warning: false, check_available: true, checked_at: '2026-11-26T11:59:00.000Z' };
  for (const scope of ['upload', 'sync']) {
    const accepted = { state: 'running', [scope]: { state: 'completed', pending: false, script_version: failed } };
    const dependencies = { desktopControl: async () => accepted, readScriptVersionStatus: async () => live };
    const result = await runAgentCommand(['service', 'status'], dependencies);
    assert.equal(result.state, 'running'); assert.equal(result[scope].pending, false);
    assert.equal(result.script_version, failed);
    assert.equal(result.agent_action, 'ask_user_to_update'); assert.match(result.agent_prompt, /Would you like to update/);
    const newer = { ...live, checked_at: '2026-11-26T12:01:00.000Z' };
    const unproven = await runAgentCommand(['service', 'status'], { ...dependencies, readScriptVersionStatus: async () => newer });
    assert.equal(unproven.script_version, failed); assert.equal(unproven.agent_action, 'ask_user_to_update');
    const cleared = await runAgentCommand(['service', 'status'], { ...dependencies, readScriptVersionStatus: async () => ({ ...newer, contained_revisions: [...failed.required_revisions] }) });
    assert.equal(cleared, accepted); assert.equal(cleared.agent_action, undefined);
  }
});

test('the frontend sync log and button keep bilingual advisory warnings while uploads remain available', async () => {
  for (const uiLanguage of ['en', 'zh']) {
    const initialStatus = { state: 'completed', timeline_revision: 'one', source_epoch: 'four', sync: { state: 'synced', pending: false }, script_version: warning };
    const f = await harness({ uiLanguage, initialStatus });
    await f.turn();
    assert.match(f.nodes.get('status-detail').textContent, /Warning:|警告：/);
    assert.match(f.nodes.get('sync').attributes.title, /Uploads continue|上传继续/);
    assert.equal(f.nodes.get('sync').disabled, false);
    assert.equal(f.nodes.get('sync').attributes['aria-busy'], 'false');
    f.status = { ...initialStatus, state: 'idle' }; await f.session.poll(true);
    assert.match(f.nodes.get('status-detail').textContent, /Warning:|警告：/);
    f.status = { ...initialStatus, script_version: { ...warning, state: 'current', warning: false }, upload: { script_version: warning }, sync: { ...initialStatus.sync, script_version: warning } }; await f.session.poll(true);
    assert.doesNotMatch(f.nodes.get('status-detail').textContent, /Warning:|警告：/);
    assert.equal(f.nodes.get('sync').getAttribute('title'), null);
  }
});

test('frontend and tray retain a failed warning write until a newer check proves containment', async () => {
  for (const uiLanguage of ['en', 'zh']) {
    const failed = { ...warning, persistence_error: true, checked_at: '2026-11-26T12:00:00.000Z' };
    const live = { state: 'current', warning: false, check_available: true, checked_at: '2026-11-26T11:59:00.000Z' };
    const initialStatus = { state: 'completed', timeline_revision: 'one', source_epoch: 'four', sync: { state: 'synced', pending: false, script_version: failed }, upload: { state: 'completed', pending: false }, script_version: live };
    const f = await harness({ uiLanguage, initialStatus });
    const retainsWarning = () => {
      assert.equal(scriptVersionWarning(fixtureStatus)?.warning, true);
      assert.match(f.nodes.get('status-detail').textContent, /Warning:|警告：/);
      assert.equal(f.nodes.get('sync').disabled, false);
    };
    let fixtureStatus = initialStatus;
    retainsWarning();
    fixtureStatus = { ...initialStatus, script_version: { ...live, checked_at: undefined } };
    f.status = fixtureStatus; await f.session.poll(true); retainsWarning();
    fixtureStatus = { ...initialStatus, script_version: { ...live, checked_at: '2026-11-26T12:01:00.000Z', check_available: false } };
    f.status = fixtureStatus; await f.session.poll(true); retainsWarning();
    fixtureStatus = { ...initialStatus, script_version: { ...live, checked_at: '2026-11-26T12:01:00.000Z' } };
    f.status = fixtureStatus; await f.session.poll(true); retainsWarning();
    fixtureStatus = { ...fixtureStatus, script_version: { ...fixtureStatus.script_version, contained_revisions: [...failed.required_revisions] } };
    f.status = fixtureStatus; await f.session.poll(true);
    assert.equal(scriptVersionWarning(fixtureStatus), null);
    assert.doesNotMatch(f.nodes.get('status-detail').textContent, /Warning:|警告：/);
    assert.equal(f.nodes.get('sync').getAttribute('title'), null);
  }
});
