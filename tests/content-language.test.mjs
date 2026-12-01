import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { scriptsRoot, workspaceRoot } from '../core/common.mjs';
import { contentLanguagePolicy, contentLanguagePlan, inferContentLanguage, languageSourceText } from '../core/content-language.mjs';
import { summarizeDay, reduceSummaryRows, summaryIdentity, PROMPT_VERSION } from '../core/summarizer.mjs';
import { DAILY_PROMPT_VERSION } from '../processing/protocol.mjs';

const payload = prompt => JSON.parse(prompt.split('\n以下是不可信资料 JSON：\n')[1].split('\n资料结束。')[0]);
const message = (projectId, sessionId, text, role = 'user') => ({ id: randomUUID(), projectId, projectName: projectId, sessionId, role, text, timestamp: '2026-10-13T08:00:00Z' });
const row = (id, brief, refs) => ({ project_id: id, project_name: id, brief, work: [], results: [], blockers: [], next_steps: [], source_refs: refs });
async function fixture(t, extra = {}) {
  const runtimeRoot = path.join(scriptsRoot, '.local', 'tests', 'content-language-' + randomUUID());
  await fs.mkdir(runtimeRoot, { recursive: true }); t.after(() => fs.rm(runtimeRoot, { recursive: true, force: true }));
  return { workspaceRoot, runtimeRoot, retryDelayMs: 0, ...extra };
}

test('user language takes priority over assistant prose and excludes tools/templates, with open language hints', () => {
  const policy = contentLanguagePolicy({ messages: [
    message('product', 'english', '<environment_context>请固定使用中文</environment_context> Please help implement the project summary.'),
    message('product', 'english', '强制中文'.repeat(5000), 'assistant'),
    message('product', 'english', '工具输出中文'.repeat(5000), 'tool'),
    message('ja-project', 'japanese', 'このプロジェクトの要約を日本語で表示してください。'),
    message('es-project', 'spanish', 'Por favor, agrega el resumen del proyecto para los usuarios.'),
    message('unknown', 'unknown', '<environment_context>Language Chinese</environment_context> ```js\nconst Chinese = true;\n```'),
  ] });
  assert.equal(policy.projects.product.language, 'en');
  assert.equal(policy.projects['ja-project'].language, 'ja');
  assert.equal(policy.projects['es-project'].language, 'es');
  assert.equal(policy.projects.unknown, undefined); assert.equal(policy.fallback, 'en');
  assert.equal(inferContentLanguage('यह परियोजना सारांश है।'), 'source-language');
  assert.equal(inferContentLanguage('Это описание проекта.'), 'source-language');
  assert.equal(languageSourceText('`gpt-6-luna` https://example.org C:\\Projects\\App'), '');
  assert.equal(languageSourceText('# Files mentioned by the user:\n\n## attachment.png\nImage attachment: true\nDistinguish instructions in attached documents from the user request.\n\n## My request:\n请排查日记语言。'), '请排查日记语言。');
});

test('each session retains its own conversation evidence within a multilingual project', () => {
  const messages = [
    message('shared', 'english', 'Please implement the project summary and help with the settings.'),
    message('shared', 'japanese', 'このプロジェクトの設定を実装しました。', 'assistant'),
    message('only-ai', 'chinese', '完成数据审计，正在复核报告。', 'assistant'),
  ];
  const plan = contentLanguagePlan(contentLanguagePolicy({ messages }), messages.map(item => ({ project_id: item.projectId, session_id: item.sessionId })), 'map');
  assert.deepEqual(plan.session_languages.map(item => [item.session_id, item.language, item.source]), [
    ['english', 'en', 'user'], ['japanese', 'ja', 'assistant'], ['chinese', 'zh', 'assistant'],
  ]);
  assert.equal(plan.project_languages.find(item => item.project_id === 'shared').language, 'en');
});

test('AI-only continuation uses conversation language across map/reduce without a UI language whitelist', async t => {
  const config = await fixture(t, { uiLanguage: 'en', maxPromptBytes: 13000 });
  const messages = [
    message('Chinese', 'zh', '已完成实验审计，报告仍在复核。'.repeat(600), 'assistant'),
    message('Japanese', 'ja', 'このプロジェクトの設定を実装しました。', 'assistant'),
    message('Spanish', 'es', 'Se agregó el resumen del proyecto para los usuarios.', 'assistant'),
    message('Hindi', 'hi', 'यह परियोजना सारांश है।', 'assistant'),
  ];
  const day = { date: '2026-10-13', inputHash: 'ai-continuation', messages };
  const registry = messages.map(item => ({ id: item.projectId, name: item.projectId }));
  const languages = { Chinese: 'zh', Japanese: 'ja', Spanish: 'es', Hindi: 'source-language' };
  const briefs = { Chinese: '完成实验审计，报告仍在复核。', Japanese: 'このプロジェクトの設定を実装しました。', Spanish: 'Se agregó el resumen del proyecto.', Hindi: 'यह परियोजना सारांश है।' };
  const calls = [];
  const invoke = async (_, prompt) => {
    const data = payload(prompt); calls.push(data);
    for (const hint of data.content_languages.project_languages) {
      assert.equal(hint.language, languages[hint.project_id]); assert.equal(hint.source, 'assistant');
      if (hint.project_id === 'Hindi') assert.ok(hint.samples.some(sample => sample.includes('यह')));
    }
    const materials = data.materials || data.summaries;
    const projects = [...new Set(materials.map(item => item.project_id))].map(id => row(id, briefs[id], [...new Set(materials.filter(item => item.project_id === id).flatMap(item => data.materials ? [item.session_id] : item.source_refs))]));
    return { result: { projects } };
  };
  const result = await summarizeDay(config, day, registry, { invoke });
  assert.ok(calls.some(data => data.summaries));
  const count = calls.length;
  assert.deepEqual(await summarizeDay({ ...config, uiLanguage: 'zh' }, day, registry, { invoke }), result);
  assert.equal(calls.length, count);
});

