/** Compare real retained record timestamps, never filesystem activity or tool events. */
export function hasLocalRecordsInWindow(messages, { since, until }, historyScope) {
  const lower = Date.parse(since), savedScopeStart = Date.parse(historyScope?.startAt), scopeStart = Number.isFinite(savedScopeStart) ? savedScopeStart : -Infinity;
  const upper = Date.parse(until);
  if (!Number.isFinite(lower) || !Number.isFinite(upper) || upper < lower) throw Object.assign(new Error('Invalid local activity window'), { code: 'LOCAL_ACTIVITY_WINDOW_INVALID' });
  return messages.some(message => ['user', 'assistant'].includes(message.role) && typeof message.text === 'string' && message.text.trim() && Date.parse(message.timestamp) > lower && Date.parse(message.timestamp) >= scopeStart && Date.parse(message.timestamp) <= upper);
}
