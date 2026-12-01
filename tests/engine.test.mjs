import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { runUpdate, runTopicResolution, runSummaryRevision, requestUpdate, waitForUpdate, readDay, readDays, getStatus, effectiveSourceRoot } from '../core/engine.mjs';
import { localDate } from '../core/common.mjs';
import { summaryIdentity, SUMMARY_REVISION_CACHE_NAMESPACE } from '../core/summarizer.mjs';
import { TOPIC_RESOLUTION_VERSION, validateTopicRedirects } from '../core/topic-resolution.mjs';

const scriptsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
async function fixture(t) {
  const root = path.join(scriptsRoot, '.local', 'tests', 'engine-' + crypto.randomUUID());
  await fs.mkdir(root, { recursive: true });
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { workspaceRoot: path.dirname(scriptsRoot), scriptsRoot, runtimeRoot: path.join(root, 'runtime'), dataRoot: path.join(root, 'data'), sourceId: 'codex-test', timezone: 'Asia/Shanghai', dayBoundaryHour: 0, model: 'gpt-6-luna', reasoning: 'high' };
}
function day(date, version = 'a') { return { date, inputHash: date + version, messages: [{ sessionId: 's1', text: 'test' }], coverage: { status: 'complete', errors: [] } }; }
function snapshot(days) { return { days, projects: [{ id: 'project-one', name: '一个项目', paths: [] }], stats: { days: days.length }, errors: [] }; }
function summary(brief = '进行了实现与验证。') {
  return { projects: [{ project_id: 'project-one', project_name: '一个项目', brief, work: ['实现'], results: ['验证'], blockers: [], next_steps: [], source_refs: ['s1'] }], receipts: [] };
}

test('automatic Luna upgrades preserve unchanged historical facts and use the new concrete model for changed facts', async t => {
  const config = await fixture(t), original = snapshot([day('2026-10-01'), day('2026-10-02')]);
  await runUpdate(config, { collectSnapshot: async () => original, summarizeDay: async () => summary('Original Luna facts') });
  const oldFile = path.join(config.dataRoot, 'sources', config.sourceId, 'days', '2026-10-01.json'), previous = await fs.readFile(oldFile);
  const upgraded = { ...config, processing: { backend: 'codex-cli', model: 'luna-latest', reasoning: 'high' }, resolvedLunaModel: 'gpt-6.1-luna', model: 'gpt-6.1-luna' };
  const calls = [];
  await runUpdate(upgraded, { collectSnapshot: async () => snapshot([day('2026-10-01'), day('2026-10-02', 'new-facts')]), summarizeDay: async (_config, input) => { calls.push(input.date); return summary('New Luna facts'); } });
  assert.deepEqual(calls, ['2026-10-02']);
  assert.deepEqual(await fs.readFile(oldFile), previous);
  assert.equal((await readDay(upgraded, '2026-10-01')).model, 'gpt-6-luna');
  assert.equal((await readDay(upgraded, '2026-10-02')).model, 'gpt-6.1-luna');
});

test('verified empty dates retire only from the private collector after all replacement model work succeeds', async t => {
  const config = await fixture(t);
  config.writerDataRoot = config.dataRoot;
  config.dataRoot = path.join(config.runtimeRoot, 'collector-data');
  const collect = source => ({ collectSnapshot: async () => source, readRemoteSnapshot: async () => null });
  await runUpdate(config, { ...collect(snapshot([day('2026-10-01'), day('2026-10-02')])), summarizeDay: async () => summary('Original') });
  const oldFile = path.join(await effectiveSourceRoot(config), 'days', '2026-10-01.json');
  const old = await fs.readFile(oldFile), unrelated = await fs.readFile(path.join(await effectiveSourceRoot(config), 'days', '2026-10-02.json'));
  const moved = { ...snapshot([day('2026-10-03', 'corrected-time'), day('2026-10-04')]), retired_dates: ['2026-10-01'] };
  await assert.rejects(runUpdate(config, { ...collect(moved), summarizeDay: async (_, input) => {
    if (input.date === '2026-10-04') throw new Error('Synthetic later model failure');
    return summary('Corrected timestamp');
  } }), /Synthetic later/);
  assert.deepEqual(await fs.readFile(oldFile), old, 'failed model work preserves the former date');
  const calls = [];
  await runUpdate(config, { ...collect(moved), summarizeDay: async (_, input) => { calls.push(input.date); return summary('Recovered final date'); } });
  assert.deepEqual(calls, ['2026-10-04'], 'the successfully corrected date is reused after the later failure');
  assert.equal(await readDay(config, '2026-10-01'), null);
  assert.equal((await readDay(config, '2026-10-03')).projects[0].brief, 'Corrected timestamp');
  assert.deepEqual(await fs.readFile(path.join(await effectiveSourceRoot(config), 'days', '2026-10-02.json')), unrelated, 'an unseen unrelated historical date remains byte-identical');
  await runUpdate(config, { ...collect(moved), summarizeDay: async () => assert.fail('unchanged rerun must not summarize') });
  assert.equal(await readDay(config, '2026-10-01'), null);
});

test('invalid retirement or a direct published-tree retirement fails before changing diary dates', async t => {
  const config = await fixture(t), source = snapshot([day('2026-10-01')]);
  const collect = data => ({ collectSnapshot: async () => data, readRemoteSnapshot: async () => null, summarizeDay: async () => assert.fail('invalid retirement must not invoke a model') });
  for (const retired_dates of [null, '2026-10-02', ['2026-02-30'], ['2026-10-01'], ['2026-10-02', '2026-10-02'], ['../2026-10-02']]) await assert.rejects(runUpdate(config, collect({ ...source, retired_dates })), { code: 'INVALID_RETIRED_SOURCE_DATES' });
  await assert.rejects(runUpdate(config, collect({ ...source, retired_dates: ['2026-10-02'] })), { code: 'SOURCE_RETIREMENT_REQUIRES_PRIVATE_COLLECTOR' });
  assert.equal(await fs.stat(path.join(config.dataRoot, 'sources', config.sourceId, 'days')).catch(() => null), null);
});

test('explicit date-summary revisions do not apply retirement from a saved source snapshot', async t => {
  const config = await fixture(t);
  config.writerDataRoot = config.dataRoot;
  config.dataRoot = path.join(config.runtimeRoot, 'collector-data');
  const source = snapshot([day('2026-10-01'), day('2026-10-02')]);
  await runUpdate(config, { collectSnapshot: async () => source, readRemoteSnapshot: async () => null, summarizeDay: async () => summary('Original') });
  const retiredFile = path.join(await effectiveSourceRoot(config), 'days', '2026-10-01.json'), retired = await fs.readFile(retiredFile);
  await fs.writeFile(path.join(config.runtimeRoot, 'snapshot.json'), JSON.stringify({ ...snapshot([day('2026-10-02')]), retired_dates: ['2026-10-01'] }));
  await runSummaryRevision(config, ['2026-10-02'], { readRemoteSnapshot: async () => null, summarizeDay: async () => summary('Reviewed') });
  assert.deepEqual(await fs.readFile(retiredFile), retired);
  assert.equal((await readDay(config, '2026-10-02')).projects[0].brief, 'Reviewed');
});

test('latest-only collector replacement keeps other dates but does not archive superseded private diary bodies', async t => {
  const config = await fixture(t);
  await fs.mkdir(config.dataRoot, { recursive: true });
  await fs.writeFile(path.join(config.dataRoot, 'preferences.json'), JSON.stringify({ schema_version: 1, diaryRetention: 'latest' }));
  const first = snapshot([day('2026-10-01'), day('2026-10-02')]);
  await runUpdate(config, { collectSnapshot: async () => first, summarizeDay: async () => summary('Original') });
  const next = snapshot([day('2026-10-01', 'changed'), day('2026-10-02')]);
  await runUpdate(config, { collectSnapshot: async () => next, summarizeDay: async () => summary('Replacement') });
  assert.equal((await readDay(config, '2026-10-01')).projects[0].brief, 'Replacement');
  assert.equal((await readDay(config, '2026-10-02')).projects[0].brief, 'Original');
  assert.equal(await fs.stat(path.join(config.runtimeRoot, 'revisions')).catch(() => null), null);
});

