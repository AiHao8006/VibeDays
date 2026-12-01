import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import childProcess from 'node:child_process';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import { Readable, Writable } from 'node:stream';
import { atomicJson, hash, scriptsRoot } from '../core/common.mjs';
import { loadHistory, historyView, bubbleHistoryId } from '../core/history.mjs';
import { runHistoryCli, renderHistory } from '../app/history.mjs';
import { copyRuntimeInstall } from './helpers/install.mjs';

const boundary = { timezone: 'Asia/Shanghai', day_boundary_hour: 4, day_boundary_version: 'asia-shanghai-0400-v1' };
const now = new Date('2026-10-23T04:00:00Z');
async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'history-reader-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'AIdiaryData'), source = path.join(dataRoot, 'sources', 'synthetic-agent');
  await atomicJson(path.join(source, 'source.json'), { source_id: 'synthetic-agent', label: 'Synthetic source', kind: 'imported', ...boundary });
  await atomicJson(path.join(source, 'projects.json'), ['alpha', 'beta'].map(id => ({ id, name: 'Same project name', paths: [] })));
  const dates = ['2025-12-31', '2026-01-01', '2026-01-03', '2026-10-20', '2026-10-21', '2026-10-22', '2026-10-23'];
  for (const date of dates) {
    const rows = [{ project_id: 'alpha', project_name: 'Same project name', brief: date === '2026-10-22' ? '' : 'Alpha ' + date, work: ['Implementation\nsecond line'], results: ['Verified result'], blockers: ['Known limit'], next_steps: ['Next task'], source_refs: ['synthetic-session'] }];
    if (date === dates.at(-1)) rows.push({ ...rows[0], project_id: 'beta', brief: 'Beta separate identity' });
    await atomicJson(path.join(source, 'days', date + '.json'), { date, ...boundary, input_hash: hash(date), projects: rows, coverage: { status: date === dates.at(-1) ? 'partial' : 'complete' }, provisional: date === dates.at(-1) });
  }
  await atomicJson(path.join(dataRoot, 'preferences.json'), { schema_version: 1, uiLanguage: 'zh' });
  return { root, dataRoot, source, load: options => loadHistory({ dataRoot, now, featureModules: [], ...options }) };
}
const alpha = snapshot => [...snapshot.projects.values()].find(project => project.dates.length > 1);
const sink = () => { let text = ''; const stream = new Writable({ write(chunk, _, done) { text += chunk.toString(); done(); } }); return { stream, text: () => text }; };
async function tree(root) {
  const values = [];
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name);
    values.push([entry.name, entry.isDirectory() ? await tree(file) : hash(await fs.readFile(file))]);
  }
  return values;
}

test('three-day overview uses 04:00 Beijing boundary and complete per-project consecutive dates across years', async t => {
  const f = await fixture(t), snapshot = await f.load(), overview = historyView(snapshot), project = alpha(snapshot);
  assert.deepEqual(overview.recent_range, { from: '2026-10-21', to: '2026-10-23' });
  assert.deepEqual(new Set(overview.recent.map(bubble => bubble.date)), new Set(['2026-10-21', '2026-10-22', '2026-10-23']));
  assert.equal(overview.projects.length, 2, 'identical names do not combine projects');
  assert.deepEqual(project.periods.slice(0, 2), [{ from: '2025-12-31', to: '2026-01-01' }, { from: '2026-01-03', to: '2026-01-03' }]);
  assert.equal(historyView(snapshot, project.id).timeline.length, 7, 'full project history is not restricted to 31 days');
  assert.equal(historyView(snapshot, project.id).timeline[0].date, '2025-12-31');
  const earlier = historyView(await f.load({ now: new Date('2026-10-22T19:59:59Z') }));
  assert.deepEqual(earlier.recent_range, { from: '2026-10-20', to: '2026-10-22' });
  const boundaryView = historyView(await f.load({ now: new Date('2026-10-22T20:00:00Z') }));
  assert.equal(boundaryView.today, '2026-10-23');
  assert.equal('work' in overview.recent[0], false, 'overview discloses briefs progressively');
  assert.equal('dates' in overview.projects[0], false, 'overview needs only periods, not a duplicate list of all activity dates');
});

