import test from 'node:test';
import assert from 'node:assert/strict';
import { isPlaceholderProjectName } from '../shared/project-names.mjs';
import { prepareProjectNameReview } from '../core/project-name-review.mjs';

test('missing-title labels are recognized across languages, casing and display numbering', () => {
  for (const name of [
    'Standalone conversation', 'Unspecified conversation', 'Unnamed conversation',
    'Untitled conversation', 'Untitled', 'New chat', 'New conversation',
    '  UNSPECIFIED\tCONVERSATION  ', 'Ｕｎｔｉｔｌｅｄ', 'Unnamed project (2)',
    '未命名', '未命名会话', '未命名对话', '未指定会话', '新建聊天', '新对话',
    '未命名會話', '未命名對話', '無標題', '无标题', '未命名项目 2',
  ]) assert.equal(isPlaceholderProjectName(name), true, name);
});

test('real topic names containing missing-title words remain readable names', () => {
  for (const name of [
    'Fix unnamed conversation titles', 'Untitled document recovery',
    'New chat onboarding', '未命名会话修复', '会话自动命名', '问候交流',
    'Agent quota accounting', 'Standalone application', '', null, 42,
  ]) assert.equal(isPlaceholderProjectName(name), false, String(name));
});

test('matching default titles never propose merging independent conversations', () => {
  for (const name of ['Standalone conversation', 'Unspecified conversation', '未命名会话', 'Untitled']) {
    const projects = [0, 1].map(index => ({
      member_key: `source-${index}/project-native`, source_id: `source-${index}`,
      name, kind: 'unknown', paths: [], briefs: [{ date: '2026-10-01', brief: `Independent synthetic task ${index}` }],
    }));
    const groups = projects.map(project => ({ name: 'Readable task', members: [project.member_key] }));
    assert.equal(prepareProjectNameReview({ projects }, groups, 131072), null, name);
  }
});