test('a released Work storage name is replaced once and only its affected diary day is recomputed', async t => {
  const config = await fixture(t), opaque = 'g-p-0123456789abcdef0123456789abcdef';
  const source = snapshot([day('2026-05-14'), day('2026-05-15')]);
  source.projects.push({ id: 'project-work', name: opaque, paths: ['C:/Example/.chatgpt-projects/' + opaque] });
  source.days[0].messages = [{ sessionId: 'work', projectId: 'project-work', projectName: opaque, text: '研究简报。' }];
  const workSummary = name => ({ projects: [{ ...summary().projects[0], project_id: 'project-work', project_name: name, source_refs: ['work'] }], receipts: [] });
  await runUpdate(config, { collectSnapshot: async () => source, summarizeDay: async (_, input) => input.date === '2026-05-14' ? workSummary(opaque) : summary() });
  const unrelated = await fs.readFile(path.join(config.dataRoot, 'sources', config.sourceId, 'days', '2026-05-15.json'));
  const corrected = structuredClone(source);
  corrected.projects.find(project => project.id === 'project-work').name = null;
  corrected.days[0].messages[0].projectName = null;
  corrected.days[0].inputHash += '-released-name';
  const calls = [];
  await runUpdate(config, { collectSnapshot: async () => corrected, summarizeDay: async (_, input, registry) => {
    calls.push(input.date);
    assert.equal(registry.find(project => project.id === 'project-work').name, null);
    return workSummary('推理研究简报');
  } });
  assert.deepEqual(calls, ['2026-05-14']);
  const registryFile = path.join(config.dataRoot, 'sources', config.sourceId, 'projects.json');
  assert.equal(JSON.parse(await fs.readFile(registryFile)).find(project => project.id === 'project-work').name, '推理研究简报');
  assert.equal((await readDay(config, '2026-05-14')).projects[0].project_id, 'project-work');
  assert.equal((await readDay(config, '2026-05-14')).projects[0].project_name, '推理研究简报');
  assert.deepEqual(await fs.readFile(path.join(config.dataRoot, 'sources', config.sourceId, 'days', '2026-05-15.json')), unrelated);
  await runUpdate(config, { collectSnapshot: async () => corrected, summarizeDay: async () => { throw new Error('unchanged must skip'); } });
  assert.equal(JSON.parse(await fs.readFile(registryFile)).find(project => project.id === 'project-work').name, '推理研究简报');
});

test('unused virtual Work roots do not introduce null registry names or release an unprocessed old name', async t => {
  const config = await fixture(t), opaque = 'g-p-0123456789abcdef0123456789abcdef';
  const source = snapshot([day('2026-05-14')]);
  source.projects.push({ id: 'project-existing-work', name: opaque, paths: ['C:/Example/.chatgpt-projects/' + opaque] });
  await runUpdate(config, { collectSnapshot: async () => source, summarizeDay: async () => summary() });
  source.projects.find(project => project.id === 'project-existing-work').name = null;
  source.projects.push({ id: 'project-unused-work', name: null, paths: ['C:/Example/.chatgpt-projects/g-p-fedcba9876543210fedcba9876543210'] });
  await runUpdate(config, { collectSnapshot: async () => source, summarizeDay: async () => { throw new Error('unchanged must skip'); } });
  const registry = JSON.parse(await fs.readFile(path.join(config.dataRoot, 'sources', config.sourceId, 'projects.json')));
  assert.equal(registry.find(project => project.id === 'project-existing-work').name, opaque);
  assert.equal(registry.some(project => project.id === 'project-unused-work'), false);
});

test('an already readable diary name repairs an opaque Work registry without another model call', async t => {
  const config = await fixture(t), source = snapshot([day('2026-05-14')]);
  source.projects[0].paths = ['C:/Example/.chatgpt-projects/g-p-0123456789abcdef0123456789abcdef'];
  source.days[0].messages[0].projectId = 'project-one';
  source.days[0].messages[0].projectName = null;
  source.projects[0].name = null;
  await runUpdate(config, { collectSnapshot: async () => source, summarizeDay: async () => summary() });
  const registryFile = path.join(config.dataRoot, 'sources', config.sourceId, 'projects.json');
  const registry = JSON.parse(await fs.readFile(registryFile));
  registry[0].name = 'g-p-0123456789abcdef0123456789abcdef';
  await fs.writeFile(registryFile, JSON.stringify(registry));
  await runUpdate(config, { collectSnapshot: async () => source, summarizeDay: async () => { throw new Error('readable published name must be reused'); } });
  assert.equal(JSON.parse(await fs.readFile(registryFile))[0].name, '一个项目');
});

test('native readable Work names migrate a matching opaque registry without changing project identity or unrelated dates', async t => {
  const config = await fixture(t), opaque = 'g-p-0123456789abcdef0123456789abcdef';
  const source = snapshot([day('2026-05-14'), day('2026-05-15')]);
  const work = { id: 'project-work', name: opaque, paths: ['\\\\?\\C:\\Example\\.chatgpt-projects\\' + opaque + '\\notes'] };
  source.projects.push(work);
  source.days[0].messages = [{ sessionId: 'work-session', projectId: work.id, projectName: opaque, text: 'Synthetic Work material.' }];
  const workSummary = name => ({ projects: [{ ...summary().projects[0], project_id: work.id, project_name: name, source_refs: ['work-session'] }], receipts: [] });
  await runUpdate(config, { collectSnapshot: async () => source, summarizeDay: async (_, input) => input.date === '2026-05-14' ? workSummary(opaque) : summary() });
  const unrelatedFile = path.join(config.dataRoot, 'sources', config.sourceId, 'days', '2026-05-15.json');
  const unrelated = await fs.readFile(unrelatedFile, 'utf8');
  const corrected = structuredClone(source), calls = [];
  corrected.projects.find(project => project.id === work.id).name = 'Native Work name';
  corrected.days[0].messages[0].projectName = 'Native Work name';
  await runUpdate(config, { collectSnapshot: async () => corrected, summarizeDay: async (_, input, registry) => {
    calls.push(input.date);
    assert.equal(registry.find(project => project.id === work.id).name, 'Native Work name');
    return workSummary('Native Work name');
  } });
  assert.deepEqual(calls, ['2026-05-14']);
  assert.equal((await readDay(config, '2026-05-14')).projects[0].project_id, work.id);
  assert.deepEqual((await readDay(config, '2026-05-14')).projects[0].source_refs, ['work-session']);
  assert.equal(await fs.readFile(unrelatedFile, 'utf8'), unrelated);
  await runUpdate(config, { collectSnapshot: async () => corrected, summarizeDay: async () => { throw new Error('completed migration must skip'); } });
});

