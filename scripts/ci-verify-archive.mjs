import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { scriptsRoot } from '../shared/paths.mjs';
import { releaseIdentity } from './ci-package.mjs';
import { smokeDesktopPackage } from './smoke-desktop-package.mjs';

const identity = releaseIdentity(process.env.RELEASE_CANDIDATE, process.env.RELEASE_VERSION, process.env.GITHUB_REPOSITORY);
if (process.platform !== 'darwin' || process.arch !== 'x64') throw new Error('The final universal archive is independently verified on Intel macOS.');
const directory = path.join(scriptsRoot, '.local', 'mac-release-assets');
const archive = path.join(directory, `vibedays-${identity.tag}-macos-universal.tar.gz`);
const entries = execFileSync('/usr/bin/tar', ['-tzf', archive], { encoding: 'utf8' }).trim().split('\n');
if (entries.some(entry => entry.startsWith('/') || entry.includes('\\') || entry.replace(/^\.\//, '').split('/').includes('..'))) throw new Error('The release archive contains unsafe paths.');
const kinds = execFileSync('/usr/bin/tar', ['-tvzf', archive], { encoding: 'utf8' }).trim().split('\n');
if (kinds.some(entry => !['-', 'd'].includes(entry[0]))) throw new Error('The release archive contains links or special files.');
const output = path.join(scriptsRoot, '.local', 'verify-final-mac-archive');
await fs.mkdir(output); // A fresh destination; never reuse an installation.
execFileSync('/usr/bin/tar', ['-xzf', archive, '-C', output]);
const manifest = JSON.parse(await fs.readFile(path.join(output, 'release-manifest.json'), 'utf8'));
if (manifest.release?.candidate !== identity.candidate || manifest.release?.version !== identity.version || manifest.release?.repository !== identity.repository) throw new Error('Downloaded archive is for a different release candidate.');
const smoke = await smokeDesktopPackage({ packageRoot: output });
const report = { candidate: identity.candidate, version: identity.version, platform: process.platform, arch: process.arch, package_arch: 'universal', smoke, archive_sha256: crypto.createHash('sha256').update(await fs.readFile(archive)).digest('hex'), exact_downloaded_archive: true };
await fs.writeFile(path.join(directory, 'verification-darwin-x64.json'), JSON.stringify(report, null, 2) + '\n');
process.stdout.write(JSON.stringify(report, null, 2) + '\n');
