import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { inflateRawSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { createReleaseArchive, releaseArchiveExtension, windowsPowerShell } from '../scripts/release-archive.mjs';
import { scriptsRoot } from '../shared/paths.mjs';
import { verifyReleaseArchive } from '../scripts/ci-package.mjs';

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'release archive '));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, "package with spaces $ ' [literal]"), destination = path.join(root, 'archive with spaces.' + releaseArchiveExtension());
  await fs.mkdir(source); return { root, source, destination };
}
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

/** Inspect the standard ZIP directory independently of the .NET writer/reader. */
function zipEntries(bytes) {
  let end = -1;
  for (let offset = bytes.length - 22; offset >= Math.max(0, bytes.length - 65557); offset--) {
    if (bytes.readUInt32LE(offset) === 0x06054b50 && offset + 22 + bytes.readUInt16LE(offset + 20) === bytes.length) { end = offset; break; }
  }
  assert.ok(end >= 0, 'ZIP end-of-central-directory must exist.');
  const count = bytes.readUInt16LE(end + 10), entries = [];
  let offset = bytes.readUInt32LE(end + 16);
  for (let index = 0; index < count; index++) {
    assert.equal(bytes.readUInt32LE(offset), 0x02014b50);
    const flags = bytes.readUInt16LE(offset + 8), method = bytes.readUInt16LE(offset + 10);
    const compressedSize = bytes.readUInt32LE(offset + 20), local = bytes.readUInt32LE(offset + 42);
    const length = bytes.readUInt16LE(offset + 28), extra = bytes.readUInt16LE(offset + 30), comment = bytes.readUInt16LE(offset + 32);
    const nameBytes = bytes.subarray(offset + 46, offset + 46 + length);
    const name = new TextDecoder('utf-8', { fatal: true }).decode(nameBytes);
    assert.equal(name.includes('\\') || name.startsWith('/') || name.split('/').includes('..'), false, 'ZIP paths must be portable relative names.');
    assert.equal(bytes.readUInt32LE(local), 0x04034b50);
    assert.deepEqual(bytes.subarray(local + 30, local + 30 + bytes.readUInt16LE(local + 26)), nameBytes);
    if (/[^\x00-\x7f]/.test(name)) {
      assert.ok(flags & 0x0800, 'Non-ASCII ZIP entries must declare UTF-8 in the central directory.');
      assert.ok(bytes.readUInt16LE(local + 6) & 0x0800, 'Non-ASCII ZIP entries must declare UTF-8 in the local header.');
    }
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    const compressed = bytes.subarray(start, start + compressedSize);
    assert.ok(method === 0 || method === 8);
    entries.push({ name, nameBytes, contents: method === 0 ? compressed : inflateRawSync(compressed) });
    offset += 46 + length + extra + comment;
  }
  assert.equal(offset, bytes.readUInt32LE(end + 16) + bytes.readUInt32LE(end + 12));
  return entries;
}

