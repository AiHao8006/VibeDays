import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fail = message => Object.assign(new Error(message), { code: 'DESKTOP_BUILD_FAILED' });
async function execute(command, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = ''; child.stdout.on('data', bytes => { output += bytes; }); child.stderr.on('data', bytes => { output += bytes; });
    child.once('error', reject); child.once('close', code => code === 0 ? resolve(output) : reject(fail(output.trim() || `Compiler exited ${code}`)));
  });
}
export async function buildDesktop({ root = defaultRoot, platform = process.platform, arch = platform === 'darwin' ? 'universal' : process.arch } = {}) {
  root = path.resolve(root);
  if (platform !== process.platform) throw fail('Build native desktop launchers on the target operating system.');
  if (platform === 'win32') {
    const compiler = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    const executable = path.join(root, 'VibeDays.exe');
    const resources = ['light','dark'].map(theme => '/resource:' + path.join(root,'desktop','assets',`tray-${theme}.ico`) + ',VibeDays.Tray.' + (theme === 'light' ? 'Light' : 'Dark') + '.ico');
    await execute(compiler, ['/nologo','/target:winexe','/optimize+','/debug-','/utf8output','/out:' + executable,'/win32manifest:' + path.join(root,'desktop','windows','app.manifest'),'/reference:System.Windows.Forms.dll','/reference:System.Drawing.dll','/reference:System.Web.Extensions.dll',...resources,path.join(root,'desktop','windows','VibeDays.cs'),path.join(root,'desktop','windows','TrayIcons.cs')], root);
    if (await fs.stat(path.join(root, 'desktop', 'prebuilt-manifest.json')).catch(() => null)) await (await import('./verify-repository-bundle.mjs')).recordNativeBundle({ root, platform, provenance: 'node scripts/build-desktop.mjs' });
    return { platform, arch, executable };
  }
  if (platform === 'darwin') {
    if (!['arm64','x64','universal'].includes(arch)) throw fail('macOS supports arm64, x64 or universal builds.');
    const application = path.join(root,'VibeDays.app'), contents = path.join(application,'Contents');
    await fs.mkdir(path.join(contents,'MacOS'),{recursive:true}); await fs.mkdir(path.join(contents,'Resources'),{recursive:true});
    await fs.copyFile(path.join(root,'desktop','macos','Info.plist'),path.join(contents,'Info.plist'));
    await fs.copyFile(path.join(root,'desktop','assets','tray-template.png'),path.join(contents,'Resources','tray-template.png'));
    const executable = path.join(contents,'MacOS','VibeDays');
    await execute('/usr/bin/xcrun',['clang','-fobjc-arc','-mmacosx-version-min=13.5',...(arch === 'universal' ? ['-arch','arm64','-arch','x86_64'] : ['-arch',arch === 'x64' ? 'x86_64' : 'arm64']),'-framework','Cocoa',path.join(root,'desktop','macos','VibeDays.m'),path.join(root,'desktop','macos','BundledNode.m'),'-o',executable],root);
    await fs.chmod(executable,0o755);
    await execute('/usr/bin/codesign',['--force','--sign','-',application],root);
    if (await fs.stat(path.join(root, 'desktop', 'prebuilt-manifest.json')).catch(() => null)) await (await import('./verify-repository-bundle.mjs')).recordNativeBundle({ root, platform, provenance: `AppKit ${arch} build; ad-hoc signed` });
    return { platform, arch, executable, application };
  }
  throw fail('Desktop launchers support Windows and macOS.');
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2); let arch = process.platform === 'darwin' ? 'universal' : process.arch;
  if (args.length) { if(args.length !== 2 || args[0] !== '--arch' || !['arm64','x64','universal'].includes(args[1])) throw fail('Use --arch arm64, --arch x64 or --arch universal.'); arch=args[1]; }
  process.stdout.write(JSON.stringify(await buildDesktop({arch}),null,2)+'\n');
}
