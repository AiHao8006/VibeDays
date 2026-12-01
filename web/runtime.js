// One page owns one demo session. Business requests keep the real API contract.
function memoryStorage() {
  const values = new Map();
  return {
    getItem: key => values.get(String(key)) ?? null,
    setItem: (key, value) => values.set(String(key), String(value)),
    removeItem: key => values.delete(String(key)),
    clear: () => values.clear(),
  };
}

export function createDiaryRuntime({ document, view, fetch = view.fetch.bind(view), languageOptions = { chineseFontAvailable: false }, timeoutMs = 15000 }) {
  const demo = document.querySelector?.('meta[name="aidiary-mode"]')?.content === 'demo';
  const requestedLanguage = demo ? new URLSearchParams(view.location?.search || '').get('lang') : null;
  // A demo is a new presentation, not a saved personal-language preference.
  // Start in English unless this page explicitly requests another supported
  // language. Browser language lists must not silently select Chinese content.
  const preferredLanguage = ['en', 'zh'].includes(requestedLanguage) ? requestedLanguage : 'en';
  const interfaceLanguage = demo ? preferredLanguage === 'zh' && languageOptions.chineseFontAvailable ? 'zh' : 'en' : undefined;
  // Do not even read persistent browser storage while a demo page is opening.
  const browserStorage = name => { try { return view[name]; } catch { return undefined; } };
  const sessionStorage = demo ? memoryStorage() : browserStorage('sessionStorage');
  const localStorage = demo ? memoryStorage() : browserStorage('localStorage');
  let token = null, today = null, opening = null, closing = null;
  async function initialize() {
    if (!demo || token) return;
    if (opening) return opening;
    opening = (async () => {
      const controller = new AbortController();
      const timer = view.setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetch('/api/demo/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ locale: interfaceLanguage }), signal: controller.signal });
        const value = await response.json();
        if (!response.ok || typeof value.token !== 'string' || !value.token || !/^\d{4}-\d{2}-\d{2}$/.test(value.today || '')) throw new Error(value.error || 'DEMO_SESSION_FAILED');
        token = value.token; today = value.today;
      } finally { view.clearTimeout(timer); }
    })().finally(() => { opening = null; });
    return opening;
  }
  return {
    demo, interfaceLanguage, initialize, sessionStorage, localStorage,
    diaryToday: realToday => demo && today ? today : realToday,
    close() {
      if (!demo || !token) return Promise.resolve();
      if (closing) return closing;
      closing = (async () => {
        let timer;
        try {
          await Promise.race([
            fetch('/api/demo/session/close', { method: 'POST', headers: new Headers({ 'Content-Type': 'application/json', 'x-aidiary-demo-session': token }), body: '{}', keepalive: true }),
            new Promise(resolve => { timer = view.setTimeout(resolve, 2000); }),
          ]);
        } catch {} finally { view.clearTimeout(timer); }
      })();
      return closing;
    },
    async fetch(url, options = {}) {
      if (!demo) return fetch(url, options);
      await initialize();
      const headers = new Headers(options.headers);
      headers.set('x-aidiary-demo-session', token);
      return fetch(url, { ...options, headers });
    },
  };
}

export const demoLabels = locale => locale === 'zh' ? {
  name: '展示模式',
  frozen: '冻结的示例数据 · 2026-08-27 — 2026-10-25',
  explanation: '展示模式使用冻结的示例数据，不采集记录、不调用模型，也不同步 Git。所有编辑仅保存在当前页面的独立副本中；刷新页面即可还原。',
  expired: '体验会话已过期。请刷新页面，开始新的体验。',
} : {
  name: 'Demo mode',
  frozen: 'Frozen sample data · 27 Aug — 25 Oct 2026',
  explanation: 'This demo uses frozen sample data. It does not collect records, call a model, or sync Git. Edits stay in this page’s independent copy. Reload the page to restore the initial data.',
  expired: 'This demo session has expired. Reload the page to start a new session.',
};
