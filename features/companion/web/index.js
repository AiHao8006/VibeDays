import { companionText, companionErrorKey } from './i18n.js';
import { findCompanionPosition, collectCompanionObstacles } from './placement.js';
import { createCompanionCharacters } from './characters.js';
import { createCompanionMotions } from './motions.js';
import { createCompanionSprite } from './sprite.js';

const POSITION_KEY = 'vibedays-companion-position-v1';
const replyEmotions = new Set(['idle', 'happy', 'concerned']);
export function clampPosition(position, width, height, petWidth = 112, petHeight = 128) {
  return {
    x: Math.max(6, Math.min(Number.isFinite(position?.x) ? position.x : width - petWidth - 20, Math.max(6, width - petWidth - 6))),
    y: Math.max(6, Math.min(Number.isFinite(position?.y) ? position.y : height - petHeight - 20, Math.max(6, height - petHeight - 6))),
  };
}

/** Conversation stays beside the character. Management lives in its context menu. */
export function mount(host) {
  const { document, view, journal } = host;
  const t = key => companionText(host.locale())[key];
  const make = (tag, cls, text) => {
    const node = document.createElement(tag); node.className = cls || '';
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const button = (cls, text, action) => {
    const node = make('button', cls, text); node.type = 'button';
    if (action) node.addEventListener('click', action);
    return node;
  };
  const uuid = () => (view.crypto || globalThis.crypto).randomUUID();
  const viewId = uuid();
  let openedAt = new Date(view.performance?.timeOrigin || Date.now()).toISOString(), presenceSequence = 0, enabledBefore = false;
  const listeners = [], requests = new Set(), threads = new Map(), localMessages = new Map(), threadVersions = new Map(), messageNodes = new Map();
  let enabled = false, visible = true, disposed = false, epoch = 0, busy = false, replyOpen = false;
  let currentThreadId = null, before = null, hasMore = false, menu = null, menuMode = 'main', menuPoint = null, historyLoading = false;
  let bubbleThread = null, failure = '', syncNotice = false, availability = null, owner = true, pollTask = null, proactiveTask = null, lastPresence = 0, presencePending = false;
  let savedPosition = null, retry = null, drag = null, suppressedClick = null, clickTimer = null, speechClickTimer = null, renderedThreadId;
  let manualSpeech = false, speechRequestId = null, scrollIntent = null, readingVersion = 0, interactionVersion = 0, keyboardNavigation = false;
  let heartbeatTimer = null;
  let needsAutoPlacement = true, placementFrame = null;
  let initialPlacementReady = !host.initialConfiguration, resizeTimer = null;
  let viewportWidth = view.innerWidth, viewportHeight = view.innerHeight;
  try { savedPosition = JSON.parse(host.localStorage?.getItem(POSITION_KEY) || 'null'); } catch {}

  const root = make('div', 'companion-root'); root.hidden = true; root.dataset.emotion = 'idle';
  const glass = make('div', 'companion-frost'); glass.setAttribute('aria-hidden', 'true'); root.append(glass);
  const anchor = make('div', 'companion-anchor');
  const pet = button('companion-pet', undefined, event => {
    if (consumeDragClick(event)) return;
    return openReply();
  });
  pet.setAttribute('aria-label', t('pet'));
  const sprite = createCompanionSprite(document); sprite.setCharacter(); pet.append(sprite.node);
  anchor.append(pet); root.append(anchor);
  const characters = createCompanionCharacters({ host, root, pet, request, text: t, onChange(id, character) { sprite.setCharacter(character); motions.stop(); motions.sync(); }, onOpenChange() { motions.sync(); } });
  const motions = createCompanionMotions({ root, view, canAnimate: () => enabled && visible && !disposed && activePage() && !busy && !proactiveTask && !replyOpen && !menu && !drag && !characters.opened });

  const bubbles = make('div', 'companion-bubbles'); bubbles.setAttribute('aria-live', 'polite');
  bubbles.setAttribute('role', 'region'); bubbles.setAttribute('aria-label', t('untitled')); bubbles.tabIndex = 0;
  const transcript = make('div', 'companion-transcript'); transcript.setAttribute('role', 'log'); transcript.hidden = true;
  const errorBubble = make('article', 'companion-speech companion-error'); errorBubble.hidden = true; errorBubble.dataset.error = 'true';
  const errorText = make('span', 'companion-speech-text companion-message-text'); errorBubble.append(errorText);
  const syncStatus = make('article', 'companion-sync-status'); syncStatus.hidden = true; syncStatus.setAttribute('role', 'status');
  const thinking = make('div', 'companion-thinking'); thinking.hidden = true;
  thinking.setAttribute('role', 'status'); thinking.setAttribute('aria-label', t('sending'));
  for (let at = 0; at < 3; at++) { const dot = make('span'); dot.setAttribute('aria-hidden', 'true'); thinking.append(dot); }
  const compose = make('div', 'companion-compose'); compose.hidden = true;
  const input = make('textarea', 'companion-input'); input.rows = 1; input.maxLength = 4000; input.setAttribute('aria-label', t('reply'));
  const send = button('companion-send', undefined, sendMessage); send.setAttribute('aria-label', t('send'));
  compose.append(input, send); bubbles.append(transcript, syncStatus, errorBubble, thinking, compose); root.append(bubbles); journal.append(root);

  function listen(target, name, handler, options) {
    target?.addEventListener?.(name, handler, options); listeners.push(() => target?.removeEventListener?.(name, handler, options));
  }
  const activePage = () => document.visibilityState !== 'hidden';
  const selected = () => host.selection?.() || {};
  const writable = () => host.writable?.() !== false;
  const ready = () => availability?.ready !== false && writable();
  // Opening the menu defers new remarks while an admitted remark can finish.
  const cancelProactive = () => Boolean(input.value.trim()) || busy || manualSpeech;
  const interacting = () => cancelProactive() || Boolean(menu) || characters.opened || replyOpen && Boolean(currentThreadId) && !proactiveTask;
  function abortRequests() {
    clearSpeechClick();
    epoch++;
    for (const controller of requests) controller.abort();
    requests.clear(); pollTask = null; presencePending = false; proactiveTask = null; busy = false; manualSpeech = false;
  }
  async function request(path, body, { timeoutMs = 15000 } = {}) {
    const current = epoch, controller = new AbortController(); requests.add(controller);
    let timedOut = false;
    const timer = view.setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
    try {
      const response = await host.fetch(path, {
        ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), signal: controller.signal,
      });
      const result = await response.json().catch(error => {
        if ([404, 405].includes(response.status)) return {};
        throw error;
      });
      if (current !== epoch || disposed) throw Object.assign(new Error('Stale companion response'), { code: 'COMPANION_STALE' });
      if ([404, 405].includes(response.status)) throw Object.assign(new Error('Companion service needs restarting'), { code: 'COMPANION_SERVICE_RESTART_REQUIRED', httpStatus: response.status });
      if (!response.ok) throw Object.assign(new Error(result?.error || 'COMPANION_UNAVAILABLE'), { code: result?.error, category: result?.category, threadId: result?.thread_id, httpStatus: response.status });
      return result;
    } catch (error) {
      if (timedOut) throw Object.assign(new Error('Companion request timed out'), { code: 'COMPANION_TIMEOUT', category: 'transient' });
      throw error;
    } finally { requests.delete(controller); view.clearTimeout(timer); }
  }
  function releasePresence({ paused = false } = {}) {
    stopHeartbeat();
    if (!enabled || disposed || !writable()) return;
    void host.fetch('/api/companion/presence', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ view_id: viewId, opened_at: openedAt, sequence: ++presenceSequence, visible: false, chatting: false, ...(paused ? { paused: true } : {}), locale: host.locale() }), keepalive: true,
    }).catch(() => {});
  }
  function rememberThread(thread) {
    if (!thread || typeof thread.id !== 'string' || !Array.isArray(thread.messages)) return;
    const previous = threads.get(thread.id), incoming = new Set(thread.messages.map(message => message.id));
    // A history read started before an answer was saved must not erase it.
    if (previous?.messages.some(message => !incoming.has(message.id))) return;
    if (!previous || previous.messages.length !== thread.messages.length || previous.messages.some((message, at) => message.id !== thread.messages[at]?.id || message.text !== thread.messages[at]?.text)) {
      threadVersions.set(thread.id, (threadVersions.get(thread.id) || 0) + 1);
    }
    threads.set(thread.id, thread);
    const pending = localMessages.get(thread.id);
    for (const message of thread.messages) if (message.role === 'user') {
      pending?.delete(message.id);
      if (message.request_id) pending?.delete(message.request_id);
    }
    if (pending && !pending.size) localMessages.delete(thread.id);
  }
  function forgetThread(id) {
    threads.delete(id);
    if (currentThreadId === id && !localMessages.get(id)?.size) currentThreadId = null;
    if (bubbleThread === id) bubbleThread = null;
  }
  async function loadHistory({ older = false, threadId = null } = {}) {
    if (!enabled || !visible || disposed) return;
    const query = new URLSearchParams();
    if (threadId) query.set('thread_id', threadId);
    else if (older && before) query.set('before', before);
    const observedVersion = threadVersions.get(threadId) || 0;
    try {
      const value = await request('/api/companion/history' + (query.size ? '?' + query : ''));
      for (const thread of value.threads || []) rememberThread(thread);
      if (threadId && !(value.threads || []).some(thread => thread.id === threadId) && (threadVersions.get(threadId) || 0) === observedVersion) forgetThread(threadId);
      const cached = threads.get(bubbleThread);
      if (!threadId && cached && !cached.messages.some(message => message.role === 'user') && Date.now() - Date.parse(cached.created_at) >= 7 * 86400000) {
        const requestedBubbleId = bubbleThread, observedBubbleVersion = threadVersions.get(requestedBubbleId) || 0;
        const fresh = await request('/api/companion/history?thread_id=' + encodeURIComponent(requestedBubbleId));
        if (!fresh.threads?.length && (threadVersions.get(requestedBubbleId) || 0) === observedBubbleVersion) forgetThread(requestedBubbleId);
        else for (const thread of fresh.threads || []) rememberThread(thread);
      }
      if (value.availability) availability = value.availability;
      if (!threadId) { hasMore = value.has_more === true; before = value.before || null; }
      render();
      if (menu && menuMode === 'history') renderMenu();
    } catch (error) {
      if (error.code === 'COMPANION_STALE' || error.name === 'AbortError') return;
      failure = companionErrorKey(error); render();
    }
  }
  function renderTranscript() {
    const threadId = currentThreadId || bubbleThread;
    let changed = renderedThreadId !== threadId;
    if (changed) { transcript.replaceChildren(); messageNodes.clear(); renderedThreadId = threadId; }
    const saved = threads.get(threadId)?.messages || [], savedIds = new Set(saved.map(message => message.id));
    const savedRequests = new Set(saved.filter(message => message.role === 'user').map(message => message.request_id || message.id));
    const messages = [...saved, ...[...(localMessages.get(threadId)?.values() || [])].filter(message => !savedIds.has(message.id) && !savedRequests.has(message.request_id))];
    const desired = [], seen = new Set(); let lastAssistant = null;
    for (const message of messages) {
      if (typeof message.id !== 'string' || seen.has(message.id) || !['user', 'assistant'].includes(message.role)) continue;
      seen.add(message.id);
      let row = messageNodes.get(message.id);
      if (!row) {
        const node = make('article', 'companion-message ' + (message.role === 'user' ? 'companion-user-bubble' : 'companion-speech'));
        node.dataset.messageId = message.id; node.dataset.role = message.role;
        const text = make('span', 'companion-message-text' + (message.role === 'assistant' ? ' companion-speech-text' : ''));
        node.append(text);
        row = { node, text }; messageNodes.set(message.id, row); changed = true;
      }
      const text = String(message.text || '');
      if (row.text.textContent !== text) { row.text.textContent = text; changed = true; }
      if (message.local) row.node.dataset.pending = busy && retry?.requestId === message.id ? 'true' : 'false';
      else delete row.node.dataset.pending;
      desired.push(row.node);
      if (message.role === 'assistant') lastAssistant = { node: row.node, message };
    }
    for (const [id, row] of messageNodes) if (!seen.has(id)) { row.node.remove(); messageNodes.delete(id); changed = true; }
    let cursor = transcript.children[0] || null;
    for (const node of desired) {
      if (node === cursor) cursor = node.nextSibling;
      else { transcript.insertBefore(node, cursor); changed = true; }
    }
    transcript.hidden = desired.length === 0;
    return { changed, lastAssistant };
  }
  function render() {
    const previousScrollTop = bubbles.scrollTop;
    const nearBottom = bubbles.scrollHeight - bubbles.scrollTop - bubbles.clientHeight < 24;
    root.hidden = !enabled || !visible || disposed;
    const history = renderTranscript();
    const issue = failure || (replyOpen && !writable() ? 'readOnly' : replyOpen && availability?.ready === false ? companionErrorKey(availability) : '');
    const issueText = issue ? t(issue) : '';
    const contentChanged = history.changed || errorText.textContent !== issueText;
    if (errorText.textContent !== issueText) errorText.textContent = issueText;
    errorBubble.hidden = !issue;
    syncStatus.hidden = !syncNotice;
    syncStatus.classList.toggle('companion-speech', syncNotice);
    const syncText = syncNotice ? t(syncNotice) : '';
    if (syncStatus.textContent !== syncText) syncStatus.textContent = syncText;
    thinking.hidden = !(busy || proactiveTask) || Boolean(issue) || root.hidden;
    compose.hidden = !replyOpen || busy || root.hidden;
    input.disabled = busy || !ready(); send.disabled = busy || !ready() || !input.value.trim();
    send.setAttribute('aria-label', t('send'));
    bubbles.hidden = transcript.hidden && syncStatus.hidden && errorBubble.hidden && thinking.hidden && compose.hidden;
    root.dataset.emotion = busy || proactiveTask ? 'thinking' : issue ? 'concerned' : replyEmotions.has(history.lastAssistant?.message.emotion) ? history.lastAssistant.message.emotion : 'idle';
    sprite.setEmotion(root.dataset.emotion);
    reposition();
    motions.sync();
    if (!bubbles.hidden && (scrollIntent || contentChanged && nearBottom)) {
      const target = syncNotice ? syncStatus : issue ? errorBubble : history.lastAssistant?.node;
      bubbles.scrollTop = scrollIntent === 'compose' || !target ? Math.max(0, bubbles.scrollHeight - bubbles.clientHeight) : target.offsetTop || 0;
    } else bubbles.scrollTop = previousScrollTop;
    scrollIntent = null;
  }
  function reposition() {
    const box = journal.getBoundingClientRect();
    const width = box.width || journal.clientWidth, height = box.height || journal.clientHeight;
    if (!(width > 0 && height > 0)) return;
    const narrow = view.innerWidth <= 600, naturalWidth = narrow ? 90 : 112, naturalHeight = narrow ? 104 : 128;
    const padding = 18, gap = 8, margin = 6;
    const pairWidth = Math.max(2, width - margin * 2 - padding * 2 - gap);
    let petWidth = Math.min(naturalWidth, Math.max(32, pairWidth - 104), pairWidth - 1);
    let petHeight = naturalHeight * petWidth / naturalWidth;
    const maxPetHeight = Math.max(1, height - margin * 2 - padding * 2);
    if (petHeight > maxPetHeight) { petWidth *= maxPetHeight / petHeight; petHeight = maxPetHeight; }
    const bubbleWidth = Math.max(1, Math.min(292, pairWidth - petWidth));
    const chatWidth = bubbles.hidden ? 0 : gap + bubbleWidth;
    if (needsAutoPlacement && initialPlacementReady && !drag && enabled && visible && !disposed) {
      // Reserve the right-hand conversation even before the first reply opens.
      savedPosition = findCompanionPosition({ width, height, petWidth, petHeight, chatWidth: gap + bubbleWidth, visibleChatWidth: chatWidth, padding, obstacles: collectCompanionObstacles(journal, view), preferred: savedPosition });
      needsAutoPlacement = false;
    }
    savedPosition = clampPosition(savedPosition, width, height, petWidth, petHeight);
    savedPosition.x = Math.max(margin + padding, Math.min(savedPosition.x, width - margin - padding - petWidth - chatWidth));
    savedPosition.y = Math.max(margin + padding, Math.min(savedPosition.y, height - margin - padding - petHeight));
    anchor.style.left = savedPosition.x + 'px'; anchor.style.top = savedPosition.y + 'px';
    anchor.style.width = petWidth + 'px'; anchor.style.height = petHeight + 'px';
    root.dataset.compact = bubbleWidth < 180 ? 'true' : 'false'; root.dataset.bubbleSide = 'right';
    input.style.minHeight = '28px'; input.style.maxHeight = '56px';
    input.style.height = 'auto'; input.style.height = Math.min(56, Math.max(28, input.scrollHeight || 28)) + 'px';
    bubbles.style.width = bubbleWidth + 'px'; bubbles.style.height = petHeight + 'px'; bubbles.style.maxHeight = petHeight + 'px';
    bubbles.style.left = savedPosition.x + petWidth + gap + 'px'; bubbles.style.top = savedPosition.y + 'px';
    glass.style.left = savedPosition.x - padding + 'px'; glass.style.top = savedPosition.y - padding + 'px';
    glass.style.width = petWidth + chatWidth + padding * 2 + 'px'; glass.style.height = petHeight + padding * 2 + 'px';
  }
  function dismissMenu(restoreFocus = false) {
    menu?.remove(); menu = null; menuMode = 'main'; menuPoint = null;
    motions.sync();
    if (restoreFocus && visible) pet.focus();
  }
  function closeReply({ restoreFocus = true } = {}) {
    clearSpeechClick();
    replyOpen = false; dismissMenu(); scrollIntent = restoreFocus ? 'speech' : null; render();
    if (restoreFocus) pet.focus();
    lastPresence = 0; void heartbeat(true);
  }
  async function openReply(threadId = null) {
    clearSpeechClick();
    if (!enabled || !visible || disposed) return;
    const openingIntent = ++interactionVersion, openingReadingVersion = readingVersion;
    if (manualSpeech && proactiveTask || threadId && currentThreadId !== threadId && !busy) abortRequests();
    dismissMenu(); speechRequestId = null;
    if (threadId) currentThreadId = threadId;
    else currentThreadId ||= bubbleThread;
    replyOpen = true; scrollIntent = 'compose'; render();
    lastPresence = 0; void heartbeat(true);
    const requestedThread = currentThreadId;
    await loadHistory(currentThreadId ? { threadId: currentThreadId } : {});
    if (replyOpen && visible && !disposed && !menu && currentThreadId === requestedThread && interactionVersion === openingIntent && readingVersion === openingReadingVersion) { scrollIntent = 'compose'; render(); input.focus({ preventScroll: true }); }
  }
  function newConversation() {
    if (busy) return;
    interactionVersion++;
    abortRequests();
    dismissMenu(); currentThreadId = null; bubbleThread = null; retry = null; speechRequestId = null; failure = ''; syncNotice = false; input.value = ''; replyOpen = true;
    scrollIntent = 'compose'; render(); input.focus({ preventScroll: true }); lastPresence = 0; void heartbeat(true);
  }
  function hide() { releasePresence(); visible = false; replyOpen = false; syncNotice = false; characters.close(); abortRequests(); cancelDrag(); dismissMenu(); render(); }
  function show() { if (!enabled || disposed) return; visible = true; openedAt = new Date().toISOString(); lastPresence = 0; render(); void loadHistory(); void heartbeat(true); }
  function menuItem(label, action, { disabled = false, selected = false } = {}) {
    const item = button('companion-menu-item', label, action); item.setAttribute('role', 'menuitem'); item.disabled = disabled;
    if (selected) item.setAttribute('aria-current', 'true');
    return item;
  }
  function historyLabel(thread) {
    const message = thread.messages.find(message => message.role === 'user') || thread.messages[0];
    const text = String(message?.text || thread.project_name || t('untitled')).replace(/\s+/g, ' ').trim();
    return text.length > 56 ? text.slice(0, 55) + '…' : text;
  }
  function renderMenu() {
    if (!menu) return;
    const focusedLabel = menu.contains(document.activeElement) ? document.activeElement.textContent : null;
    const items = [];
    if (menuMode === 'history') {
      items.push(menuItem('‹ ' + t('back'), () => { menuMode = 'main'; renderMenu(); }));
      for (const thread of [...threads.values()].sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || ''))) {
        items.push(menuItem(historyLabel(thread), () => { failure = ''; retry = null; input.value = ''; return openReply(thread.id); }, { selected: thread.id === (currentThreadId || bubbleThread) }));
      }
      if (!threads.size && !historyLoading) items.push(menuItem(t('noHistory'), () => {}, { disabled: true }));
      if (hasMore) items.push(menuItem(t('older'), async () => { historyLoading = true; renderMenu(); await loadHistory({ older: true }); historyLoading = false; if (menu && menuMode === 'history') renderMenu(); }, { disabled: historyLoading }));
    } else {
      items.push(menuItem(t(replyOpen ? 'close' : 'talk'), () => replyOpen ? closeReply() : openReply()));
      items.push(menuItem(t('say'), saySomething, { disabled: busy || Boolean(proactiveTask) || !ready() || Boolean(input.value.trim()) }));
      items.push(menuItem(t('newChat'), newConversation, { disabled: busy }));
      items.push(menuItem(t('history'), async () => { menuMode = 'history'; historyLoading = true; renderMenu(); await loadHistory(); historyLoading = false; if (menu && menuMode === 'history') renderMenu(); }, { disabled: busy }));
      items.push(menuItem(t('characters'), showCharacters));
      items.push(menuItem(t('hide'), hide));
    }
    menu.replaceChildren(...items);
    if (focusedLabel !== null) (items.find(item => !item.disabled && item.textContent === focusedLabel) || items.find(item => !item.disabled))?.focus();
    const petBox = pet.getBoundingClientRect(), point = menuPoint || petBox, gap = 10, edge = 8;
    const petLeft = petBox.left, petTop = petBox.top ?? petBox.bottom - petBox.height;
    const petRight = petBox.right ?? petLeft + petBox.width, petBottom = petBox.bottom ?? petTop + petBox.height;
    let box = menu.getBoundingClientRect();
    const menuWidth = box.width || 200, leftRoom = petLeft - edge - gap, rightRoom = view.innerWidth - petRight - edge - gap;
    let x, y;
    if (leftRoom >= menuWidth) { x = petLeft - menuWidth - gap; y = point.y ?? petTop; }
    else if (rightRoom >= menuWidth) { x = petRight + gap; y = point.y ?? petTop; }
    else {
      const above = petTop - edge - gap, below = view.innerHeight - petBottom - edge - gap;
      const placeAbove = above >= below;
      menu.style.maxHeight = Math.max(36, Math.min(440, placeAbove ? above : below)) + 'px';
      box = menu.getBoundingClientRect();
      x = Math.max(edge, Math.min(point.x ?? petLeft, view.innerWidth - menuWidth - edge));
      y = placeAbove ? petTop - (box.height || 180) - gap : petBottom + gap;
    }
    menu.style.left = Math.max(edge, Math.min(x, view.innerWidth - menuWidth - edge)) + 'px';
    menu.style.top = Math.max(edge, Math.min(y, view.innerHeight - (box.height || 180) - edge)) + 'px';
  }
  function showMenu(event) {
    if (!enabled || !visible || characters.opened) return;
    interactionVersion++;
    event.preventDefault(); event.stopPropagation?.(); dismissMenu();
    const box = pet.getBoundingClientRect();
    menuPoint = { x: event.type === 'keydown' ? box.left : event.clientX ?? box.left, y: event.type === 'keydown' ? box.bottom : event.clientY ?? box.bottom };
    menu = make('div', 'companion-menu'); menu.setAttribute('role', 'menu'); root.append(menu); renderMenu();
    menu.addEventListener('keydown', event => {
      const items = [...menu.children].filter(item => !item.disabled), at = items.indexOf(document.activeElement);
      if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) && items.length) {
        event.preventDefault();
        const index = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (at + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length; items[index].focus();
      }
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation?.(); dismissMenu(true); }
      if (event.key === 'Tab') dismissMenu();
    });
    menu.children[0]?.focus(); motions.sync(); lastPresence = 0; void heartbeat(true);
  }
  function showCharacters() {
    interactionVersion++; dismissMenu(); clearSpeechClick(); motions.stop();
    void characters.show().finally(() => motions.sync());
  }
  async function sendMessage() {
    const text = input.value.trim();
    if (!text || busy || !ready() || !enabled || !visible) return;
    interactionVersion++;
    dismissMenu();
    const selection = selected(), threadId = currentThreadId || (retry?.text === text && retry.threadId === retry.requestId ? retry.threadId : uuid()); currentThreadId = threadId;
    const pending = retry && retry.threadId === threadId && retry.text === text ? retry : { threadId, requestId: threads.has(threadId) ? uuid() : threadId, text };
    if (!(threads.get(threadId)?.messages || []).some(message => message.role === 'user' && (message.id === pending.requestId || message.request_id === pending.requestId))) {
      if (!localMessages.has(threadId)) localMessages.set(threadId, new Map());
      if (!localMessages.get(threadId).has(pending.requestId)) {
        localMessages.get(threadId).set(pending.requestId, { id: pending.requestId, request_id: pending.requestId, role: 'user', text, created_at: new Date().toISOString(), local: true });
        threadVersions.set(threadId, (threadVersions.get(threadId) || 0) + 1);
      }
    }
    retry = pending; busy = true; failure = ''; syncNotice = false; scrollIntent = 'compose'; render();
    const current = epoch, requestedReadingVersion = readingVersion, pendingScrollTop = bubbles.scrollTop;
    let followReply = true;
    try {
      const value = await request('/api/companion/chat', {
        view_id: viewId, thread_id: threadId, request_id: pending.requestId, text, locale: host.locale(),
        ...((selection.projectId || threads.get(threadId)?.project_id) ? { project_id: selection.projectId || threads.get(threadId)?.project_id } : {}),
      }, { timeoutMs: 120000 });
      followReply = readingVersion === requestedReadingVersion && Math.abs(bubbles.scrollTop - pendingScrollTop) < 2;
      rememberThread(value.thread); currentThreadId = value.thread?.id || currentThreadId; bubbleThread = currentThreadId; input.value = ''; retry = null; scrollIntent = followReply ? 'speech' : null;
      // The actual reply already contains the handoff when needed; no duplicate footer.
    } catch (error) {
      if (current !== epoch || error.code === 'COMPANION_STALE' || error.name === 'AbortError') return;
      followReply = readingVersion === requestedReadingVersion && Math.abs(bubbles.scrollTop - pendingScrollTop) < 2;
      failure = companionErrorKey(error);
      if (error.threadId) currentThreadId = error.threadId;
      await loadHistory({ threadId: currentThreadId });
    } finally { if (current === epoch && !disposed) { busy = false; render(); if (replyOpen && !menu && followReply) input.focus({ preventScroll: true }); } }
  }
  function generateSpeech(eventId, published = false) {
    if (proactiveTask) return;
    failure = ''; syncNotice = false;
    const current = epoch;
    const task = (async () => {
      try {
        const value = await request('/api/companion/proactive', { view_id: viewId, event_id: eventId }, { timeoutMs: 120000 });
        if (value.thread) { rememberThread(value.thread); bubbleThread = value.thread.id; currentThreadId = bubbleThread; failure = ''; scrollIntent = 'speech'; }
        else if (value.sync_completed || value.diary_updated) { syncNotice = value.diary_updated ? 'diaryUpdated' : 'syncCompleted'; scrollIntent = 'speech'; }
      } catch (error) {
        if (current === epoch && error.code !== 'COMPANION_STALE' && error.name !== 'AbortError') {
          const issue = companionErrorKey(error);
          if (issue === 'cancelled') return;
          failure = issue; syncNotice = published ? 'diaryUpdated' : 'syncCompleted'; scrollIntent = 'speech';
          reportSpeechFailure('companion_proactive', error, eventId);
        }
      } finally {
        if (proactiveTask === task) {
          proactiveTask = null;
          if (current === epoch) {
            render();
            if (menu && menuMode === 'main') renderMenu();
          }
        }
      }
    })();
    proactiveTask = task; render();
  }
  function saySomething() {
    if (!enabled || !visible || disposed || !activePage() || busy || proactiveTask || !ready() || input.value.trim()) return;
    abortRequests(); dismissMenu(); replyOpen = false; failure = ''; syncNotice = false; manualSpeech = true;
    speechRequestId ||= uuid();
    const requestId = speechRequestId, current = epoch;
    const task = (async () => {
      try {
        lastPresence = 0; await heartbeat(true);
        if (current !== epoch || disposed || !visible) return;
        const value = await request('/api/companion/say', { view_id: viewId, request_id: requestId }, { timeoutMs: 120000 });
        if (value.thread) { rememberThread(value.thread); bubbleThread = value.thread.id; currentThreadId = bubbleThread; retry = null; scrollIntent = 'speech'; }
        speechRequestId = null;
      } catch (error) {
        if (current === epoch && error.code !== 'COMPANION_STALE' && error.name !== 'AbortError') failure = companionErrorKey(error);
      } finally {
        if (proactiveTask === task) { proactiveTask = null; manualSpeech = false; if (current === epoch) render(); }
      }
    })();
    proactiveTask = task; render();
    return task;
  }
  function reportSpeechFailure(operation, error, eventId) {
    const code = /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code || '') ? error.code : 'COMPANION_READ_FAILED';
    host.diagnostic?.('view-read-failed', { operation, code, ...(error.httpStatus ? { http_status: error.httpStatus } : {}), ...(eventId ? { action_id: eventId } : {}) });
  }
  function stopHeartbeat() { view.clearTimeout(heartbeatTimer); heartbeatTimer = null; }
  function scheduleHeartbeat() {
    if (heartbeatTimer !== null || !enabled || !visible || disposed || !activePage() || !writable()) return;
    // Other feature reads and the host's diary refresh can be slow. Presence
    // and publication remarks keep their own short, coalesced lifecycle.
    heartbeatTimer = view.setTimeout(() => { stopHeartbeat(); void heartbeat(true); scheduleHeartbeat(); }, 2500);
  }
  async function heartbeat(force = false) {
    if (!enabled || !visible || disposed || !activePage() || !writable()) return;
    scheduleHeartbeat();
    if (pollTask) { if (force) presencePending = true; return pollTask; }
    if (!force && Date.now() - lastPresence < 9000) return;
    lastPresence = Date.now(); const current = epoch;
    const task = (async () => {
      try {
        const selection = selected();
        const sequence = ++presenceSequence;
        const presence = await request('/api/companion/presence', {
          view_id: viewId, opened_at: openedAt, sequence, visible: true, chatting: interacting(), cancel_proactive: cancelProactive(), locale: host.locale(),
          ...(selection.projectId ? { project_id: selection.projectId } : {}),
        });
        if (sequence !== presenceSequence) return;
        owner = presence.owner !== false;
        if (presence.availability) availability = presence.availability;
        if (activePage() && owner && presence.pending_event_id && !interacting()) generateSpeech(presence.pending_event_id, presence.pending_event_state === 'published');
        render();
      } catch (error) {
        if (current === epoch && error.code !== 'COMPANION_STALE' && error.name !== 'AbortError') reportSpeechFailure('companion_presence', error);
      } finally {
        if (pollTask === task) {
          pollTask = null;
          if (presencePending) { presencePending = false; void heartbeat(true); }
        }
      }
    })();
    pollTask = task; return task;
  }

  function clearSpeechClick() { view.clearTimeout(speechClickTimer); speechClickTimer = null; }
  const selectedSpeech = () => {
    const selection = view.getSelection?.();
    return selection && !selection.isCollapsed && bubbles.contains(selection.anchorNode);
  };
  const openFromSpeech = event => {
    clearSpeechClick();
    if (selectedSpeech() || event?.detail > 1) return;
    if (event?.detail === 1) {
      // Allow a second click to select a word before moving focus or scroll.
      speechClickTimer = view.setTimeout(() => { speechClickTimer = null; if (!selectedSpeech()) void openReply(); }, 350);
      return;
    }
    return openReply();
  };
  const focusTranscript = () => {
    if (document.activeElement === input) {
      bubbles.dataset.scrollFocus = 'true';
      bubbles.focus({ preventScroll: true });
    }
  };
  listen(transcript, 'click', event => { if (event.target?.closest?.('.companion-speech')) return openFromSpeech(event); });
  listen(errorBubble, 'click', openFromSpeech);
  const readingWheel = event => {
    keyboardNavigation = false;
    readingVersion++;
    if (event.target !== input) focusTranscript();
    event.stopPropagation?.();
  };
  listen(bubbles, 'wheel', readingWheel, { passive: true });
  listen(root, 'wheel', event => {
    if (event.target !== glass || event.ctrlKey || event.metaKey) return;
    event.preventDefault(); event.stopPropagation?.();
    if (bubbles.hidden) return;
    const box = bubbles.getBoundingClientRect();
    if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) return;
    const lineHeight = Number.parseFloat(view.getComputedStyle?.(bubbles).lineHeight) || 24;
    const unit = event.deltaMode === 1 ? lineHeight : event.deltaMode === 2 ? bubbles.clientHeight : 1;
    readingWheel(event); bubbles.scrollTop += (event.deltaY || 0) * unit;
  }, { passive: false });
  listen(bubbles, 'scroll', event => {
    // Tab can focus the editor before the browser finishes revealing its caret.
    if (event.target !== bubbles || document.activeElement !== input || keyboardNavigation) return;
    const viewport = bubbles.getBoundingClientRect(), editor = input.getBoundingClientRect();
    // Native caret handles can escape overflow clipping. Release the editor
    // when outer scrolling clips it, while leaving its own scrolling intact.
    if (viewport.height > 0 && (editor.top < viewport.top - 1 || editor.bottom > viewport.bottom + 1)) focusTranscript();
  });
  listen(bubbles, 'pointerdown', () => { keyboardNavigation = false; });
  listen(transcript, 'pointerdown', () => { readingVersion++; });
  listen(bubbles, 'blur', () => { delete bubbles.dataset.scrollFocus; });
  listen(bubbles, 'keydown', event => {
    delete bubbles.dataset.scrollFocus;
    if (event.target !== input && ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) readingVersion++;
  });
  listen(input, 'input', () => {
    retry = retry?.text === input.value.trim() ? retry : null;
    if (input.value.trim() && proactiveTask) abortRequests();
    scrollIntent = 'compose'; render(); lastPresence = 0; void heartbeat(true);
  });
  listen(input, 'keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); void sendMessage(); }
  });
  listen(root, 'keydown', event => {
    keyboardNavigation = true;
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation?.(); if (menu) dismissMenu(true); else if (replyOpen) closeReply(); }
  });
  listen(root, 'contextmenu', event => {
    clearSpeechClick();
    if (event.target !== input && !(event.target?.closest?.('.companion-message-text') && selectedSpeech())) showMenu(event);
  });
  listen(pet, 'keydown', event => { if (event.key === 'ContextMenu' || event.key === 'F10' && event.shiftKey) showMenu(event); });
  listen(document, 'contextmenu', event => { if (menu && !menu.contains(event.target)) dismissMenu(); }, true);
  listen(document, 'keydown', event => {
    if ((event.key === 'ContextMenu' || event.key === 'F10' && event.shiftKey) && menu && !menu.contains(event.target)) dismissMenu();
  }, true);
  listen(document, 'pointerdown', event => {
    if (menu && !menu.contains(event.target)) dismissMenu();
    if (!root.contains(event.target)) clearSpeechClick();
    if (replyOpen && !busy && !input.value.trim() && !root.contains(event.target)) closeReply({ restoreFocus: false });
  }, true);
  function clearDragClick() {
    suppressedClick = null; view.clearTimeout(clickTimer); clickTimer = null;
  }
  function consumeDragClick(event) {
    if (!suppressedClick || event.detail === 0 || event.pointerId !== undefined && event.pointerId !== suppressedClick.id) return false;
    clearDragClick(); event.preventDefault(); event.stopPropagation?.(); event.stopImmediatePropagation?.(); return true;
  }
  listen(root, 'click', event => {
    if (consumeDragClick(event)) return;
    // Pointer capture retargets a blank-glass tap to the full-page root.
    // Wait until click so the same blank space remains a drag handle.
    if ((event.target === glass || event.target === root) && replyOpen && !busy && !input.value.trim()) closeReply({ restoreFocus: false });
  }, true);
  const beginDrag = event => {
    event.stopPropagation?.();
    if (event.button !== 0 || event.isPrimary === false) return;
    clearDragClick(); clearSpeechClick();
    const onPet = pet.contains(event.target);
    if (!onPet && event.target?.closest?.('.companion-message-text,input,textarea,button,select,a,[contenteditable],.companion-menu')) return;
    if (!enabled || !visible || disposed || drag || characters.opened) return;
    dismissMenu();
    interactionVersion++; keyboardNavigation = false; focusTranscript();
    const capture = onPet ? pet : root;
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, start: { ...savedPosition }, capture, active: false };
    motions.stop();
    capture.setPointerCapture?.(event.pointerId); event.preventDefault();
  };
  const moveDrag = event => {
    if (!drag || drag.id !== event.pointerId) return;
    const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
    if (!drag.active && Math.hypot(dx, dy) < 5) return;
    dismissMenu(); drag.active = true; needsAutoPlacement = false; root.dataset.dragging = 'true'; event.preventDefault(); event.stopPropagation?.();
    savedPosition = { x: drag.start.x + dx, y: drag.start.y + dy }; reposition();
  };
  const finishDrag = event => {
    if (event.type === 'pointercancel') dismissMenu();
    if (!drag || event.pointerId !== undefined && event.pointerId !== drag.id) return;
    const previous = drag; drag = null; delete root.dataset.dragging;
    try { previous.capture.releasePointerCapture?.(previous.id); } catch {}
    if (previous.active) {
      suppressedClick = { id: previous.id }; clickTimer = view.setTimeout(clearDragClick, 0);
      try { host.localStorage?.setItem(POSITION_KEY, JSON.stringify(savedPosition)); } catch {}
    }
    motions.sync();
  };
  function cancelDrag() {
    if (drag) finishDrag({ type: 'pointercancel', pointerId: drag.id });
    clearDragClick();
  }
  for (const surface of [pet, root]) {
    listen(surface, 'pointerdown', beginDrag); listen(surface, 'pointermove', moveDrag);
    for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) listen(surface, event, finishDrag);
  }
  function autoPlace() {
    if (drag || disposed) return;
    needsAutoPlacement = true;
    if (!enabled || !visible || !initialPlacementReady) return;
    if (placementFrame !== null) view.cancelAnimationFrame?.(placementFrame);
    if (view.requestAnimationFrame) placementFrame = view.requestAnimationFrame(() => { placementFrame = null; if (drag || disposed) return; needsAutoPlacement = true; reposition(); });
    else reposition();
  }
  listen(view, 'resize', () => {
    if (view.innerWidth === viewportWidth && view.innerHeight === viewportHeight) return;
    viewportWidth = view.innerWidth; viewportHeight = view.innerHeight;
    cancelDrag(); dismissMenu(); view.clearTimeout(resizeTimer);
    resizeTimer = view.setTimeout(() => { resizeTimer = null; autoPlace(); }, 200);
  });
  // The first placement includes all initially enabled sections (including a
  // slow-loading Todo document), before the host's final reflow on this frame.
  if (host.initialConfiguration) void host.initialConfiguration.then(() => { initialPlacementReady = true; autoPlace(); });
  const activityChanged = () => {
    if (!enabled || !visible) return;
    if (!activePage()) { releasePresence({ paused: true }); cancelDrag(); dismissMenu(); }
    else { lastPresence = 0; void heartbeat(true); if (replyOpen) void loadHistory({ threadId: currentThreadId }); }
    motions.sync();
  };
  listen(document, 'visibilitychange', activityChanged);
  listen(view, 'pageshow', event => { if (event.persisted && enabled && visible) { openedAt = new Date().toISOString(); activityChanged(); } });
  listen(view, 'focus', activityChanged);
  listen(view, 'blur', () => { cancelDrag(); if (menu) { dismissMenu(); void heartbeat(true); } });
  listen(view, 'pagehide', () => { releasePresence(); characters.close(); abortRequests(); cancelDrag(); dismissMenu(); motions.stop(); });
  render();
  return {
    configure(settings) {
      const next = settings.companionEnabled === true, changed = next !== enabled;
      if (changed && !next) { releasePresence(); characters.close(); abortRequests(); cancelDrag(); replyOpen = false; syncNotice = false; dismissMenu(); }
      if (changed && next) { if (enabledBefore) openedAt = new Date().toISOString(); enabledBefore = true; visible = true; needsAutoPlacement = true; }
      enabled = next; render();
      if (next) characters.configure(settings.companionCharacter);
      if (changed && next) autoPlace();
      if (changed && next) { void loadHistory(); void heartbeat(true); }
      return changed;
    },
    poll: () => heartbeat(),
    refresh() { void loadHistory(); void heartbeat(true); },
    languageChanged() { pet.setAttribute('aria-label', t('pet')); input.setAttribute('aria-label', t('reply')); bubbles.setAttribute('aria-label', t('untitled')); thinking.setAttribute('aria-label', t('sending')); characters.languageChanged(); render(); if (menu) renderMenu(); },
    backgroundContextActions(context) { return enabled && context.surface === 'journal' ? [{ id: 'companion-visibility', label: t(visible ? 'hide' : 'show'), run: visible ? hide : show }, { id: 'companion-characters', label: t('characters'), run: () => { if (!visible) show(); showCharacters(); } }] : []; },
    containsTarget: target => root.contains(target),
    dismiss: dismissMenu,
    dispose() {
      if (disposed) return;
      releasePresence(); abortRequests(); cancelDrag(); disposed = true; enabled = false;
      characters.dispose(); motions.dispose(); if (placementFrame !== null) view.cancelAnimationFrame?.(placementFrame);
      view.clearTimeout(resizeTimer);
      for (const remove of listeners.splice(0)) remove(); dismissMenu(); root.remove();
    },
  };
}
