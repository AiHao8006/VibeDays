import test from 'node:test';
import assert from 'node:assert/strict';
import { harness } from './helpers/web-app.mjs';

// The fixture DOM has no layout; model only the heading summary's clamp.
function clampSummaries(f) {
  const prototype = Object.getPrototypeOf(f.nodes.get('bubbles'));
  const state = { clipped: true };
  Object.defineProperty(prototype, 'scrollHeight', { configurable: true, get() { return this.className === 'bubble-brief' ? state.clipped ? 72 : 48 : this._scrollHeight; }, set(value) { this._scrollHeight = value; } });
  Object.defineProperty(prototype, 'clientHeight', { configurable: true, get() { return this.className === 'bubble-brief' ? 48 : this._clientHeight; }, set(value) { this._clientHeight = value; } });
  return state;
}
const opened = f => f.nodes.get('bubbles').querySelector('.bubble.expanded .bubble-detail');

test('an opened bubble shows a summary cut short by its two-line heading in full, once', async () => {
  for (const windowWidth of [1200, 390]) {
    const f = await harness({ uiLanguage: 'en', windowWidth, viewportWidth: windowWidth === 390 ? 348 : 800 });
    const clamp = clampSummaries(f);
    const day = f.session.timeline.days.at(-1), project = day.projects[0];
    assert.ok(project.brief, 'the fixture diary has a summary');
    await f.session.toggleBubble(day.date, project);
    let body = opened(f);
    assert.ok(body);
    assert.equal(body.children[0].className, 'manual-diary-text bubble-full-brief');
    assert.equal(body.children[0].textContent, project.brief);
    assert.equal(body.querySelectorAll('.bubble-full-brief').length, 1);
    assert.equal(body.children[0].attributes.dir, 'auto');
    clamp.clipped = false;
    await f.session.poll(true);
    await f.session.toggleBubble(day.date, project); await f.session.toggleBubble(day.date, project);
    body = opened(f);
    assert.ok(body);
    assert.equal(body.querySelectorAll('.bubble-full-brief').length, 0, 'a summary that fits its heading is not repeated');
  }
});
