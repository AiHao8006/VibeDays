import { copyRuntimeInstall } from './helpers/install.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';

test('a fresh init-source requires an explicit kind and leaves no source identity on failure', async t => {
  const root = path.join(import.meta.dirname, '..', '.local', 'tests', 'source-kind-' + crypto.randomUUID());
  const scripts = path.join(root, 'VibeDaysScripts');
  await fs.mkdir(scripts, { recursive: true });
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await copyRuntimeInstall(scripts);
  const result = spawnSync(process.execPath, ['cli.mjs', 'init-source', '--id', 'selected-source'], { cwd: scripts, encoding: 'utf8', windowsHide: true });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /actual selected record platform using --kind/);
  // Lock bookkeeping is allowed; no default/profile/endpoint identity may be allocated.
  for (const name of ['config.json', 'profiles', 'records-settings.json']) {
    await assert.rejects(fs.access(path.join(scripts, '.local', name)), { code: 'ENOENT' });
  }
});

test('making a named source the default preserves its writer and runtime cache', async t => {
  const root=path.join(import.meta.dirname,'..','.local','tests','profiles-'+crypto.randomUUID());
  await fs.mkdir(path.join(root,'AIdiaryScripts','.local'),{recursive:true});
  await fs.mkdir(path.join(root,'AIdiaryData'),{recursive:true});
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const scripts=path.join(root,'AIdiaryScripts');
  await copyRuntimeInstall(scripts);
  await fs.copyFile(path.join(import.meta.dirname,'..','cli.mjs'),path.join(scripts,'cli.mjs'));
  await fs.writeFile(path.join(scripts,'.local','config.json'),JSON.stringify({sourceId:'codex-original',writerId:'original-writer'}));
  const run=args=>{const result=spawnSync(process.execPath,['cli.mjs',...args],{cwd:scripts,encoding:'utf8',windowsHide:true});assert.equal(result.status,0,result.stderr);return JSON.parse(result.stdout);};
  const created=run(['init-source','--id','cursor-test','--kind','cursor','--label','Cursor']);
  const {loadConfig}=await import(pathToFileURL(path.join(scripts, 'core', 'common.mjs')));
  const before=await loadConfig({sourceId:'cursor-test',viewer:true});
  await fs.writeFile(path.join(before.runtimeRoot,'cache-proof.json'),'{}');
  const selected=run(['init-source','--id','cursor-test','--default']);
  const after=await loadConfig({viewer:true});
  assert.equal(created.writer_id,selected.writer_id);
  assert.equal(before.runtimeRoot,after.runtimeRoot);
  await fs.access(path.join(after.runtimeRoot,'cache-proof.json'));
  assert.equal(after.codexHome,null);
  assert.equal(after.codexExe,null);
  const original=await loadConfig({sourceId:'codex-original',viewer:true});
  assert.equal(original.writerId,'original-writer');
  assert.equal(original.runtimeRoot,path.join(scripts,'.local'));
  run(['init-source','--id','codex-original','--default']);
  assert.equal((await loadConfig({viewer:true})).runtimeRoot,original.runtimeRoot);
  assert.equal((await loadConfig({sourceId:'cursor-test',viewer:true})).runtimeRoot,before.runtimeRoot);
});
