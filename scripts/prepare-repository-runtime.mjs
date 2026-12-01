import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { scriptsRoot } from '../shared/paths.mjs';
import { NODE_VERSION, NODE_ARCHIVES } from '../shared/node-archives.mjs';

const fail = message => Object.assign(new Error(message), { code: 'REPOSITORY_RUNTIME_INVALID' });
async function hash(file) {
  const digest = crypto.createHash('sha256');
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
}
async function ordinary(root, target) {
  const relative = path.relative(root, target);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw fail('Runtime files must stay inside the scripts checkout.');
  let current = root;
  for (const part of relative.split(path.sep)) {
    if (part) current = path.join(current, part);
    const item = await fs.lstat(current).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (item?.isSymbolicLink()) throw fail('Runtime preparation does not follow links.');
  }
}
async function copyVerified(source, target, root) {
  await ordinary(root, target);
  const existing = await fs.stat(target).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (existing) {
    if (!existing.isFile() || await hash(source) !== await hash(target)) throw fail('Preserve the existing runtime file before replacing it: ' + path.relative(root, target));
    return;
  }
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.copyFile(source, target, fs.constants.COPYFILE_EXCL);
}
async function archiveFor(root, entry) {
  const directory = path.join(root, '.local', 'node-runtime'); await ordinary(root, directory); await fs.mkdir(directory, { recursive: true });
  const file = path.join(directory, entry.file); await ordinary(root, file);
  if (await fs.stat(file).catch(() => null)) {
    if (await hash(file) !== entry.sha256) throw fail('Cached Node archive does not match its pinned official hash.');
    return file;
  }
  const temporary = file + '.' + crypto.randomUUID() + '.download';
  try {
    const response = await fetch(`https://nodejs.org/dist/v${NODE_VERSION}/${entry.file}`, { signal: AbortSignal.timeout(180000), redirect: 'error' });
    if (!response.ok) throw fail('The official Node archive could not be downloaded.');
    let size = 0;
    const bound = new Transform({ transform(bytes, encoding, callback) { size += bytes.length; callback(size > 128 * 1024 * 1024 ? fail('Node archive exceeds the download bound.') : null, bytes); } });
    await pipeline(Readable.fromWeb(response.body), bound, createWriteStream(temporary, { flags: 'wx' }));
    if (await hash(temporary) !== entry.sha256) throw fail('Downloaded Node archive does not match its pinned official hash.');
    await fs.rename(temporary, file); return file;
  } finally { await fs.rm(temporary, { force: true }); }
}
async function extract(archive, directory, entry) {
  const tar = process.platform === 'win32' ? path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'tar.exe') : '/usr/bin/tar';
  await new Promise((resolve, reject) => {
    const child = spawn(tar, ['-xf', archive, '-C', directory, entry.member, entry.license], { windowsHide: true, shell: false, stdio: ['ignore', 'ignore', 'pipe'] });
    child.once('error', reject); child.once('exit', code => code === 0 ? resolve() : reject(fail('Official Node archive extraction failed.')));
  });
}

/** Prepare repository-owned runtime files only; never copy a local installation. */
export async function prepareRepositoryRuntime({ root = scriptsRoot } = {}) {
  root = path.resolve(root);
  const files = [], runtime = path.join(root, 'runtime'); await ordinary(root, runtime);
  const temporaryRoot = path.join(root, '.local', 'repository-runtime'); await ordinary(root, temporaryRoot); await fs.mkdir(temporaryRoot, { recursive: true });
  const selectedArchives = structuredClone(NODE_ARCHIVES);
  for (const [target, entry] of Object.entries(selectedArchives)) {
    const archive = await archiveFor(root, entry);
    if (target === 'win32-x64') {
      const temporary = await fs.mkdtemp(path.join(temporaryRoot, 'extract-'));
      try {
        await extract(archive, temporary, entry);
        for (const [member, relative] of [[entry.member, 'runtime/node.exe'], [entry.license, 'runtime/LICENSE']]) await copyVerified(path.join(temporary, member), path.join(root, relative), root);
      } finally { await fs.rm(temporary, { recursive: true, force: true }); }
    } else {
      const relative = 'runtime/archives/' + entry.file;
      await copyVerified(archive, path.join(root, relative), root);
      const temporary = await fs.mkdtemp(path.join(temporaryRoot, 'extract-'));
      try {
        await extract(archive, temporary, entry);
        const describe = async (file, relative) => { const bytes = (await fs.stat(file)).size; return { ...(relative ? {path:relative} : {}), bytes, sha256: await hash(file) }; };
        entry.archive_file = await describe(archive, relative);
        entry.binary = await describe(path.join(temporary, entry.member));
        entry.license_file = await describe(path.join(temporary, entry.license));
        const licensePath = 'runtime/LICENSE-' + target;
        await copyVerified(path.join(temporary, entry.license), path.join(root, licensePath), root);
        files.push(await describe(path.join(root, relative), relative), await describe(path.join(root, licensePath), licensePath));
      } finally { await fs.rm(temporary, {recursive:true, force:true}); }
    }
  }
  for (const relative of ['runtime/node.exe', 'runtime/LICENSE']) {
    const file = path.join(root, relative); await ordinary(root, file); const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size >= 100 * 1024 * 1024) throw fail('A runtime file exceeds the ordinary GitHub file limit.');
    files.push({ path: relative, bytes: stat.size, sha256: await hash(file) });
  }
  const manifest = { schema_version: 1, node_version: NODE_VERSION, platforms: Object.keys(selectedArchives), archives: selectedArchives, files };
  await fs.writeFile(path.join(runtime, 'bundle-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return { node_version: NODE_VERSION, files: files.length, bytes: files.reduce((sum, file) => sum + file.bytes, 0) };
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try { process.stdout.write(JSON.stringify(await prepareRepositoryRuntime(), null, 2) + '\n'); }
  catch (error) { process.stderr.write(`${error.code || 'REPOSITORY_RUNTIME_FAILED'}: ${error.message}\n`); process.exitCode = 1; }
}
