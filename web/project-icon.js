import { PROJECT_ICONS, DEFAULT_PROJECT_ICON } from '../shared/project-icon-model.js';

/** Render only catalog-owned paths: no model or user SVG is accepted. */
export function projectIcon(document, id, className = 'project-icon') {
  const icon = PROJECT_ICONS.find(icon => icon.id === id) || PROJECT_ICONS.find(icon => icon.id === DEFAULT_PROJECT_ICON);
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true'); svg.setAttribute('class', className);
  svg.classList.add(className);
  svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor'); svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('stroke-linejoin', 'round');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path'); path.setAttribute('d', icon.path); svg.append(path);
  return svg;
}
