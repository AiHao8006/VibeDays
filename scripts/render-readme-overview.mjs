// Development-only: compose the README overview image,
// docs/assets/vibedays-overview.{en,zh-CN}.webp. Code-drawn agents, grouped on a
// desktop and a laptop, and the private repository lead to a real demo screenshot
// of the organizer's diary (docs/assets/overview-screenshot.{en,zh-CN}.webp).
// No vendor logos or diary data.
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
    chatgpt: 'ChatGPT web',
  },
  zh: {
    agentsTitle: '你的各个 Agent', agentsSub: '可以在不同电脑上', uploadOnly: '只上传 · 不调用 AI',
    arrow1: '脱敏文本', repoTitle: '私有仓库', repoSub: '在你自己的 GitHub 上', arrow2: '新增对话',
    organizerTitle: '一台整理端为你写日记', organizerSub: '在一台 Windows 或 Mac 电脑上', organize: '上传并整理 · AI 写日记',
    chatgpt: 'ChatGPT 网页',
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

// Monochrome, presentation-style computers: each screen shows the agents it runs.
const BEZEL = '#31323f', SCREEN = '#f3f4f9', KEYS = '#b9bac7';

function agentRows(x, y, width, height, agents) {
  const pad = 9, rowHeight = 42, gap = (height - 2 * pad - agents.length * rowHeight) / (agents.length - 1);
  return agents.map(([name, icon], index) => group(`translate(${x + pad} ${y + pad + index * (rowHeight + gap)})`, [
    tag('rect', { x: 0, y: 0, width: width - 2 * pad, height: rowHeight, rx: 9, fill: '#fff', stroke: EDGE }),
    tag('rect', { x: 6, y: 6, width: 30, height: 30, rx: 8, fill: TINT }),
    group('translate(21 21)', [icon]),
    text(46, 27, name, { 'font-family': SANS, 'font-size': 17, 'font-weight': 700, fill: INK }),
  ])).join('');
}

const groundShadow = (cx, y, rx) => tag('ellipse', { cx, cy: y, rx, ry: 4, fill: '#1c1c40', opacity: 0.13, filter: 'url(#blur)' });

function desktop(cx, top, agents) {
  const width = 224, bezel = 7, chin = 14, screenHeight = 120, x = cx - width / 2, bottom = top + bezel + screenHeight + chin;
  return groundShadow(cx, bottom + 31, 56)
    + tag('path', { d: `M${cx - 15} ${bottom - 2} L${cx + 15} ${bottom - 2} L${cx + 19} ${bottom + 25} L${cx - 19} ${bottom + 25} Z`, fill: 'url(#metal)' })
    + tag('rect', { x: cx - 50, y: bottom + 23, width: 100, height: 8, rx: 4, fill: 'url(#metal)', stroke: '#c3c4cf', 'stroke-width': 0.8 })
    + tag('rect', { x, y: top, width, height: bottom - top, rx: 12, fill: BEZEL, filter: 'url(#device)' })
    + tag('rect', { x: x + bezel, y: top + bezel, width: width - 2 * bezel, height: screenHeight, rx: 5, fill: SCREEN })
    + agentRows(x + bezel, top + bezel, width - 2 * bezel, screenHeight, agents)
    + tag('circle', { cx, cy: bottom - chin / 2, r: 1.8, fill: '#5d5f73' });
}

function laptop(cx, top, agents) {
  const width = 200, bezel = 6, chin = 9, screenHeight = 112, flare = 12, x = cx - width / 2, hinge = top + bezel + screenHeight + chin;
  const deck = 14, lip = 6, keyRow = (y, inset, height) => tag('line', {
    x1: x + inset, y1: y, x2: x + width - inset, y2: y, stroke: KEYS, 'stroke-width': height, 'stroke-dasharray': '9 2.6',
  });
  return groundShadow(cx, hinge + deck + lip + 1, width / 2 + flare - 10)
    + tag('rect', { x, y: top, width, height: hinge - top + 2, rx: 11, fill: BEZEL, filter: 'url(#device)' })
    + tag('rect', { x: x + bezel, y: top + bezel, width: width - 2 * bezel, height: screenHeight, rx: 5, fill: SCREEN })
    + agentRows(x + bezel, top + bezel, width - 2 * bezel, screenHeight, agents)
    + tag('circle', { cx, cy: top + bezel / 2, r: 1.4, fill: '#5d5f73' })
    + tag('path', { d: `M${x + 3} ${hinge} H${x + width - 3} L${x + width + flare} ${hinge + deck} H${x - flare} Z`, fill: 'url(#deck)' })
    + keyRow(hinge + 4, 8, 2.4) + keyRow(hinge + 9, -1, 3)
    + tag('path', { d: `M${x - flare} ${hinge + deck} H${x + width + flare} v${lip - 3} a3 3 0 0 1 -3 3 H${x - flare + 3} a3 3 0 0 1 -3 -3 z`, fill: '#c4c5d0' })
    + tag('rect', { x: cx - 17, y: hinge + deck, width: 34, height: 2.6, rx: 1.3, fill: '#a9aab8' });
}

function computers(copy) {
  const codex = ['Codex', glyph('>_')], cursor = ['Cursor', outline('M-6 -8 L7 1 L1 2.5 L-1.5 8.5 Z')];
  const claude = ['Claude Code', glyph('{ }')];
  const chatgpt = [copy.chatgpt, outline('M-8 -6 h16 a3 3 0 0 1 3 3 v7 a3 3 0 0 1 -3 3 h-8 l-5 4 v-4 h-3 a3 3 0 0 1 -3 -3 v-7 a3 3 0 0 1 3 -3 z')];
  return desktop(140, SHOT.y, [codex, cursor]) + laptop(140, 332, [claude, chatgpt]);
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
    + '<filter id="device" x="-15%" y="-15%" width="130%" height="140%"><feDropShadow dx="0" dy="4" stdDeviation="5" flood-color="#1c1c40" flood-opacity="0.16"/></filter>'
    + '<filter id="blur" x="-20%" y="-200%" width="140%" height="500%"><feGaussianBlur stdDeviation="3"/></filter>'
    + '<linearGradient id="metal" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#e3e4eb"/><stop offset="1" stop-color="#c9cad5"/></linearGradient>'
    + '<linearGradient id="deck" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#d4d5de"/><stop offset="1" stop-color="#e7e8ee"/></linearGradient>'
    + `<marker id="head" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="9" markerHeight="9" orient="auto-start-reverse"><path d="M1 1 L8 5 L1 9" fill="none" stroke="${ARROW}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></marker>`
    + `<clipPath id="shot"><rect x="${SHOT.x}" y="${SHOT.y}" width="${SHOT.width}" height="${SHOT.height}" rx="${SHOT.radius}"/></clipPath>`
    + '</defs>';
  const shotCenter = SHOT.x + SHOT.width / 2;
  return tag('svg', { xmlns: 'http://www.w3.org/2000/svg', width: WIDTH, height: HEIGHT, viewBox: `0 0 ${WIDTH} ${HEIGHT}` }, [
    defs,
    tag('rect', { x: 0.5, y: 0.5, width: WIDTH - 1, height: HEIGHT - 1, rx: 22, fill: '#f5f5f8', stroke: '#e5e5eb' }),
    heading(140, copy.agentsTitle, copy.agentsSub), computers(copy), pill(140, 220, copy.uploadOnly, false),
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
