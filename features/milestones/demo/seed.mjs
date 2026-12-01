import path from 'node:path';
import { atomicJson } from '../../../core/common.mjs';
import { milestoneFileName, validateMilestoneDocument } from '../backend/document.mjs';

// Manual demo decorations require no pretend model assessment or receipt.
export async function initializeDemo({ config, packets, catalog, locale }) {
  for (const project of catalog.projects) {
    const raw = Object.keys(catalog.aliases).find(id => catalog.aliases[id] === project.id && !id.startsWith('project-'));
    const dates = [...new Set(packets.flatMap(packet => packet.days.filter(day => day.projects.some(row => row.project_id === raw && row.results.length)).map(day => day.date)))].sort();
    // A milestone marks a completed development stage, rather than decorating
    // every short task or mechanically awarding the final day of each project.
    const selected = dates.length < 4 ? [] : dates.filter((_, index) =>
      dates.length >= 12 ? [Math.floor(dates.length * .28), Math.floor(dates.length * .65), dates.length - 2].includes(index) : index === dates.length - 1);
    const document = { schema_version: 2, project_id: project.id, project_name: project.name, assessments: [], manual: selected.map(date => ({ date, awarded: true,
      title: locale === 'en' ? 'Development milestone' : '阶段完成',
      reason: packets.flatMap(packet => packet.days.filter(day => day.date === date).flatMap(day => day.projects.filter(row => row.project_id === raw).flatMap(row => row.results))).join(' ').slice(0, 600),
      version: { updated_at: date + 'T12:00:00.000Z', updated_by: config.sourceId, change_id: 'demo-medal-' + date } })) };
    validateMilestoneDocument(document);
    await atomicJson(path.join(config.dataRoot, 'features', 'milestones', milestoneFileName(project.id)), document);
  }
}
