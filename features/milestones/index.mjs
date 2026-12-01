const menu = {
  en: { enabled: ['Disable milestone medals', 'Hide medals and pause milestone assessment. Saved assessments remain.'], disabled: ['Enable milestone medals', 'Recognize major positive project breakthroughs during full synchronization. Enabled by default for new diaries.'] },
  zh: { enabled: ['关闭里程碑奖牌', '隐藏奖牌并暂停里程碑评估，保留已保存的结果。'], disabled: ['开启里程碑奖牌', '完整同步时判断项目取得的重大积极突破，新日记默认开启。'] },
};
function routeStatus(error) {
  if (error.code === 'BODY_TOO_LARGE') return 413;
  if (['MILESTONES_DISABLED', 'MILESTONES_VIEW_ONLY'].includes(error.code)) return 403;
  if (['MILESTONES_CONFLICT', 'USER_DATA_BUSY'].includes(error.code)) return 409;
  if (error.code === 'MILESTONES_NOT_FOUND') return 404;
  return error.code?.startsWith('MILESTONES_INVALID') ? 400 : 500;
}
export default {
  id: 'milestones', contractVersion: 1, enabledSetting: 'milestonesEnabled',
  distribution: { defaultIncluded: true }, documentation: new URL('./README.md', import.meta.url),
  demo: { async initialize(context) { return (await import('./demo/seed.mjs')).initializeDemo(context); } },
  settings: { milestonesEnabled: { scope: 'shared', default: false, initialDefault: true, type: 'boolean' } },
  onboarding: {
    name: { en: 'Milestone medals', zh: '里程碑奖牌' },
    modelMayRun: true,
    description: { en: 'Immediately assess published history with the configured model, synchronize medals, and update the open page.', zh: '立即用已配置的模型评估已有日记、同步奖牌并更新已打开的页面。' },
    async initialize({ config, onProgress }) { return (await import('./backend/review.mjs')).backfillMilestones(config, { onProgress, allowEmpty: true }); },
  },
  menu: ({ locale, settings }) => {
    const enabled = settings.milestonesEnabled === true, [name, description] = menu[locale === 'zh' ? 'zh' : 'en'][enabled ? 'enabled' : 'disabled'];
    return [{ number: 9, name, description, action: enabled ? 'milestones-disable' : 'milestones-enable' }];
  },
  commands: {
    'milestones-enable': { aliases: ['开启里程碑奖牌', 'Enable milestone medals'], settingPatch: { milestonesEnabled: true } },
    'milestones-disable': { aliases: ['关闭里程碑奖牌', 'Disable milestone medals'], settingPatch: { milestonesEnabled: false } },
    'milestones-backfill': { write: true, async run({ config, onProgress }) { return (await import('./backend/review.mjs')).backfillMilestones(config, { onProgress }); } },
  },
  http: [
    { method: 'GET', path: '/api/milestones', status: routeStatus, handler: async ({ config }) => (await import('./backend/store.mjs')).publicMilestones(config) },
    { method: 'POST', path: '/api/milestones', write: true, bodyError: 'MILESTONES_INVALID', disabledError: 'MILESTONES_DISABLED', status: routeStatus,
      handler: async ({ config, body }) => (await import('./backend/store.mjs')).updateManualMilestone(config, body),
      errorBody: error => ({ error: error.code || 'MILESTONES_UNAVAILABLE', ...(error.current ? { current: error.current } : {}) }) },
  ],
  assets: [
    { path: '/extensions/milestones/index.js', file: new URL('./web/index.js', import.meta.url), type: 'text/javascript; charset=utf-8' },
    { path: '/extensions/milestones/style.css', file: new URL('./web/style.css', import.meta.url), type: 'text/css; charset=utf-8' },
  ],
  browser: { id: 'milestones', module: '/extensions/milestones/index.js', styles: ['/extensions/milestones/style.css'] },
  afterIntegrationStage: 'reviewing_milestones', progressUnit: 'project_days', resultKey: 'milestone_review',
  async afterIntegration({ config, input, integrated, dependencies = {}, onProgress }) {
    return (dependencies.reviewMilestones || (await import('./backend/review.mjs')).reviewMilestones)(config, input, { integrated, invoke: dependencies.invoke, currentInputReader: dependencies.collectIntegrationInput, onProgress });
  },
  userDataSync: { match: relative => /^features\/milestones\/[0-9a-f]{24}\.json$/.test(relative), load: () => import('./backend/sync.mjs') },
  userMaintenance: {
    async read({ config }) { return (await import('./backend/store.mjs')).readManualMilestoneMaintenance(config); },
    async annotate({ config }) { return (await import('./backend/store.mjs')).annotateManualMilestoneMaintenance(config); },
  },
};