test('readable diary names and literal engineering storage-like names remain fixed against snapshot naming changes', async t => {
  const opaque = 'g-p-0123456789abcdef0123456789abcdef';
  for (const [savedName, projectPath] of [['Chosen diary name', 'C:/Example/.chatgpt-projects/' + opaque], [opaque, 'C:/Engineering/' + opaque], [opaque, 'C:/Example/.chatgpt-projects/g-p-fedcba9876543210fedcba9876543210']]) {
    const config = await fixture(t), source = snapshot([day('2026-05-14')]);
    source.projects[0] = { id: 'project-one', name: savedName, paths: [projectPath] };
    source.days[0].messages[0] = { sessionId: 's1', projectId: 'project-one', projectName: savedName, text: 'Synthetic material.' };
    const fixedSummary = () => ({ projects: [{ ...summary().projects[0], project_name: savedName }], receipts: [] });
    await runUpdate(config, { collectSnapshot: async () => source, summarizeDay: async () => fixedSummary() });
    source.projects[0].name = 'Different native title';
    source.days[0].messages[0].projectName = 'Different native title';
    source.days[0].inputHash += '-new-material';
    await assert.rejects(runUpdate(config, { collectSnapshot: async () => source, summarizeDay: async () => summary() }), { code: 'PROJECT_NAME_CHANGED' });
    await runUpdate(config, { collectSnapshot: async () => source, summarizeDay: async (_, input, registry) => {
      assert.equal(registry[0].name, savedName);
      assert.equal(input.messages[0].projectId, 'project-one');
      return fixedSummary();
    } });
    assert.equal((await readDay(config, '2026-05-14')).projects[0].project_name, savedName);
    assert.deepEqual((await readDay(config, '2026-05-14')).projects[0].source_refs, ['s1']);
  }
});

test('04:00 migration keeps the complete old version visible until every changed date succeeds, and resumes candidates', async t => {
  const config = await fixture(t), base = path.join(config.dataRoot, 'sources', config.sourceId);
  const original = snapshot([day('2026-05-14'), day('2026-05-15'), day('2026-05-16')]);
  await runUpdate(config, { collectSnapshot: async () => original, summarizeDay: async () => summary('原版本。') });
  const bytes = await fs.readFile(path.join(base, 'days', '2026-05-15.json'), 'utf8');
  config.dayBoundaryHour = 4;
  const changed = { ...snapshot([day('2026-05-14'), day('2026-05-15', 'changed'), day('2026-05-16', 'changed')]), day_boundary_hour: 4 };
  const calls = []; let fail = true;
  const dependencies = { collectSnapshot: async () => changed, summarizeDay: async (_, source) => {
    calls.push(source.date);
    assert.equal((await readDay({ ...config, effectiveRoot: undefined }, '2026-05-15')).projects[0].brief, '原版本。');
    if (fail && source.date === '2026-05-16') throw new Error('migration stopped');
    return summary('凌晨四点版本。');
  } };
  await assert.rejects(runUpdate(config, dependencies), /migration stopped/);
  assert.equal(await effectiveSourceRoot(config), base);
  assert.equal(await fs.readFile(path.join(base, 'days', '2026-05-15.json'), 'utf8'), bytes);
  assert.deepEqual(calls, ['2026-05-15', '2026-05-16']);
  fail = false; await runUpdate(config, dependencies);
  assert.deepEqual(calls, ['2026-05-15', '2026-05-16', '2026-05-16']);
  assert.equal(await effectiveSourceRoot(config), path.join(base, 'versions', 'day-0400-v1'));
  assert.equal((await readDay(config, '2026-05-14')).projects[0].brief, '原版本。');
  assert.equal((await readDay(config, '2026-05-15')).projects[0].brief, '凌晨四点版本。');
  assert.equal((await readDay(config, '2026-05-14')).day_boundary_hour, 4);
  assert.equal((await getStatus(config)).migration.state, 'published');
  await runUpdate(config, { ...dependencies, summarizeDay: async () => { throw new Error('unchanged must skip'); } });
  assert.equal((await getStatus(config)).state, 'completed');
});

test('04:00 migration removes vanished midnight dates from the candidate while retaining the original history', async t => {
  const config = await fixture(t), base = path.join(config.dataRoot, 'sources', config.sourceId);
  await runUpdate(config, { collectSnapshot: async () => snapshot([day('2026-05-14'), day('2026-05-15')]), summarizeDay: async () => summary() });
  config.dayBoundaryHour = 4;
  await runUpdate(config, { collectSnapshot: async () => ({ ...snapshot([day('2026-05-14', 'combined')]), day_boundary_hour: 4 }), summarizeDay: async () => summary() });
  assert.deepEqual((await readDays(config)).days.map(item => item.date), ['2026-05-14']);
  assert.ok(await fs.stat(path.join(base, 'days', '2026-05-15.json')));
});

test('failed active-pointer publication preserves old reads and complete candidates can publish without another model call', async t => {
  const config = await fixture(t), base = path.join(config.dataRoot, 'sources', config.sourceId), source = snapshot([day('2026-05-14')]);
  await runUpdate(config, { collectSnapshot: async () => source, summarizeDay: async () => summary('原日期。') });
  config.dayBoundaryHour = 4;
  const changed = { ...snapshot([day('2026-05-14', 'changed')]), day_boundary_hour: 4 };
  const rename = fs.rename; let blocked = true, calls = 0;
  t.mock.method(fs, 'rename', async (...args) => {
    if (blocked && args[1] === path.join(base, 'active.json')) throw Object.assign(new Error('pointer unavailable'), { code: 'EIO' });
    return rename(...args);
  });
  const dependencies = { collectSnapshot: async () => changed, summarizeDay: async () => { calls++; return summary('新日期。'); } };
  await assert.rejects(runUpdate(config, dependencies), { code: 'EIO' });
  assert.equal((await readDay(config, '2026-05-14')).projects[0].brief, '原日期。');
  blocked = false; await runUpdate(config, dependencies);
  assert.equal(calls, 1);
  assert.equal((await readDay(config, '2026-05-14')).projects[0].brief, '新日期。');
});

test('readDays freezes its source version when the active pointer changes during the file loop', async t => {
  const config = await fixture(t), base = path.join(config.dataRoot, 'sources', config.sourceId);
  await runUpdate(config, { collectSnapshot: async () => snapshot([day('2026-05-14'), day('2026-05-15')]), summarizeDay: async () => summary('原版本。') });
  const target = path.join(base, 'versions', 'day-0400-v1', 'days'); await fs.mkdir(target, { recursive: true });
  for (const date of ['2026-05-14', '2026-05-15']) {
    const saved = await readDay(config, date); saved.projects[0].brief = '四点版本。'; saved.day_boundary_hour = 4;
    await fs.writeFile(path.join(target, date + '.json'), JSON.stringify(saved));
  }
  const readFile = fs.readFile; let switched = false;
  t.mock.method(fs, 'readFile', async (...args) => {
    if (!switched && args[0] === path.join(base, 'days', '2026-05-14.json')) {
      switched = true; await fs.writeFile(path.join(base, 'active.json'), JSON.stringify({ schema_version: 1, version: 'day-0400-v1' }));
    }
    return readFile(...args);
  });
  assert.deepEqual((await readDays(config)).days.map(item => item.projects[0].brief), ['原版本。', '原版本。']);
  assert.deepEqual((await readDays(config)).days.map(item => item.projects[0].brief), ['四点版本。', '四点版本。']);
});

test('dates run in ascending source order; unchanged results do not call models again', async t => {
  const config = await fixture(t); const calls = [];
  const dependencies = { collectSnapshot: async () => snapshot([day('2026-05-14'), day('2026-05-15')]), summarizeDay: async (_, item) => { calls.push(item.date); return summary(); } };
  await runUpdate(config, dependencies);
  assert.deepEqual(calls, ['2026-05-14', '2026-05-15']);
  assert.equal((await getStatus(config)).completed, 2);
  assert.equal((await readDays(config)).days.length, 2);
  await runUpdate(config, dependencies);
  assert.equal(calls.length, 2);
});

