import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { resolveLocale, createTranslator, dictionaries, browserLanguageOptions } from '../shared/i18n.js';
import { systemLanguageOptions } from '../shared/system-language.mjs';

test('Chinese requires both a language choice and installed font evidence; all defaults are English', () => {
  const fonts = { chineseFontAvailable: true };
  for (const tag of ['zh-CN', 'zh-TW', 'zh-Hant-HK']) {
    assert.equal(resolveLocale('auto', [tag]), 'en');
    assert.equal(resolveLocale('auto', [tag], fonts), 'zh');
    assert.equal(resolveLocale('zh', [tag], { chineseFontAvailable: false }), 'en');
  }
  for (const tags of [[], ['en-US'], ['ja-JP'], ['es-ES'], ['de-DE', 'zh-CN'], ['invalid_locale']]) assert.equal(resolveLocale('auto', tags), 'en');
  assert.equal(resolveLocale('zh', ['ja-JP'], fonts), 'zh');
  assert.equal(resolveLocale('zh', ['ja-JP']), 'en');
  assert.equal(resolveLocale('en', ['zh-CN'], fonts), 'en');
  assert.equal(resolveLocale('auto', ['en-US', 'zh-CN'], fonts), 'en');
});

test('browser font checks verify a local CJK font, fail closed and bound stalled probes', async () => {
  assert.deepEqual(await browserLanguageOptions({}), { chineseFontAvailable: false });
  for (const supported of [true, false]) {
    const view = { setTimeout, clearTimeout, FontFace: class { load() { return supported ? Promise.resolve(this) : Promise.reject(new Error('font unavailable')); } } };
    assert.deepEqual(await browserLanguageOptions(view), { chineseFontAvailable: supported });
  }
  let timeout, cleared;
  const view = { FontFace: class { load() { return new Promise(() => {}); } }, setTimeout(fn, ms) { assert.equal(ms, 200); timeout = fn; return 1; }, clearTimeout(id) { cleared = id; } };
  const check = browserLanguageOptions(view); timeout();
  assert.deepEqual(await check, { chineseFontAvailable: false });
  assert.equal(cleared, 1);
});

test('system font evidence comes from installed font files, never from locale alone', () => {
  const file = name => ({ name, isDirectory: () => false, isFile: () => true });
  const directory = name => ({ name, isDirectory: () => true, isFile: () => false });
  for (const platform of ['win32', 'darwin', 'linux']) {
    const options = { platform, home: '/synthetic-user', env: { LANG: 'zh_CN.UTF-8', WINDIR: '/synthetic-windows' } };
    assert.deepEqual(systemLanguageOptions({ ...options, readDirectory: () => [file('Arial.ttf')] }), { chineseFontAvailable: false });
    assert.deepEqual(systemLanguageOptions({ ...options, readDirectory: () => [file('NotoSansCJK-Regular.ttc')] }), { chineseFontAvailable: true });
    assert.deepEqual(systemLanguageOptions({ ...options, readDirectory: () => [file('MicrosoftYaHei.txt')] }), { chineseFontAvailable: false });
    assert.deepEqual(systemLanguageOptions({ ...options, readDirectory: () => { throw new Error('unavailable'); } }), { chineseFontAvailable: false });
  }
  assert.deepEqual(systemLanguageOptions({ platform: 'linux', readDirectory: name => name.endsWith('nested') ? [file('wqy-zenhei.ttc')] : [directory('nested')] }), { chineseFontAvailable: true });
});

test('translation keys cover both interfaces, with per-key English fallback', () => {
  assert.deepEqual(Object.keys(dictionaries.zh).sort(), Object.keys(dictionaries.en).sort());
  assert.equal(createTranslator('unknown')('diary'), 'VibeDays');
  for (const locale of ['en', 'zh']) {
    assert.equal(createTranslator(locale)('title'), 'VibeDays');
    assert.equal(createTranslator(locale)('diary'), 'VibeDays');
  }
  assert.equal(createTranslator('en')('bubbleLabel', { name: '日本語の計画', date: '2026-10-13', brief: '計画を更新した' }), '日本語の計画, 2026-10-13: 計画を更新した');
  assert.equal(createTranslator('zh')('conversations', { count: 3 }), '3 段对话');
});

test('the HTML shell uses the product name while the subtitle stays in both README files', async () => {
  const [html, english, chinese] = await Promise.all([
    fs.readFile(new URL('../web/index.html', import.meta.url), 'utf8'),
    fs.readFile(new URL('../README.md', import.meta.url), 'utf8'),
    fs.readFile(new URL('../README.zh-CN.md', import.meta.url), 'utf8'),
  ]);
  assert.match(html, /<title>VibeDays<\/title>/);
  assert.match(html, /<h1 id="diary-title">VibeDays<\/h1>/);
  for (const readme of [english, chinese]) {
    const subtitle = readme.match(/^# VibeDays\r?\n\r?\n\*\*([^*\r\n]+)\*\*/)?.[1];
    assert.ok(subtitle);
    assert.equal(html.includes(subtitle), false);
    assert.ok(Object.values(dictionaries).every(dictionary => !Object.values(dictionary).includes(subtitle)));
  }
});
