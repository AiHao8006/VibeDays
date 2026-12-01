import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import claude from '../index.mjs';
import { collectClaudeRecords } from '../records.mjs';
import { safeMessage } from '../../../core/records/privacy.mjs';
import { recordSnapshotCoverage } from '../../../core/records/coverage.mjs';
import { hash } from '../../../shared/local-files.mjs';

const scripts = fileURLToPath(new URL('../../../', import.meta.url));
const endpoint = { endpoint_id: 'd0123456789abcdef0123456789abcdef-claude-1', platform: 'claude' };
const time = '2026-11-24T01:00:00Z', baselineAt = '2026-11-24T00:00:00Z';
const event = (id, role, content, extra = {}) => ({ type: role, uuid: id, sessionId: 'native-session', timestamp: time, cwd: '/work/synthetic-project', message: { role, content, ...(role === 'assistant' ? { stop_reason: 'end_turn' } : {}) }, ...extra });
const context = extra => ({ baselineAt, transform: raw => safeMessage(raw, endpoint), ...extra });
async function fixture(t, rows = []) {
  const parent = path.join(scripts, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'claude-records-'));
  t.after(async () => {
    assert.ok(root.startsWith(parent + path.sep));
    await fs.rm(root, { recursive: true, force: true });
  });
  const home = path.join(root, 'claude'), project = path.join(home, 'projects', '-work-synthetic-project');
  await fs.mkdir(project, { recursive: true });
  const file = path.join(project, 'native-session.jsonl');
  await fs.writeFile(file, rows.map(row => JSON.stringify(row) + '\n').join(''));
  return { home, project, file, config: { claudeHome: home } };
}

test('ordinary native text excludes tools, reasoning, injections, sidechains and attachments', async t => {
  const rows = [
    event('human', 'user', [{ type: 'text', text: 'A genuine synthetic human request.' }, { type: 'image', source: { data: 'NEVER_PUBLISH_IMAGE' } }]),
    event('formal', 'assistant', [{ type: 'thinking', thinking: 'NEVER_PUBLISH_REASONING' }, { type: 'text', text: 'A completed synthetic formal answer.' }]),
    event('tool-user', 'user', [{ type: 'tool_result', content: 'NEVER_PUBLISH_TOOL' }, { type: 'text', text: 'tool adjacent text' }]),
    event('tool-assistant', 'assistant', [{ type: 'text', text: 'tool progress' }, { type: 'tool_use', name: 'shell', input: { secret: 'not text' } }]),
    event('side', 'assistant', 'NEVER_PUBLISH_SIDECHAIN', { isSidechain: true }),
    event('meta', 'user', 'NEVER_PUBLISH_META', { isMeta: true }),
    event('transcript-only', 'user', 'NEVER_PUBLISH_TRANSCRIPT_ONLY', { isVisibleInTranscriptOnly: true }),
    event('tool-injected', 'user', 'NEVER_PUBLISH_TOOL_DISPATCH', { sourceToolAssistantUUID: 'native-assistant-tool' }),
    event('system-origin', 'user', 'NEVER_PUBLISH_SYSTEM_ORIGIN', { promptSource: 'system' }),
    event('task-origin', 'user', 'NEVER_PUBLISH_TASK_ORIGIN', { turnOrigin: 'task_notification' }),
    event('structured-origin', 'user', 'NEVER_PUBLISH_STRUCTURED_ORIGIN', { origin: { kind: 'task-notification', producer: 'fixture', runId: 'fixture-run' } }),
    event('notification', 'user', '<task-notification>NEVER_PUBLISH_NOTIFICATION</task-notification>'),
    event('command', 'user', '<command-name>/clear</command-name>'),
    { type: 'system', content: 'NEVER_PUBLISH_SYSTEM' },
  ];
  const f = await fixture(t, rows), before = await fs.readFile(f.file);
  const result = await collectClaudeRecords(f.config, context());
  assert.deepEqual(result.messages.map(row => row.id), ['human', 'formal']);
  assert.equal(result.deferred_records.length, 0);
  assert.ok(!JSON.stringify(result).includes('NEVER_PUBLISH'));
  assert.ok(!JSON.stringify(result).includes('/work/'));
  assert.deepEqual(await fs.readFile(f.file), before, 'native transcript bytes remain unchanged');
});

