// Page-session action history. Text fields retain the browser's native undo stack.
export function isTextEditing(target) {
  if (!target) return false;
  if (target.isContentEditable || target.closest?.('[contenteditable="true"]')) return true;
  // Grid cells can stay natively writable for IME while only selected.
  if (target.getAttribute?.('data-text-editing') === 'false') return false;
  if (target.tagName === 'TEXTAREA') return !target.readOnly && !target.disabled;
  return target.tagName === 'INPUT' && !target.readOnly && !target.disabled && !['button', 'submit', 'reset', 'checkbox', 'radio', 'range', 'color', 'file', 'hidden'].includes(target.type);
}

export function createEditHistory(host) {
  const entries = [];
  let operation = null;
  const t = key => host.translate(key);
  function record(receipt, afterUndo) {
    if (!receipt?.undo_token && typeof receipt?.undo !== 'function') return;
    entries.push({ receipt, afterUndo: afterUndo || receipt.afterUndo });
    if (entries.length > 100) entries.shift();
  }
  async function run(kind) {
    if (operation) return operation.then(() => run(kind));
    if (!host.writable()) { host.announce(t('viewOnly')); return false; }
    operation = (async () => {
      try {
        const draft = kind === 'undo' ? await host.undoDraft?.() : null;
        if (draft !== null && draft !== undefined) {
          if (draft) host.announce(t('actionUndone'));
          return draft;
        }
        if (kind !== 'undo' || !entries.at(-1)?.receipt.local) await host.flush?.({ forUndo: kind === 'undo' });
        if (kind === 'save') {
          const saved = await host.save?.();
          if (saved === false) return false;
          host.announce(t('localSaved')); return true;
        }
        if (host.blockUndo?.()) return false;
        const entry = entries.at(-1);
        if (!entry) { host.announce(t('undoEmpty')); return false; }
        const result = entry.receipt.undo ? await entry.receipt.undo() : await host.request('/api/undo', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: entry.receipt.undo_token }),
        });
        // A write may finish while the inverse request is in flight.
        // Remove only the receipt which was actually undone.
        const index = entries.indexOf(entry);
        if (index !== -1) entries.splice(index, 1);
        try { await entry.afterUndo?.(result); await host.afterUndo?.(result); }
        catch { host.announce(t('undoRefreshFailed')); return true; }
        host.announce(t('actionUndone')); return true;
      } catch (error) {
        host.announce(t(kind === 'undo' ? error.status === 409 || /CONFLICT/.test(error.code || '') ? 'undoConflict' : 'undoFailed' : 'localSaveFailed'));
        return false;
      }
    })();
    try { return await operation; } finally { operation = null; }
  }
  function keydown(event) {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.altKey || !(event.ctrlKey || event.metaKey)) return;
    const key = event.key?.toLowerCase();
    if (key === 's' && !event.shiftKey) { event.preventDefault(); if (!event.repeat) return run('save'); return; }
    if (key !== 'z' || event.shiftKey || isTextEditing(event.target || host.document.activeElement)) return;
    event.preventDefault(); if (!event.repeat) return run('undo');
  }
  host.document.addEventListener('keydown', keydown);
  return { record, save: () => run('save'), undo: () => run('undo'), get size() { return entries.length; }, get busy() { return Boolean(operation); }, dispose() { host.document.removeEventListener('keydown', keydown); } };
}
