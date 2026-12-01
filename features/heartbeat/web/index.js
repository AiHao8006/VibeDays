import { bubbleHeartbeat, heartbeatCurve } from './geometry.js';

let nextGradientId = 0;

export function mount(host) {
  let enabled = false, rows = [], revision = null, generation = 0;
  async function load() {
    if (!enabled) return false;
    const current = generation;
    try {
      const value = await host.api('/api/heartbeat');
      if (!enabled || current !== generation) return false;
      const nextRevision = value.enabled ? value.revision : null;
      if (nextRevision === revision) return false;
      revision = nextRevision; rows = value.enabled && Array.isArray(value.rows) ? value.rows : [];
      host.relayout(); return true;
    } catch (error) {
      host.diagnostic?.('view-read-failed', { operation: 'heartbeat', code: error.code || 'HEARTBEAT_READ_FAILED' });
      return false;
    }
  }
  return {
    async configure(settings) {
      const next = settings.heartbeatEnabled === true, changed = next !== enabled;
      if (changed) { generation++; enabled = next; rows = []; revision = null; }
      if (enabled) await load();
      return changed;
    },
    poll: load,
    decorateBubble({ date, project, card, title, button, expanded, color }) {
      if (!enabled) return;
      const { points, partial } = bubbleHeartbeat(date, project, rows);
      const curve = heartbeatCurve(points);
      const layer = host.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      layer.classList.add('heartbeat-lines');
      layer.setAttribute('viewBox', '0 0 100 100');
      layer.setAttribute('preserveAspectRatio', 'none');
      layer.setAttribute('aria-hidden', 'true');
      layer.style.color = color || 'var(--project-color)';
      if (curve.fillPath) {
        const gradientId = 'heartbeat-wave-' + ++nextGradientId;
        const defs = host.document.createElementNS('http://www.w3.org/2000/svg', 'defs');
        const gradient = host.document.createElementNS('http://www.w3.org/2000/svg', 'linearGradient');
        gradient.setAttribute('id', gradientId);
        gradient.setAttribute('x1', '0'); gradient.setAttribute('x2', '0');
        gradient.setAttribute('y1', '0'); gradient.setAttribute('y2', '1');
        for (const [offset, opacity] of [['0%', '.26'], ['45%', '.12'], ['100%', '0']]) {
          const stop = host.document.createElementNS('http://www.w3.org/2000/svg', 'stop');
          stop.setAttribute('offset', offset); stop.setAttribute('stop-color', 'currentColor'); stop.setAttribute('stop-opacity', opacity); gradient.append(stop);
        }
        defs.append(gradient);
        const area = host.document.createElementNS('http://www.w3.org/2000/svg', 'path');
        area.classList.add('heartbeat-wave-fill'); area.setAttribute('d', curve.fillPath); area.setAttribute('fill', `url(#${gradientId})`);
        const edge = host.document.createElementNS('http://www.w3.org/2000/svg', 'path');
        edge.classList.add('heartbeat-wave-edge'); edge.setAttribute('d', curve.strokePath); edge.setAttribute('vector-effect', 'non-scaling-stroke');
        layer.append(defs, area, edge);
      }
      // An opened card keeps the wave in its heading at the closed card's
      // size, so the detail list below stays legible.
      const heading = expanded ? button?.offsetHeight : 0;
      if (heading > 2) { layer.classList.add('heartbeat-heading'); layer.style.height = `${heading - 2}px`; }
      card.prepend(layer); card.classList.add('heartbeat-decorated');
      let status = null;
      if (partial) {
        status = host.document.createElement('span'); status.className = 'heartbeat-coverage'; status.textContent = '◌';
        const explanation = host.locale() === 'zh' ? '此心跳线的用户消息覆盖尚未验证完整，可能缺少消息、时间或来源信息。' : 'Complete user-message coverage for this heartbeat is not verified; messages, timestamps or provenance may be missing.';
        status.title = explanation; status.setAttribute('aria-label', explanation); title?.append(status);
      }
      return () => { layer.remove(); status?.remove(); card.classList.remove('heartbeat-decorated'); };
    },
    statusLabels: () => ({ stages: { computing_heartbeat: host.locale() === 'zh' ? '计算日内交互强度' : 'Computing interaction heartbeat' } }),
  };
}