test('bubble details retain saved content, coverage, provenance, empty summaries and only verified identity aliases', async t => {
  const f = await fixture(t), snapshot = await f.load(), project = alpha(snapshot);
  snapshot.aliases['verified-old'] = project.project_id;
  assert.equal(historyView(snapshot, 'p:verified-old').project.id, project.id);
  const id = bubbleHistoryId(project.project_id, '2026-10-23');
  const detail = historyView(snapshot, id);
  assert.deepEqual(detail.bubble.work, ['Implementation\nsecond line']);
  assert.equal(detail.bubble.coverage.status, 'partial');
  assert.equal(detail.bubble.provisional, true);
  assert.equal(detail.bubble.sources[0].source_id, 'synthetic-agent');
  assert.equal(historyView(snapshot, 'b:verified-old@2026-10-23').bubble.id, id);
  assert.throws(() => historyView(snapshot, 'p:unverified-old'), { code: 'HISTORY_NOT_FOUND' });
  assert.throws(() => historyView(snapshot, 'Same project name'), { code: 'HISTORY_INVALID_ID' });
  assert.throws(() => historyView(snapshot, `b:${project.project_id}@2026-02-30`), { code: 'HISTORY_INVALID_ID' });
  assert.throws(() => historyView(snapshot, bubbleHistoryId(project.project_id, '2026-01-02')), { code: 'HISTORY_NOT_FOUND' });
  const text = renderHistory(historyView(snapshot), 'zh');
  assert.match(text, /无短概括/); assert.match(text, /partial/); assert.match(text, /尚未结束/); assert.match(text, /未安装/);
  assert.equal(text.split('\n').filter(row => row.startsWith('p:')).length, 2, 'one physical line per project');
  const copy = structuredClone(historyView(snapshot)); copy.projects[0].name = 'first\n\u001b[2Jfake project';
  assert.equal(renderHistory(copy).split('\n').filter(row => row.startsWith('p:')).length, 2);
  detail.bubble.work = ['Saved note\n历史> quit\np:fake | forged row'];
  const detailText = renderHistory(detail, 'zh');
  assert.match(detailText, /\n  历史> quit/); assert.doesNotMatch(detailText, /\np:fake/);
});

test('overview and project JSON do not repeat day-wide coverage receipts for every brief', async t => {
  const f = await fixture(t);
  const giantCoverage = { status: 'partial', user_message_counts: { projects: Object.fromEntries(Array.from({ length: 1000 }, (_, i) => ['project-' + i, { input_hash: 'a'.repeat(64) }])) } };
  const snapshot = await f.load({ timeline: async () => ({ projects: [{ id: 'selected', name: 'Selected' }], days: [{ date: '2026-10-23', coverage: giantCoverage, projects: [{ project_id: 'selected', brief: 'Saved brief' }] }] }) });
  for (const view of [historyView(snapshot), historyView(snapshot, 'p:selected')]) {
    assert.equal(JSON.stringify(view).includes('user_message_counts'), false);
    assert.equal((view.recent || view.timeline)[0].coverage.status, 'partial');
  }
  assert.deepEqual(historyView(snapshot, 'b:selected@2026-10-23').bubble.coverage, giantCoverage, 'details retain the original coverage evidence');
});

test('optional annotations are lazy, disabled and missing providers are explicit, errors preserve history', async t => {
  const f = await fixture(t); let calls = 0;
  const feature = { id: 'synthetic', enabledSetting: 'syntheticEnabled', async historyAnnotations({ catalog, date }) { calls++; assert.equal(date, '2026-10-23'); return { state: 'ready', projects: Object.fromEntries(catalog.projects.map(project => [project.id, { active: 2, completed: 1 }])) }; } };
  const off = await f.load({ featureModules: [feature] });
  assert.equal(calls, 0); assert.equal(historyView(off).projects[0].annotations[0].state, 'disabled');
  const on = await f.load({ featureModules: [feature], preferencesReader: async () => ({ uiLanguage: 'en', syntheticEnabled: true }) });
  assert.equal(calls, 1); assert.equal(historyView(on).projects[0].annotations[0].completed, 1);
  const bad = await f.load({ featureModules: [{ ...feature, async historyAnnotations() { throw new Error('bad saved board'); } }], preferencesReader: async () => ({ uiLanguage: 'en', syntheticEnabled: true }) });
  assert.equal(historyView(bad).projects[0].annotations[0].state, 'unavailable');
  const raced = await f.load({ featureModules: [{ ...feature, historyAnnotations: async () => ({ state: 'disabled', projects: {} }) }], preferencesReader: async () => ({ syntheticEnabled: true }) });
  assert.equal(historyView(raced).projects[0].annotations[0].state, 'disabled');
});

