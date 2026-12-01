import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicJson } from './common.mjs';
import { assertUserDataPath, withUserDataLock } from './preferences.mjs';
import { PROJECT_COLORS_FILE, readProjectColors, readProjectColorsDocument, saveProjectColors, projectColorFingerprints, restoreProjectColorTargets } from './project-colors.mjs';
import { PROJECT_ICONS_FILE, readProjectIcons, readProjectIconsDocument, saveProjectIcons, projectIconFingerprints, restoreProjectIconTargets } from './project-icons.mjs';
import { registerUserUndo } from './user-undo.mjs';

export async function readProjectAppearance(config) {
  const colors = await readProjectColors(config), icons = await readProjectIcons(config, colors);
  const byId = new Map(icons.projects.map(project => [project.id, project]));
  return { ...colors, icon_revision: icons.revision, iconsDocument: icons.document, projects: colors.projects.map(project => ({ ...project, icon: byId.get(project.id).icon, iconManual: byId.get(project.id).manual, iconAssigned: byId.get(project.id).assigned })) };
}

/** A palette is a single draft and a single undo action, across both sidecars. */
export async function saveProjectAppearance(config, input) {
  if (config.viewer || config.localOnly || config.readOnly) throw Object.assign(new Error('VIEW_ONLY'), { code: 'VIEW_ONLY' });
  const expected = ['action', 'revision', 'icon_revision', 'changes', 'seed', 'icon_changes'];
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).sort().join(',') !== expected.sort().join(',') || input.action !== 'apply') throw Object.assign(new Error('PROJECT_APPEARANCE_INVALID'), { code: 'PROJECT_APPEARANCE_INVALID' });
  return withUserDataLock(config, async () => {
    const current = await readProjectAppearance(config);
    if (current.revision !== input.revision || current.icon_revision !== input.icon_revision) throw Object.assign(new Error('PROJECT_APPEARANCE_CONFLICT'), { code: 'PROJECT_APPEARANCE_CONFLICT' });
    const [oldColors, oldIcons] = await Promise.all([readProjectColorsDocument(config), readProjectIconsDocument(config)]);
    const root = config.writerDataRoot || config.dataRoot;
    const rollback = async (file, document) => {
      const target = await assertUserDataPath(config, path.join(root, file));
      if (document) await atomicJson(target, document); else await fs.rm(target, { force: true });
    };
    let colors, icons;
    try {
      icons = await saveProjectIcons(config, { action: 'apply', revision: input.icon_revision, changes: input.icon_changes }, { locked: true, registerUndo: false, catalog: current });
      colors = await saveProjectColors(config, { action: 'apply', revision: input.revision, changes: input.changes, seed: input.seed }, { locked: true, registerUndo: false });
    } catch (error) {
      await Promise.all([rollback(PROJECT_COLORS_FILE, oldColors), rollback(PROJECT_ICONS_FILE, oldIcons)]);
      throw error;
    }
    const colorTargets = [...new Set([...colors.previous.assignments, ...colors.document.assignments].map(row => 'project-colors/assignment/' + row.project_id)), 'project-colors/seed'].filter(target => projectColorFingerprints(colors.previous, [target])[target] !== projectColorFingerprints(colors.document, [target])[target]);
    const iconTargets = [...new Set([...icons.previous.assignments, ...icons.document.assignments].map(row => 'project-icons/assignment/' + row.project_id))].filter(target => projectIconFingerprints(icons.previous, [target])[target] !== projectIconFingerprints(icons.document, [target])[target]);
    const fingerprint = (colors, icons) => ({ ...projectColorFingerprints(colors, colorTargets), ...projectIconFingerprints(icons, iconTargets) });
    const read = async config => { const [colors, icons] = await Promise.all([readProjectColorsDocument(config), readProjectIconsDocument(config)]); return fingerprint(colors, icons); };
    const undo_token = colorTargets.length || iconTargets.length ? registerUserUndo(config, {
      kind: 'project-appearance', before: fingerprint(colors.previous, icons.previous), after: fingerprint(colors.document, icons.document), read,
      restore: async config => {
        if (colorTargets.length) await restoreProjectColorTargets(config, colors.inverse || colors.previous, colorTargets);
        if (iconTargets.length) await restoreProjectIconTargets(config, icons.inverse, iconTargets);
        return readProjectAppearance(config);
      },
    }) : null;
    return { ...await readProjectAppearance(config), ...(undo_token ? { undo_token } : {}) };
  });
}
