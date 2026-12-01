import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';

const fail = (code, message) => Object.assign(new Error(message), { code });
const pathsFor = platform => platform === 'win32' ? path.win32 : path.posix;
const canonical = (value, platform) => platform === 'win32'
  ? value.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\(?=[a-z]:\\)/i, '').toLowerCase() : value;
function absolute(value, platform) {
  const paths = pathsFor(platform);
  if (typeof value !== 'string' || !paths.isAbsolute(value) || /[\u0000-\u001f]/.test(value)) throw fail('INSTALLATION_PATH_REQUIRED', 'Use a verified absolute directory for the selected operating system.');
  const normalized = paths.normalize(value);
  // win32.isAbsolute also accepts drive-dependent root-relative paths. Support
  // complete drive/UNC paths, including their ordinary extended spellings;
  // other device/volume namespaces are unsuitable user-facing install choices.
  if (platform === 'win32' && !/^[a-z]:\\/i.test(normalized) && !/^\\\\(?![?.]\\)[^\\]+\\[^\\]+(?:\\|$)/.test(normalized) && !/^\\\\\?\\(?:[a-z]:\\|UNC\\[^\\]+\\[^\\]+(?:\\|$))/i.test(normalized)) throw fail('INSTALLATION_PATH_REQUIRED', 'Use a drive-qualified absolute directory or complete UNC server/share directory, not a drive-relative path or device namespace.');
  return normalized;
}
function within(root, target, platform) {
  const paths = pathsFor(platform), relative = paths.relative(canonical(root, platform), canonical(target, platform));
  return relative === '' || relative !== '..' && !relative.startsWith('..' + paths.sep) && !paths.isAbsolute(relative);
}

/** Lexical screening only. The Agent verifies real paths, occupancy and write access after the user chooses. */
export function validateInstallationLocation(location, { platform, projectRoots = [], systemRoots = [] } = {}) {
  if (!['win32', 'darwin', 'linux'].includes(platform)) throw fail('INSTALLATION_PLATFORM_INVALID', 'Select Windows, macOS or Linux/WSL.');
  const paths = pathsFor(platform), container = absolute(location, platform);
  const comparable = paths.normalize(canonical(container, platform));
  if (comparable === paths.parse(comparable).root) throw fail('INSTALLATION_ROOT_DIRECTORY', 'Choose a dedicated VibeDays folder, not a filesystem root.');
  for (const value of projectRoots) {
    const project = absolute(value, platform);
    if (within(project, container, platform) || within(container, project, platform)) throw fail('INSTALLATION_PROJECT_OVERLAP', 'This location overlaps the current working project. Offer an external location and wait for the user to choose.');
  }
  for (const value of systemRoots) if (within(absolute(value, platform), container, platform)) throw fail('INSTALLATION_SYSTEM_DIRECTORY', 'Choose an ordinary user-owned location instead of a system installation directory.');
  return { container, scripts_directory: paths.join(container, 'VibeDaysScripts'), data_directory_if_organizing: paths.join(container, 'VibeDaysData'), filesystem_checks_required: ['resolved_path_and_links', 'existing_installation_or_empty_target', 'ordinary_user_write_access'] };
}

