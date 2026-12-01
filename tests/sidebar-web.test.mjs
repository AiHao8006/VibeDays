import test from 'node:test';
import assert from 'node:assert/strict';
import { harness } from './helpers/web-app.mjs';

test('collapsing projects preserves navigation and reading position without new reads', async () => {
  const f = await harness(), toggle = f.nodes.get('sidebar-toggle'), scroll = f.nodes.get('timeline-scroll');
  await f.session.showProject('a');
  scroll.scrollTop = 420;
  const before = f.session.readingAnchor(), calls = f.calls.length, expanded = f.session.expanded;
  await toggle.click();
  assert.equal(toggle.attributes['aria-expanded'], 'false'); assert.equal(f.nodes.get('projects').hidden, true);
  assert.equal(f.nodes.get('project-search').hidden, true); assert.equal(f.nodes.get('sync').hidden, undefined);
  assert.equal(f.session.selectedProject, 'a'); assert.equal(f.session.expanded, expanded);
  assert.deepEqual(f.session.readingAnchor(), before); assert.equal(f.calls.length, calls);
  await toggle.click(); assert.equal(f.nodes.get('projects').hidden, false); assert.equal(f.activeElement,toggle);
});

test('narrow projects use an initially closed drawer with Escape and selection dismissal', async () => {
  const f = await harness({windowWidth:390,viewportWidth:342}), toggle = f.nodes.get('sidebar-toggle');
  assert.equal(toggle.attributes['aria-expanded'],'false'); await toggle.click();
  assert.equal(f.nodes.get('sidebar-scrim').hidden,false);
  await f.nodes.get('sidebar').dispatch('keydown',{key:'Escape',preventDefault(){}});
  assert.equal(f.nodes.get('sidebar-scrim').hidden,true);
  await toggle.click(); await f.nodes.get('projects').querySelectorAll('button').find(node=>node.dataset.projectId==='a').click();
  assert.equal(toggle.attributes['aria-expanded'],'false'); assert.equal(f.session.selectedProject,'a');
});


test('sidebar reflow keeps a visible expanded diary inside its new snake lane', async () => {
  const f = await harness(), scroll = f.nodes.get('timeline-scroll'), side = f.nodes.get('sidebar');
  Object.defineProperty(scroll,'clientWidth',{get:()=>side.classList.contains('sidebar-collapsed')?992:800});
  await f.session.showProject('a');
  const project=f.session.timeline.days.find(day=>day.date==='2026-09-13').projects.find(project=>project.project_id==='a');
  await f.session.toggleBubble('2026-09-13',project); f.session.onScroll(); await f.turn();
  assert.equal(f.session.expanded.date,'2026-09-13');
  await f.nodes.get('sidebar-toggle').click();
  const card=f.nodes.get('bubbles').querySelectorAll('.bubble').find(node=>node.dataset.date==='2026-09-13');
  assert.ok(card);
  assert.ok(parseFloat(card.style.left)>=scroll.scrollLeft);
  assert.ok(parseFloat(card.style.left)+card.offsetWidth<=scroll.scrollLeft+scroll.clientWidth);
  assert.equal(f.session.expanded.date,'2026-09-13');
});
