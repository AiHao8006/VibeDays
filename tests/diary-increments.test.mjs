import test from 'node:test';
import assert from 'node:assert/strict';
import { applyHumanContent, captureSourceBaseline, humanContentRevision, incrementalContent, incrementalEntries, sourceBaselineFor, validSourceBaseline, validUserIncrement, composeHumanItems } from '../core/diary-increments.mjs';

const entry = (source, patch = {}) => ({ source_id: source, project_id: 'project', member_key: source + '/project', brief: 'Earlier synopsis', work: ['An old task'], results: [], blockers: [], next_steps: [], source_refs: ['original-session'], ...patch });
const original = baseline => ({ project_id: 'project-canonical', date: '2026-10-25', summary: '  My original paragraph.\n\nDo not rewrite this.  ', work: ['My own task', 'My own task'], results: [], blockers: [], next_steps: [], source_baseline: baseline, version: { updated_at: '2026-10-25T01:00:00.000Z' } });

test('new agent facts join the human original without reintroducing removed facts or changing source data', () => {
  const old = entry('agent-one'), baseline = captureSourceBaseline([old]), row = original(baseline);
  const next = entry('agent-two', { brief: 'Additional work', work: ['An old task', 'A new task'], results: ['A new result'], source_refs: ['new-session'] });
  const sources = [old, next], bytes = JSON.stringify({ sources, row });
  const effective = applyHumanContent({ project_id: row.project_id, sourceEntries: sources }, row);
  assert.ok(effective.brief.startsWith(row.summary + '\n\n'));
  assert.deepEqual(effective.work, ['My own task', 'My own task', 'A new task']);
  assert.deepEqual(effective.results, ['A new result']);
  assert.equal(effective.work.includes('An old task'), false);
  assert.equal(JSON.stringify({ sources, row }), bytes);
  assert.deepEqual(applyHumanContent({ project_id: row.project_id, sourceEntries: sources }, row), effective, 'a repeat read is idempotent');
});

test('a source synopsis rewrite is not a new fact, but same-session details and extended brief text can be added', () => {
  const old = entry('agent-one'), baseline = captureSourceBaseline([old]);
  assert.equal(incrementalEntries([entry('agent-one', { brief: 'A different wording of earlier work' })], baseline).length, 0);
  const detail = incrementalContent(incrementalEntries([entry('agent-one', { work: ['An old task', 'A same-session new task'] })], baseline));
  assert.deepEqual(detail.work, ['A same-session new task']);
  const extended = incrementalContent(incrementalEntries([entry('agent-one', { brief: old.brief + '; A new observation' })], baseline));
  assert.equal(extended.brief, 'A new observation');
});

test('a deleted or corrected detail cannot return by changing its old category or endpoint', () => {
  const old = entry('agent-one'), baseline = captureSourceBaseline([old]);
  for (const source of ['agent-one', 'agent-two']) {
    const moved = entry(source, { work: [], results: ['An old task'], source_refs: ['new-session'] });
    assert.deepEqual(incrementalContent(incrementalEntries([moved], baseline)).results, []);
    const row = { ...original(baseline), items: [], summary_user_modified: false };
    assert.deepEqual(applyHumanContent({ sourceEntries: [moved] }, row).items, []);
  }
});

test('a new reference and rewritten synopsis do not append old facts to a human summary', () => {
  const old = entry('agent-one'), baseline = captureSourceBaseline([old]);
  const rewritten = entry('agent-one', { brief: 'The same old task reworded', source_refs: ['original-session', 'new-session'] });
  assert.deepEqual(incrementalEntries([rewritten], baseline), []);
  const row = { ...original(baseline), items: [], summary_user_modified: true };
  assert.equal(applyHumanContent({ sourceEntries: [rewritten] }, row).brief, row.summary);
});

test('model additions cannot reintroduce a removed baseline detail or duplicate a saved item', () => {
  const row = { ...original(captureSourceBaseline([entry('agent-one')])), items: [{ id: 'keep', text: 'My exact task', source_members: [], user_modified: true }] };
  const addition = (id, text) => ({ id, text, source_members: ['agent-two/project'], user_modified: false });
  const fresh = addition('fresh', 'An actual new task');
  assert.deepEqual(composeHumanItems(row, [addition('old', 'An old task'), addition('copy', 'My exact task'), fresh, addition('repeat', fresh.text)]), [...row.items, fresh]);
  const increment = { base_revision: humanContentRevision(row), brief: 'An old task', work: ['An old task'], results: [], blockers: [], next_steps: [], source_refs: [], items: [addition('old', 'An old task')] };
  const shown = applyHumanContent({ sourceEntries: [entry('agent-one')], user_increment: increment }, row);
  assert.deepEqual(shown.work, row.items.map(item => item.text));
  assert.deepEqual(shown.results, []);
  assert.equal(shown.brief, row.summary);
});

