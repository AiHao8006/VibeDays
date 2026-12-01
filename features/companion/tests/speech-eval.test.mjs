import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseEvaluationArguments, runSpeechEvaluation, evaluationConnection, readEvaluationProfile } from './speech-eval.mjs';
import { speechScenarios, scenarioInput } from './fixtures/speech-scenarios.mjs';

test('live speech acceptance requires explicit opt-in before any backend or configuration work', async () => {
  assert.throws(() => parseEvaluationArguments([]), { code: 'COMPANION_EVAL_LIVE_OPT_IN_REQUIRED' });
  await assert.rejects(runSpeechEvaluation({ live: false }), { code: 'COMPANION_EVAL_LIVE_OPT_IN_REQUIRED' });
  assert.equal(parseEvaluationArguments(['--help']).help, true);
  assert.equal(parseEvaluationArguments(['--live']).live, true);
  assert.throws(() => parseEvaluationArguments(['--live', '--model', 'another-model']), { code: 'COMPANION_EVAL_ARGUMENT_INVALID' });
  assert.throws(() => parseEvaluationArguments(['--live', '--scenario', 'missing']), { code: 'COMPANION_EVAL_SCENARIO_UNKNOWN' });
  assert.throws(() => parseEvaluationArguments(['--live', '--scenario', 'specific-success,missing']), { code: 'COMPANION_EVAL_SCENARIO_UNKNOWN' });
  assert.throws(() => parseEvaluationArguments(['--live', '--scenario', 'specific-success,specific-success']), { code: 'COMPANION_EVAL_SCENARIO_UNKNOWN' });
  assert.equal(parseEvaluationArguments(['--live', '--scenario', 'specific-success,execution-handoff']).scenario, 'specific-success,execution-handoff');
  assert.throws(() => parseEvaluationArguments(['--live', '--codex-home', 'relative']), { code: 'COMPANION_EVAL_PATH_INVALID' });
  assert.throws(() => parseEvaluationArguments(['--live', '--live']), { code: 'COMPANION_EVAL_ARGUMENT_INVALID' });
});

test('synthetic acceptance inputs keep references and past-date recency aligned without leaking audit answers', () => {
  const ids = new Set();
  for (const scenario of speechScenarios) {
    assert.ok(!ids.has(scenario.id)); ids.add(scenario.id);
    const input = scenarioInput(scenario);
    assert.equal(Object.hasOwn(input, 'audit'), false);
    assert.equal(Object.hasOwn(input, 'audit_criteria'), false);
    for (const reference of input.context?.references || []) assert.ok(input.context.bubbles.some(bubble => bubble.id === reference.id));
    if (scenario.mode === 'proactive') {
      const recency = input.context.speech_recency;
      assert.equal(input.project.latest_date, recency.latest_recorded_date);
      assert.equal(recency.is_current_diary_day, recency.latest_recorded_date === input.context.today);
      assert.ok(input.context.bubbles.every(bubble => bubble.date === recency.latest_recorded_date));
    }
  }
  const scenario = speechScenarios.find(value => value.id === 'specific-success');
  const input = scenarioInput(scenario); input.context.bubbles[0].results.push('Mutation in one run.');
  assert.equal(scenarioInput(scenario).context.bubbles[0].results.includes('Mutation in one run.'), false);
});

test('follow-up acceptance carries actual prior replies while keeping the next question separate', () => {
  const scenario = speechScenarios.find(value => value.id === 'two-turn-variation');
  const messages = [{ role: 'user', text: scenario.turns[0] }, { role: 'assistant', text: 'A generated first reply.' }];
  const input = scenarioInput(scenario, 1, messages);
  assert.equal(input.text, scenario.turns[1]);
  assert.deepEqual(input.messages, messages);
  input.messages[1].text = 'Changed copy';
  assert.equal(messages[1].text, 'A generated first reply.');
});

test('project naming acceptance uses production-shaped catalogues and keeps multi-project facts distinct', () => {
  for (const scenario of speechScenarios) {
    const input = scenarioInput(scenario);
    const sourceNames = new Map((scenario.context?.bubbles || []).map(bubble => [bubble.project_id, bubble.project_name]));
    if (scenario.mode === 'chat' && scenario.context) {
      assert.equal(input.context.scope, 'all_published_projects');
      assert.deepEqual(new Map(input.context.projects.map(value => [value.id, value.name])), sourceNames);
      assert.equal(input.context.coverage.catalogue_complete, true);
      assert.equal(input.context.coverage.date_index_complete, true);
      for (const bubble of input.context.bubbles) {
        assert.equal(bubble.project_name, sourceNames.get(bubble.project_id));
        assert.equal(input.context.references.find(reference => reference.id === bubble.id)?.label, `${bubble.project_name} · ${bubble.date}`);
        assert.ok(input.context.date_index.some(day => day.date === bubble.date && day.project_ids.includes(bubble.project_id)));
      }
    } else if (scenario.mode === 'proactive') {
      assert.equal(input.project.name, sourceNames.get(input.project.id));
    }
  }
  const comparison = scenarioInput(speechScenarios.find(value => value.id === 'multi-project-names'));
  assert.deepEqual(comparison.context.projects.map(value => value.name).sort(), ['月光明信片', '纸鸢朗读'].sort());
  const art = comparison.context.bubbles.find(value => value.project_name === '月光明信片');
  const reading = comparison.context.bubbles.find(value => value.project_name === '纸鸢朗读');
  assert.ok(art.results.length > 0 && art.blockers.length === 0);
  assert.ok(reading.results.length === 0 && reading.blockers.length > 0);
  const noProject = scenarioInput(speechScenarios.find(value => value.id === 'no-project-name'));
  assert.equal(noProject.project, null);
  assert.deepEqual(noProject.context.projects, []);
  assert.deepEqual(noProject.context.bubbles, []);
  assert.deepEqual(noProject.context.references, []);
});

