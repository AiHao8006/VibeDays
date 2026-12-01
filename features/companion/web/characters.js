import { createCompanionSprite } from './sprite.js';

const endpoint = '/api/companion/characters';
const defaultCharacter = 'gpt';
const validId = value => typeof value === 'string' && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value);

/** The catalogue and saved selection belong to this optional feature. */
export function createCompanionCharacters({ host, root, pet, request, text, onChange = () => {}, onOpenChange = () => {} }) {
  const { document, view } = host;
  let catalogueTask, characters = [], desired = defaultCharacter, configured, version = 0;
  let dialog = null, previousFocus, saving = false, disposed = false;
  let pendingImage = null;
  const make = (tag, cls, value) => {
    const node = document.createElement(tag); node.className = cls;
    if (value !== undefined) node.textContent = value;
    return node;
  };
  function activate(id) {
    const character = characters.find(item => item.id === id) || characters.find(item => item.id === defaultCharacter);
    root.dataset.character = character?.id || defaultCharacter;
    onChange(root.dataset.character, character);
  }
  async function catalogue() {
    return catalogueTask ||= request(endpoint).then(result => {
      const available = (result.characters || []).filter(item => validId(item.id) && item.name?.en && item.name?.zh && item.sprite === `/extensions/companion/characters/${item.id}/character.png`);
      if (result.enabled === false || !available.length) throw new Error('COMPANION_CHARACTERS_UNAVAILABLE');
      characters = available;
      return { ...result, characters };
    }).catch(error => { catalogueTask = null; throw error; });
  }
  function prepare(character) {
    if (!view.Image) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const image = new view.Image();
      const cleanup = () => { view.clearTimeout(timer); image.onload = image.onerror = null; if (pendingImage?.image === image) pendingImage = null; };
      const timer = view.setTimeout(() => { cleanup(); reject(new Error('COMPANION_IMAGE_TIMEOUT')); }, 10000);
      pendingImage = { image, cancel() { cleanup(); reject(new Error('COMPANION_IMAGE_CANCELLED')); } };
      image.onload = () => { cleanup(); resolve(); };
      image.onerror = () => { cleanup(); reject(new Error('COMPANION_IMAGE_UNAVAILABLE')); };
      image.src = character.sprite;
    });
  }
  function close({ force = false, focus = true } = {}) {
    if (saving && !force) return;
    ++version;
    if (force) { saving = false; pendingImage?.cancel(); }
    dialog?.remove(); dialog = null;
    onOpenChange();
    if (focus && !root.hidden && !disposed) (previousFocus && previousFocus !== document.body && previousFocus !== document.documentElement && previousFocus.isConnected !== false ? previousFocus : pet).focus?.();
  }
  async function show() {
    if (disposed || root.hidden || dialog) return;
    const current = ++version;
    previousFocus = document.activeElement;
    const overlay = make('div', 'companion-character-overlay'); dialog = overlay; onOpenChange();
    const panel = make('section', 'companion-character-dialog'); panel.tabIndex = -1; panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-modal', 'true'); panel.setAttribute('aria-label', text('characters'));
    const heading = make('h2', 'companion-character-title', text('characters'));
    const list = make('div', 'companion-character-options');
    const status = make('p', 'companion-character-status', text('charactersLoading')); status.setAttribute('role', 'status');
    const actions = make('div', 'companion-character-actions');
    const cancel = make('button', 'companion-character-cancel', text('characterClose')); cancel.type = 'button';
    const apply = make('button', 'companion-character-apply', text('characterApply')); apply.type = 'button'; apply.hidden = true;
    actions.append(cancel, apply); panel.append(heading, list, status, actions); overlay.append(panel); root.append(overlay);
    let selected = root.dataset.character || defaultCharacter, initial = selected, writable = false;
    const choices = new Map();
    const controls = () => {
      panel.setAttribute('aria-busy', String(saving));
      for (const [id, control] of choices) { control.setAttribute('aria-pressed', String(id === selected)); control.disabled = !writable || saving; }
      apply.disabled = saving || selected === initial; cancel.disabled = saving;
      if (saving) panel.focus({ preventScroll: true });
    };
    cancel.addEventListener('click', () => close());
    overlay.addEventListener('pointerdown', event => { if (event.target === overlay) { event.stopPropagation(); close(); } });
    overlay.addEventListener('keydown', event => {
      event.stopPropagation();
      if (event.key === 'Escape') { event.preventDefault(); close(); }
      if (event.key === 'Tab') {
        const focusable = [...choices.values(), cancel, apply].filter(node => !node.disabled && !node.hidden);
        const at = focusable.indexOf(document.activeElement);
        if (!focusable.length) { event.preventDefault(); return; }
        if (focusable.length && (event.shiftKey ? at <= 0 : at === focusable.length - 1 || at < 0)) {
          event.preventDefault(); (event.shiftKey ? focusable.at(-1) : focusable[0]).focus();
        }
      }
    });
    apply.addEventListener('click', async () => {
      if (saving || !writable || selected === initial) return;
      const character = characters.find(item => item.id === selected); if (!character) return;
      saving = true; controls(); status.hidden = true;
      try {
        await prepare(character);
        if (disposed || dialog !== overlay) return;
        const result = await request(endpoint, { id: character.id });
        if (disposed || dialog !== overlay) return;
        if (result.selected !== character.id) throw new Error('COMPANION_CHARACTER_NOT_SAVED');
        desired = result.selected; activate(desired);
        saving = false; close();
      } catch {
        if (disposed || dialog !== overlay) return;
        status.textContent = text('characterSaveFailed'); status.hidden = false;
      } finally { if (dialog === overlay) { saving = false; controls(); apply.focus(); } }
    });
    cancel.focus(); panel.setAttribute('aria-busy', 'true');
    try {
      const result = await catalogue();
      if (disposed || current !== version || dialog !== overlay) return;
      activate(desired);
      writable = result.writable === true && host.writable?.() !== false;
      initial = selected = root.dataset.character || defaultCharacter;
      for (const character of characters) {
        const control = make('button', 'companion-character-option'); control.type = 'button'; control.dataset.character = character.id;
        const preview = createCompanionSprite(document, { className: 'companion-character-preview' }); preview.setCharacter(character);
        control.append(preview.node, make('span', 'companion-character-name', character.name[host.locale() === 'zh' ? 'zh' : 'en']));
        control.addEventListener('click', () => { if (!writable || saving) return; selected = character.id; status.hidden = true; controls(); });
        choices.set(character.id, control); list.append(control);
      }
      apply.hidden = !writable; status.hidden = writable;
      if (!writable) status.textContent = text('readOnly');
      controls(); if (document.activeElement === cancel && writable) choices.get(selected)?.focus();
    } catch {
      if (disposed || current !== version || dialog !== overlay) return;
      status.textContent = text('characterReadFailed'); controls();
    }
  }
  return {
    show,
    configure(id = defaultCharacter) {
      if (disposed || id === configured && characters.length) return;
      configured = id; desired = validId(id) ? id : defaultCharacter;
      const observed = desired;
      activate(desired);
      void catalogue().then(() => { if (!disposed && desired === observed) activate(desired); }).catch(() => {});
    },
    close: () => close({ force: true, focus: false }),
    languageChanged() { if (dialog && !saving) { close({ force: true, focus: false }); void show(); } },
    get opened() { return Boolean(dialog); },
    dispose() { disposed = true; close({ force: true, focus: false }); },
  };
}
