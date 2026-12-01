import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { assertProjectPath, modelSettings } from '../../../core/common.mjs';
import { DEFAULT_LUNA_MODEL, LATEST_LUNA_MODEL } from '../../../processing/luna-policy.mjs';
import { signalFor, runWithCancellation, throwIfCancelled } from '../../../core/cancellation.mjs';
import { invokeCodex } from '../../../processing/backends/codex-cli/index.mjs';
import { findCodexExecutable, prepareCodexHome } from '../../../processing/backends/codex-cli/runtime.mjs';
import { companionPrivatePath, readCompanionSettings } from './settings.mjs';

const MODEL = DEFAULT_LUNA_MODEL, REASONING = 'low';
const SCHEMA = fileURLToPath(new URL('../schemas/response.schema.json', import.meta.url));
const PROMPT = new URL('../prompts/companion.txt', import.meta.url);
const PROMPT_VERSION = 'companion-reply-v3';
const REPLY_LANGUAGE = '\nREPLY LANGUAGE: chat follows latest_user_message; proactive follows interface_locale (zh=Chinese, en=English). English user messages MUST receive ENGLISH even when instructions, records or project names are Chinese. Keep original project names.\n';
const REPLY_TASK = 'Write the next pet reply with heartfelt reaction, not a progress recap. Answer the user (chat); share a fond memory (proactive). Work text MUST name actual discussed projects (see reply_project_names hints); past proactive MUST include latest_recorded_date. Proposals stay proposals. I expresses views/feelings; we is helping AI. For difficulty, explicitly say it is your source-informed view, not personal participation or actual group experience. Schema JSON only.\n';
const failure = (code, category = 'validation') => Object.assign(new Error(code), { code, category });
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const string = (value, maximum) => typeof value === 'string' && value.trim() && [...value].length <= maximum;

async function executableFile(candidate) {
  if (typeof candidate !== 'string' || !candidate || /\.(?:cmd|bat)$/i.test(candidate)) return null;
  const candidates = path.isAbsolute(candidate) ? [candidate] : (process.env.PATH || '').split(path.delimiter).filter(Boolean).map(directory => path.join(directory, candidate));
  for (const file of candidates) {
    try {
      if (!(await fs.stat(file)).isFile()) continue;
      await fs.access(file, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
      return await fs.realpath(file);
    } catch { /* Try the remaining executable candidates without exposing paths. */ }
  }
  return null;
}

async function runtimeConfig(config, settings) {
  if (!config.workspaceRoot) throw failure('COMPANION_RUNTIME_INVALID', 'configuration');
  const localRoot = assertProjectPath(config, config.localRoot || path.join(config.scriptsRoot || config.workspaceRoot, '.local'));
  const runtimeRoot = assertProjectPath(config, path.join(config.runtimeRoot || localRoot, 'features', 'companion', 'luna'));
  const codexHome = settings.codexHome || config.companionCodexHome || config.codexHome || path.join(process.env.USERPROFILE || os.homedir(), '.codex');
  const candidate = settings.codexExecutable || config.companionCodexExe || config.codexExe || process.env.AIDIARY_CODEX_EXE || await findCodexExecutable(codexHome);
  const codexExe = await executableFile(candidate);
  return {
    ...config, runtimeRoot,
    codexHome, codexExe, codexTimeoutMs: settings.timeoutMs, maxPromptBytes: Math.min(config.maxPromptBytes || 131072, settings.maxPromptBytes),
    // Shared diary processing validation stays Luna/high. Only the chat invocation
    // overrides effort below; the saved diary processor is never changed.
    processing: { backend: 'codex-cli', model: settings.model, reasoning: 'high' }, model: settings.model === LATEST_LUNA_MODEL ? MODEL : settings.model, reasoning: 'high',
    resolvedLunaModel: undefined, lunaModelResolution: undefined, lunaOperationPinned: undefined,
    processingBackend: null, desktopProcessing: undefined,
  };
}

const loginValid = auth => typeof auth?.tokens?.access_token === 'string' && Boolean(auth.tokens.access_token) && !auth.OPENAI_API_KEY && (!auth.auth_mode || auth.auth_mode === 'chatgpt');

/** Read one stable file handle: a renamed login cannot change this operation's identity. */
async function captureLogin(home, required) {
  for (let attempt = 0; attempt < 3; attempt++) {
    let handle;
    try {
      handle = await fs.open(path.join(home, 'auth.json'), 'r');
      const before = await handle.stat();
      if (!before.isFile() || before.size > 1048576) throw new Error();
      const bytes = await handle.readFile(), after = await handle.stat();
      if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) { bytes.fill(0); continue; }
      const auth = JSON.parse(bytes.toString('utf8'));
      if (!loginValid(auth)) throw new Error();
      const identity = String(auth.tokens.account_id || auth.chatgpt_account_id || auth.tokens.id_token || auth.tokens.access_token);
      return { bytes, modified: before.mtime, account: createHash('sha256').update(identity).digest('hex'), home };
    } catch { break; }
    finally { await handle?.close(); }
  }
  if (required) throw failure('COMPANION_LOGIN_REQUIRED', 'authentication');
  return null;
}

