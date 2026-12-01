import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot, workspaceRoot, hash, DAY_BOUNDARY_VERSION, readJson, acquireLock } from '../core/common.mjs';
import { publishSource } from '../core/source-packet.mjs';
import { verifySources } from '../core/verification.mjs';
import { readTimelineDay } from '../core/timeline.mjs';

const dates = ['2026-08-01', '2026-08-31', '2026-09-01', '2026-09-30', '2026-10-01', '2026-10-11'];
const boundary = { timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: DAY_BOUNDARY_VERSION };
const sourceIds = ['codex-windows-test', 'codex-linux-test', 'cursor-test'];
async function assertReleasedViewer(config) {
  assert.deepEqual(await fs.readdir(config.runtimeRoot), ['viewer-0.lock.lease.sqlite']);
  assert.equal((await fs.stat(path.join(config.runtimeRoot, 'viewer-0.lock.lease.sqlite'))).size, 0);
  const lease = await acquireLock(config, path.join(config.runtimeRoot, 'viewer-0.lock'));
  await lease.release();
}

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'verification-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = { workspaceRoot, scriptsRoot, dataRoot: path.join(root, 'data'), runtimeRoot: path.join(root, 'viewer'), sourceId: 'viewer', timezone: 'Asia/Shanghai', dayBoundaryHour: 4, viewer: true, codexHome: null, codexExe: null, host: '127.0.0.1', port: 0, syncIntervalMs: 0 };
  await fs.mkdir(config.dataRoot); await fs.mkdir(config.runtimeRoot);
  for (const sourceId of sourceIds) {
    const kind = sourceId.startsWith('cursor') ? 'cursor' : 'codex';
    const producer = { ...config, viewer: false, sourceId, writerId: 'writer-' + sourceId, sourceKind: kind, sourceLabel: sourceId };
    const registry = [{ id: sourceId + '-workspace-one', name: `${sourceId} 同仓库第一个目录`, paths: [] }, { id: sourceId + '-workspace-two', name: `${sourceId} 同仓库第二个目录`, paths: [] }, { id: 'topic-independent', name: '各端独立主题', paths: [] }];
    const days = dates.map(date => ({
      schema_version: 1, source_id: sourceId, date, ...boundary, input_hash: hash({ sourceId, date }), generated_at: '2026-10-11T08:00:00Z', model: kind === 'codex' ? 'gpt-6-luna' : 'fixture-cursor-model', reasoning_effort: kind === 'codex' ? 'high' : 'medium', provisional: false, coverage: { status: sourceId === 'codex-linux-test' ? 'partial' : 'complete', errors: [] },
      projects: registry.map(project => ({ project_id: project.id, project_name: project.name, brief: sourceId + '：' + date, work: ['测试发布材料'], results: ['完整来源条目'], blockers: [], next_steps: [], source_refs: ['same-session-id'] })),
    }));
    const display = { protocol_version: 1, source_id: sourceId, ...boundary, projects: registry.map(project => ({ project_id: project.id, kind: project.id.startsWith('topic-') ? 'external' : 'codex_project', repository: project.id.startsWith('topic-') ? null : 'github.com/owner/shared-project' })), anchors: Object.fromEntries(days.map(day => [day.date, Object.fromEntries(day.projects.map(project => [project.project_id, { summary_hash: hash(project), input_hash: day.input_hash, fraction: .5, source: 'missing', approximate: true, count: 0, kind: project.project_id.startsWith('topic-') ? 'external' : 'codex_project', membership_status: 'unknown' }]))])) };
    await publishSource(producer, { protocol_version: 1, source: { source_id: sourceId, writer_id: producer.writerId, kind, label: sourceId, ...boundary }, projects: registry, days, display });
  }
  return config;
}

