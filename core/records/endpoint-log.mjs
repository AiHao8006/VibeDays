import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { processAlive, readJson, atomicJson } from '../common.mjs';
import { diagnosticFields, diagnosticError } from '../action-diagnostics.mjs';
import { privateRecordsRoot, assertPrivateRecordPath, recordsError } from './identity.mjs';

export const ENDPOINT_LOG_BYTES = 1048576;
const processStartedAt = new Date(Date.now() - process.uptime() * 1000).toISOString();
const queues = new Map();
const sourceValid = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,79}$/.test(value);
const watchEntries = config => ['agent.mjs', 'cli.mjs', '.agents/skills/vibedays/scripts/diary.mjs'].map(entry => path.resolve(config.scriptsRoot, entry));
function validWatchCommand(config, command, canonical = false) {
  return Array.isArray(command) && [4, 6].includes(command.length) && typeof command[0] === 'string' && path.isAbsolute(command[0]) && (canonical ? command[1] === watchEntries(config)[0] : watchEntries(config).includes(command[1])) && command[2] === 'collector' && command[3] === 'watch' && (command.length === 4 || command[4] === '--source' && sourceValid(command[5]));
}

/** Local diagnostics are grouped by the endpoint, never uploaded with its raw records. */
export function endpointLogPaths(config, endpoint) {
  if (!sourceValid(endpoint)) throw recordsError('RECORDS_ENDPOINT_INVALID', 'Invalid endpoint diagnostic identity.');
  const directory = path.join(privateRecordsRoot(config), 'endpoints', endpoint, 'logs');
  return { directory, upload: path.join(directory, 'upload.jsonl'), integration: path.join(directory, 'integration.jsonl'), watcher: path.join(directory, 'watcher.json') };
}

function serialized(file, operation) {
  const pending = (queues.get(file) || Promise.resolve()).catch(() => {}).then(operation);
  queues.set(file, pending);
  return pending.finally(() => { if (queues.get(file) === pending) queues.delete(file); });
}

export function createEndpointLog(config, endpoint, kind, { maximumBytes = ENDPOINT_LOG_BYTES, runId = randomUUID() } = {}) {
  if (!['upload', 'integration'].includes(kind)) throw new Error('Invalid endpoint log kind.');
  const file = endpointLogPaths(config, endpoint)[kind];
  let writeError = null;
  const record = async (event, fields = {}) => {
    const counts = Object.fromEntries(['uploaded', 'sequence', 'pruned', 'batches'].filter(key => Number.isSafeInteger(fields[key]) && fields[key] >= 0).map(key => [key, fields[key]]));
    const item = { ...diagnosticFields(fields), ...counts, ...(typeof fields.has_more === 'boolean' ? { has_more: fields.has_more } : {}), ...(typeof fields.model_called === 'boolean' ? { model_called: fields.model_called } : {}), schema_version: 1, endpoint_id: endpoint, run_id: runId, pid: process.pid, parent_pid: process.ppid, process_started_at: processStartedAt, recorded_at: new Date().toISOString(), event: /^[a-z][a-z0-9-]{0,79}$/.test(event) ? event : 'progress' };
    const line = JSON.stringify(item) + '\n';
    try {
      await serialized(file, async () => {
        await assertPrivateRecordPath(config, file); await assertPrivateRecordPath(config, file + '.1');
        await fs.mkdir(path.dirname(file), { recursive: true });
        const current = await fs.stat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
        if (current && current.size + Buffer.byteLength(line) > maximumBytes) {
          await fs.rm(file + '.1', { force: true }); await fs.rename(file, file + '.1');
        }
        await fs.appendFile(file, line, { encoding: 'utf8', mode: 0o600 });
      });
    } catch (error) { writeError = diagnosticError(error); }
  };
  return { file, runId, record, get writeError() { return writeError; } };
}

/** PID liveness is only a clue. Operators must verify start time and command before stopping a process. */
export async function readEndpointWatcher(config, endpoint) {
  const file = await assertPrivateRecordPath(config, endpointLogPaths(config, endpoint).watcher);
  const proof = await readJson(file);
  if (!proof) return null;
  // Earlier local proofs stored only the canonical agent.mjs spelling. Do not
  // retroactively claim that spelling was the process's actual entrypoint.
  const canonicalCommand = proof.canonical_command || proof.command, actualCommand = proof.canonical_command ? proof.command : null;
  if (proof.schema_version !== 1 || !/^[a-f0-9-]{36}$/.test(proof.run_id || '') || !Number.isSafeInteger(proof.pid) || proof.pid < 1 || !['running', 'stopped', 'failed'].includes(proof.state) || !['started_at', 'updated_at', 'process_started_at'].every(key => typeof proof[key] === 'string' && Number.isFinite(Date.parse(proof[key]))) || !validWatchCommand(config, canonicalCommand, true) || actualCommand !== null && !validWatchCommand(config, actualCommand)) throw recordsError('RECORDS_WATCHER_EVIDENCE_INVALID', 'Saved watcher evidence is invalid. Ask an agent to inspect the process before stopping it.');
  const value = Object.fromEntries(['schema_version', 'run_id', 'pid', 'parent_pid', 'process_started_at', 'started_at', 'updated_at', 'state'].map(key => [key, proof[key]]));
  return { ...value, command: actualCommand, canonical_command: canonicalCommand, pid_alive: processAlive(proof.pid), identity_verified: false };
}

export async function writeEndpointWatcher(config, endpoint, proof) {
  const file = await assertPrivateRecordPath(config, endpointLogPaths(config, endpoint).watcher);
  await atomicJson(file, proof);
}

export function watcherProof(config, runId, startedAt, state, { argv = process.argv, execArgv = process.execArgv } = {}) {
  const candidate = typeof argv[1] === 'string' ? [process.execPath, path.resolve(argv[1]), ...argv.slice(2)] : null;
  const command = !execArgv.length && validWatchCommand(config, candidate) ? candidate : null;
  const selected = command?.length === 6 ? command.slice(4) : [];
  return { schema_version: 1, run_id: runId, pid: process.pid, parent_pid: process.ppid, process_started_at: processStartedAt, started_at: startedAt, updated_at: new Date().toISOString(), state, command, canonical_command: [process.execPath, watchEntries(config)[0], 'collector', 'watch', ...selected] };
}