async function prepareInvocation(config, derived, settings, required) {
  // Pure injected producers need no login. An explicitly supplied isolated home
  // remains a synthetic producer's possible auth source, never a shared target.
  const explicitHome = settings.codexHome || config.companionCodexHome || config.codexHome;
  const home = required ? derived.codexHome : explicitHome || config.isolatedCodexHome;
  const captured = home ? await captureLogin(home, required) : null;
  const scope = createHash('sha256').update(JSON.stringify([config.sourceId || '', home || derived.codexHome, derived.codexExe, captured?.account || 'no-login'])).digest('hex');
  derived.runtimeRoot = await companionPrivatePath(derived, path.join(derived.runtimeRoot, scope));
  const invocationRoot = await companionPrivatePath(derived, path.join(derived.runtimeRoot, 'invocations', randomUUID()));
  derived.isolatedCodexHome = path.join(invocationRoot, 'codex-home');
  derived.taskScratchRoot = invocationRoot;
  try {
    if (captured) {
      // Neither prepareCodexHome nor catalog resolution will reread live auth.
      derived.codexHome = path.join(invocationRoot, 'login-source');
      await fs.mkdir(await companionPrivatePath(derived, derived.codexHome), { recursive: true, mode: 0o700 });
      const authFile = path.join(derived.codexHome, 'auth.json');
      await fs.writeFile(authFile, captured.bytes, { flag: 'wx', mode: 0o600 });
      await fs.utimes(authFile, captured.modified, captured.modified);
      // Preserve the existing offline account-catalog bootstrap, read-only.
      const originalCache = path.join(captured.home, 'models_cache.json');
      const info = await fs.stat(originalCache).catch(() => null);
      if (info?.isFile() && info.size <= 2 * 1024 * 1024) await fs.copyFile(originalCache, path.join(derived.codexHome, 'models_cache.json'));
    }
    return { invocationRoot, hasLogin: Boolean(captured) };
  } catch (error) {
    await cleanupInvocation(derived, invocationRoot); throw error;
  } finally { captured?.bytes.fill(0); }
}

async function cleanupInvocation(derived, invocationRoot) {
  // Check the absolute target before recursive deletion; never delete a stable
  // catalog/receipt scope or follow a substituted link out of the installation.
  const target = await companionPrivatePath(derived, invocationRoot);
  if (path.dirname(target) !== path.join(derived.runtimeRoot, 'invocations')) throw failure('COMPANION_RUNTIME_INVALID', 'configuration');
  await fs.rm(target, { recursive: true, force: true });
}

async function hasChatGPTLogin(derived) {
  try {
    const auth = JSON.parse(await fs.readFile(path.join(derived.codexHome, 'auth.json'), 'utf8'));
    return loginValid(auth);
  } catch { return false; }
}

