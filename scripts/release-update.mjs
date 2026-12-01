import { runReleaseUpdate } from '../app/release-update.mjs';

try { process.stdout.write(JSON.stringify(await runReleaseUpdate(), null, 2) + '\n'); }
catch (error) { process.stderr.write(`${error.code || 'RELEASE_UPDATE_FAILED'}: ${error.message}\n`); process.exitCode = 1; }
