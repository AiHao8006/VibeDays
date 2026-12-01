import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runHistoryCli } from './app/history.mjs';

export { runHistoryCli } from './app/history.mjs';
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) process.exitCode = await runHistoryCli();
