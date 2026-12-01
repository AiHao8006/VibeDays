import test from 'node:test';
import assert from 'node:assert/strict';
import { mainTimelineMetrics } from '../web/timeline-model.js';
import { harness, project } from './helpers/web-app.mjs';

test('main rendering and jump navigation put tiny ongoing work before idle projects and standalone topics', async () => {
  for (const [windowWidth, uiLanguage] of [[1280, 'en'], [390, 'zh']]) {
    const viewportWidth = windowWidth === 390 ? 286 : 1124;
    const today = '2026-10-11';
    const f = await harness({ windowWidth, viewportWidth, uiLanguage, responseTransform(value, url) {
      if (!url.startsWith('/api/timeline')) return value;
      const segments = [
        { id: 'idle', project_id: 'idle', start: '2026-09-01', end: '2026-10-10' },
        { id: 'resumed', project_id: 'resumed', start: today, end: today },
        { id: 'topic', project_id: 'topic', start: today, end: today },
      ];
      value.project_catalog = [
        { ...project('idle'), activity_day_count: 30, first_active_day: '2026-09-01', last_active_day: '2026-10-10' },
        { ...project('resumed'), kind: 'external', activity_day_count: 2, first_active_day: '2026-08-01', last_active_day: today },
        { ...project('topic'), kind: 'external', activity_day_count: 1, first_active_day: today, last_active_day: today },
      ];
      value.projects = value.project_catalog;
      value.segments = segments.filter(segment => segment.start <= value.to && segment.end >= value.from)
        .map(segment => ({ ...segment, start_kind: 'start', end_kind: 'stop' }));
      for (const day of value.days) day.projects = value.segments.filter(segment => segment.start <= day.date && segment.end >= day.date)
        .map(segment => ({ project_id: segment.project_id, project_name: segment.project_id, segment_id: segment.id, brief: 'Small update', work: ['A short change'], results: [], blockers: [], next_steps: [] }));
      return value;
    } });
    const metrics = mainTimelineMetrics(viewportWidth, { narrow: windowWidth === 390 });
    const card = (date, id) => f.nodes.get('bubbles').querySelectorAll('.bubble').find(node => node.dataset.date === date && node.dataset.projectId === id);
    await f.session.navigateMiniDate(today);
    const assertLeft = (date, id, lane) => assert.ok(Math.abs(Number.parseFloat(card(date, id).style.left) - (metrics.gutter + lane * metrics.laneWidth)) < 1e-9, `${id} belongs in lane ${lane}`);
    assertLeft(today, 'resumed', 0);
    assertLeft('2026-10-10', 'idle', 1);
    assertLeft(today, 'topic', 2);
    await f.session.jumpTo({ date: today, project_id: 'topic' });
    assert.equal(f.nodes.get('timeline-scroll').scrollLeft, metrics.laneWidth * 2);
    await f.session.jumpTo({ date: today, project_id: 'resumed' });
    assert.equal(f.nodes.get('timeline-scroll').scrollLeft, 0);
    f.nodes.get('search').value = 'topic';
    await f.nodes.get('search').dispatch('input'); await f.turn();
    assertLeft(today, 'topic', 2);
  }
});
