import fs from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

export const NATIVE_TARGETS = [
  { os: 'windows-latest', platform: 'win32', arch: 'x64' },
  { os: 'macos-26', platform: 'darwin', arch: 'arm64' },
  { os: 'macos-15-intel', platform: 'darwin', arch: 'x64' },
];

/** Path classification is deliberately conservative for shared installation code. */
export function affectedNativeTargets(files) {
  let windows = false, mac = false;
  for (const file of files) {
    if (/^(?:desktop\/windows\/|VibeDays\.exe$)/.test(file)) windows = true;
    else if (/^(?:desktop\/macos\/|VibeDays\.app\/)/.test(file)) mac = true;
    else if (/^(?:desktop\/|runtime\/|shared\/(?:node-archives|paths)\.mjs|app\/|core\/(?:script-version|common|extensions)|scripts\/|\.github\/workflows\/|\.agents\/skills\/|README|docs\/(?:ONBOARDING|AGENT_START|DESKTOP|INSTALLATION_CHOICES|LINUX_UPLOADER))/.test(file)) windows = mac = true;
  }
  return NATIVE_TARGETS.filter(target => target.platform === 'win32' ? windows : mac);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const base = process.env.PR_BASE_SHA, head = process.env.PR_HEAD_SHA;
  if (base && head && ![base, head].every(value => /^[a-f0-9]{40}$/.test(value))) throw new Error('Expected immutable PR commit SHAs.');
  const files = base && head ? execFileSync('git', ['diff', '--name-only', '-z', base, head], { encoding: 'utf8' }).split('\0').filter(Boolean) : [];
  const matrix = affectedNativeTargets(files);
  if (process.env.GITHUB_OUTPUT) await fs.appendFile(process.env.GITHUB_OUTPUT, `matrix=${JSON.stringify({ include: matrix })}\nhas_native=${matrix.length > 0}\n`);
  process.stdout.write(JSON.stringify({ changed_files: files.length, matrix }, null, 2) + '\n');
}