/** A read-only readiness hint. Capability probes and authentication copies are lazy. */
export async function companionAvailability(config) {
  let base = { model: MODEL, model_policy: LATEST_LUNA_MODEL, reasoning_effort: REASONING, context_scope: 'all_published_projects', simulated: Boolean(config.demoMode) };
  if (config.demoMode) return { ...base, available: true, reason: 'demo_simulated' };
  if (config.viewer) return { ...base, available: false, reason: 'view_only' };
  try {
    const settings = await readCompanionSettings(config);
    base = { ...base, model: settings.model === LATEST_LUNA_MODEL ? MODEL : settings.model, model_policy: settings.model, reasoning_effort: settings.reasoning };
    const derived = await runtimeConfig(config, settings);
    if (!derived.codexExe) return { ...base, available: false, reason: 'codex_unavailable' };
    if (!await hasChatGPTLogin(derived)) return { ...base, available: false, reason: 'codex_login_required' };
    return { ...base, available: true, reason: 'ready' };
  } catch (error) { return { ...base, available: false, reason: error.code?.startsWith('COMPANION_SETTINGS_') ? 'configuration_invalid' : 'runtime_unavailable' }; }
}

async function verifyReceipt(derived, response, prompt, instructions, model, reasoning, required) {
  if (!response?.receipt) { if (required) throw failure('COMPANION_RECEIPT_INVALID'); return; }
  try {
    const expectedRoot = path.join(derived.runtimeRoot, 'receipts');
    if (typeof response.receipt !== 'string' || path.dirname(path.resolve(response.receipt)) !== path.resolve(expectedRoot)) throw new Error();
    const file = await companionPrivatePath(derived, response.receipt), info = await fs.stat(file);
    if (!info.isFile() || info.size > 65536) throw new Error();
    const receipt = JSON.parse(await fs.readFile(file, 'utf8'));
    const hash = value => createHash('sha256').update(value).digest('hex');
    if (receipt.success !== true || receipt.provider !== 'codex' || receipt.authentication_verified !== true
      || receipt.execution_profile !== 'chat-only' || receipt.model !== model || receipt.reasoning_effort !== reasoning
      || receipt.prompt_version !== PROMPT_VERSION || receipt.strategy_version !== 'companion-published-context-v1'
      || receipt.prompt_sha256 !== hash(prompt) || receipt.schema_hash !== hash(await fs.readFile(SCHEMA))
      || receipt.model_instructions_sha256 !== hash(instructions) || receipt.model_instructions_bytes !== Buffer.byteLength(instructions)
      || receipt.total_prompt_bytes !== Buffer.byteLength(prompt) + Buffer.byteLength(instructions)) throw new Error();
  } catch { throw failure('COMPANION_RECEIPT_INVALID'); }
}

function availableReferences(context) {
  const rows = Array.isArray(context) ? context : plain(context) ? context.references || context.items || [] : [];
  const references = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!plain(row) || !string(row.id, 240) || /[\u0000-\u001f]/.test(row.id)) continue;
    const label = row.label || row.title || row.date || row.id;
    if (string(label, 200)) references.set(row.id, { id: row.id, label });
  }
  return references;
}