test('published fixed projectless topic identities skip semantic resolution on later ordinary updates',async t=>{
 const config=await fixture(t),id='topic-mobile-app-development';
 const input={...day('2026-08-12'),external_refs:['s1'],messages:[{sessionId:'s1',projectId:id,projectName:'原有灰色会话',text:'test'}]};
 const source={...snapshot([input]),projects:[{id,name:'原有灰色会话',paths:[]}]};
 const result=summary();result.projects[0].project_id=id;result.projects[0].project_name='原有灰色会话';
 const dependencies={collectSnapshot:async()=>source,summarizeDay:async()=>result,resolveTopics:async()=>{throw Error('Fixed outside topics must not call semantic model');}};
 await runUpdate(config,dependencies);
 const original=await fs.readFile(path.join(config.dataRoot,'sources',config.sourceId,'days',input.date+'.json'));
 await runUpdate(config,{...dependencies,summarizeDay:async()=>{throw Error('Already published source must not be summarized again');}});
 assert.deepEqual(await fs.readFile(path.join(config.dataRoot,'sources',config.sourceId,'days',input.date+'.json')),original);
 assert.equal((await getStatus(config)).state,'completed');
});

test('failure stops the date queue and restart resumes without repeating completed dates', async t => {
  const config = await fixture(t); const calls = []; let broken = true;
  const dependencies = { collectSnapshot: async () => snapshot([day('2026-05-14'), day('2026-05-15'), day('2026-05-16')]), summarizeDay: async (_, item) => { calls.push(item.date); if (broken && item.date === '2026-05-15') throw new Error('network unavailable'); return summary(); } };
  await assert.rejects(runUpdate(config, dependencies), /network/);
  assert.deepEqual(calls, ['2026-05-14', '2026-05-15']);
  assert.equal(await readDay(config, '2026-05-16'), null);
  assert.equal((await getStatus(config)).state, 'failed');
  broken = false; await runUpdate(config, dependencies);
  assert.deepEqual(calls, ['2026-05-14', '2026-05-15', '2026-05-15', '2026-05-16']);
});

test('changed date failure preserves its previously published diary', async t => {
  const config = await fixture(t);
  await runUpdate(config, { collectSnapshot: async () => snapshot([day('2026-05-14')]), summarizeDay: async () => summary('原先的完整日记。') });
  await assert.rejects(runUpdate(config, { collectSnapshot: async () => snapshot([day('2026-05-14', 'changed')]), summarizeDay: async () => { throw new Error('model unavailable'); } }));
  assert.equal((await readDay(config, '2026-05-14')).projects[0].brief, '原先的完整日记。');
});

test('duplicate update requests coalesce into a single writer', async t => {
  const config = await fixture(t); let finish; let started;
  const began = new Promise(resolve => started = resolve);
  const waiting = new Promise(resolve => finish = resolve);
  let calls = 0;
  const dependencies = { collectSnapshot: async () => snapshot([day('2026-05-14')]), summarizeDay: async () => { calls++; started(); await waiting; return summary(); } };
  assert.equal(requestUpdate(config, dependencies).accepted, true);
  await began;
  assert.equal(requestUpdate(config, dependencies).accepted, false);
  finish(); await waitForUpdate(config);
  assert.equal(calls, 1);
});

test('current day is provisional, and malformed date paths cannot escape data directory', async t => {
  const config = await fixture(t); const today = localDate(new Date(), config.timezone);
  await runUpdate(config, { collectSnapshot: async () => snapshot([day(today)]), summarizeDay: async () => summary() });
  assert.equal((await readDay(config, today)).provisional, true);
  assert.equal(await readDay(config, '../../private'), null);
});

test('a date with partial source coverage retains that limitation in published data', async t => {
  const config = await fixture(t); const item = day('2026-05-14'); item.coverage = { status: 'partial', errors: [{ file: 'broken.jsonl', line: 3 }] };
  await runUpdate(config, { collectSnapshot: async () => snapshot([item]), summarizeDay: async () => summary() });
  assert.equal((await readDay(config, item.date)).coverage.status, 'partial');
});

test('a merged request rescans new material that arrived during a long update', async t => {
  const config = await fixture(t); let scans = 0, finish, started; const calls = [];
  const began = new Promise(resolve => started = resolve);
  const waiting = new Promise(resolve => finish = resolve);
  const dependencies = {
    collectSnapshot: async () => snapshot(++scans === 1 ? [day('2026-05-14')] : [day('2026-05-14'), day('2026-05-15')]),
    summarizeDay: async (_, item) => { calls.push(item.date); if (item.date === '2026-05-14') { started(); await waiting; } return summary(); },
  };
  requestUpdate(config, dependencies); await began;
  requestUpdate(config, dependencies); finish(); await waitForUpdate(config);
  assert.equal(scans, 2);
  assert.deepEqual(calls, ['2026-05-14', '2026-05-15']);
});

test('published diary restores a missing project registry and a prompt change invalidates final output', async t => {
  const config = await fixture(t); let calls = 0;
  const dependencies = { collectSnapshot: async () => {
    const item = day('2026-05-14'); item.messages[0].projectId = 'project-one'; item.messages[0].projectName = '一个项目';
    return {...snapshot([item]), projects: []};
  }, summarizeDay: async () => { calls++; return summary(); } };
  await runUpdate(config, dependencies);
  const registryFile = path.join(config.dataRoot, 'sources', config.sourceId, 'projects.json');
  await fs.writeFile(registryFile, '[]');
  await runUpdate(config, dependencies);
  assert.equal(calls, 1);
  assert.equal(JSON.parse(await fs.readFile(registryFile, 'utf8'))[0].id, 'project-one');
  const result = await readDay(config, '2026-05-14'); result.summary_version = 'obsolete';
  await fs.writeFile(path.join(config.dataRoot, 'sources', config.sourceId, 'days', '2026-05-14.json'), JSON.stringify(result));
  await runUpdate(config, dependencies);
  assert.equal(calls, 2);
});

test('unreadable history cannot be reported as a successful empty update', async t => {
  const config = await fixture(t);
  await assert.rejects(runUpdate(config, { collectSnapshot: async () => ({days: [], projects: [], stats: {}, errors: [{code:'codex_home_unreadable'}]}), summarizeDay: async () => summary() }));
  assert.equal((await getStatus(config)).state, 'failed');
});

test('getStatus reports a dead writer as interrupted without mutating saved progress', async t => {
  const config = await fixture(t);
  const lockFile = path.join(config.dataRoot, '.runtime', config.sourceId, 'writer.lock');
  await fs.mkdir(path.dirname(lockFile), { recursive: true }); await fs.mkdir(config.runtimeRoot, { recursive: true });
  const saved = { state: 'running', date: '2026-06-10', completed: 3, total: 87, writer: { pid: 2147483647, instanceId: 'dead-writer' } };
  await fs.writeFile(lockFile, JSON.stringify(saved.writer));
  await fs.writeFile(path.join(config.runtimeRoot, 'status.json'), JSON.stringify(saved));
  const status = await getStatus(config);
  assert.equal(status.state, 'failed'); assert.equal(status.phase, 'interrupted');
  assert.equal(status.completed, 3); assert.equal(status.date, '2026-06-10');
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(config.runtimeRoot, 'status.json'), 'utf8')), saved);
});

test('getStatus requires an active matching lock and accepts legacy live writer statuses', async t => {
  const config = await fixture(t);
  await fs.mkdir(config.runtimeRoot, { recursive: true });
  const statusFile = path.join(config.runtimeRoot, 'status.json');
  await fs.writeFile(statusFile, JSON.stringify({ state: 'scanning' }));
  assert.equal((await getStatus(config)).state, 'failed');
  const lockFile = path.join(config.dataRoot, '.runtime', config.sourceId, 'writer.lock');
  await fs.mkdir(path.dirname(lockFile), { recursive: true });
  await fs.writeFile(lockFile, JSON.stringify({ pid: process.pid, instanceId: 'live-writer' }));
  assert.equal((await getStatus(config)).state, 'scanning');
  await fs.writeFile(statusFile, JSON.stringify({ state: 'running', writer: { pid: process.pid, instanceId: 'obsolete-writer' } }));
  assert.equal((await getStatus(config)).phase, 'interrupted');
  await fs.writeFile(statusFile, JSON.stringify({ state: 'running', writer: { pid: process.pid, instanceId: 'live-writer' } }));
  assert.equal((await getStatus(config)).state, 'running');
});

