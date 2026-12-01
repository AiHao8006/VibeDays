import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicJson, readJson, hash } from '../../../core/common.mjs';
import { assertUserDataPath, compareChangeStamps, newChangeStamp, readPreferences, validChangeStamp, withUserDataLock } from '../../../core/preferences.mjs';
import { anchoredTodoProjectReference, resolveTodoProject as catalogProject, sameTodoProjectReference, todoProjectReferenceId, validTodoProjectReference } from './projects.mjs';
import { projectReferencePresentation } from '../web/project-reference.js';
import { registerUserUndo } from '../../../core/user-undo.mjs';
import { isRecordsLayout } from '../../../core/data-layout.mjs';

const fail = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value);
export const validTodoDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const emptyDocument = date => ({ schema_version: 1, date, revision: 0, entries: [], tombstones: [] });
export const todosRoot = config => path.join(config.writerDataRoot || config.dataRoot, ...(isRecordsLayout(config) ? ['features', 'todo'] : ['todos']));
export function todoFile(config, date) {
  if (!validTodoDate(date)) throw fail('TODO_INVALID', 'Invalid Todo date.');
  return path.join(todosRoot(config), date + '.json');
}
const fields = ['id', 'project_id', 'project_name', 'project_ref', 'text'];
const validProjectIdentity = value => typeof value === 'string' && Boolean(value.trim()) && value.length <= 500 && !/[\u0000-\u001f]/.test(value);
const linked = entry => entry.project_ref !== undefined;
const readProjectCatalog = async config => (await import('../../../core/timeline.mjs')).readProjectCatalog(config);
const needsCatalog = entries => entries.some(entry => linked(entry) || typeof entry.project_id === 'string' && !entry.project_id.startsWith('manual:'));
function projectedEntry(entry, catalog) {
  const reference = entry.project_ref || (!entry.project_id.startsWith('manual:') && catalogProject(catalog, entry.project_id) ? entry.project_id : null);
  const project = reference && catalogProject(catalog, reference);
  const presentation = reference && projectReferencePresentation(reference, catalog);
  return { ...entry, ...(reference ? { project_ref: anchoredTodoProjectReference(catalog, reference), project_id: project?.id || todoProjectReferenceId(reference), project_name: presentation.name || entry.project_name || '', project_color_id: presentation.colorId } : {}), content_hash: todoEntryHash(entry) };
}
const projectBoard = (board, catalog) => ({ ...board, entries: board.entries.map(entry => projectedEntry(entry, catalog)) });
function referenceContent(entry, catalog) {
  const reference = entry.project_ref || (!entry.project_id.startsWith('manual:') && catalogProject(catalog, entry.project_id) ? entry.project_id : null);
  return reference ? { id: entry.id, project_ref: anchoredTodoProjectReference(catalog, reference), text: entry.text } : Object.fromEntries(['id', 'project_id', 'project_name', 'text'].map(key => [key, entry[key]]));
}
function upsertContent(entry, previous, catalog) {
  validateEntryContent(entry);
  const next = referenceContent(entry, catalog), before = previous && referenceContent(previous, catalog);
  if (next.project_ref && before?.project_ref) {
    const nextProject = catalogProject(catalog, next.project_ref), previousProject = catalogProject(catalog, before.project_ref);
    const shorthand = !entry.project_ref || typeof entry.project_ref === 'string' || !entry.project_ref.members.length;
    const keepsSavedId = shorthand && todoProjectReferenceId(next.project_ref) === todoProjectReferenceId(before.project_ref);
    if (keepsSavedId || sameTodoProjectReference(next.project_ref, before.project_ref) || shorthand && nextProject && previousProject && nextProject.id === previousProject.id) next.project_ref = before.project_ref;
  }
  if (!next.project_ref) next.project_name = next.project_name.trim();
  return next;
}
function migrationTie(one, two) {
  if (linked(one) === linked(two) || one.id !== two.id || one.text !== two.text) return 0;
  const reference = linked(one) ? one : two, legacy = linked(one) ? two : one;
  return todoProjectReferenceId(reference.project_ref) === legacy.project_id ? linked(one) ? 1 : -1 : 0;
}
const rankLimit = 4096;
const idRankBase = 128n ** 101n;
const gcd = (one, two) => { one = one < 0n ? -one : one; while (two) [one, two] = [two, one % two]; return one; };
const fraction = (numerator, denominator = 1n) => { const divisor = gcd(numerator, denominator); return { numerator: numerator / divisor, denominator: denominator / divisor }; };
const encodeRank = rank => rank.numerator + '/' + rank.denominator;
function decodeRank(value) {
  if (typeof value !== 'string' || value.length > rankLimit || !/^-?(?:0|[1-9]\d*)\/[1-9]\d*$/.test(value)) throw fail('TODO_INVALID', 'Invalid Todo ordering position.');
  const [numerator, denominator] = value.split('/').map(BigInt), rank = fraction(numerator, denominator);
  if (encodeRank(rank) !== value) throw fail('TODO_INVALID', 'Invalid Todo ordering position.');
  return rank;
}
function validatePosition(position) {
  if (!object(position) || Object.keys(position).some(key => !['rank', 'updated_at', 'change_id', 'updated_by'].includes(key)) || !validChangeStamp(position)) throw fail('TODO_INVALID', 'Invalid Todo ordering version.');
  decodeRank(position.rank);
}
/** Legacy rows retain their chronological order until a user moves them. */
function entryRank(entry, date = entry.origin_date) {
  if (entry.position) return decodeRank(entry.position.rank);
  let identity = 0n;
  for (let index = 0; index < 101; index++) identity = identity * 128n + BigInt(index < entry.id.length ? entry.id.charCodeAt(index) + 1 : 0);
  const day = BigInt(date.replaceAll('-', ''));
  const created = BigInt(Date.parse(entry.created_at || entry.updated_at));
  return fraction((day * 20000000000000000n + created + 10000000000000000n) * idRankBase + identity, idRankBase);
}
const compareRanks = (one, two) => { const delta = one.numerator * two.denominator - two.numerator * one.denominator; return delta < 0n ? -1 : delta > 0n ? 1 : 0; };
const compareTodoPositions = (one, two, date) => compareRanks(entryRank(one, date || one.origin_date), entryRank(two, date || two.origin_date)) || one.id.localeCompare(two.id);
const todoStamps = entries => entries.flatMap(entry => entry.position ? [entry, entry.position] : [entry]);
const contentVersion = entry => entry.completed ? entry.restored && compareChangeStamps(entry.restored, entry.completion.reviewed_version) > 0 ? entry.restored : entry.completion.reviewed_version : entry;
function validateEntryContent(entry) {
  if (!object(entry) || !validId(entry.id) || (linked(entry) ? !validTodoProjectReference(entry.project_ref) || entry.project_id !== undefined || entry.project_name !== undefined : !validProjectIdentity(entry.project_id) || typeof entry.project_name !== 'string' || !entry.project_name.trim() || entry.project_name.length > 300 || /[\u0000-\u001f]/.test(entry.project_name)) || typeof entry.text !== 'string' || entry.text.length > 10000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(entry.text)) throw fail('TODO_INVALID', 'Invalid Todo project name or content.');
}
function validateEvidence(evidence) {
  if (!Array.isArray(evidence) || evidence.length > 100 || evidence.some(item => !object(item) || Object.keys(item).some(key => !['fact_id', 'date', 'member_key', 'quote'].includes(key)) || typeof item.fact_id !== 'string' || !item.fact_id || item.fact_id.length > 500 || !validTodoDate(item.date) || typeof item.member_key !== 'string' || item.member_key.length > 1000 || typeof item.quote !== 'string' || !item.quote.trim() || item.quote.length > 2000)) throw fail('TODO_INVALID', 'Invalid Todo completion evidence format.');
}
function validateCompletion(value) {
  if (!object(value) || Object.keys(value).some(key => !['reviewed_at', 'model', 'reasoning', 'reason', 'evidence', 'entry_hash', 'legacy_entry_hash', 'reviewed_version', 'provider', 'authentication_verified', 'receipt_id', 'source_input_hash', 'evidence_hash'].includes(key)) || !Number.isFinite(Date.parse(value.reviewed_at)) || typeof value.model !== 'string' || !value.model || typeof value.reasoning !== 'string' || value.reasoning.length > 100 || typeof value.reason !== 'string' || value.reason.length > 2000 || !/^[0-9a-f]{64}$/.test(value.entry_hash || '') || !validChangeStamp(value.reviewed_version) || ['source_input_hash', 'evidence_hash', 'legacy_entry_hash'].some(key => value[key] !== undefined && !/^[0-9a-f]{64}$/.test(value[key]))) throw fail('TODO_INVALID', 'Invalid Todo completion review format.');
  if (value.provider !== undefined && !['codex', 'openai', 'xai', 'agent_session', 'cursor_external', 'synthetic_test'].includes(value.provider) || value.authentication_verified !== undefined && typeof value.authentication_verified !== 'boolean' || value.receipt_id !== undefined && !(value.provider === 'synthetic_test' && value.receipt_id === null) && (typeof value.receipt_id !== 'string' || value.receipt_id.length > 1000)) throw fail('TODO_INVALID', 'Invalid Todo completion model receipt.');
  validateEvidence(value.evidence);
  if (!value.evidence.length) throw fail('TODO_INVALID', 'Todo completion requires factual diary evidence.');
}

