import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, DAY_BOUNDARY_VERSION, hash, scriptsRoot, workspaceRoot } from '../../../core/common.mjs';
import { newChangeStamp, withUserDataLock, writePreferencePatch } from '../../../core/preferences.mjs';
import { cleanUserBody, summarizeHeartbeatDay } from '../backend/statistics.mjs';
import { heartbeatRelative, publicHeartbeat, updateHeartbeat, validateHeartbeatDocument, mergeHeartbeatDocuments } from '../backend/store.mjs';
import * as sync from '../backend/sync.mjs';
import { heartbeatPoint, bubbleHeartbeat } from '../web/geometry.js';
import { mount } from '../web/index.js';
import { addUserMessageCounts } from '../../../core/user-message-counts.mjs';

const date = '2026-10-14', sourceId = 'codex-heartbeat-test';
const row = (id = 'project-one', refs = ['session-one']) => ({ project_id: id, project_name: 'Fictional project', brief: 'Implemented export.', work: ['Implemented export'], results: ['Export verified'], blockers: [], next_steps: [], source_refs: refs });
const day = (projects = [row()]) => ({ schema_version: 1, source_id: sourceId, date, timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION, input_hash: hash('material'), coverage: { status: 'complete' }, projects });
const message = (extra = {}) => ({ id: 'message-one', sessionId: 'session-one', projectId: 'project-one', timestamp: date + 'T04:00:00+08:00', role: 'user', text: '你好😀', ...extra });
const material = (messages = [message()]) => ({ date, inputHash: hash('material'), messages, coverage: { status: 'complete' } });
function documentFor(d = day(), m = material(), classify = () => 'human') { return { ...summarizeHeartbeatDay(sourceId, d, m, classify), change: newChangeStamp({ sourceId }) }; }
async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'heartbeat-'));
  const config = { workspaceRoot, scriptsRoot, runtimeRoot: path.join(root, 'runtime'), dataRoot: path.join(root, 'data'), sourceId, sourceKind: 'codex', writerId: 'synthetic-writer', timezone: 'Asia/Shanghai' };
  t.after(() => fs.rm(root, { recursive: true, force: true })); return config;
}
const enable = config => withUserDataLock(config, () => writePreferencePatch(config, { heartbeatEnabled: true }));
async function publishFixture(config, d = day()) {
  const root = path.join(config.dataRoot, 'sources', sourceId);
  await atomicJson(path.join(root, 'source.json'), { schema_version: 1, source_id: sourceId, timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION, writer_id: config.writerId });
  await atomicJson(path.join(root, 'days', date + '.json'), d);
  return root;
}

test('fixed Beijing day boundaries, logarithm cap and Unicode code points', () => {
  const doc = documentFor(); validateHeartbeatDocument(doc);
  const observation = doc.projects['project-one'].observations[0];
  assert.equal(observation.characters, 3);
  assert.equal(observation.timestamp, '2026-10-13T20:00:00.000Z');
  assert.deepEqual(heartbeatPoint(date, { ...observation, characters: 10000 }), { x: 0, height: .7 });
  assert.equal(heartbeatPoint(date, { ...observation, characters: 1000000 }).height, .7);
  assert.equal(heartbeatPoint(date, { ...observation, timestamp: '2026-10-14T08:00:00.000Z' }).x, .5);
  assert.equal(heartbeatPoint(date, { ...observation, timestamp: '2026-10-14T20:00:00.000Z' }), null);
  assert.equal(heartbeatPoint(date, { ...observation, timestamp: '2026-10-13T19:59:59.999Z' }), null);
});