test('scanning progress is persisted before the scan finishes', async t => {
  const config = await fixture(t);
  const observed = [];
  const dependencies = {
    onProgress: async progress => { observed.push(progress); if (progress.scan?.completed === 12) throw new Error('reporting unavailable'); },
    collectSnapshot: async (_, { onProgress }) => {
      await onProgress({ phase: 'scanning', completed: 12, total: 30 });
      const saved = JSON.parse(await fs.readFile(path.join(config.runtimeRoot, 'status.json'), 'utf8'));
      assert.equal(saved.state, 'scanning'); assert.deepEqual(saved.scan, { phase: 'scanning', completed: 12, total: 30 });
      assert.equal((await getStatus(config)).state, 'scanning');
      await onProgress({ phase: 'scanning', completed: 30, total: 30 });
      return snapshot([day('2026-05-14')]);
    }, summarizeDay: async () => summary(),
  };
  await runUpdate(config, dependencies);
  assert.equal((await getStatus(config)).state, 'completed');
  assert.ok(observed.some(progress => progress.scan?.completed === 12 && progress.scan.total === 30));
  assert.ok(observed.some(progress => progress.state === 'completed'));
});

test('a failed status replacement records independent safe metadata and rethrows the original update error', async t => {
  const config = await fixture(t), statusFile = path.join(config.runtimeRoot, 'status.json');
  const originalRename = fs.rename;
  let statusWrites = 0;
  t.mock.method(fs, 'rename', async (...args) => {
    if (args[1] === statusFile && ++statusWrites > 1) throw Object.assign(new Error('status sharing failure'), { code: 'EPERM' });
    return originalRename(...args);
  });
  const original = Object.assign(new Error('PRIVATE_SOURCE_BODY sk-abcdefghijklmnopqrstuvwxyz'), { code: 'NETWORK_DOWN', category: 'transient' });
  await assert.rejects(runUpdate(config, { collectSnapshot: async () => { throw original; }, summarizeDay: async () => summary() }), failure => failure === original);
  const directory = path.join(config.runtimeRoot, 'update-errors'), files = await fs.readdir(directory);
  assert.equal(files.length, 1);
  const serialized = await fs.readFile(path.join(directory, files[0]), 'utf8'), diagnostic = JSON.parse(serialized);
  assert.equal(diagnostic.error.code, 'NETWORK_DOWN'); assert.equal(diagnostic.error.category, 'transient');
  assert.equal(diagnostic.status_write_failed, true); assert.equal(diagnostic.status_error.code, 'EPERM');
  assert.ok(!serialized.includes('PRIVATE_SOURCE_BODY')); assert.ok(!serialized.includes('abcdefghijklmnopqrstuvwxyz'));
  assert.equal((await getStatus(config)).phase, 'interrupted');
});

test('diagnostic write failure falls back to safe stderr without replacing the original exception', async t => {
  const config = await fixture(t), originalWrite = fs.writeFile, output = [];
  t.mock.method(fs, 'writeFile', async (...args) => {
    if (String(args[0]).includes(path.sep + 'update-errors' + path.sep)) throw Object.assign(new Error('PRIVATE_FILESYSTEM_BODY'), { code: 'EACCES' });
    return originalWrite(...args);
  });
  t.mock.method(process.stderr, 'write', message => { output.push(String(message)); return true; });
  const original = Object.assign(new Error('PRIVATE_UPDATE_BODY'), { code: 'SOURCE_FAILED' });
  await assert.rejects(runUpdate(config, { collectSnapshot: async () => { throw original; }, summarizeDay: async () => summary() }), failure => failure === original);
  assert.equal(output.length, 1);
  const diagnostic = JSON.parse(output[0]);
  assert.equal(diagnostic.diagnostic.error.code, 'SOURCE_FAILED');
  assert.equal(diagnostic.diagnostic_write_error.code, 'EACCES');
  assert.ok(!output[0].includes('PRIVATE_'));
});

function orphanSummary() {
  const base = summary().projects[0];
  return [{ ...base, project_id: 'topic-noise', project_name: '电脑噪音' }, { ...base, project_id: 'topic-laptop-noise', project_name: '笔记本噪音', results: ['另一个已记录的检查结果'] }];
}
async function seedPublished(config, item, projects = orphanSummary()) {
  const output = { schema_version: 1, source_id: config.sourceId, date: item.date, timezone: config.timezone, input_hash: item.inputHash, generated_at: '2026-10-10T00:00:00.000Z', model: config.model, reasoning_effort: config.reasoning, provisional: false, coverage: item.coverage, ...await summaryIdentity(config), projects };
  const file = path.join(config.dataRoot, 'sources', config.sourceId, 'days', item.date + '.json');
  await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, JSON.stringify(output));
  return output;
}
function offlineResolution(item, projects) {
  // Synthetic dependency metadata for offline engine integration tests only.
  return { projects, topicResolution: { topic_resolution_version: TOPIC_RESOLUTION_VERSION, topic_resolution_source_input_hash: item.inputHash, topic_resolution_input_hash: crypto.createHash('sha256').update(JSON.stringify(projects)).digest('hex'), topic_resolution_schema_hash: 'b'.repeat(64), resolved_at: '2026-10-11T00:00:00.000Z', topic_resolution_receipt_ids: [] } };
}
async function seedRedirectedRegistry(config, item) {
  const original = await seedPublished(config, item), [canonical, alias] = original.projects;
  const resolution = offlineResolution(item, [canonical]).topicResolution;
  const aliases = [{ alias_id: alias.project_id, alias_name: alias.project_name, canonical_id: canonical.project_id, canonical_name: canonical.project_name, member_topic_ids: original.projects.map(project => project.project_id) }];
  const published = { ...original, projects: [canonical], ...resolution, topic_resolution_aliases: aliases };
  await fs.writeFile(path.join(config.dataRoot, 'sources', config.sourceId, 'days', item.date + '.json'), JSON.stringify(published));
  const registry = [
    { id: canonical.project_id, name: canonical.project_name, paths: [] },
    { id: alias.project_id, name: alias.project_name, paths: [], topic_redirect: canonical.project_id, topic_redirect_evidence: { date: item.date, version: resolution.topic_resolution_version, source_input_hash: item.inputHash, summary_input_hash: resolution.topic_resolution_input_hash, receipt_ids: resolution.topic_resolution_receipt_ids, member_topic_ids: aliases[0].member_topic_ids } },
  ];
  const registryFile = path.join(config.dataRoot, 'sources', config.sourceId, 'projects.json');
  await fs.writeFile(registryFile, JSON.stringify(registry));
  return { published, registry, registryFile, canonical, alias };
}

async function registryRevisions(config) {
  const directory = path.join(config.runtimeRoot, 'revisions', 'registry');
  return Promise.all((await fs.readdir(directory).catch(error => { if (error.code === 'ENOENT') return []; throw error; })).map(async file => JSON.parse(await fs.readFile(path.join(directory, file), 'utf8'))));
}

