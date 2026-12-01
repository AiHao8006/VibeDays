import { createProjectReference, referenceId, resolveProjectReference } from '../web/project-reference.js';

const object = value => value && typeof value === 'object' && !Array.isArray(value);
const identity = value => typeof value === 'string' && Boolean(value.trim()) && value.length <= 500 && !/[\u0000-\u001f]/.test(value);
export const todoProjectReferenceId = referenceId;
export function validTodoProjectReference(reference) {
  if (typeof reference === 'string') return identity(reference);
  return object(reference) && Object.keys(reference).every(key => ['id', 'members'].includes(key)) && identity(reference.id) && Array.isArray(reference.members) && reference.members.length <= 2000 && new Set(reference.members).size === reference.members.length && reference.members.every(member => typeof member === 'string' && member.length <= 1000 && /^[^/\u0000-\u001f]+\/[^/\u0000-\u001f]+$/.test(member));
}
/** Saved source members are authoritative: a split or missing member cannot
 * silently bind a task to one surviving branch, even if its old ID still exists. */
export const resolveTodoProject = (catalog, reference) => resolveProjectReference(reference, catalog);
export function anchoredTodoProjectReference(catalog, reference) {
  if (object(reference) && reference.members.length) return { id: reference.id, members: [...reference.members].sort() };
  const project = resolveTodoProject(catalog, reference);
  const id = referenceId(reference), anchored = project && createProjectReference(project, id);
  return anchored?.members.length ? anchored : id;
}
export const sameTodoProjectReference = (one, two) => JSON.stringify(one) === JSON.stringify(two);
