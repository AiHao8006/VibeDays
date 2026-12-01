import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createGzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { randomUUID } from 'node:crypto';

const fault = (code, message) => Object.assign(new Error(message), { code });

/** Git is already a release prerequisite; use its GNU tar, never Windows bsdtar compression. */
export async function windowsGitTar() {
  let executables = [];
  try {
    executables = execFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'where.exe'), ['git.exe'], { encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 65536 }).trim().split(/\r?\n/).filter(Boolean);
  } catch { /* Standard Git locations below also cover installations outside PATH. */ }
  const candidates = [...executables.flatMap(executable => [
    path.resolve(path.dirname(executable), '..', 'usr', 'bin', 'tar.exe'),
    path.resolve(path.dirname(executable), '..', '..', 'usr', 'bin', 'tar.exe'),
  ]),
  path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'usr', 'bin', 'tar.exe'),
  ...(process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'usr', 'bin', 'tar.exe')] : [])];
  for (const candidate of new Set(candidates)) {
    try {
      if (!(await fs.stat(candidate)).isFile()) continue;
      const version = execFileSync(candidate, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 65536 });
      if (/^tar \(GNU tar\) /m.test(version)) return candidate;
    } catch { /* An unrelated or unavailable Git shim is not an archive backend. */ }
  }
  throw fault('CI_ARCHIVE_TOOL', 'Install Git for Windows with its GNU tar before creating a Windows release archive.');
}

/** Archive only an already prepared package, preserving any existing output. */
export async function createReleaseArchive({ source, destination, tarExecutable = null, maximumBytes = Infinity } = {}) {
  source = path.resolve(source); destination = path.resolve(destination);
  const relative = path.relative(source, destination);
  if (!relative || relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) throw fault('CI_ARCHIVE_PATH', 'Keep the archive outside its source directory.');
  const stat = await fs.lstat(source);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw fault('CI_ARCHIVE_PATH', 'Archive an ordinary prepared package directory.');
  if (!(maximumBytes === Infinity || Number.isSafeInteger(maximumBytes) && maximumBytes > 0)) throw fault('CI_ARCHIVE_LIMIT', 'Select a positive archive size bound.');
  const existing = await fs.lstat(destination).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (existing) throw fault('EEXIST', 'The release archive output already exists.');
  const executable = tarExecutable || (process.platform === 'win32' ? await windowsGitTar() : '/usr/bin/tar');
  const temporary = path.join(path.dirname(destination), '.' + path.basename(destination) + '.' + randomUUID() + '.tmp');
  const output = await fs.open(temporary, 'wx', 0o644);
  let child = null, pumping = null, completed = null, published = false;
  try {
    if (process.platform === 'win32') {
      // Relative member names and cwd avoid MSYS drive-letter/path conversion.
      // Node handles gzip directly; GNU tar has no compression subprocess.
      // MSYS converts Windows filenames using the locale present at process
      // startup; legacy code pages would corrupt non-ASCII PAX path records.
      child = spawn(executable, ['--format=posix', '--pax-option=delete=atime,delete=ctime', '--owner=0', '--group=0', '--numeric-owner', '-cf', '-', '--', '.'], { cwd: source, env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' }, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let errors = '';
      child.stderr.on('data', bytes => { errors = (errors + bytes).slice(-16384); });
      completed = new Promise((resolve, reject) => {
        child.once('error', reject);
        child.stderr.once('error', reject);
        child.once('close', (code, signal) => code === 0 ? resolve() : reject(fault('CI_ARCHIVE_FAILED', `GNU tar exited ${code ?? signal}${errors.trim() ? ': ' + errors.trim() : '.'}`)));
      });
      let compressedBytes = 0;
      const bound = new Transform({ transform(chunk, encoding, callback) {
        compressedBytes += chunk.length;
        callback(compressedBytes > maximumBytes ? fault('CI_ARCHIVE_LIMIT', 'The compressed release archive exceeds its platform storage bound.') : null, chunk);
      } });
      pumping = pipeline(child.stdout, createGzip(), bound, output.createWriteStream());
      await Promise.all([pumping, completed]);
    } else {
      await output.close();
      execFileSync(executable, ['-czf', temporary, '-C', source, '.'], { windowsHide: true, stdio: 'pipe' });
    }
    const bytes = (await fs.stat(temporary)).size;
    if (bytes > maximumBytes) throw fault('CI_ARCHIVE_LIMIT', 'The compressed release archive exceeds its platform storage bound.');
    // A sibling hard link publishes the complete file atomically and fails if
    // another writer created the destination; rename would overwrite that file.
    await fs.link(temporary, destination); published = true;
    await fs.unlink(temporary);
    return { archive: destination, bytes, backend: process.platform === 'win32' ? 'git-gnu-tar+node-gzip' : 'system-tar' };
  } catch (error) {
    child?.kill();
    await Promise.allSettled([pumping, completed].filter(Boolean));
    await output.close().catch(() => {});
    if (published) await fs.rm(destination, { force: true });
    throw fault('CI_ARCHIVE_FAILED', `Release archive creation failed: ${error.message}`);
  } finally { await output.close().catch(() => {}); await fs.rm(temporary, { force: true }); }
}