/** Optional when a trusted checkout and Node already exist; never a prerequisite for first acquisition. */
export function planInstallation({ platform, homeDirectory, localAppData = null, desktopDirectory = null, xdgDataHome = null, projectRoots = [], systemRoots = [], existingScriptsRoot = null } = {}) {
  if (!['win32', 'darwin', 'linux'].includes(platform)) throw fail('INSTALLATION_PLATFORM_INVALID', 'Select Windows, macOS or Linux/WSL.');
  const paths = pathsFor(platform), home = absolute(homeDirectory, platform);
  const base = { schema_version: 1, read_only: true, changes_made: false, consent_received: false, selected: null, platform };
  if (existingScriptsRoot) return { ...base, state: 'verify_existing_installation', scripts_directory: absolute(existingScriptsRoot, platform), next: 'Verify this complete existing installation and reuse it; do not relocate or create another copy for a new endpoint.' };
  const proposed = platform === 'win32'
    ? [[localAppData && paths.join(absolute(localAppData, platform), 'VibeDays'), 'User application data'], [desktopDirectory && paths.join(absolute(desktopDirectory, platform), 'VibeDays'), 'Desktop']]
    : platform === 'darwin'
      ? [[paths.join(home, 'Applications', 'VibeDays'), 'User Applications folder'], [desktopDirectory && paths.join(absolute(desktopDirectory, platform), 'VibeDays'), 'Desktop']]
      : [[paths.join(home, 'VibeDays'), 'Home folder'], [paths.join(xdgDataHome ? absolute(xdgDataHome, platform) : paths.join(home, '.local', 'share'), 'VibeDays'), 'User data folder']];
  const options = [], unavailable = [], seen = new Set();
  for (const [location, label] of proposed) {
    if (!location || seen.has(canonical(location, platform))) continue;
    seen.add(canonical(location, platform));
    try {
      const checked = validateInstallationLocation(location, { platform, projectRoots, systemRoots });
      options.push({ id: options.length ? 'alternative' : 'recommended', label, recommended: options.length === 0, ...checked });
    } catch (error) { unavailable.push({ location, reason: error.code }); }
  }
  return { ...base, state: 'awaiting_location_choice', options, unavailable, custom_location_supported: true,
    choice_presentation: { preferred: 'native_agent_choice_tool', default_is_consent: false, submitted_selection_authorizes_installation: true, second_confirmation_required: false, custom: 'Use the tool’s built-in custom answer or a folder picker; do not duplicate an Other option when its schema forbids that.', fallback: 'Only if no supported choice tool is available, explain that limit and offer concise numbered choices. Wait for an explicit answer.' },
    next: 'Show exact resolved paths in the Agent choice UI and wait for the submitted selection before creating directories, cloning scripts or downloading tools. That submission authorizes the chosen installation; do not ask for a second confirmation. Create no data checkout for upload-only.' };
}

async function nearestGitRoot(start) {
  let current = path.resolve(start);
  while (true) {
    if (await fs.lstat(path.join(current, '.git')).catch(error => { if (error.code === 'ENOENT') return null; throw error; })) return current;
    const parent = path.dirname(current); if (parent === current) return null; current = parent;
  }
}
async function desktopDirectory() {
  if (process.platform === 'win32') {
    const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '[Environment]::GetFolderPath("DesktopDirectory")'], { windowsHide: true });
    return stdout.trim() || null;
  }
  return process.platform === 'darwin' ? path.join(os.homedir(), 'Desktop') : null;
}
export async function runInstallationPlan(args = []) {
  const options = { projectRoots: [], systemRoots: [] }, names = { '--project-root': 'projectRoots', '--system-root': 'systemRoots', '--existing-scripts': 'existingScriptsRoot', '--location': 'location' };
  for (let index = 0; index < args.length; index++) {
    const key = names[args[index]], value = args[++index];
    if (!key || !value || value.startsWith('--') || !Array.isArray(options[key]) && options[key] !== undefined) throw fail('INSTALLATION_ARGUMENT_INVALID', 'Use --project-root, --system-root, --existing-scripts or --location with an absolute path.');
    if (Array.isArray(options[key])) options[key].push(value); else options[key] = value;
  }
  if (!options.projectRoots.length) { const project = await nearestGitRoot(process.cwd()); if (project) options.projectRoots.push(project); }
  const platform = process.platform;
  options.systemRoots.push(...(platform === 'win32' ? [process.env.WINDIR, process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean) : platform === 'darwin' ? ['/Applications', '/System', '/Library', '/usr', '/etc'] : ['/usr', '/etc', '/bin', '/sbin', '/lib', '/lib64', '/opt']));
  const environment = { platform, homeDirectory: os.homedir(), localAppData: process.env.LOCALAPPDATA || null, desktopDirectory: await desktopDirectory(), xdgDataHome: process.env.XDG_DATA_HOME || null, ...options };
  return options.location ? { schema_version: 1, read_only: true, changes_made: false, second_confirmation_required: false, ...validateInstallationLocation(options.location, environment) } : planInstallation(environment);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { process.stdout.write(JSON.stringify(await runInstallationPlan(process.argv.slice(2)), null, 2) + '\n'); }
  catch (error) { process.stderr.write(JSON.stringify({ code: error.code || 'INSTALLATION_PLAN_FAILED', message: error.message }) + '\n'); process.exitCode = 1; }
}
