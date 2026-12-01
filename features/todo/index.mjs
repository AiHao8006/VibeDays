const menuText = {
  en: {
    enabled: { name: 'Disable todo list', action: 'todo-disable', description: 'Hide the todo list and pause completion checks. Saved todos remain in the data repository.' },
    disabled: { name: 'Enable todo list', action: 'todo-enable', description: 'Enable the editable project todo list below today’s diary. Full synchronization uses the configured model to check completion. Disabled by default.' },
  },
  zh: {
    enabled: { name: '关闭 todo list', action: 'todo-disable', description: '隐藏 todo list 并暂停自动完成检查；已保存的待办仍保留在数据仓库中。' },
    disabled: { name: '开启 todo list', action: 'todo-enable', description: '开启当天日记下面的可编辑项目待办；完整同步时由配置的模型检查完成情况。默认关闭。' },
  },
};
function routeStatus(error) {
  if (error.code === 'BODY_TOO_LARGE') return 413;
  if (['TODO_DISABLED', 'TODO_VIEW_ONLY'].includes(error.code)) return 403;
  if (['TODO_CONFLICT', 'USER_DATA_BUSY'].includes(error.code)) return 409;
  if (error.code === 'TODO_NOT_FOUND') return 404;
  return error.code?.startsWith('TODO_INVALID') ? 400 : 500;
}
function todoRepresentation(url) {
  const representation = url.searchParams.get('representation') ?? 'projects';
  if (!['projects', 'references'].includes(representation)) throw Object.assign(new Error('Invalid Todo read representation.'), { code: 'TODO_INVALID' });
  return representation;
}
const asset = (route, file, type = 'text/javascript; charset=utf-8') => ({
  path: route, file: new URL('./web/' + file, import.meta.url), type,
});

// Keep this descriptor independent of business imports: preferences discover it
// while store/review modules themselves use the shared preferences contract.
export default {
  id: 'todo',
  contractVersion: 1,
  enabledSetting: 'todoEnabled',
  documentation: new URL('./README.md', import.meta.url),
  legacyDataRoots: ['todos/'],
  distribution: { defaultIncluded: true },
  demo: { async initialize(context) { return (await import('./demo/seed.mjs')).initializeDemo(context); } },
  settings: { todoEnabled: { scope: 'shared', default: false, type: 'boolean' } },
  onboarding: {
    name: { en: 'Todo list', zh: 'Todo list' },
    modelMayRun: true,
    description: { en: 'Load saved todos and immediately check eligible completion with the configured model, synchronize, and update the open page. An empty board needs no model call.', zh: '立即载入已有待办并用已配置的模型检查可判定任务、同步并更新已打开的页面；空白待办不调用模型。' },
    async initialize({ config, onProgress }) { return (await import('./backend/review.mjs')).backfillTodos(config, { onProgress }); },
  },
  legacyMenuSettings: enabled => ({ todoEnabled: enabled }),
  menuState: settings => ({ todo_enabled: Boolean(settings.todoEnabled) }),
  menu: ({ locale, settings }) => [{ number: 8, ...menuText[locale === 'zh' ? 'zh' : 'en'][settings.todoEnabled ? 'enabled' : 'disabled'] }],
  commands: {
    'todo-enable': { aliases: ['开启 todo list', 'Enable todo list'], settingPatch: { todoEnabled: true } },
    'todo-disable': { aliases: ['关闭 todo list', 'Disable todo list'], settingPatch: { todoEnabled: false } },
    'todo-migrate-project-references': {
      write: true, allowWhenDisabled: true,
      run: async ({ config }) => (await import('./backend/store.mjs')).migrateTodoProjectReferences(config),
    },
  },
  http: [
    {
      method: 'GET', path: '/api/todos', status: routeStatus,
      disabledResponse: ({ config, url }) => { todoRepresentation(url); return { schema_version: 1, date: url.searchParams.get('date'), revision: 0, entries: [], tombstones: [], enabled: false, viewOnly: Boolean(config.viewer) }; },
      handler: async ({ config, url }) => (await import('./backend/store.mjs')).publicTodos(config, url.searchParams.get('date'), { representation: todoRepresentation(url) }),
    },
    {
      method: 'POST', path: '/api/todos', write: true, bodyError: 'TODO_INVALID', status: routeStatus,
      handler: async ({ config, body }) => (await import('./backend/store.mjs')).updateTodos(config, body),
      errorBody: error => ({
        error: error.code || 'TODO_UNAVAILABLE',
        ...(error.current ? { current: { ...error.current, enabled: true, viewOnly: false } } : {}),
      }),
    },
  ],
  assets: [
    asset('/extensions/todo/index.js', 'index.js'),
    asset('/extensions/todo/todos.js', 'todos.js'),
    asset('/extensions/todo/project-reference.js', 'project-reference.js'),
    asset('/extensions/todo/resize.js', 'resize.js'),
    asset('/extensions/todo/i18n.js', 'i18n.js'),
    asset('/extensions/todo/style.css', 'style.css', 'text/css; charset=utf-8'),
    asset('/todos.js', 'todos.js'),
    asset('/project-reference.js', 'project-reference.js'),
    asset('/todo-resize.js', 'resize.js'),
  ],
  browser: { id: 'todo', module: '/extensions/todo/index.js', styles: ['/extensions/todo/style.css'] },
  async historyAnnotations(context) {
    return (await import('./backend/history.mjs')).historyAnnotations(context);
  },
  afterIntegrationStage: 'reviewing_todos',
  progressUnit: 'todos',
  resultKey: 'todo_review',
  async afterIntegration({ config, input, integrated, dependencies = {}, onProgress }) {
    const { reviewTodos } = await import('./backend/review.mjs');
    return (dependencies.reviewTodos || reviewTodos)(config, input, {
      integrated, invoke: dependencies.invoke,
      currentInputReader: dependencies.collectIntegrationInput, onProgress,
    });
  },
  userDataSync: {
    match: relative => /^(?:todos|features\/todo)\/\d{4}-\d{2}-\d{2}\.json$/.test(relative),
    load: () => import('./backend/sync.mjs'),
  },
};