function extract(archive, destination, env = process.env) {
  if (process.platform === 'win32') {
    execFileSync(windowsPowerShell(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; $taskOptions=$env:VIBEDAYS_ARCHIVE_TEST | ConvertFrom-Json; [IO.Compression.ZipFile]::ExtractToDirectory([string]$taskOptions.archive, [string]$taskOptions.destination)"], { env: { ...env, VIBEDAYS_ARCHIVE_TEST: JSON.stringify({ archive, destination }) }, windowsHide: true });
  } else execFileSync('/usr/bin/tar', ['-xzf', archive, '-C', destination]);
}

test('release formats are Windows UTF-8 ZIP and macOS/Linux tar.gz', () => {
  assert.equal(releaseArchiveExtension('win32'), 'zip');
  for (const platform of ['darwin', 'linux']) assert.equal(releaseArchiveExtension(platform), 'tar.gz');
});

test('a real release archive extracts with the standard platform reader, preserving exact bytes and portable paths', async t => {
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
  assert.equal(result.backend, process.platform === 'win32' ? 'dotnet-utf8-zip' : 'system-tar');
  assert.ok(result.bytes > 0);
  const bytes = await fs.readFile(f.destination);
  if (process.platform === 'win32') {
    const entries = zipEntries(bytes);
    for (const [relative, contents] of files) assert.equal(digest(entries.find(entry => entry.name === relative).contents), digest(contents));
  } else {
    assert.deepEqual(bytes.subarray(0, 2), Buffer.from([0x1f, 0x8b]));
    const listing = execFileSync('/usr/bin/tar', ['-tzf', f.destination], { encoding: 'utf8' });
    assert.equal(listing.split(/\r?\n/).filter(Boolean).some(name => name.startsWith('/') || name.includes('..') || name.includes('\\')), false);
  }
  const extracted = path.join(f.root, 'extracted package'); await fs.mkdir(extracted);
  extract(f.destination, extracted);
  for (const [relative, contents] of files) assert.equal(digest(await fs.readFile(path.join(extracted, relative))), digest(contents), relative);
  if (process.platform !== 'win32') assert.ok((await fs.stat(path.join(extracted, 'scripts/launch.sh'))).mode & 0o111);
});

test('an existing archive is never truncated or removed', async t => {
  const f = await fixture(t); await fs.writeFile(f.destination, 'preserve existing archive');
  await assert.rejects(createReleaseArchive(f), { code: 'EEXIST' });
  assert.equal(await fs.readFile(f.destination, 'utf8'), 'preserve existing archive');
});

test('a Windows ZIP has UTF-8 flags and exact Chinese paths with CP1252 parent and standard reader', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t), relative = '目录/文件名.txt', contents = Buffer.from('Synthetic Unicode archive regression.\n');
  await fs.mkdir(path.dirname(path.join(f.source, relative)), { recursive: true }); await fs.writeFile(path.join(f.source, relative), contents);
  const environment = { ...process.env, LANG: 'en_US.CP1252', LC_ALL: 'en_US.CP1252', LC_CTYPE: 'en_US.CP1252' };
  const helper = pathToFileURL(path.join(scriptsRoot, 'scripts', 'release-archive.mjs')).href;
  execFileSync(process.execPath, ['--input-type=module', '-e', `import { createReleaseArchive } from ${JSON.stringify(helper)}; await createReleaseArchive({ source: process.argv[1], destination: process.argv[2] });`, f.source, f.destination], { env: environment, windowsHide: true, timeout: 30000 });
  const entry = zipEntries(await fs.readFile(f.destination)).find(entry => entry.name === relative);
  assert.ok(entry, 'The independent ZIP directory must contain the exact Unicode filename.');
  assert.deepEqual(entry.nameBytes, Buffer.from(relative, 'utf8')); assert.equal(digest(entry.contents), digest(contents));
  const extracted = path.join(f.root, 'extracted under CP1252'); await fs.mkdir(extracted);
  extract(f.destination, extracted, environment);
  assert.equal(digest(await fs.readFile(path.join(extracted, relative))), digest(contents));
});

test('archive output inside the package is rejected before creating a recursive input', async t => {
  const f = await fixture(t), destination = path.join(f.source, 'recursive.' + releaseArchiveExtension());
  await assert.rejects(createReleaseArchive({ ...f, destination }), { code: 'CI_ARCHIVE_PATH' });
  await assert.rejects(fs.access(destination), { code: 'ENOENT' });
});

test('an archiver failure removes only its newly reserved incomplete output', async t => {
  const f = await fixture(t);
  await assert.rejects(createReleaseArchive({ ...f, archiveExecutable: process.execPath }), { code: 'CI_ARCHIVE_FAILED' });
  await assert.rejects(fs.access(f.destination), { code: 'ENOENT' });
  await assert.rejects(createReleaseArchive({ ...f, archiveExecutable: path.join(f.root, 'missing-archiver') }), { code: 'CI_ARCHIVE_FAILED' });
  await assert.rejects(fs.access(f.destination), { code: 'ENOENT' });
  assert.deepEqual(await fs.readdir(f.root), [path.basename(f.source)]);
});

test('an oversized archive leaves neither a final archive nor a temporary copy', async t => {
  const f = await fixture(t); await fs.writeFile(path.join(f.source, 'synthetic.bin'), crypto.randomBytes(256 * 1024));
  await assert.rejects(createReleaseArchive({ ...f, maximumBytes: 32 }), { code: 'CI_ARCHIVE_FAILED' });
  await assert.rejects(fs.access(f.destination), { code: 'ENOENT' });
  assert.deepEqual(await fs.readdir(f.root), [path.basename(f.source)]);
});

test('final Windows/Linux archives reject changed manifest files before running their entrypoint', { skip: process.platform === 'darwin' }, async t => {
  const f = await fixture(t), original = Buffer.from('Reviewed synthetic package file.\n');
  await fs.writeFile(path.join(f.source, 'README.md'), 'Changed after its manifest was recorded.\n');
  await fs.writeFile(path.join(f.source, 'release-manifest.json'), JSON.stringify({ files: [{ path: 'README.md', bytes: original.length, sha256: digest(original) }] }));
  await createReleaseArchive(f);
  await assert.rejects(verifyReleaseArchive(f.destination, { root: f.root }), /Package changed before/);
  assert.deepEqual(await fs.readdir(path.join(f.root, '.local', 'archive-verification')), []);
  await assert.rejects(fs.access(path.join(f.root, '.local', 'package-smoke')), { code: 'ENOENT' });
});