test('injected text wrappers following genuine human text are removed per content block', async t => {
  const f = await fixture(t, [event('blocks', 'user', [{ type: 'text', text: 'Genuine human text.' }, { type: 'text', text: '<system-reminder>NEVER_PUBLISH_INJECTED_CONTEXT</system-reminder>' }]), event('same-block', 'user', 'Other human text.\n<system-reminder>NEVER_PUBLISH_TAIL</system-reminder>'), event('open-wrapper', 'user', 'Retained human prefix.\n<system-reminder>NEVER_PUBLISH_UNCLOSED'), event('slash-command', 'user', '<command-message>NEVER_PUBLISH_COMMAND</command-message><command-name>/example</command-name><command-args>NEVER_PUBLISH_ARGS</command-args>'), event('ide-context', 'user', 'Genuine IDE request.\n<ide_opened_file>NEVER_PUBLISH_FILE</ide_opened_file>\n<ide_selection>NEVER_PUBLISH_SELECTION</ide_selection>')]);
  const result = await collectClaudeRecords(f.config, context());
  assert.deepEqual(result.messages.map(row => row.text), ['Genuine human text.', 'Other human text.', 'Retained human prefix.', 'Genuine IDE request.']);
  assert.ok(!JSON.stringify(result).includes('NEVER_PUBLISH'));
});

test('obsolete revisions cannot repeatedly fill the prefix ahead of interleaved new messages', async t => {
  const f = await fixture(t, [event('revised', 'user', 'Old obsolete text '.repeat(25)), event('fresh', 'user', 'New eligible text '.repeat(25)), event('revised', 'user', 'Already confirmed latest text')]);
  const all = await collectClaudeRecords(f.config, context());
  const confirmed = all.messages.find(row => row.id === 'revised');
  const result = await collectClaudeRecords(f.config, context({ maximumBytes: 1100, knownRecords: { [confirmed.native_key]: { content_revision: confirmed.revision } } }));
  assert.deepEqual(result.messages.map(row => row.id), ['fresh']); assert.equal(result.has_more, false);
  await fs.writeFile(f.file, [event('obsolete-formal', 'assistant', 'Earlier obsolete answer '.repeat(25)), event('fresh', 'user', 'New eligible text '.repeat(25)), event('obsolete-formal', 'assistant', [{ type: 'tool_use', name: 'shell' }])].map(row => JSON.stringify(row) + '\n').join(''));
  const withoutConfirmation = await collectClaudeRecords(f.config, context({ maximumBytes: 1100 }));
  assert.deepEqual(withoutConfirmation.messages.map(row => row.id), ['fresh']); assert.equal(withoutConfirmation.has_more, false);
});

test('unknown and interrupted answers defer body-free until the same native UUID becomes final', async t => {
  const unknown = event('unknown', 'assistant', 'SECRET_DEFERRED_BODY', { message: { role: 'assistant', content: 'SECRET_DEFERRED_BODY', stop_reason: null } });
  const unfinished = event('limited', 'assistant', 'LIMITED_BODY', { message: { role: 'assistant', content: 'LIMITED_BODY', stop_reason: 'max_tokens' } });
  const f = await fixture(t, [event('human', 'user', 'Synthetic prompt'), unknown, unfinished]);
  const first = await collectClaudeRecords(f.config, context());
  assert.deepEqual(first.messages.map(row => row.id), ['human']);
  assert.deepEqual(first.deferred_records.map(row => row.reason), ['final_state_unknown', 'unfinished']);
  assert.ok(!JSON.stringify(first).includes('DEFERRED_BODY'));
  assert.equal(recordSnapshotCoverage(first, baselineAt).days['2026-11-24'].deferred_assistant_records, 2);
  await fs.appendFile(f.file, JSON.stringify(event('unknown', 'assistant', 'Completed version')) + '\n');
  const second = await collectClaudeRecords(f.config, context());
  assert.deepEqual(second.messages.map(row => row.id), ['human', 'unknown']);
  assert.equal(second.deferred_records.length, 1);
  assert.equal(second.messages[1].native_key, hash(['native-session', 'unknown']));
});

