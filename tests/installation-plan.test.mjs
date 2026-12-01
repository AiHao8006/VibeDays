import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { scriptsRoot } from '../shared/paths.mjs';
import { planInstallation, validateInstallationLocation } from '../scripts/plan-installation.mjs';

const execute = promisify(execFile);

test('Linux suggestions are external user containers and do not treat an unrelated chat cwd as installation consent', () => {
  const plan = planInstallation({ platform: 'linux', homeDirectory: '/home/person', projectRoots: ['/home/person/work/project'] });
  assert.equal(plan.state, 'awaiting_location_choice');
  assert.deepEqual(plan.options.map(option => option.container), ['/home/person/VibeDays', '/home/person/.local/share/VibeDays']);
  assert.equal(plan.options[0].scripts_directory, '/home/person/VibeDays/VibeDaysScripts');
  assert.equal(plan.options[0].data_directory_if_organizing, '/home/person/VibeDays/VibeDaysData');
  assert.equal(plan.selected, null); assert.equal(plan.consent_received, false); assert.equal(plan.changes_made, false);
  assert.equal(plan.choice_presentation.submitted_selection_authorizes_installation, true);
  assert.equal(plan.choice_presentation.second_confirmation_required, false);
  assert.equal(plan.choice_presentation.preferred, 'native_agent_choice_tool');
});

test('Windows uses the actual user application-data and redirected desktop paths with case-insensitive project protection', () => {
  const plan = planInstallation({ platform: 'win32', homeDirectory: 'C:\\Users\\Person', localAppData: 'D:\\User Data\\Local', desktopDirectory: 'D:\\OneDrive\\Desktop', projectRoots: ['D:\\Work\\Current'] });
  assert.deepEqual(plan.options.map(option => option.container), ['D:\\User Data\\Local\\VibeDays', 'D:\\OneDrive\\Desktop\\VibeDays']);
  assert.equal(plan.options[0].recommended, true); assert.equal(plan.options[1].recommended, false);
  assert.throws(() => validateInstallationLocation('d:\\work\\current\\VibeDays', { platform: 'win32', projectRoots: ['D:\\Work\\Current'] }), { code: 'INSTALLATION_PROJECT_OVERLAP' });
  assert.throws(() => validateInstallationLocation('C:relative', { platform: 'win32' }), { code: 'INSTALLATION_PATH_REQUIRED' });
  for (const incomplete of ['\\VibeDays', '/VibeDays', '\\\\server', '\\\\server\\', '\\\\?\\UNC\\server', '\\\\.\\pipe\\VibeDays']) {
    assert.throws(() => validateInstallationLocation(incomplete, { platform: 'win32' }), { code: 'INSTALLATION_PATH_REQUIRED' });
  }
  for (const qualified of ['C:\\User Data\\VibeDays', '\\\\server\\share\\VibeDays', '\\\\?\\C:\\User Data\\VibeDays', '\\\\?\\UNC\\server\\share\\VibeDays']) {
    assert.equal(validateInstallationLocation(qualified, { platform: 'win32' }).container, qualified);
  }
  for (const root of ['\\\\server\\share', '\\\\server\\share\\', '\\\\?\\UNC\\server\\share', '\\\\?\\UNC\\server\\share\\', '\\\\?\\C:\\']) {
    assert.throws(() => validateInstallationLocation(root, { platform: 'win32' }), { code: 'INSTALLATION_ROOT_DIRECTORY' });
  }
  assert.throws(() => validateInstallationLocation('\\\\?\\D:\\Work\\Current\\VibeDays', { platform: 'win32', projectRoots: ['D:\\Work\\Current'] }), { code: 'INSTALLATION_PROJECT_OVERLAP' });
  assert.throws(() => validateInstallationLocation('\\\\?\\UNC\\server\\share\\Current\\VibeDays', { platform: 'win32', projectRoots: ['\\\\server\\share\\Current'] }), { code: 'INSTALLATION_PROJECT_OVERLAP' });
});

