import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const fault = (code, message) => Object.assign(new Error(message), { code });

export const releaseArchiveExtension = (platform = process.platform) => platform === 'win32' ? 'zip' : 'tar.gz';
export const windowsPowerShell = () => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

// Paths are JSON data in one environment variable, never interpolated into code.
// Explicit entry names avoid legacy .NET backslash paths. The UTF-8 constructor
// sets ZIP's encoding flag, so extraction does not depend on the system code page.
const windowsZipScript = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$taskOptions = $env:VIBEDAYS_ARCHIVE_OPTIONS | ConvertFrom-Json
$taskRoot = [IO.Path]::GetFullPath([string]$taskOptions.source).TrimEnd([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar)
$taskOutput = [IO.File]::Open([string]$taskOptions.destination, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
$taskZip = [IO.Compression.ZipArchive]::new($taskOutput, [IO.Compression.ZipArchiveMode]::Create, $true, [Text.Encoding]::UTF8)
try {
  $taskPending = [Collections.Generic.Stack[string]]::new()
  $taskPending.Push($taskRoot)
  while ($taskPending.Count -gt 0) {
    foreach ($taskEntry in [IO.Directory]::EnumerateFileSystemEntries($taskPending.Pop())) {
      $taskAttributes = [IO.File]::GetAttributes($taskEntry)
      if (($taskAttributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Release archives cannot contain links or reparse points.' }
      $taskName = $taskEntry.Substring($taskRoot.Length + 1).Replace('\', '/')
      if (($taskAttributes -band [IO.FileAttributes]::Directory) -ne 0) {
        $taskPending.Push($taskEntry)
        $taskZip.CreateEntry($taskName + '/') | Out-Null
      } else {
        [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($taskZip, $taskEntry, $taskName, [IO.Compression.CompressionLevel]::Optimal) | Out-Null
      }
    }
  }
} finally { $taskZip.Dispose(); $taskOutput.Dispose() }
`;

/** Archive only an already prepared package, preserving any existing output. */
export async function createReleaseArchive({ source, destination, archiveExecutable = null, maximumBytes = Infinity } = {}) {
  source = path.resolve(source); destination = path.resolve(destination);
  const relative = path.relative(source, destination);
  if (!relative || relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) throw fault('CI_ARCHIVE_PATH', 'Keep the archive outside its source directory.');
  const stat = await fs.lstat(source);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw fault('CI_ARCHIVE_PATH', 'Archive an ordinary prepared package directory.');
  if (!(maximumBytes === Infinity || Number.isSafeInteger(maximumBytes) && maximumBytes > 0)) throw fault('CI_ARCHIVE_LIMIT', 'Select a positive archive size bound.');
  const existing = await fs.lstat(destination).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (existing) throw fault('EEXIST', 'The release archive output already exists.');
  const executable = archiveExecutable || (process.platform === 'win32' ? windowsPowerShell() : '/usr/bin/tar');
  const temporary = path.join(path.dirname(destination), '.' + path.basename(destination) + '.' + randomUUID() + '.tmp');
  const output = await fs.open(temporary, 'wx', 0o644);
  let child = null, completed = null, published = false;
  try {
    if (process.platform === 'win32') {
      await output.close();
      child = spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', windowsZipScript], { cwd: source, env: { ...process.env, VIBEDAYS_ARCHIVE_OPTIONS: JSON.stringify({ source, destination: temporary }) }, shell: false, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
      let errors = '';
      child.stderr.on('data', bytes => { errors = (errors + bytes).slice(-16384); });
      completed = new Promise((resolve, reject) => {
        child.once('error', reject);
        child.stderr.once('error', reject);
        child.once('close', (code, signal) => code === 0 ? resolve() : reject(fault('CI_ARCHIVE_FAILED', `Windows ZIP helper exited ${code ?? signal}${errors.trim() ? ': ' + errors.trim() : '.'}`)));
      });
      await completed;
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
    return { archive: destination, bytes, backend: process.platform === 'win32' ? 'dotnet-utf8-zip' : 'system-tar' };
  } catch (error) {
    child?.kill();
    await Promise.allSettled([completed].filter(Boolean));
    await output.close().catch(() => {});
    if (published) await fs.rm(destination, { force: true });
    throw fault('CI_ARCHIVE_FAILED', `Release archive creation failed: ${error.message}`);
  } finally { await output.close().catch(() => {}); await fs.rm(temporary, { force: true }); }
}
