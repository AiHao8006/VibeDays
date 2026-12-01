import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot } from '../shared/paths.mjs';
import { assertDesktopStopped } from '../app/desktop-update-guard.mjs';

async function fixture(t){const root=await fs.mkdtemp(path.join(scriptsRoot,'.local','desktop-guard-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));return{root,local:path.join(root,'.local'),config:{scriptsRoot:root}};}
test('desktop update guard performs no writes in an installation without runtime state',async t=>{const f=await fixture(t);await assertDesktopStopped(f.config);assert.deepEqual(await fs.readdir(f.root),[]);});
test('desktop update guard covers live worker and native leases across profile runtimes',async t=>{
  for(const profile of [false,true])for(const native of [false,true]){const f=await fixture(t),directory=profile?path.join(f.local,'profiles','codex-fixture'):f.local;await fs.mkdir(directory,{recursive:true});const file=path.join(directory,native?'native-tray-'+process.pid+'.json':'desktop.lock');await fs.writeFile(file,JSON.stringify({pid:process.pid}));await assert.rejects(assertDesktopStopped(f.config),{code:'DESKTOP_UPDATE_RUNNING'});await fs.access(file);}
});
test('desktop update guard treats unknown and malformed identity conservatively and preserves stale leases',async t=>{
  const f=await fixture(t);await fs.mkdir(f.local);const file=path.join(f.local,'desktop.lock');await fs.writeFile(file,'not JSON');await assert.rejects(assertDesktopStopped(f.config),{code:'DESKTOP_UPDATE_RUNNING'});await fs.writeFile(file,JSON.stringify({pid:123}));await assert.rejects(assertDesktopStopped(f.config,{alive:()=>null}),{code:'DESKTOP_UPDATE_RUNNING'});await assertDesktopStopped(f.config,{alive:()=>false});await fs.access(file);
  await fs.writeFile(path.join(f.local,'native-tray-567.json'),JSON.stringify({pid:123}));await assert.rejects(assertDesktopStopped(f.config,{alive:()=>false}),{code:'DESKTOP_UPDATE_RUNNING'});
});
test('a recycled native PID is ignored only after a confirmed later process birth, without deleting its lease',async t=>{
  const f=await fixture(t);await fs.mkdir(f.local);
  const file=path.join(f.local,'native-tray-123.json'),recorded=Date.parse('2026-10-30T10:00:00Z');
  await fs.writeFile(file,JSON.stringify({version:1,pid:123,application:'vibedays-native-tray',startedAt:new Date(recorded).toISOString()}));
  await assertDesktopStopped(f.config,{alive:()=>true,startedAt:async()=>recorded+86400000});
  await fs.access(file);
  for(const actual of [null,NaN,recorded,recorded-10000])await assert.rejects(assertDesktopStopped(f.config,{alive:()=>true,startedAt:async()=>actual}),{code:'DESKTOP_UPDATE_RUNNING'});
  await assert.rejects(assertDesktopStopped(f.config,{alive:()=>null,startedAt:async()=>recorded+86400000}),{code:'DESKTOP_UPDATE_RUNNING'});
});