test('Mac suggestions keep the whole checkout in a user Applications container rather than placing files in the active project', () => {
  const plan = planInstallation({ platform: 'darwin', homeDirectory: '/Users/person', desktopDirectory: '/Users/person/Desktop', projectRoots: ['/Users/person/Code/app'] });
  assert.deepEqual(plan.options.map(option => option.container), ['/Users/person/Applications/VibeDays', '/Users/person/Desktop/VibeDays']);
  assert.equal(plan.options[0].scripts_directory, '/Users/person/Applications/VibeDays/VibeDaysScripts');
  assert.deepEqual(plan.options[0].filesystem_checks_required, ['resolved_path_and_links', 'existing_installation_or_empty_target', 'ordinary_user_write_access']);
});

test('blocked suggestions are disclosed, custom paths are validated, and a choice never gets silently suffixed or moved', () => {
  const plan = planInstallation({ platform: 'linux', homeDirectory: '/home/person', projectRoots: ['/home/person/VibeDays/research', '/home/person/.local/share'] });
  assert.deepEqual(plan.options, []); assert.equal(plan.state, 'awaiting_location_choice');
  assert.equal(plan.unavailable.length, 2); assert.ok(plan.unavailable.every(option => option.reason === 'INSTALLATION_PROJECT_OVERLAP'));
  assert.equal(plan.custom_location_supported, true);
  const options = { platform: 'linux', projectRoots: ['/home/person/Code'], systemRoots: ['/usr', '/etc'] };
  assert.throws(() => validateInstallationLocation('/home/person/Code/new/../VibeDays', options), { code: 'INSTALLATION_PROJECT_OVERLAP' });
  assert.throws(() => validateInstallationLocation('/home/person', options), { code: 'INSTALLATION_PROJECT_OVERLAP' });
  assert.throws(() => validateInstallationLocation('/usr/local/VibeDays', options), { code: 'INSTALLATION_SYSTEM_DIRECTORY' });
  assert.throws(() => validateInstallationLocation('/', options), { code: 'INSTALLATION_ROOT_DIRECTORY' });
  assert.equal(validateInstallationLocation('/mnt/user-space/VibeDays', options).container, '/mnt/user-space/VibeDays');
});

test('known installations keep their exact existing names and await verification rather than being moved for a new endpoint', () => {
  const plan = planInstallation({ platform: 'win32', homeDirectory: 'C:\\Users\\Person', existingScriptsRoot: 'D:\\Existing\\AIdiaryScripts', projectRoots: ['D:\\Existing'] });
  assert.equal(plan.state, 'verify_existing_installation'); assert.equal(plan.scripts_directory, 'D:\\Existing\\AIdiaryScripts');
  assert.equal(plan.options, undefined); assert.equal(plan.changes_made, false);
});

test('an ordinary home cwd without an identified project does not block Linux defaults, and configured XDG data stays explicit', () => {
  const plan = planInstallation({ platform: 'linux', homeDirectory: '/home/person', xdgDataHome: '/home/person/User Data' });
  assert.deepEqual(plan.options.map(option => option.container), ['/home/person/VibeDays', '/home/person/User Data/VibeDays']);
  assert.throws(() => planInstallation({ platform: 'linux', homeDirectory: '/home/person', xdgDataHome: 'relative-data' }), { code: 'INSTALLATION_PATH_REQUIRED' });
});

test('the public planner prints a read-only choice plan from a project without creating installation files or altering the project', async t => {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'installation-plan-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, '.git'), 'gitdir: synthetic-not-used\n');
  await fs.writeFile(path.join(root, 'project.txt'), 'keep existing project bytes\n');
  const before = await fs.readdir(root);
  const { stdout } = await execute(process.execPath, [path.join(scriptsRoot, 'scripts', 'plan-installation.mjs')], { cwd: root, windowsHide: true });
  const plan = JSON.parse(stdout);
  assert.equal(plan.read_only, true); assert.equal(plan.selected, null); assert.equal(plan.changes_made, false);
  assert.equal(plan.state, 'awaiting_location_choice'); assert.ok(plan.options.length);
  assert.deepEqual(await fs.readdir(root), before);
  assert.equal(await fs.readFile(path.join(root, 'project.txt'), 'utf8'), 'keep existing project bytes\n');
  assert.ok(plan.options.every(option => !path.resolve(option.container).startsWith(root + path.sep)));
});
