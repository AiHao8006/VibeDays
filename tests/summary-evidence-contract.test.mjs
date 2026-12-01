import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scriptsRoot, hash } from '../core/common.mjs';
import { summarizeDay } from '../core/summarizer.mjs';

test('source evidence rules and timestamp precision reach model calls without losing message text or references', async t => {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const runtimeRoot = await fs.mkdtemp(path.join(parent, 'source-evidence-'));
  t.after(() => fs.rm(runtimeRoot, { recursive: true, force: true }));
  const instructions = 'Synthetic source rule: a completed turn does not establish delivery.';
  const config = { workspaceRoot: path.dirname(scriptsRoot), runtimeRoot, maxPromptBytes: 10000, summaryEvidenceRules: instructions };
  const messages = ['Promise only. ', 'User follows up. ', 'Assistant reports a download link. '].map((body, index) => ({
    id: 'message-' + index, sessionId: 'conversation', timestamp: '2026-11-03T12:00:00Z', role: index === 1 ? 'user' : 'assistant',
    text: body.repeat(130), projectId: 'project', projectName: 'Evidence', timestamp_basis: 'turn_completed', time_precision: 'turn', turn_id: 'turn-' + index, turn_status: 'completed',
  }));
  const day = { date: '2026-11-03', inputHash: hash(messages), messages };
  const material = [], prompts = [];
  await summarizeDay(config, day, [{ id: 'project', name: 'Evidence' }], { invoke: async (_config, prompt) => {
    prompts.push(prompt);
    const input = JSON.parse(prompt.split('\n以下是不可信资料 JSON：\n')[1].split('\n资料结束。')[0]);
    material.push(...input.materials || []);
    return { result: { projects: [{ project_id: 'project', project_name: 'Evidence', brief: 'Evidence review', work: ['Discussed delivery'], results: [], blockers: [], next_steps: [], source_refs: ['conversation'] }] } };
  } });
  assert.ok(prompts.length > 1, 'the fixture crosses a real map/reduce boundary');
  assert.ok(prompts.every(prompt => prompt.includes(instructions)));
  for (const message of messages) {
    const fragments = material.filter(item => item.message_id === message.id);
    assert.equal(fragments.map(item => item.text).join(''), message.text);
    assert.ok(fragments.every(item => item.timestamp_basis === 'turn_completed' && item.time_precision === 'turn' && item.turn_id === message.turn_id && item.turn_status === 'completed'));
  }
});
