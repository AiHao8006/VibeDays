import test from 'node:test';
import assert from 'node:assert/strict';
import { projectReferencePresentation, resolveProjectReference } from '../web/project-reference.js';

const reference = { id: 'project-old', members: ['source-a/one', 'source-b/two', 'source-c/three'] };
const projects = [
  { id: 'project-first', name: 'Diary', members: ['source-b/two', 'source-c/three'] },
  { id: 'project-second', name: 'Diary', members: ['source-a/one'] },
];

test('complete split references can share a readable heading and timeline color while strict identity stays unresolved', () => {
  const catalog = { projects, aliases: { 'project-old': 'project-second' } };
  assert.equal(resolveProjectReference(reference, catalog), null);
  assert.deepEqual(projectReferencePresentation(reference, catalog), { name: 'Diary', colorId: 'project-first', state: 'split' });
  assert.deepEqual(projectReferencePresentation(reference, { ...catalog, projects: [...projects].reverse() }), { name: 'Diary', colorId: 'project-second', state: 'split' });
});

test('different, missing or ambiguous current member targets use only an exact verified historical descriptor', () => {
  const historical = { id: reference.id, name: 'Earlier diary name', members: reference.members };
  const expected = { name: 'Earlier diary name', colorId: null, state: 'historical' };
  for (const current of [[{ ...projects[0], name: 'Separate project' }, projects[1]], [projects[1]], [...projects, { id: 'duplicate-target', name: 'Diary', members: ['source-a/one'] }]]) {
    assert.equal(resolveProjectReference(reference, { projects: current }), null);
    assert.deepEqual(projectReferencePresentation(reference, { projects: current, reference_projects: [historical] }), expected);
  }
  assert.equal(projectReferencePresentation(reference, { projects: [], reference_projects: [{ ...historical, members: ['source-a/one'] }] }).state, 'unavailable');
  assert.equal(projectReferencePresentation(reference, { projects: [], reference_projects: [{ ...historical, id: 'other-project' }] }).state, 'unavailable');
});

test('legacy shorthand follows the newest verified historical name and opaque identifiers never become labels', () => {
  assert.deepEqual(projectReferencePresentation('project-old', { projects: [], reference_projects: [{ id: 'project-old', name: 'Newest name' }, { id: 'project-old', name: 'Older name' }] }), { name: 'Newest name', colorId: null, state: 'historical' });
  const opaque = 'project-' + 'a'.repeat(24);
  assert.deepEqual(projectReferencePresentation(opaque, { projects: [{ id: opaque, name: opaque }] }), { name: null, colorId: null, state: 'unavailable' });
  assert.deepEqual(projectReferencePresentation(reference, { projects: [], reference_projects: [{ id: reference.id, name: opaque, members: reference.members }] }), { name: null, colorId: null, state: 'unavailable' });
});

test('legitimate human labels remain readable even when they happen to equal a simple project ID', () => {
  for (const name of ['a', 'b', 'custom-project']) {
    assert.deepEqual(projectReferencePresentation(name, { projects: [{ id: name, name }] }), { name, colorId: name, state: 'resolved' });
  }
});

test('legacy memberless references derive one name and timeline color from exact verified historical membership without changing strict identity', () => {
  const historical = { id: reference.id, name: 'Earlier diary name', members: reference.members };
  for (const legacy of [reference.id, { id: reference.id, members: [] }]) {
    const catalog = { projects, reference_projects: [historical] };
    assert.equal(resolveProjectReference(legacy, catalog), null);
    assert.deepEqual(projectReferencePresentation(legacy, catalog), { name: 'Diary', colorId: 'project-first', state: 'split' });
    assert.deepEqual(legacy, typeof legacy === 'string' ? reference.id : { id: reference.id, members: [] });
    const staleAlias = { ...catalog, aliases: { [reference.id]: 'project-second' } };
    assert.equal(resolveProjectReference(legacy, staleAlias).id, 'project-second');
    assert.deepEqual(projectReferencePresentation(legacy, staleAlias), { name: 'Diary', colorId: 'project-first', state: 'split' }, 'presentation checks the whole historical membership instead of selecting the old alias branch');
  }
});

