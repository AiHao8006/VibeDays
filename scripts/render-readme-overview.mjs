// Development-only: compose the README overview image,
// docs/assets/vibedays-overview.{en,zh-CN}.webp. Code-drawn agents and the
// private repository lead to a real demo screenshot of the organizer's diary
// (docs/assets/overview-screenshot.{en,zh-CN}.webp). No vendor logos or diary data.
// Set AIDIARY_PLAYWRIGHT_MODULE, AIDIARY_SHARP_MODULE and AIDIARY_BROWSER_CHANNEL
// as for scripts/capture-demo.mjs when the default modules are unavailable.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { scriptsRoot } from '../shared/paths.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.AIDIARY_PLAYWRIGHT_MODULE || 'playwright');
const sharp = require(process.env.AIDIARY_SHARP_MODULE || 'sharp');

const assets = path.join(scriptsRoot, 'docs', 'assets');
const WIDTH = 1200, HEIGHT = 580, SCALE = 2;
const SHOT = { x: 546, y: 106, width: 628, height: 392, radius: 14 };
const INK = '#26262e', MUTED = '#80808c', ACCENT = '#4b4f78', TINT = '#eef0f8', EDGE = '#e6e6ec', ARROW = '#9c9cad';
const SERIF = 'Georgia, "Noto Serif CJK SC", "Source Han Serif SC", serif';
const SANS = '"Segoe UI", "Noto Sans CJK SC", "Microsoft YaHei", sans-serif';
const MONO = '"DejaVu Sans Mono", Consolas, monospace';

const COPY = {
  en: {
    agentsTitle: 'Your agents', agentsSub: 'on any of your computers', uploadOnly: 'Upload only · no AI',
    arrow1: 'sanitized text', repoTitle: 'Private repo', repoSub: 'on your own GitHub', arrow2: 'new chats',
    organizerTitle: 'One organizer writes your diary', organizerSub: 'on a Windows or Mac computer', organize: 'Upload and organize · with AI',
    chatgpt: 'ChatGPT web', desktop: 'desktop', laptop: 'laptop',
  },
  zh: {
    agentsTitle: '你的各个 Agent', agentsSub: '可以在不同电脑上', uploadOnly: '只上传 · 不调用 AI',
    arrow1: '脱敏文本', repoTitle: '私有仓库', repoSub: '在你自己的 GitHub 上', arrow2: '新增对话',
    organizerTitle: '一台整理端为你写日记', organizerSub: '在一台 Windows 或 Mac 电脑上', organize: '上传并整理 · AI 写日记',
    chatgpt: 'ChatGPT 网页', desktop: '台式机', laptop: '笔记本',
  },
};

const escape = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const tag = (name, attributes, content) => {
  const list = Object.entries(attributes).map(([key, value]) => `${key}="${escape(value)}"`).join(' ');
  return content === undefined ? `<${name} ${list}/>` : `<${name} ${list}>${content}</${name}>`;
};
const text = (x, y, value, attributes) => tag('text', { x, y, ...attributes }, escape(value));
const group = (transform, children) => tag('g', { transform }, children.join(''));
const middle = SHOT.y + SHOT.height / 2;

function heading(x, title, subtitle) {
  return text(x, 54, title, { 'font-family': SERIF, 'font-size': 24, 'font-weight': 700, fill: INK, 'text-anchor': 'middle' })
    + text(x, 81, subtitle, { 'font-family': SANS, 'font-size': 14.5, fill: MUTED, 'text-anchor': 'middle' });
}

function pill(x, width, label, filled) {
  return group(`translate(${x} 540)`, [
    tag('rect', { x: -width / 2, y: -19, width, height: 38, rx: 19, fill: filled ? ACCENT : '#e8e8ef' }),
    text(0, 5.5, label, { 'font-family': SANS, 'font-size': 15, 'font-weight': 700, fill: filled ? '#fff' : '#55556a', 'text-anchor': 'middle' }),
  ]);
}

function arrow(x1, x2, label) {
  return text((x1 + x2) / 2, middle - 14, label, { 'font-family': SANS, 'font-size': 13.5, fill: '#6d6d7a', 'text-anchor': 'middle' })
    + tag('line', { x1, y1: middle, x2, y2: middle, stroke: ARROW, 'stroke-width': 2, 'stroke-linecap': 'round', 'marker-end': 'url(#head)' });
}

// Generic glyphs only, no vendor logos.
const glyph = value => text(0, 5, value, { 'font-family': MONO, 'font-size': 14, 'font-weight': 700, fill: ACCENT, 'text-anchor': 'middle' });
const outline = d => tag('path', { d, fill: 'none', stroke: ACCENT, 'stroke-width': 2, 'stroke-linejoin': 'round' });

function agentChips(copy) {
  const chips = [
    ['Codex', copy.desktop, glyph('>_')],
    ['Cursor', copy.desktop, outline('M-6 -8 L7 1 L1 2.5 L-1.5 8.5 Z')],
    ['Claude Code', copy.laptop, glyph('{ }')],
    [copy.chatgpt, copy.laptop, outline('M-8 -6 h16 a3 3 0 0 1 3 3 v7 a3 3 0 0 1 -3 3 h-8 l-5 4 v-4 h-3 a3 3 0 0 1 -3 -3 v-7 a3 3 0 0 1 3 -3 z')],
  ];
  const height = 50, gap = 12, top = middle - (chips.length * height + (chips.length - 1) * gap) / 2;
  return chips.map(([name, device, icon], index) => group(`translate(30 ${top + index * (height + gap)})`, [
    tag('rect', { x: 0, y: 0, width: 220, height, rx: 12, fill: '#fff', stroke: EDGE, filter: 'url(#shadow)' }),
    tag('rect', { x: 10, y: 10, width: 30, height: 30, rx: 8, fill: TINT }),
    group('translate(25 25)', [icon]),
    text(50, 31, name, { 'font-family': SANS, 'font-size': 17, 'font-weight': 700, fill: INK }),
    text(208, 30, device, { 'font-family': SANS, 'font-size': 12.5, fill: '#9a9aa6', 'text-anchor': 'end' }),
  ])).join('');
}

