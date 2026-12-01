import test from 'node:test';
import assert from 'node:assert/strict';
import { referenceId, projectMembers, createProjectReference, resolveProjectReference } from '../web/project-reference.js';

const source = (source_id, project_id) => ({ source_id, project_id });
const first = { id: 'display-first', name: 'Original name', sources: [source('codex-one', 'workspace-a')] };
const second = { id: 'display-second', name: 'Original name', sources: [source('cursor-two', 'workspace-b')] };

test('references capture sorted source identities without a duplicated display name', () => {
  const project = { id: 'integrated', name: 'Current title', members: ['cursor-two/workspace-b', 'codex-one/workspace-a'], sources: [source('codex-one', 'workspace-a')] };
  assert.deepEqual(createProjectReference(project), { id: project.id, members: ['codex-one/workspace-a', 'cursor-two/workspace-b'] });
  assert.deepEqual(createProjectReference(project, 'old-display-id'), { id: 'old-display-id', members: ['codex-one/workspace-a', 'cursor-two/workspace-b'] });
  assert.deepEqual(projectMembers({ sources: [source('codex-one', 'workspace-a'), source('codex-one', 'workspace-a')] }), ['codex-one/workspace-a']);
  assert.equal(referenceId('legacy-id'), 'legacy-id');
  assert.equal(referenceId({ id: 'bound-id', members: [] }), 'bound-id');
  assert.equal(referenceId(null), '');
  assert.deepEqual(createProjectReference({ id: 'legacy-project', name: 'Legacy project' }), { id: 'legacy-project', members: [] });
});

test('member references follow a rename and changed display ID even when the old ID is reused by another project', () => {
  const reference = createProjectReference(first);
  const renamed = { ...first, id: 'integration-replaced-id', name: 'Renamed current project' };
  const unrelated = { ...second, id: first.id };
  assert.equal(resolveProjectReference(reference, { projects: [unrelated, renamed] }), renamed);
  assert.deepEqual(reference, { id: first.id, members: ['codex-one/workspace-a'] }, 'resolution does not mutate a saved reference during polling');
});

test('member references follow a merge but refuse a split, missing member or ambiguous source identity', () => {
  const merged = { id: 'merged-current', name: 'Merged heading', members: [...projectMembers(first), ...projectMembers(second)] };
  assert.equal(resolveProjectReference(createProjectReference(first), { projects: [merged] }), merged);
  const reference = createProjectReference(merged);
  assert.equal(resolveProjectReference(reference, { projects: [first, second], aliases: { [merged.id]: first.id } }), null, 'an ID alias cannot override a split member set');
  assert.equal(resolveProjectReference(reference, { projects: [first], aliases: { [merged.id]: first.id } }), null, 'a surviving subset cannot claim the complete old project');
  assert.equal(resolveProjectReference(createProjectReference(first), { projects: [first, { ...first, id: 'another-project' }] }), null, 'one source identity cannot choose between multiple projects');
});

test('memberless legacy references resolve exact and validated historical aliases without matching names', () => {
  const catalog = { projects: [first, second], aliases: { 'discarded-merged-id': 'older-raw-id', 'older-raw-id': first.id } };
  assert.equal(resolveProjectReference(first.id, catalog), first);
  assert.equal(resolveProjectReference({ id: first.id, members: [] }, catalog), first);
  assert.equal(resolveProjectReference('discarded-merged-id', catalog), first);
  assert.equal(resolveProjectReference('Original name', catalog), null, 'equal display names do not establish identity');
  assert.equal(resolveProjectReference('retired-split-id', catalog), null);
  assert.equal(resolveProjectReference('cycle-a', { ...catalog, aliases: { 'cycle-a': 'cycle-b', 'cycle-b': 'cycle-a' } }), null);
  assert.equal(resolveProjectReference(first.id, { ...catalog, aliases: { [first.id]: second.id } }), first, 'an explicit current ID wins over an alias');
});

test('malformed member references cannot fall back to an otherwise valid project ID', () => {
  const catalog = { projects: [first] };
  for (const members of [null, 'codex-one/workspace-a', [''], ['codex-one'], ['codex-one/workspace-a/extra'], [{ source_id: 'codex-one', project_id: '' }]]) {
    assert.equal(resolveProjectReference({ id: first.id, members }, catalog), null);
  }
  assert.equal(resolveProjectReference(null, catalog), null);
  assert.equal(resolveProjectReference('toString', catalog), null, 'prototype properties are not aliases');
  assert.deepEqual(projectMembers(null), []);
});

test('source-qualified topic redirects resolve old references while new references capture canonical members only', () => {
  const old = { id: 'old-display', sources: [source('codex-one', 'topic-old')] };
  const reference = createProjectReference(old);
  const renamed = { id: 'new-display', name: 'Renamed topic', sources: [source('codex-one', 'topic-new')], identity_members: ['codex-one/topic-old'] };
  const otherSource = { id: 'another-source', name: 'Independent topic', sources: [source('cursor-two', 'topic-old')] };
  assert.equal(resolveProjectReference(reference, { projects: [renamed, otherSource] }), renamed);
  assert.equal(resolveProjectReference(createProjectReference(otherSource), { projects: [renamed, otherSource] }), otherSource);
  assert.deepEqual(createProjectReference(renamed), { id: 'new-display', members: ['codex-one/topic-new'] }, 'accepted aliases never bloat a new saved anchor');
  const merged = { id: 'merged', members: ['codex-one/topic-new', 'cursor-two/topic-new'], identity_members: ['codex-one/topic-old'] };
  assert.equal(resolveProjectReference(reference, { projects: [merged] }), merged);
  assert.equal(resolveProjectReference(reference, { projects: [renamed, { ...renamed, id: 'conflicting-branch' }] }), null, 'a redirected member claimed by two branches remains ambiguous');
  const complete = { id: 'older-group', members: ['codex-one/topic-old', 'cursor-two/topic-old'] };
  assert.equal(resolveProjectReference(complete, { projects: [renamed, otherSource] }), null, 'validated topic redirects do not collapse a true cross-source split');
  assert.equal(resolveProjectReference(complete, { projects: [renamed] }), null, 'a redirected surviving subset cannot stand in for the whole old group');
});
