import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, hash } from '../core/common.mjs';
import { publishSource, validatePublishedTree } from '../core/source-packet.mjs';
import { walkData, writeDataFiles } from '../core/records/archive.mjs';
import { recordsFixture } from './helpers/records-remote.mjs';
import { packet } from './helpers/onboarding-repository.mjs';

test('applying a real latest-only source publication removes retired empty version directories before strict reading', async t => {
  const config = await recordsFixture(t, 'archive-latest-source');
  await atomicJson(path.join(config.dataRoot,'published/protocol.json'), {schema_version:2,application:'vibedays',epoch:1,maintenance:{active:false}});
  const first = await publishSource(config,packet(config)), before = await walkData(config,config.dataRoot);
  const remote = {...config,dataRoot:path.join(config.runtimeRoot,'remote-data'),runtimeRoot:path.join(config.runtimeRoot,'remote-runtime')};
  await fs.cp(config.dataRoot,remote.dataRoot,{recursive:true});
  const changed = packet(remote), day=changed.days[0];
  day.projects[0].brief='New synthetic source facts';day.input_hash=hash('new synthetic input');
  changed.display.anchors[day.date]['project-one'].summary_hash=hash(day.projects[0]);
  changed.display.anchors[day.date]['project-one'].input_hash=day.input_hash;
  const published = await publishSource(remote,changed);assert.notEqual(published.version,first.version);
  await validatePublishedTree(remote.dataRoot);
  const files = await walkData(remote,remote.dataRoot);
  await writeDataFiles(config,config.dataRoot,files,{previous:before});
  assert.deepEqual(await walkData(config,config.dataRoot),files);
  await assert.rejects(fs.stat(path.join(config.dataRoot,'published/sources',config.sourceId,'versions',first.version)),{code:'ENOENT'});
  assert.equal((await validatePublishedTree(config.dataRoot)).sources.length,1);
});

test('empty ancestor cleanup preserves unknown nonempty content and never crosses the selected owner scope', async t => {
  const config=await recordsFixture(t,'archive-empty-scopes'), scope='published/sources/main/';
  const deleted=scope+'versions/retired/days/2026-10-01.json', unknown=scope+'versions/retired/unknown.txt', outside='published/sources/other/keep.json', raw='records/unowned/keep.json';
  const previous=new Map([[deleted,'old facts'],[outside,'other source'],[raw,'unowned raw']]);
  for(const [relative,content] of [...previous,[unknown,'untracked content']]) {const file=path.join(config.dataRoot,relative);await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,content);}
  await writeDataFiles(config,config.dataRoot,new Map(),{previous,prefixes:[scope]});
  await assert.rejects(fs.stat(path.join(config.dataRoot,deleted)),{code:'ENOENT'});
  await assert.rejects(fs.stat(path.dirname(path.join(config.dataRoot,deleted))),{code:'ENOENT'});
  assert.equal(await fs.readFile(path.join(config.dataRoot,unknown),'utf8'),'untracked content');
  assert.equal(await fs.readFile(path.join(config.dataRoot,outside),'utf8'),'other source');
  assert.equal(await fs.readFile(path.join(config.dataRoot,raw),'utf8'),'unowned raw');
  const last=scope+'last.txt';await fs.writeFile(path.join(config.dataRoot,last),'last');
  await writeDataFiles(config,config.dataRoot,new Map(),{previous:new Map([[last,'last']]),prefixes:[scope]});
  assert.equal((await fs.stat(path.join(config.dataRoot,scope))).isDirectory(),true);
});

test('empty ancestor cleanup rechecks links introduced after a tracked leaf is deleted', async t => {
  const config=await recordsFixture(t,'archive-empty-links'),relative='published/retired/file.json',file=path.join(config.dataRoot,relative),parent=path.dirname(file),outside=path.join(config.runtimeRoot,'outside');
  await fs.mkdir(parent,{recursive:true});await fs.writeFile(file,'old');await fs.mkdir(outside,{recursive:true});await fs.writeFile(path.join(outside,'preserve.txt'),'outside content');
  const remove=fs.rm.bind(fs);
  t.mock.method(fs,'rm',async(target,options)=>{
    await remove(target,options);
    if(path.resolve(target)===file){await fs.rmdir(parent);await fs.symlink(outside,parent,process.platform==='win32'?'junction':'dir');}
  });
  await assert.rejects(writeDataFiles(config,config.dataRoot,new Map(),{previous:new Map([[relative,'old']]),prefixes:['published/']}),{code:'SOURCE_SYMLINK'});
  assert.equal(await fs.readFile(path.join(outside,'preserve.txt'),'utf8'),'outside content');
  assert.equal((await fs.lstat(parent)).isSymbolicLink(),true);
});
