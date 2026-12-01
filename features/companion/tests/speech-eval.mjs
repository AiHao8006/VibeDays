// Explicit live-model acceptance, excluded from ordinary *.test.mjs discovery.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { speechScenarios, scenarioInput } from './fixtures/speech-scenarios.mjs';

const scriptsRoot = fileURLToPath(new URL('../../../', import.meta.url));
const help = 'Usage: node features/companion/tests/speech-eval.mjs --live [--scenario ID[,ID...]] [--codex-home ABSOLUTE_PATH] [--codex-executable ABSOLUTE_NATIVE_FILE]\nCalls the saved companion Luna model with synthetic records only; writes private results under .local/companion-speech-evals/.\n';
const fail = code => Object.assign(new Error(code), { code });

export function parseEvaluationArguments(args) {
  const options = { live: false, help: false, scenario: null, codexHome: null, codexExecutable: null };
  const fields = { '--scenario': 'scenario', '--codex-home': 'codexHome', '--codex-executable': 'codexExecutable' };
  const seen = new Set();
  for (let at = 0; at < args.length; at++) {
    const flag = args[at];
    if (seen.has(flag)) throw fail('COMPANION_EVAL_ARGUMENT_INVALID');
    seen.add(flag);
    if (flag === '--live') options.live = true;
    else if (flag === '--help') options.help = true;
    else if (fields[flag] && args[at + 1] && !args[at + 1].startsWith('--')) options[fields[flag]] = args[++at];
    else throw fail('COMPANION_EVAL_ARGUMENT_INVALID');
  }
  if (!options.help && !options.live) throw fail('COMPANION_EVAL_LIVE_OPT_IN_REQUIRED');
  selectedScenarios(options.scenario);
  for (const key of ['codexHome', 'codexExecutable']) if (options[key] && !path.isAbsolute(options[key])) throw fail('COMPANION_EVAL_PATH_INVALID');
  if (options.codexExecutable && /\.(?:cmd|bat)$/iu.test(options.codexExecutable)) throw fail('COMPANION_EVAL_PATH_INVALID');
  return options;
}

function selectedScenarios(selection) {
  const ids = selection ? selection.split(',') : null;
  if (ids && (new Set(ids).size !== ids.length || ids.some(id => !speechScenarios.some(scenario => scenario.id === id)))) throw fail('COMPANION_EVAL_SCENARIO_UNKNOWN');
  return speechScenarios.filter(scenario => !ids || ids.includes(scenario.id));
}

/** Recover only read-only profile connection fields hidden by viewer configuration. */
export async function readEvaluationProfile(installed) {
  const { companionPrivatePath } = await import('../backend/settings.mjs');
  if (!/^[a-z][a-z0-9-]{0,79}$/u.test(installed.sourceId || '') || !installed.configFile || !installed.localRoot) throw fail('COMPANION_EVAL_PROFILE_INVALID');
  const localRoot = path.resolve(installed.localRoot), file = path.resolve(installed.configFile);
  if (![path.join(localRoot, 'config.json'), path.join(localRoot, 'profiles', installed.sourceId + '.json')].includes(file)) throw fail('COMPANION_EVAL_PROFILE_INVALID');
  await companionPrivatePath(installed, file);
  let handle;
  try { handle = await fs.open(file, 'r'); }
  catch (error) {
    // An unconfigured read-only installation intentionally has no profile.
    if (error.code === 'ENOENT' && installed.sourceId === 'viewer' && installed.sourceKind === 'viewer' && !installed.writerId) return null;
    throw fail('COMPANION_EVAL_PROFILE_CHANGED');
  }
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size > 1048576) throw fail('COMPANION_EVAL_PROFILE_INVALID');
    const buffer = Buffer.alloc(before.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const bytes = buffer.subarray(0, bytesRead), after = await handle.stat(), named = await fs.stat(file).catch(() => null);
    if (bytes.length > 1048576 || before.size !== bytes.length || [after, named].some(value => !value || !value.isFile()
      || value.size !== before.size || value.mtimeMs !== before.mtimeMs || value.ctimeMs !== before.ctimeMs || value.ino !== before.ino || value.dev !== before.dev)) throw fail('COMPANION_EVAL_PROFILE_CHANGED');
    let profile;
    try { profile = JSON.parse(bytes.toString('utf8')); } catch { throw fail('COMPANION_EVAL_PROFILE_INVALID'); }
    if (!profile || typeof profile !== 'object' || Array.isArray(profile)) throw fail('COMPANION_EVAL_PROFILE_INVALID');
    const expectedRuntime = profile.runtimeMode === 'root' ? localRoot
      : profile.runtimeProfile || file !== path.join(localRoot, 'config.json') ? path.join(localRoot, 'profiles', profile.sourceId || '') : localRoot;
    if (profile.sourceId !== installed.sourceId || profile.writerId !== installed.writerId
      || profile.sourceKind && profile.sourceKind !== installed.sourceKind
      || profile.runtimeProfile && profile.runtimeProfile !== profile.sourceId
      || profile.runtimeMode && !['root', 'profile'].includes(profile.runtimeMode)
      || expectedRuntime !== path.resolve(installed.runtimeRoot)
      || (profile.dataDirectory ?? 'AIdiaryData') !== installed.dataDirectory) throw fail('COMPANION_EVAL_PROFILE_CHANGED');
    return { codexHome: profile.codexHome ?? null, codexExe: profile.codexExe ?? null };
  } finally { await handle.close(); }
}

