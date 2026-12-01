// Dedicated service process. Never load an installed source configuration.
import { startDemoServer } from './service.mjs';
try {
  const service = await startDemoServer();
  process.stdout.write(service.url + '\n');
} catch (error) {
  process.stderr.write((error.code || error.message) + '\n');
  process.exitCode = 1;
}
