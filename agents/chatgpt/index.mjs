import path from 'node:path';
import { createHash } from 'node:crypto';

export default {
  id: 'chatgpt', contractVersion: 1, aliases: [], incrementalCollector: true,
  recordAdapter: 'chatgpt', sourcePrefix: 'chatgpt', preferredBackend: 'codex-cli',
  defaultPort: 4320, defaultLabel: 'ChatGPT web chats', settings: {}, refreshDisplay: false,
  documentation: 'agents/chatgpt/README.md',
  async integrationProjectIdentity(project) { return (await import('./continuity.mjs')).integrationProjectIdentity(project); },
  async prepareRecordRegistration(config, registration, context) { return (await import('./continuity.mjs')).prepareRecordRegistration(config, registration, context); },
  collectorOptions(kind, options = {}, environment = {}, existing = {}) {
    const endpointKey = createHash('sha256').update('chatgpt:desktop-current-account').digest('hex').slice(0, 24);
    return { kind, recordRoot: options.recordRoot || existing?.recordRoot || path.join(environment.scriptsRoot || path.resolve(import.meta.dirname, '../..'), '.local', 'chatgpt', 'endpoints', endpointKey), recordAdapter: 'chatgpt' };
  },
  async configFields(local) { return { recordRoot: local.recordRoot, reuseUnchangedIntegration: true, summaryEvidenceRules: (await import('./evidence.mjs')).CHATGPT_SUMMARY_RULES }; },
  profileFields() { return {}; },
  recordsConfig(config, { endpoint, originalRuntime }) { return { chatgptRecordsRoot: endpoint.recordsRoot || config.chatgptRecordsRoot || originalRuntime }; },
  async afterConfigure(base, profile, file) {
    const { atomicJson } = await import('../../core/common.mjs');
    const { assertCollectorPath } = await import('../../core/collector-path.mjs');
    await atomicJson(await assertCollectorPath(base, path.join(base.scriptsRoot, '.local', 'chatgpt', 'profile.json')), { schema_version: 1, sourceId: profile.sourceId, record_root: profile.recordRoot, config: file });
  },
  async resolveSource(scriptsRoot) {
    const { readJson, validSourceId } = await import('../../core/common.mjs');
    const pointer = await readJson(path.join(scriptsRoot, '.local', 'chatgpt', 'profile.json'));
    if (!validSourceId(pointer?.sourceId)) throw Object.assign(new Error('ChatGPT source is not enrolled; choose Update ChatGPT web chats first.'), { code: 'CHATGPT_EXPORT_REQUIRED' });
    return pointer.sourceId;
  },
  async collect(config, context = {}) {
    const records = await import('./records.mjs');
    if (context.records) await records.importChatGPTRecords(config, context.records);
    return { ...await records.collectChatGPTSnapshot(config), evidenceCoverage: 'observed' };
  },
  async collectRecords(config, context = {}) {
    const records = await import('./records.mjs');
    const inboxModule = await import('./upload-inbox.mjs');
    let messages, iterable;
    const inbox = config.recordRoot ? await inboxModule.readUploadInbox(config) : null;
    if (inbox?.schema_version === 2) iterable = inboxModule.uploadInboxMessages(config, inbox);
    else if (inbox) messages = inbox.messages;
    else if (config.recordsFile) {
      const { readJson } = await import('../../core/common.mjs');
      const { assertCollectorPath } = await import('../../core/collector-path.mjs');
      const normalized = records.normalizeResponses(await readJson(await assertCollectorPath(config, config.recordsFile)), { retainCapturedOlderMessages: true });
      messages = normalized.messages;
    } else messages = (await records.collectChatGPTSnapshot(config, { persist: false })).days.flatMap(day => day.messages);
    const assistantCounts = new Map();
    for (const message of messages || []) if (message.role === 'assistant') { const key = message.sessionId + ':' + message.turn_id; assistantCounts.set(key, (assistantCounts.get(key) || 0) + 1); }
    const prefix = (await import('../../core/records/prefix.mjs')).createRecordPrefix(context);
    let deferred = 0; const deferredRecords = [];
    for await (const message of iterable || messages) {
      context.signal?.throwIfAborted();
      if (context.baselineAt && Date.parse(message.timestamp) <= Date.parse(context.baselineAt)) continue;
      if (['commentary', 'analysis', 'reasoning'].includes(message.phase)) continue;
      const formal = message.role === 'user' || message.formal_answer === true || ['final', 'final_answer'].includes(message.phase) || message.formal_answer == null && !message.phase && ['completed', 'complete'].includes(message.turn_status) && assistantCounts.get(message.sessionId + ':' + message.turn_id) === 1;
      if (!formal) { deferred++; deferredRecords.push({ id: message.id, session_id: message.sessionId, timestamp: message.timestamp, reason: ['completed', 'complete'].includes(message.turn_status) ? 'final_state_unknown' : 'unfinished' }); }
      if (formal && prefix.offer({ ...message, membership_status: message.projectId ? 'project' : 'projectless' }) === 'full') break;
    }
    const sourcePartial = (inbox?.evidence || []).some(item => ['message_truncated', 'page_unread'].includes(item.kind));
    return { messages: prefix.messages, has_more: prefix.has_more, deferred_records: deferredRecords, coverage: { status: deferred || sourcePartial || prefix.has_more ? 'partial' : 'complete', source_partial: sourcePartial, scope: 'currently_imported_user_and_formal_text', account_coverage: 'unknown', acquisition: 'manual_only', deferred_assistant_records: deferred } };
  },
  async hasNewLocalRecords(config, window) {
    const { hasLocalRecordsInWindow } = await import('../../shared/local-record-activity.js');
    try { return hasLocalRecordsInWindow((await (await import('./records.mjs')).collectChatGPTSnapshot(config, { persist: false })).days.flatMap(day => day.messages), window, config.historyScope); }
    catch (error) { if (error.code === 'CHATGPT_EXPORT_REQUIRED') return false; throw error; }
  },
  async prepareLocalPacket(config, context) {
    const dependencies = context.dependencies || {};
    if (!context.attempt) {
      const { planPublication, scopedPublicationDependencies } = await import('./publication-window.mjs');
      const plan = dependencies.chatgptFullHistory ? { initial: true } : await (dependencies.planPublication || planPublication)(config);
      const local = { ...dependencies.localDependencies, onProgress: context.onProgress, acquireCollectorLock: async () => ({ release: async () => {} }), runSync: async () => ({ state: 'local' }) };
      if (plan.initial || plan.days.length) await (dependencies.runLocalUpdate || context.runLocalUpdate)(config, plan.initial ? local : await scopedPublicationDependencies(config, plan, local));
    }
    const source = await import('../../core/source-packet.mjs');
    const packet = await (dependencies.prepareSourcePacket || source.prepareSourcePacket)(config);
    const expectedInputHash = (dependencies.sourcePacketInputHash || source.sourcePacketInputHash)(packet);
    await context.stage('organizing_local', { local_retry: context.attempt });
    // runLocalUpdate has already summarized changed material with this source's
    // configured processor. Curation here would repeat the same model work.
    return { packet, expectedInputHash };
  },
  async inputFingerprint(config) {
    const { collectChatGPTSnapshot } = await import('./records.mjs');
    const { hash } = await import('../../core/common.mjs');
    try { return hash((await collectChatGPTSnapshot(config, { persist: false })).days.map(day => [day.date, day.inputHash])); }
    catch (error) { if (error.code === 'CHATGPT_EXPORT_REQUIRED') return null; throw error; }
  },
  async getStatus(config) { return { chatgpt: await (await import('./records.mjs')).getChatGPTStatus(config) }; },
  async sourceCollectionCheckpoint(config) { return (await import('./records.mjs')).sourceCollectionCheckpoint(config); },
  async publicationReceipts(config, { sourceRoot, selected }) {
    return (await import('./publication.mjs')).publicationReceipts(config, { sourceRoot, selected });
  },
  health(config) { return { backend: config.processingBackend || config.processing?.backend || 'codex-cli', autoCollect: false, collection: 'manual_codex_skill_only' }; },
  async readUserCountMaterials(config) { return (await import('./records.mjs')).readUserCountMaterials(config); },
  errorGuidance(error) { return error.code === 'CHATGPT_EXPORT_REQUIRED' ? 'Run chatgpt-sync in the Codex VibeDays skill menu, collect actual desktop tool responses, then import them.' : null; },
  menu({ locale } = {}) {
    return [{ name: locale === 'zh' ? '更新 ChatGPT 网页聊天记录' : 'Update ChatGPT web chats', action: 'chatgpt-sync', description: locale === 'zh' ? '手动导入上次采集之后的新消息，由无模型上传器上传；日记同步时由整合端概括。' : 'Manually import messages after the previous collection and upload them without a model; the central diary synchronization summarizes them.' }];
  },
  conversationCommands: {
    'chatgpt-sync': { aliases: ['Update ChatGPT web chats', '更新 ChatGPT 网页聊天记录'], options: ['--request', '--endpoint', '--record-root', '--source', '--no-open', '--full-history'], flags: ['--no-open', '--full-history'], async run(context) { return (await import('./commands.mjs')).prepareCollectionRequest(context); } },
    'chatgpt-import': { aliases: [], options: ['--request', '--responses', '--records', '--source', '--no-open'], flags: ['--no-open'], async run(context) { return (await import('./commands.mjs')).importCollectionResponses(context); } },
    'chatgpt-publish': { aliases: [], options: ['--source', '--full-history'], flags: ['--full-history'], async run(context) { return (await import('./commands.mjs')).publishPendingCollection(context); } },
  },
};
