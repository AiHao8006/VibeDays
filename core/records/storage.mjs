import fs from 'node:fs/promises';
import path from 'node:path';
import { readJson, hash, inside } from '../common.mjs';
import { endpointIdValid, recordsError } from './identity.mjs';
import { emptyHead, validateHead, parseBatch, EMPTY_CHAIN_HASH, batchChainHash } from './batches.mjs';
import { redactRecordText } from './privacy.mjs';
import { consumptionCoversBatch } from './retention-own.mjs';
import { validateRecordCoverage } from './coverage.mjs';

const supportedDeviceOS = new Set(['win32', 'linux', 'darwin']);
export function sourceBindingValid(value) {
  return value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join(',') === 'source_id,writer_id' && /^[a-z0-9][a-z0-9-]{0,79}$/.test(value.source_id || '') && /^[a-z0-9][a-z0-9_-]{0,127}$/i.test(value.writer_id || '');
}
export function endpointMetadata(endpoint) {
  return { schema_version: 1, endpoint_id: endpoint.endpoint_id, writer_id: endpoint.writer_id, device_id: endpoint.device_id, device_label: redactRecordText(endpoint.device_label).text, platform: endpoint.platform, ...(supportedDeviceOS.has(process.platform) ? { device_os: process.platform } : {}), slot: endpoint.slot, label: redactRecordText(endpoint.label).text, created_at: endpoint.created_at };
}
export function validateMetadata(value) {
  if (!value || value.schema_version !== 1 || !endpointIdValid(value.endpoint_id) || !/^[a-f0-9-]{36}$/.test(value.writer_id || '') || !/^[a-f0-9]{32}$/.test(value.device_id || '') || value.endpoint_id !== `d${value.device_id}-${value.platform}-${value.slot}` || typeof value.label !== 'string' || value.label.length > 200 || typeof value.device_label !== 'string' || value.device_label.length > 100 || !Number.isFinite(Date.parse(value.created_at))) throw recordsError('RECORDS_METADATA_INVALID', 'Endpoint metadata is invalid.');
  if (value.coverage) validateRecordCoverage(value.coverage);
  if (value.device_os != null && !supportedDeviceOS.has(value.device_os)) throw recordsError('RECORDS_METADATA_INVALID', 'Endpoint operating-system evidence is unsupported.');
  if (value.source_binding != null && !sourceBindingValid(value.source_binding)) throw recordsError('RECORDS_METADATA_INVALID', 'Endpoint source binding is invalid.');
  return value;
}
async function checkedFiles(root) {
  const result = [];
  async function visit(current) {
    const entries = await fs.readdir(current, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) throw recordsError('RECORDS_SYMLINK', 'Record storage cannot contain links.');
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await visit(full); else if (entry.isFile()) result.push(full); else throw recordsError('RECORDS_FILE_INVALID', 'Unsupported record storage entry.');
    }
  }
  await visit(root); return result;
}
/** Read only repository text records, without local source access or model work. */
export async function readUploadedRecords(config) {
  const root = path.join(config.dataRoot, 'records'), sources = [];
  if ((await fs.lstat(root).catch(error => { if (error.code === 'ENOENT') return null; throw error; }))?.isSymbolicLink()) throw recordsError('RECORDS_SYMLINK', 'The records root cannot be a link.');
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isSymbolicLink() || !entry.isDirectory() || !endpointIdValid(entry.name)) throw recordsError('RECORDS_ENDPOINT_INVALID', 'The records root contains an invalid endpoint.');
    const directory = path.join(root, entry.name);
    const all = await checkedFiles(directory);
    const read = async file => { const stat = await fs.stat(file); if (stat.size > 1048576) throw recordsError('RECORDS_FILE_LIMIT', 'A raw record file is too large.'); return fs.readFile(file, 'utf8'); };
    const metadata = validateMetadata(JSON.parse(await read(path.join(directory, 'metadata.json'))));
    if (metadata.endpoint_id !== entry.name) throw recordsError('RECORDS_METADATA_INVALID', 'Endpoint metadata does not match its directory.');
    const head = validateHead(JSON.parse(await read(path.join(directory, 'head.json'))), metadata);
    const consumption = await readJson(path.join(config.dataRoot, 'published', 'consumption', entry.name + '.json'));
    const retention = await readJson(path.join(config.dataRoot, 'published', 'retention', entry.name + '.json'));
    for (const proof of [consumption, retention]) if (proof && (proof.schema_version !== 1 || proof.endpoint_id !== metadata.endpoint_id || proof.writer_id !== metadata.writer_id)) throw recordsError('RECORDS_PROOF_INVALID', 'A record proof belongs to another endpoint or writer.');
    const batches = [];
    for (const file of all) {
      const relative = path.relative(config.dataRoot, file).replaceAll('\\', '/');
      if (relative.endsWith('/metadata.json') || relative.endsWith('/head.json')) continue;
      if (!inside(directory, file) || !/^records\/[^/]+\/batches\/\d{4}-\d{2}-\d{2}\/\d{12}-[a-f0-9]{20}\.jsonl$/.test(relative)) throw recordsError('RECORDS_FILE_INVALID', 'Unexpected file in endpoint storage.');
      const content = await read(file), parsed = parseBatch(content, { endpoint: metadata, relative });
      batches.push({ ...parsed, path: relative, digest: hash(content) });
    }
    batches.sort((a, b) => a.manifest.batch_sequence - b.manifest.batch_sequence);
    const chain = new Map(), bridges = retention?.bridges || [];
    if (!Array.isArray(bridges)) throw recordsError('RECORDS_PROOF_INVALID', 'Record chain bridges must be an array.');
    for (const bridge of bridges) {
      const resolved = consumption?.resolved_through_sequence ?? consumption?.consumed_through_sequence ?? 0;
      if (!Number.isSafeInteger(bridge.first_sequence) || !Number.isSafeInteger(bridge.last_sequence) || bridge.first_sequence < 1 || bridge.last_sequence < bridge.first_sequence || !Number.isSafeInteger(bridge.first_batch_sequence) || !Number.isSafeInteger(bridge.batch_sequence) || bridge.first_batch_sequence < 1 || bridge.batch_sequence < bridge.first_batch_sequence || !/^[a-f0-9]{64}$/.test(bridge.hash || '') || !/^[a-f0-9]{64}$/.test(bridge.previous_hash || '') || !['retention', 'capacity_consumed', 'capacity_unprocessed'].includes(bridge.reason) || bridge.last_sequence > resolved || bridge.last_sequence === resolved && bridge.hash !== (consumption?.resolved_head_hash ?? consumption?.consumed_head_hash)) throw recordsError('RECORDS_PROOF_INVALID', 'A compact deletion bridge lacks a matching resolved-prefix proof.');
      if (chain.has(bridge.first_batch_sequence)) throw recordsError('RECORDS_CHAIN_INVALID', 'Overlapping compact deletion bridges.');
      chain.set(bridge.first_batch_sequence, bridge);
    }
    const addProof = proof => {
      const complete = { endpoint_id: metadata.endpoint_id, ...proof };
      if (!Number.isSafeInteger(complete.batch_sequence) || complete.batch_sequence < 1 || !Number.isSafeInteger(complete.first_sequence) || complete.first_sequence < 1 || !Number.isSafeInteger(complete.last_sequence) || complete.last_sequence < complete.first_sequence || !/^[a-f0-9]{64}$/.test(complete.previous_hash || '') || batchChainHash(complete) !== complete.hash || complete.path && complete.path !== `records/${metadata.endpoint_id}/batches/${complete.date}/${complete.batch_id}.jsonl`) throw recordsError('RECORDS_PROOF_INVALID', 'A pruned batch proof is invalid.');
      if (bridges.some(bridge => complete.batch_sequence >= bridge.first_batch_sequence && complete.batch_sequence <= bridge.batch_sequence)) return;
      const old = chain.get(complete.batch_sequence);
      if (old && (old.hash !== complete.hash || old.first_sequence !== complete.first_sequence || old.last_sequence !== complete.last_sequence)) throw recordsError('RECORDS_CHAIN_INVALID', 'Conflicting proofs for one raw record batch.');
      chain.set(complete.batch_sequence, complete);
    };
    for (const proof of consumption?.batches || []) addProof(proof);
    for (const proof of retention?.deleted || []) addProof(proof);
    for (const proof of retention?.deletions || []) {
      if (!consumptionCoversBatch(consumption, proof)) throw recordsError('RECORDS_PROOF_INVALID', 'A pending deletion is not backed by exact consumption proof or its resolved publication receipt.');
      addProof(proof);
    }
    for (const batch of batches) addProof({ ...batch.manifest, path: batch.path });
    let previous = { hash: EMPTY_CHAIN_HASH, last_sequence: 0, batch_sequence: 0 };
    for (const manifest of [...chain.values()].sort((a, b) => (a.first_batch_sequence ?? a.batch_sequence) - (b.first_batch_sequence ?? b.batch_sequence))) {
      if (manifest.previous_hash !== previous.hash || manifest.first_sequence !== previous.last_sequence + 1 || (manifest.first_batch_sequence ?? manifest.batch_sequence) !== previous.batch_sequence + 1) throw recordsError('RECORDS_CHAIN_INVALID', 'Raw record batches and exact deletion proofs do not form a continuous chain.');
      previous = manifest;
    }
    if (previous.hash !== head.hash || previous.last_sequence !== head.sequence || previous.batch_sequence !== head.batch_sequence) throw recordsError('RECORDS_CHAIN_INVALID', 'The endpoint head is not backed by its batch chain or exact deletion proofs.');
    const days = new Map();
    for (const batch of batches) for (const row of batch.messages) {
      if (!days.has(row.date)) days.set(row.date, []);
      days.get(row.date).push({ ...row, sessionId: row.session_id, projectId: row.project?.id || null, projectName: row.project?.name || null, ...(row.project?.codex_project_id ? { codex_project_id: row.project.codex_project_id } : {}), cwd: null, batch_id: batch.manifest.batch_id, batch_sequence: batch.manifest.batch_sequence });
    }
    sources.push({ metadata, head, source_id: metadata.endpoint_id, label: metadata.label, platform: metadata.platform, coverage: metadata.coverage?.source || { status: 'complete' }, dispositions: [...(retention?.deleted || []), ...bridges], discarded_days: retention?.discarded_days || {}, days: [...days].sort(([a], [b]) => a.localeCompare(b)).map(([date, messages]) => {
      const deferred = metadata.coverage?.days?.[date], sourcePartial = metadata.coverage?.source?.status === 'partial';
      const coverage = { status: messages.some(row => row.truncation) || retention?.discarded_days?.[date] || deferred || sourcePartial ? 'partial' : 'complete', scope: 'uploaded_text_records', record_count: messages.length, ...(deferred ? { deferred_assistant_records: deferred.deferred_assistant_records, errors: Object.keys(deferred.reasons).map(reason => 'deferred_' + reason) } : {}), ...(sourcePartial ? { source_limitation: metadata.coverage.source.reason } : {}) };
      return { date, messages, inputHash: hash({ messages, coverage }), record_sequences: messages.map(row => row.sequence), coverage };
    }), batch_files: batches.map(batch => ({ path: batch.path, digest: batch.digest, ...batch.manifest, manifest: batch.manifest })) });
  }
  return { schema_version: 1, sources };
}
export { emptyHead };
