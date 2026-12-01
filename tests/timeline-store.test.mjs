import test from 'node:test';
import assert from 'node:assert/strict';
import { RequestPool, TimelineStore, edgeRange, extendSpan } from '../web/timeline-store.js';

const response = (from, to, extra = {}) => ({ from, to, today: '2026-10-11', range: { from: '2025-12-01', to: '2026-10-11' }, source_epoch: 'four-am', data_revision: 'one', days: [], segments: [], projects: [], ...extra });
test('read empty dates remain covered and adjoining loads retain older diary bodies', () => {
  const store = new TimelineStore();
  store.ingest(response('2026-10-01', '2026-10-03', { days: [{ date: '2026-10-02', content_revision: 'body-1', projects: [{ project_id: 'p', brief: 'retained' }] }] }), 1);
  store.ingest(response('2026-09-28', '2026-09-30'), 2);
  assert.equal(store.hasRange('2026-09-28', '2026-10-03'), true);
  assert.equal(store.snapshot('2026-09-28', '2026-10-03').days.length, 6);
  assert.equal(store.snapshot('2026-10-01', '2026-10-03').days[1].projects[0].brief, 'retained');
});
test('old responses may populate their epoch without replacing a newer active version', () => {
  const store = new TimelineStore();
  store.ingest(response('2026-10-01', '2026-10-01', { source_epoch: 'new', days: [{ date: '2026-10-01', projects: [{ brief: 'new' }] }] }), 3);
  assert.equal(store.ingest(response('2026-10-01', '2026-10-01', { source_epoch: 'old', days: [{ date: '2026-10-01', projects: [{ brief: 'old' }] }] }), 1), false);
  assert.equal(store.epoch, 'new');
  assert.equal(store.snapshot('2026-10-01', '2026-10-01').days[0].projects[0].brief, 'new');
});
test('same-input summary revisions replace changed facts while stale coverage remains readable', () => {
  const store = new TimelineStore();
  store.ingest(response('2026-10-01', '2026-10-01', { days: [{ date: '2026-10-01', input_hash: 'same', content_revision: 'before', projects: [{ brief: 'before' }] }] }), 1);
  assert.equal(store.hasRange('2026-10-01', '2026-10-01', 'two'), false);
  assert.equal(store.hasRange('2026-10-01', '2026-10-01'), true);
  store.ingest(response('2026-10-01', '2026-10-01', { data_revision: 'two', days: [{ date: '2026-10-01', input_hash: 'same', content_revision: 'after', projects: [{ brief: 'after' }] }] }), 2);
  store.ingest(response('2026-10-01', '2026-10-01', { days: [{ date: '2026-10-01', projects: [{ brief: 'late old' }] }] }), 1);
  assert.equal(store.snapshot('2026-10-01', '2026-10-01').days[0].projects[0].brief, 'after');
});
test('metadata can reject even a later request from an obsolete publication epoch', () => {
  const store=new TimelineStore();
  store.ingest(response('2026-10-01','2026-10-01',{source_epoch:'new'}),3);
  store.ingest(response('2026-10-01','2026-10-01',{source_epoch:'old'}),5,{activate:false});
  assert.equal(store.epoch,'new');
  assert.equal(store.epochs.has('old'),true);
});
test('removed or changed segments are invalidated within a refreshed coverage range', () => {
  const store = new TimelineStore();
  store.ingest(response('2026-10-01', '2026-10-03', { segments: [{ id: 'p:one', project_id: 'p', start: '2026-10-01', end: '2026-10-03', end_kind: 'open' }], projects: [{ id: 'p', name: 'p' }] }), 1);
  assert.equal(store.snapshot('2026-10-02', '2026-10-03').segments[0].clipped_start, true);
  store.ingest(response('2026-10-01', '2026-10-03', { data_revision: 'two' }), 2);
  assert.equal(store.snapshot('2026-10-01', '2026-10-03').segments.length, 0);
});
test('incremental height extends by only adjacent fourteen-day chunks', () => {
  const span = { from: '2026-09-11', to: '2026-10-11' }, bounds = { from: '2025-12-26', to: '2026-10-11' };
  const older = edgeRange(span, -1, bounds);
  assert.deepEqual(older, { from: '2026-08-28', to: '2026-09-10' });
  assert.deepEqual(extendSpan(span, older), { from: '2026-08-28', to: '2026-10-11' });
  assert.equal(extendSpan(span, { from: '2025-12-26', to: '2026-01-25' }), span);
  assert.equal(edgeRange(span, 1, bounds), null);
});
test('the shared request pool deduplicates loads and never exceeds two requests', async () => {
  const pool = new RequestPool(2), release = [], order = [];
  const task = name => () => new Promise(resolve => { order.push(name); release.push(resolve); });
  const a = pool.request('a', task('a'));
  const same = pool.request('a', task('duplicate'));
  const b = pool.request('b', task('b'));
  const c = pool.request('c', task('prefetch'));
  const d = pool.request('d', task('foreground'), 10);
  assert.equal(a, same);
  await Promise.resolve(); assert.deepEqual(order, ['a', 'b']); assert.equal(pool.active, 2);
  release[0]('a'); await a; await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order, ['a', 'b', 'foreground']); assert.equal(pool.active, 2);
  release[1]('b'); release[2]('d'); await Promise.all([b, d]); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order, ['a', 'b', 'foreground', 'prefetch']); release[3]('c'); await c;
});

test('only the latest queued navigation survives and returning to cached content cancels pending work', async () => {
  const pool=new RequestPool(2),release=[],order=[];
  const task=name=>()=>new Promise(resolve=>{order.push(name);release.push(resolve);});
  const a=pool.request('running-a',task('running-a'));
  const b=pool.request('running-b',task('running-b'));
  const stale=pool.request('stale',task('stale'),10,{group:'navigation'});
  const rejected=assert.rejects(stale,{name:'AbortError'});
  const latest=pool.request('latest',task('latest'),10,{group:'navigation'});
  await rejected;
  assert.deepEqual(pool.queue.map(job=>job.key),['latest']);
  release[0]();await a;await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(order,['running-a','running-b','latest']);
  const unused=pool.request('return-cancelled',task('return-cancelled'),10,{group:'navigation'});
  const cancelled=assert.rejects(unused,{name:'AbortError'});pool.cancelGroup('navigation');await cancelled;
  release[1]();release[2]();await Promise.all([b,latest]);
  assert.equal(pool.active,0);assert.equal(pool.queue.length,0);
});