test('historical hydration never guesses by a shared name or changes a differing explicit member set', () => {
  const historical = { id: reference.id, name: 'Diary', members: reference.members };
  const unrelated = { ...historical, id: 'another-historical-id' };
  assert.deepEqual(projectReferencePresentation(reference.id, { projects, reference_projects: [unrelated] }), { name: null, colorId: null, state: 'unavailable' });
  const different = { id: reference.id, members: ['missing/native'] };
  assert.deepEqual(projectReferencePresentation(different, { projects, reference_projects: [historical] }), { name: null, colorId: null, state: 'unavailable' });
  const renamedBranches = [{ ...projects[0], name: 'Diary frontend' }, { ...projects[1], name: 'Diary processing' }];
  assert.deepEqual(projectReferencePresentation(reference.id, { projects: renamedBranches, reference_projects: [historical] }), { name: 'Diary', colorId: null, state: 'historical' });
  assert.deepEqual(projectReferencePresentation(reference.id, { projects: [projects[0]], reference_projects: [historical] }), { name: 'Diary', colorId: 'project-first', state: 'historical' });
});

test('malformed references cannot hydrate readable historical names or colors through an otherwise matching ID', () => {
  const catalog = { projects, reference_projects: [{ id: reference.id, name: 'Diary', members: reference.members }] };
  for (const malformed of [{ id: reference.id }, { id: reference.id, members: 'source/one' }, { id: reference.id, members: ['invalid-member'] }, { id: reference.id, members: ['source/one', 'source/one'] }, { id: reference.id, members: [{ source_id: 'source', project_id: 'one' }] }, { id: reference.id, members: ['source/one\n'] }, { id: reference.id, members: [], name: 'Injected name' }, { id: reference.id + '\n', members: [] }]) {
    assert.deepEqual(projectReferencePresentation(malformed, catalog), { name: null, colorId: null, state: 'unavailable' });
  }
});

test('fresh historical presentations recover color from a surviving same-name member branch when other members are missing', () => {
  const historical = { id: reference.id, name: 'Diary', members: reference.members };
  const catalog = { projects: [projects[1]], reference_projects: [historical] };
  for (const saved of [reference, reference.id, { id: reference.id, members: [] }]) {
    assert.equal(resolveProjectReference(saved, catalog), null);
    assert.deepEqual(projectReferencePresentation(saved, catalog), { name: 'Diary', colorId: 'project-second', state: 'historical' });
  }
});

test('fresh historical presentations use the branch retaining the historical name and never borrow an unrelated namesake color', () => {
  const historical = { id: reference.id, name: 'Diary', members: reference.members };
  const unrelated = { id: 'unrelated-first', name: 'Diary', members: ['unrelated/native'] };
  const catalog = { projects: [unrelated, { ...projects[0], name: 'Diary frontend' }, projects[1]], reference_projects: [historical] };
  assert.equal(resolveProjectReference(reference, catalog), null);
  assert.deepEqual(projectReferencePresentation(reference, catalog), { name: 'Diary', colorId: 'project-second', state: 'historical' });
  assert.deepEqual(projectReferencePresentation(reference, { ...catalog, projects: [unrelated, { ...projects[0], name: 'Diary frontend' }] }), { name: 'Diary', colorId: null, state: 'historical' });
  const reusedId = { ...unrelated, id: reference.id };
  assert.deepEqual(projectReferencePresentation(reference.id, { projects: [reusedId], reference_projects: [historical] }), { name: 'Diary', colorId: null, state: 'historical' }, 'reused IDs without a source-member relationship cannot supply the old reference color');
  const ambiguousMember = { id: 'ambiguous-copy', name: 'Diary', members: ['source-a/one'] };
  assert.deepEqual(projectReferencePresentation(reference, { projects: [projects[1], ambiguousMember], reference_projects: [historical] }), { name: 'Diary', colorId: null, state: 'historical' }, 'a member that maps to two projects cannot establish a color association');
});
