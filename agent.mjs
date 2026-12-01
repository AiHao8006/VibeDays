import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runAgentCli } from './app/commands-agent.mjs';
export { runAgentCommand, runAgentCli } from './app/commands-agent.mjs';
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) await runAgentCli();