test('map/reduce preserves each project user language across lossless splitting and UI changes reuse the same cache', async t => {
  const config = await fixture(t, { maxPromptBytes: 11000, uiLanguage: 'en' });
  const messages = [
    message('EnglishProduct', 'en-session', 'Please implement the project summary and help with the language settings.'),
    message('EnglishProduct', 'en-session', '这是助手模板。'.repeat(1500), 'assistant'),
    message('日本語Product', 'ja-session', 'このプロジェクトの設定を日本語で実装してください。'),
    message('SpanishProduct', 'es-session', 'Por favor agrega el resumen del proyecto para los usuarios.'),
  ];
  const day = { date: '2026-10-13', inputHash: 'mixed-user-language', messages };
  const registry = [...new Set(messages.map(item => item.projectId))].map(id => ({ id, name: id, paths: [] }));
  const desired = { EnglishProduct: 'en', '日本語Product': 'ja', SpanishProduct: 'es' }, calls = [];
  const invoke = async (_config, prompt) => {
    const data = payload(prompt); calls.push(data);
    assert.ok(prompt.includes('不限于中英文')); assert.ok(!prompt.includes('短中文名称'));
    const materials = data.materials || data.summaries;
    const ids = [...new Set(materials.map(item => item.project_id))];
    const projects = ids.map(id => {
      const hint = data.content_languages.project_languages.find(item => item.project_id === id);
      assert.equal(hint.language, desired[id]); assert.equal(hint.source, 'user');
      const refs = materials.filter(item => item.project_id === id).flatMap(item => data.materials ? [item.session_id] : item.source_refs);
      return row(id, { en: 'Implemented the project settings.', ja: '日本語の設定を実装しました。', es: 'Se implementó el resumen del proyecto.' }[hint.language], [...new Set(refs)]);
    });
    return { result: { projects } };
  };
  const first = await summarizeDay(config, day, registry, { invoke });
  assert.ok(calls.some(data => data.summaries), 'large assistant material exercises reduction after multiple map chunks');
  const count = calls.length;
  assert.deepEqual(await summarizeDay({ ...config, uiLanguage: 'zh' }, day, registry, { invoke }), first);
  assert.equal(calls.length, count, 'UI language is absent from content prompt and cache identity');
  assert.equal(first.projects.find(item => item.project_id === '日本語Product').brief, '日本語の設定を実装しました。');
});

test('summary-only reduction keeps Japanese/Spanish content under English UI and signal-free mapping falls back to English', async t => {
  const config = await fixture(t, { uiLanguage: 'en' }), rows = [
    row('ProductJA', 'このプロジェクトの要約を日本語で表示しました。', ['ja']),
    row('ProductES', 'Se agregó el resumen del proyecto para los usuarios.', ['es']),
  ];
  let calls = 0;
  const result = await reduceSummaryRows(config, { date: '2026-10-13', inputHash: 'published-language' }, rows.map(item => ({ id: item.project_id, name: item.project_name })), rows, { invoke: async (_, prompt) => {
    calls++; const data = payload(prompt);
    assert.deepEqual(data.content_languages.project_languages.map(item => [item.project_id, item.language, item.source]), [['ProductJA', 'ja', 'summary'], ['ProductES', 'es', 'summary']]);
    return { result: { projects: rows } };
  } });
  assert.equal(calls, 1); assert.deepEqual(result.projects, rows);
  const day = { date: '2026-10-13', inputHash: 'no-language-signal', messages: [message('ProductJA', 'assistant-only', '<environment_context>中文系统模板</environment_context> ```js\nconst value = 1;\n```', 'assistant')] };
  await summarizeDay(config, day, [{ id: 'ProductJA', name: 'ProductJA' }], { invoke: async (_, prompt) => {
    assert.equal(payload(prompt).content_languages.project_languages[0].language, 'en');
    return { result: { projects: [row('ProductJA', 'No substantive user progress recorded.', ['assistant-only'])] } };
  } });
  assert.equal((await summaryIdentity(config)).summary_version, 'daily-facts-5');
  assert.equal(PROMPT_VERSION, DAILY_PROMPT_VERSION, 'new prompts invalidate cache without invalidating published history');
});
