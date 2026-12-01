import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { scriptsRoot } from '../shared/paths.mjs';
import { resolveTestRuntime, testRunnerOptions } from '../scripts/test-runtime.mjs';

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'test-runtime-'));
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(root)), parent);
    await fs.rm(root, { recursive: true, force: true });
  });
  const runtime = path.join(root, 'runtime', 'node.exe');
  const bytes = Buffer.from('synthetic runtime identity; never executed');
  const manifest = { schema_version: 1, node_version: '24.22.2', files: [{ path: 'runtime/node.exe', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }] };
  const writeBundle = async () => {
    await fs.mkdir(path.dirname(runtime), { recursive: true });
    await fs.writeFile(runtime, bytes);
    await fs.writeFile(path.join(root, 'runtime', 'bundle-manifest.json'), JSON.stringify(manifest));
  };
  return { root, runtime, bytes, manifest, writeBundle, select: () => resolveTestRuntime({ root, platform: 'win32', executable: 'invoking-node' }) };
}

test('Windows tests select the manifest-verified bundle instead of an invoking WindowsApps runtime', async t => {
  const f = await fixture(t); await f.writeBundle();
  assert.equal(await f.select(), f.runtime);
});

test('an absent Windows bundle and non-Windows hosts retain the invoking runtime', async t => {
  const f = await fixture(t);
  assert.equal(await f.select(), 'invoking-node');
  await f.writeBundle(); await fs.writeFile(f.runtime, 'invalid bundled binary');
  assert.equal(await resolveTestRuntime({ root: f.root, platform: 'linux', executable: 'linux-node' }), 'linux-node');
});

test('a changed bundled binary fails closed instead of hiding the error with the invoking runtime', async t => {
  const f = await fixture(t); await f.writeBundle();
  await fs.writeFile(f.runtime, Buffer.alloc(f.bytes.length, 1));
  await assert.rejects(f.select(), { code: 'TEST_RUNTIME_INVALID' });
  await fs.writeFile(f.runtime, 'wrong length');
  await assert.rejects(f.select(), { code: 'TEST_RUNTIME_INVALID' });
});

test('missing identity metadata and unsupported Node versions cannot select a bundled test runtime', async t => {
  const f = await fixture(t);
  for (const value of [{ ...f.manifest, files: {} }, { ...f.manifest, node_version: '22.0.0' }, { ...f.manifest, schema_version: 2 }]) {
    await f.writeBundle();
    await fs.writeFile(path.join(f.root, 'runtime', 'bundle-manifest.json'), JSON.stringify(value));
    await assert.rejects(f.select(), { code: 'TEST_RUNTIME_INVALID' });
  }
});

test('a linked runtime cannot replace the verified bundled executable', async t => {
  const f = await fixture(t); await f.writeBundle();
  const original = path.join(f.root, 'original.exe');
  await fs.rename(f.runtime, original);
  try { await fs.symlink(original, f.runtime, 'file'); }
  catch (error) { if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) return t.skip('File symlinks are unavailable.'); throw error; }
  await assert.rejects(f.select(), { code: 'TEST_RUNTIME_INVALID' });
});

test('a linked runtime directory cannot redirect test execution', async t => {
  const f = await fixture(t); await f.writeBundle();
  const directory = path.join(f.root, 'runtime'), original = path.join(f.root, 'original-runtime');
  await fs.rename(directory, original);
  try { await fs.symlink(original, directory, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) return t.skip('Directory links are unavailable.'); throw error; }
  await assert.rejects(f.select(), { code: 'TEST_RUNTIME_INVALID' });
});

test('entrypoints bound default file concurrency while retaining explicit concurrency and timeout options', () => {
  assert.ok(testRunnerOptions([]).includes('--test-concurrency=4'));
  for (const args of [['--test-concurrency=2'], ['--test-concurrency', '1']]) {
    const options = testRunnerOptions([...args, '--test-timeout=9000']);
    assert.equal(options.includes('--test-concurrency=4'), false);
    assert.deepEqual(options.slice(-args.length - 1), [...args, '--test-timeout=9000']);
  }
});