test('a saved incremental model result is bound to the exact human original and stale results fall back to current additions', () => {
  const old = entry('agent-one'), row = original(captureSourceBaseline([old])), next = entry('agent-two', { brief: 'New work', work: ['New work'] });
  const increment = { base_revision: humanContentRevision(row), brief: 'A concise model addition', work: ['New work'], results: [], blockers: [], next_steps: [], source_refs: ['ref-one'] };
  assert.equal(validUserIncrement(increment, ['ref-one']), true);
  assert.equal(validUserIncrement({ ...increment, source_refs: ['foreign'] }, ['ref-one']), false);
  assert.equal(validUserIncrement(null, []), false);
  assert.equal(validUserIncrement({ ...increment, secret: 'unexpected' }, ['ref-one']), false);
  const project = { project_id: row.project_id, sourceEntries: [old, next], user_increment: increment };
  assert.equal(applyHumanContent(project, row).brief, row.summary + '\n\nA concise model addition');
  const revised = { ...row, summary: 'New human original' };
  const shown = applyHumanContent(project, revised);
  assert.equal(shown.brief, 'New human original\n\nNew work');
  assert.equal(shown.brief.includes('A concise model addition'), false);
});

test('legacy baselines use a verified pre-edit snapshot without names or source-writer guesses', () => {
  const row = original(undefined); delete row.source_baseline;
  const old = entry('agent-one'), fresh = entry('agent-two', { brief: 'Fresh agent activity', work: ['Fresh agent activity'], generated_at: '2026-10-25T02:00:00.000Z' });
  const versions = [{ manifest: { generated_at: '2026-10-25T00:00:00.000Z' }, days: [{ date: row.date, projects: [{ project_id: row.project_id, sourceEntries: [old] }] }] }];
  const baseline = sourceBaselineFor(row, [old, fresh], { versions });
  assert.deepEqual(baseline, captureSourceBaseline([old]));
  assert.deepEqual(incrementalEntries([old, fresh], baseline).map(value => value.source_id), ['agent-two']);
  assert.equal(validSourceBaseline(baseline), true);
  assert.equal(validSourceBaseline([...baseline, ...baseline]), false);
  assert.equal(validSourceBaseline([{ ...baseline[0], member: '../outside' }]), false);
});

test('ordered protected items survive source additions and regenerated summaries use the exact human revision', () => {
  const old = entry('agent-one'), fresh = entry('agent-two', { brief: 'Fresh work', work: ['Fresh work'] });
  const row = { ...original(captureSourceBaseline([old])), items: [{ id: 'human-one', text: 'Keep my words exactly', source_members: ['agent-one/project'], user_modified: true }], summary_user_modified: false };
  const increment = { base_revision: humanContentRevision(row), brief: 'Fresh work', summary: 'Regenerated from the corrected items', work: ['Fresh work'], results: [], blockers: [], next_steps: [], source_refs: [], items: [{ id: 'fresh-one', text: 'Fresh work', source_members: ['agent-two/project'], user_modified: false }] };
  const project = { sourceEntries: [old, fresh], user_increment: increment };
  assert.equal(validUserIncrement(increment, []), true);
  const shown = applyHumanContent(project, row);
  assert.equal(shown.brief, increment.summary);
  assert.deepEqual(shown.items, [...row.items, ...increment.items]);
  const locked = { ...row, summary_user_modified: true };
  const protectedSummary = applyHumanContent({ ...project, user_increment: { ...increment, base_revision: humanContentRevision(locked) } }, locked);
  assert.equal(protectedSummary.brief, row.summary + '\n\nFresh work');
  const changed = { ...row, items: [{ ...row.items[0], text: 'Another human revision' }] };
  assert.notEqual(humanContentRevision(changed), humanContentRevision(row));
  assert.equal(applyHumanContent(project, changed).items[0].text, 'Another human revision');
  assert.notEqual(applyHumanContent(project, changed).brief, increment.summary);
});

test('a brief-only new endpoint produces an attributed detail before overview regeneration', () => {
  const old = entry('agent-one'), row = { ...original(captureSourceBaseline([old])), items: [], summary_user_modified: false };
  const fresh = entry('agent-two', { brief: 'A new brief-only fact', work: [], source_refs: ['fresh-session'] });
  const shown = applyHumanContent({ sourceEntries: [old, fresh] }, row);
  assert.deepEqual(shown.items.map(item => [item.text, item.source_members, item.user_modified]), [['A new brief-only fact', ['agent-two/project'], false]]);
  assert.deepEqual(shown.work, ['A new brief-only fact']);
});
