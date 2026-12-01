const defaultScheme = 'classic';
const endpoint = '/api/visual-schemes';

export function createVisualSchemes({ document, view, request, locale, translate, announce }) {
  const root = document.documentElement;
  const stylesheets = new Map();
  let catalogueRequest, generation = 0, selectionVersion = 0, saving = false;

  function catalogue() {
    return catalogueRequest ||= request(endpoint).catch(error => {
      catalogueRequest = null;
      throw error;
    });
  }

  function prepare(scheme) {
    if (scheme.id === defaultScheme) return Promise.resolve(null);
    if (!stylesheets.has(scheme.id)) {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = scheme.stylesheet;
      link.media = 'not all';
      const ready = new Promise((resolve, reject) => {
        const timer = view.setTimeout(() => reject(new Error('VISUAL_SCHEME_STYLESHEET_TIMEOUT')), 10000);
        link.addEventListener('load', () => { view.clearTimeout(timer); resolve(link); }, { once: true });
        link.addEventListener('error', () => { view.clearTimeout(timer); reject(new Error('VISUAL_SCHEME_STYLESHEET_FAILED')); }, { once: true });
        document.head.append(link);
      }).catch(error => {
        link.remove();
        stylesheets.delete(scheme.id);
        throw error;
      });
      stylesheets.set(scheme.id, { link, ready });
    }
    return stylesheets.get(scheme.id).ready;
  }

  function activate(id, link) {
    for (const style of stylesheets.values()) style.link.media = style.link === link ? 'all' : 'not all';
    root.dataset.visualScheme = id;
  }

  async function refresh(id = defaultScheme, readVersion = selectionVersion) {
    if (saving || readVersion !== selectionVersion) return;
    const version = ++generation;
    if (id === root.dataset.visualScheme) return;
    if (id === defaultScheme) {
      activate(defaultScheme, null);
      return;
    }
    try {
      const { schemes } = await catalogue();
      const scheme = schemes.find(item => item.id === id);
      const link = scheme ? await prepare(scheme) : null;
      if (version === generation) activate(scheme?.id || defaultScheme, link);
    } catch {
      // Preserve the last working appearance if the catalogue or CSS is temporarily unavailable.
    }
  }

  async function show({ panel, make, button, status, close, current, busy }) {
    panel.classList.add('visual-scheme-dialog');
    const list = make('div', 'visual-scheme-options');
    const actions = make('div', 'bubble-editor-buttons');
    const closeButton = button(translate('bubbleClose'), close);
    const apply = button(translate('visualSchemeApply'), save, 'bubble-save');
    apply.hidden = true;
    actions.append(closeButton, apply);
    panel.append(list, actions);
    closeButton.focus();
    const choices = new Map();
    let selected, initial, writable = false;

    function controls() {
      for (const [id, { control }] of choices) {
        control.setAttribute('aria-pressed', String(id === selected));
        control.setAttribute('aria-disabled', String(!writable || saving));
      }
      apply.disabled = saving || selected === initial;
      closeButton.setAttribute('aria-disabled', String(saving));
      panel.setAttribute('aria-busy', String(saving));
    }

    async function save() {
      if (!writable || saving || selected === initial) return;
      const scheme = choices.get(selected).scheme;
      saving = true;
      ++generation;
      ++selectionVersion;
      busy(true);
      status.hidden = true;
      controls();
      let applied = false;
      try {
        const link = await prepare(scheme);
        const result = await request(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: scheme.id }),
        });
        if (result.selected !== scheme.id) throw new Error('VISUAL_SCHEME_NOT_SAVED');
        activate(scheme.id, link);
        applied = true;
      } catch {
        status.textContent = translate('visualSchemeSaveFailed');
        status.hidden = false;
      } finally {
        ++selectionVersion;
        saving = false;
        busy(false);
        controls();
      }
      if (applied) {
        close();
        announce(translate('visualSchemeSaved', { name: scheme.name[locale()] }));
      } else apply.focus();
    }

    panel.setAttribute('aria-busy', 'true');
    status.textContent = translate('loading');
    status.hidden = false;
    try {
      const result = await catalogue();
      if (!current()) return;
      writable = result.writable;
      initial = selected = root.dataset.visualScheme || defaultScheme;
      for (const scheme of result.schemes) {
        const control = button('', () => {
          if (!writable || saving) return;
          selected = scheme.id;
          status.hidden = true;
          controls();
        }, 'visual-scheme-option');
        const image = make('img', 'visual-scheme-preview');
        image.src = scheme.preview;
        image.alt = '';
        image.width = 960;
        image.height = 600;
        control.append(image, make('span', 'visual-scheme-name', scheme.name[locale()]));
        list.append(control);
        choices.set(scheme.id, { scheme, control });
      }
      apply.hidden = !writable;
      status.hidden = true;
      controls();
      if (writable && document.activeElement === closeButton) choices.get(initial)?.control.focus();
    } catch {
      if (!current()) return;
      status.textContent = translate('visualSchemeReadFailed');
      controls();
    }
  }

  return { refresh, show, get selectionVersion() { return selectionVersion; } };
}
