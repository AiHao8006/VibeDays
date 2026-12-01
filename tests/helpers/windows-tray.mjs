import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { scriptsRoot } from '../../shared/paths.mjs';

const execute = promisify(execFile);

/** Test-only fallback when a restarted tray has lost its worker/control channel.
 * Never delete the fixture until every recorded native owner has stopped.
 */
export async function stopWindowsTestTrays(installation) {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  const install = await fs.realpath(installation);
  const relative = path.relative(parent, install);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || install !== path.resolve(installation)) throw new Error('Tray cleanup requires an isolated test installation without links.');
  const runtime = path.join(install, '.local');
  if (await fs.realpath(runtime) !== runtime) throw new Error('Tray cleanup cannot follow a runtime link.');
  const leases = [];
  for (const entry of await fs.readdir(runtime, { withFileTypes: true })) {
    const match = /^native-tray-(\d+)\.json$/.exec(entry.name);
    if (!match) continue;
    if (!entry.isFile()) throw new Error('Invalid test tray lease.');
    const lease = JSON.parse(await fs.readFile(path.join(runtime, entry.name), 'utf8'));
    if (!Number.isSafeInteger(lease.pid) || lease.pid <= 0 || lease.pid !== Number(match[1]) || lease.application !== 'vibedays-native-tray' || !Number.isFinite(Date.parse(lease.startedAt))) throw new Error('Invalid test tray identity.');
    leases.push({ pid: lease.pid, startedAt: lease.startedAt });
  }
  if (!leases.length) return [];
  // Use one Process handle for identity verification and termination, so PID
  // reuse cannot redirect cleanup. Paths are data, never PowerShell source.
  const command = `
$ErrorActionPreference = 'Stop'
$fixture = $env:VIBEDAYS_TEST_TRAY_CLEANUP | ConvertFrom-Json
$stopped = @()
foreach ($lease in $fixture.leases) {
  try { $owned = [System.Diagnostics.Process]::GetProcessById([int]$lease.pid) }
  catch [System.ArgumentException] { continue }
  try {
    $null = $owned.Handle
    if ($owned.HasExited) { continue }
    if ($owned.MainModule.FileName -ine $fixture.executable -or $owned.StartTime.ToUniversalTime().Ticks -ne [DateTimeOffset]::Parse($lease.startedAt).UtcDateTime.Ticks) { throw 'Test tray identity changed; no process was stopped.' }
    $owned.Kill()
    if (-not $owned.WaitForExit(5000)) { throw 'Test tray did not stop.' }
    $stopped += [int]$lease.pid
  } finally { $owned.Dispose() }
}
ConvertTo-Json -InputObject @($stopped) -Compress
`;
  const { stdout } = await execute(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', command], {
    windowsHide: true, timeout: 15000, maxBuffer: 8192,
    env: { ...process.env, VIBEDAYS_TEST_TRAY_CLEANUP: JSON.stringify({ executable: path.join(install, 'VibeDays.exe'), leases }) },
  });
  return JSON.parse(stdout);
}
