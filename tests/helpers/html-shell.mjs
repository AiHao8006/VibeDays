// A deliberately small HTML fixture loader, not a browser/parser substitute.
// It covers the checked-in static shell; unsupported markup fails explicitly.
const voidTags = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const decode = value => value.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (_, entity) => {
  if (entity.startsWith('#')) return String.fromCodePoint(parseInt(entity.slice(entity[1]?.toLowerCase() === 'x' ? 2 : 1), entity[1]?.toLowerCase() === 'x' ? 16 : 10));
  return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' })[entity.toLowerCase()];
});

export function loadHtmlShell(html, createElement) {
  const fragment = createElement('fragment'), stack = [fragment], nodes = new Map();
  for (const token of html.replace(/<!--[\s\S]*?-->/g, '').match(/<[^>]*>|[^<]+/g) || []) {
    if (/^<!doctype\b/i.test(token)) continue;
    if (token.startsWith('</')) {
      const tag = /^<\/([\w-]+)\s*>$/.exec(token)?.[1]?.toLowerCase();
      if (!tag || stack.at(-1).tagName.toLowerCase() !== tag) throw new Error(`Unsupported or unbalanced shell closing tag: ${token}`);
      stack.pop(); continue;
    }
    if (!token.startsWith('<')) {
      if (token.trim()) { const text = createElement('#text'); text.textContent = decode(token); stack.at(-1).append(text); }
      continue;
    }
    const opening = /^<([\w-]+)([\s\S]*?)\/?>$/.exec(token);
    if (!opening) throw new Error(`Unsupported shell markup: ${token}`);
    const node = createElement(opening[1]);
    for (const attribute of opening[2].matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
      const key = attribute[1], value = decode(attribute[2] ?? attribute[3] ?? attribute[4] ?? '');
      node.setAttribute(key, value);
      if (key === 'id') { if (nodes.has(value)) throw new Error(`Duplicate shell id: ${value}`); node.id = value; nodes.set(value, node); }
      else if (key === 'class') node.className = value;
      else if (['hidden', 'disabled'].includes(key)) node[key] = true;
      else if (['title', 'value', 'lang', 'placeholder', 'type'].includes(key)) node[key] = value;
      else if (key.startsWith('data-')) node.dataset[key.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = value;
    }
    stack.at(-1).append(node);
    if (!voidTags.has(opening[1].toLowerCase()) && !token.endsWith('/>')) stack.push(node);
  }
  if (stack.length !== 1) throw new Error('The shell has unclosed HTML elements.');
  return { root: fragment.querySelector('html'), head: fragment.querySelector('head'), body: fragment.querySelector('body'), nodes };
}