export function validateTodoDocument(document, { date = null } = {}) {
  if (!object(document) || Object.keys(document).some(key => !['schema_version', 'date', 'revision', 'entries', 'tombstones'].includes(key)) || ![1, 2].includes(document.schema_version) || !validTodoDate(document.date) || date && document.date !== date || !Number.isSafeInteger(document.revision) || document.revision < 0 || !Array.isArray(document.entries) || document.entries.length > 2000 || !Array.isArray(document.tombstones) || document.tombstones.length > 10000) throw fail('TODO_INVALID', 'Invalid Todo data format.');
  const ids = new Set();
  for (const entry of document.entries) {
    validateEntryContent(entry);
    if (linked(entry) && document.schema_version !== 2) throw fail('TODO_INVALID', 'Project references require the new Todo format.');
    if (ids.has(entry.id) || Object.keys(entry).some(key => ![...fields, 'completed', 'completion', 'created_at', 'updated_at', 'change_id', 'updated_by', 'position', 'restored'].includes(key)) || typeof entry.completed !== 'boolean' || !validChangeStamp(entry) || entry.created_at !== undefined && !Number.isFinite(Date.parse(entry.created_at))) throw fail('TODO_INVALID', 'Invalid Todo entry version.');
    if (entry.restored !== undefined && (!validChangeStamp(entry.restored) || Object.keys(entry.restored).sort().join(',') !== 'change_id,updated_at,updated_by' || compareChangeStamps(entry.restored, entry) > 0)) throw fail('TODO_INVALID', 'Invalid Todo restoration version.');
    ids.add(entry.id);
    if (entry.position !== undefined) validatePosition(entry.position);
    if (entry.completed) {
      validateCompletion(entry.completion);
      if (todoEntryHash({ ...entry, ...entry.completion.reviewed_version }) !== entry.completion.entry_hash || compareChangeStamps(entry.completion.reviewed_version, entry) > 0) throw fail('TODO_INVALID', 'Todo completion evidence is not bound to the current content.');
    }
    else if (entry.completion != null) throw fail('TODO_INVALID', 'Incomplete Todos cannot contain completion decisions.');
  }
  for (const tombstone of document.tombstones) {
    if (!object(tombstone) || !validId(tombstone.id) || !validChangeStamp(tombstone) || Object.keys(tombstone).some(key => !['id', 'updated_at', 'change_id', 'updated_by'].includes(key)) || ids.has(tombstone.id)) throw fail('TODO_INVALID', 'Invalid Todo removal record.');
    ids.add(tombstone.id);
  }
  return document;
}

