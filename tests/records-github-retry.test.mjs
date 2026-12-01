import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot, workspaceRoot, readJson } from '../core/common.mjs';
import { runGitHubCommand } from '../core/records/github-auth.mjs';
import { createGitHubClient } from '../core/records/github-client.mjs';
import { transportDiagnostics, diagnosticFields, diagnosticError } from '../core/action-diagnostics.mjs';
import { runMainSync } from '../core/records/main-sync.mjs';
import { requestRefresh, waitForAction } from '../core/workflow.mjs';
import { downloadSnapshot, blobHash } from '../core/records/archive.mjs';
import { recordsFixture, memoryRecordsRepository } from './helpers/records-remote.mjs';

const config = () => ({ scriptsRoot, workspaceRoot, records: { repository: 'synthetic/private' } });
const canary = 'PRIVATE_BODY_TOKEN_URL_CANARY';
const processOptions = runProcess => ({ env: { GH_TOKEN: canary }, readRetryDelayMs: 0, runProcess });
const failed = (stderr, extra = {}) => ({ code: 1, stdout: canary, stderr: stderr + ' ' + canary, ...extra });

test('GitHub failures expose only fixed classifications and byte counts, including thrown process failures', async () => {
  for (const [stderr, extra, kind, status] of [
    ['connection reset by peer', {}, 'connection', null], ['unexpected EOF', {}, 'connection', null], ['timeout', {}, 'timeout', null],
    ['no such host', {}, 'dns', null], ['x509 certificate rejected', {}, 'tls', null], ['unknown failure', {}, 'unknown', null],
    ['HTTP 503: authentication service unavailable', {}, 'http', 503], ['HTTP 429: slow down', {}, 'http', 429],
    ['', { failure_kind: 'response_limit' }, 'response_limit', null],
  ]) {
    await assert.rejects(runGitHubCommand(config(), ['api', 'synthetic'], undefined, processOptions(async () => failed(stderr, extra))), error => {
      assert.equal(error.failure_kind, kind); assert.equal(error.http_status, status); assert.equal(error.exit_code, 1);
      assert.equal(error.stdout_bytes, Buffer.byteLength(canary)); assert.ok(error.stderr_bytes >= Buffer.byteLength(canary));
      assert.ok(!JSON.stringify({ ...error, message: error.message, stack: error.stack }).includes(canary)); return true;
    });
  }
  await assert.rejects(runGitHubCommand(config(), ['api', 'synthetic'], undefined, processOptions(async () => { throw Object.assign(new Error(canary), { code: 'ECONNRESET', cause: { token: canary }, stderr: canary, args: [canary] }); })), error => error.failure_kind === 'connection' && !JSON.stringify({ ...error, message: error.message, stack: error.stack }).includes(canary));
});

for (const condition of ['HTTP 503: unavailable', 'HTTP 429: slow down', 'unexpected EOF', 'timeout']) test(`a GET retries a confirmed temporary failure (${condition}) then succeeds`, async () => {
  let calls = 0;
  const client = createGitHubClient(config(), processOptions(async () => ++calls < 3 ? failed(condition) : { code: 0, stdout: '{"private":true}', stderr: '' }));
  assert.equal((await client.getRepository()).private, true); assert.equal(calls, 3);
});

test('GET retries stop at three attempts and retain safe method and route classifications', async () => {
  let calls = 0;
  const client = createGitHubClient(config(), processOptions(async () => { calls++; return failed('unexpected EOF'); }));
  await assert.rejects(client.readBlob('a'.repeat(40)), error => {
    assert.equal(error.request_attempt, 3); assert.equal(error.request_method, 'GET'); assert.equal(error.request_class, 'blob');
    assert.equal(error.failure_kind, 'connection'); assert.equal(error.code, 'GITHUB_API_FAILED'); assert.ok(!JSON.stringify(error).includes(canary)); return true;
  });
  assert.equal(calls, 3);
});

for (const response of [failed('HTTP 401'), failed('HTTP 403'), failed('HTTP 404'), failed('unknown failure'), failed('certificate rejected'), failed('', { failure_kind: 'response_limit' }), failed('HTTP 503', { failure_kind: 'response_limit' }), { code: 0, stdout: 'invalid ' + canary, stderr: '' }]) test('permanent, invalid and unclassified GET failures do not retry: ' + (response.stderr.split(' ')[0] || 'response limit'), async () => {
  let calls = 0;
  const client = createGitHubClient(config(), processOptions(async () => { calls++; return response; }));
  await assert.rejects(client.getRepository()); assert.equal(calls, 1);
});

