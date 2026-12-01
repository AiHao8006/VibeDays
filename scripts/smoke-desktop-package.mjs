import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { NODE_VERSION } from './package-desktop.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const inside = (root, target) => { const relative = path.relative(root, target); return relative === '' || relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative); };
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const fault = message => Object.assign(new Error(message), { code: 'DESKTOP_PACKAGE_SMOKE_FAILED' });

async function ordinary(root, target) {
  if (!inside(root, target)) throw fault('Smoke-test paths must stay inside the selected project.');
  let current = root;
  for (const part of ['', ...path.relative(root, target).split(path.sep).filter(Boolean)]) {
    if (part) current = path.join(current, part);
    const stat = await fs.lstat(current).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (stat?.isSymbolicLink()) throw fault('Smoke tests do not follow directory or file links.');
    if (!stat) break;
  }
}

function execute(executable, args, { cwd, env, timeout = 45000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', bytes => { output = (output + bytes).slice(-16384); });
    const timer = setTimeout(() => { child.kill(); reject(fault('Isolated packaged application timed out; its private fixture was preserved.')); }, timeout);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, output }); });
  });
}

async function unusedPort() {
  const probe = net.createServer();
  await new Promise((resolve, reject) => { probe.once('error', reject); probe.listen(0, '127.0.0.1', resolve); });
  const port = probe.address().port;
  await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  return port;
}

async function snapshot(root) {
  const entries = [];
  async function visit(directory) {
    for (const name of (await fs.readdir(directory)).sort()) {
      const file = path.join(directory, name), stat = await fs.lstat(file), relative = path.relative(root, file).split(path.sep).join('/');
      if (stat.isSymbolicLink()) throw fault('Synthetic data unexpectedly acquired a link.');
      if (stat.isDirectory()) { entries.push([relative + '/', null]); await visit(file); }
      else if (stat.isFile()) entries.push([relative, sha(await fs.readFile(file))]);
      else throw fault('Synthetic data unexpectedly acquired a special file.');
    }
  }
  await visit(root); return entries;
}