test('real shared Web verifies every source row across month windows without Codex login or private history', async t => {
  const config = await fixture(t), reads = [];
  for (const method of ['readFile', 'stat', 'readdir']) {
    const original = fs[method];
    t.mock.method(fs, method, async (file, ...args) => {
      if (/[/\\]\.codex(?:[/\\]|$)|[/\\](?:snapshot\.json|auth\.json|state_\d+\.sqlite)$/.test(String(file))) {
        reads.push(String(file));
        throw new Error('Private history access is forbidden for verification');
      }
      return original(file, ...args);
    });
  }
  const report = await verifySources(config, { expectedSources: sourceIds });
  assert.equal(report.verified, true);
  assert.equal(report.mode, 'view_only');
  assert.equal(report.codex_home, null);
  assert.equal(report.codex_executable, null);
  assert.deepEqual(report.sources.map(source => source.source_id).sort(), [...sourceIds].sort());
  assert.equal(report.sources.every(source => source.days === dates.length && source.first === dates[0] && source.last === dates.at(-1)), true);
  assert.equal(report.windows, 3);
  assert.equal(report.source_entries, sourceIds.length * dates.length * 3);
  assert.equal(report.shared_project_days, dates.length);
  assert.deepEqual(reads, []);
  await assertReleasedViewer(config);
});

test('an expected source that has not uploaded fails before starting a Web server', async t => {
  const config = await fixture(t);
  await assert.rejects(verifySources(config, { expectedSources: [...sourceIds, 'cursor-missing'] }), /An expected source has not been uploaded: cursor-missing/);
  assert.deepEqual(await fs.readdir(config.runtimeRoot), []);
});

test('verification detects a consistently omitted source row in both timeline and detail responses', async t => {
  const config = await fixture(t), actualFetch = globalThis.fetch;
  const omit = day => {
    if (day.date !== dates[1]) return;
    for (const project of day.projects) project.sourceEntries = project.sourceEntries.filter(entry => !(entry.source_id === 'codex-linux-test' && entry.project_id === 'codex-linux-test-workspace-two'));
  };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const response = await actualFetch(url, options);
    if (!/\/api\/(?:timeline\?|days\/)/.test(String(url))) return response;
    const value = await response.json();
    if (value.days) for (const day of value.days) omit(day);
    else omit(value);
    return new Response(JSON.stringify(value), { status: response.status, headers: response.headers });
  });
  await assert.rejects(verifySources(config, { expectedSources: sourceIds }), /The Web must preserve every daily project entry from every source/);
  await assertReleasedViewer(config);
});

test('same-source published topic redirects accept one canonical entry while retaining both original facts and references', async t => {
  const config = await fixture(t), sourceId = sourceIds[1], sourceBase = path.join(config.dataRoot, 'sources', sourceId), active = await readJson(path.join(sourceBase, 'active.json'));
  const root = path.join(sourceBase, 'versions', active.version), registry = await readJson(path.join(root, 'projects.json')), display = await readJson(path.join(root, 'display.json')), day = await readJson(path.join(root, 'days', dates[0] + '.json'));
  registry.push({ id: 'topic-old-alias', name: '旧主题名', paths: [], topic_redirect: 'topic-independent' });
  const oldRow = { project_id: 'topic-old-alias', project_name: '旧主题名', brief: '早期事实概述', work: ['早期实现'], results: ['早期验证'], blockers: ['早期遗留'], next_steps: ['继续跟进'], source_refs: ['early-session'] };
  day.projects.push(oldRow);
  display.projects.push({ project_id: oldRow.project_id, kind: 'external', repository: null });
  display.anchors[day.date][oldRow.project_id] = { summary_hash: hash(oldRow), input_hash: day.input_hash, fraction: .5, source: 'missing', approximate: true, count: 0, kind: 'external', membership_status: 'unknown' };
  await publishSource({ ...config, sourceId, writerId: 'writer-' + sourceId }, { protocol_version: 1, source: await readJson(path.join(root, 'source.json')), projects: registry, days: [day], display: { ...display, anchors: { [day.date]: display.anchors[day.date] } } });
  const result = await verifySources(config, { expectedSources: sourceIds });
  assert.equal(result.source_entries, sourceIds.length * dates.length * 3);
  const detail = await readTimelineDay(config, day.date), canonical = detail.projects.flatMap(project => project.sourceEntries).find(entry => entry.source_id === sourceId && entry.project_id === 'topic-independent');
  assert.ok(canonical.brief.includes('早期事实概述'));
  assert.ok(canonical.brief.includes(sourceId + '：' + day.date));
  assert.deepEqual(new Set(canonical.source_refs), new Set(['same-session-id', 'early-session']));
  assert.deepEqual(canonical.work, ['测试发布材料', '早期实现']);
  assert.deepEqual(canonical.results, ['完整来源条目', '早期验证']);
  assert.deepEqual(canonical.blockers, ['早期遗留']);
  assert.deepEqual(canonical.next_steps, ['继续跟进']);
});