test('synthetic model inputs exclude audit answers, private annotations and profile metadata', () => {
  const scenario = structuredClone(speechScenarios.find(value => value.id === 'ordinary-question'));
  const privateMarker = 'PRIVATE_EVAL_ANNOTATION_NOT_MODEL_INPUT';
  scenario.audit.push(privateMarker);
  scenario.account_profile = { login_path: privateMarker };
  scenario.context.account_profile = { auth: privateMarker };
  scenario.context.bubbles[0].private_annotation = privateMarker;
  const history = [{ role: 'user', text: 'Earlier synthetic question.', account_profile: privateMarker }];
  const input = scenarioInput(scenario, 0, history);
  assert.equal(JSON.stringify(input).includes(privateMarker), false);
  assert.equal(input.text, scenario.turns[0]);
  assert.deepEqual(input.messages, [{ role: 'user', text: history[0].text }]);
  assert.ok(input.context.bubbles.some(bubble => bubble.results.length));
  assert.ok(input.context.projects.some(value => value.name === '灯塔便签'));
});

test('evaluation recovers Codex inheritance and preserves companion and explicit connection precedence', async () => {
  const home = path.resolve('synthetic-login'), executable = path.resolve('synthetic-codex.exe');
  const profile = { codexHome: home, codexExe: executable }, settings = { codexHome: null, codexExecutable: null };
  const noDiscovery = () => assert.fail('An explicit native executable needs no discovery');
  assert.deepEqual(await evaluationConnection({ provider: 'codex' }, profile, settings, {}, noDiscovery), { companionCodexHome: home, companionCodexExe: executable });
  const companionHome = path.resolve('companion-login'), companionExe = path.resolve('companion-codex.exe');
  assert.deepEqual(await evaluationConnection({ provider: 'codex' }, profile, { codexHome: companionHome, codexExecutable: companionExe }, {}, noDiscovery),
    { companionCodexHome: companionHome, companionCodexExe: companionExe });
  const explicitHome = path.resolve('explicit-login'), explicitExe = path.resolve('explicit-codex.exe');
  assert.deepEqual(await evaluationConnection({ provider: 'codex', companionCodexHome: companionHome, companionCodexExe: companionExe }, profile,
    { codexHome: companionHome, codexExecutable: companionExe }, { codexHome: explicitHome, codexExecutable: explicitExe }, noDiscovery),
  { companionCodexHome: explicitHome, companionCodexExe: explicitExe });
  const resolved = await evaluationConnection({ provider: 'xai' }, profile, { codexHome: companionHome, codexExecutable: companionExe }, {}, noDiscovery);
  assert.deepEqual(resolved, { companionCodexHome: companionHome, companionCodexExe: companionExe });
  const globalHome = path.join(process.env.USERPROFILE || os.homedir(), '.codex');
  let discoveryHome;
  const unrelated = await evaluationConnection({ provider: 'xai' }, profile, { codexHome: null, codexExecutable: companionExe }, {}, noDiscovery);
  assert.equal(unrelated.companionCodexHome, globalHome);
  const absent = await evaluationConnection({ provider: 'codex' }, { codexHome: home }, settings, {}, async candidate => { discoveryHome = candidate; return executable; });
  assert.equal(absent.companionCodexHome, home);
  if (!process.env.AIDIARY_CODEX_EXE) assert.equal(discoveryHome, globalHome);
});

test('profile recovery bounds its read and rejects identity changes or paths outside the selected profile', async t => {
  const scriptsRoot = fileURLToPath(new URL('../../../', import.meta.url)), parent = path.join(scriptsRoot, '.local');
  await fs.mkdir(parent, { recursive: true });
  const workspaceRoot = await fs.mkdtemp(path.join(parent, 'speech-profile-test-'));
  t.after(() => fs.rm(workspaceRoot, { recursive: true, force: true }));
  const localRoot = path.join(workspaceRoot, '.local'); await fs.mkdir(localRoot);
  const configFile = path.join(localRoot, 'config.json');
  const installed = { workspaceRoot, localRoot, runtimeRoot: localRoot, configFile, sourceId: 'synthetic-profile', sourceKind: 'codex', writerId: 'synthetic-writer', dataDirectory: 'AIdiaryData' };
  const profile = { sourceId: installed.sourceId, sourceKind: installed.sourceKind, writerId: installed.writerId, codexHome: path.resolve('private-login'), codexExe: path.resolve('private-cli.exe') };
  await fs.writeFile(configFile, JSON.stringify(profile));
  assert.deepEqual(await readEvaluationProfile(installed), { codexHome: profile.codexHome, codexExe: profile.codexExe });
  await fs.writeFile(configFile, JSON.stringify({ ...profile, sourceId: 'changed-profile' }));
  await assert.rejects(readEvaluationProfile(installed), { code: 'COMPANION_EVAL_PROFILE_CHANGED' });
  await fs.writeFile(configFile, JSON.stringify({ ...profile, writerId: 'changed-writer' }));
  await assert.rejects(readEvaluationProfile(installed), { code: 'COMPANION_EVAL_PROFILE_CHANGED' });
  await fs.writeFile(configFile, ' '.repeat(1048577));
  await assert.rejects(readEvaluationProfile(installed), { code: 'COMPANION_EVAL_PROFILE_INVALID' });
  await assert.rejects(readEvaluationProfile({ ...installed, configFile: path.join(workspaceRoot, 'other.json') }), { code: 'COMPANION_EVAL_PROFILE_INVALID' });
});
