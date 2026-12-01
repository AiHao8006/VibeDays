import test from 'node:test';
import assert from 'node:assert/strict';
import { harness } from './helpers/web-app.mjs';

test('an older running backend reports how to load merge support and preserves the chosen destination', async () => {
  for (const locale of ['en', 'zh']) {
    const f = await harness({ uiLanguage: locale, extensionResponse: async (url, request) => {
      if (url !== '/api/manual-records') return null;
      if (request.method === 'POST') return { status: 400, value: { error: 'MANUAL_RECORDS_INVALID' } };
      return { status: 200, value: { revision: 'synthetic-old-service', projects: [{ id: 'a', name: 'Source project' }, { id: 'b', name: 'Destination B' }], viewOnly: false } };
    } });
    const source = f.nodes.get('projects').children.find(node => node.dataset.projectId === 'a');
    await source.dispatch('contextmenu', { target: source, clientX: 100, clientY: 100, preventDefault() {}, stopPropagation() {} });
    const journal = f.nodes.get('journal');
    await journal.querySelector('.bubble-context-menu').children.find(node => node.dataset.action === 'merge-project').click();
    const panel = journal.querySelector('.bubble-editor'), target = panel.querySelector('.manual-diary-project');
    target.value = 'b'; await target.dispatch('change');
    await panel.querySelector('.bubble-save').click();
    assert.equal(journal.querySelector('.bubble-editor'), panel);
    assert.equal(target.value, 'b');
    assert.match(panel.querySelector('.bubble-editor-state').textContent, locale === 'zh' ? /托盘退出 VibeDays 后重新打开/ : /Quit VibeDays from the tray and reopen/);
    assert.equal(panel.querySelector('.bubble-save').disabled, false);
    assert.equal(f.transports.filter(call => call.url === '/api/undo').length, 0);
  }
});