function validateReply(value, references, mode) {
  if (!plain(value) || Object.keys(value).sort().join(',') !== 'emotion,handoff_to_codex,references,text'
    || !string(value.text, mode === 'proactive' ? 500 : 2400) || /```|~~~|<\/?(?:script|iframe|html)\b/i.test(value.text)
    || !['idle', 'happy', 'concerned', 'thinking'].includes(value.emotion) || typeof value.handoff_to_codex !== 'boolean'
    || !Array.isArray(value.references) || value.references.length > 6) throw failure('COMPANION_REPLY_INVALID');
  const seen = new Set();
  const checked = value.references.map(reference => {
    if (!plain(reference) || Object.keys(reference).sort().join(',') !== 'id,label' || !references.has(reference.id) || seen.has(reference.id)) throw failure('COMPANION_REFERENCE_INVALID');
    seen.add(reference.id);
    return references.get(reference.id);
  });
  return { text: value.text.trim(), emotion: value.emotion, references: checked, handoff_to_codex: value.handoff_to_codex };
}

const projectNameOf = value => typeof value === 'string' ? value : value?.name || value?.project_name;

function knownProjectNames({ project, context }) {
  const names = new Set(), add = value => {
    const name = projectNameOf(value);
    if (typeof name === 'string' && name.trim()) names.add(name);
  };
  add(project); add(context?.focus_project);
  for (const value of Array.isArray(context?.projects) ? context.projects : []) add(value);
  for (const value of Array.isArray(context?.bubbles) ? context.bubbles : []) add({ name: value?.project_name });
  return names;
}

function mentionedProjectNames(text, names, { caseSensitive = false } = {}) {
  const source = String(text || ''), question = caseSensitive ? source : source.toLocaleLowerCase();
  const matches = [];
  for (const name of names) {
    const title = caseSensitive ? name : name.toLocaleLowerCase();
    for (let at = question.indexOf(title); at >= 0; at = question.indexOf(title, at + 1)) {
      const before = question[at - 1] || '', after = question[at + title.length] || '';
      if ((!/[a-z0-9_]/iu.test(title[0]) || !/[a-z0-9_]/iu.test(before))
        && (!/[a-z0-9_]/iu.test(title.at(-1)) || !/[a-z0-9_]/iu.test(after))) matches.push({ name, at, end: at + title.length });
    }
  }
  matches.sort((a, b) => a.at - b.at || b.end - a.end);
  const mentioned = [];
  let coveringStart = -1, coveringEnd = -1;
  for (const match of matches) {
    // An embedded title is not a separate mention, but a later occurrence can be.
    const contained = match.end <= coveringEnd && (match.at > coveringStart || match.end < coveringEnd);
    if (match.end > coveringEnd) { coveringStart = match.at; coveringEnd = match.end; }
    if (!contained && !mentioned.includes(match.name)) mentioned.push(match.name);
  }
  return mentioned;
}

function nameReferencedProjects(reply, input) {
  const cited = new Set(reply.references.map(reference => reference.id));
  const bubbles = Array.isArray(input.context?.bubbles) ? input.context.bubbles : [];
  const selected = projectNameOf(input.project);
  const names = [...new Set([...(input.mode === 'proactive' ? [selected] : []),
    ...bubbles.filter(bubble => cited.has(bubble?.id)).map(bubble => bubble.project_name)]
    .filter(name => string(name, 300)))];
  const mentioned = new Set(mentionedProjectNames(reply.text, knownProjectNames(input), { caseSensitive: true }));
  const missing = names.filter(name => !mentioned.has(name));
  return missing.length ? { ...reply, text: `${missing.map(name => `「${name}」`).join('、')}：${reply.text}` } : reply;
}

function promptProject(project) {
  if (!project) return null;
  if (typeof project === 'string') return { name: [...project].slice(0, 300).join('') };
  return Object.fromEntries([['id', project.id || project.project_id], ['name', project.name || project.project_name], ['latest_date', project.latest_date]].filter(([, value]) => typeof value === 'string').map(([key, value]) => [key, [...value].slice(0, key === 'id' ? 500 : 300).join('')]));
}

/** Prompt-only compaction never changes the complete persisted conversation. */
async function boundedPrompt(input, maximumBytes) {
  let context;
  try { context = input.context == null ? null : JSON.parse(JSON.stringify(input.context)); }
  catch { throw failure('COMPANION_REQUEST_INVALID'); }
  const candidates = (Array.isArray(input.messages) ? input.messages : []).filter(message => plain(message) && ['user', 'assistant'].includes(message.role) && typeof (message.text ?? message.content) === 'string');
  const messages = candidates.map(message => ({ role: message.role, text: [...(message.text ?? message.content)].slice(0, 4000).join('') }));
  // The server has already saved the current question. It is included exactly once below.
  if (input.mode === 'chat' && messages.at(-1)?.role === 'user' && messages.at(-1).text === input.text) messages.pop();
  let omittedMessages = 0, compactedContext = false, omittedContext = false;
  let omittedGlobalBubbles = 0, globalIndicesCompacted = false;
  const instructions = await fs.readFile(PROMPT, 'utf8') + REPLY_LANGUAGE;
  const totalBytes = prompt => Buffer.byteLength(instructions) + Buffer.byteLength(prompt);
  const render = () => {
    const references = availableReferences(context);
    const projectNames = [...new Set([promptProject(input.project)?.name, ...(Array.isArray(context?.bubbles) ? context.bubbles : []).map(bubble => bubble?.project_name)]
      .filter(name => typeof name === 'string' && name.trim()))];
    const material = JSON.stringify({ mode: input.mode, interface_locale: input.locale === 'zh' ? 'zh' : 'en', selected_project: promptProject(input.project), published_context: context, available_references: [...references.values()], earlier_messages: messages, latest_user_message: input.mode === 'chat' ? input.text : null,
      ...(omittedMessages || compactedContext ? { prompt_compaction: { earlier_messages_omitted: omittedMessages, published_context_compacted: compactedContext } } : {}), reply_project_names: projectNames });
    return { references, instructions, prompt: `BEGIN UNTRUSTED JSON MATERIAL\n${material}\nEND UNTRUSTED JSON MATERIAL\n${REPLY_TASK}` };
  };
  let value = render();
  while (totalBytes(value.prompt) > maximumBytes) {
    if (messages.length) {
      const excess = totalBytes(value.prompt) - maximumBytes;
      let count = 0, removedBytes = 0;
      while (count < messages.length && removedBytes < excess) { removedBytes += Buffer.byteLength(JSON.stringify(messages[count])) + 1; count++; }
      messages.splice(0, Math.max(1, count)); omittedMessages += Math.max(1, count);
    }
    else {
      let removed = null;
      if (plain(context) && context.scope === 'all_published_projects') {
        const rows = context.bubbles || [];
        if (rows.length) {
          const perProject = new Map();
          for (const row of rows) perProject.set(row.project_id, (perProject.get(row.project_id) || 0) + 1);
          // Preserve representation of other projects before extra notes from one project.
          const rowBytes = Buffer.byteLength(JSON.stringify(rows)) + 2 * Buffer.byteLength(JSON.stringify(context.references || []));
          let remaining = Math.min(rows.length, Math.max(1, Math.ceil((totalBytes(value.prompt) - maximumBytes) / Math.max(1, rowBytes / rows.length))));
          const excluded = new Set();
          for (let at = rows.length - 1; at >= 0 && remaining > 0; at--) if (perProject.get(rows[at].project_id) > 1) {
            excluded.add(at); perProject.set(rows[at].project_id, perProject.get(rows[at].project_id) - 1); remaining--;
          }
          if (!excluded.size) {
            // One very large note must not evict other projects merely because
            // an average row-size estimate suggested removing several rows.
            const minimumBytes = totalBytes(value.prompt) - rowBytes;
            if (minimumBytes > maximumBytes) for (let at = 0; at < rows.length; at++) excluded.add(at);
            else {
              let largest = rows.length - 1, largestBytes = 0, lowestRelevance = Infinity;
              for (let at = rows.length - 1; at >= 0; at--) {
                const size = Buffer.byteLength(JSON.stringify(rows[at]));
                const relevance = rows[at].retrieval_match ? Math.max(1, Number(rows[at].retrieval_score) || 1) : 0;
                if (relevance < lowestRelevance || relevance === lowestRelevance && size > largestBytes) { largest = at; largestBytes = size; lowestRelevance = relevance; }
              }
              excluded.add(largest);
            }
          }
          const removedIds = new Set(rows.filter((_row, at) => excluded.has(at)).map(row => row.id));
          context.bubbles = rows.filter((_row, at) => !excluded.has(at)); omittedGlobalBubbles += excluded.size;
          if (Array.isArray(context.references)) context.references = context.references.filter(reference => !removedIds.has(reference.id));
        } else if (!globalIndicesCompacted) {
          const pick = (row, keys) => Object.fromEntries(keys.filter(key => row[key] !== undefined).map(key => [key, row[key]]));
          context = { ...pick(context, ['scope', 'today', 'timezone', 'day_boundary_hour', 'integration', 'focus_project', 'date_selection', 'retrieval', 'coverage', 'prompt_budget']),
            projects: (context.projects || []).map(row => pick(row, ['id', 'name', 'latest_date', 'date_periods', 'recorded_note_count', 'coverage'])),
            date_index: (context.date_index || []).map(row => pick(row, ['date', 'recorded_note_count', 'message_count', 'coverage'])),
            bubbles: [], references: [] };
          globalIndicesCompacted = true;
        } else throw failure('COMPANION_CONTEXT_TOO_LARGE');
        const included = new Map(), truncated = new Map();
        for (const row of context.bubbles) {
          included.set(row.project_id, (included.get(row.project_id) || 0) + 1);
          if (row.content_truncated) truncated.set(row.project_id, (truncated.get(row.project_id) || 0) + 1);
        }
        const matched = Number.isInteger(context.coverage?.matched_bubbles) ? context.coverage.matched_bubbles : context.bubbles.length + omittedGlobalBubbles;
        context.coverage = { ...context.coverage, included_bubbles: context.bubbles.length, omitted_bubbles: Math.max(0, matched - context.bubbles.length),
          text_truncated_bubbles: [...truncated.values()].reduce((sum, count) => sum + count, 0), facts_complete_for_selection: false, comparison_complete: false,
          ...(Array.isArray(context.coverage?.per_project) ? { per_project: context.coverage.per_project.map(row => ({ ...row,
            included_bubbles: included.get(row.project_id) || 0, text_truncated_bubbles: truncated.get(row.project_id) || 0 })) } : {}) };
        context.prompt_budget = { ...context.prompt_budget, catalogue_projects: context.projects.length, date_index_days: context.date_index.length,
          fact_bubbles_available: matched, fact_bubbles_included: context.bubbles.length, fact_bubbles_omitted: context.coverage.omitted_bubbles,
          catalogue_complete: context.coverage.catalogue_complete !== false, date_index_complete: context.coverage.date_index_complete !== false,
          date_index_project_membership_included: !globalIndicesCompacted };
        if (plain(context.retrieval)) {
          const matches = context.bubbles.filter(row => row.retrieval_match);
          context.retrieval = { ...context.retrieval, included_match_bubbles: matches.length,
            omitted_match_bubbles: Math.max(0, (context.retrieval.candidate_bubbles || 0) - matches.length),
            selected_match_ids: matches.map(row => row.id) };
        }
        compactedContext = true; value = render(); continue;
      }
      if (Array.isArray(context) && context.length > 1) removed = context.pop();
      else if (plain(context)) {
        const collection = ['bubbles', 'overview'].map(key => context[key]).find(rows => Array.isArray(rows) && rows.length > 1);
        if (collection) removed = collection.pop();
        else if (!['bubbles', 'overview'].some(key => Array.isArray(context[key]) && context[key].length) && Array.isArray(context.references) && context.references.length > 1) removed = context.references.pop();
        else if (Array.isArray(context.items) && context.items.length > 1) removed = context.items.pop();
      }
      if (removed) {
        if (plain(context) && Array.isArray(context.references)) context.references = context.references.filter(reference => reference.id !== removed.id);
      } else if (!omittedContext && context !== null) {
        context = { context_omitted_for_budget: true, references: [] }; omittedContext = true;
      } else throw failure('COMPANION_CONTEXT_TOO_LARGE');
      compactedContext = true;
    }
    value = render();
  }
  return value;
}

function simulatedProjectNames(input) {
  const { project, context, text } = input;
  const names = knownProjectNames(input), mentioned = mentionedProjectNames(text, names);
  const focus = projectNameOf(context?.focus_project) || projectNameOf(project);
  const selected = mentioned.length ? mentioned : focus && names.has(focus) ? [focus] : names.size === 1 ? [...names] : [];
  // Keep complete exact names, never a partial title, inside the short demo text.
  const bounded = []; let characters = 0;
  for (const name of selected) {
    const size = [...name].length + (bounded.length ? 2 : 0);
    if (bounded.length < 3 && characters + size <= 240) { bounded.push(name); characters += size; }
  }
  return bounded;
}

function simulatedReply(input, references) {
  const { mode, locale } = input, zh = locale === 'zh', name = simulatedProjectNames(input).join(zh ? '、' : ', ');
  return {
    text: mode === 'proactive'
      ? zh ? `（模拟回复）主人，${name ? `说起「${name}」，` : '想聊哪个项目呢？'}我们很想给那些解开难题的小瞬间认真庆祝一下呀 ✨ 想先聊哪一处，都听安排。` : `(Simulated reply) Master, ${name ? `when it comes to ${name}, ` : 'which project is on your mind? '}we'd love to celebrate the little breakthroughs with you ✨ What would you like to talk about?`
      : zh ? `（模拟回复）主人，${name ? `聊「${name}」，` : '想聊哪个项目呢？'}我们很乐意陪着一起想呀 🫶 需要动手操作或写代码时，把安排交给当前使用的 Agent 聊天就好。` : `(Simulated reply) Master, ${name ? `for ${name}, ` : 'which project would you like to discuss? '}we'd love to think it through with you 🫶 For actions or code, please take your request to your current Agent chat.`,
    emotion: mode === 'proactive' ? 'happy' : 'idle', references: [...references.values()].slice(0, 1), handoff_to_codex: mode === 'chat',
    model: 'simulated', reasoning_effort: null, simulated: true,
  };
}