/** Execute a final platform package without copying any installation's private state. */
export async function smokeDesktopPackage({ packageRoot, root = projectRoot } = {}) {
  if (!['win32', 'darwin'].includes(process.platform)) throw fault('Run the package smoke test on its Windows or macOS target.');
  if (typeof packageRoot !== 'string' || !packageRoot) throw fault('Provide --package <final-platform-package-directory>.');
  root = path.resolve(root); packageRoot = path.resolve(packageRoot);
  await ordinary(path.dirname(root), packageRoot);
  const manifest = JSON.parse(await fs.readFile(path.join(packageRoot, 'release-manifest.json'), 'utf8'));
  const runtime = manifest.runtime;
  assert.equal(manifest.platform, process.platform, 'Use the package built for this operating system.');
  assert.equal(runtime?.platform, process.platform); assert.ok([process.arch,'universal'].includes(runtime?.arch)); assert.equal(runtime?.version, NODE_VERSION);
  const compressed = runtime?.format === 'official-archives';
  const binary = compressed ? runtime.binary.replaceAll('ARCH',process.arch) : process.platform === 'win32' ? 'runtime/node.exe' : 'VibeDays.app/Contents/Resources/runtime/node';
  assert.equal(compressed ? runtime.binary.replaceAll('ARCH',process.arch) : runtime.binary, binary);
  assert.ok(Array.isArray(manifest.files) && manifest.files.length, 'The final package must have a file manifest.');

  const parent = path.join(root, '.local', 'package-smoke'); await ordinary(root, parent); await fs.mkdir(parent, { recursive: true });
  const directory = await fs.mkdtemp(path.join(parent, 'isolated-'));
  const install = path.join(directory, 'VibeDaysScripts'), data = path.join(directory, 'VibeDaysData'), local = path.join(install, '.local');
  try {
    // Copy only reviewed, hash-verified public files. Never copy .local, a Git
    // checkout, diary packets, external state or an existing installation config.
    const seen = new Set();
    for (const entry of manifest.files) {
      const relative = entry.path;
      if (typeof relative !== 'string' || !relative || relative.includes('\\') || relative.split('/').some(part => ['', '.', '..', '.local', '.git', '.runtime', 'sources', 'integrated'].includes(part)) || seen.has(relative)) throw fault('The package manifest contains a private or invalid path.');
      seen.add(relative);
      const source = path.join(packageRoot, ...relative.split('/')), target = path.join(install, ...relative.split('/'));
      await ordinary(packageRoot, source); await ordinary(directory, target);
      const info = await fs.lstat(source);
      if (!info.isFile() || info.size !== entry.bytes) throw fault('A packaged public file changed after packaging.');
      const bytes = await fs.readFile(source);
      if (sha(bytes) !== entry.sha256) throw fault('A packaged public file failed its manifest hash.');
      await fs.mkdir(path.dirname(target), { recursive: true }); await fs.writeFile(target, bytes, { mode: entry.mode ?? info.mode & 0o777 });
      if (process.platform === 'darwin') await fs.chmod(target, entry.mode ?? info.mode & 0o777);
    }
    assert.ok(compressed ? seen.has('runtime/bundle-manifest.json') : seen.has(binary));
    const requests = path.join(local, 'desktop-requests'), home = path.join(local, 'synthetic-home');
    await fs.mkdir(requests, { recursive: true }); await fs.mkdir(home, { recursive: true }); await fs.mkdir(data);
    await fs.writeFile(path.join(data, 'SYNTHETIC-SMOKE.txt'), 'Synthetic package smoke test. No diary, model call or upload is authorized.\n');
    const before = await snapshot(data), port = await unusedPort(), sourceId = 'codex-package-smoke';
    await fs.writeFile(path.join(local, 'config.json'), JSON.stringify({ sourceId, sourceKind: 'codex', writerId: crypto.randomUUID(), dataDirectory: 'VibeDaysData', port, syncIntervalMs: 0, dataRemote: null, codexHome: home, codexExe: path.join(home, 'model-execution-is-disabled'), uiLanguage: 'en' }));
    await fs.writeFile(path.join(local, 'desktop-settings.json'), JSON.stringify({ schemaVersion: 1, processing: null, autoSyncOnOpen: true }));
    const id = crypto.randomUUID(), responseFile = path.join(requests, id + '.response.json'), requestFile = path.join(requests, id + '.request.json');
    await fs.writeFile(requestFile, JSON.stringify({ version: 1, controller: path.join(install, 'app', 'desktop-controller.mjs'), runtimeRoot: local, sourceId, openBrowser: false, responseFile }));
    // No real home, model credentials, Git authentication or configured model
    // variables are inherited. The launcher must select its bundled Node.
    const environment = { HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), PATH: process.platform === 'win32' ? [process.env.SystemRoot || 'C:\\Windows', path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')].join(path.delimiter) : '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', TMPDIR: path.join(local, 'tmp'), TMP: path.join(local, 'tmp'), TEMP: path.join(local, 'tmp') };
    if (process.platform === 'win32') { environment.SystemRoot = process.env.SystemRoot || 'C:\\Windows'; environment.WINDIR = environment.SystemRoot; }
    await fs.mkdir(environment.TMPDIR, { recursive: true });
    const node = path.join(install, ...binary.split('/'));

    const native = process.platform === 'win32' ? path.join(install, 'VibeDays.exe') : path.join(install, 'VibeDays.app', 'Contents', 'MacOS', 'VibeDays');
    if (process.platform === 'darwin') {
      const verify = await execute('/usr/bin/codesign', ['--verify', '--strict', path.join(install, 'VibeDays.app')], { cwd: install, env: environment, timeout: 10000 });
      assert.equal(verify.code, 0, verify.output);
    }
    const result = await execute(native, ['--self-test', '--request', requestFile], { cwd: install, env: environment });
    assert.equal(result.code, 0, result.output);
    const version = await execute(node, ['--version'], { cwd: install, env: environment, timeout: 10000 });
    assert.equal(version.code, 0, version.output); assert.equal(version.output.trim(), 'v' + NODE_VERSION);
    const receipt = JSON.parse(await fs.readFile(responseFile, 'utf8'));
    assert.equal(receipt.ready, true, JSON.stringify(receipt)); assert.equal(receipt.browser_requested, false);
    assert.equal(receipt.node_version, 'v' + NODE_VERSION);
    const report = JSON.parse(await fs.readFile(path.join(local, 'native-self-test.json'), 'utf8'));
    assert.equal(report.visibleWindows, 0); assert.equal(report.shutdownAttempts, 1); assert.equal(report.workerExitCode, 0);
    for (const name of ['desktop.lock', 'desktop-owner.json', 'server.lock']) await assert.rejects(fs.access(path.join(local, name)), { code: 'ENOENT' });
    assert.equal((await fs.readdir(local)).some(name => /^native-tray-\d+\.json$/.test(name)), false);
    await assert.rejects(fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2000) }));
    const rebound = net.createServer();
    await new Promise((resolve, reject) => { rebound.once('error', reject); rebound.listen(port, '127.0.0.1', resolve); });
    await new Promise((resolve, reject) => rebound.close(error => error ? reject(error) : resolve()));
    assert.deepEqual(await snapshot(data), before, 'The synthetic Data directory must remain byte-for-byte unchanged.');
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(local, 'desktop-settings.json'), 'utf8')), { schemaVersion: 1, processing: null, autoSyncOnOpen: true });
    if(compressed) {
      // An unconfigured installation must also start with no system Node or identity.
      const configFile=path.join(local,'config.json');await fs.rename(configFile,configFile+'.synthetic-backup');
      const freshId=crypto.randomUUID(),freshRequest=path.join(requests,freshId+'.request.json'),freshResponse=path.join(requests,freshId+'.response.json');
      await fs.writeFile(freshRequest,JSON.stringify({version:1,controller:path.join(install,'app','desktop-controller.mjs'),runtimeRoot:local,openBrowser:false,responseFile:freshResponse}));
      try {
        const fresh=await execute(native,['--self-test','--request',freshRequest],{cwd:install,env:environment});assert.equal(fresh.code,0,fresh.output);
        const ready=JSON.parse(await fs.readFile(freshResponse,'utf8'));assert.equal(ready.ready,true);assert.equal(ready.node_version,'v'+NODE_VERSION);assert.equal(ready.browser_requested,false);
        await assert.rejects(fs.access(configFile),{code:'ENOENT'});
      } finally { await fs.rename(configFile+'.synthetic-backup',configFile); }
      const abandoned=path.join(local,'bundled-node','extract-interrupted');await fs.mkdir(abandoned);await fs.writeFile(path.join(abandoned,'partial'),'synthetic interrupted extraction');
      const repeated=await execute(native,['--self-test','--request',requestFile],{cwd:install,env:environment});assert.equal(repeated.code,0,repeated.output);
      assert.equal(JSON.parse(await fs.readFile(responseFile,'utf8')).node_version,'v'+NODE_VERSION);
      await assert.rejects(fetch(`http://127.0.0.1:${port}/api/health`,{signal:AbortSignal.timeout(2000)}));
      assert.deepEqual(await snapshot(data),before);
      // Corrupt cached bytes must fail closed rather than falling back to system Node.
      const handle=await fs.open(node,'r+');const byte=Buffer.alloc(1);await handle.read(byte,0,1,0);await handle.write(Buffer.from([byte[0]^1]),0,1,0);await handle.close();
      try { assert.equal((await execute(native,['--self-test','--request',requestFile],{cwd:install,env:environment})).code,1); }
      finally { const restored=await fs.open(node,'r+');await restored.write(byte,0,1,0);await restored.close(); }
      await fs.rm(path.join(local,'native-self-test.json'));await fs.rm(responseFile);
      const opened=await execute('/usr/bin/open',['-n','-W',path.join(install,'VibeDays.app'),'--args','--self-test','--request',requestFile],{cwd:install,env:environment});assert.equal(opened.code,0,opened.output);
      assert.equal(JSON.parse(await fs.readFile(path.join(local,'native-self-test.json'),'utf8')).workerExitCode,0);
      assert.equal(JSON.parse(await fs.readFile(responseFile,'utf8')).node_version,'v'+NODE_VERSION);
      const cache=path.join(local,'bundled-node'),saved=cache+'.saved';await fs.rename(cache,saved);await fs.symlink(home,cache,'dir');
      try { assert.equal((await execute(native,['--self-test','--request',requestFile],{cwd:install,env:environment})).code,1); }
      finally { await fs.unlink(cache);await fs.rename(saved,cache); }

    }
    const evidence = { passed: true, platform: process.platform, arch: process.arch, bundled_node: version.output.trim(), worker_node: receipt.node_version || null, visible_windows: report.visibleWindows, browser_requested: false, service_locks_released: true, native_lease_released: true, web_port_released: true, fake_data_unchanged: true, ...(compressed ? {unconfigured_start:true,cache_reuse:true,interrupted_staging_recovery:true,corrupt_cache_rejected:true,symlink_cache_rejected:true,launch_services_open:true} : {}), model_calls: false, uploads: false };
    await ordinary(parent, directory); await fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    return evidence;
  } catch (error) { throw fault(`${error.stack || error.message} (isolated fixture: ${directory})`); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  try {
    if (args.length !== 2 || args[0] !== '--package' || !args[1]) throw fault('Use --package <final-platform-package-directory>.');
    process.stdout.write(JSON.stringify(await smokeDesktopPackage({ packageRoot: args[1] }), null, 2) + '\n');
  } catch (error) { process.stderr.write(`${error.code || 'DESKTOP_PACKAGE_SMOKE_FAILED'}: ${error.message}\n`); process.exitCode = 1; }
}
