let sequence = 0;

/** A small shared combobox: the swatches use the diary's existing color map. */
export function createProjectPicker({ document, view, label, initial = null, projects = [], color = () => null, newProject = null, search = null }) {
  const make = (tag, cls, text) => { const node = document.createElement(tag); node.className = cls; if (text !== undefined) node.textContent = text; return node; };
  const element = make('div', 'project-picker'), control = make('button', 'manual-diary-project project-picker-control');
  const list = make('div', 'project-picker-options'); list.id = 'project-picker-' + ++sequence;
  const optionList = search ? make('div', 'project-picker-list') : list;
  if (search) { list.classList.add('project-picker-searchable'); optionList.id = list.id + '-list'; }
  optionList.setAttribute('role', 'listbox'); optionList.setAttribute('aria-label', label); list.hidden = true;
  const searchInput = search ? make('input', 'project-picker-search') : null;
  const empty = search ? make('p', 'project-picker-empty', search.empty) : null;
  if (searchInput) {
    searchInput.type = 'search'; searchInput.placeholder = search.label; searchInput.autocomplete = 'off'; searchInput.hidden = true;
    searchInput.setAttribute('aria-label', search.label); searchInput.setAttribute('role', 'combobox'); searchInput.setAttribute('aria-autocomplete', 'list');
    searchInput.setAttribute('aria-controls', optionList.id); searchInput.setAttribute('aria-expanded', 'false');
    empty.hidden = true; empty.setAttribute('role', 'status'); empty.setAttribute('aria-live', 'polite');
    list.append(searchInput, optionList, empty);
  }
  control.type = 'button'; control.value = initial?.id || ''; control.setAttribute('role', 'combobox');
  control.setAttribute('aria-label', label); control.setAttribute('aria-haspopup', 'listbox'); control.setAttribute('aria-controls', optionList.id); control.setAttribute('aria-expanded', 'false');
  element.append(control, list);
  let choices = [], shown = [], choiceKey = null, active = 0, composing = false, onChange = () => {};
  const selected = () => choices.find(project => project.id === control.value);
  function paint() {
    const project = selected(), swatch = make('i', 'project-picker-swatch'); swatch.setAttribute('aria-hidden', 'true');
    const assigned = project && (color(project.id) || project.color);
    swatch.hidden = !assigned; if (assigned) swatch.style.backgroundColor = assigned;
    const name = make('span', 'project-picker-name', project?.name || label); name.dir = 'auto';
    const arrow = make('span', 'project-picker-arrow'); arrow.setAttribute('aria-hidden', 'true');
    control.replaceChildren(swatch, name, arrow); control.title = project?.name || label;
  }
  function close() {
    list.hidden = true; composing = false; control.setAttribute('aria-expanded', 'false'); control.removeAttribute('aria-activedescendant');
    if (searchInput) { searchInput.hidden = true; searchInput.setAttribute('aria-expanded', 'false'); searchInput.removeAttribute('aria-activedescendant'); }
  }
  function highlight(index) {
    active = Math.max(0, Math.min(index, shown.length - 1));
    const id = shown[active]?.id;
    for (const option of control.options) { option.classList.toggle('active', !option.hidden && option.value === id); option.setAttribute('aria-selected', String(option.value === control.value)); }
    const node = control.options.find(option => option.value === id);
    if (node && !list.hidden) {
      control.setAttribute('aria-activedescendant', node.id);
      searchInput?.setAttribute('aria-activedescendant', node.id);
      const top = node.offsetTop, bottom = top + node.offsetHeight;
      if (top < optionList.scrollTop) optionList.scrollTop = top;
      else if (bottom > optionList.scrollTop + optionList.clientHeight) optionList.scrollTop = bottom - optionList.clientHeight;
    } else { control.removeAttribute('aria-activedescendant'); searchInput?.removeAttribute('aria-activedescendant'); }
  }
  function filter(activeId = control.value) {
    const normalize = value => value.trim().normalize('NFKC').toLocaleLowerCase();
    const query = normalize(searchInput?.value || '');
    const matched = choices.filter(project => !query || normalize(project.name).includes(query));
    shown = matched.filter(project => !project.disabled);
    const ids = new Set(matched.map(project => project.id));
    for (const option of control.options) option.hidden = !ids.has(option.value);
    if (empty) empty.hidden = shown.length > 0;
    const index = shown.findIndex(project => project.id === activeId);
    highlight(index >= 0 ? index : 0);
  }
  function position() {
    const box = control.getBoundingClientRect(), below = view.innerHeight - box.bottom - 16, above = box.top - 16;
    const upwards = below < 140 && above > below;
    list.style.left = box.left + 'px'; list.style.width = box.width + 'px';
    list.style.top = upwards ? 'auto' : box.bottom + 5 + 'px';
    list.style.bottom = upwards ? view.innerHeight - box.top + 5 + 'px' : 'auto';
    list.style.maxHeight = Math.max(70, Math.min(280, upwards ? above : below)) + 'px';
  }
  function open() {
    if (control.disabled || !choices.length && !searchInput) return;
    list.hidden = false; control.setAttribute('aria-expanded', 'true'); position();
    if (searchInput) { searchInput.value = ''; searchInput.hidden = false; searchInput.setAttribute('aria-expanded', 'true'); }
    filter(); searchInput?.focus();
  }
  function choose(value) {
    if (control.disabled || !choices.some(project => project.id === value && !project.disabled)) return;
    control.value = value; paint(); close(); control.focus(); onChange();
  }
  function fill(next) {
    const previous = control.value, activeId = shown[active]?.id;
    choices = [...(newProject ? [newProject] : []), ...next];
    const nextKey = JSON.stringify(choices.map(project => [project.id, project.name, color(project.id) || project.color || null, Boolean(project.disabled)]));
    if (choiceKey !== nextKey) {
      choiceKey = nextKey;
      control.options = choices.map((project, index) => {
        const option = make('button', 'project-picker-option'); option.type = 'button'; option.value = project.id; option.id = list.id + '-' + index; option.tabIndex = -1;
        option.setAttribute('role', 'option'); option.setAttribute('aria-label', project.name); option.setAttribute('aria-selected', String(previous === project.id));
        option.disabled = Boolean(project.disabled); option.setAttribute('aria-disabled', String(option.disabled));
        const swatch = make('i', 'project-picker-swatch'), assigned = color(project.id) || project.color;
        swatch.setAttribute('aria-hidden', 'true'); swatch.hidden = !assigned; if (assigned) swatch.style.backgroundColor = assigned;
        const name = make('span', 'project-picker-name', project.name); name.dir = 'auto'; option.append(swatch, name);
        option.addEventListener('click', event => { event?.preventDefault?.(); choose(project.id); }); return option;
      });
      optionList.replaceChildren(...control.options);
    }
    control.value = choices.some(project => project.id === previous) ? previous : '';
    paint();
    filter(activeId || control.value);
  }
  control.addEventListener('click', () => list.hidden ? open() : close());
  // A change event also supports native form integrations and keyboard clients.
  control.addEventListener('change', () => { paint(); onChange(); });
  control.addEventListener('keydown', event => {
    if (event.isComposing || composing || event.keyCode === 229 || control.disabled) return;
    if (event.key === 'Escape' && !list.hidden) { event.preventDefault(); event.stopPropagation?.(); close(); control.focus(); return; }
    if (event.key === 'Tab') { close(); return; }
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault(); const wasOpen = !list.hidden; if (!wasOpen) open();
      if (event.key === 'Home') highlight(0); else if (event.key === 'End') highlight(shown.length - 1);
      else if (wasOpen && shown.length) highlight((active + (event.key === 'ArrowDown' ? 1 : -1) + shown.length) % shown.length);
    } else if ((event.key === 'Enter' || event.key === ' ') && !list.hidden) { event.preventDefault(); if (shown[active]) choose(shown[active].id); }
    else if (!event.ctrlKey && !event.metaKey && event.key?.length === 1 && !list.hidden) {
      const at = shown.findIndex((project, index) => index > active && project.name.toLocaleLowerCase().startsWith(event.key.toLocaleLowerCase()));
      const match = at >= 0 ? at : shown.findIndex(project => project.name.toLocaleLowerCase().startsWith(event.key.toLocaleLowerCase()));
      if (match >= 0) { event.preventDefault(); highlight(match); }
    }
  });
  if (searchInput) {
    searchInput.addEventListener('compositionstart', () => { composing = true; });
    searchInput.addEventListener('compositionend', () => { composing = false; if (!control.disabled) filter(); });
    searchInput.addEventListener('input', event => { if (!composing && !event.isComposing && !control.disabled) filter(); });
    searchInput.addEventListener('keydown', event => {
      if (event.isComposing || composing || event.keyCode === 229 || control.disabled) return;
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation?.(); close(); control.focus(); return; }
      if (event.key === 'Tab') { close(); return; }
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault(); if (shown.length) highlight((active + (event.key === 'ArrowDown' ? 1 : -1) + shown.length) % shown.length);
      } else if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation?.(); if (shown[active]) choose(shown[active].id); }
    });
  }
  fill(projects.length || !initial ? projects : [initial]);
  return { element, control, fill, close, get expanded() { return !list.hidden; }, reposition() { if (!list.hidden) position(); }, get selected() { return selected(); }, onChange(listener) { onChange = listener; } };
}
