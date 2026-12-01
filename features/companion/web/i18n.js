const messages = {
  en: {
    pet: 'Companion', talk: 'Talk', say: 'Say something', close: 'Close reply', hide: 'Hide companion', show: 'Show companion',
    send: 'Send', reply: 'Reply', sending: 'Thinking', newChat: 'New conversation',
    history: 'Conversation history', older: 'Load older conversations', back: 'Back', noHistory: 'No conversations yet',
    characters: 'Switch companion character', charactersLoading: 'Loading characters…', characterApply: 'Apply', characterClose: 'Close',
    characterReadFailed: 'Could not load characters. Close and try again.', characterSaveFailed: 'Could not save this character. Please try again.',
    syncCompleted: 'The diary is synced.',
    diaryUpdated: 'The diary has updated.',
    previousTurn: 'Previous reply', nextTurn: 'Next reply', untitled: 'Conversation',
    failed: 'I could not finish that reply. Please try again.',
    unavailable: 'Chat is unavailable for now. Please try later.',
    login: 'Sign in to Codex first, then we can talk.',
    quota: 'Your allowance is used up. We can talk again when it resets.',
    rateLimit: 'Too many requests. Give it a moment.',
    timeout: 'The connection was interrupted. You can send it again.',
    isolation: 'Codex needs an update before we can talk.',
    serviceRestart: 'Please restart VibeDays to update the companion service.',
    modelUnavailable: 'Luna is not available for this account right now.',
    busy: 'Something is still being processed. Please try again shortly.',
    cancelled: 'That reply was interrupted. You can send it again.',
    readOnly: 'This page is for viewing only.',
  },
  zh: {
    pet: '桌宠', talk: '对话', say: '随便说两句', close: '收起回复', hide: '隐藏桌宠', show: '显示桌宠',
    send: '发送', reply: '回复', sending: '正在想', newChat: '新建对话',
    history: '历史对话', older: '加载更早的对话', back: '返回', noHistory: '暂无对话',
    characters: '桌宠形象切换', charactersLoading: '正在加载形象…', characterApply: '应用', characterClose: '关闭',
    characterReadFailed: '无法加载桌宠形象，请关闭后重试。', characterSaveFailed: '无法保存桌宠形象，请重试。',
    syncCompleted: '日记同步好了。',
    diaryUpdated: '日记更新了。',
    previousTurn: '上一轮', nextTurn: '下一轮', untitled: '对话',
    failed: '这次没能回复，请再试一次。',
    unavailable: '暂时无法对话，请稍后再试。',
    login: '请先登录 Codex，再来聊。',
    quota: '额度已用完，恢复后再聊。',
    rateLimit: '请求太快了，请稍等一下。',
    timeout: '连接中断了，可以重新发送。',
    isolation: '需要更新 Codex 后才能对话。',
    serviceRestart: '桌宠服务需要重启，请重启日记应用后再聊。',
    modelUnavailable: '当前账户暂时无法使用 Luna。',
    busy: '还在处理中，请稍后再试。',
    cancelled: '回复已中断，可以重新发送。',
    readOnly: '当前页面只支持查看。',
  },
};
export const companionText = locale => messages[locale === 'zh' ? 'zh' : 'en'];

/** Only sanitized categories/codes choose user-facing text; raw diagnostics stay private. */
export function companionErrorKey(error = {}) {
  const value = String(error.code || error.reason || '').toUpperCase();
  if (value === 'COMPANION_SERVICE_RESTART_REQUIRED' || [404, 405].includes(error.httpStatus)) return 'serviceRestart';
  if (error.category === 'authentication' || /LOGIN|AUTHENTICATION|UNAUTHORIZED/.test(value)) return 'login';
  if (error.category === 'usage_limit' || /QUOTA|USAGE_LIMIT|CREDITS_EXHAUSTED/.test(value)) return 'quota';
  if (error.category === 'rate_limit' || /RATE_LIMIT/.test(value)) return 'rateLimit';
  if (/CHAT_ONLY_UNAVAILABLE|ISOLATION|REQUIRED_FLAGS_MISSING|FEATURE_DISCOVERY_FAILED|CAPABILITY_CHECK_FAILED/.test(value)) return 'isolation';
  if (/BUSY|^LOCKED$/.test(value)) return 'busy';
  if (error.category === 'cancelled' || /TASK_INTERRUPTED/.test(value)) return 'cancelled';
  if (/TIMEOUT|TIMED_OUT|NETWORK|ECONN|FETCH_FAILED/.test(value) || error.category === 'transient' || error.name === 'TypeError') return 'timeout';
  if (error.category === 'model_unavailable' || /MODEL_UNAVAILABLE|MODEL_NOT_FOUND/.test(value)) return 'modelUnavailable';
  if (/VIEW_ONLY/.test(value)) return 'readOnly';
  if (error.category === 'configuration' || /CODEX_UNAVAILABLE|RUNTIME_UNAVAILABLE/.test(value)) return 'unavailable';
  return 'failed';
}