test('a blob SHA mismatch is validated once without retrying an otherwise successful request', async () => {
  let calls = 0;
  const client = createGitHubClient(config(), processOptions(async () => { calls++; return { code: 0, stdout: JSON.stringify({ encoding: 'base64', size: 1, content: Buffer.from('x').toString('base64') }), stderr: '' }; }));
  await assert.rejects(client.readBlob('a'.repeat(40)), { code: 'GITHUB_BLOB_INVALID' }); assert.equal(calls, 1);
});

test('an oversized blob response and a missing CLI cannot trigger another GET attempt', async () => {
  let calls = 0;
  const oversized = createGitHubClient(config(), processOptions(async () => { calls++; return { code: 0, stdout: JSON.stringify({ encoding: 'base64', size: 17 * 1024 * 1024, content: '' }), stderr: '' }; }));
  await assert.rejects(oversized.readBlob('a'.repeat(40)), { code: 'GITHUB_BLOB_INVALID' }); assert.equal(calls, 1);
  calls = 0;
  const missing = createGitHubClient(config(), processOptions(async () => { calls++; throw Object.assign(new Error(canary), { code: 'ENOENT' }); }));
  await assert.rejects(missing.getRepository(), { code: 'GITHUB_CLI_REQUIRED' }); assert.equal(calls, 1);
});

for (const failingMethod of ['POST', 'PATCH']) test(`an unverified failed ${failingMethod} is never automatically repeated`, async () => {
  const methods = [], base = { sha: 'a'.repeat(40), tree: 'old-tree' };
  const client = createGitHubClient(config(), { ...processOptions(async (_executable, args) => {
    const method = args[args.indexOf('--method') + 1]; methods.push(method);
    if (method === failingMethod) return failed('HTTP 503: unavailable');
    if (failingMethod==='PATCH'&&method==='GET'&&methods.includes('PATCH')) return failed('HTTP 503: verification unavailable');
    return { code: 0, stdout: JSON.stringify(method === 'GET' ? { object: { sha: base.sha } } : { sha: 'b'.repeat(40) }), stderr: '' };
  }), allowedPaths: ['published/'] });
  await assert.rejects(client.commitFiles({ base, files: [{ path: 'published/test.json', content: '{}' }] }), error => failingMethod==='PATCH'?error.code==='GITHUB_API_FAILED'&&error.request_method==='GET':error.request_method === failingMethod && error.request_attempt === 1);
  assert.equal(methods.filter(method => method === failingMethod).length, 1);
});

for (const outcome of ['accepted','unchanged','conflict','exhausted','guard-lost','cancelled','permanent']) test(`a ref connection failure is reconciled without duplicate commits: ${outcome}`, async () => {
  const base={sha:'a'.repeat(40),tree:'old-tree'},commit='b'.repeat(40),controller=new AbortController();
  let head=base.sha,patches=0,trees=0,commits=0,guards=0;
  const client=createGitHubClient(config(),{signal:controller.signal,readRetryDelayMs:0,allowedPaths:['published/'],run:async(args,input)=>{
    const method=args[args.indexOf('--method')+1],route=args[args.indexOf('--method')+2];
    if(method==='GET')return {object:{sha:head}};
    if(route.endsWith('/git/trees')){trees++;return {sha:'new-tree'};}
    if(route.endsWith('/git/commits')){commits++;assert.deepEqual(input.author,{name:'VibeDays Sync',email:'sync@vibedays.local'});assert.deepEqual(input.committer,input.author);return {sha:commit};}
    patches++;assert.deepEqual(input,{sha:commit,force:false});
    if(outcome==='unchanged'&&patches===2){head=commit;return {};}
    if(outcome==='accepted')head=commit;
    if(outcome==='conflict')head='c'.repeat(40);
    if(outcome==='cancelled')controller.abort();
    throw Object.assign(new Error('Fixed failure'),{code:outcome==='permanent'?'GITHUB_AUTH_REQUIRED':'GITHUB_API_FAILED',failure_kind:'connection',http_status:null});
  }});
  const work=client.commitFiles({base,files:[{path:'published/test.json',content:'{}'}],beforeRefUpdate:async()=>{
    guards++;if(outcome==='guard-lost'&&guards===2)throw Object.assign(new Error('Lease lost'),{code:'INTEGRATION_LEASE_LOST'});
  }});
  if(['accepted','unchanged'].includes(outcome))assert.equal((await work).sha,commit);
  else await assert.rejects(work,{code:{conflict:'RECORDS_REMOTE_CONFLICT',exhausted:'GITHUB_API_FAILED','guard-lost':'INTEGRATION_LEASE_LOST',cancelled:'TASK_INTERRUPTED',permanent:'GITHUB_AUTH_REQUIRED'}[outcome]});
  assert.equal(trees,1);assert.equal(commits,1);
  assert.equal(patches,outcome==='unchanged'?2:outcome==='exhausted'?3:1);
  assert.equal(guards,outcome==='guard-lost'?2:patches);
});