/** Tombstones defeat stale entries; only an explicit newer undo can restore one. */
export function mergeTodoDocuments(a, b) {
  if (!a && !b) return null;
  for (const doc of [a, b]) if (doc) validateTodoDocument(doc);
  if (a && b && a.date !== b.date) throw fail('TODO_INVALID', 'Todos from different dates cannot be merged.');
  if (!a || !b) return structuredClone(a || b);
  const selected = new Map();
  for (const doc of [a, b]) for (const [removed, items] of [[false, doc.entries], [true, doc.tombstones]]) for (const item of items) {
    const previous = selected.get(item.id);
    let compared = previous ? compareChangeStamps(item, previous.item) : 1;
    if (previous && !removed && !previous.removed) {
      compared = compareChangeStamps(contentVersion(item), contentVersion(previous.item)) || compared;
    }
    const restorationWins = previous && removed !== previous.removed && (() => {
      const entry = removed ? previous.item : item, tombstone = removed ? item : previous.item;
      return entry.restored && compareChangeStamps(entry.restored, tombstone) > 0;
    })();
    if (!previous || removed !== previous.removed && (removed ? !restorationWins : restorationWins) || removed === previous.removed && (compared > 0 || compared === 0 && (migrationTie(item, previous.item) || JSON.stringify(item).localeCompare(JSON.stringify(previous.item))) > 0)) selected.set(item.id, { item, removed });
  }
  const sorted = [...selected.values()].sort((one, two) => String(one.item.created_at || one.item.updated_at).localeCompare(String(two.item.created_at || two.item.updated_at)) || one.item.id.localeCompare(two.item.id));
  const entries = sorted.filter(row => !row.removed).map(row => {
    const entry = structuredClone(row.item);
    const positions = [a, b].flatMap(doc => doc.entries.filter(item => item.id === entry.id && item.position).map(item => item.position));
    positions.sort((one, two) => compareChangeStamps(one, two) || JSON.stringify(one).localeCompare(JSON.stringify(two)));
    if (positions.length) entry.position = structuredClone(positions.at(-1));
    return entry;
  }).sort((one, two) => compareTodoPositions(one, two, a.date));
  const tombstones = sorted.filter(row => row.removed).map(row => structuredClone(row.item));
  const sameContent = doc => JSON.stringify(doc.entries) === JSON.stringify(entries) && JSON.stringify(doc.tombstones) === JSON.stringify(tombstones);
  const revision = Math.max(a.revision, b.revision) + (sameContent(a) || sameContent(b) ? 0 : 1);
  return { schema_version: Math.max(a.schema_version, b.schema_version), date: a.date, revision, entries, tombstones };
}

