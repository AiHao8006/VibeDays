import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { createActionDiagnostics, diagnosticFields, diagnosticError } from '../core/action-diagnostics.mjs';
import { scriptsRoot, workspaceRoot } from '../core/common.mjs';

async function fixture(t) {
  const root=path.join(scriptsRoot,'.local','tests','diagnostics-'+crypto.randomUUID());await fs.mkdir(root,{recursive:true});
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  return {workspaceRoot,runtimeRoot:root,sourceId:'codex-diagnostic-test'};
}

test('diagnostics retain operational evidence while discarding arbitrary source text, credentials and exception stacks',()=>{
  const secret='bearer credential raw diary content';
  const error=Object.assign(new Error(secret),{code:'MODEL_TIMEOUT',category:'transient'});
  error.stack='Error: '+secret+'\n at invoke (C:\\local\\lib\\summarizer.mjs:411:22)\n at '+secret;
  const result=diagnosticFields({phase:'model',attempt:2,stdout_bytes:42,stderr_bytes:13,prompt:secret,token:secret,raw_message:secret,error,stderr:secret});
  assert.deepEqual(result.error.frames,['summarizer.mjs:411:22']);
  assert.equal(result.error.code,'MODEL_TIMEOUT');assert.equal(result.error.category,'transient');assert.match(result.error.message_hash,/^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(result).includes(secret),false);assert.equal(result.stdout_bytes,42);assert.equal(result.stderr_bytes,13);
  assert.equal(diagnosticError(Object.assign(new Error('native'),{code:'EIO',syscall:'rename'})).syscall,'rename');
});

test('multiple producers share one action log without ambiguous sequence identity or child event overriding record kind',async t=>{
  const config=await fixture(t),actionId=crypto.randomUUID(),first=createActionDiagnostics(config,{actionId,action:'refresh'}),second=createActionDiagnostics(config,{actionId,action:'refresh'});
  await Promise.all([first.record('request-accepted',{event:'activity',phase:'starting'}),second.record('progress',{event:'turn.started',phase:'model'})]);
  await Promise.all([first.flush(),second.flush()]);
  const rows=(await fs.readFile(path.join(config.runtimeRoot,first.relativePath),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  assert.equal(rows.length,2);assert.equal(new Set(rows.map(row=>row.producer_id)).size,2);
  assert.ok(rows.some(row=>row.event==='request-accepted'&&row.detail_event==='activity'));
  assert.ok(rows.some(row=>row.event==='progress'&&row.detail_event==='turn.started'));
});

test('linked log directory records a logging failure without writing into its target or replacing a primary action error',async t=>{
  const config=await fixture(t),target=path.join(config.runtimeRoot,'external-target');await fs.mkdir(target);
  await fs.symlink(target,path.join(config.runtimeRoot,'logs'),process.platform==='win32'?'junction':'dir');
  const diagnostics=createActionDiagnostics(config,{actionId:crypto.randomUUID(),action:'refresh'});
  await diagnostics.record('action-error',{error:Object.assign(new Error('original'),{code:'MODEL_TIMEOUT'})});
  await diagnostics.flush();
  assert.equal(diagnostics.writeError.code,'SOURCE_SYMLINK');assert.deepEqual(await fs.readdir(target),[]);
});
