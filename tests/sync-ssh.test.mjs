import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { gitSshCommand, runSync } from '../core/sync.mjs';

const scriptsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
async function fixture(t) {
  const root = path.join(scriptsRoot, '.local', 'tests', 'ssh-' + randomUUID());
  await fs.mkdir(root, { recursive: true });
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

function generatedSshArguments(command) {
  const words = []; let current = '', quoted = false, started = false;
  for (let index = 0; index < command.length; index++) {
    const character = command[index];
    if (character === "'") { quoted = !quoted; started = true; }
    else if (!quoted && character === '\\') { current += command[++index]; started = true; }
    else if (!quoted && /\s/.test(character)) { if (started) { words.push(current); current = ''; started = false; } }
    else { current += character; started = true; }
  }
  assert.equal(quoted, false, 'generated SSH command has balanced shell quoting');
  if (started) words.push(current);
  return words;
}

test('SSH custom commands retain direct authentication parameters and reject shell/log/control writers', () => {
  const command = gitSshCommand({ GIT_SSH_COMMAND: "ssh -i '/read only/key' -p 2222 -o IdentitiesOnly=yes" });
  assert.ok(command.includes("'-i' '/read only/key'"));
  assert.ok(command.includes("'-p' '2222'"));
  assert.ok(command.includes("'ControlPath=none'"));
  assert.ok(command.includes("'PermitLocalCommand=no'"));
  for (const value of [
    'ssh -E /outside/log', 'ssh -E/outside/log', 'ssh -M', 'ssh -S /outside/socket',
    'ssh -O exit', 'ssh -f', 'ssh -L 4000:localhost:4000', 'ssh; touch /outside/file',
    'ssh $(touch /outside/file)', 'custom-ssh-wrapper', 'ssh -o ProxyCommand=custom-wrapper',
    "ssh -o 'LocalCommand=touch /outside/file'", 'ssh -o KnownHostsCommand=custom-wrapper',
  ]) assert.throws(() => gitSshCommand({ GIT_SSH_COMMAND: value }), { code: 'SYNC_SSH_UNSAFE' }, value);
  assert.throws(() => gitSshCommand({ GIT_SSH: '/outside/custom-wrapper' }), { code: 'SYNC_SSH_UNSAFE' });
});

test('hardening takes precedence over caller options and SSH config without connecting', async t => {
  const root = await fixture(t), configFile = path.join(root, 'ssh.config');
  await fs.writeFile(configFile, 'Host *\n  StrictHostKeyChecking accept-new\n  UpdateHostKeys yes\n  ControlMaster auto\n  ControlPath /outside/socket\n  PermitLocalCommand yes\n');
  const command = gitSshCommand({ GIT_SSH_COMMAND: `ssh -F '${configFile}' -o StrictHostKeyChecking=accept-new -o ControlMaster=auto` });
  const args = generatedSshArguments(command), executable = args.shift();
  const result = await new Promise((resolve, reject) => {
    // Run OpenSSH's local configuration inspection directly on every host;
    // Windows does not require an unrelated POSIX shell to be on PATH.
    const child = spawn(executable, [...args, '-G', 'example.invalid'], { cwd: root, env: { ...process.env, TEMP: root, TMP: root, TMPDIR: root }, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = ''; child.stdout.on('data', chunk => stdout += chunk); child.stderr.on('data', chunk => stderr += chunk);
    child.on('error', reject); child.on('close', code => code ? reject(new Error('SSH configuration probe failed: ' + stderr)) : resolve(stdout));
  });
  const values = Object.fromEntries(result.trim().split(/\r?\n/).map(line => [line.split(' ')[0], line.slice(line.indexOf(' ') + 1)]));
  assert.equal(values.stricthostkeychecking, 'true');
  assert.equal(values.updatehostkeys, 'false');
  assert.equal(values.controlmaster, 'false');
  assert.equal(values.controlpath, undefined); // OpenSSH renders ControlPath=none as absent.
  assert.equal(values.permitlocalcommand, 'no');
  assert.equal(values.batchmode, 'yes');
});

test('direct runSync applies readonly SSH and project temporary homes without depending on linux.sh', async t => {
  const root = await fixture(t), dataRoot = path.join(root, 'data'), runtimeRoot = path.join(root, 'runtime');
  await fs.mkdir(dataRoot); await fs.mkdir(runtimeRoot);
  const config = { workspaceRoot: path.dirname(scriptsRoot), dataRoot, runtimeRoot, sourceId: 'ssh-test', writerId: 'ssh-writer', dataRemote: path.join(root, 'remote') };
  const environments = [];
  await runSync(config, { pullOnly: true, runProcess: async (_executable, _arguments, options) => {
    environments.push(options.env);
    return { code: 1, stdout: Buffer.alloc(0), stderr: '' };
  } });
  assert.ok(environments.length);
  for (const env of environments) {
    assert.ok(env.GIT_SSH_COMMAND.includes("'StrictHostKeyChecking=yes'"));
    assert.ok(env.GIT_SSH_COMMAND.includes("'UpdateHostKeys=no'"));
    assert.ok(env.GIT_SSH_COMMAND.includes("'ControlPath=none'"));
    assert.equal(env.GIT_SSH_VARIANT, 'ssh');
    assert.equal(env.GIT_SSH, undefined);
    assert.ok(env.TMPDIR.startsWith(runtimeRoot + path.sep));
  }
});
