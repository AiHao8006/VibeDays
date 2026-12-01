/** Each loaded diary starts once; explicit launch intents select the same control. */
export function createFrontendAction({ view = globalThis.window, request = globalThis.fetch, synchronize, timeoutMs = 15000 }) {
  const attempted = new Set(), pending = new Set();
  let opened = false;
  return async (status, { ready = true } = {}) => {
    if (!status || !ready) return;
    const hash = view?.location?.hash || '';
    let action = 'refresh';
    if (!hash.startsWith('#aidiary-action=')) {
      if (opened || status.auto_refresh_on_open !== true) return;
      opened = true;
    } else {
      const token = hash.slice('#aidiary-action='.length);
      const strip = () => { if (view.location.hash === hash) view.history?.replaceState(null, '', view.location.pathname + view.location.search); };
      if (!/^[0-9a-f]{64}$/.test(token)) { opened = true; strip(); return { state: 'skipped', reason: 'invalid_intent' }; }
      if (attempted.has(token)) { strip(); return; }
      if (pending.has(token)) return;
      pending.add(token);
      let response, result, timer;
      const controller=globalThis.AbortController?new AbortController():null;
      const schedule=view.setTimeout?.bind(view)||globalThis.setTimeout,cancel=view.clearTimeout?.bind(view)||globalThis.clearTimeout;
      try {
        ({response,result}=await Promise.race([(async()=>{const response=await request('/api/frontend-actions/consume', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }),...(controller?{signal:controller.signal}:{}) });return {response,result:await response.json()};})(),new Promise((_,reject)=>{timer=schedule(()=>{controller?.abort();reject(new Error('Frontend synchronization handoff timed out.'));},timeoutMs);})]));
        if (response.status >= 500) throw new Error('Frontend synchronization handoff temporarily unavailable.');
      } finally { cancel(timer);pending.delete(token); }
      attempted.add(token);
      opened = true;
      strip();
      if (response.ok && result.action === 'none') return { state: 'skipped', reason: 'foreground_action' };
      if (!response.ok || !['refresh', 'sync'].includes(result.action)) return { state: 'skipped', reason: result.error || 'intent_unavailable' };
      action = result.action;
    }
    if (status.view_only || status.viewOnly || status.local_only || status.localOnly) return { state: 'skipped', reason: 'view_only' };
    if (status.shutdown?.state === 'draining') return { state: 'skipped', reason: 'shutting_down' };
    if (action === 'refresh' && status.processing && status.processing.auto_refresh !== true) return { state: 'skipped', reason: status.processing.reason || 'processing_required' };
    if (['running', 'scanning'].includes(status.state) || status.data_action?.state === 'running' || status.published_sync?.state === 'running') return { state: 'skipped', reason: 'running' };
    await synchronize(action);
    return { state: 'requested', action };
  };
}
