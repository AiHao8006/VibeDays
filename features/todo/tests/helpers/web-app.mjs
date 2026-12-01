import { harness as appHarness } from '../../../../tests/helpers/web-app.mjs';
import todo from '../../index.mjs';

/** Feature-owned public data fixture around the generic browser host. */
export async function harness({ todoEnabled = false, todoEntries = [], todoResponse = async value => ({ status: 200, value }), ...options } = {}) {
  const preferences = { ...options.preferences, todoEnabled };
  const value = await appHarness({
    ...options, preferences, extensions: [todo, ...(options.extensions || [])],
    extensionResponse: async (url, request) => {
      if (url.startsWith('/api/todos')) return todoResponse({ schema_version: 1, date: new URL(url, 'http://fixture').searchParams.get('date'), revision: 1, entries: todoEntries, enabled: preferences.todoEnabled, viewOnly: false });
      return options.extensionResponse?.(url, request) || null;
    },
  });
  Object.defineProperties(value, {
    todoEnabled: { set(enabled) { preferences.todoEnabled = enabled; } },
    todoEntries: { set(entries) { todoEntries = entries; } },
  });
  value.session.todos = {
    get section() { return value.nodes.get('stage').querySelector('.todo-document'); },
    get enabled() { return Boolean(this.section && !this.section.hidden); },
    get date() { return this.section?.dataset.date; },
  };
  return value;
}
