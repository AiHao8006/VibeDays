const asset = (name, type = 'text/javascript; charset=utf-8') => ({ path: '/extensions/companion/' + name, file: new URL('./web/' + name, import.meta.url), type });
const call = name => async ({ config, body, url }) => {
  const service = await import('./backend/service.mjs');
  return name === 'companionHistory' ? service[name](config, { threadId: url.searchParams.get('thread_id'), before: url.searchParams.get('before') }) : service[name](config, body);
};
const status = error => error.code === 'COMPANION_INVALID_REQUEST' || /(?:INVALID|CONFLICT)$/.test(error.code || '') ? 400
  : ['COMPANION_NOT_VISIBLE', 'COMPANION_BUSY', 'USER_DATA_BUSY', 'TASK_INTERRUPTED'].includes(error.code) ? 409 : /(?:LOGIN|AUTH)/.test(error.code || '') ? 401 : 503;
const errorBody = error => ({ error: /^[A-Z0-9_]+$/.test(error.code || '') ? error.code : 'COMPANION_UNAVAILABLE',
  ...(['authentication', 'model_unavailable', 'usage_limit', 'rate_limit', 'transient', 'configuration', 'cancelled', 'process', 'validation'].includes(error.category) ? { category: error.category } : {}),
  ...(error.thread_id ? { thread_id: error.thread_id } : {}) });
const route = (method, path, name, options) => ({ method, path: '/api/companion/' + path, ...(method === 'POST' ? { write: true, bodyError: 'COMPANION_INVALID_REQUEST' } : {}), status, errorBody, handler: call(name), ...options });
const characterRoute = method => ({
  method, path: '/api/companion/characters', ...(method === 'POST' ? { write: true, bodyError: 'COMPANION_CHARACTER_INVALID' } : {}),
  status: error => error.code === 'VIEW_ONLY' ? 403 : status(error), errorBody, invalidatesPublication: false,
  async handler({ config, body }) { const characters = await import('./backend/characters.mjs'); return method === 'GET' ? characters.readCharacters(config) : characters.saveCharacter(config, body); },
});

export default {
  id: 'companion', contractVersion: 1,
  enabledSetting: 'companionEnabled',
  documentation: new URL('./README.md', import.meta.url),
  distribution: { defaultIncluded: true },
  settings: {
    companionEnabled: { scope: 'shared', type: 'boolean', default: false, initialDefault: false },
    companionCharacter: { scope: 'shared', type: 'string', default: 'gpt', validate: value => typeof value === 'string' && value.length <= 64 && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value) },
  },
  privateConfiguration: {
    documentation: new URL('./README.md', import.meta.url),
    async describe(config) { return (await import('./backend/settings.mjs')).describeCompanionSettings(config); },
    async validate(settings) { return (await import('./backend/settings.mjs')).validateCompanionSettings(settings); },
    async apply(config, settings, options) { return (await import('./backend/settings.mjs')).applyCompanionSettings(config, settings, options); },
  },
  demo: { defaultEnabled: false, async initialize() { return { state: 'completed', simulated: true }; } },
  onboarding: {
    name: { en: 'Web companion', zh: '日记桌宠' }, modelMayRun: false,
    description: { en: 'Optional draggable companion. Once enabled, Codex Luna can chat and comment on one project as diary notes update. Conversations you join are saved in your diary data repository.', zh: '可选的可拖动桌宠。开启后由 Codex Luna 聊天，并在日记更新时围绕一个项目发言；你参与的对话长期保存到日记数据仓库。' },
    async initialize() { return { state: 'completed' }; },
  },
  menu: ({ locale, settings }) => [{
    name: locale === 'zh' ? `${settings.companionEnabled ? '关闭' : '开启'}日记桌宠` : `${settings.companionEnabled ? 'Disable' : 'Enable'} web companion`,
    action: settings.companionEnabled ? 'companion-disable' : 'companion-enable',
    description: locale === 'zh' ? '默认关闭；在日记页面拖动、对话或右键隐藏。Codex Luna 只聊天，不执行任务；参与的对话长期保存到数据仓库。' : 'Off by default. Drag, chat or hide it in the diary. Codex Luna only chats; conversations you join are retained in the data repository.',
  }],
  commands: {
    'companion-enable': { settingPatch: { companionEnabled: true }, aliases: ['开启日记桌宠', 'Enable web companion'] },
    'companion-disable': { settingPatch: { companionEnabled: false }, aliases: ['关闭日记桌宠', 'Disable web companion'] },
  },
  http: [
    characterRoute('GET'), characterRoute('POST'),
    route('GET', 'history', 'companionHistory'),
    route('POST', 'presence', 'companionPresence', { invalidatesPublication: false }),
    route('POST', 'proactive', 'companionProactive', { invalidatesPublication: false, backgroundWork: true }),
    route('POST', 'say', 'companionSay', { backgroundWork: true }),
    route('POST', 'chat', 'companionChat', { backgroundWork: true }),
  ],
  async assets(config) {
    const characters = await (await import('./backend/characters.mjs')).characterAssets(config.scriptsRoot);
    const original = characters.find(item => item.path === '/extensions/companion/characters/gpt/character.png');
    // Keep the original sprite URL available without shipping a second copy.
    const legacy = original ? [{ ...original, path: '/extensions/companion/character.png' }] : [];
    return [asset('index.js'), asset('i18n.js'), asset('characters.js'), asset('motions.js'), asset('placement.js'), asset('sprite.js'), asset('style.css', 'text/css; charset=utf-8'), ...legacy, ...characters];
  },
  browser: { id: 'companion', module: '/extensions/companion/index.js', styles: ['/extensions/companion/style.css'] },
  async afterDiaryPublication(context) { return (await import('./backend/service.mjs')).afterCompanionDiaryPublication(context); },
  userDataSync: { match: relative => /^features\/companion\/conversations\/[0-9a-f-]{36}\.json$/i.test(relative), load: () => import('./backend/sync.mjs') },
};