test('matching old Luna diaries resolve without raw remapping, preserve provenance/revisions and never double-count', async t => {
  const config = await fixture(t), first = day('2026-06-29'), second = day('2026-06-30'), calls = [];
  const before = await seedPublished(config, first);
  const dependencies = {
    collectSnapshot: async () => snapshot([second, first]),
    summarizeDay: async (_, item) => { calls.push(['map', item.date]); return summary(); },
    resolveTopics: async (_, item, rows) => { calls.push(['resolve', item.date]); assert.deepEqual(rows, before.projects); return offlineResolution(item, [rows[0]]); },
  };
  await runUpdate(config, dependencies);
  assert.deepEqual(calls, [['resolve', first.date], ['map', second.date]]);
  const output = await readDay(config, first.date);
  assert.equal(output.generated_at, before.generated_at); assert.equal(output.summary_version, before.summary_version); assert.equal(output.schema_hash, before.schema_hash); assert.equal(output.input_hash, before.input_hash);
  assert.equal(output.topic_resolution_version, TOPIC_RESOLUTION_VERSION); assert.equal(output.resolved_at, '2026-10-11T00:00:00.000Z');
  const revisionDir = path.join(config.runtimeRoot, 'revisions', first.date), revisions = await fs.readdir(revisionDir);
  assert.equal(revisions.length, 1); assert.deepEqual(JSON.parse(await fs.readFile(path.join(revisionDir, revisions[0]), 'utf8')), before);
  assert.equal((await getStatus(config)).completed, 2); assert.equal((await getStatus(config)).total, 2);
  await runUpdate(config, dependencies); assert.equal(calls.length, 2); assert.equal((await getStatus(config)).completed, 2);
});

test('new topic days must resolve before publication and a failure stops later dates', async t => {
  const config = await fixture(t), first = day('2026-06-29'), second = day('2026-06-30'), calls = [];
  await assert.rejects(runUpdate(config, {
    collectSnapshot: async () => snapshot([second, first]),
    summarizeDay: async (_, item) => { calls.push(['map', item.date]); return { projects: orphanSummary(), receipts: [] }; },
    resolveTopics: async (_, item) => { calls.push(['resolve', item.date]); assert.equal(await readDay(config, item.date), null); throw new Error('resolution rejected'); },
  }), /resolution rejected/);
  assert.deepEqual(calls, [['map', first.date], ['resolve', first.date]]);
  assert.equal(await readDay(config, first.date), null); assert.equal(await readDay(config, second.date), null);
  assert.equal((await getStatus(config)).completed, 0);
});

test('failed old-day resolution preserves the exact published diary and its original coverage', async t => {
  const config = await fixture(t), item = day('2026-06-29'), before = await seedPublished(config, item);
  const file = path.join(config.dataRoot, 'sources', config.sourceId, 'days', item.date + '.json'), encoded = await fs.readFile(file, 'utf8');
  item.coverage = { status: 'partial', errors: [{ code: 'source_changed_during_scan', date: item.date }] };
  await assert.rejects(runUpdate(config, {
    collectSnapshot: async () => snapshot([item]),
    summarizeDay: async () => { throw new Error('raw model must not run'); },
    resolveTopics: async () => { throw new Error('topic validation failed'); },
  }), /topic validation failed/);
  assert.equal(await fs.readFile(file, 'utf8'), encoded); assert.deepEqual(await readDay(config, item.date), before);
  assert.equal((await getStatus(config)).completed, 0);
});

test('unchanged source hashes refresh complete/partial coverage in both directions without models', async t => {
  const config = await fixture(t), item = day('2026-06-29'); let modelCalls = 0;
  const dependencies = { collectSnapshot: async () => snapshot([item]), summarizeDay: async () => { modelCalls++; return summary(); } };
  await runUpdate(config, dependencies); const generated = (await readDay(config, item.date)).generated_at;
  item.coverage = { status: 'partial', errors: [{ code: 'source_changed_during_scan', date: item.date }] };
  await runUpdate(config, dependencies); assert.deepEqual((await readDay(config, item.date)).coverage, item.coverage);
  item.coverage = { status: 'complete', errors: [] };
  await runUpdate(config, dependencies); assert.deepEqual((await readDay(config, item.date)).coverage, item.coverage);
  assert.equal(modelCalls, 1); assert.equal((await readDay(config, item.date)).generated_at, generated); assert.equal((await getStatus(config)).completed, 1);
});

test('old-day resolution publishes current coverage while preserving the original generated timestamp', async t => {
  const config = await fixture(t), item = day('2026-06-29'), before = await seedPublished(config, item);
  item.coverage = { status: 'partial', errors: [{ code: 'source_read_failed', date: item.date }] };
  await runUpdate(config, { collectSnapshot: async () => snapshot([item]), summarizeDay: async () => { throw new Error('unexpected raw model'); }, resolveTopics: async (_, input, projects) => offlineResolution(input, [projects[0]]) });
  assert.deepEqual((await readDay(config, item.date)).coverage, item.coverage);
  assert.equal((await readDay(config, item.date)).generated_at, before.generated_at);
});

test('a targeted repair reads only the saved snapshot and selected old day, with no raw model fallback', async t => {
  const config = await fixture(t), first = day('2026-06-29'), second = day('2026-06-30');
  await seedPublished(config, first); const untouched = await seedPublished(config, second);
  await fs.mkdir(config.runtimeRoot, { recursive: true }); await fs.writeFile(path.join(config.runtimeRoot, 'snapshot.json'), JSON.stringify(snapshot([second, first])));
  const calls = [];
  await runTopicResolution(config, [first.date], { summarizeDay: async () => { throw new Error('raw model forbidden'); }, resolveTopics: async (_, item, rows) => { calls.push(item.date); return offlineResolution(item, [rows[0]]); } });
  assert.deepEqual(calls, [first.date]); assert.deepEqual(await readDay(config, second.date), untouched);
  const status = await getStatus(config); assert.equal(status.completed, 1); assert.equal(status.total, 1); assert.equal(status.scope.kind, 'topic-resolution');
  first.inputHash += 'changed';
  await fs.writeFile(path.join(config.runtimeRoot, 'snapshot.json'), JSON.stringify(snapshot([first])));
  const preserved = await readDay(config, first.date);
  await assert.rejects(runTopicResolution(config, [first.date], { summarizeDay: async () => { throw new Error('raw fallback forbidden'); }, resolveTopics: async () => { throw new Error('resolution should not run'); } }), /source snapshot or summary identity/);
  assert.deepEqual(await readDay(config, first.date), preserved);
});

test('targeted repair refuses an active in-process writer without scheduling a second scan', async t => {
  const config = await fixture(t); let finish, start, scans = 0;
  const started = new Promise(resolve => start = resolve), waiting = new Promise(resolve => finish = resolve);
  const updating = runUpdate(config, { collectSnapshot: async () => { scans++; return snapshot([day('2026-06-29')]); }, summarizeDay: async () => { start(); await waiting; return summary(); } });
  await started;
  await assert.rejects(runTopicResolution(config, ['2026-06-29']), error => error.code === 'LOCKED');
  finish(); await updating; assert.equal(scans, 1);
});

test('a current published resolution restores missing registry aliases without any raw or topic model', async t => {
  const config = await fixture(t), item = day('2026-06-29'), original = await seedPublished(config, item);
  const canonical = original.projects[0], alias = original.projects[1];
  const resolved = { ...original, ...offlineResolution(item, [canonical]).topicResolution, projects: [canonical], topic_resolution_aliases: [{ alias_id: alias.project_id, alias_name: alias.project_name, canonical_id: canonical.project_id, canonical_name: canonical.project_name, member_topic_ids: original.projects.map(project => project.project_id) }] };
  const dayFile = path.join(config.dataRoot, 'sources', config.sourceId, 'days', item.date + '.json');
  await fs.writeFile(dayFile, JSON.stringify(resolved));
  const registryFile = path.join(config.dataRoot, 'sources', config.sourceId, 'projects.json');
  await fs.writeFile(registryFile, JSON.stringify(original.projects.map(project => ({ id: project.project_id, name: project.project_name, paths: [] }))));
  await runUpdate(config, { collectSnapshot: async () => snapshot([item]), summarizeDay: async () => { throw new Error('raw model forbidden'); }, resolveTopics: async () => { throw new Error('topic model forbidden'); } });
  const registry = JSON.parse(await fs.readFile(registryFile, 'utf8'));
  assert.equal(registry.find(project => project.id === alias.project_id).topic_redirect, canonical.project_id);
  assert.equal(registry.find(project => project.id === alias.project_id).name, alias.project_name);
  assert.equal(registry.find(project => project.id === alias.project_id).topic_redirect_evidence.source_input_hash, item.inputHash);
  assert.deepEqual(await readDay(config, item.date), resolved);
  assert.equal((await getStatus(config)).completed, 1);
});