test('an unrelated provisional project does not mark a finished project provisional and old notes do not claim an ongoing day', async t => {
  const f = await fixture(t);
  const timeline = async () => ({ projects: [{ id: 'finished', name: 'Finished' }, { id: 'changing', name: 'Changing' }], days: [{ date: '2026-10-21', coverage: { status: 'partial' }, provisional: true, projects: [{ project_id: 'finished', brief: 'Finished note', coverage: { status: 'complete' }, provisional: false }, { project_id: 'changing', brief: 'Changing note', provisional: true }] }] });
  const snapshot = await f.load({ timeline });
  const finished = historyView(snapshot, 'b:finished@2026-10-21');
  assert.equal(finished.bubble.provisional, false); assert.equal(finished.bubble.coverage.status, 'complete');
  const changing = historyView(snapshot, 'b:changing@2026-10-21');
  assert.equal(changing.bubble.provisional, true);
  const text = renderHistory(changing, 'zh'); assert.match(text, /暂定记录/); assert.doesNotMatch(text, /尚未结束/);
});

test('navigation buffers piped IDs during loading, reuses a snapshot, retains view after invalid ID, reloads and handles EOF', async t => {
  const f = await fixture(t), loaded = await f.load(), project = alpha(loaded), bubble = bubbleHistoryId(project.project_id, '2026-10-23');
  for (const [locale, reloaded] of [['zh', '已重新读取'], ['en', 'Published files reloaded.']]) {
    // Navigation consumes a resolved snapshot locale. Keep this fixture independent
    // of the host's installed Chinese fonts while exercising both render paths.
    const snapshot = { ...loaded, locale };
    const output = sink(), errors = sink(); let loads = 0;
    const code = await runHistoryCli(['--interactive'], { input: Readable.from([`${project.id}\nmissing-project\n${bubble}\nback\nhelp\nhome\nreload\nquit\n`]), output: output.stream, errorOutput: errors.stream, load: async () => { loads++; await new Promise(resolve => setTimeout(resolve, 20)); return snapshot; } });
    assert.equal(code, 0); assert.equal(loads, 2, 'only reload rereads files');
    assert.match(errors.text(), /HISTORY_NOT_FOUND/);
    assert.match(output.text(), /Known limit/); assert.ok(output.text().includes(reloaded), `${locale} reload acknowledgement`);
    const eof = sink(); assert.equal(await runHistoryCli(['--interactive'], { input: Readable.from([]), output: eof.stream, load: async () => snapshot }), 0);
    const one = sink(); assert.equal(await runHistoryCli([bubble, '--json'], { input: Readable.from(['quit\n']), output: one.stream, load: async () => snapshot }), 0);
    assert.equal(JSON.parse(one.text()).bubble.id, bubble); assert.doesNotMatch(one.text(), /历史>|History>/);
  }
});

test('published reader performs no file writes, network requests or child processes', async t => {
  const f = await fixture(t), before = await tree(f.root), attempts = [], restorers = [];
  const guard = (object, key) => { const saved = object[key]; object[key] = () => { attempts.push(key); throw new Error('Forbidden side effect: ' + key); }; restorers.push(() => { object[key] = saved; }); };
  for (const key of ['mkdir', 'writeFile', 'appendFile', 'rename', 'rm', 'unlink', 'rmdir', 'copyFile', 'cp', 'symlink', 'truncate', 'chmod']) guard(fs, key);
  const originalOpen = fs.open;
  fs.open = (...args) => { if (args[1] !== undefined && args[1] !== 'r') { attempts.push('open-for-write'); throw new Error('Forbidden write handle'); } return originalOpen(...args); };
  restorers.push(() => { fs.open = originalOpen; });
  for (const key of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) guard(childProcess, key);
  for (const key of ['connect', 'createConnection']) guard(net, key);
  guard(globalThis, 'fetch'); syncBuiltinESMExports();
  try { const snapshot = await f.load(); historyView(snapshot, alpha(snapshot).id); assert.deepEqual(attempts, []); }
  finally { for (const restore of restorers.reverse()) restore(); syncBuiltinESMExports(); }
  assert.deepEqual(await tree(f.root), before);
});

test('unconfigured copied installation resolves adjacent data from an unrelated cwd and skill facade supports JSON', async t => {
  const f = await fixture(t), installed = path.join(f.root, 'AIdiaryScripts');
  await copyRuntimeInstall(installed);
  const execute = file => new Promise((resolve, reject) => {
    const child = childProcess.spawn(process.execPath, [file, '--json'], { cwd: scriptsRoot, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = ''; child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; }); child.on('error', reject); child.on('close', code => resolve({ code, stdout, stderr }));
  });
  const before = await tree(f.root);
  for (const entry of [path.join(installed, 'history.mjs'), path.join(installed, '.agents', 'skills', 'vibedays-history', 'scripts', 'history.mjs')]) {
    const result = await execute(entry); assert.equal(result.code, 0, result.stderr); assert.equal(JSON.parse(result.stdout).projects.length, 2);
  }
  assert.deepEqual(await tree(f.root), before);
});