export async function readTodos(config, date) {
  const document = await readJson(await assertUserDataPath(config, todoFile(config, date)));
  return document ? validateTodoDocument(document, { date }) : emptyDocument(date);
}
export async function readAllTodos(config) {
  const root = await assertUserDataPath(config, todosRoot(config));
  const names = await fs.readdir(root).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  const documents = [];
  for (const name of names.sort()) {
    if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(name)) throw fail('TODO_INVALID', 'The Todo directory contains an unknown file.');
    documents.push(await readTodos(config, name.slice(0, -5)));
  }
  return documents;
}
export async function publicTodos(config, date, { representation = 'projects' } = {}) {
  if (!['projects', 'references'].includes(representation)) throw fail('TODO_INVALID', 'Invalid Todo read representation.');
  const board = await todoBoard(config, date);
  if (representation === 'references') return { ...board, entries: board.entries.map(entry => ({ ...entry, content_hash: todoEntryHash(entry) })), enabled: (await readPreferences(config)).todoEnabled, viewOnly: Boolean(config.viewer) };
  return { ...projectBoard(board, needsCatalog(board.entries) ? await readProjectCatalog(config) : { projects: [], aliases: {} }), enabled: (await readPreferences(config)).todoEnabled, viewOnly: Boolean(config.viewer) };
}

