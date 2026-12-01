import { recordsFault, same } from './archive.mjs';

const object = value => value && typeof value === 'object' && !Array.isArray(value);
const clone = value => value === undefined ? undefined : structuredClone(value);
function rowKey(row) {
  if (!object(row)) return null;
  for (const keys of [['project_id', 'date'], ['projectId', 'date'], ['id'], ['change_id'], ['source_id', 'project_id'], ['source_id'], ['project_id']]) {
    if (keys.every(key => ['string', 'number'].includes(typeof row[key]))) return JSON.stringify(keys.map(key => row[key]));
  }
  return null;
}
/** Merge independent edits against the actual shared baseline. A newer clock is
 * never authority to discard an incompatible human edit. */
export function mergeThreeWay(base, local, remote, trail = []) {
  if (same(local, remote)) return clone(local);
  if (same(local, base)) return clone(remote);
  if (same(remote, base)) return clone(local);
  if (object(local) && object(remote) && [local, remote].every(value => Object.keys(value).sort().join(',') === 'change_id,updated_at,updated_by' && typeof value.updated_at === 'string' && typeof value.change_id === 'string' && typeof value.updated_by === 'string')) return clone([local, remote].sort((a, b) => a.updated_at.localeCompare(b.updated_at) || a.change_id.localeCompare(b.change_id)).at(-1));
  if (object(local) && object(remote) && (base === undefined || object(base))) {
    const result = {};
    for (const key of new Set([...Object.keys(base || {}), ...Object.keys(local), ...Object.keys(remote)])) {
      if (['updated_at', 'updated_by', 'change_id'].includes(key)) {
        result[key] = [local[key], remote[key]].filter(value => value !== undefined).sort().at(-1);
        continue;
      }
      const value = mergeThreeWay(base?.[key], local[key], remote[key], [...trail, key]);
      if (value !== undefined) result[key] = value;
    }
    return result;
  }
  if (Array.isArray(local) && Array.isArray(remote) && (base === undefined || Array.isArray(base))) {
    const lists = [base || [], local, remote];
    if (lists.every(list => list.every(row => rowKey(row) != null) && new Set(list.map(rowKey)).size === list.length)) {
      const [before, ours, theirs] = lists.map(list => new Map(list.map(row => [rowKey(row), row])));
      const rows = [];
      for (const key of new Set([...before.keys(), ...ours.keys(), ...theirs.keys()])) {
        const row = mergeThreeWay(before.get(key), ours.get(key), theirs.get(key), [...trail, key]);
        if (row !== undefined) rows.push(row);
      }
      return rows.sort((a, b) => rowKey(a).localeCompare(rowKey(b)));
    }
  }
  const error = recordsFault('SYNC_USER_CONFLICT', 'Both devices changed the same field. Both versions are preserved; ask the Agent to resolve the conflict.');
  error.conflictPath = trail;
  throw error;
}
