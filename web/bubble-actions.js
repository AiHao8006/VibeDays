import { createProjectPicker } from './project-picker.js';
import { diaryItems } from '../shared/diary-items.js';
import { diaryItemSources } from './diary-source-labels.js';

// Undo accepts Ctrl or ⌘; name the key that this keyboard actually uses.
export function undoShortcutLabel(navigator) {
  const platform = navigator?.userAgentData?.platform || navigator?.platform || '';
  return /^(mac|iphone|ipad|ipod)/i.test(platform) ? '⌘Z' : 'Ctrl+Z';
}

// Shared bubble actions; optional modules contribute their own menu items.
export function createBubbleActions(host) {
  const { document, view } = host;
  const t = (key, params) => host.translate(key, params);
  let menu = null, modal = null, origin = null, activeDialog = null;
  let manualSnapshot = null, manualInFlight = null, manualGeneration = 0, manualRevision;
  const make = (tag, cls, text) => {
    const node = document.createElement(tag); node.className = cls || '';
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const undoShortcut = () => undoShortcutLabel(view.navigator || globalThis.navigator);
  function restore() { if (origin) host.restoreFocus?.(origin); }
  function dismiss(restoreFocus = false) { menu?.remove(); menu = null; if (restoreFocus) restore(); }
  function closeDialog() {
    if (activeDialog?.busy) return;
    modal?.remove(); modal = null; activeDialog = null; restore();
  }
  function backDialog() {
    if (!activeDialog || activeDialog.busy) return;
    if (activeDialog.picker?.expanded) { activeDialog.picker.close(); return; }
    if (!activeDialog.dirty?.()) closeDialog();
  }
  function dialog(title) {
    dismiss(); modal?.remove(); host.clearNotice?.();
    modal = make('div', 'bubble-dialog-backdrop settings-dialog-backdrop');
    activeDialog = { busy: false, loading: false };
    const panel = make('div', 'bubble-editor settings-dialog');
    panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-modal', 'true'); panel.setAttribute('aria-label', title);
    panel.append(make('h2', '', title)); modal.append(panel); host.container.append(modal);
    modal.addEventListener('pointerdown', event => { if (event.target === modal) { event.preventDefault?.(); backDialog(); } });
    return panel;
  }
  function button(label, action, cls = '') {
    const node = make('button', cls, label); node.type = 'button'; if (action) node.addEventListener('click', action); return node;
  }
  async function copy(context) {
    const text = `${context.project.project_name || context.project.name}-${context.date}`;
    try {
      const clipboard = view.navigator?.clipboard || globalThis.navigator?.clipboard;
      if (!clipboard?.writeText) throw new Error('clipboard unavailable');
      await clipboard.writeText(text); host.announce(t('bubbleCopied')); restore(); return;
    } catch { /* A selectable fallback also works when browser clipboard access is denied. */ }
    const panel = dialog(t('bubbleCopyIndex')), input = make('textarea', 'bubble-copy-value');
    input.value = text; input.readOnly = true; input.setAttribute('aria-label', t('bubbleCopyIndex'));
    const actions = make('div', 'bubble-editor-buttons'); actions.append(button(t('bubbleClose'), closeDialog));
    panel.append(make('p', '', t('bubbleCopyManual')), input, actions);
    input.focus(); input.select?.();
  }
  async function request(url, options) {
    const controller = new AbortController();
    const timer = view.setTimeout(() => controller.abort(), 15000);
    try {
      const response = await (host.fetch || view.fetch.bind(view))(url, { ...options, signal: controller.signal });
      const value = await response.json();
      if (!response.ok) throw Object.assign(new Error(value.error || 'BUBBLE_EDIT_FAILED'), { status: response.status, code: value.error });
      return value;
    } finally { view.clearTimeout(timer); }
  }
  function invalidateManualRecords(revision) {
    if (revision !== undefined && revision === manualRevision) return;
    manualRevision = revision; manualGeneration++; manualSnapshot = null;
  }
  async function readManualRecords() {
    if (!manualInFlight) {
      const generation = manualGeneration;
      const pending = request('/api/manual-records').then(value => {
        if (generation === manualGeneration && !value.viewOnly) manualSnapshot = value;
        return { value, generation };
      });
      manualInFlight = pending;
      pending.finally(() => { if (manualInFlight === pending) manualInFlight = null; }).catch(() => {});
    }
    return manualInFlight;
  }
  async function notifySaved(context) {
    try { await host.saved?.(context); } catch { host.announce(t('bubbleEditReadFailed')); }
  }
  function contentFields(panel, initialSummary = '', summaryClass = '') {
    panel.classList.add('bubble-content-editor');
    const content = make('div', 'bubble-editor-content'); panel.append(content);
    const summaryField = make('label', 'bubble-editor-field'), summary = make('textarea', `bubble-edit-summary ${summaryClass}`.trim());
    summary.name = 'summary'; summary.dir = 'auto'; summary.rows = 3; summary.maxLength = 12000; summary.value = initialSummary;
    summary.setAttribute('aria-label', t('bubbleSummary'));
    summaryField.append(make('span', '', t('bubbleSummary')), summary);
    const itemList = make('div', 'bubble-editor-items'), add = button(t('bubbleAddItem'), null, 'bubble-add-item');
    content.append(summaryField, make('h3', 'bubble-editor-items-heading', t('bubbleItems')), itemList, add);
    return { content, summary, itemList, add };
  }
  function itemField(item, removeItem) {
    const element = make('div', 'bubble-editor-item'), label = make('label', 'bubble-editor-field');
    const heading = make('span', 'bubble-editor-item-heading'), caption = make('span', 'bubble-editor-item-number'), source = make('span', 'bubble-editor-item-source');
    const input = make('textarea', 'bubble-edit-item'); input.name = 'items'; input.dir = 'auto'; input.rows = 2; input.maxLength = 12000; input.value = item.text || '';
    const remove = button('−', removeItem, 'bubble-remove-item');
    heading.append(caption, source); label.append(heading, input); element.append(label, remove);
    return { element, caption, source, input, remove };
  }
  function renumberItems(rows) {
    rows.forEach((row, index) => { row.caption.textContent = t('bubbleItemNumber', { number: index + 1 }); row.remove.setAttribute('aria-label', t('bubbleRemoveItem', { number: index + 1 })); });
  }
  async function edit(context) {
    const panel = dialog(t('bubbleEditTitle', { name: context.project.project_name || context.project.name, date: context.date }));
    const { content, summary, itemList, add } = contentFields(panel, context.project.summary ?? context.project.brief ?? '');
    const state = status(content), session = activeDialog;
    let rows = [], baselineSummary = summary.value, baselineItems = diaryItems(context.project);
    const removedIds = new Set(), removedLegacyIndexes = new Set();
    const stripped = item => ({ id: item.id || null, text: item.text, source_members: [...(item.source_members || [])] });
    const snapshot = items => JSON.stringify(items.map(stripped));
    const draftItems = () => rows.map(row => ({ ...row.item, text: row.input.value }));
    const renumber = () => renumberItems(rows);
    function sourceCaption(row, record = value || context.project) {
      row.source.textContent = `(${diaryItemSources(record, row.item, { user: t('detailSourceUser'), unconfirmed: t('detailSourceUnconfirmed') })})`;
    }
    function addItem(item, anchorIndex = null, focus = false) {
      const row = { ...itemField(item, () => {
        if (session.busy) return;
        if (row.anchorIndex !== null) { if (row.item.id) removedIds.add(row.item.id); else removedLegacyIndexes.add(row.anchorIndex); }
        const index = rows.indexOf(row); rows = rows.filter(other => other !== row); row.element.remove(); renumber();
        (rows[index]?.input || rows[index - 1]?.input || add).focus();
      }), item: structuredClone(item), anchorIndex, initialText: item.text || '' };
      itemList.append(row.element); rows.push(row); sourceCaption(row); renumber();
      if (focus) row.input.focus();
      return row;
    }
    add.addEventListener('click', () => { if (!session.busy) addItem({ id: null, text: '', source_members: [], user_modified: true }, null, true); });
    const actions = make('div', 'bubble-editor-buttons');
    const cancel = button(t('bubbleCancel'), closeDialog);
    const save = button(t('bubbleSave'), () => { if (!session.busy) return session.save(); }, 'bubble-save');
    let value = null, blocked = false;
    baselineItems.forEach((item, index) => addItem(item, index));
    const current = () => activeDialog === session;
    session.dirty = () => summary.value !== baselineSummary || snapshot(draftItems()) !== snapshot(baselineItems);
    function controls() {
      if (!current()) return;
      save.disabled = session.busy || session.loading || blocked;
      cancel.disabled = session.busy;
      save.textContent = t(session.busy ? 'bubbleSaving' : session.loading ? 'loading' : 'bubbleSave');
      summary.disabled = add.disabled = session.busy;
      for (const row of rows) row.input.disabled = row.remove.disabled = session.busy;
      panel.setAttribute('aria-busy', String(session.busy || session.loading));
    }
    async function load() {
      if (!current() || session.loading) return null;
      session.loading = true; controls();
      try {
        const next = await request(`/api/bubble-edit?project=${encodeURIComponent(context.project.project_id || context.project.id)}&date=${encodeURIComponent(context.date)}`);
        if (!current()) return null;
        if (next.viewOnly) throw Object.assign(new Error('VIEW_ONLY'), { status: 403 });
        const nextSummary = next.summary ?? next.brief ?? '', nextItems = diaryItems(next);
        value = next;
        if (summary.value === baselineSummary) summary.value = nextSummary;
        const represented = new Set();
        for (const row of [...rows]) {
          if (row.anchorIndex === null) continue;
          let index = nextItems.findIndex(item => item.id && item.id === row.item.id);
          if (index < 0 && !row.item.id && row.anchorIndex < nextItems.length) index = row.anchorIndex;
          const item = nextItems[index];
          if (item && !represented.has(index)) {
            represented.add(index);
            if (row.input.value === row.initialText) row.input.value = item.text;
            row.item = structuredClone(item); row.anchorIndex = index; row.initialText = item.text; sourceCaption(row, next);
          } else if (row.input.value === row.initialText) {
            rows = rows.filter(other => other !== row); row.element.remove();
          } else {
            row.item = { id: null, text: row.input.value, source_members: [], user_modified: true }; row.anchorIndex = null; sourceCaption(row, next);
          }
        }
        // A stable identity never falls back to position: a new fact at the
        // same index must not inherit somebody's pending correction.
        nextItems.forEach((item, index) => { if (!represented.has(index) && !removedIds.has(item.id) && !(item.id == null && removedLegacyIndexes.has(index))) addItem(item, index); });
        baselineSummary = nextSummary; baselineItems = nextItems; value = next; blocked = false; state.hidden = true; renumber(); return next;
      } catch (error) {
        if (current()) { blocked = error.status === 403; state.hidden = false; state.textContent = t(blocked ? 'viewOnly' : 'bubbleEditReadFailed'); }
        return null;
      } finally { session.loading = false; controls(); }
    }
    session.save = () => session.pending ||= submit().finally(() => { session.pending = null; });
    async function submit() {
      if (!current() || session.busy || session.loading || blocked) return false;
      if ((!value && !await load()) || !current()) return false;
      const body = { project_id: value.project_id, date: value.date, revision: value.revision, summary: summary.value, items: draftItems().filter(item => item.text.trim()).map(stripped) };
      session.busy = true; controls();
      state.hidden = true;
      let succeeded = false;
      try {
        const receipt = await request('/api/bubble-edit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); host.recordUndo?.(receipt); succeeded = true;
      } catch (error) {
        if (current()) { if (error.status === 403) blocked = true; state.hidden = false; state.textContent = t(error.status === 409 ? 'bubbleEditConflict' : error.status === 403 ? 'viewOnly' : 'bubbleEditSaveFailed'); }
      } finally {
        session.busy = false;
        controls();
      }
      if (succeeded && activeDialog === session) { closeDialog(); host.announce(t('bubbleSaved')); await notifySaved(context); }
      return succeeded;
    }
    actions.append(cancel, save); panel.append(actions); summary.focus();
    await load();
  }
  function status(panel) {
    const node = make('p', 'bubble-editor-state'); node.hidden = true; node.setAttribute('role', 'alert'); panel.append(node); return node;
  }
  function chooseVisualScheme() {
    const panel = dialog(t('visualSchemeTitle')), session = activeDialog;
    return host.visualSchemes.show({
      panel, make, button, status: status(panel), close: closeDialog,
      current: () => activeDialog === session,
      busy: value => { session.busy = value; },
    });
  }
  function chooseInterfaceLanguage() {
    const panel = dialog(t('interfaceLanguageChange')), session = activeDialog;
    panel.classList.add('interface-language-dialog');
    const label = make('label', 'bubble-editor-field'); label.append(make('span', '', t('interfaceLanguageLabel')));
    const initial = host.interfaceLanguage.current();
    const choices = [
      { id: 'auto', name: t('interfaceLanguageAuto') },
      { id: 'zh', name: '中文', disabled: !host.interfaceLanguage.chineseFontAvailable },
      { id: 'en', name: 'English' },
    ];
    const picker = createProjectPicker({ document, view, label: t('interfaceLanguageLabel'), initial: choices.find(choice => choice.id === initial), projects: choices });
    const select = picker.control; select.classList.add('interface-language-control'); session.picker = picker;
    session.dirty = () => select.value !== initial;
    label.append(picker.element); panel.append(label);
    const state = status(panel), actions = make('div', 'bubble-editor-buttons');
    const cancel = button(t('bubbleCancel'), closeDialog), save = button(t('bubbleSave'), async () => {
      if (session.busy) return;
      picker.close();
      session.busy = true; select.disabled = save.disabled = cancel.disabled = true; state.hidden = true;
      try {
        await host.interfaceLanguage.save(select.value);
        session.busy = false; closeDialog(); host.announce(t('interfaceLanguageSaved'));
      } catch {
        state.hidden = false; state.textContent = t('interfaceLanguageSaveFailed');
      } finally { session.busy = false; select.disabled = save.disabled = cancel.disabled = false; }
    }, 'bubble-save');
    actions.append(cancel, save); panel.append(actions); select.focus();
  }
  function showError(node, error, action = null) {
    node.hidden = false;
    const key = action === 'merge-project' && error.code === 'MANUAL_RECORDS_INVALID' ? 'mergeProjectRestartRequired' : error.code === 'DIARY_EXISTS' ? 'diaryExists' : error.code === 'PROJECT_EXISTS' ? 'projectExists' : error.status === 409 ? 'manualConflict' : error.status === 403 ? 'viewOnly' : error.status === 404 ? 'manualMissing' : 'bubbleEditSaveFailed';
    node.textContent = t(key);
  }
  function manualForm(panel, state, primary, cancel, { context, inputs = [], apply = () => {}, body, success, deleting = false, restoreInputs = () => {}, reset = null }) {
    const session = activeDialog, normalLabel = primary.textContent;
    let value = null, blocked = false, conflict = false;
    const reload = reset ? button(t('manualReload'), async () => {
      if (session.busy || session.loading) return;
      invalidateManualRecords();
      if (await load(true) && current()) { reset(); conflict = false; reload.hidden = true; state.hidden = true; controls(); }
    }, 'manual-reload') : null;
    if (reload) { reload.hidden = true; panel.insertBefore(reload, primary.parentNode || primary.parent); }
    const current = () => activeDialog === session;
    function controls() {
      if (!current()) return;
      for (const input of inputs) input.disabled = session.busy;
      cancel.disabled = session.busy;
      primary.disabled = session.busy || session.loading && !value || blocked || conflict;
      primary.textContent = session.loading && !value ? t('loading') : session.busy ? t(deleting ? 'manualDeleting' : 'bubbleSaving') : normalLabel;
      if (reload) reload.disabled = session.busy || session.loading;
      panel.setAttribute('aria-busy', String(session.busy || session.loading));
      restoreInputs();
    }
    async function load(fresh = false) {
      if (!current() || session.loading) return null;
      if (!fresh && manualSnapshot) { value = manualSnapshot; apply(value); }
      session.loading = true; controls();
      try {
        let result = await readManualRecords();
        while (current() && result.generation !== manualGeneration) result = await readManualRecords();
        if (!current()) return null;
        const next = result.value;
        if (next.viewOnly) throw Object.assign(new Error('VIEW_ONLY'), { status: 403 });
        value = next; blocked = false; if (!conflict) state.hidden = true; apply(next); return next;
      } catch (error) {
        if (current()) { if (!value || error.status === 403) value = null; blocked = error.status === 403; showError(state, error); }
        return null;
      } finally { session.loading = false; controls(); }
    }
    async function submit() {
      if (!current() || session.busy || session.loading && !value || blocked || conflict) return false;
      if (!value && !await load()) return false;
      if (!current()) return false;
      const payload = body(value); if (!payload) return false;
      session.busy = true; state.hidden = true; controls();
      let result;
      try {
        result = await request('/api/manual-records', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
        invalidateManualRecords();
        host.recordUndo?.(result);
      } catch (error) {
        if (current()) {
          if (error.status === 409 && (!reload || error.code === 'MANUAL_RECORDS_CONFLICT')) {
            invalidateManualRecords();
            if (reload) { conflict = true; reload.hidden = false; }
            else { value = null; await load(); }
          }
          if (current() && !blocked) showError(state, error, payload.action);
        }
        return false;
      } finally { session.busy = false; controls(); }
      if (current()) { closeDialog(); host.announce(t(success)); await notifySaved({ ...context, action: payload.action, result }); }
      return true;
    }
    const persist = () => session.pending ||= submit().finally(() => { session.pending = null; });
    if (!deleting) session.save = persist;
    primary.addEventListener('click', () => { if (!session.busy) return persist(); });
    return { load, get value() { return value; } };
  }
  function projectNameInput() {
    const input = make('input', 'manual-project-name'); input.type = 'text'; input.maxLength = 200;
    input.placeholder = t('projectName'); input.setAttribute('aria-label', t('projectName')); input.dir = 'auto'; return input;
  }
  function projectSelect(context, newProject = null) {
    const initial = context.project ? { id: context.project.project_id || context.project.id, name: context.project.project_name || context.project.name } : null;
    const projects = [...(host.projects?.() || [])];
    if (initial && !projects.some(project => project.id === initial.id)) projects.unshift(initial);
    const picker = createProjectPicker({ document, view, label: t('chooseProject'), initial, projects, color: id => host.projectColor?.(id), newProject });
    activeDialog.picker = picker; return picker;
  }
  async function create(context) {
    const scoped = Boolean(context.project), newProjectValue = '__aidiary_new_project__';
    const panel = dialog(t('newDiary')); panel.className += ' manual-editor';
    const session = activeDialog;
    const state = status(panel), row = make('div', 'manual-diary-heading');
    const picker = projectSelect(context, { id: newProjectValue, name: t('newProject') }), project = picker.control;
    const name = projectNameInput(); name.hidden = true; name.disabled = true;
    picker.onChange(() => {
      const creating = project.value === newProjectValue; name.hidden = !creating; name.disabled = !creating;
      if (creating) name.focus();
    });
    const initialDate = host.today?.() || context.date || '';
    const date = make('input', 'manual-diary-date'); date.type = 'date'; date.value = initialDate; date.setAttribute('aria-label', t('diaryDate'));
    row.append(picker.element, date); panel.append(row, name);
    panel.addEventListener('pointerdown', event => { if (!picker.element.contains(event.target)) picker.close(); });
    panel.addEventListener('scroll', picker.close);
    const { content, summary, itemList, add } = contentFields(panel, '', 'manual-diary-summary');
    for (const node of [state, row, name]) content.insertBefore(node, summary.parentNode || summary.parent);
    content.addEventListener('scroll', picker.close);
    let rows = [];
    function addItem(focus = false) {
      if (session.busy) return;
      const item = itemField({ text: '' }, () => {
        if (session.busy) return;
        const index = rows.indexOf(item); rows = rows.filter(other => other !== item); item.element.remove(); renumberItems(rows);
        (rows[index]?.input || rows[index - 1]?.input || add).focus();
      });
      item.source.textContent = `(${t('detailSourceUser')})`;
      rows.push(item); itemList.append(item.element); renumberItems(rows);
      if (focus) item.input.focus();
    }
    add.addEventListener('click', () => addItem(true)); addItem();
    session.dirty = () => Boolean(summary.value.trim() || rows.some(item => item.input.value.trim()) || project.value === newProjectValue && name.value.trim() || date.value !== initialDate);
    const cancel = button(t('bubbleCancel'), closeDialog), save = button(t('bubbleSave'), null, 'bubble-save');
    const actions = make('div', 'bubble-editor-buttons'); actions.append(cancel, save); panel.append(actions);
    const form = manualForm(panel, state, save, cancel, {
      context, inputs: [project, name, date, summary], success: 'diaryCreated',
      reset() { summary.value = ''; name.value = ''; date.value = initialDate; rows = []; itemList.replaceChildren(); addItem(); },
      restoreInputs: () => { if (name.hidden) name.disabled = true; add.disabled = session.busy; for (const item of rows) item.input.disabled = item.remove.disabled = session.busy; },
      apply(value) {
        const previous = project.value; picker.fill(value.projects);
        if (previous && previous !== newProjectValue && !value.projects.some(item => item.id === previous)) showError(state, { status: 404 });
      },
      body(value) {
        const creating = project.value === newProjectValue;
        const invalid = !project.value || creating && !name.value.trim() || !date.value || !summary.value.trim();
        if (invalid) { state.hidden = false; state.textContent = t(creating && !name.value.trim() ? 'projectNameRequired' : 'diaryRequired'); (!project.value ? project : creating && !name.value.trim() ? name : !date.value ? date : summary).focus(); return null; }
        return { action: 'create-diary', revision: value.revision, ...(creating ? { project_name: name.value.trim() } : { project_id: project.value }), date: date.value, summary: summary.value, items: rows.filter(item => item.input.value.trim()).map(item => ({ id: null, text: item.input.value, source_members: [] })) };
      },
    });
    panel.addEventListener('keydown', event => {
      if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
      const target = event.target || document.activeElement;
      if ((event.ctrlKey || event.metaKey) && (target === summary || rows.some(item => item.input === target))) { event.preventDefault(); return save.click(); }
    });
    (scoped ? summary : project).focus(); await form.load();
  }
  async function rename(context) {
    const scoped = Boolean(context.project), panel = dialog(t('renameProject')); panel.className += ' manual-editor manual-project-editor';
    const session = activeDialog;
    const state = status(panel), picker = projectSelect(context), project = picker.control, name = projectNameInput();
    const baseName = project => project?.base_name ?? project?.name ?? '';
    let catalogName = baseName(picker.selected) || context.project?.base_name || context.project?.project_name || context.project?.name || ''; name.value = catalogName;
    session.dirty = () => name.value.trim() !== catalogName.trim();
    panel.append(picker.element, name);
    panel.addEventListener('pointerdown', event => { if (!picker.element.contains(event.target)) picker.close(); });
    panel.addEventListener('scroll', picker.close);
    picker.onChange(() => { catalogName = baseName(picker.selected); name.value = catalogName; name.focus(); name.select?.(); });
    const cancel = button(t('bubbleCancel'), closeDialog), save = button(t('bubbleSave'), null, 'bubble-save');
    const actions = make('div', 'bubble-editor-buttons'); actions.append(cancel, save); panel.append(actions);
    const form = manualForm(panel, state, save, cancel, {
      context, inputs: [project, name], success: 'projectRenamed',
      reset() { name.value = catalogName; },
      apply(value) {
        const previous = project.value; picker.fill(value.projects);
        if (name.value === catalogName) name.value = baseName(picker.selected);
        catalogName = baseName(picker.selected);
        if (previous && !project.value) showError(state, { status: 404 });
      },
      body(value) {
        if (!project.value || !name.value.trim()) { state.hidden = false; state.textContent = t(!project.value ? 'chooseProject' : 'projectNameRequired'); (!project.value ? project : name).focus(); return null; }
        if (!value.projects.some(item => item.id === project.value)) { showError(state, { status: 404 }); return null; }
        return { action: 'rename-project', revision: value.revision, project_id: project.value, name: name.value.trim() };
      },
    });
    panel.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229 && (event.target || document.activeElement) === name) { event.preventDefault(); return save.click(); } });
    (scoped ? name : project).focus(); if (scoped) name.select?.(); await form.load();
  }
  async function remove(context, kind) {
    const isProject = kind === 'project', name = context.project.project_name || context.project.name;
    const panel = dialog(t(isProject ? 'deleteProjectConfirm' : 'deleteDiaryConfirm', { name, date: context.date })); panel.className += ' manual-delete';
    const state = status(panel), cancel = button(t('bubbleCancel'), closeDialog), confirm = button(t('delete'), null, 'bubble-delete');
    const actions = make('div', 'bubble-editor-buttons'); actions.append(cancel, confirm); panel.append(actions); cancel.focus();
    const form = manualForm(panel, state, confirm, cancel, {
      context, success: isProject ? 'projectDeleted' : 'diaryDeleted', deleting: true,
      body: value => ({ action: isProject ? 'delete-project' : 'delete-diary', revision: value.revision, project_id: context.project.project_id || context.project.id, ...(!isProject ? { date: context.date } : {}) }),
    });
    await form.load();
  }
  async function merge(context) {
    const sourceId = context.project.project_id || context.project.id;
    const panel = dialog(t('mergeProject')); panel.className += ' manual-editor manual-project-editor';
    const state = status(panel), session = activeDialog;
    const source = make('p', 'manual-merge-source', t('mergeProjectSource', { name: context.project.project_name || context.project.name })); source.dir = 'auto';
    const picker = createProjectPicker({ document, view, label: t('mergeProjectTarget'), projects: (host.projects?.() || []).filter(project => project.id !== sourceId), color: id => host.projectColor?.(id), search: { label: t('mergeProjectSearch'), empty: t('mergeProjectNoMatches') } });
    session.picker = picker;
    const target = picker.control;
    // The sentence ending in “into:” leads straight to the destination choice;
    // the consequence follows the choice it describes.
    panel.append(source, picker.element, make('p', 'manual-merge-help', t('mergeProjectHelp', { undo: undoShortcut() })));
    panel.addEventListener('pointerdown', event => { if (!picker.element.contains(event.target)) picker.close(); });
    panel.addEventListener('scroll', picker.close);
    const cancel = button(t('bubbleCancel'), closeDialog), save = button(t('mergeProjectConfirm'), null, 'bubble-save');
    const actions = make('div', 'bubble-editor-buttons'); actions.append(cancel, save); panel.append(actions);
    const form = manualForm(panel, state, save, cancel, {
      context, inputs: [target], success: 'projectMerged', reset() { target.value = ''; },
      apply(value) { picker.fill(value.projects.filter(project => project.id !== sourceId)); },
      body(value) {
        if (!target.value) { state.hidden = false; state.textContent = t('mergeProjectTarget'); target.focus(); return null; }
        if (!value.projects.some(project => project.id === sourceId) || !value.projects.some(project => project.id === target.value)) { showError(state, { status: 404 }); return null; }
        return { action: 'merge-project', revision: value.revision, project_id: sourceId, target_id: target.value };
      },
    });
    target.focus(); await form.load();
  }
  async function viewProjectSources(context, project) {
    const panel = dialog(t('viewProjectSources')); panel.classList.add('project-sources-dialog');
    const session = activeDialog, projectId = project.id || project.project_id;
    const state = status(panel), list = make('ul', 'project-source-list');
    const reload = button(t('manualReload'), load, 'manual-reload'); reload.hidden = true;
    const close = button(t('bubbleClose'), closeDialog), actions = make('div', 'bubble-editor-buttons');
    actions.append(close); panel.append(list, reload, actions);
    let revision = null, editable = host.writable();
    const current = () => activeDialog === session;
    function controls() {
      if (!current()) return;
      const busy = session.busy || session.loading;
      for (const remove of list.querySelectorAll('.project-source-remove')) remove.disabled = !revision || busy;
      close.disabled = session.busy; reload.disabled = busy;
      panel.setAttribute('aria-busy', String(busy));
    }
    function render(sources) {
      list.replaceChildren(...sources.map(source => {
        const projectName = source.display_name || source.name;
        const label = source.source_label ? t('projectSourceLabel', { name: projectName, source: source.source_label }) : projectName;
        const row = make('li', 'project-source-row'), text = make('span', 'project-source-text'), name = make('span', 'project-source-name', projectName);
        name.dir = 'auto'; text.append(name);
        // The origin is a quiet tag beside the name rather than punctuation
        // in one language's style.
        if (source.source_label) { const origin = make('span', 'project-source-origin', source.source_label); origin.dir = 'auto'; text.append(origin); }
        row.append(text);
        if (editable && source.detachable !== false) {
          const remove = button('\u2212', () => detach(source), 'project-source-remove');
          remove.title = t('detachProjectSource', { name: label }); remove.setAttribute('aria-label', remove.title);
          row.append(remove);
        }
        return row;
      }));
      controls();
    }
    async function load() {
      if (!current() || session.loading) return;
      session.loading = true; reload.hidden = true; state.hidden = true; controls();
      try {
        let result = await readManualRecords();
        while (current() && result.generation !== manualGeneration) result = await readManualRecords();
        if (!current()) return;
        const { value } = result;
        const sources = value.projects.find(item => item.id === projectId)?.original_projects || [];
        editable = sources.length > 1 && !value.viewOnly && host.writable(); revision = editable ? value.revision : null;
        render(sources);
        if (sources.length < 2) { state.hidden = false; state.textContent = t('projectSourcesEmpty'); }
      } catch (error) {
        if (current()) { showError(state, error); reload.hidden = false; }
      } finally {
        session.loading = false; controls();
      }
    }
    async function detach(source) {
      if (!current() || !revision || !editable || session.loading || session.busy || !host.writable()) return;
      const action = 'detach-project-source';
      session.busy = true; state.hidden = true; controls();
      let result;
      try {
        result = await request('/api/manual-records', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action, revision, project_id: projectId, source_id: source.source_id, source_project_id: source.project_id }),
        });
        invalidateManualRecords(); host.recordUndo?.(result);
      } catch (error) {
        if (!current()) return;
        if (error.status === 409 || error.status === 404) {
          invalidateManualRecords(); revision = null; reload.hidden = false;
          state.hidden = false; state.textContent = t('projectSourcesChanged');
        } else {
          if (error.status === 403) { editable = false; revision = null; }
          showError(state, error);
        }
      } finally {
        session.busy = false; controls();
      }
      if (!reload.hidden && current()) reload.focus();
      if (result && current()) { closeDialog(); host.announce(t('projectSourceDetached')); await notifySaved({ ...context, action, result }); }
    }
    render(project.original_projects); close.focus();
    if (editable) await load();
  }
  async function run(action, context) {
    const previousFocus = document.activeElement, previousMenu = menu;
    dismiss();
    try {
      await action.run(context);
      const focused = document.activeElement;
      const connected = focused?.isConnected ?? host.container.contains(focused);
      const focusedTarget = connected && focused !== previousFocus && focused !== document.body && focused !== document.documentElement && !previousMenu?.contains(focused);
      if (!modal && !menu && !focusedTarget) restore();
    }
    catch {
      const panel = dialog(t('bubbleActionFailed')), actions = make('div', 'bubble-editor-buttons');
      actions.append(button(t('bubbleClose'), closeDialog)); panel.append(actions); panel.querySelector('button')?.focus();
    }
  }
  function open(event, context, target) {
    if (modal || !context) return;
    const type = context.type || 'bubble', writable = host.writable();
    const projectId = context.project?.project_id || context.project?.id;
    const project = projectId && ((host.projects?.() || []).find(item => item.id === projectId) || context.project);
    const hasSources = project?.original_projects?.length > 1;
    const backgroundActions = type === 'all' ? host.backgroundActions?.(context) || [] : [];
    const chooseScheme = type === 'all' && context.mainDiary && writable && host.visualSchemes;
    if (type !== 'bubble' && !writable && !backgroundActions.length && !chooseScheme && !hasSources) return;
    event.preventDefault(); event.stopPropagation?.();
    const targetBox = target.getBoundingClientRect?.() || { left: 8, bottom: 8 };
    host.beforeMenu?.(); host.dismissExtensions?.(); dismiss(); origin = { ...context, target };
    // Related actions stay together and a divider separates each kind, so the
    // menu's layout shows what an action affects: the project, the page's
    // appearance, this diary, an optional feature, or a deletion.
    const projectActions = [], appearanceActions = [], diaryActions = [], featureActions = [], deleteActions = [];
    if (writable) {
      projectActions.push({ id: 'create-diary', label: t('newDiary'), run: () => create(context) });
      projectActions.push({ id: 'rename-project', label: t('renameProject'), run: () => rename(context) });
      if (context.project) projectActions.push({ id: 'merge-project', label: t('mergeProject'), run: () => merge(context) });
    }
    if (hasSources) projectActions.push({ id: 'view-project-sources', label: t('viewProjectSources'), run: () => viewProjectSources(context, project) });
    if (writable && host.colors) projectActions.push({ id: 'project-colors', label: t('projectColors'), run: () => host.colors(projectId, origin) });
    if (chooseScheme) appearanceActions.push({ id: 'visual-scheme', label: t('visualSchemeChange'), run: chooseVisualScheme });
    if (type === 'all' && context.mainDiary && writable && host.interfaceLanguage) appearanceActions.push({ id: 'interface-language', label: t('interfaceLanguageChange'), run: chooseInterfaceLanguage });
    if (type === 'bubble') {
      diaryActions.push({ id: 'copy-index', label: t('bubbleCopyIndex'), run: () => copy(context) });
      if (writable) diaryActions.push({ id: 'edit', label: t('bubbleEdit'), run: () => edit(context) });
      diaryActions.push(...host.actions(context));
      if (writable) deleteActions.push({ id: 'delete-diary', label: t('deleteDiary'), danger: true, run: () => remove(context, 'diary') });
    } else if (type === 'track') featureActions.push(...host.actions(context));
    else if (type === 'project' && writable) deleteActions.push({ id: 'delete-project', label: t('deleteProject'), danger: true, run: () => remove(context, 'project') });
    featureActions.push(...backgroundActions);
    const groups = [projectActions, appearanceActions, diaryActions, featureActions, deleteActions].filter(group => group.length);
    const actions = groups.flat(), groupStarts = new Set(groups.slice(1).map(group => group[0]));
    if (!actions.length) return;
    menu = make('div', 'bubble-context-menu'); menu.setAttribute('role', 'menu'); menu.setAttribute('aria-label', t('bubbleActions'));
    const buttons = actions.map(action => {
      const classes = [action.danger ? 'context-delete' : '', groupStarts.has(action) ? 'context-group-start' : ''].filter(Boolean).join(' ');
      const node = button(action.label, event => { event?.stopPropagation?.(); return run(action, context); }, classes); node.dataset.action = action.id; node.setAttribute('role', 'menuitem'); menu.append(node); return node;
    });
    host.container.append(menu);
    menu.addEventListener('contextmenu', event => { event.preventDefault(); event.stopPropagation?.(); });
    const box = menu.getBoundingClientRect?.() || { width: 220, height: actions.length * 38 };
    const x = event.clientX || targetBox.left, y = event.clientY || targetBox.bottom;
    menu.style.left = Math.max(8, Math.min(x, view.innerWidth - box.width - 8)) + 'px';
    menu.style.top = Math.max(8, Math.min(y, view.innerHeight - box.height - 8)) + 'px';
    menu.addEventListener('keydown', event => {
      const at = buttons.indexOf(document.activeElement);
      let next;
      if (event.key === 'ArrowDown') next = (at + 1) % buttons.length;
      if (event.key === 'ArrowUp') next = (at - 1 + buttons.length) % buttons.length;
      if (event.key === 'Home') next = 0;
      if (event.key === 'End') next = buttons.length - 1;
      if (next !== undefined) { event.preventDefault(); buttons[next].focus(); }
      if (event.key === 'Tab') dismiss();
    });
    buttons[0]?.focus();
  }
  document.addEventListener('pointerdown', event => { if (menu && !menu.contains(event.target)) dismiss(); }, true);
  document.addEventListener('contextmenu', event => { if (menu && !menu.contains(event.target)) dismiss(); }, true);
  document.addEventListener('keydown', event => {
    if ((event.key === 'ContextMenu' || event.key === 'F10' && event.shiftKey) && menu && !menu.contains(event.target)) dismiss();
  }, true);
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (modal) {
      if (event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation?.(); backDialog(); }
      if (event.key === 'Tab') {
        const items = [...modal.querySelectorAll('input,select,textarea,button')].filter(node => !node.disabled && !node.hidden && node.tabIndex !== -1);
        const first = items[0], last = items.at(-1);
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    } else if (menu && event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation?.(); dismiss(true); }
  });
  view.addEventListener('resize', () => { dismiss(); activeDialog?.picker?.reposition(); }); host.scroll?.addEventListener('scroll', () => dismiss());
  return {
    attach(node, context) {
      const resolve = event => typeof context === 'function' ? context(event) : context;
      node.addEventListener('contextmenu', event => open(event, resolve(event), node));
      node.addEventListener('keydown', event => {
        if (event.key === 'ContextMenu' || event.key === 'F10' && event.shiftKey) open(event, resolve(event), node);
      });
    },
    dismiss,
    invalidateManualRecords,
    save() { return activeDialog ? activeDialog.save?.() ?? false : true; },
    get editing() { return Boolean(modal); },
    containsTarget: target => Boolean(menu?.contains(target) || modal?.contains(target)),
    get active() { return Boolean(menu || modal); },
  };
}