test('the latest same-ID revision wins and a later tool envelope cannot preserve earlier text', async t => {
  const f = await fixture(t, [event('human', 'user', 'First version'), event('human', 'user', 'Second version'), event('formal', 'assistant', 'Earlier answer'), event('formal', 'assistant', [{ type: 'tool_use', name: 'shell' }])]);
  const first = await collectClaudeRecords(f.config, context());
  assert.equal(first.messages.length, 1); assert.equal(first.messages[0].text, 'Second version');
  const known = { [first.messages[0].native_key]: { content_revision: first.messages[0].revision } };
  const repeated = await collectClaudeRecords(f.config, context({ knownRecords: known }));
  assert.equal(repeated.messages.length, 0);
  await fs.appendFile(f.file, JSON.stringify(event('human', 'user', 'Third version')) + '\n');
  const changed = await collectClaudeRecords(f.config, context({ knownRecords: known }));
  assert.equal(changed.messages.length, 1); assert.equal(changed.messages[0].text, 'Third version');
  assert.equal(changed.messages[0].native_key, first.messages[0].native_key);
  assert.notEqual(changed.messages[0].revision, first.messages[0].revision);
});

test('baseline filters old messages but retains new messages in existing sessions', async t => {
  const f = await fixture(t, [event('old', 'user', 'Old text', { timestamp: baselineAt }), event('new', 'user', 'New text'), event('undated', 'user', 'No genuine date', { timestamp: 'not a date' }), event('local-time', 'assistant', 'Missing timezone', { timestamp: '2026-11-24T12:00:00' })]);
  const result = await collectClaudeRecords(f.config, context());
  assert.deepEqual(result.messages.map(row => row.id), ['new']);
  assert.equal(result.coverage.read_limitations, true);
});

test('confirmed rows do not consume a new bounded prefix, allowing backlog to drain', async t => {
  const f = await fixture(t, Array.from({ length: 12 }, (_, index) => event('message-' + index, 'user', 'Synthetic bounded text '.repeat(15))));
  const knownRecords = {}, ids = new Set(); let scans = 0, result;
  do {
    result = await collectClaudeRecords(f.config, context({ knownRecords, maximumBytes: 1800 })); scans++;
    for (const row of result.messages) { assert.ok(!ids.has(row.id)); ids.add(row.id); knownRecords[row.native_key] = { content_revision: row.revision }; }
    assert.ok(Buffer.byteLength(result.messages.map(row => JSON.stringify(row) + '\n').join('')) <= 1800);
    assert.ok(scans < 15);
  } while (result.has_more);
  assert.ok(scans > 1); assert.equal(ids.size, 12);
  assert.equal((await collectClaudeRecords(f.config, context({ knownRecords, maximumBytes: 1800 }))).messages.length, 0);
});

test('shared privacy filtering precedes byte limits and stays stable on repeated transforms', async t => {
  const f = await fixture(t, [event('private', 'user', 'password=synthetic-secret-value\n' + '中'.repeat(40000))]);
  const result = await collectClaudeRecords(f.config, context());
  const row = result.messages[0];
  assert.ok(!row.text.includes('synthetic-secret-value')); assert.ok(row.text.includes('[REDACTED]'));
  assert.ok(Buffer.byteLength(row.text) <= 65536); assert.ok(!row.text.includes('\ufffd'));
  assert.equal(safeMessage(row, endpoint).revision, row.revision);
});

test('subagent directories and agent-prefixed logs are skipped', async t => {
  const f = await fixture(t, [event('human', 'user', 'Genuine primary synthetic prompt')]);
  await fs.mkdir(path.join(f.project, 'subagents'));
  await fs.writeFile(path.join(f.project, 'subagents', 'child.jsonl'), JSON.stringify(event('child', 'user', 'child dispatch')) + '\n');
  await fs.writeFile(path.join(f.project, 'agent-native.jsonl'), JSON.stringify(event('child2', 'assistant', 'child output')) + '\n');
  assert.deepEqual((await collectClaudeRecords(f.config, context())).messages.map(row => row.id), ['human']);
});

test('torn and oversized native lines are limited without retaining bodies or blocking later events', async t => {
  const f = await fixture(t);
  await fs.writeFile(f.file, JSON.stringify(event('oversized', 'user', 'x'.repeat(4 * 1024 * 1024))) + '\n' + JSON.stringify(event('normal', 'user', 'Retained normal text')) + '\n' + '{"unfinished":');
  const result = await collectClaudeRecords(f.config, context());
  assert.deepEqual(result.messages.map(row => row.id), ['normal']); assert.equal(result.coverage.read_limitations, true);
});

test('native root is required and collection never creates missing history', async t => {
  const f = await fixture(t);
  const missing = path.join(f.home, 'does-not-exist');
  await assert.rejects(collectClaudeRecords({ claudeHome: missing }, context()), { code: 'CLAUDE_RECORD_ROOT_MISSING' });
  assert.equal(await fs.stat(missing).catch(() => null), null);
});

