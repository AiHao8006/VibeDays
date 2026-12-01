// Browser host for installed optional features. It has no feature-specific imports.
export function createExtensionHost(host, { importModule = url => import(url) } = {}) {
  const modules = [], rows = [], decorations = [], descriptors = [];
  let finishInitialConfiguration;
  const initialConfiguration = new Promise(resolve => { finishInitialConfiguration = resolve; });
  const failed = Symbol('extension-failed');
  function report(event, id, code) {
    try { host.diagnostic?.(event, { ...(id ? { extension: id } : {}), code }); } catch {}
  }
  function call(item, method, args = [], fallback = undefined) {
    try { return item.api[method]?.(...args) ?? fallback; }
    catch { report('extension-lifecycle-failed', item.id, 'EXTENSION_' + method.toUpperCase() + '_FAILED'); return fallback; }
  }
  async function callAsync(item, method, ...args) {
    try { return await item.api[method]?.(...args); }
    catch { report('extension-lifecycle-failed', item.id, 'EXTENSION_' + method.toUpperCase() + '_FAILED'); return failed; }
  }
  function clearDecorations(id = null) {
    for (let at = decorations.length - 1; at >= 0; at--) {
      const decoration = decorations[at];
      if (id !== null && decoration.id !== id) continue;
      decorations.splice(at, 1);
      try { decoration.cleanup(); } catch { report('extension-cleanup-failed', decoration.id, 'EXTENSION_CLEANUP_FAILED'); }
    }
  }
  const active = () => modules.filter(item => item.enabled);
  function removeLinks(links, id) {
    for (const link of links) { try { link.remove?.(); } catch { report('extension-cleanup-failed', id, 'EXTENSION_STYLE_CLEANUP_FAILED'); } }
  }
  function itemHeight(item, context) {
    const value = call(item, 'height', [context], 0);
    return Number.isFinite(value) && value > 0 ? value : 0;
  }
  async function mount(descriptor) {
    const links = [];
    try {
      for (const href of descriptor.styles || []) {
        const link = host.document.createElement('link'); link.rel = 'stylesheet'; link.href = href; host.document.head.append(link); links.push(link);
      }
      const entry = await importModule(descriptor.module);
      if (typeof entry.mount !== 'function') throw new Error('BROWSER_EXTENSION_INVALID');
      const api = await entry.mount({ ...host, initialConfiguration });
      if (!api || typeof api !== 'object') throw new Error('BROWSER_EXTENSION_INVALID');
      const item = { id: descriptor.id, descriptor, enabled: !descriptor.enabledSetting, api, links }; modules.push(item); return item;
    } catch {
      removeLinks(links, descriptor.id);
      report('extension-lifecycle-failed', descriptor.id, 'EXTENSION_MOUNT_FAILED'); return null;
    }
  }

  function statusLabels() {
    const result = { stages: {}, modelStages: {}, units: {}, modelAttemptStages: [], modelAttemptPhases: [] };
    for (const item of active()) {
      const labels = call(item, 'statusLabels', [], {});
      for (const key of ['stages', 'modelStages', 'units']) Object.assign(result[key], labels[key]);
      for (const key of ['modelAttemptStages', 'modelAttemptPhases']) result[key].push(...(labels[key] || []));
    }
    return result;
  }

  return {
    clearDecorations,
    decorateBubble(context) {
      for (const item of modules) {
        try {
          const cleanup = item.enabled ? item.api.decorateBubble?.(context) : null;
          if (typeof cleanup === 'function') decorations.push({ id: item.id, cleanup });
        } catch { report('extension-decoration-failed', item.id, 'EXTENSION_DECORATION_FAILED'); }
      }
    },
    async load() {
      const result = await host.api('/api/extensions');
      const seen = new Set();
      for (const descriptor of result.extensions || []) {
        if (!/^[a-z][a-z0-9-]*$/.test(descriptor.id || '') || seen.has(descriptor.id)) {
          throw new Error('BROWSER_EXTENSION_INVALID');
        }
        seen.add(descriptor.id);
        descriptors.push(descriptor);
        if (!descriptor.enabledSetting) await mount(descriptor);
      }
    },
    async configure(settings, date) {
      let changed = false;
      for (const descriptor of descriptors) {
        const enabled = !descriptor.enabledSetting || settings[descriptor.enabledSetting] === true;
        let item = modules.find(value => value.id === descriptor.id);
        if (!item && enabled) { item = await mount(descriptor); changed = Boolean(item) || changed; }
        if (!item) continue;
        const wasEnabled = item.enabled;
        if (wasEnabled !== enabled) changed = true;
        item.enabled = enabled;
        if (!enabled && wasEnabled) {
          clearDecorations(item.id); call(item, 'dismiss');
          for (let at = rows.length - 1; at >= 0; at--) if (rows[at].id === item.id) rows.splice(at, 1);
        }
        if (enabled || wasEnabled) {
          const result = await callAsync(item, 'configure', settings, date);
          if (result === failed && enabled && !wasEnabled) item.enabled = false;
          else if (result !== failed) changed = Boolean(result) || changed;
        }
      }
      finishInitialConfiguration();
      return changed;
    },
    async poll(date) {
      for (const item of active()) await callAsync(item, 'poll', date);
    },
    async flushEdits(options) {
      // Save failures must reach Ctrl+S rather than be reported as success.
      for (const item of active()) await item.api.flushEdits?.(options);
    },
    async afterUndo(result) {
      for (const item of active()) await item.api.afterUndo?.(result);
    },
    languageChanged() {
      for (const item of active()) call(item, 'languageChanged');
    },
    refresh() {
      for (const item of active()) call(item, 'refresh');
    },
    projectContext(node, id, name) {
      for (const item of active()) call(item, 'projectContext', [node, id, name]);
    },
    contextActions(context) {
      return active().flatMap(item => {
        const actions = call(item, 'contextActions', [context], []);
        return Array.isArray(actions) ? actions.filter(action => action && typeof action.id === 'string' && typeof action.label === 'string' && typeof action.run === 'function') : [];
      });
    },
    backgroundContextActions(context) {
      return active().flatMap(item => {
        const actions = call(item, 'backgroundContextActions', [context], []);
        return Array.isArray(actions) ? actions.filter(action => action && typeof action.id === 'string' && typeof action.label === 'string' && typeof action.run === 'function') : [];
      });
    },
    hasProjectActions() {
      return active().some(item => call(item, 'hasProjectActions', [], false));
    },
    containsTarget(target) {
      return active().some(item => call(item, 'containsTarget', [target], false));
    },
    dismiss() {
      for (const item of modules) call(item, 'dismiss');
    },
    height(context) {
      return active().reduce((height, item) => height + itemHeight(item, context), 0);
    },
    layoutKey(context) {
      return active().map(item => item.id + ':' + itemHeight(item, context)).join('/');
    },
    position({ top, width, context }) {
      rows.length = 0;
      for (const item of active()) {
        const height = itemHeight(item, context);
        call(item, 'position', [{ top: height ? top : null, width, context }]);
        if (height) {
          rows.push({ id: item.id, top, height });
          top += height;
        }
      }
    },
    normalizeAnchor(value) {
      for (const item of modules) {
        const normalized = call(item, 'normalizeAnchor', [value]);
        if (normalized) return normalized;
      }
      return value;
    },
    readingAnchor(middle) {
      const row = [...rows].reverse().find(value => middle >= value.top);
      if (!row) return null;
      return {
        extension: row.id, date: host.today(), type: 'day', snake: host.projectView(),
        fraction: Math.max(0, Math.min(1, (middle - row.top) / row.height)),
        viewportOffset: host.scroll.clientHeight / 2, scrollLeft: host.scroll.scrollLeft,
      };
    },
    restoreAnchor(anchor) {
      const row = rows.find(value => value.id === anchor.extension);
      if (!row) return false;
      host.scroll.scrollTop = Math.max(0, row.top + row.height * anchor.fraction - (anchor.viewportOffset ?? host.scroll.clientHeight / 2));
      if (Number.isFinite(anchor.scrollLeft)) host.scroll.scrollLeft = anchor.scrollLeft;
      return true;
    },
    async dispose() {
      clearDecorations(); rows.length = 0; descriptors.length = 0;
      for (const item of modules.splice(0)) { call(item, 'dismiss'); await callAsync(item, 'dispose'); removeLinks(item.links, item.id); }
    },
    statusLabels,
  };
}
