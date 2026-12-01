import test from 'node:test';
import assert from 'node:assert/strict';
import { diaryDetailText, diaryItemText, diaryItemSources, hasMultipleDiarySources } from '../web/diary-source-labels.js';

const fixture = () => ({ sourceEntries: [
  { source_id: 'win', project_id: 'p', member_key: 'win/p', producer: 'codex', work: ['Built thing'], results: ['Passed checks'] },
  { source_id: 'linux', project_id: 'p', member_key: 'linux/p', producer: 'codex', work: ['Ran test'], results: ['Passed checks'] },
], source_labels: { 'win/p': 'win-codex', 'linux/p': 'linux-codex' } });

test('explicit item provenance labels each rewritten detail and its true union without changing content', () => {
  const project = fixture();
  project.item_sources = { work: [['win/p'], ['linux/p'], ['win/p', 'linux/p']] };
  assert.equal(diaryDetailText(project, 'work', 0, 'Rewritten implementation'), 'Rewritten implementation（win-codex）');
  assert.equal(diaryDetailText(project, 'work', 1, 'Rewritten test'), 'Rewritten test（linux-codex）');
  assert.equal(diaryDetailText(project, 'work', 2, 'Combined result'), 'Combined result（linux-codex、win-codex）');
  assert.equal(project.sourceEntries[0].work[0], 'Built thing');
});

test('legacy facts use exact same-field evidence and expose unknown restatements without guessing all sources', () => {
  const project = fixture();
  assert.equal(diaryDetailText(project, 'work', 0, 'Built\u00a0thing'), 'Built\u00a0thing（win-codex）');
  assert.equal(diaryDetailText(project, 'results', 0, 'Passed checks'), 'Passed checks（linux-codex、win-codex）');
  assert.equal(diaryDetailText(project, 'work', 0, 'Passed checks', { unconfirmed: '来源未确认' }), 'Passed checks（来源未确认）');
  assert.equal(diaryDetailText(project, 'work', 0, 'Completely new wording'), 'Completely new wording（source unconfirmed）');
});

test('legacy attribution preserves semantic differences between compatibility characters', () => {
  const project=fixture();project.sourceEntries[0].work=['Calculate 10²'];project.sourceEntries[1].work=['Calculate 102'];
  assert.equal(diaryDetailText(project,'work',0,'Calculate 10²'),'Calculate 10²（win-codex）');
  assert.equal(diaryDetailText(project,'work',1,'Calculate 102'),'Calculate 102（linux-codex）');
  project.sourceEntries[0].work=['Café'];project.sourceEntries[1].work=['Other fact'];
  assert.equal(diaryDetailText(project,'work',0,'Cafe\u0301'),'Cafe\u0301（win-codex）','canonical Unicode equivalents remain literal evidence');
});

test('invalid or foreign item provenance cannot attach an unverified source label', () => {
  const project = fixture();
  for (const selected of [[], ['outside/p'], ['win/p', 'win/p'], 'win/p']) {
    project.item_sources = { work: [selected] };
    assert.equal(diaryDetailText(project, 'work', 0, 'Built thing'), 'Built thing（source unconfirmed）');
  }
});

test('a single endpoint and human-edited detail retain exact text with no source suffix', () => {
  const project = fixture(), single = { ...project, sourceEntries: [project.sourceEntries[0], { ...project.sourceEntries[0], project_id: 'other' }] };
  assert.equal(hasMultipleDiarySources(single), false);
  assert.equal(diaryDetailText(single, 'work', 0, 'Built thing'), 'Built thing');
  assert.equal(diaryDetailText({ ...project, edited: true }, 'work', 0, 'Human wording'), 'Human wording');
  assert.equal(diaryDetailText({ ...project, manual: true }, 'work', 0, 'Manual wording'), 'Manual wording');
});

test('original detail has its own endpoint attribution and missing OS evidence never inherits the viewer', () => {
  const project = fixture();
  assert.equal(diaryDetailText(project, 'work', 0, 'Built thing (real note)', { entry: project.sourceEntries[0] }), 'Built thing (real note)（win-codex）');
  delete project.source_labels;
  assert.equal(diaryDetailText(project, 'work', 0, 'Built thing'), 'Built thing（codex-2）');
});

test('flat detail items always show verified sources and keep human additions distinct', () => {
  const project=fixture();
  assert.equal(diaryItemText(project,{text:'One endpoint',source_members:['win/p']}),'One endpoint (win-codex)');
  assert.equal(diaryItemText(project,{text:'Both endpoints',source_members:['win/p','linux/p']}),'Both endpoints (linux-codex, win-codex)');
  assert.equal(diaryItemText(project,{text:'Edited wording',source_members:['win/p'],user_modified:true}),'Edited wording (win-codex)');
  assert.equal(diaryItemText(project,{text:'Human addition',source_members:[],user_modified:true},{user:'用户'}),'Human addition (用户)');
  assert.equal(diaryItemText(project,{text:'Unknown',source_members:['foreign/p']}),'Unknown (source unconfirmed)');
  assert.equal(diaryItemSources({}, {source_members:['win/p'],source_labels:['win-codex']}),'win-codex');
});