test('invalid global alias evidence cannot publish a new day or redirect a registry project', async t => {
  const config = await fixture(t), item = day('2026-06-29');
  await assert.rejects(runUpdate(config, {
    collectSnapshot: async () => snapshot([item]), summarizeDay: async () => ({ projects: orphanSummary(), receipts: [] }),
    resolveTopics: async (_, input) => {
      const result = offlineResolution(input, summary().projects);
      result.topicResolution.topic_resolution_aliases = [{ alias_id: 'topic-noise', alias_name: '电脑噪音', canonical_id: 'project-one', canonical_name: '一个项目', member_topic_ids: ['topic-noise', 'project-one'] }];
      return result;
    },
  }), /INVALID_TOPIC_ALIAS_EVIDENCE/);
  assert.equal(await readDay(config, item.date), null);
  const registry = JSON.parse(await fs.readFile(path.join(config.dataRoot, 'sources', config.sourceId, 'projects.json'), 'utf8'));
  assert.ok(registry.every(project => !project.topic_redirect));
  assert.equal((await getStatus(config)).completed, 0);
});

test('changed source fingerprints retire old alias hints before raw mapping and resolution, preserving registry and diary revisions', async t => {
  const config = await fixture(t), originalDay = day('2026-06-29'), current = day(originalDay.date, 'clean');
  const before = await seedRedirectedRegistry(config, originalDay), calls = [];
  const noOldHint = registry => {
    assert.equal(validateTopicRedirects(registry).has(before.alias.project_id), false);
    const alias = registry.find(project => project.id === before.alias.project_id);
    assert.deepEqual(alias, { id: before.alias.project_id, name: before.alias.project_name, paths: [] });
  };
  await runUpdate(config, {
    collectSnapshot: async () => snapshot([current]),
    summarizeDay: async (_, input, registry) => { calls.push(['map', input.date]); noOldHint(registry); return { projects: [before.canonical], receipts: [] }; },
    resolveTopics: async (_, input, projects, registry) => { calls.push(['resolve', input.date]); noOldHint(registry); return offlineResolution(input, projects); },
  });
  assert.deepEqual(calls, [['map', current.date], ['resolve', current.date]]);
  assert.deepEqual(await registryRevisions(config), [before.registry]);
  const registry = JSON.parse(await fs.readFile(before.registryFile, 'utf8')); noOldHint(registry);
  const published = await readDay(config, current.date);
  assert.equal(published.input_hash, current.inputHash); assert.deepEqual(published.topic_resolution_aliases, []);
  const directory = path.join(config.runtimeRoot, 'revisions', current.date);
  const saved = await fs.readdir(directory);
  assert.equal(saved.length, 1); assert.deepEqual(JSON.parse(await fs.readFile(path.join(directory, saved[0]), 'utf8')), before.published);
});

test('failed clean-source resolution leaves the old diary intact and a recoverable registry before retiring stale hints', async t => {
  const config = await fixture(t), originalDay = day('2026-06-29'), current = day(originalDay.date, 'clean');
  const before = await seedRedirectedRegistry(config, originalDay);
  const dayFile = path.join(config.dataRoot, 'sources', config.sourceId, 'days', current.date + '.json'), encoded = await fs.readFile(dayFile, 'utf8');
  await assert.rejects(runUpdate(config, {
    collectSnapshot: async () => snapshot([current]),
    summarizeDay: async (_, input, registry) => { assert.equal(validateTopicRedirects(registry).size, 0); return { projects: [before.canonical], receipts: [] }; },
    resolveTopics: async (_, input, projects, registry) => { assert.equal(validateTopicRedirects(registry).size, 0); throw new Error('clean resolution failed'); },
  }), /clean resolution failed/);
  assert.equal(await fs.readFile(dayFile, 'utf8'), encoded);
  assert.deepEqual(await registryRevisions(config), [before.registry]);
  const registry = JSON.parse(await fs.readFile(before.registryFile, 'utf8'));
  assert.equal(validateTopicRedirects(registry).size, 0);
  assert.ok(registry.find(project => project.id === before.alias.project_id));
  assert.equal((await getStatus(config)).completed, 0);
});

test('redirect evidence from an absent source date is retired without deleting that published diary', async t => {
  const config = await fixture(t), originalDay = day('2026-06-29'), current = day('2026-06-30');
  const before = await seedRedirectedRegistry(config, originalDay);
  await runUpdate(config, {
    collectSnapshot: async () => snapshot([current]),
    summarizeDay: async (_, input, registry) => { assert.equal(validateTopicRedirects(registry).size, 0); return summary(); },
  });
  assert.deepEqual(await readDay(config, originalDay.date), before.published);
  assert.deepEqual(await registryRevisions(config), [before.registry]);
  assert.equal(validateTopicRedirects(JSON.parse(await fs.readFile(before.registryFile, 'utf8'))).size, 0);
});

test('unchanged source fingerprints keep valid aliases and skip both model stages without a registry revision', async t => {
  const config = await fixture(t), item = day('2026-06-29');
  const before = await seedRedirectedRegistry(config, item);
  await runUpdate(config, {
    collectSnapshot: async () => snapshot([item]),
    summarizeDay: async () => { throw new Error('raw model forbidden'); },
    resolveTopics: async () => { throw new Error('topic model forbidden'); },
  });
  assert.deepEqual(await registryRevisions(config), []);
  assert.deepEqual(await readDay(config, item.date), before.published);
  const registry = JSON.parse(await fs.readFile(before.registryFile, 'utf8'));
  assert.equal(validateTopicRedirects(registry).get(before.alias.project_id), before.canonical.project_id);
  assert.deepEqual(registry.find(project => project.id === before.alias.project_id), before.registry[1]);
});

async function saveSnapshot(config, days) {
  await fs.mkdir(config.runtimeRoot, { recursive: true });
  await fs.writeFile(path.join(config.runtimeRoot, 'snapshot.json'), JSON.stringify(snapshot(days)));
}

test('summary revision uses only saved material, forces matching dates in order, and leaves unselected results intact', async t => {
  const config = { ...await fixture(t), maxPromptBytes: 65536, reviewNotes_by_date: { '2026-07-31': '复核 F-K 成果与 fake/synthetic/real 验证范围。' } };
  const first = day('2026-05-14'), second = day('2026-07-31'), untouched = day('2026-06-29');
  await saveSnapshot(config, [second, untouched, first]);
  for (const item of [first, second, untouched]) await seedPublished(config, item, summary('旧摘要。').projects);
  const untouchedFile = path.join(config.dataRoot, 'sources', config.sourceId, 'days', untouched.date + '.json');
  const untouchedBytes = await fs.readFile(untouchedFile, 'utf8'), calls = [];
  const output = await runSummaryRevision(config, [second.date, first.date], {
    collectSnapshot: async () => { throw new Error('raw source scan forbidden'); },
    summarizeDay: async (actual, item, _, options) => {
      calls.push(item.date);
      assert.equal(actual.summaryCacheNamespace, SUMMARY_REVISION_CACHE_NAMESPACE);
      assert.equal(actual.maxPromptBytes, 65536);
      assert.equal(options.reviewNotes, actual.summaryReviewNotes);
      assert.equal(actual.summaryReviewNotes, config.reviewNotes_by_date[item.date] ?? '');
      return summary('重新核实的摘要。');
    },
  });
  assert.deepEqual(calls, [first.date, second.date]);
  assert.equal(output.completed, 2); assert.equal(output.total, 2);
  assert.deepEqual(output.scope, { kind: 'summary-revision', dates: [first.date, second.date] });
  assert.equal(await fs.readFile(untouchedFile, 'utf8'), untouchedBytes);
  for (const item of [first, second]) {
    const published = await readDay(config, item.date);
    assert.equal(published.summary_version, 'daily-facts-5'); assert.equal(published.input_hash, item.inputHash);
    assert.equal(published.projects[0].brief, '重新核实的摘要。');
    const directory = path.join(config.runtimeRoot, 'revisions', item.date);
    const revisions = await fs.readdir(directory);
    assert.equal(revisions.length, 1);
    assert.equal(JSON.parse(await fs.readFile(path.join(directory, revisions[0]), 'utf8')).projects[0].brief, '旧摘要。');
  }
});

