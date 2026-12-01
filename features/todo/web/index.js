import { createTodoDocument } from './todos.js';
import { installTodoResize } from './resize.js';
import { createTranslator } from './i18n.js';

export function mount(host) {
  const { document, view, scroll, stage, journal } = host;
  const t = (key, params) => createTranslator(host.locale())(key, params);
  let top = null, menu = null, settings = { todoEnabled: false };

  function make(tag, cls, text) {
    const node = document.createElement(tag);
    node.className = cls || '';
    if (text !== undefined) node.textContent = text;
    return node;
  }

  async function fetchTodo(url, options = {}) {
    if (options.method && options.method !== 'GET') return (host.fetch || view.fetch.bind(view))(url, options);
    try {
      const { response, result } = await host.read(url, { timeoutMs: 5000, code: 'TODO_READ_TIMEOUT' });
      return { ok: response.ok, status: response.status, json: async () => result };
    } catch (error) {
      host.diagnostic('view-read-failed', {
        operation: 'todos', code: error.code === 'TODO_READ_TIMEOUT' ? 'TODO_READ_TIMEOUT' : 'TODO_READ_FAILED',
      });
      throw error;
    }
  }

  const todos = createTodoDocument({
    document, view, fetch: fetchTodo, sessionStorage: host.sessionStorage, translate: t, projects: host.projects, projectAliases: () => host.projectAliases?.() || {}, projectReferences: () => host.projectReferences?.() || [], color: host.color,
    onAdd: () => { if (top !== null) scroll.scrollTop = Math.max(0, top - 40); },
    recordUndo: receipt => host.recordUndo?.(receipt),
  });
  todos.section.dataset.extension = 'todo';
  // The placement keeps the board in the timeline's vertical geometry. Its
  // full-width containing block lets the editor stick to the viewport on X.
  const placement = make('div', 'todo-placement');
  placement.hidden = true;
  placement.append(todos.section);
  stage.append(placement);

  const rail = make('div', 'todo-label-rail'), label = make('div', 'date-label todo-date-label');
  rail.hidden = true;
  rail.setAttribute('aria-hidden', 'true');
  label.append(make('span', '', 'todo'), make('span', '', 'list'));
  rail.append(label);
  stage.prepend(rail);

  const resize = installTodoResize({
    document, view, section: todos.section, storage: host.localStorage || host.sessionStorage, translate: t,
    viewportHeight: () => scroll.clientHeight,
    onChange: (height, previous, interactive) => host.relayout({ heightDelta: height - previous, interactive }),
  });

  function dismiss() {
    menu?.remove();
    menu = null;
    todos.dismiss();
  }
  document.addEventListener('pointerdown', event => {
    if (menu && !menu.contains(event.target)) dismiss();
  }, true);
  document.addEventListener('contextmenu', event => {
    if (menu && !menu.contains(event.target)) dismiss();
  }, true);
  document.addEventListener('keydown', event => {
    if ((event.key === 'ContextMenu' || event.key === 'F10' && event.shiftKey) && menu && !menu.contains(event.target)) dismiss();
  }, true);
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') dismiss();
  });

  function projectContext(node, id, name) {
    node.addEventListener('contextmenu', event => {
      if (!todos.enabled || todos.value?.viewOnly) return;
      event.preventDefault();
      dismiss();
      menu = make('div', 'todo-context-menu');
      menu.addEventListener('contextmenu', event => { event.preventDefault(); event.stopPropagation?.(); });
      const button = make('button', '', t('todoAddProject'));
      menu.setAttribute('role', 'menu');
      button.type = 'button';
      button.setAttribute('role', 'menuitem');
      menu.style.left = Math.max(8, Math.min(event.clientX, view.innerWidth - 190)) + 'px';
      menu.style.top = Math.max(8, Math.min(event.clientY, view.innerHeight - 46)) + 'px';
      button.addEventListener('click', () => {
        todos.appendProject({ id, name: name || host.projects().find(project => project.id === id)?.name || id });
        dismiss();
      });
      menu.append(button);
      journal.append(menu);
      button.focus();
    });
  }

  async function configure(preferences, date) {
    settings = preferences;
    const changed = await todos.configure(settings.todoEnabled, date);
    if (!todos.enabled) rail.hidden = placement.hidden = true;
    if (changed) dismiss();
    return changed;
  }

  function height(context) {
    return todos.enabled && (context.view === 'project' || context.from <= host.today()
      && (context.to >= host.today() || context.to === context.rangeTo)) ? resize.height : 0;
  }

  function position({ top: next, width, context }) {
    top = next;
    todos.section.hidden = !todos.enabled || top === null;
    rail.hidden = placement.hidden = todos.section.hidden;
    if (todos.section.hidden) return;
    label.className = (context.view === 'project' ? 'snake-date' : 'date-label') + ' todo-date-label';
    label.style.top = (top + resize.height / 2) + 'px';
    placement.style.top = top + 'px';
    // Match the extra date breathing room in the all-projects timeline.
    const inset = context.view === 'project' ? 66 : 78;
    todos.section.style.left = inset + 'px';
    todos.section.style.width = Math.max(0, Math.min(width - inset - 18, scroll.clientWidth - inset - 18)) + 'px';
    todos.render();
    resize.label();
  }

  return {
    configure,
    flushEdits: options => todos.flushEdits(options),
    afterUndo: result => todos.afterUndo(result),
    async poll(date) {
      if (todos.date !== date) await configure(settings, date);
      if (todos.enabled) await todos.load();
    },
    languageChanged() {
      todos.render();
      resize.label();
    },
    refresh: () => resize.refresh(),
    dismiss, projectContext, height, position,
    contextActions({ project }) {
      return todos.enabled && !todos.value?.viewOnly && host.writable?.() !== false ? [{ id: 'todo-add', label: t('todoAddProject'), run: () => todos.appendProject({ id: project.project_id || project.id, name: project.project_name || project.name }) }] : [];
    },
    hasProjectActions: () => todos.enabled && !todos.value?.viewOnly,
    containsTarget: target => todos.section.contains(target),
    normalizeAnchor: value => value?.todo ? { ...value, extension: 'todo' } : null,
    statusLabels: () => ({
      stages: { reviewing_todos: t('reviewingTodos') },
      modelStages: { reviewing_todos: t('modelReviewingTodos') },
      units: { todos: t('unitTodos') },
      modelAttemptStages: ['reviewing_todos'], modelAttemptPhases: ['reviewing_todos'],
    }),
  };
}
