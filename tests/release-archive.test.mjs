import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { createReleaseArchive } from '../scripts/release-archive.mjs';
import { scriptsRoot } from '../shared/paths.mjs';

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'release archive '));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'package with spaces'), destination = path.join(root, 'archive with spaces.tar.gz');
  await fs.mkdir(source); return { root, source, destination };
}
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function paxPayloads(bytes) {
  const payloads = [];
  for (let offset = 0; offset + 512 <= bytes.length;) {
    const header = bytes.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    const size = parseInt(header.subarray(124, 136).toString('ascii').replaceAll('\0', '').trim(), 8) || 0;
    if (header[156] === 0x78 || header[156] === 0x67) payloads.push(bytes.subarray(offset + 512, offset + 512 + size));
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return Buffer.concat(payloads);
}

test('a real release archive extracts with standard platform tar, preserving exact bytes and portable paths', async t => {
  const f = await fixture(t);
  const files = new Map([
    ['README.md', Buffer.from('Synthetic archive interoperability check.\n')],
    ['目录/space name.txt', Buffer.from('Synthetic Unicode filename and contents: 中文.\n')],
    ['nested/binary.bin', crypto.randomBytes(1024 * 1024)],
    ['scripts/launch.sh', Buffer.from('#!/bin/sh\nexit 0\n')],
  ]);
  for (const [relative, bytes] of files) {
    const file = path.join(f.source, relative); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, bytes);
  }
  await fs.chmod(path.join(f.source, 'scripts/launch.sh'), 0o755);
  const result = await createReleaseArchive(f);
  assert.equal(result.backend, process.platform === 'win32' ? 'git-gnu-tar+node-gzip' : 'system-tar');
  assert.ok(result.bytes > 0);
  assert.deepEqual((await fs.readFile(f.destination)).subarray(0, 2), Buffer.from([0x1f, 0x8b]));
  const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : '/usr/bin/tar';
  const listing = execFileSync(tar, ['-tzf', f.destination], { encoding: 'utf8', windowsHide: true });
  assert.equal(listing.split(/\r?\n/).filter(Boolean).some(name => name.startsWith('/') || name.includes('..') || name.includes('\\')), false);
  const extracted = path.join(f.root, 'extracted package'); await fs.mkdir(extracted);
  execFileSync(tar, ['-xzf', f.destination, '-C', extracted], { windowsHide: true });
  for (const [relative, bytes] of files) assert.equal(digest(await fs.readFile(path.join(extracted, relative))), digest(bytes), relative);
  if (process.platform !== 'win32') assert.ok((await fs.stat(path.join(extracted, 'scripts/launch.sh'))).mode & 0o111);
});

test('an existing archive is never truncated or removed', async t => {
  const f = await fixture(t); await fs.writeFile(f.destination, 'preserve existing archive');
  await assert.rejects(createReleaseArchive(f), { code: 'EEXIST' });
  assert.equal(await fs.readFile(f.destination, 'utf8'), 'preserve existing archive');
});

test('a Windows archive has exact UTF-8 PAX paths even when its parent and reader use CP1252', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t), relative = '目录/文件名.txt', contents = Buffer.from('Synthetic Unicode archive regression.\n');
  await fs.mkdir(path.dirname(path.join(f.source, relative)), { recursive: true });
  await fs.writeFile(path.join(f.source, relative), contents);
  const environment = { ...process.env, LANG: 'en_US.CP1252', LC_ALL: 'en_US.CP1252', LC_CTYPE: 'en_US.CP1252' };
  const helper = pathToFileURL(path.join(scriptsRoot, 'scripts', 'release-archive.mjs')).href;
  execFileSync(process.execPath, ['--input-type=module', '-e', `import { createReleaseArchive } from ${JSON.stringify(helper)}; await createReleaseArchive({ source: process.argv[1], destination: process.argv[2] });`, f.source, f.destination], { env: environment, windowsHide: true, timeout: 30000 });
  const headers = paxPayloads(gunzipSync(await fs.readFile(f.destination)));
  assert.ok(headers.includes(Buffer.from(`path=./${relative}\n`, 'utf8')), 'The producer must store the exact Unicode filename as UTF-8 PAX bytes.');
  assert.equal(headers.includes(0x18), false, 'A legacy locale must not inject Cygwin filename escape bytes.');
  const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  execFileSync(tar, ['-tzf', f.destination], { env: environment, windowsHide: true });
  const extracted = path.join(f.root, 'extracted under CP1252'); await fs.mkdir(extracted);
  execFileSync(tar, ['-xzf', f.destination, '-C', extracted], { env: environment, windowsHide: true });
  assert.equal(digest(await fs.readFile(path.join(extracted, relative))), digest(contents));
});

test('archive output inside the package is rejected before creating a recursive input', async t => {
  const f = await fixture(t), destination = path.join(f.source, 'recursive.tar.gz');
  await assert.rejects(createReleaseArchive({ ...f, destination }), { code: 'CI_ARCHIVE_PATH' });
  await assert.rejects(fs.access(destination), { code: 'ENOENT' });
});

test('an archiver failure removes only its newly reserved incomplete output', async t => {
  const f = await fixture(t);
  await assert.rejects(createReleaseArchive({ ...f, tarExecutable: process.execPath }), { code: 'CI_ARCHIVE_FAILED' });
  await assert.rejects(fs.access(f.destination), { code: 'ENOENT' });
  await assert.rejects(createReleaseArchive({ ...f, tarExecutable: path.join(f.root, 'missing-archiver') }), { code: 'CI_ARCHIVE_FAILED' });
  await assert.rejects(fs.access(f.destination), { code: 'ENOENT' });
  assert.deepEqual(await fs.readdir(f.root), ['package with spaces']);
});

test('an oversized archive leaves neither a final archive nor a temporary copy', async t => {
  const f = await fixture(t); await fs.writeFile(path.join(f.source, 'synthetic.bin'), crypto.randomBytes(256 * 1024));
  await assert.rejects(createReleaseArchive({ ...f, maximumBytes: 32 }), { code: 'CI_ARCHIVE_FAILED' });
  await assert.rejects(fs.access(f.destination), { code: 'ENOENT' });
  assert.deepEqual(await fs.readdir(f.root), ['package with spaces']);
});