test('central deltas retain old pulses, replace stable revisions and never claim complete raw coverage', async t => {
  const config = await fixture(t); await enable(config); await publishFixture(config);
  await updateHeartbeat(config, { materials: { days: [material()], classify: () => 'human' } });
  const read = () => fs.readFile(path.join(config.dataRoot, heartbeatRelative(sourceId, date)), 'utf8').then(JSON.parse);
  const first = await read(), original = first.projects['project-one'].observations[0];
  const next = { ...day(), input_hash: hash('new-delta') };
  next.projects[0].results.push('A later verified result.');
  await publishFixture(config, next);
  const delta = { ...material([message({ id: 'later-message', text: 'Later work', timestamp: date + 'T09:00:00+08:00' })]), inputHash: next.input_hash };
  await updateHeartbeat(config, { materials: { days: [delta], classify: () => 'human' }, incrementalRecords: true });
  let current = await read();
  assert.equal(current.projects['project-one'].coverage, 'partial');
  assert.equal(current.projects['project-one'].observations.length, 2);
  assert.deepEqual(current.projects['project-one'].observations[0], original);
  const revised = { ...material([message({ text: 'Revised' })]), inputHash: next.input_hash };
  await updateHeartbeat(config, { materials: { days: [revised], classify: () => 'human' }, incrementalRecords: true });
  current = await read();
  assert.equal(current.projects['project-one'].observations.length, 2);
  assert.equal(current.projects['project-one'].observations.find(item => item.id === original.id).characters, 7);
  revised.messages[0].text = '';
  await updateHeartbeat(config, { materials: { days: [revised], classify: () => 'human' }, incrementalRecords: true });
  assert.equal((await read()).projects['project-one'].observations.some(item => item.id === original.id), false);
  await updateHeartbeat(config, { materials: { days: [{ ...delta, completeSnapshot: true }], classify: () => 'human' }, incrementalRecords: true });
  current = await read();
  assert.equal(current.projects['project-one'].observations.length, 1);
  assert.equal(current.projects['project-one'].coverage, 'complete');
});

test('only verified humans contribute and injected wrappers do not inflate bodies', () => {
  assert.equal(cleanUserBody('<environment_context>long injected context</environment_context><user_query>你好😀</user_query>'), '你好😀');
  assert.equal(cleanUserBody('Message Type: NEW_TASK\nTask name: child'), '');
  const messages = [message(), message({ id: 'assistant', role: 'assistant' }), message({ id: 'agent', kind: 'agent' }), message({ id: 'unknown', kind: 'unknown' }), message({ id: 'wrapper', text: '<recommended_plugins>injected</recommended_plugins>' }), message({ id: 'tool', role: 'tool' })];
  const doc = documentFor(day(), material(messages), value => value.kind || 'human');
  assert.equal(doc.projects['project-one'].observations.length, 1);
  assert.equal(doc.projects['project-one'].coverage, 'partial');
  assert.ok(!JSON.stringify(doc).includes('你好'));
  assert.ok(!JSON.stringify(doc).includes('message-one'));
  assert.ok(!JSON.stringify(doc).includes('session-one'));
});

test('verified incremental observations become complete only when their exact published count reconciles', async t => {
  const config = await fixture(t); await enable(config);
  const first = material(), next = material([message(), message({ id: 'second', text: 'Second prompt' })]);
  let d = addUserMessageCounts(day(), next, () => 'human');
  d.coverage = { ...d.coverage, status: 'partial', records_coverage: { schema_version: 1, base_status: 'complete' }, source_limitation: 'adapter_scope_limited', deferred_assistant_records: 1, errors: ['deferred_unfinished'] };
  await publishFixture(config, d);
  await updateHeartbeat(config, { materials: { days: [first], classify: () => 'human' }, incrementalRecords: true });
  let visible = await publicHeartbeat(config);
  assert.equal(visible.rows[0].coverage, 'partial');
  const second = material([next.messages[1]]);
  await updateHeartbeat(config, { materials: { days: [second], classify: () => 'human' }, incrementalRecords: true });
  visible = await publicHeartbeat(config);
  assert.equal(visible.rows[0].coverage, 'complete');
  assert.equal(visible.rows[0].observations.length, 2);
  d.coverage.records_coverage.base_status = 'partial';
  d.coverage.errors = ['Some uploaded text was lost.'];
  await publishFixture(config, d);
  await updateHeartbeat(config, { materials: { days: [next], classify: () => 'human' }, incrementalRecords: true });
  assert.equal((await publicHeartbeat(config)).rows[0].coverage, 'partial');
});

test('scope limits and assistant deferral do not imply missing human timestamps, while truncation and backlog do', () => {
  const d = day();
  for (const limit of ['adapter_scope_limited', 'undated_final_state']) {
    d.coverage = { status: 'partial', records_coverage: { schema_version: 1, base_status: 'complete' }, source_limitation: limit, errors: ['deferred_final_state_unknown'] };
    const m = material(); m.coverage = { status: 'partial', scope: 'uploaded_text_records', source_limitation: limit };
    assert.equal(documentFor(d, m).projects['project-one'].coverage, 'complete');
    assert.equal(documentFor(d, { ...m, messages: [message({ truncation: { original_bytes: 100000 } })] }).projects['project-one'].coverage, 'partial');
  }
  d.coverage.source_limitation = 'backlog_pending';
  assert.equal(documentFor(d).projects['project-one'].coverage, 'partial');
  const skill = '<skill><name>synthetic</name><path>/synthetic/SKILL.md</path>Injected</skill>';
  assert.equal(documentFor(day(), material([message({ text: skill })])).projects['project-one'].observations.length, 0);
});

