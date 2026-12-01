const asset = (name, type = 'text/javascript; charset=utf-8') => ({ path: '/extensions/heartbeat/' + name, file: new URL('./web/' + name, import.meta.url), type });

// Discovery reads metadata only. Statistics code is imported after the shared
// enabled gate; it never loads a processing backend or prompt.
export default {
  id: 'heartbeat', contractVersion: 1,
  enabledSetting: 'heartbeatEnabled',
  documentation: new URL('./README.md', import.meta.url),
  distribution: { defaultIncluded: true },
  demo: { async initialize(context) { return (await import('./demo/seed.mjs')).initializeDemo(context); } },
  settings: { heartbeatEnabled: { scope: 'shared', type: 'boolean', default: false, initialDefault: true } },
  onboarding: {
    name: { en: 'Interaction heartbeat', zh: '日内心跳线' },
    modelMayRun: false,
    description: { en: 'Immediately compute available published history from authentic local checkpoints, synchronize it, and update the open page.', zh: '立即从本机真实检查点补算已有日记、同步数据并更新已打开的页面；不调用模型。' },
    async initialize({ config }) {
      const result = await (await import('./backend/store.mjs')).backfillHeartbeat(config);
      return { ...result, state: result.enabled === true ? 'completed' : 'disabled' };
    },
  },
  menu: ({ locale, settings }) => [{
    number: 10,
    name: locale === 'zh' ? `${settings.heartbeatEnabled ? '关闭' : '开启'}日内心跳线` : `${settings.heartbeatEnabled ? 'Disable' : 'Enable'} interaction heartbeat`,
    action: settings.heartbeatEnabled ? 'heartbeat-disable' : 'heartbeat-enable',
    description: locale === 'zh' ? '按真实用户消息的时间和字符数，在项目气泡底部展示交互强度；本地计算，新日记默认开启。' : 'Show real user message times and lengths behind project bubbles. Computed locally; enabled by default for new diaries.',
  }],
  commands: {
    'heartbeat-enable': { settingPatch: { heartbeatEnabled: true }, aliases: ['开启日内心跳线', 'Enable interaction heartbeat'] },
    'heartbeat-disable': { settingPatch: { heartbeatEnabled: false }, aliases: ['关闭日内心跳线', 'Disable interaction heartbeat'] },
    'heartbeat-backfill': { write: true, async run({ config }) { return (await import('./backend/store.mjs')).backfillHeartbeat(config); } },
  },
  http: [{
    method: 'GET', path: '/api/heartbeat',
    status: error => error.code === 'HEARTBEAT_INVALID' ? 400 : 500,
    handler: async ({ config, url }) => (await import('./backend/store.mjs')).publicHeartbeat(config, { date: url.searchParams.get('date') }),
  }],
  assets: [asset('index.js'), asset('geometry.js'), asset('style.css', 'text/css; charset=utf-8')],
  browser: { id: 'heartbeat', module: '/extensions/heartbeat/index.js', styles: ['/extensions/heartbeat/style.css'] },
  afterSourcePublicationStage: 'computing_heartbeat', resultKey: 'heartbeat',
  async afterSourcePublication({ config, dependencies = {}, onProgress }) {
    return (await import('./backend/store.mjs')).updateHeartbeat(config, { ...dependencies, onProgress });
  },
  userDataSync: {
    match: relative => /^features\/heartbeat\/sources\/[a-z][a-z0-9-]{0,79}\/\d{4}-\d{2}-\d{2}\.json$/.test(relative),
    ownsSource: (relative, sourceId) => relative.startsWith('features/heartbeat/sources/' + sourceId + '/'),
    load: () => import('./backend/sync.mjs'),
  },
};
