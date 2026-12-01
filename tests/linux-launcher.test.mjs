import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { scriptsRoot } from '../shared/paths.mjs';

const execute = promisify(execFile);
const shellPath = value => value.replaceAll('\\', '/').replace(/^([A-Za-z]):\//, (_, drive) => '/' + drive.toLowerCase() + '/');
const fields = bytes => bytes.toString('utf8').split('\0').slice(0, -1);
const bashCandidates = process.platform === 'win32'
  ? [path.join(process.env.ProgramFiles || 'C:/Program Files', 'Git/bin/bash.exe'), path.join(process.env.ProgramFiles || 'C:/Program Files', 'Git/usr/bin/bash.exe')]
  : ['bash'];
let bash;
for (const candidate of bashCandidates) {
  try { await execute(candidate, ['--noprofile', '--norc', '-c', 'exit 0'], { timeout: 10000, windowsHide: true }); bash = candidate; break; }
  catch { /* A Windows checkout can run this test when Git Bash is installed. */ }
}

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'linux-launcher-'));
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(parent));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const scripts = path.join(root, 'scripts with spaces'), capture = path.join(root, 'capture');
  await fs.mkdir(path.join(scripts, 'scripts'), { recursive: true }); await fs.mkdir(capture);
  const wrapper = path.join(scripts, 'scripts', 'linux.sh');
  await fs.writeFile(wrapper, (await fs.readFile(path.join(scriptsRoot, 'scripts', 'linux.sh'), 'utf8')).replaceAll('\r\n', '\n'));
  const fakeNode = async relative => {
    const file = path.join(root, relative); await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == '-e' ]]; then exit "\${VD_TEST_PROBE_EXIT:-0}"; fi