test('exact stable identity deduplication keeps repeats and separates independent sources', () => {
  const doc = documentFor(day(), material([message(), message(), message({ id: 'message-two', timestamp: '2026-10-14T05:00:00+08:00' })]));
  assert.equal(doc.projects['project-one'].observations.length, 2);
  const conflict = documentFor(day(), material([message(), message({ text: 'changed' })]));
  assert.equal(conflict.projects['project-one'].coverage, 'partial'); assert.deepEqual(conflict.projects['project-one'].observations, []);
  const rows = [sourceId, 'cursor-other'].map(source_id => ({ source_id, project_id: 'project-one', date, coverage: 'complete', observations: doc.projects['project-one'].observations }));
  const project = { sourceEntries: rows.map(row => ({ source_id: row.source_id, project_id: row.project_id })) };
  assert.equal(bubbleHeartbeat(date, project, rows).points.length, 4);
  project.sourceEntries.push(project.sourceEntries[0]);
  assert.equal(bubbleHeartbeat(date, project, rows).points.length, 4);
});

test('mismatched material, missing timestamps and ambiguous ownership remain incomplete', () => {
  let doc = documentFor(day(), { ...material(), inputHash: hash('changed') });
  assert.equal(doc.projects['project-one'].coverage, 'unknown'); assert.equal(doc.projects['project-one'].observations.length, 0);
  doc = documentFor(day(), material([message({ timestamp: null })])); assert.equal(doc.projects['project-one'].coverage, 'partial');
  doc = documentFor(day([row(), row('project-two')]), material([message({ projectId: null })]));
  assert.deepEqual(Object.values(doc.projects).map(item => item.observations.length), [0, 0]);
  assert.ok(Object.values(doc.projects).every(item => item.coverage === 'partial'));
  doc = documentFor(day([row(), row('project-two')]), material());
  assert.equal(doc.projects['project-one'].observations.length, 1); assert.equal(doc.projects['project-two'].observations.length, 0);
});

test('content-only diary warnings do not mark verified human message timing incomplete', () => {
  const d = day(), m = material();
  const coverage = { status: 'partial', errors: [
    { code: 'unsupported_message_content', sessionId: 'session-one' },
    { code: 'unknown_assistant_phase', sessionId: 'session-one' },
  ] };
  d.coverage = structuredClone(coverage); m.coverage = structuredClone(coverage);
  const doc = documentFor(d, m);
  assert.equal(doc.projects['project-one'].coverage, 'complete');
  assert.equal(doc.projects['project-one'].observations.length, 1);
  assert.equal(d.coverage.status, 'partial'); assert.equal(m.coverage.status, 'partial');
  m.messages.push(message({ id: 'missing-timestamp', timestamp: null }));
  assert.equal(documentFor(d, m).projects['project-one'].coverage, 'partial');
});

test('record-loss warnings stay incomplete and affect only their own project sessions', () => {
  const d = day([row(), row('project-two', ['session-two'])]);
  const m = material([message(), message({ id: 'two', sessionId: 'session-two', projectId: 'project-two' })]);
  for (const code of ['source_read_failed', 'invalid_json_record', 'missing_message_timestamp', 'incomplete_tail', 'unrecognized_warning']) {
    d.coverage = { status: 'partial', errors: [{ code, sessionId: 'session-one' }] };
    let doc = documentFor(d, m);
    assert.equal(doc.projects['project-one'].coverage, 'partial', code);
    assert.equal(doc.projects['project-two'].coverage, 'complete', code);
    d.coverage.errors[0].sessionId = undefined;
    doc = documentFor(d, m);
    assert.equal(doc.projects['project-two'].coverage, 'partial', code);
  }
  d.coverage = { status: 'partial', errors: [] };
  assert.equal(documentFor(d, m).projects['project-two'].coverage, 'partial');
  d.coverage = { status: 'unknown', errors: [{ code: 'unsupported_message_content' }] };
  assert.equal(documentFor(d, m).projects['project-two'].coverage, 'partial');
});

