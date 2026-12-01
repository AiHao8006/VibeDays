import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { scriptsRoot, workspaceRoot } from '../core/common.mjs';
import { githubEnvironment, runGitHubCommand, resolveGitHubExecutable } from '../core/records/github-auth.mjs';

const config = () => ({ scriptsRoot, workspaceRoot, dataRoot: path.join(scriptsRoot, '.local', 'no-checkout-required'), runtimeRoot: path.join(scriptsRoot, '.local', 'auth-tests'), records: { repository: 'synthetic/private' } });
const noGit = async () => assert.fail('native or environment authentication must not consult Git credentials');

test('explicit GitHub token environment takes priority without changing the parent environment or probing credentials', async () => {
  const original = process.env.GH_TOKEN, input = { GH_TOKEN: 'explicit-synthetic-token', GITHUB_TOKEN: 'second-synthetic-token', GH_DEBUG: 'api', GH_HOST: 'example.invalid' };
  const env = await githubEnvironment(config(), { env: input, makeGit: noGit, runProcess: async () => assert.fail('no login probe') });
  assert.equal(env.GH_TOKEN, input.GH_TOKEN); assert.equal(env.GITHUB_TOKEN, input.GITHUB_TOKEN); assert.equal(env.GH_DEBUG, undefined); assert.equal(env.GH_HOST, 'github.com'); assert.equal(process.env.GH_TOKEN, original); assert.equal(input.GH_DEBUG, 'api');
});

test('GITHUB_TOKEN is sufficient when GH_TOKEN is absent', async () => {
  const env = await githubEnvironment(config(), { env: { GITHUB_TOKEN: 'synthetic-api-token' }, makeGit: noGit, runProcess: async () => assert.fail('no probe') });
  assert.equal(env.GITHUB_TOKEN, 'synthetic-api-token'); assert.equal(env.GH_TOKEN, undefined);
});

test('an existing native gh login remains authoritative and never invokes a Git credential helper', async () => {
  const calls = [];
  const env = await githubEnvironment(config(), { env: {}, makeGit: noGit, runProcess: async (executable, args) => { calls.push(args); return { code: 0, stdout: 'Logged in', stderr: '' }; } });
  assert.deepEqual(calls, [['auth', 'status', '--hostname', 'github.com']]); assert.equal(env.GH_TOKEN, undefined);
});

test('missing gh login reuses credential fill in scriptsRoot without requiring a data checkout', async () => {
  const selected = config(), secret = 'synthetic-memory-only-credential', buffer = Buffer.from('protocol=https\nhost=github.com\nusername=test-user\npassword=' + secret + '\n');
  const calls = [], original = process.env.GH_TOKEN;
  const result = await runGitHubCommand(selected, ['api', '--hostname', 'github.com', 'repos/synthetic/private'], undefined, {
    env: {}, executable: '/synthetic/gh',
    runProcess: async (executable, args, options) => {
      calls.push({ executable, args, options });
      if (args[0] === 'auth') return { code: 1, stdout: '', stderr: 'Run gh auth login' };
      assert.equal(options.env.GH_TOKEN, secret); return { code: 0, stdout: '{"private":true,"size":12}', stderr: '' };
    },
    makeGit: async credentialConfig => {
      assert.equal(credentialConfig.dataRoot, selected.scriptsRoot); assert.equal(credentialConfig.runtimeRoot, selected.runtimeRoot);
      return async (args, options) => { assert.deepEqual(args, ['credential', 'fill']); assert.equal(options.cwd, selected.scriptsRoot); assert.equal(options.allowFailure, true); assert.equal(options.input, 'protocol=https\nhost=github.com\npath=synthetic/private.git\n\n'); return { code: 0, stdout: buffer }; };
    },
  });
  assert.deepEqual(result, { private: true, size: 12 }); assert.ok(calls.every(call => !JSON.stringify(call.args).includes(secret) && !String(call.options.input || '').includes(secret))); assert.ok(buffer.every(byte => byte === 0)); assert.equal(process.env.GH_TOKEN, original);
});

