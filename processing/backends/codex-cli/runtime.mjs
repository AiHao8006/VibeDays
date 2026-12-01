import fs from 'node:fs/promises';
import path from 'node:path';
import { assertProjectPath,inside,readJson,hash,atomicJson } from '../../../shared/local-files.mjs';
export async function findCodexExecutable(originalHome, platform = process.platform, { pathEnv = process.env.PATH || '', arch = process.arch } = {}) {
  if (platform !== 'win32') {
    const userRoot = path.dirname(originalHome), candidates = new Set();
    for (const directory of pathEnv.split(path.delimiter).filter(Boolean)) candidates.add(path.join(directory, 'codex'));
    candidates.add(path.join(userRoot, '.local', 'bin', 'codex'));
    // VS Code can have a newer, already-installed CLI than the user's PATH shim.
    const architecture = arch === 'arm64' ? 'aarch64' : arch === 'x64' ? 'x86_64' : null;
    for (const directory of [path.join(userRoot, '.vscode-server', 'extensions'), path.join(userRoot, '.vscode', 'extensions')]) {
      for (const name of await fs.readdir(directory).catch(() => [])) if (architecture && name.startsWith('openai.chatgpt-')) {
        candidates.add(path.join(directory, name, 'bin', `${platform === 'darwin' ? 'macos' : 'linux'}-${architecture}`, 'codex'));
      }
    }
    const releases = path.join(originalHome, 'packages', 'standalone', 'releases');
    for (const name of await fs.readdir(releases).catch(() => [])) if (architecture && name.includes(architecture) && name.includes(platform === 'darwin' ? 'darwin' : 'linux')) candidates.add(path.join(releases, name, 'bin', 'codex'));
    const available = [];
    for (const file of candidates) {
      const stat = await fs.stat(file).catch(() => null);
      if (!stat?.isFile()) continue;
      try { await fs.access(file, fs.constants.X_OK); available.push({ file: await fs.realpath(file), modified: stat.mtimeMs }); } catch { /* Unusable candidates do not hide another installation. */ }
    }
    return available.sort((a, b) => b.modified - a.modified || a.file.localeCompare(b.file))[0]?.file || 'codex';
  }
  const binRoot = path.join(path.dirname(originalHome), 'AppData', 'Local', 'OpenAI', 'Codex', 'bin');
  const directories = await fs.readdir(binRoot, { withFileTypes: true }).catch(() => []);
  const candidates = [];
  for (const directory of directories) {
    if (!directory.isDirectory()) continue;
    const file = path.join(binRoot, directory.name, 'codex.exe');
    const info = await fs.stat(file).catch(() => null);
    if (info?.isFile()) candidates.push({ file, modified: info.mtimeMs });
  }
  return candidates.sort((a, b) => b.modified - a.modified)[0]?.file || 'codex.exe';
}

export async function prepareCodexHome(config) {
  const target = assertProjectPath(config, config.isolatedCodexHome);
  if (!config.codexHome || inside(path.resolve(config.codexHome), target)) throw new Error('The model runtime copy must remain outside the original Codex history directory.');
  const realWorkspace = await fs.realpath(config.workspaceRoot);
  async function privateDirectory(directory) {
    assertProjectPath(config, directory);
    let ancestor = directory;
    for (;;) { try { ancestor = await fs.realpath(ancestor); break; } catch (error) { if (error.code !== 'ENOENT') throw error; ancestor = path.dirname(ancestor); } }
    if (!inside(realWorkspace, ancestor)) throw new Error('The model runtime directory traverses a link outside the project.');
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    if (!inside(realWorkspace, await fs.realpath(directory))) throw new Error('The model runtime directory traverses a link outside the project.');
  }
  await privateDirectory(target);
  await privateDirectory(path.join(config.runtimeRoot, 'tmp'));
  const authFile = path.join(target, 'auth.json'), sourceMarker = path.join(target, 'auth-source.json');
  // Source login stays read-only. A changed source login repairs a stale copy;
  // an unchanged source must not overwrite tokens refreshed by the child CLI.
  let original;
  try { original = await fs.readFile(path.join(config.codexHome, 'auth.json')); }
  catch (error) { if (!await readJson(authFile).catch(() => null)) throw new Error('The local Codex sign-in could not be read. Run the diary in the signed-in local user environment.'); }
  if (original) {
    let parsed;
    try { parsed = JSON.parse(original); } catch { throw new Error('The local Codex sign-in file is invalid.'); }
    if (!parsed?.tokens && !parsed?.OPENAI_API_KEY) throw new Error('No usable local Codex sign-in is available.');
    const fingerprint = hash(original), previous = await readJson(sourceMarker).catch(() => null);
    const copied = await fs.stat(authFile).catch(() => null);
    const source = await fs.stat(path.join(config.codexHome, 'auth.json'));
    if (!copied || previous && previous.source_hash !== fingerprint || !previous && source.mtimeMs > copied.mtimeMs) await atomicJson(authFile, parsed);
    if (previous?.source_hash !== fingerprint) await atomicJson(sourceMarker, { version: 1, source_hash: fingerprint });
  }
  for (const name of ['models_cache.json']) {
    const destination = path.join(target, name);
    try { await fs.access(destination); }
    catch {
      try {
        const content = await fs.readFile(path.join(config.codexHome, name));
        await fs.writeFile(destination, content, { flag: 'wx', mode: 0o600 });
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }
  const auth = await readJson(path.join(target, 'auth.json'));
  if (!auth?.tokens && !auth?.OPENAI_API_KEY) throw new Error('No usable local Codex sign-in is available.');
  return target;
}