export async function evaluationConnection(installed, profile, settings, options = {}, findExecutable = null) {
  const globalHome = path.join(process.env.USERPROFILE || os.homedir(), '.codex'), codexProvider = installed.provider === 'codex';
  const codexHome = options.codexHome || settings.codexHome || installed.companionCodexHome || installed.codexHome
    || (codexProvider ? profile?.codexHome : null) || globalHome;
  let codexExe = options.codexExecutable || settings.codexExecutable || installed.companionCodexExe || installed.codexExe
    || (codexProvider ? profile?.codexExe : null) || process.env.AIDIARY_CODEX_EXE || null;
  if (!codexExe) {
    const discover = findExecutable || (await import('../../../processing/backends/codex-cli/runtime.mjs')).findCodexExecutable;
    // loadConfig discovers the diary CLI from the original global home; the
    // independent companion otherwise discovers from its effective login home.
    codexExe = await discover(codexProvider ? globalHome : codexHome);
  }
  if (typeof codexHome !== 'string' || !path.isAbsolute(codexHome) || /[\u0000-\u001f]/u.test(codexHome)
    || codexExe != null && (typeof codexExe !== 'string' || !path.isAbsolute(codexExe) || /[\u0000-\u001f]|\.(?:cmd|bat)$/iu.test(codexExe))) throw fail('COMPANION_EVAL_PATH_INVALID');
  return { companionCodexHome: codexHome, companionCodexExe: codexExe };
}

async function receiptFiles(root) {
  const files = [];
  for (const scope of await fs.readdir(root, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; })) {
    if (!scope.isDirectory() || !/^[a-f0-9]{64}$/u.test(scope.name)) continue;
    const directory = path.join(root, scope.name, 'receipts');
    for (const entry of await fs.readdir(directory, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; })) {
      if (entry.isFile() && /^[a-f0-9-]+\.json$/u.test(entry.name)) files.push(path.join(directory, entry.name));
    }
  }
  return files;
}

// Do not place account identities or failure diagnostics in the review bundle.
async function reviewReceipts(root, seen) {
  const rows = [];
  const fields = ['id', 'provider', 'authentication_verified', 'model_verification', 'model', 'reasoning_effort', 'execution_profile',
    'prompt_version', 'strategy_version', 'prompt_sha256', 'schema_hash', 'prompt_bytes', 'model_instructions_sha256', 'model_instructions_bytes', 'total_prompt_bytes', 'started_at', 'finished_at', 'elapsed_ms', 'success', 'exit_code', 'category'];
  for (const file of await receiptFiles(root)) if (!seen.has(file)) {
    seen.add(file);
    const receipt = JSON.parse(await fs.readFile(file, 'utf8'));
    rows.push(Object.fromEntries(fields.filter(field => receipt[field] !== undefined).map(field => [field, receipt[field]])));
  }
  return rows;
}