test('allowlist and own-source paths reject raw text, stale identities and invalid timestamps', () => {
  const original = documentFor();
  for (const mutate of [doc => { doc.messages = ['private']; }, doc => { doc.projects['project-one'].observations[0].text = 'private'; }, doc => { doc.projects['project-one'].observations[0].timestamp = '2026-10-14T20:00:00.000Z'; }, doc => { doc.change.updated_by = 'other-source'; }]) {
    const doc = structuredClone(original); mutate(doc); assert.throws(() => validateHeartbeatDocument(doc), { code: 'HEARTBEAT_INVALID' });
  }
  assert.throws(() => sync.validate(heartbeatRelative('other-source', date), original), { code: 'HEARTBEAT_INVALID' });
  const newer = structuredClone(original); newer.change = newChangeStamp({ sourceId }, [original.change]); newer.projects['project-one'].observations[0].characters = 5;
  assert.deepEqual(mergeHeartbeatDocuments(original, newer), newer);
  assert.deepEqual(mergeHeartbeatDocuments(newer, original), newer);
});

test('missing setting stops all private reads and creates no statistics', async t => {
  const config = await fixture(t);
  config.agentModule = { readUserCountMaterials() { throw new Error('Disabled feature read private data'); } };
  assert.deepEqual(await updateHeartbeat(config), { enabled: false, model_called: false });
  assert.deepEqual(await publicHeartbeat(config), { enabled: false, revision: null, rows: [] });
  await assert.rejects(fs.access(config.dataRoot), { code: 'ENOENT' });
});

test('local backfill preserves facts, caches unchanged stats and API rejects stale public evidence', async t => {
  const config = await fixture(t); await enable(config);
  const d = day(), m = material();
  d.coverage = m.coverage = { status: 'partial', errors: [{ code: 'unsupported_message_content', sessionId: 'session-one' }] };
  const root = await publishFixture(config, d);
  const available = { days: [m], classify: () => 'human' }, before = await fs.readFile(path.join(root, 'days', date + '.json'), 'utf8');
  const first = await updateHeartbeat(config, { materials: available });
  assert.equal(first.model_called, false); assert.equal(first.changed, 1); assert.equal(first.user_messages, 1);
  const second = await updateHeartbeat(config, { materials: available }); assert.equal(second.changed, 0);
  assert.equal(await fs.readFile(path.join(root, 'days', date + '.json'), 'utf8'), before);
  let result = await publicHeartbeat(config); assert.equal(result.rows[0].observations.length, 1); assert.equal(result.rows[0].coverage, 'complete');
  const changed = day(); changed.projects[0].results.push('More verified work'); await atomicJson(path.join(root, 'days', date + '.json'), changed);
  result = await publicHeartbeat(config); assert.deepEqual(result.rows[0].observations, []); assert.equal(result.rows[0].coverage, 'unknown');
  await withUserDataLock(config, () => writePreferencePatch(config, { heartbeatEnabled: false }));
  assert.equal((await publicHeartbeat(config)).enabled, false);
  assert.ok((await fs.stat(path.join(config.dataRoot, heartbeatRelative(sourceId, date)))).isFile());
});

test('sync listing supports all-source reads while captures publish only the current source', async t => {
  const config = await fixture(t), own = documentFor(), peer = structuredClone(own); peer.source_id = 'cursor-peer'; peer.change.updated_by = 'cursor-peer';
  await atomicJson(path.join(config.dataRoot, heartbeatRelative(sourceId, date)), own);
  await atomicJson(path.join(config.dataRoot, heartbeatRelative('cursor-peer', date)), peer);
  assert.equal((await sync.list(config, config.dataRoot)).length, 2);
  assert.deepEqual(await sync.list(config, config.dataRoot, { ownSourceOnly: true }), [heartbeatRelative(sourceId, date)]);
});

