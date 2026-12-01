import { PROJECT_COLOR_PRESETS, allocateProjectColors, projectColorStateSignature } from '../shared/project-color-model.js';
import { PROJECT_ICONS, DEFAULT_PROJECT_ICON } from '../shared/project-icon-model.js';
import { projectIcon } from './project-icon.js';

/** Color gestures stay local until the complete draft is saved atomically. */
export function createProjectColors(host) {
  const document = host.document || globalThis.document, view = host.view || globalThis;
  const t = (key, params) => (host.translate || host.t)(key, params);
  const container = host.container || host.root;
  const requestFrame = host.requestFrame || view.requestAnimationFrame?.bind(view) || globalThis.requestAnimationFrame || (fn => queueMicrotask(fn));
  const make = (tag, cls, text) => { const node = document.createElement(tag); node.className = cls || ''; if (text !== undefined) node.textContent = text; return node; };
  const button = (text, fn, cls = '') => { const node = make('button', cls, text); node.type = 'button'; node.addEventListener('click', fn); return node; };
  let current = null, baseline = null, draft = null, displayed = [], modal = null, panel = null, refs = null;
  let session = 0, generation = 0, busy = null, read = null, loading = false, origin = null, contextual = null;
  let stateKey = '', needsReload = false, reloadAvailable = false, observedRevision, readRevision, framePending = false, popover = null;
  const history = [], rows = new Map();
  const fromState = state => ({ seed: state?.document?.seed?.value || 0, pins: new Map((state?.projects || []).map(project => [project.id, project.manual ? project.color.toLowerCase() : null])), icons: new Map((state?.projects || []).map(project => [project.id, project.iconManual ? project.icon : null])) });
  const cloneDraft = value => ({ seed: value.seed, pins: new Map(value.pins), icons: new Map(value.icons) });
  const draftSignature = value => JSON.stringify([value?.seed || 0, ...['pins','icons'].map(key => [...(value?.[key] || [])].sort(([a], [b]) => a.localeCompare(b)))]);
  const dirty = () => Boolean(baseline && draft && draftSignature(draft) !== draftSignature(fromState(baseline)));
  function preview() {
    if (!baseline || !draft) return [];
    if (!dirty()) return baseline.projects;
    const document = { seed: { value: draft.seed }, assignments: [...draft.pins].map(([project_id, color]) => ({ project_id, color })) };
    const colors = allocateProjectColors(baseline.projects, document, baseline.aliases);
    return baseline.projects.map(project => ({ ...project, manual: Boolean(draft.pins.get(project.id)), color: colors.get(project.id), icon: draft.icons.get(project.id) || project.icon || DEFAULT_PROJECT_ICON, iconManual: Boolean(draft.icons.get(project.id)) }));
  }
  function stateMessage(key = '', reload = false) {
    stateKey = key; reloadAvailable = reload;
    if (!refs) return;
    refs.state.hidden = !key; refs.message.textContent = key ? t(key) : ''; refs.reload.hidden = !reload;
  }
  function closePopover(restoreFocus = true) {
    if (!popover) return false;
    const trigger = rows.get(popover.projectId)?.color;
    popover.element.remove(); popover = null;
    if (trigger) { trigger.setAttribute('aria-expanded', 'false'); if (restoreFocus) trigger.focus(); }
    return true;
  }
  function close(restoreFocus = true) {
    if (busy) return false;
    session++; closePopover(false); modal?.remove(); modal = panel = refs = null;
    baseline = draft = null; displayed = []; history.length = 0; rows.clear(); loading = false; framePending = false;
    if (origin && restoreFocus) host.restoreFocus ? host.restoreFocus(origin) : origin.focus?.();
    return true;
  }
  function back() {
    if (closePopover()) return true;
    if (!dirty() && !busy) return close();
    return false;
  }
  function updateControls() {
    if (!refs) return;
    const blocked = Boolean(busy), viewOnly = Boolean(baseline?.viewOnly), available = Boolean(baseline);
    panel.setAttribute('aria-busy', String(blocked || loading));
    refs.cancel.disabled = refs.close.disabled = blocked;
    refs.save.disabled = blocked || !available || viewOnly || !dirty() || needsReload;
    refs.save.textContent = t(blocked ? 'bubbleSaving' : !available && loading ? 'loading' : 'bubbleSave');
    refs.reassign.disabled = blocked || viewOnly || needsReload || !displayed.some(project => !project.manual);
    refs.reset.disabled = blocked || viewOnly || needsReload || !displayed.some(project => project.manual);
    refs.reload.disabled = blocked || loading;
    for (const { color, move } of rows.values()) color.disabled = move.disabled = blocked || viewOnly || needsReload;
    if (popover) {
      for (const input of popover.element.querySelectorAll('button,input')) input.disabled = blocked || viewOnly || needsReload;
      const project=displayed.find(project=>project.id===popover.projectId);
      popover.automatic.disabled ||= !project?.manual;
    }
  }
  function changeDraft(change) {
    if (!draft || busy || baseline.viewOnly || needsReload) return false;
    const previous = cloneDraft(draft), signature = draftSignature(draft);
    change(draft);
    if (signature === draftSignature(draft)) return false;
    history.push(previous); if (history.length > 100) history.shift();
    stateMessage(); schedulePreview(); updateControls(); return true;
  }
  function setManual(id, color) { return changeDraft(value => value.pins.set(id, color.toLowerCase())); }
  function toggleFixed(id) {
    const project = displayed.find(project => project.id === id); if (!project) return false;
    return changeDraft(value => {
      const fixed = project.manual || project.iconManual;
      value.pins.set(id, fixed ? null : project.color.toLowerCase());
      value.icons.set(id, fixed ? null : project.icon || DEFAULT_PROJECT_ICON);
    });
  }
  function undoDraft() {
    if (!modal || busy || !history.length) return false;
    draft = history.pop(); stateMessage(needsReload ? 'projectColorsConflict' : '', needsReload); schedulePreview(); updateControls(); return true;
  }
  function positionPopover() {
    if (!popover) return;
    const box = rows.get(popover.projectId)?.color.getBoundingClientRect(); if (!box) return;
    const width = Math.min(304, Math.max(180, (view.innerWidth || 800) - 32));
    popover.element.style.width = width + 'px';
    const height = popover.element.getBoundingClientRect().height || (popover.mode === 'icons' ? 360 : popover.advanced ? 282 : 236), viewportHeight = view.innerHeight || 600;
    popover.element.style.left = Math.max(16, Math.min(box.left, (view.innerWidth || 800) - width - 16)) + 'px';
    const preferred = box.bottom + height + 8 <= viewportHeight ? box.bottom + 8 : box.top - height - 8;
    popover.element.style.top = Math.max(16, Math.min(preferred, viewportHeight - height - 16)) + 'px';
  }
  function updatePopover() {
    if (!popover) return;
    const project = displayed.find(project => project.id === popover.projectId); if (!project) { closePopover(); return; }
    for (const preset of popover.presets) preset.setAttribute('aria-pressed', String(preset.value === project.color));
    const visible = popover.icons.filter(preset => !preset.hidden);
    const activeIcon = visible.find(preset => preset.value === (project.icon || DEFAULT_PROJECT_ICON)) || visible[0];
    for (const preset of popover.icons) {
      preset.setAttribute('aria-pressed', String(preset.value === project.icon));
      preset.tabIndex = preset === activeIcon ? 0 : -1;
    }
    popover.colorStatus.textContent = t(project.manual ? 'appearanceManual' : 'appearanceAlgorithm');
    popover.automatic.setAttribute('aria-pressed',String(!project.manual));
    popover.iconStatus.textContent = t(project.iconManual ? 'appearanceManual' : project.iconAssigned ? 'appearanceLuna' : 'appearanceDefault');
    popover.iconStatus.classList.toggle('is-manual', Boolean(project.iconManual));
    popover.element.style.setProperty('--preview-color', project.color);
    if (document.activeElement !== popover.custom) popover.custom.value = project.color;
    positionPopover();
  }
  function openPopover(projectId) {
    if (busy || baseline?.viewOnly || needsReload) return;
    if (popover?.projectId === projectId) { closePopover(); return; }
    closePopover(false);
    const project = displayed.find(project => project.id === projectId); if (!project) return;
    const element = make('div', 'project-colors-popover'); element.setAttribute('role', 'group'); element.setAttribute('aria-label', t('projectColorsChoose', { name: project.name }));
    const title = make('div', 'project-colors-palette-title', t('projectColorsPalette')), palette = make('div', 'project-colors-palette');
    const presets = PROJECT_COLOR_PRESETS.map(color => {
      const preset = button('', () => setManual(projectId, color), 'project-color-preset'); preset.value = color;
      preset.style.setProperty('--preset-color', color); preset.title = t('projectColorsPreset', { color }); preset.setAttribute('aria-label', preset.title); palette.append(preset); return preset;
    });
    const customRow = make('label', 'project-colors-custom-row'), custom = make('input', 'project-color-custom'); custom.type = 'color'; custom.value = project.color;
    custom.setAttribute('aria-label', t('projectColorsCustom')); customRow.append(make('span', '', t('projectColorsCustom')), custom); customRow.hidden = true;
    custom.addEventListener('change', () => setManual(projectId, custom.value));
    const advanced = button(t('projectColorsCustomShow'), () => {
      popover.advanced = !popover.advanced; customRow.hidden = !popover.advanced; advanced.setAttribute('aria-expanded', String(popover.advanced)); positionPopover();
    }, 'project-colors-advanced'); advanced.setAttribute('aria-expanded', 'false');
    const tabs = make('div', 'appearance-tabs'); tabs.setAttribute('role', 'tablist'); tabs.setAttribute('aria-label', t('projectColors'));
    const colorsPane = make('div', 'appearance-colors'), iconsPane = make('div', 'appearance-icons');
    const colorStatus = make('span', 'appearance-source'), iconStatus = make('span', 'appearance-source');
    const colorTab = button(t('appearanceColor'), () => switchMode('colors'), 'appearance-tab');
    const iconTab = button(t('appearanceIcon'), () => switchMode('icons'), 'appearance-tab');
    for (const [key, tab, pane] of [['colors', colorTab, colorsPane], ['icons', iconTab, iconsPane]]) {
      tab.setAttribute('role', 'tab'); tab.id = 'appearance-tab-' + key; tab.setAttribute('aria-controls', 'appearance-pane-' + key);
      pane.id = 'appearance-pane-' + key; pane.setAttribute('role', 'tabpanel'); pane.setAttribute('aria-labelledby', tab.id);
      tab.addEventListener('keydown', event => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) { event.preventDefault(); const next = event.key === 'Home' ? 'colors' : event.key === 'End' ? 'icons' : key === 'colors' ? 'icons' : 'colors'; switchMode(next); (next === 'colors' ? colorTab : iconTab).focus(); } });
    }
    const search = make('input', 'appearance-icon-search'); search.type = 'search'; search.placeholder = t('appearanceSearch'); search.setAttribute('aria-label', t('appearanceSearch'));
    const grid = make('div', 'appearance-icon-grid'); grid.setAttribute('role', 'group'); grid.setAttribute('aria-label', t('appearanceIcon'));
    const empty = make('p', 'appearance-icon-empty', t('appearanceNoIcons')); empty.hidden = true; empty.setAttribute('role', 'status');
    const icons = PROJECT_ICONS.map(icon => {
      const preset = button('', () => changeDraft(value => value.icons.set(projectId, icon.id)), 'appearance-icon-option'); preset.value = icon.id;
      preset.title = document.documentElement.lang?.startsWith('zh') ? icon.labelZh || icon.label : icon.label;
      preset.setAttribute('aria-label', preset.title); preset.append(projectIcon(document, icon.id)); grid.append(preset); return preset;
    });
    function filterIcons() {
      const query = search.value.trim().toLocaleLowerCase();
      for (let index = 0; index < icons.length; index++) icons[index].hidden = ![PROJECT_ICONS[index].id, PROJECT_ICONS[index].label, PROJECT_ICONS[index].labelZh || ''].join(' ').toLocaleLowerCase().includes(query);
      const shown = icons.filter(icon => !icon.hidden), selected = shown.find(icon => icon.getAttribute?.('aria-pressed') === 'true') || shown[0];
      for (const icon of icons) icon.tabIndex = icon === selected ? 0 : -1;
      empty.hidden = shown.length > 0;
    }
    search.addEventListener('input', filterIcons);
    grid.addEventListener('keydown', event => {
      if (!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End'].includes(event.key)) return;
      const shown = icons.filter(icon => !icon.hidden), index = shown.indexOf(event.target); if (index < 0) return;
      event.preventDefault();
      const step = {ArrowLeft:-1,ArrowRight:1,ArrowUp:-6,ArrowDown:6}[event.key];
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? shown.length - 1 : Math.max(0, Math.min(shown.length - 1, index + step));
      for (const icon of icons) icon.tabIndex = icon === shown[next] ? 0 : -1;
      shown[next].focus({preventScroll:true}); shown[next].scrollIntoView?.({block:'nearest'});
    });
    function switchMode(mode) {
      popover.mode = mode; colorsPane.hidden = mode !== 'colors'; iconsPane.hidden = mode !== 'icons';
      colorTab.setAttribute('aria-selected', String(mode === 'colors')); iconTab.setAttribute('aria-selected', String(mode === 'icons'));
      colorTab.tabIndex = mode === 'colors' ? 0 : -1; iconTab.tabIndex = mode === 'icons' ? 0 : -1;
      positionPopover();
    }
    const automatic=button(t('projectColorsRelease'),()=>changeDraft(value=>value.pins.set(projectId,null)),'project-color-automatic');
    tabs.append(colorTab, iconTab); colorsPane.append(colorStatus, title, palette, advanced, customRow, automatic); iconsPane.append(iconStatus, search, grid, empty);
    element.append(tabs, colorsPane, iconsPane); panel.append(element);
    popover = { element, projectId, presets, custom, icons, colorStatus, iconStatus, automatic, advanced: false, mode:'colors' }; rows.get(projectId).color.setAttribute('aria-expanded', 'true'); updatePopover(); switchMode('colors'); filterIcons();
    (presets.find(preset => preset.value === project.color) || presets[0]).focus();
  }
  function createRow(project) {
    const row = make('div', 'project-color-row'); row.dataset.projectId = project.id;
    const color = button('', () => openPopover(project.id), 'project-color-swatch'); color.setAttribute('aria-haspopup', 'true'); color.setAttribute('aria-expanded', 'false');
    const label = make('span', 'project-color-label'), name = make('span', 'project-color-name'), status = make('span', 'project-color-status'); name.dir = 'auto';
    label.append(name, status);
    const move = button('', () => toggleFixed(project.id), 'project-color-move');
    row.append(color, move); return { row, color, name, label, status, move };
  }
  function paintRows() {
    if (!refs || !baseline) return;
    const focused = document.activeElement;
    const focusedId = Object.hasOwn(baseline.aliases || {}, contextual) ? baseline.aliases[contextual] : contextual;
    const ids = new Set(displayed.map(project => project.id));
    for (const [id, entry] of rows) if (!ids.has(id)) { entry.row.remove(); rows.delete(id); }
    const projects=[...displayed].sort((a,b)=>Number(b.id===focusedId)-Number(a.id===focusedId));
    const positions = { manual: 0, automatic: 0 };
    for (const project of projects) {
      if (!rows.has(project.id)) rows.set(project.id,createRow(project));
      const entry=rows.get(project.id); entry.name.textContent=project.name; entry.name.title=project.name;
      entry.color.style.setProperty('--project-color',project.color); entry.color.value=project.color;
      entry.status.textContent = project.manual && project.iconManual ? t('appearanceFixedBoth') : project.manual ? t('appearanceFixedColor') : project.iconManual ? t('appearanceFixedIcon') : '';
      entry.status.hidden = !entry.status.textContent;
      entry.color.replaceChildren(projectIcon(document,project.icon),entry.label);
      entry.color.title=t('projectColorsChoose',{name:project.name}); entry.color.setAttribute('aria-label',entry.color.title);
      const fixed = project.manual || project.iconManual, group = fixed ? 'manual' : 'automatic';
      entry.move.textContent = t(fixed ? 'appearanceUseAutomatic' : 'appearanceKeepCurrent');
      entry.move.title = t(fixed ? 'appearanceReleaseProject' : 'appearancePinProject', { name: project.name }); entry.move.setAttribute('aria-label', entry.move.title);
      const list = refs.groups[group].list, position = list.children[positions[group]++];
      if (position !== entry.row) list.insertBefore(entry.row, position || null);
    }
    for (const key of ['manual', 'automatic']) {
      refs.groups[key].count.textContent = String(positions[key]); refs.groups[key].empty.hidden = positions[key] > 0;
    }
    if(focused&&panel.contains(focused)&&document.activeElement!==focused)focused.focus();
    updatePopover();updateControls();
  }
  function flushPreview() {
    framePending = false; if (!modal || !draft) return;
    displayed = preview(); paintRows();
  }
  function schedulePreview() {
    if (framePending) return;
    framePending = true; const active = session;
    requestFrame(() => { if (active === session && framePending) flushPreview(); });
  }
  function build() {
    const heading = make('div', 'project-colors-heading'), closeButton = button('×', close, 'project-colors-close'); closeButton.title = t('bubbleClose'); closeButton.setAttribute('aria-label', t('bubbleClose'));
    heading.append(make('h2', '', t('projectColors')), closeButton);
    const list = make('div', 'project-colors-list'); list.setAttribute('aria-label', t('projects')); list.addEventListener('scroll', positionPopover);
    const groups = {};
    for (const key of ['manual', 'automatic']) {
      const section = make('section', 'project-colors-section project-colors-' + key), title = make('h3', 'project-colors-section-title');
      const titleText = t(key === 'manual' ? 'appearanceFixedGroup' : 'appearanceAutomaticGroup');
      section.setAttribute('aria-label', titleText);
      const count = make('span', 'project-colors-section-count', '0'); title.append(make('span', '', titleText), count);
      const hint = make('p', 'project-colors-section-hint', t(key === 'manual' ? 'appearanceFixedHint' : 'appearanceAutomaticHint'));
      const projectList = make('div', 'project-colors-section-list'), empty = make('p', 'project-colors-section-empty', t('appearanceEmptyGroup'));
      section.append(title, hint, projectList, empty); list.append(section); groups[key] = { section, count, list: projectList, empty };
    }
    const options = make('div', 'project-colors-options');
    const reassign = button(t('projectColorsReassign'), () => changeDraft(value => { value.seed = (value.seed + 1) % Number.MAX_SAFE_INTEGER; }), 'project-colors-reassign');
    const reset = button(t('projectColorsReset'), () => changeDraft(value => { for (const id of value.pins.keys()) value.pins.set(id, null); value.seed = (value.seed + 1) % Number.MAX_SAFE_INTEGER; }), 'project-colors-reset'); options.append(reassign, reset);
    const state = make('div', 'project-colors-state'), message = make('span'), reload = button(t('projectColorsReload'), () => reloadBaseline(), 'project-colors-reload');
    state.setAttribute('role', 'status'); state.append(message, reload);
    const actions = make('div', 'project-colors-actions'), cancel = button(t('bubbleCancel'), close, 'project-colors-cancel'), saveButton = button(t('bubbleSave'), () => save(), 'project-colors-save'); actions.append(cancel, saveButton);
    panel.append(heading, list, options, state, actions);
    refs = { close: closeButton, list, groups, reassign, reset, state, message, reload, cancel, save: saveButton };
    stateMessage(stateKey, reloadAvailable); paintRows(); updateControls();
  }
  async function publish(state) {
    const changed = !current || appearanceSignature(current) !== appearanceSignature(state);
    current = state;
    if (changed) {
      try { await host.onColorsChanged?.(state); }
      catch { host.announce?.(t('bubbleEditReadFailed')); }
    }
    return state;
  }
  function readCurrent(revision) {
    if (read) return read;
    const started = generation;
    const work = (async () => {
      const state = await host.request('/api/project-appearance');
      // A late read cannot replace the revision produced by a completed save.
      if (started !== generation) return current;
      await publish(state);
      return started === generation ? state : current;
    })();
    read = work; readRevision = revision;
    work.finally(() => { if (read === work) read = null; }).catch(() => {});
    return work;
  }
  async function refresh({ force = false, revision } = {}) {
    if (busy) return current;
    if (!force && revision !== undefined && revision === observedRevision && current) return current;
    const active = session; loading = true; updateControls();
    if (!baseline && modal) stateMessage('loading');
    try {
      const canObserve = !read || readRevision === revision;
      const state = await readCurrent(revision);
      // Sharing an older read must not claim freshness for a newer observation.
      if (canObserve && revision !== undefined && state) observedRevision = revision;
      if (active !== session || !modal || !state) return state;
      if (!dirty()) {
        baseline = state; draft = fromState(state); displayed = state.projects; history.length = 0; needsReload = false; stateMessage(state.viewOnly ? 'viewOnly' : ''); paintRows();
      } else if (state.revision !== baseline.revision || state.icon_revision !== baseline.icon_revision) { needsReload = true; stateMessage('projectColorsConflict', true); }
      return state;
    } catch {
      if (active === session && modal) stateMessage('projectColorsReadFailed', true);
      return current;
    } finally { if (active === session) { loading = false; updateControls(); } }
  }
  async function reloadBaseline() {
    if (busy || loading) return false;
    const active = session; loading = true; updateControls();
    try {
      const state = await readCurrent(); if (active !== session || !modal || !state) return false;
      closePopover(false); baseline = state; draft = fromState(state); displayed = state.projects; history.length = 0; needsReload = false; stateMessage(state.viewOnly ? 'viewOnly' : ''); paintRows(); return true;
    } catch { if (active === session) stateMessage('projectColorsReloadFailed', true); return false; }
    finally { if (active === session) { loading = false; updateControls(); } }
  }
  async function save() {
    if (!modal) return true;
    if (busy) return busy;
    if (!baseline || baseline.viewOnly || needsReload) return false;
    if (!dirty()) return true;
    const original = fromState(baseline), changes = [...draft.pins].filter(([id, color]) => color !== original.pins.get(id)).map(([project_id, color]) => ({ project_id, color }));
    const icon_changes = [...draft.icons].filter(([id, icon]) => icon !== original.icons.get(id)).map(([project_id, icon]) => ({project_id, icon}));
    const mutation = { action: 'apply', revision: baseline.revision, icon_revision: baseline.icon_revision, changes, seed: draft.seed, icon_changes }, active = session;
    const work = (async () => {
      let state;
      try { state = await host.request('/api/project-appearance', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(mutation) }); }
      catch (error) {
        if (active === session) {
          needsReload = error.status === 409;
          if (error.status === 403) { baseline = { ...baseline, viewOnly: true }; current = { ...current, viewOnly: true }; }
          stateMessage(error.status === 409 ? 'projectColorsConflict' : error.status === 403 ? 'viewOnly' : 'projectColorsSaveFailed', error.status === 409);
        }
        return false;
      }
      generation++;
      const changed = !current || appearanceSignature(current) !== appearanceSignature(state); current = state;
      if (active === session) { busy = null; close(false); }
      try { await host.onSaved?.(state, { ...mutation, ...(state.undo_token ? { undo_token: state.undo_token } : {}) }); }
      catch { host.announce?.(t('bubbleEditReadFailed')); }
      if (changed) {
        try { await host.onColorsChanged?.(state); }
        catch { host.announce?.(t('bubbleEditReadFailed')); }
      }
      if (session === active + 1 && !modal && origin) host.restoreFocus ? host.restoreFocus(origin) : origin.focus?.();
      host.announce?.(t('projectColorsSaved')); return true;
    })();
    busy = work; updateControls();
    try { return await work; } finally { if (busy === work) busy = null; updateControls(); }
  }
  async function open(project = null) {
    if (busy) return;
    origin = document.activeElement; contextual = typeof project === 'string' ? project : project?.project_id || project?.id || null;
    closePopover(false); modal?.remove(); session++; rows.clear(); history.length = 0; framePending = false; needsReload = false; stateKey = ''; reloadAvailable = false;
    baseline = current; draft = current ? fromState(current) : null; displayed = current?.projects || [];
    modal = make('div', 'project-colors-backdrop'); panel = make('div', 'project-colors-panel');
    panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-modal', 'true'); panel.tabIndex = -1; panel.setAttribute('aria-label', t('projectColors'));
    modal.append(panel); container.append(modal); build();
    modal.addEventListener('pointerdown', event => {
      if (event.target === modal) { event.preventDefault?.(); back(); }
      else if (popover && !popover.element.contains(event.target) && !rows.get(popover.projectId)?.color.contains(event.target)) closePopover(false);
    });
    modal.addEventListener('keydown', event => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation?.(); back(); return; }
      if ((event.ctrlKey || event.metaKey) && event.key?.toLowerCase() === 'z' && !event.shiftKey && !event.altKey) {
        if (['INPUT','TEXTAREA'].includes(event.target?.tagName) || event.target?.isContentEditable) return;
        event.preventDefault(); event.stopPropagation?.(); if (!event.repeat) undoDraft(); return;
      }
      if (event.key === 'Tab') {
        const focusable = [...panel.querySelectorAll('button,input')].filter(node => !node.disabled && !node.hidden && node.tabIndex !== -1 && !node.closest?.('[hidden]'));
        const first = focusable[0], last = focusable.at(-1);
        if (!first) { event.preventDefault(); panel.focus(); }
        else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    });
    (rows.get(contextual)?.color || refs.close).focus(); await refresh({ force: true });
  }
  view.addEventListener?.('resize', positionPopover);
  return { open, close, refresh, save, undoDraft, isDirty: dirty, snapshot: () => current, isOpen: () => Boolean(modal), isBusy: () => Boolean(busy) };
}

function appearanceSignature(state) {
  return JSON.stringify([projectColorStateSignature(state), (state?.projects || []).map(project => [project.id, project.icon, Boolean(project.iconManual)]).sort(([a],[b])=>a.localeCompare(b))]);
}