/** The current-day editor retains all unremoved earlier tasks across day rollover. */
async function todoBoard(config, date) {
  if (!validTodoDate(date)) throw fail('TODO_INVALID', 'Invalid Todo date.');
  const documents = (await readAllTodos(config)).filter(doc => doc.date <= date);
  const entries = [], tombstones = [], ids = new Set();
  for (const doc of documents) for (const entry of doc.entries) {
    if (ids.has(entry.id)) throw fail('TODO_INVALID', 'A Todo entry identity is duplicated across dates.');
    ids.add(entry.id); entries.push({ ...entry, origin_date: doc.date });
  }
  for (const doc of documents) tombstones.push(...doc.tombstones);
  entries.sort(compareTodoPositions);
  return { schema_version: Math.max(1, ...documents.map(document => document.schema_version)), date, revision: documents.length ? parseInt(hash(documents).slice(0, 12), 16) : 0, entries, tombstones };
}

export async function updateTodos(config, request) {
  if (config.viewer || config.localOnly || config.readOnly) throw fail('TODO_VIEW_ONLY', 'A read-only service cannot modify Todos.');
  if (!object(request) || Object.keys(request).some(key => !['date', 'revision', 'operations'].includes(key)) || !validTodoDate(request.date) || !Number.isSafeInteger(request.revision) || request.revision < 0 || !Array.isArray(request.operations) || !request.operations.length || request.operations.length > 200) throw fail('TODO_INVALID', 'Invalid Todo update format.');
  return withUserDataLock(config, async () => {
    if (!(await readPreferences(config)).todoEnabled) throw fail('TODO_DISABLED', 'Enable Todo through the VibeDays skill first.');
    const current = await todoBoard(config, request.date);
    const catalog = needsCatalog([...current.entries, ...request.operations.map(operation => operation?.entry || {})]) ? await readProjectCatalog(config) : { projects: [], aliases: {} };
    const publicCurrent = projectBoard(current, catalog);
    if (current.revision !== request.revision) throw fail('TODO_CONFLICT', 'Todos changed. Refresh and retry.', { current: publicCurrent });
    const documents = new Map();
    const originalDocuments = new Map();
    const changedDates = new Set();
    let workingEntries = structuredClone(current.entries);
    const writableDocument = async date => {
      let document = documents.get(date);
      if (!document) { document = await readTodos(config, date); documents.set(date, document); originalDocuments.set(date, structuredClone(document)); }
      return document;
    };
    for (const operation of request.operations) {
      if (!object(operation) || !['upsert', 'remove', 'reorder'].includes(operation.type)) throw fail('TODO_INVALID', 'Unsupported Todo update.');
      if (operation.type === 'reorder') {
        if (Object.keys(operation).some(key => !['type', 'id', 'ids'].includes(key)) || !validId(operation.id) || !Array.isArray(operation.ids) || operation.ids.length !== workingEntries.length || operation.ids.some(id => !validId(id)) || new Set(operation.ids).size !== operation.ids.length || !operation.ids.includes(operation.id)) throw fail('TODO_INVALID', 'Invalid Todo reorder format.');
        const currentIds = workingEntries.map(entry => entry.id);
        if (operation.ids.some(id => !currentIds.includes(id)) || JSON.stringify(currentIds.filter(id => id !== operation.id)) !== JSON.stringify(operation.ids.filter(id => id !== operation.id))) throw fail('TODO_INVALID', 'Todo reordering must include every entry and move only the selected row.');
        if (JSON.stringify(currentIds) === JSON.stringify(operation.ids)) continue;
        const byId = new Map(workingEntries.map(entry => [entry.id, entry]));
        const ordered = operation.ids.map(id => byId.get(id));
        const index = operation.ids.indexOf(operation.id);
        const left = index > 0 ? entryRank(ordered[index - 1]) : null;
        const right = index + 1 < ordered.length ? entryRank(ordered[index + 1]) : null;
        let rank;
        if (left && right && compareRanks(left, right) < 0) rank = fraction(left.numerator + right.numerator, left.denominator + right.denominator);
        else if (left && !right) rank = fraction(left.numerator + left.denominator, left.denominator);
        else if (right && !left) rank = fraction(right.numerator - right.denominator, right.denominator);
        const savePosition = async (entry, value) => {
          const document = await writableDocument(entry.origin_date);
          const saved = document.entries.find(row => row.id === entry.id);
          saved.position = { rank: encodeRank(value), ...newChangeStamp(config, todoStamps(workingEntries)) };
          entry.position = structuredClone(saved.position);
          changedDates.add(entry.origin_date);
        };
        // Two concurrent moves into one gap can share a rank. A fresh move into
        // that exact tie rebases the board under its revision and shared lock.
        if (!rank || encodeRank(rank).length > rankLimit) {
          for (let order = 0; order < ordered.length; order++) await savePosition(ordered[order], fraction(BigInt(order)));
        } else await savePosition(ordered[index], rank);
        workingEntries = ordered;
        continue;
      }
      const operationId = operation.type === 'upsert' ? operation.entry?.id : operation.id;
      const original = workingEntries.find(entry => entry.id === operationId) || current.entries.find(entry => entry.id === operationId);
      const date = original?.origin_date || request.date;
      const next = await writableDocument(date);
      const before = JSON.stringify(next);
      const allStamps = [...todoStamps(workingEntries), ...next.tombstones];
      if (operation.type === 'upsert') {
        if (Object.keys(operation).some(key => !['type', 'entry', 'reopen'].includes(key)) || operation.reopen !== undefined && operation.reopen !== true || !object(operation.entry) || Object.keys(operation.entry).some(key => !fields.includes(key))) throw fail('TODO_INVALID', 'Only the project name and Todo content can be edited.');
        const candidate = { ...operation.entry, id: operation.entry.id || crypto.randomUUID() };
        validateEntryContent(candidate);
        if (current.tombstones.some(row => row.id === candidate.id) || next.tombstones.some(row => row.id === candidate.id)) throw fail('TODO_CONFLICT', 'This Todo was removed. Add a new entry.', { current: publicCurrent });
        const index = next.entries.findIndex(row => row.id === candidate.id);
        const previous = next.entries[index];
        const entry = upsertContent(candidate, previous, catalog);
        // Explicit row interaction can reopen without editing content. Ordinary
        // identical saves (including projected name changes) stay idempotent.
        if (previous && !(operation.reopen && previous.completed) && JSON.stringify(referenceContent(previous, catalog)) === JSON.stringify(entry)) continue;
        const stamp = newChangeStamp(config, allStamps);
        const saved = { ...entry, completed: false, created_at: previous?.created_at || previous?.updated_at || stamp.updated_at, ...stamp };
        if (linked(saved)) next.schema_version = 2;
        if (previous?.position) saved.position = structuredClone(previous.position);
        if (previous?.restored) saved.restored = structuredClone(previous.restored);
        if (index < 0) {
          const last = workingEntries.at(-1);
          const lastRank = last && entryRank(last);
          saved.position = { rank: encodeRank(lastRank ? fraction(lastRank.numerator + lastRank.denominator, lastRank.denominator) : entryRank(saved, date)), ...stamp };
          next.entries.push(saved);
          workingEntries.push({ ...saved, origin_date: date });
        } else {
          next.entries[index] = saved;
          workingEntries = workingEntries.map(row => row.id === saved.id ? { ...saved, origin_date: date } : row);
        }
      } else {
        if (Object.keys(operation).some(key => !['type', 'id'].includes(key)) || !validId(operation.id)) throw fail('TODO_INVALID', 'Invalid Todo removal format.');
        const entry = next.entries.find(row => row.id === operation.id);
        if (!entry) { if (current.tombstones.some(row => row.id === operation.id) || next.tombstones.some(row => row.id === operation.id)) continue; throw fail('TODO_NOT_FOUND', 'The Todo entry does not exist.'); }
        next.entries = next.entries.filter(row => row.id !== operation.id);
        workingEntries = workingEntries.filter(row => row.id !== operation.id);
        next.tombstones.push({ id: operation.id, ...newChangeStamp(config, allStamps) });
      }
      if (JSON.stringify(next) !== before) changedDates.add(date);
    }
    for (const date of changedDates) {
      const next = documents.get(date); next.revision++;
      next.entries.sort((one, two) => compareTodoPositions(one, two, date));
      validateTodoDocument(next);
      await atomicJson(await assertUserDataPath(config, todoFile(config, date)), next);
    }
    const changes = [];
    for (const date of changedDates) {
      const before = originalDocuments.get(date), after = documents.get(date);
      const ids = new Set([...before.entries, ...before.tombstones, ...after.entries, ...after.tombstones].map(row => row.id));
      for (const id of ids) {
        const original = todoUndoRow(before, id), saved = todoUndoRow(after, id);
        if (hash(original) !== hash(saved)) changes.push({ date, id, original, saved });
      }
    }
    const undo_token = changes.length ? registerUserUndo(config, {
      kind: 'todos',
      before: Object.fromEntries(changes.map(change => [todoUndoKey(change), hash(change.original)])),
      after: Object.fromEntries(changes.map(change => [todoUndoKey(change), hash(change.saved)])),
      read: async cfg => {
        const dates = new Map(await Promise.all([...new Set(changes.map(change => change.date))].map(async date => [date, await readTodos(cfg, date)])));
        return Object.fromEntries(changes.map(change => [todoUndoKey(change), hash(todoUndoRow(dates.get(change.date), change.id))]));
      },
      restore: async cfg => {
        if (!(await readPreferences(cfg)).todoEnabled) throw fail('TODO_DISABLED', 'Enable Todo first.');
        const dates = new Map(await Promise.all([...new Set(changes.map(change => change.date))].map(async date => [date, await readTodos(cfg, date)])));
        for (const change of changes) {
          const document = dates.get(change.date);
          const stamp = newChangeStamp(cfg, [...todoStamps(document.entries), ...document.tombstones]);
          document.entries = document.entries.filter(row => row.id !== change.id);
          document.tombstones = document.tombstones.filter(row => row.id !== change.id);
          if (change.original.entry) {
            const restored = { ...structuredClone(change.original.entry), ...stamp };
            restored.position = { rank: restored.position?.rank || encodeRank(entryRank(restored, change.date)), ...stamp };
            // The explicit restoration stamp lets this human inverse supersede
            // both an older tombstone and an intervening content edit, while
            // retaining the unchanged completion receipt's original binding.
            restored.restored = { ...stamp };
            document.entries.push(restored);
          } else document.tombstones.push({ id: change.id, ...stamp });
        }
        // Validate the complete inverse before the first write.
        for (const [date, document] of dates) { document.revision++; document.entries.sort((one, two) => compareTodoPositions(one, two, date)); validateTodoDocument(document); }
        for (const [date, document] of dates) await atomicJson(await assertUserDataPath(cfg, todoFile(cfg, date)), document);
        return { date: request.date };
      },
    }) : undefined;
    return { ...projectBoard(await todoBoard(config, request.date), catalog), enabled: true, viewOnly: false, ...(undo_token ? { undo_token } : {}) };
  });
}

