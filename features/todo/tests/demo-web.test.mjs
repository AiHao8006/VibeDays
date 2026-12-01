import test from 'node:test';
import assert from 'node:assert/strict';
import { harness } from '../../../tests/helpers/web-app.mjs';
import todo from '../index.mjs';

test('demo ignores and preserves real reading positions, Todo drafts and height while using the real Todo save path', async () => {
  const storage = new Map([
    ['aidiary-todo-height-v1', '600'],
    ['aidiary-todo-drafts-v1', JSON.stringify([{ date: '2026-10-25', drafts: [{ id: 'private-draft', project_name: 'Private project', text: 'Private text' }], pending: [] }])],
    ['aidiary-reading-v1', JSON.stringify({ version: 1, projectId: 'b', anchor: { date: '2026-10-02', fraction: .5, scrollLeft: 12 } })],
  ]), original = [...storage];
  const options = { demo: true, storage, viewportHeight: 800, preferences: { todoEnabled: true }, extensions: [todo], extensionResponse: async (url, request) => {
    if (!url.startsWith('/api/todos')) return null;
    const body = request.method === 'POST' ? JSON.parse(request.body) : null;
    return { status: 200, value: { schema_version: 1, date: body?.date || new URL(url, 'http://fixture').searchParams.get('date'), revision: body ? 2 : 1, entries: [{ id: 'sample', project_name: 'a', text: body?.operations?.find(op => op.entry)?.entry.text || 'Sample task', completed: false }], enabled: true, viewOnly: false } };
  } };
  const f = await harness(options), section = f.nodes.get('stage').querySelector('.todo-document');
  assert.equal(f.session.selectedProject, null); assert.equal(section.style.height, '132px');
  assert.equal(section.querySelectorAll('.todo-row').length, 1);
  const input = section.querySelector('.todo-text'); input.focus(); input.value = 'Edited sample task'; await input.dispatch('input', { target: input });
  await f.documentEvent('keydown', { key: 's', ctrlKey: true, preventDefault() {} }); await f.turn();
  const write = f.transports.find(call => call.url === '/api/todos' && call.options.method === 'POST');
  assert.ok(write); assert.equal(write.options.headers.get('x-aidiary-demo-session'), 'demo-fixture-token');
  const divider = section.querySelector('.todo-divider'); await divider.dispatch('keydown', { key: 'End', preventDefault() {}, stopPropagation() {} });
  assert.notEqual(section.style.height, '132px'); f.pagehide(); assert.deepEqual([...storage], original);
  const reload = await harness(options);
  assert.equal(reload.nodes.get('stage').querySelector('.todo-document').style.height, '132px'); assert.equal(reload.session.selectedProject, null);
});
