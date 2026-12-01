import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { scriptsRoot } from '../shared/paths.mjs';
import { buildDesktop } from './build-desktop.mjs';
import { assertDesktopStopped } from '../app/desktop-update-guard.mjs';
import { discoverTests } from './test-discovery.mjs';
import { resolveTestRuntime, testRunnerOptions } from './test-runtime.mjs';

const files = await discoverTests();
if (process.argv.includes('--list')) { process.stdout.write(files.map(file => path.relative(scriptsRoot, file).replaceAll('\\', '/')).join('\n') + '\n'); }
else {
  // Build shared native artifacts once, before concurrent test files can read
  // release inputs. Individual tests must never rewrite the same executable.
  const prebuilt = await fs.readFile(path.join(scriptsRoot, 'desktop', 'prebuilt-manifest.json'), 'utf8').then(JSON.parse).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (prebuilt?.platforms?.[process.platform]) {
    await (await import('./verify-repository-bundle.mjs')).verifyRepositoryBundle();
  } else if (['win32','darwin'].includes(process.platform)) {
    const sourceFiles = process.platform === 'win32'
      ? ['desktop/windows/VibeDays.cs','desktop/windows/TrayIcons.cs','desktop/windows/app.manifest','desktop/assets/tray-light.ico','desktop/assets/tray-dark.ico','scripts/build-desktop.mjs']
      : ['desktop/macos/VibeDays.m','desktop/macos/Info.plist','desktop/assets/tray-template.png','scripts/build-desktop.mjs'];
    const sourceStats = await Promise.all(sourceFiles.map(relative => fs.stat(path.join(scriptsRoot,relative)).catch(error => { if(error.code==='ENOENT')return null;throw error; })));
    if (sourceStats.every(Boolean)) {
      const target = path.join(scriptsRoot,process.platform==='win32'?'VibeDays.exe':'VibeDays.app/Contents/MacOS/VibeDays');
      const binary = await fs.stat(target).catch(error => { if(error.code==='ENOENT')return null;throw error; });
      if (!binary || sourceStats.some(source => source.mtimeMs > binary.mtimeMs)) {
        await assertDesktopStopped({scriptsRoot});
        await buildDesktop();
      }
    }
  }
  const temporary = path.join(scriptsRoot, '.local', 'test-runtime');
  await fs.mkdir(temporary, { recursive: true });
  const child = spawn(await resolveTestRuntime(), [...testRunnerOptions(process.argv.slice(2)), ...files], {
    cwd: scriptsRoot, windowsHide: true, stdio: 'inherit',
    env: { ...process.env, TEMP: temporary, TMP: temporary, TMPDIR: temporary },
  });
  child.on('error', error => { process.stderr.write(error.message + '\n'); process.exitCode = 1; });
  child.on('exit', code => { process.exitCode = code ?? 1; });
}