printf '%s\\0' "$@" >"$VD_TEST_CAPTURE/args.bin"
printf '%s\\0' "$0" >"$VD_TEST_CAPTURE/executable.bin"
printf '%s\\0' "\${TMPDIR:-}" "\${TMP:-}" "\${TEMP:-}" "\${XDG_CACHE_HOME:-}" "$PWD" >"$VD_TEST_CAPTURE/env.bin"
`, { mode: 0o755 });
    if (process.platform !== 'win32') await fs.chmod(file, 0o755);
    return file;
  };
  const override = await fakeNode('tools with spaces/node');
  const run = async (args = [], extra = {}) => {
    const env = { ...process.env, AIDIARY_NODE: shellPath(override), VD_TEST_CAPTURE: shellPath(capture), ...extra };
    // Prefix a synthetic PATH only inside Bash so Windows' PATH conversion does
    // not reinterpret POSIX separators before the wrapper sees them.
    const launcher = 'if [[ -n "${VD_TEST_PATH_PREFIX:-}" ]]; then export PATH="$VD_TEST_PATH_PREFIX:$PATH"; fi; exec bash "$@"';
    return execute(bash, ['--noprofile', '--norc', '-c', launcher, 'linux-launcher-test', shellPath(wrapper), ...args], { cwd: root, env, timeout: 10000, windowsHide: true });
  };
  return { root, scripts, capture, fakeNode, override, run, read: async name => fields(await fs.readFile(path.join(capture, name))) };
}

const options = { skip: !bash && 'Bash is unavailable; Linux and Git Bash run this boundary test.' };

test('Linux launcher routes ordinary uploader actions through the public Agent facade', options, async t => {
  const f = await fixture(t);
  const routes = [
    [[], ['collector', 'status']], [['status'], ['collector', 'status']],
    [['start'], ['collector', 'watch']], [['watch'], ['collector', 'watch']],
    [['once'], ['collector', 'once']],
    [['collector', 'status', '--source', 'selected endpoint'], ['collector', 'status', '--source', 'selected endpoint']],
    [['configure', '--register', '{"platform":"codex","recordRoot":"/a path/.codex"}', '--set', '{"enabled":true}'], ['collector', 'configure', '--register', '{"platform":"codex","recordRoot":"/a path/.codex"}', '--set', '{"enabled":true}']],
  ];
  for (const [input, expected] of routes) {
    await f.run(input);
    const args = await f.read('args.bin');
    assert.equal(path.posix.basename(args[0]), 'agent.mjs');
    assert.deepEqual(args.slice(1), expected);
  }
});

test('Linux launcher keeps temporary files and caches inside its own installation', options, async t => {
  const f = await fixture(t); await f.run(['once']);
  const [tmpdir, tmp, temp, cache, cwd] = await f.read('env.bin');
  const expected = shellPath(path.join(f.scripts, '.local', 'linux-runtime'));
  assert.equal(tmpdir, expected + '/tmp'); assert.equal(tmp, tmpdir); assert.equal(temp, tmpdir);
  assert.equal(cache, expected + '/cache'); assert.equal(cwd, shellPath(f.scripts));
  assert.ok((await fs.stat(path.join(f.scripts, '.local', 'linux-runtime', 'tmp'))).isDirectory());
  assert.equal(await fs.stat(path.join(f.root, '.runtime')).catch(() => null), null);
});

test('Linux launcher default and status inspect a fresh installation without creating runtime state', options, async t => {
  const f = await fixture(t);
  for (const args of [[], ['status']]) {
    await f.run(args);
    assert.equal(await fs.stat(path.join(f.scripts, '.local')).catch(() => null), null);
    assert.equal(await fs.stat(path.join(f.root, '.runtime')).catch(() => null), null);
  }
});

test('Linux launcher rejects main-device commands before running a runtime or creating state', options, async t => {
  const f = await fixture(t);
  for (const command of ['view', 'open', 'refresh', 'setup']) {
    await assert.rejects(f.run([command]), error => error.code !== 0 && /upload|collector/i.test(error.stderr));
    assert.equal(await fs.stat(path.join(f.scripts, '.local')).catch(() => null), null);
    assert.equal(await fs.stat(path.join(f.root, '.runtime')).catch(() => null), null);
    assert.equal(await fs.stat(path.join(f.capture, 'args.bin')).catch(() => null), null);
  }
});

test('Linux launcher help needs no runtime and creates no private state', options, async t => {
  const f = await fixture(t);
  const result = await f.run(['--help'], { AIDIARY_NODE: shellPath(path.join(f.root, 'missing-node')) });
  assert.match(result.stdout, /collector|upload/i);
  assert.equal(await fs.stat(path.join(f.scripts, '.local')).catch(() => null), null);
  assert.equal(await fs.stat(path.join(f.capture, 'args.bin')).catch(() => null), null);
});

test('Linux launcher prefers the explicit runtime and supports local, legacy and PATH runtimes', options, async t => {
  for (const selected of ['override', 'local', 'legacy', 'path']) {
    const f = await fixture(t);
    const local = await f.fakeNode('scripts with spaces/.local/tools/node/bin/node');
    const legacy = await f.fakeNode('.runtime/tools/node/node');
    const fallback = await f.fakeNode('path-tools/node');
    if (['legacy', 'path'].includes(selected)) await fs.rm(local);
    if (selected === 'path') await fs.rm(legacy);
    await f.run([], { AIDIARY_NODE: selected === 'override' ? shellPath(f.override) : '', VD_TEST_PATH_PREFIX: shellPath(path.dirname(fallback)) });
    const [actual] = await f.read('executable.bin');
    assert.equal(actual, shellPath({ override: f.override, local, legacy, path: fallback }[selected]));
  }
});

test('Linux launcher fails an explicit missing or old runtime instead of falling back silently', options, async t => {
  for (const old of [false, true]) {
    const f = await fixture(t); await f.fakeNode('scripts with spaces/.local/tools/node/bin/node');
    await assert.rejects(f.run([], { AIDIARY_NODE: shellPath(old ? f.override : path.join(f.root, 'missing-node')), VD_TEST_PROBE_EXIT: old ? '1' : '0' }), error => error.code !== 0 && /Node|runtime|AIDIARY_NODE/i.test(error.stderr));
    assert.equal(await fs.stat(path.join(f.capture, 'args.bin')).catch(() => null), null);
  }
});