const todoUndoKey = ({ date, id }) => 'todo:' + date + '/' + id;
const todoUndoRow = (document, id) => ({ entry: document.entries.find(row => row.id === id) || null, tombstone: document.tombstones.find(row => row.id === id) || null });

/** Binding completion to the exact reviewed content prevents stale model marks. */
export const todoEntryHash = entry => entry.content_hash || hash(Object.fromEntries([...(linked(entry) ? ['id', 'project_ref', 'text'] : ['id', 'project_id', 'project_name', 'text']), 'updated_at', 'change_id', 'updated_by'].map(key => [key, entry[key]])));

/** Explicitly replace resolvable legacy name snapshots with identity references.
 * Read paths never write; migration retains task versions and review provenance. */
export async function migrateTodoProjectReferences(config) {
  if (config.viewer) throw fail('TODO_VIEW_ONLY', 'A read-only service cannot modify Todos.');
  return withUserDataLock(config, async () => {
    const documents = await readAllTodos(config);
    const catalog = needsCatalog(documents.flatMap(document => document.entries)) ? await readProjectCatalog(config) : { projects: [], aliases: {} };
    const result = { migrated: 0, unresolved: 0, manual: 0, documents: [] };
    for (const document of documents) {
      let changed = false;
      for (let index = 0; index < document.entries.length; index++) {
        const entry = document.entries[index];
        if (linked(entry)) continue;
        if (entry.project_id.startsWith('manual:')) { result.manual++; continue; }
        if (!catalogProject(catalog, entry.project_id)) { result.unresolved++; continue; }
        const { project_id, project_name, ...rest } = entry;
        const migrated = { ...rest, project_ref: anchoredTodoProjectReference(catalog, project_id) };
        if (migrated.completed) {
          migrated.completion = { ...migrated.completion, legacy_entry_hash: migrated.completion.legacy_entry_hash || migrated.completion.entry_hash, entry_hash: todoEntryHash({ ...migrated, ...migrated.completion.reviewed_version }) };
        }
        document.entries[index] = migrated;
        result.migrated++; changed = true;
      }
      if (!changed) continue;
      document.schema_version = 2; document.revision++;
      validateTodoDocument(document);
      await atomicJson(await assertUserDataPath(config, todoFile(config, document.date)), document);
      result.documents.push(document.date);
    }
    return result;
  });
}
export async function applyTodoReview(config, decisions, { model = config.model || 'gpt-6-luna', reasoning = config.reasoning || 'high', provider, authentication_verified, receipt_id, source_input_hash, evidence_hash } = {}) {
  if (config.viewer) throw fail('TODO_VIEW_ONLY', 'A read-only service cannot review Todos.');
  if (!Array.isArray(decisions)) throw fail('TODO_INVALID', 'Todo completion decisions must be an array.');
  for (const decision of decisions) {
    if (!object(decision) || !validTodoDate(decision.date) || !validId(decision.id) || typeof decision.entry_hash !== 'string' || !/^[0-9a-f]{64}$/.test(decision.entry_hash) || decision.completed !== true || typeof (decision.reason || '') !== 'string') throw fail('TODO_INVALID', 'Invalid Todo completion decision.');
    validateEvidence(decision.evidence);
    if (!decision.evidence.length || (decision.reason || '').length > 2000) throw fail('TODO_INVALID', 'Completion decisions require valid factual evidence.');
  }
  return withUserDataLock(config, async () => {
    const result = { checked: decisions.length, completed: 0, skipped: 0, dates: [] };
    if (!(await readPreferences(config)).todoEnabled) return { ...result, skipped: decisions.length };
    const documents = new Map();
    for (const decision of decisions) {
      let doc = documents.get(decision.date);
      if (!doc) { doc = await readTodos(config, decision.date); documents.set(decision.date, doc); }
      const entry = doc.entries.find(row => row.id === decision.id);
      if (!entry || entry.completed || todoEntryHash(entry) !== decision.entry_hash) { result.skipped++; continue; }
      const reviewed_version = Object.fromEntries(['updated_at', 'change_id', 'updated_by'].map(key => [key, entry[key]]));
      entry.completed = true;
      entry.completion = { reviewed_at: new Date().toISOString(), model, reasoning, reason: decision.reason || '', evidence: structuredClone(decision.evidence), entry_hash: decision.entry_hash, reviewed_version, ...(provider !== undefined ? { provider } : {}), ...(authentication_verified !== undefined ? { authentication_verified } : {}), ...(receipt_id !== undefined ? { receipt_id } : {}), ...(source_input_hash !== undefined ? { source_input_hash } : {}), ...(evidence_hash !== undefined ? { evidence_hash } : {}) };
      Object.assign(entry, newChangeStamp(config, [...doc.entries, ...doc.tombstones]));
      result.completed++;
      if (!result.dates.includes(decision.date)) result.dates.push(decision.date);
    }
    for (const date of result.dates) {
      const doc = documents.get(date); doc.revision++;
      validateTodoDocument(doc);
      await atomicJson(await assertUserDataPath(config, todoFile(config, date)), doc);
    }
    return result;
  });
}