test('aborting the GET retry delay stops before starting another process', async () => {
  const controller = new AbortController(); let calls = 0;
  const client = createGitHubClient(config(), { ...processOptions(async () => { calls++; setTimeout(() => controller.abort(), 5); return failed('unexpected EOF'); }), signal: controller.signal, readRetryDelayMs: 1000 });
  await assert.rejects(client.getRepository(), { code: 'TASK_INTERRUPTED' }); assert.equal(calls, 1);
});

test('transport metadata survives synchronization, action failure and diagnostic logs without private process material', async t => {
  const selected = await recordsFixture(t), client = memoryRecordsRepository();
  const fields = { http_status: null, failure_kind: 'connection', request_method: 'GET', request_class: 'blob', request_attempt: 3, exit_code: 1, stdout_bytes: 0, stderr_bytes: 113 };
  client.readTree = async () => { throw Object.assign(new Error('A fixed transport failure.'), { code: 'GITHUB_API_FAILED', ...fields, stderr: canary, args: [canary] }); };
  const sync = await runMainSync(selected, { client, pullOnly: true });
  assert.deepEqual(transportDiagnostics(sync), fields);
  const accepted = requestRefresh(selected, { collectorOnce: async () => ({ state: 'completed', pending: false, model_called: false }), runSync: async () => sync });
  assert.equal(accepted.accepted, true); await assert.rejects(waitForAction(selected), error => {
    assert.deepEqual(transportDiagnostics(error), fields); assert.deepEqual(transportDiagnostics(diagnosticError(error)), fields); return true;
  });
  const action = await readJson(path.join(selected.runtimeRoot, 'action-status.json')); assert.deepEqual(transportDiagnostics(action), fields);
  const log = await fs.readFile(path.join(selected.runtimeRoot, 'logs', 'actions', accepted.action_id + '.jsonl'), 'utf8');
  assert.ok(!log.includes(canary)); const error = log.trim().split('\n').map(JSON.parse).find(row => row.event === 'action-error').error;
  assert.deepEqual(transportDiagnostics(error), fields);
  assert.deepEqual(transportDiagnostics(diagnosticFields({ failure_kind: canary, request_class: canary, request_method: canary, stderr: canary, args: [canary], http_status: 999 })), {});
});

test('a failed snapshot read settles its existing workers and starts no later blob requests', async t => {
  const selected = await recordsFixture(t), controller = new AbortController(), contents = Array.from({ length: 12 }, (_, index) => 'synthetic-' + index), failure = Object.assign(new Error('Original read failure.'), { code: 'GITHUB_API_FAILED' });
  let releasePeers, rejectFirst, notifyStarted, calls = 0, finished = false;
  const peers = new Promise(resolve => { releasePeers = resolve; }), first = new Promise((_resolve, reject) => { rejectFirst = reject; }), started = new Promise(resolve => { notifyStarted = resolve; });
  const client = { readTree: async () => contents.map((text, index) => ({ path: 'published/test-' + index + '.json', type: 'blob', mode: '100644', sha: blobHash(text), size: Buffer.byteLength(text) })), readBlob: async sha => {
    calls++; if (calls === 4) notifyStarted(); if (sha === blobHash(contents[0])) return first;
    await peers; return contents.find(text => blobHash(text) === sha);
  } };
  const work = downloadSnapshot(selected, client, { tree: 'tree', sha: 'head' }, { signal: controller.signal }).finally(() => { finished = true; });
  const checked = assert.rejects(work, error => error === failure);
  await started; rejectFirst(failure); await new Promise(resolve => setImmediate(resolve)); assert.equal(finished, false); assert.equal(calls, 4);
  controller.abort(); releasePeers(); await checked; assert.equal(calls, 4);
});

test('snapshot cancellation is observed after an in-flight read settles', async t => {
  const selected = await recordsFixture(t), controller = new AbortController(), text = '{}';
  const client = { readTree: async () => [{ path: 'published/protocol.json', type: 'blob', mode: '100644', sha: blobHash(text), size: 2 }], readBlob: async () => { controller.abort(); return text; } };
  await assert.rejects(downloadSnapshot(selected, client, { tree: 'tree', sha: 'head' }, { signal: controller.signal }), { code: 'ACTION_CANCELLED' });
});