export async function runSpeechEvaluation(options) {
  // Guard before configuration reads, runtime writes or backend imports.
  if (options?.live !== true) throw fail('COMPANION_EVAL_LIVE_OPT_IN_REQUIRED');
  const scenarios = selectedScenarios(options.scenario);
  if (!scenarios.length) throw fail('COMPANION_EVAL_SCENARIO_UNKNOWN');
  const { loadConfig } = await import('../../../core/common.mjs');
  const { readCompanionSettings, applyCompanionSettings, companionPrivatePath } = await import('../backend/settings.mjs');
  const { generateCompanionReply } = await import('../backend/luna.mjs');
  // Only configuration/preferences are read. No timeline, diary or original history reader is used.
  const installed = await loadConfig({ readOnly: true, roots: { scriptsRoot, workspaceRoot: path.dirname(scriptsRoot) } });
  const savedSettings = await readCompanionSettings(installed);
  const connection = await evaluationConnection(installed, await readEvaluationProfile(installed), savedSettings, options);
  const runId = `${new Date().toISOString().replace(/[:.]/gu, '-')}-${randomUUID()}`;
  const runRoot = await companionPrivatePath(installed, path.join(scriptsRoot, '.local', 'companion-speech-evals', runId));
  const config = { workspaceRoot: installed.workspaceRoot, scriptsRoot, localRoot: path.join(runRoot, 'local'), runtimeRoot: path.join(runRoot, 'runtime'),
    sourceId: 'companion-speech-eval', sourceKind: 'codex', timezone: 'Asia/Shanghai', dayBoundaryHour: 4, maxPromptBytes: 131072,
    ...connection };
  await applyCompanionSettings(config, { ...savedSettings,
    ...(options.codexHome ? { codexHome: options.codexHome } : {}), ...(options.codexExecutable ? { codexExecutable: options.codexExecutable } : {}) });
  const hash = value => createHash('sha256').update(value).digest('hex');
  const report = { schema_version: 1, run_id: runId, synthetic_only: true, review_status: 'independent_audit_required', started_at: new Date().toISOString(),
    prompt_file_sha256: hash(await fs.readFile(new URL('../prompts/companion.txt', import.meta.url))),
    response_schema_sha256: hash(await fs.readFile(new URL('../schemas/response.schema.json', import.meta.url))),
    configured: Object.fromEntries(['model', 'reasoning', 'timeoutMs', 'maxPromptBytes'].map(key => [key, savedSettings[key]])), scenarios: [] };
  const output = path.join(runRoot, 'results.json'), seen = new Set(), controller = new AbortController();
  const abort = () => controller.abort();
  process.once('SIGINT', abort); process.once('SIGTERM', abort);
  const persist = async () => fs.writeFile(output, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  await persist();
  process.stdout.write(`Private results: ${output}\n`);
  try {
    for (const scenario of scenarios) {
      const row = { id: scenario.id, audit_criteria: scenario.audit, turns: [] };
      report.scenarios.push(row);
      const messages = [], count = scenario.mode === 'chat' ? scenario.turns.length : 1;
      for (let turn = 0; turn < count; turn++) {
        const input = scenarioInput(scenario, turn, messages), result = { turn: turn + 1, input };
        row.turns.push(result);
        try {
          // No injected producer: production isolation, receipt and schema checks apply.
          result.reply = await generateCompanionReply(config, { ...input, signal: controller.signal });
          if (scenario.mode === 'chat') messages.push({ role: 'user', text: input.text }, { role: 'assistant', text: result.reply.text });
        } catch (error) { result.error = { code: error.code || 'COMPANION_EVAL_FAILED', category: error.category || 'unknown' }; }
        result.receipts = await reviewReceipts(path.join(config.runtimeRoot, 'features', 'companion', 'luna'), seen);
        await persist();
        process.stdout.write(`${scenario.id} ${turn + 1}/${count}: ${result.reply ? `${result.reply.model}/${result.reply.reasoning_effort}` : result.error.code}\n`);
        if (result.error || controller.signal.aborted) break;
      }
      if (controller.signal.aborted) break;
    }
  } finally {
    process.removeListener('SIGINT', abort); process.removeListener('SIGTERM', abort);
    report.finished_at = new Date().toISOString();
    report.generation_complete = report.scenarios.length === scenarios.length && report.scenarios.every((row, at) => row.turns.length === (scenarios[at].mode === 'chat' ? scenarios[at].turns.length : 1) && row.turns.every(turn => turn.reply && !turn.error));
    await persist();
  }
  return { output, complete: report.generation_complete };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const options = parseEvaluationArguments(process.argv.slice(2));
    if (options.help) process.stdout.write(help);
    else if (!(await runSpeechEvaluation(options)).complete) process.exitCode = 1;
  } catch (error) { process.stderr.write(`${error.code || 'COMPANION_EVAL_FAILED'}\n${help}`); process.exitCode = 1; }
}
