import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { scriptsRoot } from '../shared/paths.mjs';
import { preparePublicRelease, assertDocumentClosure } from './release-prepare.mjs';
import { packageDesktop } from './package-desktop.mjs';
import { smokeDesktopPackage } from './smoke-desktop-package.mjs';
import { createReleaseArchive, releaseArchiveExtension, windowsPowerShell } from './release-archive.mjs';

const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const fail = message => Object.assign(new Error(message), { code: 'CI_PACKAGE_INVALID' });
// The sum is 260 MiB; the release controller reserves 300 MiB including reports.
export const RELEASE_ARCHIVE_LIMITS = Object.freeze({ win32: 80 * 1024 * 1024, darwin: 145 * 1024 * 1024, linux: 35 * 1024 * 1024 });
export function releaseIdentity(candidate, version, repository) {
  if (!/^[a-f0-9]{40}$/.test(candidate || '') || !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version || '') || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository || '')) throw fail('Expected full candidate SHA, stable semantic version and owner/repository.');
  return { candidate, version, tag: 'v' + version, repository, url: 'https://github.com/' + repository };
}

async function readVerifiedPackage(packageRoot) {
  const manifest = JSON.parse(await fs.readFile(path.join(packageRoot, 'release-manifest.json'), 'utf8'));
  const files = new Map();
  for (const entry of manifest.files) {
    if (entry.path.includes('\\') || entry.path.split('/').some(part => ['', '.', '..', '.git', '.local'].includes(part)) || files.has(entry.path)) throw fail('Unsafe package path.');
    const bytes = await fs.readFile(path.join(packageRoot, ...entry.path.split('/')));
    if (bytes.length !== entry.bytes || sha(bytes) !== entry.sha256) throw fail('Package changed before finalization: ' + entry.path);
    files.set(entry.path, { bytes });
  }
  return { manifest, files };
}

/** Pure preparation remains unpublished; only this release-build step restores final user instructions. */
export async function finalizePackage(packageRoot, identity, root = scriptsRoot) {
  const file = path.join(packageRoot, 'release-manifest.json');
  const { manifest, files } = await readVerifiedPackage(packageRoot);
  for (const relative of ['README.md', 'README.zh-CN.md', 'docs/ONBOARDING.md']) {
    let bytes = await fs.readFile(path.join(root, relative));
    if (relative.startsWith('README')) {
      const zh = relative.includes('zh-CN');
      const status = zh ? `稳定版 ${identity.tag}。版本源代码与安装包：[VibeDays](${identity.url}/releases/tag/${identity.tag})。普通用户跟踪 stable，开发者使用 main。` : `Stable release ${identity.tag}. Source and installation packages: [VibeDays](${identity.url}/releases/tag/${identity.tag}). Users follow stable; developers use main.`;
      bytes = Buffer.from(bytes.toString('utf8').replace(/<!-- distribution:start -->[\s\S]*?<!-- distribution:end -->/, `<!-- distribution:start -->\n${status}\n<!-- distribution:end -->`));
    }
    files.set(relative, { bytes });
    const entry = manifest.files.find(entry => entry.path === relative);
    Object.assign(entry, { bytes: bytes.length, sha256: sha(bytes), generated: true });
    await fs.writeFile(path.join(packageRoot, relative), bytes);
  }
  assertDocumentClosure(files);
  manifest.release = { ...identity, workflow_run: process.env.GITHUB_RUN_ID || null, validation: 'Candidate package; publication occurs only after all platform checks pass.' };
  manifest.publication_status = 'release_candidate';
  manifest.bounds.actual_total_bytes = manifest.files.reduce((sum, entry) => sum + entry.bytes, 0);
  await fs.writeFile(file, JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

async function smokeLinuxPackage(output) {
  const home = path.join(output, '.local', 'synthetic-home'); await fs.mkdir(home, { recursive: true });
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), LANG: 'C.UTF-8' };
  const status = JSON.parse(execFileSync(process.execPath, ['cli.mjs', 'collector', 'status'], { cwd: output, env, encoding: 'utf8', timeout: 30000 }));
  assert.ok(status && typeof status === 'object');
  await fs.rm(path.join(output, '.local'), { recursive: true, force: true });
  return { passed: true, platform: 'linux', collector_status: true, model_calls: false, uploads: false };
}

