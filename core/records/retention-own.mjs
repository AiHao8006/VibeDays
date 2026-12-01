import { parseBatch } from './batches.mjs';
import { recordsError } from './identity.mjs';

const proofKeys = ['batch_id', 'batch_sequence', 'first_sequence', 'last_sequence', 'hash', 'body_sha256', 'date', 'path'];
export const sameBatchProof = (first, second) => proofKeys.every(key => first?.[key] === second?.[key]);
export function consumptionCoversBatch(consumption, batch) {
  if (consumption?.batches?.some(proof => sameBatchProof(proof, batch))) return true;
  const resolved = consumption?.resolved_through_sequence ?? consumption?.consumed_through_sequence ?? 0;
  return Number.isSafeInteger(batch.first_sequence) && Number.isSafeInteger(batch.last_sequence) && batch.first_sequence > 0 && batch.last_sequence >= batch.first_sequence && batch.last_sequence <= resolved && typeof consumption?.publication_version === 'string' && consumption.publication_version.length > 0 && Number.isFinite(Date.parse(consumption.published_at)) && !(consumption.discarded_ranges || []).some(range => range.first_sequence <= batch.last_sequence && range.last_sequence >= batch.first_sequence);
}
/** Only an explicit main-process proof authorizes deletion, within this endpoint. */
export async function retentionFiles(client, endpoint, head, { retainedDays = 90 } = {}) {
  const readJson = async relative => { const text = await client.readFile(relative, head.sha); try { return text == null ? null : JSON.parse(text); } catch { throw recordsError('RECORDS_RETENTION_INVALID', 'Invalid consumption or retention proof.'); } };
  const consumption = await readJson(`published/consumption/${endpoint.endpoint_id}.json`);
  const retention = await readJson(`published/retention/${endpoint.endpoint_id}.json`);
  if (!consumption || !retention) return [];
  for (const proof of [consumption, retention]) if (proof.schema_version !== 1 || proof.endpoint_id !== endpoint.endpoint_id || proof.writer_id !== endpoint.writer_id) throw recordsError('RECORDS_RETENTION_INVALID', 'A retention proof belongs to a different endpoint or writer.');
  if (!Array.isArray(consumption.batches) || !Array.isArray(retention.deletions || retention.deleted)) throw recordsError('RECORDS_RETENTION_INVALID', 'Retention requires explicit consumed batches and a deletion list.');
  const recordDays = [...new Set(consumption.batches.map(batch => batch.date))].sort();
  const removableDays = new Set(recordDays.slice(0, Math.max(0, recordDays.length - retainedDays))), files = [];
  const explicitRetention = Array.isArray(retention.kept_record_days) && retention.retained_days === retainedDays;
  if (explicitRetention && (retention.kept_record_days.length > retainedDays || retention.kept_record_days.some(date => !/^\d{4}-\d{2}-\d{2}$/.test(date)))) throw recordsError('RECORDS_RETENTION_INVALID', 'Invalid kept-record-days retention proof.');
  for (const deletion of retention.deletions || retention.deleted) {
    const oldDate = explicitRetention ? !retention.kept_record_days.includes(deletion.date) : removableDays.has(deletion.date);
    if (typeof deletion.path !== 'string' || !deletion.path.startsWith(`records/${endpoint.endpoint_id}/batches/`) || !oldDate || !consumptionCoversBatch(consumption, deletion)) continue;
    const content = await client.readFile(deletion.path, head.sha);
    if (content == null) continue;
    const parsed = parseBatch(content, { endpoint, relative: deletion.path });
    if (!sameBatchProof({ ...parsed.manifest, path: deletion.path }, deletion)) throw recordsError('RECORDS_RETENTION_INVALID', 'A deletion proof does not match the exact uploaded batch.');
    files.push({ path: deletion.path, content: null });
  }
  return files;
}
