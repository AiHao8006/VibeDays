import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const normalize = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
/** Only adds a discovery link; never copies runtime state or replaces another installation. */
export async function registerSkillDiscovery(roots, { scope = 'project', skill = 'vibedays' } = {}) {
  if (!['project', 'user'].includes(scope)) throw Object.assign(new Error('Skill scope must be project or user.'), { code: 'SKILL_SCOPE_INVALID' });
  if (!['vibedays', 'vibedays-history'].includes(skill)) throw Object.assign(new Error('Skill must be vibedays or vibedays-history.'), { code: 'SKILL_NAME_INVALID' });
  const target = path.join(roots.scriptsRoot, '.agents', 'skills', skill);
  await fs.access(path.join(target, 'SKILL.md'));
  const directory = scope === 'user' ? roots.userDirectory || path.join(os.homedir(), '.agents', 'skills') : path.join(roots.workspaceRoot, '.agents', 'skills');
  const link = path.join(directory, skill);
  // Refuse indirection in discovery parents, including pre-existing junctions.
  for (let current = directory; ; current = path.dirname(current)) {
    const entry = await fs.lstat(current).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (entry?.isSymbolicLink() || entry && !entry.isDirectory()) throw Object.assign(new Error('Skill discovery parents must be ordinary directories.'), { code: 'SKILL_DISCOVERY_PATH_INVALID' });
    if (current === path.dirname(current)) break;
  }
  const existing = await fs.lstat(link).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (existing && (!existing.isSymbolicLink() || normalize(await fs.realpath(link)) !== normalize(await fs.realpath(target)))) throw Object.assign(new Error(`An existing ${skill} skill belongs to another installation; it was not replaced.`), { code: 'SKILL_DISCOVERY_CONFLICT' });
  if (!existing) {
    await fs.mkdir(directory, { recursive: true });
    await fs.symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  }
  return { skill, scope, entry: path.join(link, 'SKILL.md'), target, reused: Boolean(existing), outside_project: scope === 'user' };
}