/** Re-exercise the exact final Windows/Linux archive, never an existing installation. */
export async function verifyReleaseArchive(archive, { root = scriptsRoot, platform = process.platform } = {}) {
  if (!['win32', 'linux'].includes(platform)) throw fail('Verify macOS final archives on their target architecture.');
  const parent = path.join(root, '.local', 'archive-verification'); await fs.mkdir(parent, { recursive: true });
  const directory = await fs.mkdtemp(path.join(parent, 'isolated-')), extracted = path.join(directory, 'package');
  try {
    if (platform === 'win32') {
      execFileSync(windowsPowerShell(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; $taskOptions=$env:VIBEDAYS_ARCHIVE_TEST | ConvertFrom-Json; [IO.Compression.ZipFile]::ExtractToDirectory([string]$taskOptions.archive, [string]$taskOptions.destination)"], { env: { ...process.env, VIBEDAYS_ARCHIVE_TEST: JSON.stringify({ archive: path.resolve(archive), destination: extracted }) }, windowsHide: true });
    } else {
      await fs.mkdir(extracted);
      execFileSync('/usr/bin/tar', ['-xzf', path.resolve(archive), '-C', extracted]);
    }
    const { manifest } = await readVerifiedPackage(extracted);
    const smoke = platform === 'win32' ? await smokeDesktopPackage({ packageRoot: extracted, root }) : await smokeLinuxPackage(extracted);
    return { smoke, archive_verification: { extracted: true, manifest_hashes: true, verified_files: manifest.files.length } };
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
}

export async function createCiPackage({ output, platform = process.platform, arch = process.arch, identity = null, root = scriptsRoot } = {}) {
  output = path.resolve(output);
  const result = platform === 'linux'
    ? await preparePublicRelease({ output, platform, publicUrl: identity?.url || null }, { scriptsRoot: root, workspaceRoot: path.dirname(root) })
    : await packageDesktop({ output, platform, arch, publicUrl: identity?.url || null }, { scriptsRoot: root, workspaceRoot: path.dirname(root) });
  if (identity) await finalizePackage(output, identity, root);
  if (platform !== 'linux') return { result, smoke: await smokeDesktopPackage({ packageRoot: output, root }) };
  return { result, smoke: await smokeLinuxPackage(output) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const platform = process.platform, arch = platform === 'darwin' ? 'universal' : process.arch;
  const label = platform === 'darwin' ? 'macos-universal' : platform === 'win32' ? 'windows-x64' : 'linux-uploader';
  const identity = process.env.RELEASE_CANDIDATE ? releaseIdentity(process.env.RELEASE_CANDIDATE, process.env.RELEASE_VERSION, process.env.GITHUB_REPOSITORY) : null;
  const directory = path.join(scriptsRoot, '.local', 'distributions'), name = `vibedays-${identity?.tag || 'check'}-${label}`;
  await fs.mkdir(directory, { recursive: true });
  const output = path.join(directory, name);
  const result = await createCiPackage({ output, arch, identity });
  const evidence = { candidate: identity?.candidate || null, version: identity?.version || null, platform, arch: process.arch, package_arch: arch, smoke: result.smoke };
  if (process.argv.includes('--archive')) {
    const archive = path.join(directory, name + '.' + releaseArchiveExtension(platform));
    const archived = await createReleaseArchive({ source: output, destination: archive, maximumBytes: RELEASE_ARCHIVE_LIMITS[platform] });
    evidence.archive_backend = archived.backend;
    evidence.archive_sha256 = sha(await fs.readFile(archive));
    if (platform === 'win32' || platform === 'linux') Object.assign(evidence, await verifyReleaseArchive(archive));
  }
  await fs.writeFile(path.join(directory, name + '.verification.json'), JSON.stringify(evidence, null, 2) + '\n');
  process.stdout.write(JSON.stringify(evidence, null, 2) + '\n');
}