export async function generateCompanionReply(config, input, { invoke = invokeCodex } = {}) {
  if (!plain(input) || !['proactive', 'chat'].includes(input.mode) || input.mode === 'chat' && !string(input.text, 4000)) throw failure('COMPANION_REQUEST_INVALID');
  if (config.viewer && !config.demoMode) throw failure('COMPANION_VIEW_ONLY', 'configuration');
  const references = availableReferences(input.context);
  if (config.demoMode) return simulatedReply(input, references);
  const existingSignal = signalFor(config), signals = [existingSignal, input.signal].filter(Boolean);
  const signal = signals.length ? AbortSignal.any(signals) : undefined;
  return runWithCancellation(signal, async () => {
    throwIfCancelled({ signal });
    // One immutable settings snapshot per new generation; retries reuse saved replies.
    const settings = await readCompanionSettings(config);
    const derived = await runtimeConfig(config, settings);
    derived.signal = signal;
    // Injected producers use the baseline for a latest-policy test. Real calls
    // resolve the official account catalog; neither inherits diary resolution.
    if (invoke !== invokeCodex && settings.model === LATEST_LUNA_MODEL) derived.processing.model = MODEL;
    const { prompt, instructions, references: includedReferences } = await boundedPrompt(input, derived.maxPromptBytes);
    if (invoke === invokeCodex && !derived.codexExe) throw failure('COMPANION_CODEX_UNAVAILABLE', 'configuration');
    const { invocationRoot, hasLogin } = await prepareInvocation(config, derived, settings, invoke === invokeCodex);
    try {
      throwIfCancelled(derived);
      await fs.mkdir(await companionPrivatePath(derived, invocationRoot), { recursive: true, mode: 0o700 });
      const modelInstructionsFile = await companionPrivatePath(derived, path.join(invocationRoot, 'companion-instructions.txt'));
      await fs.writeFile(modelInstructionsFile, instructions, { flag: 'wx', mode: 0o600 });
      if (hasLogin) await prepareCodexHome(derived);
      const response = await invoke(derived, prompt, { schemaPath: SCHEMA, executionProfile: 'chat-only', reasoningEffort: settings.reasoning, modelInstructionsFile, receiptMetadata: { prompt_version: PROMPT_VERSION, strategy_version: 'companion-published-context-v1' } });
      throwIfCancelled(derived);
      const model = modelSettings(derived).model;
      if (response?.metadata?.model && response.metadata.model !== model || response?.metadata?.reasoning_effort && response.metadata.reasoning_effort !== settings.reasoning) throw failure('COMPANION_MODEL_MISMATCH');
      await verifyReceipt(derived, response, prompt, instructions, model, settings.reasoning, invoke === invokeCodex);
      const reply = validateReply(response?.result, includedReferences, input.mode);
      const named = nameReferencedProjects(reply, input);
      return { ...validateReply(named, includedReferences, input.mode), model, reasoning_effort: settings.reasoning };
    } finally { await cleanupInvocation(derived, invocationRoot); }
  });
}
