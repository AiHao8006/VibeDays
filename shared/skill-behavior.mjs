/** Shared preference values; each start finishes by returning the action menu. */
export const DEFAULT_SKILL_BEHAVIOR = 'refresh-open';
// Keep old saved IDs readable while every user-facing open uses ordinary mode.
export const effectiveSkillBehavior = value => value === 'open' ? DEFAULT_SKILL_BEHAVIOR : value || DEFAULT_SKILL_BEHAVIOR;
export const SKILL_BEHAVIORS = Object.freeze([
  { id: 'refresh-open', zh: ['打开日记并自动同步', '先打开设置中选择的浏览器（未选择时使用系统默认），由前端自动点击同步；对话立即返回菜单，同步会调用模型。'], en: ['Open diary and synchronize', 'Open the configured browser (initially the system default) and let the frontend automatically click Synchronize. Return the conversation menu immediately; synchronization calls the model.'] },
  { id: 'refresh', zh: ['只同步最新记录', '完整同步最新记录并显示菜单；若需新启动桌面服务，会打开一次日记；会调用模型。'], en: ['Synchronize latest records', 'Fully synchronize the latest records and show the menu. Open the diary once if this starts the desktop service. Calls the model.'] },
  { id: 'open', legacy: true, zh: ['打开普通日记', '打开普通日记，页面自动同步；兼容已保存的旧选项。'], en: ['Open ordinary diary', 'Open the ordinary diary with page-owned synchronization; retained for saved legacy preferences.'] },
  { id: 'sync-open', zh: ['打开并同步已发布数据', '打开设置中选择的浏览器（未选择时使用系统默认），由前端拉取上传已有成品并立即返回菜单；不采集新记录、不调用模型、不重新整合。'], en: ['Open and sync published data', 'Open the configured browser (initially the system default) and hand existing-data transfer to the frontend, returning the menu immediately. No new collection, model call or integration.'] },
  { id: 'menu', zh: ['只显示菜单', '仅显示功能菜单，等待选择；不打开浏览器、不执行同步。'], en: ['Show menu only', 'Show the action menu and wait for a choice without opening a browser or synchronizing.'] },
]);
