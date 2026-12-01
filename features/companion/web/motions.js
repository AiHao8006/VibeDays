const personalities = {
  gpt: ['greet', 'hop', 'tilt', 'stretch', 'peek'],
  deepseek: ['swim', 'bob', 'wobble', 'peek', 'hop'],
  claude: ['poise', 'tilt', 'glance', 'stretch', 'greet'],
};

/** One short gesture at a time; no movement while reading, dragging or hidden. */
export function createCompanionMotions({ root, view, canAnimate, random = Math.random }) {
  const reduced = view.matchMedia?.('(prefers-reduced-motion: reduce)');
  let timer = null, finish = null, disposed = false, last = '';
  function stop() {
    view.clearTimeout(timer); view.clearTimeout(finish); timer = finish = null;
    delete root.dataset.motion;
  }
  function schedule() {
    if (disposed || timer !== null || finish !== null || reduced?.matches || !canAnimate()) return;
    timer = view.setTimeout(() => {
      timer = null;
      if (disposed || reduced?.matches || !canAnimate()) return;
      const motions = personalities[root.dataset.character] || personalities.gpt;
      const choices = motions.filter(motion => motion !== last);
      last = choices[Math.floor(random() * choices.length) % choices.length]; root.dataset.motion = last;
      finish = view.setTimeout(() => { finish = null; delete root.dataset.motion; schedule(); }, 1800);
    }, 6500 + Math.floor(random() * 9500));
  }
  const sync = () => { if (reduced?.matches || !canAnimate()) stop(); else schedule(); };
  reduced?.addEventListener?.('change', sync);
  return { sync, stop, dispose() { disposed = true; stop(); reduced?.removeEventListener?.('change', sync); } };
}
