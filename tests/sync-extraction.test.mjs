import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { extractTree } from '../core/sync.mjs';
import { scriptsRoot, workspaceRoot, inside } from '../core/common.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(scriptsRoot, '.local', 'extract-test-'));
  t.after(async () => {
    assert.ok(inside(path.join(scriptsRoot, '.local'), root));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { workspaceRoot, scriptsRoot, runtimeRoot: root, dataRoot: path.join(root, 'data') };
}
const objectId = bytes => crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
const result = stdout => ({ code: 0, stdout });

test('an archive larger than 256 MiB is extracted in bounded reads and duplicate blobs are requested once', async t => {
  const config = await fixture(t), size = 14 * 1024 * 1024;
  const content = index => Buffer.alloc(size, 65 + index);
  const objects = Array.from({ length: 20 }, (_, index) => ({ index, object: objectId(content(index)), path: `versions/v${index}/day.json` }));
  const entries = [...objects, { ...objects[0], path: 'versions/duplicate/day.json' }];
  let calls = 0, requested = 0, totalRead = 0, peakRead = 0;
  const git = async (args, options) => {
    if (args[0] === 'ls-tree') return result(Buffer.from(entries.map(entry => `100644 blob ${entry.object} ${size}\t${entry.path}\0`).join('')));
    assert.deepEqual(args, ['cat-file', '--batch']); calls++;
    const responses = options.input.trim().split('\n').map(id => {
      requested++;
      const entry = objects.find(entry => entry.object === id);
      return Buffer.concat([Buffer.from(`${id} blob ${size}\n`), content(entry.index), Buffer.from('\n')]);
    });
    const stdout = Buffer.concat(responses);
    assert.ok(stdout.length <= options.maximumBytes);
    assert.ok(options.maximumBytes < 17 * 1024 * 1024);
    totalRead += stdout.length; peakRead = Math.max(peakRead, stdout.length);
    return result(stdout);
  };
  let validations = 0;
  const root = await extractTree(config, git, config.runtimeRoot, 'a'.repeat(40), async candidate => {
    validations++;
    for (const entry of entries) assert.equal((await fs.stat(path.join(candidate, entry.path))).size, size);
    assert.equal(objectId(await fs.readFile(path.join(candidate, entries.at(-1).path))), objects[0].object);
  });
  assert.equal(validations, 1); assert.equal(requested, objects.length); assert.ok(calls > 1);
  assert.ok(totalRead > 256 * 1024 * 1024); assert.ok(peakRead < 17 * 1024 * 1024);
  assert.equal(path.basename(root), 'a'.repeat(40));
});

test('oversized files, unsafe paths, forged bytes and incomplete frames never become verified revisions', async t => {
  const config = await fixture(t), bytes = Buffer.from('summary'), id = objectId(bytes), revision = 'b'.repeat(40);
  const cases = [
    { line: `100644 blob ${id} ${16 * 1024 * 1024 + 1}\tday.json\0`, code: 'SYNC_TREE_INVALID', calls: 0 },
    { line: `120000 blob ${id} ${bytes.length}\tday.json\0`, code: 'SYNC_TREE_UNSAFE', calls: 0 },
    { line: `100644 blob ${id} ${bytes.length}\t../escape.json\0`, code: 'SYNC_TREE_UNSAFE', calls: 0 },
    { line: `100644 blob ${id} ${bytes.length}\tday.json\0`, body: Buffer.from(`${id} blob ${bytes.length}\nforgery\n`), code: 'SYNC_TREE_INVALID', calls: 1 },
    { line: `100644 blob ${id} ${bytes.length}\tday.json\0`, body: Buffer.from(`${id} blob ${bytes.length}\nsummary`), code: 'SYNC_TREE_INVALID', calls: 1 },
  ];
  for (const value of cases) {
    let calls = 0;
    const git = async args => args[0] === 'ls-tree' ? result(Buffer.from(value.line)) : (calls++, result(value.body));
    await assert.rejects(extractTree(config, git, config.runtimeRoot, revision, () => assert.fail('invalid bytes must not be validated')), { code: value.code });
    assert.equal(calls, value.calls);
    assert.equal(await fs.stat(path.join(config.runtimeRoot, 'sync/revisions', revision)).catch(() => null), null);
    assert.deepEqual(await fs.readdir(path.join(config.runtimeRoot, 'sync/revisions')), []);
  }
});
