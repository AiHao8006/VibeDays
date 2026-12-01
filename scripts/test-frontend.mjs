import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { scriptsRoot } from '../shared/paths.mjs';
import { discoverFrontendTests } from './test-discovery.mjs';
import { resolveTestRuntime, testRunnerOptions } from './test-runtime.mjs';

const args = process.argv.slice(2), filters = [], forwarded = [];
let list = false;
for (const arg of args) {
  if (arg === '--list') list = true;
  else if (arg.startsWith('--filter=')) filters.push(arg.slice('--filter='.length));
  else if (arg.startsWith('--test-')) forwarded.push(arg);
  else { process.stderr.write(`Unknown frontend test option: ${arg}\nUse --list, --filter=<path>, or Node --test-* options (with =value).\n`); process.exit(2); }
}
const files = (await discoverFrontendTests()).filter(file => !filters.length || filters.some(filter => path.relative(scriptsRoot, file).replaceAll('\\', '/').includes(filter)));
if (!files.length) { process.stderr.write('No frontend test files matched.\n'); process.exit(1); }
if (list) process.stdout.write(files.map(file => path.relative(scriptsRoot, file).replaceAll('\\', '/')).join('\n') + '\n');
else {
  const temporary = path.join(scriptsRoot, '.local', 'frontend-test-runtime');
  await fs.mkdir(temporary, { recursive: true });
  // This entrypoint deliberately has no desktop build, package, browser or CUA dependency.
  const child = spawn(await resolveTestRuntime(), [...testRunnerOptions(forwarded), ...files], {
    cwd: scriptsRoot, windowsHide: true, stdio: 'inherit',
    env: { ...process.env, TEMP: temporary, TMP: temporary, TMPDIR: temporary },
  });
  child.on('error', error => { process.stderr.write(error.message + '\n'); process.exitCode = 1; });
  child.on('exit', (code, signal) => { if (signal) process.stderr.write(`Frontend tests stopped by ${signal}.\n`); process.exitCode = code ?? 1; });
}