function repository() {
  return group(`translate(402 ${middle}) scale(0.82)`, [
    tag('rect', { x: -63, y: -63, width: 126, height: 126, rx: 26, fill: '#fff', stroke: EDGE, filter: 'url(#shadow)' }),
    tag('path', { d: 'M-26 -34 h44 a6 6 0 0 1 6 6 v52 a4 4 0 0 1 -4 4 h-46 a8 8 0 0 1 -8 -8 v-46 a8 8 0 0 1 8 -8 z', fill: TINT, stroke: ACCENT, 'stroke-width': 3, 'stroke-linejoin': 'round' }),
    tag('path', { d: 'M-34 20 a8 8 0 0 1 8 -8 h50', fill: 'none', stroke: ACCENT, 'stroke-width': 3, 'stroke-linecap': 'round' }),
    tag('path', { d: 'M-16 -18 h22 M-16 -6 h14', stroke: ACCENT, 'stroke-width': 3, 'stroke-linecap': 'round' }),
    tag('circle', { cx: 30, cy: 30, r: 20, fill: ACCENT, stroke: '#fff', 'stroke-width': 4 }),
    tag('rect', { x: 21, y: 28, width: 18, height: 13, rx: 3, fill: '#fff' }),
    tag('path', { d: 'M24.5 28 v-4 a5.5 5.5 0 0 1 11 0 v4', fill: 'none', stroke: '#fff', 'stroke-width': 2.6 }),
  ]);
}

// The real demo capture: timeline, project notes and the companion chat.
function screenshot(dataUrl) {
  const frame = { x: SHOT.x, y: SHOT.y, width: SHOT.width, height: SHOT.height, rx: SHOT.radius };
  return tag('rect', { ...frame, fill: '#fff', filter: 'url(#shadow)' })
    + tag('image', { href: dataUrl, x: SHOT.x, y: SHOT.y, width: SHOT.width, height: SHOT.height, preserveAspectRatio: 'xMidYMid slice', 'clip-path': 'url(#shot)' })
    + tag('rect', { ...frame, fill: 'none', stroke: '#e1e1e8' });
}

function overview(locale, dataUrl) {
  const copy = COPY[locale];
  const defs = '<defs>'
    + '<filter id="shadow" x="-10%" y="-10%" width="120%" height="130%"><feDropShadow dx="0" dy="1.5" stdDeviation="2.2" flood-color="#1c1c40" flood-opacity="0.09"/></filter>'
    + `<marker id="head" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="9" markerHeight="9" orient="auto-start-reverse"><path d="M1 1 L8 5 L1 9" fill="none" stroke="${ARROW}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></marker>`
    + `<clipPath id="shot"><rect x="${SHOT.x}" y="${SHOT.y}" width="${SHOT.width}" height="${SHOT.height}" rx="${SHOT.radius}"/></clipPath>`
    + '</defs>';
  const shotCenter = SHOT.x + SHOT.width / 2;
  return tag('svg', { xmlns: 'http://www.w3.org/2000/svg', width: WIDTH, height: HEIGHT, viewBox: `0 0 ${WIDTH} ${HEIGHT}` }, [
    defs,
    tag('rect', { x: 0.5, y: 0.5, width: WIDTH - 1, height: HEIGHT - 1, rx: 22, fill: '#f5f5f8', stroke: '#e5e5eb' }),
    heading(140, copy.agentsTitle, copy.agentsSub), agentChips(copy), pill(140, 220, copy.uploadOnly, false),
    arrow(262, 336, copy.arrow1),
    heading(402, copy.repoTitle, copy.repoSub), repository(),
    arrow(468, 534, copy.arrow2),
    heading(shotCenter, copy.organizerTitle, copy.organizerSub), screenshot(dataUrl), pill(shotCenter, 300, copy.organize, true),
  ].join(''));
}

const browser = await chromium.launch({ channel: process.env.AIDIARY_BROWSER_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chromium'), headless: true });
try {
  const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT }, deviceScaleFactor: SCALE });
  for (const [locale, suffix] of [['en', 'en'], ['zh', 'zh-CN']]) {
    const capture = await fs.readFile(path.join(assets, `overview-screenshot.${suffix}.webp`));
    await page.setContent(`<!doctype html><html lang="${suffix}"><meta charset="utf-8"><style>html,body{margin:0;background:transparent}svg{display:block}</style>${overview(locale, `data:image/webp;base64,${capture.toString('base64')}`)}</html>`);
    await page.evaluate(async () => { await document.fonts.ready; await Promise.all([...document.images].map(image => image.decode?.())); });
    await page.waitForTimeout(200);
    const png = await page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: WIDTH, height: HEIGHT } });
    const file = path.join(assets, `vibedays-overview.${suffix}.webp`);
    await sharp(png).webp({ quality: 92, effort: 6 }).toFile(file);
    console.log(path.relative(scriptsRoot, file));
  }
} finally {
  await browser.close();
}
