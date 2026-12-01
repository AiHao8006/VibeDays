import { prepareCodexHome } from './runtime.mjs';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dayBoundaryMetadata, modelSettings } from '../../../core/common.mjs';
import { safeCandidate } from '../../diagnostics.mjs';
import { DAILY_PROMPT_VERSION as PROMPT_VERSION, COVERAGE_STRATEGY_VERSION as STRATEGY_VERSION } from '../../protocol.mjs';
import { validateReceipt } from '../../receipt.mjs';
import { throwIfCancelled, cancellationError, signalFor } from '../../../core/cancellation.mjs';
import { isLunaModel } from '../../luna-policy.mjs';
import { resolveLunaModel } from './models.mjs';
const MODEL = 'gpt-6-luna', REASONING = 'high';
const DEFAULT_SCHEMA = fileURLToPath(new URL('../../../schemas/summary.schema.json', import.meta.url));
export const DISABLED_SUMMARY_FEATURES = Object.freeze(['shell_tool', 'unified_exec', 'unified_exec_tty', 'multi_agent', 'apps', 'plugins', 'browser_use', 'computer_use', 'image_generation', 'view_image', 'goals']);
export const CHAT_ONLY_REQUIRED_FEATURES = Object.freeze(['shell_tool', 'unified_exec', 'unified_exec_tty', 'code_mode_host', 'hooks', 'apps', 'plugins', 'browser_use', 'computer_use', 'image_generation', 'view_image', 'goals', 'multi_agent', 'memories', 'skill_search']);
export const DISABLED_CHAT_FEATURES = Object.freeze([...new Set([...CHAT_ONLY_REQUIRED_FEATURES, 'code_mode', 'code_mode_only', 'multi_agent_v2', 'multi_agent_v2_dynamic_tools', 'browser_use_external', 'browser_use_full_cdp_access', 'in_app_browser', 'in_app_chat', 'in_app_local_automation', 'skill_mcp_dependency_install', 'sleep_tool', 'request_permissions_tool', 'tool_suggest', 'recommended_plugins', 'remote_plugin', 'workspace_dependencies', 'deferred_executor', 'runtime_agent_instances', 'standalone_web_search', 'current_time_reminder', 'token_budget'])]);
function hash(value) { return createHash('sha256').update(value).digest('hex'); }
function bytes(value) { return Buffer.byteLength(value, 'utf8'); }
function invocationReasoning(executionProfile, reasoningEffort) {
  if (!['summary', 'chat-only'].includes(executionProfile)) throw fail('CODEX_EXECUTION_PROFILE_INVALID', 'configuration');
  const reasoning = reasoningEffort ?? REASONING;
  if (reasoning !== REASONING && !(executionProfile === 'chat-only' && reasoning === 'low')) throw fail('CODEX_REASONING_PROFILE_INVALID', 'configuration');
  return reasoning;
}
function fail(code, category = 'validation') {
  const error = new Error(`Diary summarization failed: ${code}`);
  error.code = code;
  error.category = category;
  return error;
}
function assertInside(config, location) {
  if (!config.workspaceRoot || !location) throw fail('MISSING_LOCAL_PATH', 'configuration');
  const root = path.resolve(config.workspaceRoot);
  const target = path.resolve(location);
  const relative = path.relative(root, target);
  if (relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) {
    throw fail('PATH_OUTSIDE_WORKSPACE', 'configuration');
  }
  return target;
}
async function writeJson(target, value) {
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await fs.rename(temporary, target);
  } finally { await fs.rm(temporary, { force: true }).catch(() => {}); }
}
function maximum(config) {
  const limit = config.maxPromptBytes ?? 131072;
  if (!Number.isInteger(limit) || limit < 2048 || limit > 131072) throw fail('INVALID_PROMPT_BUDGET', 'configuration');
  return limit;
}
function instructionOption(file, executionProfile) {
  if (file == null) return null;
  if (executionProfile !== 'chat-only' || typeof file !== 'string' || !path.isAbsolute(file)
    || file.length > 4096 || /[\u0000-\u001f]/u.test(file) || !file.isWellFormed()) throw fail('CODEX_MODEL_INSTRUCTIONS_INVALID', 'configuration');
  return file;
}
async function readModelInstructions(config, file, promptBytes) {
  if (!file) return null;
  const target = assertInside(config, file), remaining = maximum(config) - promptBytes;
  const same = (one, two) => two?.isFile() && ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].every(key => one[key] === two[key]);
  const inspect = async () => {
    let current = path.resolve(config.workspaceRoot), info;
    for (const part of ['', ...path.relative(current, target).split(path.sep)]) {
      if (part) current = path.join(current, part);
      info = await fs.lstat(current);
      if (info.isSymbolicLink()) throw fail('CODEX_MODEL_INSTRUCTIONS_INVALID', 'configuration');
    }
    return info;
  };
  let handle;
  try {
    const named = await inspect();
    handle = await fs.open(target, 'r');
    const before = await handle.stat();
    if (!same(named, before)) throw fail('CODEX_MODEL_INSTRUCTIONS_INVALID', 'configuration');
    if (before.size > remaining) throw fail('PROMPT_EXCEEDS_BUDGET');
    const buffer = Buffer.alloc(before.size + 1), { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== before.size || !same(before, await handle.stat()) || !same(before, await inspect())) throw fail('CODEX_MODEL_INSTRUCTIONS_INVALID', 'configuration');
    return { file: target, sha256: hash(buffer.subarray(0, bytesRead)), bytes: bytesRead };
  } catch (error) {
    if (['PROMPT_EXCEEDS_BUDGET', 'CODEX_MODEL_INSTRUCTIONS_INVALID'].includes(error.code)) throw error;
    throw fail('CODEX_MODEL_INSTRUCTIONS_INVALID', 'configuration');
  } finally { await handle?.close(); }
}
function safeUsage(value) {
  const result = {};
  if (value && typeof value === 'object') for (const [key, amount] of Object.entries(value)) {
    if (/^[a-z_]{1,60}$/.test(key) && typeof amount === 'number' && Number.isFinite(amount) && amount >= 0) result[key] = amount;
  }
  return result;
}
export function classifyCodexFailure(details) {
  if (/unauthori[sz]ed|authentication|not authenticated|login required|invalid.*token|expired.*token|401/i.test(details)) return 'authentication';
  if (/unexpected argument|unknown argument|unrecognized (?:argument|option)|invalid.*(?:schema|config)|schema.*invalid/i.test(details)) return 'configuration';
  if (/model.*(?:not found|not supported|does not exist|not available (?:for|with)|no access)|unknown model/i.test(details)) return 'model_unavailable';
  if (/usage limit|insufficient[_ ]quota|quota.*(?:exceeded|exhausted)|(?:insufficient|exhausted|no remaining).*credits|credits.*exhausted/i.test(details)) return 'usage_limit';
  if (/rate.?limit|429/i.test(details)) return 'rate_limit';
  if (/timed? out|timeout|stream disconnected|connection (?:reset|refused|closed)|502|503|504/i.test(details)) return 'transient';
  return 'process';
}
export function buildCodexEnvironment(config, { executionProfile = 'summary' } = {}) {
  const runtimeRoot = assertInside(config, config.runtimeRoot), codexHome = assertInside(config, config.isolatedCodexHome);
  const temporary = assertInside(config, path.join(config.taskScratchRoot || runtimeRoot, 'tmp'));
  const cache = assertInside(config, path.join(config.taskScratchRoot || runtimeRoot, 'child-cache'));
  const inherited = /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|PROGRAMDATA|PROGRAMFILES(?:\(X86\))?|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|LANG|LC_ALL|LC_CTYPE|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS)$/i;
  const env = executionProfile === 'chat-only' ? Object.fromEntries(Object.entries(process.env).filter(([name]) => inherited.test(name))) : { ...process.env };
  const isolatedNames = new Set(['CODEX_HOME', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME']);
  // Environment names are case-insensitive on Windows. Do not mutate the parent.
  for (const key of Object.keys(env)) if (/^(?:OPENAI_API_KEY|CODEX_API_KEY|XAI_API_KEY)$/i.test(key) || isolatedNames.has(key.toUpperCase())) delete env[key];
  return { ...env, CODEX_HOME: codexHome, TEMP: temporary, TMP: temporary, TMPDIR: temporary, HOME: codexHome, USERPROFILE: codexHome, APPDATA: path.join(cache, 'roaming'), LOCALAPPDATA: path.join(cache, 'local'), XDG_CACHE_HOME: cache, XDG_CONFIG_HOME: codexHome, XDG_DATA_HOME: codexHome };
}

export function buildCodexArgs(schemaPath = DEFAULT_SCHEMA, capabilities = null, { executionProfile = 'summary', reasoningEffort, model = MODEL, modelInstructionsFile = null } = {}) {
  const reasoning = invocationReasoning(executionProfile, reasoningEffort);
  const instructions = instructionOption(modelInstructionsFile, executionProfile);
  if (!isLunaModel(model)) throw fail('CODEX_LUNA_MODEL_REQUIRED', 'configuration');
  const chat = executionProfile === 'chat-only';
  if (chat && (!capabilities?.noDaemon || CHAT_ONLY_REQUIRED_FEATURES.some(feature => !capabilities.features.includes(feature)))) throw fail('CODEX_CHAT_ONLY_UNAVAILABLE', 'configuration');
  const candidates = chat ? DISABLED_CHAT_FEATURES : DISABLED_SUMMARY_FEATURES;
  const disabled = capabilities ? candidates.filter(feature => capabilities.features.includes(feature)) : candidates;
  const chatConfig = chat ? ['web_search="disabled"', 'tools.update_plan.enabled=false', 'tools.experimental_request_user_input.enabled=false', 'skills.include_instructions=false', 'skills.bundled.enabled=false', 'mcp_servers={}', 'memories.generate_memories=false', 'memories.use_memories=false', 'memories.dedicated_tools=false', 'project_doc_max_bytes=0',
    ...(instructions ? [`model_instructions_file=${JSON.stringify(instructions)}`] : [])].flatMap(value => ['-c', value]) : [];
  return [...(!capabilities || capabilities.noDaemon ? ['--no-daemon'] : []), '-a', 'never', ...disabled.flatMap(feature => ['--disable', feature]), 'exec', '--ephemeral', '--ignore-user-config', '--ignore-rules', '-m', model, '-c', `model_reasoning_effort="${reasoning}"`, '-c', 'cli_auth_credentials_store="file"', ...chatConfig, '--sandbox', 'read-only', '--output-schema', path.resolve(schemaPath), '--json', '-'];
}

export function parseCodexCapabilities(globalHelp, execHelp, featureList) {
  for (const flag of ['--ephemeral', '--ignore-user-config', '--ignore-rules', '--output-schema', '--json', '--sandbox']) {
    if (!execHelp.includes(flag)) throw fail('CODEX_REQUIRED_FLAGS_MISSING', 'configuration');
  }
  const features = featureList.split(/\r?\n/).map(line => line.match(/^([a-z][a-z0-9_]*)\s+/)?.[1]).filter(Boolean);
  if (!features.length) throw fail('CODEX_FEATURE_DISCOVERY_FAILED', 'configuration');
  return { noDaemon: globalHelp.includes('--no-daemon'), features };
}

const capabilityCache = new Map();
/** Help/feature probes make no model call and use the same isolated child homes. */
export async function inspectCodexCapabilities(config, { executionProfile = 'summary' } = {}) {
  const env = buildCodexEnvironment(config, { executionProfile }), cwd = assertInside(config, config.runtimeRoot);
  const stat = await fs.stat(config.codexExe).catch(() => null);
  const key = `${config.codexExe}\0${stat?.mtimeMs ?? ''}\0${stat?.size ?? ''}\0${cwd}\0${executionProfile}`;
  if (capabilityCache.has(key)) return capabilityCache.get(key);
  const inspect = args => new Promise((resolve, reject) => {
    let output = '', settled = false;
    throwIfCancelled(config);
    const signal = signalFor(config);
    const child = spawn(config.codexExe, args, { cwd, env, shell: false, windowsHide: true, signal, stdio: ['ignore', 'pipe', 'pipe'] });
    const finish = (error, value) => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : resolve(value); };
    const timer = setTimeout(() => { child.kill(); finish(fail('CODEX_CAPABILITY_TIMEOUT', 'configuration')); }, 15000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', value => { output += value; if (bytes(output) > 262144) { child.kill(); finish(fail('CODEX_CAPABILITY_OUTPUT_TOO_LARGE', 'configuration')); } });
    // Diagnostics can contain account details; only a safe error code escapes.
    child.stderr.resume();
    child.on('error', () => finish(signal?.aborted ? cancellationError() : fail('CODEX_SPAWN_FAILED', 'configuration')));
    child.on('close', code => finish(code ? fail('CODEX_CAPABILITY_CHECK_FAILED', 'configuration') : null, output));
  });
  const globalHelp = await inspect(['--help']);
  const prefix = globalHelp.includes('--no-daemon') ? ['--no-daemon'] : [];
  const execHelp = await inspect([...prefix, 'exec', '--help']);
  const featureList = await inspect([...prefix, 'features', 'list']);
  const capabilities = parseCodexCapabilities(globalHelp, execHelp, featureList);
  capabilityCache.set(key, capabilities);
  return capabilities;
}

/** Execute the real CLI without a shell, using only project-local child homes. */
export async function invokeCodex(config, prompt, { schemaPath = DEFAULT_SCHEMA, onProgress = () => {}, receiptMetadata = null, executionProfile = 'summary', reasoningEffort, modelInstructionsFile = null } = {}) {
  throwIfCancelled(config);
  const reasoning = invocationReasoning(executionProfile, reasoningEffort);
  instructionOption(modelInstructionsFile, executionProfile);
  if (modelSettings(config).provider !== 'codex') throw fail('CODEX_SOURCE_REQUIRED', 'configuration');
  if (typeof prompt !== 'string' || bytes(prompt) > maximum(config)) throw fail('PROMPT_EXCEEDS_BUDGET');
  const instructions = await readModelInstructions(config, modelInstructionsFile, bytes(prompt));
  const runtimeRoot = assertInside(config, config.runtimeRoot), codexHome = assertInside(config, config.isolatedCodexHome);
  const temporary = assertInside(config, path.join(config.taskScratchRoot || runtimeRoot, 'tmp'));
  const cache = assertInside(config, path.join(config.taskScratchRoot || runtimeRoot, 'child-cache'));
  if (!config.codexExe || /\.(?:cmd|bat)$/i.test(config.codexExe)) throw fail('CODEX_EXE_REQUIRED', 'configuration');
  await Promise.all([fs.mkdir(temporary, { recursive: true }), fs.mkdir(cache, { recursive: true }), fs.mkdir(codexHome, { recursive: true })]);
  let auth;
  try { auth = JSON.parse(await fs.readFile(path.join(codexHome, 'auth.json'), 'utf8')); }
  catch { throw fail('CHATGPT_LOGIN_REQUIRED', 'authentication'); }
  if (typeof auth?.tokens?.access_token !== 'string' || !auth.tokens.access_token || auth.OPENAI_API_KEY || (auth.auth_mode && auth.auth_mode !== 'chatgpt')) throw fail('CHATGPT_LOGIN_REQUIRED', 'authentication');
  await resolveLunaModel(config, { reasoning });
  const model = modelSettings(config).model;
  const id = randomUUID(), start = new Date(), receipt = assertInside(config, path.join(runtimeRoot, 'receipts', `${id}.json`));
  const schemaHash = hash(await fs.readFile(schemaPath));
  const args = buildCodexArgs(schemaPath, await inspectCodexCapabilities(config, { executionProfile }), { executionProfile, reasoningEffort: reasoning, model, modelInstructionsFile: instructions?.file });
  const env = buildCodexEnvironment(config, { executionProfile });
  let finalText = '', stderr = '', usage = {}, exitCode = null, category = null, result;
  const appendDiagnostic = data => { stderr = (stderr + data).slice(-262144); };
  try {
    if (instructions) {
      const current = await readModelInstructions(config, instructions.file, bytes(prompt));
      if (current.sha256 !== instructions.sha256 || current.bytes !== instructions.bytes) throw fail('CODEX_MODEL_INSTRUCTIONS_INVALID', 'configuration');
    }
    await new Promise((resolve, reject) => {
      throwIfCancelled(config);
      const signal = signalFor(config);
      const child = spawn(config.codexExe, args, { cwd: runtimeRoot, env, shell: false, windowsHide: true, signal, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '', total = 0, settled = false;
      const finish = error => { if (!settled) { settled = true; clearTimeout(timer); error ? reject(error) : resolve(); } };
      const timer = setTimeout(() => { child.kill(); finish(fail('MODEL_TIMEOUT', 'transient')); }, config.codexTimeoutMs ?? 900000);
      child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
      const consume = line => {
        if (!line.trim()) return;
        try {
          const event = JSON.parse(line);
          if (executionProfile === 'chat-only' && ((event.item && !['agent_message', 'reasoning', 'error'].includes(event.item.type)) || /tool|command_execution|patch_apply|exec_command|mcp_call/.test(event.type || ''))) {
            appendDiagnostic(JSON.stringify({ chat_rejected_event: { type: event.type, item_type: event.item?.type } }));
            finalText = ''; child.kill(); finish(fail('CODEX_CHAT_TOOL_EVENT', 'validation')); return;
          }
          if (event.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string') finalText = event.item.text;
          if (event.type === 'turn.completed') usage = safeUsage(event.usage);
          if (event.type === 'error' || event.type === 'turn.failed' || event.item?.type === 'error') appendDiagnostic(JSON.stringify(event));
          onProgress({ phase: 'model', event: ['turn.started', 'turn.completed', 'turn.failed'].includes(event.type) ? event.type : 'activity' });
        } catch { /* Non-JSON CLI banners are not model output. */ }
      };
      child.stdout.on('data', data => {
        total += bytes(data);
        if (total > 16777216) { child.kill(); finish(fail('MODEL_OUTPUT_TOO_LARGE')); return; }
        stdout += data;
        let newline;
        while ((newline = stdout.indexOf('\n')) >= 0) { consume(stdout.slice(0, newline)); stdout = stdout.slice(newline + 1); }
      });
      child.stderr.on('data', appendDiagnostic);
      // An abort can emit this event from a different request's context.
      child.on('error', () => finish(signal?.aborted ? cancellationError() : fail('CODEX_SPAWN_FAILED', 'configuration')));
      child.on('close', code => {
        exitCode = code; consume(stdout);
        if (code !== 0) finish(fail('CODEX_EXEC_FAILED', classifyCodexFailure(stderr)));
        else if (!finalText) finish(fail('MODEL_RESULT_MISSING', classifyCodexFailure(stderr)));
        else finish();
      });
      child.stdin.on('error', () => {});
      child.stdin.end(prompt, 'utf8');
    });
    try { result = JSON.parse(finalText); } catch { throw fail('MODEL_RESULT_NOT_JSON'); }
  } catch (error) { category = error.category ?? 'process'; throw error; }
  finally {
    const receiptVersion = key => receiptMetadata && /^[a-z0-9][a-z0-9-]{0,79}$/.test(receiptMetadata[key] ?? '') ? receiptMetadata[key] : (key === 'prompt_version' ? PROMPT_VERSION : STRATEGY_VERSION);
    // Private runtime receipts retain a redacted tail only when execution fails.
    // Redact a wider window before trimming so a credential at the tail boundary
    // is removed in full rather than leaving a truncated secret in the receipt.
    const diagnosticText = instructions ? [...new Set([instructions.file, instructions.file.replaceAll('\\', '/'), JSON.stringify(instructions.file).slice(1, -1)])]
      .reduce((value, file) => value.split(file).join('[model-instructions]'), stderr) : stderr;
    const diagnostic = !result && diagnosticText ? { private_diagnostic: { stderr_tail: (await safeCandidate(config, diagnosticText.slice(-32768))).slice(-16000) } } : {};
    const instructionEvidence = instructions ? { model_instructions_sha256: instructions.sha256, model_instructions_bytes: instructions.bytes, total_prompt_bytes: bytes(prompt) + instructions.bytes } : {};
    await writeJson(receipt, { schema_version: 1, id, provider: 'codex', authentication_verified: Boolean(result), model_verification: 'cli_requested', source_id: config.sourceId || null, source_kind: config.sourceKind || 'codex', schema_hash: schemaHash, operation: receiptVersion('prompt_version'), model, reasoning_effort: reasoning, ...(executionProfile === 'chat-only' ? { execution_profile: executionProfile } : {}), ...(config.dayBoundaryHour == null ? {} : dayBoundaryMetadata(config)), prompt_version: receiptVersion('prompt_version'), strategy_version: receiptVersion('strategy_version'), started_at: start.toISOString(), finished_at: new Date().toISOString(), elapsed_ms: Date.now() - start.getTime(), exit_code: exitCode, success: Boolean(result), category, prompt_bytes: bytes(prompt), prompt_sha256: hash(prompt), ...instructionEvidence, usage, ...diagnostic });
  }
  return { result, receipt, metadata: { model, reasoning_effort: reasoning, usage } };
}


async function prepare(config) { await prepareCodexHome(config); await resolveLunaModel(config); }
export default { id: 'codex-cli', contractVersion: 1, prepare, invoke: invokeCodex, validateReceipt, resolveModel: resolveLunaModel };