test('same-source revision uses an alias-free working registry and publishes its replacement only after successful models', async t => {
  const config = await fixture(t), item = day('2026-06-29'), before = await seedRedirectedRegistry(config, item);
  await saveSnapshot(config, [item]);
  const originalRegistryBytes = await fs.readFile(before.registryFile, 'utf8'), stages = [];
  await runSummaryRevision(config, [item.date], {
    summaryReviewNotes: '重新核实真实来源，审查提示不是事实。',
    summarizeDay: async (actual, input, registry) => {
      stages.push('map'); assert.equal(validateTopicRedirects(registry).size, 0);
      assert.equal(await fs.readFile(before.registryFile, 'utf8'), originalRegistryBytes);
      assert.deepEqual(await readDay(config, input.date), before.published);
      assert.equal(actual.summaryReviewNotes, '重新核实真实来源，审查提示不是事实。');
      return { projects: orphanSummary(), receipts: [] };
    },
    resolveTopics: async (actual, input, rows, registry) => {
      stages.push('resolve'); assert.equal(validateTopicRedirects(registry).size, 0);
      assert.equal(await fs.readFile(before.registryFile, 'utf8'), originalRegistryBytes);
      assert.ok(actual.summaryReviewNotes.includes('不是事实'));
      return offlineResolution(input, rows); // The clean review keeps these themes independent.
    },
  });
  assert.deepEqual(stages, ['map', 'resolve']);
  assert.deepEqual(await registryRevisions(config), [before.registry]);
  const registry = JSON.parse(await fs.readFile(before.registryFile, 'utf8'));
  assert.equal(validateTopicRedirects(registry).size, 0);
  assert.ok(registry.some(project => project.id === before.alias.project_id && project.name === before.alias.project_name));
  assert.deepEqual((await readDay(config, item.date)).projects, orphanSummary());
});

test('a failed explicit review preserves same-source registry and published day exact bytes, stops later dates, and can resume', async t => {
  const config = await fixture(t), item = day('2026-06-29'), later = day('2026-06-30'), before = await seedRedirectedRegistry(config, item);
  await saveSnapshot(config, [later, item]); await seedPublished(config, later, summary().projects);
  const dayFile = path.join(config.dataRoot, 'sources', config.sourceId, 'days', item.date + '.json');
  const registryBytes = await fs.readFile(before.registryFile, 'utf8'), dayBytes = await fs.readFile(dayFile, 'utf8'), calls = [];
  let broken = true;
  const dependencies = {
    summarizeDay: async (_, input, registry) => { calls.push(['map', input.date]); assert.equal(validateTopicRedirects(registry).size, 0); return input.date === item.date ? { projects: orphanSummary() } : summary(); },
    resolveTopics: async (_, input, rows) => { calls.push(['resolve', input.date]); if (broken) throw new Error('review failure'); return offlineResolution(input, [rows[0]]); },
  };
  await assert.rejects(runSummaryRevision(config, [later.date, item.date], dependencies), /review failure/);
  assert.deepEqual(calls, [['map', item.date], ['resolve', item.date]]);
  assert.equal(await fs.readFile(before.registryFile, 'utf8'), registryBytes);
  assert.equal(await fs.readFile(dayFile, 'utf8'), dayBytes);
  assert.deepEqual(await registryRevisions(config), []);
  assert.equal((await getStatus(config)).completed, 0);
  broken = false;
  await runSummaryRevision(config, [item.date], dependencies);
  assert.equal((await getStatus(config)).completed, 1);
  assert.deepEqual(await registryRevisions(config), [before.registry]);
});

test('summary revision rejects an in-process active update without enqueueing another scan or altering its status', async t => {
  const config = await fixture(t); let release, started, scans = 0;
  const waiting = new Promise(resolve => release = resolve), began = new Promise(resolve => started = resolve);
  requestUpdate(config, {
    collectSnapshot: async () => { scans++; return snapshot([day('2026-05-14')]); },
    summarizeDay: async () => { started(); await waiting; return summary(); },
  });
  await began;
  const file = path.join(config.runtimeRoot, 'status.json'), before = await fs.readFile(file, 'utf8');
  await assert.rejects(runSummaryRevision(config, ['2026-05-14']), { code: 'LOCKED' });
  assert.equal(await fs.readFile(file, 'utf8'), before);
  release(); await waitForUpdate(config); assert.equal(scans, 1);
});

test('summary revision cannot acquire another live writer lock and preserves that writer status and prior results', async t => {
  const config = await fixture(t), item = day('2026-06-29'), before = await seedRedirectedRegistry(config, item);
  await saveSnapshot(config, [item]);
  const lockFile = path.join(config.dataRoot, '.runtime', config.sourceId, 'writer.lock'), statusFile = path.join(config.runtimeRoot, 'status.json');
  await fs.mkdir(path.dirname(lockFile), { recursive: true });
  const writer = { pid: process.pid, instanceId: 'other-live-writer' };
  await fs.writeFile(lockFile, JSON.stringify(writer));
  const statusBytes = JSON.stringify({ state: 'running', date: item.date, completed: 5, total: 87, writer });
  await fs.writeFile(statusFile, statusBytes);
  const registryBytes = await fs.readFile(before.registryFile, 'utf8');
  await assert.rejects(runSummaryRevision(config, [item.date], { summarizeDay: async () => { throw new Error('model forbidden'); } }), { code: 'LOCKED' });
  assert.equal(await fs.readFile(statusFile, 'utf8'), statusBytes);
  assert.equal(await fs.readFile(before.registryFile, 'utf8'), registryBytes);
  assert.deepEqual(await readDay(config, item.date), before.published);
});

test('summary revision rejects invalid dates, notes, absent snapshots and unknown selected days before any model', async t => {
  const config = await fixture(t), dependencies = { summarizeDay: async () => { throw new Error('model forbidden'); } };
  for (const dates of [[], ['2026-05-14', '2026-05-14'], ['../../private'], ['2026-02-30'], [null]]) await assert.rejects(runSummaryRevision(config, dates, dependencies), { code: 'INVALID_SUMMARY_REVISION_DATES' });
  await assert.rejects(runSummaryRevision(config, ['2026-05-14'], { ...dependencies, summaryReviewNotes: { '2026-05-14': 12 } }), { code: 'INVALID_SUMMARY_REVIEW_NOTES' });
  await assert.rejects(runSummaryRevision(config, ['2026-05-14'], dependencies), { code: 'SUMMARY_SNAPSHOT_MISSING' });
  await saveSnapshot(config, [day('2026-05-14')]);
  await assert.rejects(runSummaryRevision(config, ['2026-05-15'], dependencies), { code: 'SUMMARY_DATE_NOT_FOUND' });
  assert.equal(await readDay(config, '2026-05-14'), null);
});
