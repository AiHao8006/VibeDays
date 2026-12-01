let medalSequence = 0;
const SVG = 'http://www.w3.org/2000/svg';

export function createMedal(document) {
  const svg = document.createElementNS(SVG, 'svg'), id = 'milestone-gold-' + ++medalSequence;
  const node = (tag, values) => { const child = document.createElementNS(SVG, tag); for (const [key, value] of Object.entries(values || {})) child.setAttribute(key, value); return child; };
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true'); svg.setAttribute('focusable', 'false');
  const definitions = node('defs'), gradient = node('linearGradient', { id, x1: '15%', y1: '0%', x2: '85%', y2: '100%' });
  for (const attributes of [{ offset: '0%', 'stop-color': '#fff4ba' }, { offset: '45%', 'stop-color': '#edc953' }, { offset: '100%', 'stop-color': '#b47c1d' }]) gradient.append(node('stop', attributes));
  definitions.append(gradient); svg.append(definitions);
  svg.append(node('path', { d: 'M6.3 13.8 5 22l4-2.1 2.8 2.5.6-8.3M17.7 13.8 19 22l-4-2.1-2.8 2.5-.6-8.3', fill: '#c79b43', stroke: '#a47627', 'stroke-width': '.65', 'stroke-linejoin': 'round' }));
  svg.append(node('circle', { cx: '12', cy: '9.6', r: '8.35', fill: 'url(#' + id + ')', stroke: '#a8791c', 'stroke-width': '.85' }));
  svg.append(node('circle', { cx: '12', cy: '9.6', r: '6.45', fill: 'none', stroke: '#fff4bf', 'stroke-width': '.75', opacity: '.8' }));
  svg.append(node('path', { d: 'm12 5.2 1.27 2.6 2.87.42-2.07 2.02.49 2.86L12 11.75l-2.56 1.35.49-2.86-2.07-2.02 2.87-.42Z', fill: '#fff4bd', stroke: '#b38427', 'stroke-width': '.6', 'stroke-linejoin': 'round' }));
  return svg;
}

export function mount(host) {
  const { document, view } = host;
  let enabled = false, viewOnly = true, marks = new Map(), revision = '', writeRevision = '';
  const key = (date, project) => date + '\n' + project;
  async function load() {
    if (!enabled) return false;
    const data = await host.api('/api/milestones');
    viewOnly = data.viewOnly === true; writeRevision = data.revision || '';
    const nextRevision = JSON.stringify([data.enabled, data.viewOnly, data.revision, data.state, data.marks]);
    if (nextRevision === revision) return false;
    revision = nextRevision; marks = new Map((data.enabled ? data.marks || [] : []).map(mark => [key(mark.date, mark.project_id), mark]));
    return true;
  }
  return {
    async configure(settings) {
      const changed = enabled !== (settings.milestonesEnabled === true); enabled = settings.milestonesEnabled === true;
      if (!enabled) { marks.clear(); revision = ''; writeRevision = ''; viewOnly = true; return changed; }
      return await load() || changed;
    },
    async poll() { if (await load()) host.relayout(); },
    contextActions({ date, project }) {
      if (!enabled || viewOnly || host.writable?.() === false || !writeRevision || !project || !date) return [];
      const projectId = project.project_id || project.id, awarded = !marks.has(key(date, projectId)), chinese = host.locale?.() === 'zh', requestRevision = writeRevision;
      if (!projectId) return [];
      return [{ id: 'milestones-toggle', label: chinese ? awarded ? '添加奖章' : '移除奖章' : awarded ? 'Add medal' : 'Remove medal', async run() {
        if (!enabled || viewOnly || host.writable?.() === false) return;
        const response = await (host.fetch || view.fetch.bind(view))('/api/milestones', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ date, project_id: projectId, revision: requestRevision, awarded, ...(awarded ? { title: chinese ? '手动奖章' : 'Manual medal', reason: chinese ? '由你手动添加。' : 'Added manually.' } : {}) }) });
        const data = await response.json();
        if (!response.ok) {
          await load(); host.relayout();
          throw new Error(chinese ? data.error === 'MILESTONES_CONFLICT' ? '奖章已更新，请重试。' : '未能保存奖章，请重试。' : data.error === 'MILESTONES_CONFLICT' ? 'Medals changed. Please try again.' : 'Could not save medal. Please try again.');
        }
        await load(); host.relayout();
      } }];
    },
    decorateBubble({ date, project, title }) {
      if (!enabled || !marks.has(key(date, project.project_id || project.id)) || !title) return;
      const medal = document.createElement('span'); medal.className = 'milestone-medal'; medal.setAttribute('role', 'img');
      medal.setAttribute('aria-label', host.locale?.() === 'zh' ? '奖章' : 'Medal');
      medal.append(createMedal(document)); title.prepend(medal);
      return () => medal.remove();
    },
    statusLabels() {
      const chinese = host.locale?.() === 'zh';
      return { stages: { reviewing_milestones: chinese ? '评估里程碑' : 'Assessing milestones' }, modelStages: { reviewing_milestones: chinese ? '正在判断重大进展' : 'Reviewing major progress' }, units: { project_days: chinese ? '项目日' : 'project days' }, modelAttemptStages: ['reviewing_milestones'], modelAttemptPhases: ['reviewing_milestones'] };
    },
  };
}