test('cancelled collection stops without reading or changing native data', async t => {
  const f = await fixture(t, [event('human', 'user', 'Synthetic text')]), controller = new AbortController(); controller.abort();
  await assert.rejects(collectClaudeRecords(f.config, context({ signal: controller.signal })), { code: 'TASK_INTERRUPTED' });
});

test('external snapshot guards reject stale, invalid and changed copies while native roots need none', async t => {
  const f = await fixture(t, [event('human', 'user', 'Synthetic text')]), marker = path.join(f.home, '.vibedays-snapshot.json');
  const now = '2026-11-24T02:00:00Z';
  const guard = { schema_version: 1, state: 'ready', synchronized_at: '2026-11-24T01:59:00Z', expires_at: '2026-11-24T02:02:00Z' };
  assert.equal((await collectClaudeRecords(f.config, context({ now }))).messages.length, 1);
  await fs.writeFile(marker, JSON.stringify(guard));
  assert.equal((await collectClaudeRecords(f.config, context({ now }))).messages.length, 1);
  for (const patch of [{ state: 'syncing' }, { schema_version: 2 }, { snapshot_id: 'invalid' }]) {
    await fs.writeFile(marker, JSON.stringify({ ...guard, ...patch }));
    await assert.rejects(collectClaudeRecords(f.config, context({ now })), { code: 'CLAUDE_SNAPSHOT_UNAVAILABLE' });
  }
  for (const patch of [{ synchronized_at: '2026-11-24T02:01:00Z' }, { expires_at: now }]) {
    await fs.writeFile(marker, JSON.stringify({ ...guard, ...patch }));
    await assert.rejects(collectClaudeRecords(f.config, context({ now })), { code: 'CLAUDE_SNAPSHOT_STALE' });
  }
  await fs.writeFile(marker, JSON.stringify(guard));
  await assert.rejects(collectClaudeRecords(f.config, context({ now, onProgress: async value => { if (value.completed === value.total) await fs.writeFile(marker, JSON.stringify({ ...guard, synchronized_at: '2026-11-24T01:59:30Z' })); } })), { code: 'CLAUDE_SNAPSHOT_CHANGED' });
  await fs.writeFile(marker, JSON.stringify(guard));
  await assert.rejects(collectClaudeRecords(f.config, context({ now, onProgress: async value => { if (value.completed === value.total) await fs.rm(marker); } })), { code: 'CLAUDE_SNAPSHOT_CHANGED' });
  const identified = { ...guard, snapshot_id: 'a'.repeat(64) };
  await fs.writeFile(marker, JSON.stringify(identified));
  const refreshed = await collectClaudeRecords(f.config, context({ now, onProgress: async value => { if (value.completed === value.total) await fs.writeFile(marker, JSON.stringify({ ...identified, synchronized_at: '2026-11-24T01:59:30Z', expires_at: '2026-11-24T02:03:00Z' })); } }));
  assert.equal(refreshed.messages.length, 1, 'renewing freshness for the same content generation does not invalidate collection');
  await fs.writeFile(marker, JSON.stringify(identified));
  await assert.rejects(collectClaudeRecords(f.config, context({ now, onProgress: async value => { if (value.completed === value.total) await fs.writeFile(marker, JSON.stringify({ ...identified, snapshot_id: 'b'.repeat(64) })); } })), { code: 'CLAUDE_SNAPSHOT_CHANGED' });
});

test('source and snapshot links are refused without following their targets', async t => {
  const f = await fixture(t, [event('human', 'user', 'Synthetic text')]);
  const link = path.join(f.project, 'linked.jsonl');
  try { await fs.symlink(f.file, link, 'file'); }
  catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) { t.skip('The Windows account cannot create file links.'); return; } throw error; }
  await assert.rejects(collectClaudeRecords(f.config, context()), { code: 'CLAUDE_RECORD_LINK' });
});

test('descriptor uses an explicit configuration root and canonical native adapter', () => {
  assert.equal(claude.id, 'claude'); assert.ok(claude.aliases.includes('claude-code'));
  assert.equal(claude.collectorOptions('claude', { recordRoot: '/explicit-root' }).recordRoot, '/explicit-root');
  assert.equal(claude.collectorOptions('claude', {}, { claudeConfigDir: '/environment-root' }).recordRoot, '/environment-root');
  assert.equal(claude.recordsConfig({}, { endpoint: { recordRoot: '/registered-root' } }).claudeHome, '/registered-root');
});
