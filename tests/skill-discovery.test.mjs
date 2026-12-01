import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { scriptsRoot } from '../shared/paths.mjs';
import { registerSkillDiscovery } from '../app/skill-discovery.mjs';

const execute = promisify(execFile);
async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests');
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'skill-discovery-'));
  t.after(() => { assert.ok(root.startsWith(parent + path.sep)); return fs.rm(root, { recursive: true, force: true }); });
  const roots = { workspaceRoot: root, scriptsRoot: path.join(root, 'AIdiaryScripts'), userDirectory: path.join(root, 'synthetic-user', 'skills') };
  for (const skill of ['vibedays', 'vibedays-history']) {
    const directory = path.join(roots.scriptsRoot, '.agents', 'skills', skill);
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, 'SKILL.md'), '# ' + skill + '\n');
  }
  return { root, roots };
}

test('default discovery installs only the main skill and explicit history discovery coexists and reuses its link', async t => {
  const { roots } = await fixture(t);
  const main = await registerSkillDiscovery(roots);
  assert.equal(main.skill, 'vibedays'); assert.equal(main.scope, 'project'); assert.equal(main.reused, false);
  const historyLink = path.join(roots.workspaceRoot, '.agents', 'skills', 'vibedays-history');
  await assert.rejects(fs.access(historyLink), { code: 'ENOENT' });
  const history = await registerSkillDiscovery(roots, { skill: 'vibedays-history' });
  assert.equal(history.skill, 'vibedays-history'); assert.equal(history.outside_project, false);
  assert.equal(await fs.realpath(path.dirname(history.entry)), await fs.realpath(path.join(roots.scriptsRoot, '.agents', 'skills', 'vibedays-history')));
  assert.equal(await fs.readFile(main.entry, 'utf8'), '# vibedays\n');
  assert.equal((await registerSkillDiscovery(roots, { skill: 'vibedays-history' })).reused, true);
});

test('a conflicting main installation does not prevent explicit history discovery at user scope', async t => {
  const { roots } = await fixture(t);
  const existing = path.join(roots.userDirectory, 'vibedays');
  await fs.mkdir(existing, { recursive: true }); await fs.writeFile(path.join(existing, 'SKILL.md'), 'Existing installation\n');
  const history = await registerSkillDiscovery(roots, { scope: 'user', skill: 'vibedays-history' });
  assert.equal(history.outside_project, true); assert.equal(history.scope, 'user');
  assert.equal(path.dirname(history.entry), path.join(roots.userDirectory, 'vibedays-history'));
  await assert.rejects(registerSkillDiscovery(roots, { scope: 'user' }), { code: 'SKILL_DISCOVERY_CONFLICT' });
  assert.equal(await fs.readFile(path.join(existing, 'SKILL.md'), 'utf8'), 'Existing installation\n');
});

test('history discovery preserves a link belonging to another installation', async t => {
  const { root, roots } = await fixture(t), other = path.join(root, 'other-installation');
  await fs.mkdir(other); await fs.writeFile(path.join(other, 'SKILL.md'), 'Other history installation\n');
  await fs.mkdir(roots.userDirectory, { recursive: true });
  const link = path.join(roots.userDirectory, 'vibedays-history');
  await fs.symlink(other, link, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(registerSkillDiscovery(roots, { scope: 'user', skill: 'vibedays-history' }), { code: 'SKILL_DISCOVERY_CONFLICT' });
  assert.equal(await fs.realpath(link), await fs.realpath(other));
});

test('invalid skills, missing skill files and linked discovery parents create no discovery directories', async t => {
  const { root, roots } = await fixture(t);
  for (const skill of ['aidiary', 'aidiary-history', '../vibedays', 'missing', '']) await assert.rejects(registerSkillDiscovery(roots, { skill }), { code: 'SKILL_NAME_INVALID' });
  await assert.rejects(registerSkillDiscovery(roots, { scope: 'other' }), { code: 'SKILL_SCOPE_INVALID' });
  await fs.rm(path.join(roots.scriptsRoot, '.agents', 'skills', 'vibedays-history', 'SKILL.md'));
  await assert.rejects(registerSkillDiscovery(roots, { skill: 'vibedays-history' }), { code: 'ENOENT' });
  await assert.rejects(fs.access(path.join(root, '.agents')), { code: 'ENOENT' });
  const other = path.join(root, 'linked-target'); await fs.mkdir(other);
  const linkedParent = path.join(root, 'linked-parent');
  await fs.symlink(other, linkedParent, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(registerSkillDiscovery({ ...roots, userDirectory: path.join(linkedParent, 'skills') }, { scope: 'user' }), { code: 'SKILL_DISCOVERY_PATH_INVALID' });
  assert.deepEqual(await fs.readdir(other), []);
});

async function installSetupFixture(roots) {
  await fs.mkdir(path.join(roots.scriptsRoot, 'scripts'), { recursive: true });
  await fs.mkdir(path.join(roots.scriptsRoot, 'app'), { recursive: true });
  await fs.mkdir(path.join(roots.scriptsRoot, 'core'), { recursive: true });
  await fs.copyFile(path.join(scriptsRoot, 'app', 'skill-discovery.mjs'), path.join(roots.scriptsRoot, 'app', 'skill-discovery.mjs'));
  await fs.copyFile(path.join(scriptsRoot, 'scripts/skill-setup.mjs'), path.join(roots.scriptsRoot, 'scripts/skill-setup.mjs'));
  await fs.writeFile(path.join(roots.scriptsRoot, 'core', 'common.mjs'), `import path from 'node:path'; import { fileURLToPath } from 'node:url'; export const scriptsRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url))); export const workspaceRoot = path.dirname(scriptsRoot);\n`);
}

test('public installer selects the history skill explicitly without changing the new branded default', async t => {
  const { root, roots } = await fixture(t); await installSetupFixture(roots);
  const setup = path.join(roots.scriptsRoot, 'scripts/skill-setup.mjs'), options = { cwd: root, windowsHide: true, timeout: 30000 };
  const history = JSON.parse((await execute(process.execPath, [setup, '--skill', 'vibedays-history'], options)).stdout);
  assert.equal(history.skill, 'vibedays-history');
  await assert.rejects(fs.access(path.join(root, '.agents', 'skills', 'vibedays')), { code: 'ENOENT' });
  const main = JSON.parse((await execute(process.execPath, [setup], options)).stdout);
  assert.equal(main.skill, 'vibedays'); assert.equal(main.scope, 'project');
  assert.equal(JSON.parse((await execute(process.execPath, [setup, '--skill', 'vibedays-history'], options)).stdout).reused, true);
});

test('malformed public installer options fail before writing a discovery link', async t => {
  const { root, roots } = await fixture(t); await installSetupFixture(roots);
  for (const args of [['--skill'], ['--skill', 'unknown'], ['--skill', 'vibedays-history', '--skill', 'vibedays'], ['--user', '--user'], ['--other']]) {
    await assert.rejects(execute(process.execPath, [path.join(roots.scriptsRoot, 'scripts/skill-setup.mjs'), ...args], { cwd: root, windowsHide: true, timeout: 30000 }));
    await assert.rejects(fs.access(path.join(root, '.agents')), { code: 'ENOENT' });
  }
});