test('browser fetches once for a group of bubbles, draws behind text and cleans decorations', async () => {
  class Node {
    constructor(tag) { this.tagName = tag; this.children = []; this.attrs = {}; this.style = {}; this.className = ''; const classes = new Set(); this.classList = { add: name => classes.add(name), remove: name => classes.delete(name), contains: name => classes.has(name) }; }
    append(...items) { for (const item of items) { item.parent = this; this.children.push(item); } }
    prepend(item) { item.parent = this; this.children.unshift(item); }
    setAttribute(key, value) { this.attrs[key] = value; }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(item => item !== this); }
  }
  let calls = 0, layouts = 0;
  const observation = documentFor().projects['project-one'].observations[0], rows = [{ source_id: sourceId, project_id: 'project-one', date, coverage: 'partial', observations: [observation] }];
  const host = { document: { createElement: tag => new Node(tag), createElementNS: (_ns, tag) => new Node(tag) }, locale: () => 'zh', relayout: () => layouts++, api: async () => { calls++; return { enabled: true, revision: hash(rows), rows }; } };
  const api = mount(host); await api.configure({}); assert.equal(calls, 0);
  await api.configure({ heartbeatEnabled: true }); assert.equal(calls, 1); assert.equal(layouts, 1);
  const card = new Node('article'), title = new Node('span'), button = new Node('button'); card.append(button); button.append(title);
  const clean = api.decorateBubble({ date, project: { sourceEntries: [{ source_id: sourceId, project_id: 'project-one' }] }, card, title, color: '#32754d' });
  assert.equal(calls, 1); assert.equal(card.children[0].tagName, 'svg'); assert.equal(card.children[0].attrs['aria-hidden'], 'true');
  const layer = card.children[0], [defs, area, edge] = layer.children;
  assert.equal(defs.tagName, 'defs');
  const gradient = defs.children[0];
  assert.equal(gradient.tagName, 'linearGradient');
  assert.deepEqual(gradient.children.map(stop => stop.attrs['stop-opacity']), ['.26', '.12', '0']);
  assert.ok(gradient.children.every(stop => stop.attrs['stop-color'] === 'currentColor'));
  assert.equal(area.attrs.fill, `url(#${gradient.attrs.id})`);
  assert.match(area.attrs.d, /C/); assert.match(area.attrs.d, /L100,100L0,100Z$/);
  assert.equal(edge.attrs['vector-effect'], 'non-scaling-stroke');
  assert.equal(layer.style.color, '#32754d'); assert.equal(title.children.length, 1);
  const otherCard = new Node('article'), otherTitle = new Node('span');
  const cleanOther = api.decorateBubble({ date, project: { sourceEntries: [{ source_id: sourceId, project_id: 'project-one' }] }, card: otherCard, title: otherTitle, color: '#32754d' });
  assert.notEqual(otherCard.children[0].children[0].children[0].attrs.id, gradient.attrs.id);
  cleanOther(); assert.equal(otherCard.children.length, 0); assert.equal(otherTitle.children.length, 0);
  clean(); assert.equal(card.children.length, 1); assert.equal(title.children.length, 0);
  rows[0].coverage = 'complete'; await api.poll();
  const cleanComplete = api.decorateBubble({ date, project: { sourceEntries: [{ source_id: sourceId, project_id: 'project-one' }] }, card, title, color: '#32754d' });
  assert.equal(title.children.length, 0, 'complete heartbeat evidence shows no incomplete-coverage circle');
  cleanComplete();
  await api.configure({ heartbeatEnabled: false }); assert.equal(api.decorateBubble({}), undefined);
});

test('an opened bubble keeps its wave in the heading at the closed size', async () => {
  class Node {
    constructor(tag) { this.tagName = tag; this.children = []; this.attrs = {}; this.style = {}; this.className = ''; const classes = new Set(); this.classes = classes; this.classList = { add: name => classes.add(name), remove: name => classes.delete(name), contains: name => classes.has(name) }; }
    append(...items) { for (const item of items) { item.parent = this; this.children.push(item); } }
    prepend(item) { item.parent = this; this.children.unshift(item); }
    setAttribute(key, value) { this.attrs[key] = value; }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(item => item !== this); }
  }
  const observation = documentFor().projects['project-one'].observations[0], rows = [{ source_id: sourceId, project_id: 'project-one', date, coverage: 'complete', observations: [observation] }];
  const host = { document: { createElement: tag => new Node(tag), createElementNS: (_ns, tag) => new Node(tag) }, locale: () => 'en', relayout() {}, api: async () => ({ enabled: true, revision: hash(rows), rows }) };
  const api = mount(host); await api.configure({ heartbeatEnabled: true });
  const project = { sourceEntries: [{ source_id: sourceId, project_id: 'project-one' }] };
  const decorate = expanded => { const card = new Node('article'), title = new Node('span'), button = new Node('button'); button.offsetHeight = 102; card.append(button); button.append(title); api.decorateBubble({ date, project, card, title, button, expanded, color: '#32754d' }); return card.children[0]; };
  const closed = decorate(false), opened = decorate(true);
  assert.equal(closed.style.height, undefined, 'a closed bubble keeps the stylesheet height');
  assert.equal(closed.classes.has('heartbeat-heading'), false);
  assert.equal(opened.style.height, '100px', 'the opened heading wave matches the closed inner height');
  assert.equal(opened.classes.has('heartbeat-heading'), true);
});