test('a missing Git credential helper reports normal gh sign-in without exposing its error content', async () => {
  await assert.rejects(githubEnvironment(config(), { env: {}, runProcess: async () => ({ code: 1, stderr: 'not logged' }), makeGit: async () => { throw Object.assign(new Error('private-helper-credential'), { code: 'SYNC_GIT_MISSING' }); } }), error => error.code === 'GITHUB_AUTH_REQUIRED' && !error.message.includes('private-helper-credential'));
});

test('credentials for a different host are rejected and their response buffer is erased', async () => {
  const buffer = Buffer.from('protocol=https\nhost=example.invalid\npassword=synthetic-secret\n');
  await assert.rejects(githubEnvironment(config(), { env: {}, runProcess: async () => ({ code: 1 }), makeGit: async () => async () => ({ code: 0, stdout: buffer }) }), { code: 'GITHUB_AUTH_REQUIRED' }); assert.ok(buffer.every(byte => byte === 0));
});

test('a missing gh executable does not invoke Git or fall back to cloning a repository', async () => {
  await assert.rejects(githubEnvironment(config(), { env: {}, runProcess: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); }, makeGit: noGit }), { code: 'GITHUB_CLI_REQUIRED' });
  assert.equal(resolveGitHubExecutable(config(), { executable: '/project/gh' }), '/project/gh');
});

test('cancellation stops authentication before any process starts', async () => {
  const controller = new AbortController(); controller.abort();
  await assert.rejects(githubEnvironment(config(), { signal: controller.signal, env: {}, runProcess: async () => assert.fail('cancelled'), makeGit: noGit }), { code: 'TASK_INTERRUPTED' });
});

test('API error classification preserves recovery semantics while keeping private bodies out of errors', async () => {
  for (const [status, code] of [[401, 'GITHUB_AUTH_REQUIRED'], [403, 'GITHUB_AUTH_REQUIRED'], [404, 'GITHUB_NOT_FOUND'], [409, 'RECORDS_REMOTE_CONFLICT'], [422, 'RECORDS_REMOTE_CONFLICT'], [500, 'GITHUB_API_FAILED']]) {
    await assert.rejects(runGitHubCommand(config(), ['api', 'synthetic'], undefined, { env: { GH_TOKEN: 'explicit-synthetic-token' }, runProcess: async () => ({ code: 1, stdout: 'private-response-body', stderr: 'HTTP ' + status + ': private-error-body' }) }), error => error.code === code && !/private-response-body|private-error-body/.test(error.message));
  }
});

test('explicit invalid environment tokens are not silently replaced with another identity', async () => {
  await assert.rejects(runGitHubCommand(config(), ['api', 'synthetic'], undefined, { env: { GH_TOKEN: 'invalid-explicit-token' }, makeGit: noGit, runProcess: async (executable, args) => { assert.equal(args[0], 'api'); return { code: 1, stdout: '', stderr: 'HTTP 401' }; } }), { code: 'GITHUB_AUTH_REQUIRED' });
});

test('read-only enrollment uses credential get without creating a local Git overlay or checkout', async () => {
  const selected = config(), buffer = Buffer.from('protocol=https\nhost=github.com\npassword=synthetic-readonly-token\n');
  const env = await githubEnvironment(selected, { readOnly: true, env: { GIT_TRACE: 'private-trace.log' }, makeGit: async () => assert.fail('no overlay'), runProcess: async () => ({ code: 1 }), runGitProcess: async (executable, args, options) => {
    assert.deepEqual(args.slice(-2), ['credential', 'fill']); assert.equal(options.cwd, selected.scriptsRoot); assert.equal(options.env.GIT_TRACE, undefined); assert.equal(options.env.GIT_TERMINAL_PROMPT, '0'); assert.equal(options.env.GCM_INTERACTIVE, 'Never'); return { code: 0, stdout: buffer };
  } });
  assert.equal(env.GH_TOKEN, 'synthetic-readonly-token'); assert.ok(buffer.every(byte => byte === 0));
});
