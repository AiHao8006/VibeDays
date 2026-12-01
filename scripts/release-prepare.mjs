import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { inside, scriptsRoot, workspaceRoot } from '../core/common.mjs';
import { localScriptVersion } from '../core/script-version.mjs';
import { discoverVisualSchemes, VISUAL_SCHEME_ASSETS, VISUAL_SCHEME_DIRECTORY } from '../shared/visual-schemes.mjs';

const runtimeExtension = /\.(?:mjs|cmd|sh|ps1)$/i;
const copiedDirectories = ['core', 'app', 'agents', 'processing', 'features', VISUAL_SCHEME_DIRECTORY, 'shared', 'schemas', 'web', 'scripts', '.agents/skills/vibedays', '.agents/skills/vibedays-history', 'docs/assets', 'desktop/assets'];
const visualSchemeFiles = new Set(['manifest.json', 'README.md', ...Object.values(VISUAL_SCHEME_ASSETS).map(asset => asset.file)]);
const runtimeScripts = new Set(['skill-setup.mjs', 'plan-installation.mjs', 'release-prepare.mjs', 'release-update.mjs', 'start.ps1', 'cursor.ps1', 'cursor-start.ps1', 'linux.sh', 'open-diary.cmd', 'open-cursor-diary.cmd', 'open-demo.cmd', '打开日记.cmd', '打开Cursor日记.cmd', '打开演示.cmd']);
const publicDocuments = ['README.md', 'README.zh-CN.md', 'LICENSE', 'PRIVACY.md', 'PRIVACY.zh-CN.md', 'AGENTS.md', 'docs/AGENT_START.md', 'docs/INSTALLATION_CHOICES.md', 'docs/INITIAL_HISTORY.md', 'docs/PRIVATE_CONFIGURATION.md', 'docs/ONBOARDING.md', 'docs/LINUX_UPLOADER.md', 'docs/CONTRIBUTING.md', 'docs/FRONTEND_TESTING.md', 'docs/WORKSPACE_HANDOFF.md', 'docs/EXTENDING.md', 'docs/USAGE.md', 'docs/ARCHITECTURE.md', 'docs/architecture/FRONTEND.md', 'docs/architecture/DATA_FLOW.md', 'docs/architecture/INTEGRATION_PROVENANCE.md', 'docs/USER_MESSAGE_COUNTS.md', 'docs/DEMO.md', 'docs/MAC_RECORDS_V2_HANDOFF.md'];
publicDocuments.push('docs/ARCHITECTURE.zh-CN.md', 'docs/architecture/data-architecture.zh-CN.svg', 'docs/architecture/code-architecture.zh-CN.svg');
const macGuardInputs = new Set(['desktop/prebuilt-manifest.json', 'desktop/macos/VibeDays.m', 'desktop/macos/BundledNode.m', 'desktop/macos/BundledNode.h', 'desktop/macos/Info.plist', 'desktop/assets/tray-template.png']);
const nativeFiles = new Set(['VibeDays.exe','VibeDays.app/Contents/Info.plist','VibeDays.app/Contents/MacOS/VibeDays','VibeDays.app/Contents/_CodeSignature/CodeResources','VibeDays.app/Contents/Resources/tray-template.png','VibeDays.app/Contents/Resources/runtime/node','VibeDays.app/Contents/Resources/runtime/LICENSE']);
const runtimeBinary = relative => ['runtime/node.exe','runtime/node','VibeDays.app/Contents/Resources/runtime/node'].includes(relative);
const fileLimit = relative => relative.startsWith('runtime/archives/') ? 100 * 1024 * 1024 : runtimeBinary(relative) ? 128 * 1024 * 1024 : 16 * 1024 * 1024;
const developmentDirectories = new Set(['tests', 'fixtures', 'examples', 'history']);
const forbiddenSegments = new Set(['.git', '.local', '.runtime', 'diary', 'sessions', 'archived_sessions', 'fixtures', 'tests', 'examples', 'sources', 'integrated']);
const forbiddenName = /^(?:auth(?:-source)?|config|snapshot|session_index|models_cache|credentials|tokens)\.(?:json|jsonl)$|\.sqlite(?:-wal|-shm)?$|^(?:request|result|receipt)-[a-f0-9-]+\.|(?:^|[-_.])(?:raw|transcript|rollout|history-cache)(?:[-_.]|$)/i;
const secretPatterns = [
  /\bgh[pousr]_[A-Za-z0-9]{36,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{60,}\b/,
  /\b(?:sk-(?:proj-|org-)?|xai-)[A-Za-z0-9_-]{32,}\b/,
  /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\b/,
];
const privateIdentity = /github\.com\/AiHao8006(?:-AIdiary)?\/AIdiary(?:Scripts|Data)(?:\.git)?|\b(?:codex|cursor)-[a-f0-9]{8}[a-f0-9-]{3,}\b|C:[\\/]Users[\\/]13210(?:[\\/]|\b)/i;
const fail = (code, message) => Object.assign(new Error(message), { code });
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const releasePlatform = value => {
  if (!['win32', 'darwin', 'linux'].includes(value)) throw fail('RELEASE_PLATFORM_INVALID', 'Use --platform win32, darwin or linux.');
  return value;
};

function publicTarget(value) {
  if (value == null || value === '') return null;
  let url;
  try { url = new URL(value); } catch { throw fail('RELEASE_PUBLIC_URL_INVALID', 'Provide a credential-free HTTPS GitHub repository URL.'); }
  if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.port || url.username || url.password || url.search || url.hash || !/^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?\/?$/.test(url.pathname)) throw fail('RELEASE_PUBLIC_URL_INVALID', 'Provide a credential-free HTTPS GitHub repository URL.');
  return url.href.replace(/\/$/, '').replace(/\.git$/, '');
}

async function ordinaryPath(root, target) {
  if (!inside(root, target)) throw fail('RELEASE_PATH_OUTSIDE_WORKSPACE', 'Release paths must remain inside the selected workspace.');
  let current = path.resolve(root);
  for (const part of ['', ...path.relative(current, target).split(path.sep).filter(Boolean)]) {
    if (part) current = path.join(current, part);
    const entry = await fs.lstat(current).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (entry?.isSymbolicLink()) throw fail('RELEASE_PATH_LINK', 'Release input/output paths cannot pass through directory links.');
    if (!entry) break;
  }
}

function auditContent(relative, bytes, { generated = false } = {}) {
  if (bytes.length > fileLimit(relative)) throw fail('RELEASE_FILE_TOO_LARGE', `Release file exceeds the review bound: ${relative}`);
  const text = bytes.toString('utf8');
  if (secretPatterns.some(pattern => pattern.test(text))) throw fail('RELEASE_SECRET_DETECTED', `A token-like value was found in ${relative}; no release candidate was written.`);
  // Source regex literals are not credentials. Real identities in copied prose
  // or runtime code must still be removed before a clean candidate is created.
  if (privateIdentity.test(text) && !(generated && relative === 'release-manifest.json')) throw fail('RELEASE_PRIVATE_IDENTITY', `Personal installation references remain in ${relative}.`);
}

function onboardingText(text, publicUrl) {
  const target = publicUrl || '<PUBLIC_VIBEDAYS_SCRIPTS_URL_PENDING_PUBLICATION>';
  const privateStart = text.indexOf('### Script access is a prerequisite');
  const start = privateStart >= 0 ? privateStart : text.indexOf('### Release source');
  const end = text.indexOf('## Decisions and responsibilities', start);
  if (start < 0 || end < 0) throw fail('RELEASE_ONBOARDING_LAYOUT', 'The onboarding distribution section must be reviewed before preparing this release.');
  const section = `### Release source\n\n${publicUrl ? `The release is intended to be obtained from [VibeDays](${publicUrl}) after publication.` : 'The public script-repository URL is pending publication. Replace the placeholder below only after the release target is confirmed.'} This is a locally prepared review candidate. Preparation does not publish the repository or verify URL availability. Each user creates or joins their own private diary repository; no personal diary data is distributed.\n\nThe README provides one setup request; any supporting Agent can guide an explicitly selected local endpoint. Endpoint means its local account/record root, not a TCP port or individual conversation. A role-preserving bootstrap prompt is:\n\n> Help me set up VibeDays. Script release URL: ${target}. First use the already supplied complete local installation or verified archive when available; a missing public URL does not block that installation. Only when scripts still need acquisition, verify the release URL or report the missing accessible distribution. Read docs/AGENT_START.md, docs/ONBOARDING.md and the vibedays skill, then inspect the environment and existing bindings without changing them. Follow my requested local endpoint roles and use my own private diary repository. Ask only for missing choices required by the platform and selected roles; preserve established decisions without asking again. Never ask me to paste tokens into chat or invent records.\n\nBefore first acquisition, follow [installation location and choice UI](INSTALLATION_CHOICES.md). An Agent opened in an unrelated code project must never install VibeDays into that project or use its current directory as the default. Resolve ordinary user locations and offer exact paths in the native Agent choice dialog: Windows user application data/VibeDays (recommended) or its real Desktop/VibeDays; macOS ~/Applications/VibeDays (recommended) or Desktop/VibeDays; Linux ~/VibeDays (recommended) or its user data folder/VibeDays. The chosen container holds VibeDaysScripts and, only when organizing, the adjacent VibeDaysData. Reuse a verified existing installation for later endpoints; do not relocate it or ask for its location again. A trusted checkout can optionally run scripts/plan-installation.mjs for a read-only plan, but this helper and a bundled runtime are not prerequisites for choosing a location before cloning. Validate custom and resolved locations against the actual working project, existing contents, links and ordinary-user write access. If a chosen location is unsafe or occupied, preserve the user intention and offer safe external alternatives; never silently add a suffix or move it.\n\nUse the current Agent environment's supported structured choice tool for missing location, role, initial-history range, repository, processor and optional-feature choices, including Linux once versus user-started continuous upload. Use concise labels with the recommendation first/preselected and the exact location in its description. A preselection, missing answer or timeout is never consent. Respect the choice tool schema, including its built-in custom/Other control rather than duplicating it. For a custom path prefer a folder picker when available; ask for text only when genuinely necessary. If no supported choice tool is available in the current mode, explain this limitation once and offer compact numbered choices instead of requiring a paragraph. Do not claim a dialog was shown unless the tool actually ran. Wait for the submitted selection before mkdir, cloning, tool downloads or configuration; continue only independent read-only inspection while waiting. Submitting a location choice authorizes installing there; do not ask for a second confirmation. GitHub login still uses the user's normal terminal/browser authorization, never a token in chat.\n\nAgent execution follows the platform and selected endpoints:\n\n- **Platform and roles:** Linux/WSL setup supports only upload-only operation. On Windows/macOS, ask the missing installation role: upload only (default), or organize the diary? Separately ask organizers whether to upload the selected local endpoint. Do not silently promote the default into organizing. If no diary exists, explain that an explicitly chosen Windows/macOS organizer must initialize it first. Different platforms/accounts on one host may mix these roles. Central integration uses one installation-level main profile, not per-endpoint processors or invented \`role\` fields in generated endpoint settings.\n- **Main entry (Windows/macOS):** use \`setup inspect\`, then \`setup create\` for a new private diary or \`setup join\` for the existing compatible diary. Initialize the remote v2 protocol before verifying uploads from other devices. Ask for the selected central processor: Codex or API, or explicit deferral with --backend none. Guide API setup through processing --api-init, the private credential file and processing --api-test. Ask whether to upload locally with --upload-local yes|no; only yes requires --history 7d|30d|all. Guide private GitHub repository creation/sign-in when missing. Register only selected local endpoints, and use \`setup resume\` when real new input arrives. This one processor can integrate all received endpoints; upload-only endpoints need no organizing agent.\n- **Upload-only endpoint:** use \`collector status\` and \`collector configure\` with the same initialized private repository, explicit local endpoints and \`enabled: true\`, then verify with \`collector once\`. Every Windows/macOS installation, including pure upload, uses the native tray owner for all registered endpoints. No icon means no upload or integration. No standalone watcher or startup service is supported. Linux can run a finite skill upload or a user-started \`collector watch\`; it does not install a persistent service. Do not run main \`setup create/join/resume\`, clone the full data repository, configure a model or require a first diary integration for this role. An agent is needed for setup or recovery, not routine upload.\n- **Linux/WSL background upload:** follow [the ordinary-user Linux runbook](LINUX_UPLOADER.md) for local tools, authentication, selected roots and recovery. Default to one finite skill upload. If continuous uploading is chosen, prepare exact \`nohup\`-style detachment/check/stop commands for the user to execute in their own terminal; the Agent must never execute the persistent launch. Keep log and PID evidence under ignored \`.local/\`. Report awaiting user start until actual process/results are observed. Verify PID, start time and full command before stopping; provide the restart command for the user. This process does not establish reboot autostart; a stopped process must be started again.\n- **Cross-agent setup:** Codex or Claude Code can guide Claude Code upload-only; the operating Agent, source platform and central processor are independent. Use \`collector configure\` only for the explicitly selected, verified native root after reading its adapter guide; opening that Agent's own conversation is optional. Reuse one scripts installation, device identity and uploader lease; do not create another data clone or per-source model.\n\nEach endpoint has bounded private logs under \`.local/records/endpoints/<endpoint-id>/logs/\`, recording PID/start time, safe states/counts/error codes without raw text or secrets. Return actual paths from collector status.\n\nFresh endpoints use the user’s submitted initial-history choice: last 7 days (\`7d\`), last 30 days (\`30d\`) or all available local records (\`all\`). Ask through the native choice UI before allocation; no submitted answer means no silent registration-time fallback. Pass \`--history\` to collector configure or main setup with local upload enabled, persist the chosen absolute start once and keep it fixed on retries. An already registered endpoint can explicitly widen its effective scope with finite \`collector import-history --source <endpoint-id> --history 7d|30d|all\`, preserving its original baseline, identity, accepted chain, known messages and pending queue. Validate local ownership and save submitted import intent before tray dispatch or the uploader lease so busy/offline retries retain the same time; validate remote head before expanded scanning. Source-read restrictions remain partial rather than completed. See [initial history import](INITIAL_HISTORY.md). Bounded historical prefixes can remain pending with has_more; no new eligible input is a valid configured state, not a reason to fabricate records or model evidence. Report configuration, accepted upload and completed integration as separate evidence.\n\nNode.js 24+ and Git are required. GitHub repository inspection/creation uses an authenticated \`gh\` CLI. The user completes normal account login/platform authorization; the AI reports the actual blocker and resumes confirmed choices.\n\n`;
  return text.slice(0, start) + section + text.slice(end);
}

function publicReadme(text, publicUrl, locale = 'en') {
  const section = /<!-- distribution:start -->[\s\S]*?<!-- distribution:end -->/;
  if (!section.test(text)) throw fail('RELEASE_README_LAYOUT', 'README distribution markers must be reviewed before preparing this release.');
  const target = publicUrl || '<PUBLIC_VIBEDAYS_SCRIPTS_URL_PENDING_PUBLICATION>';
  const status = locale === 'zh'
    ? '这是本地待审核的运行候选，尚未发布，也未验证发行地址可访问。脚本发行地址：' + target + '。测试、示例和历史验收记录不包含在候选中。'
    : 'This is a locally prepared runtime candidate. It has not been published, and URL availability is unverified. Script release: ' + target + '. Tests, fixtures, and historical acceptance records are excluded.';
  return text.replace(/https:\/\/github\.com\/(?:AiHao8006\/VibeDays|AiHao8006(?:-AIdiary)?\/AIdiaryScripts)(?:\.git)?|<PUBLIC_(?:AIDIARY|VIBEDAYS)_SCRIPTS_URL_PENDING_PUBLICATION>/g, target).replace(section, `<!-- distribution:start -->\n${status}\n<!-- distribution:end -->`);
}

function runtimeFile(relative) {
  if (macGuardInputs.has(relative)) return true;
  if (/^runtime\/(?:archives\/node-v24\.22\.2-darwin-(?:arm64|x64)\.tar\.gz|LICENSE-darwin-(?:arm64|x64))$/.test(relative)) return true;
  if (nativeFiles.has(relative)) return true;
  if (relative.startsWith('VibeDays.app/')) return false;
  if (relative.startsWith('features/')) return /\.(?:mjs|js|ps1|sh|css|svg|png|jpe?g|webp|gif|ico|woff2?|ttf|md|json|txt|ya?ml)$/i.test(relative);
  if (['shared/project-icons.LICENSE.txt', 'shared/project-icons.SOURCES.md'].includes(relative)) return true;
  if (relative.startsWith(`${VISUAL_SCHEME_DIRECTORY}/`)) {
    const parts = relative.split('/');
    return parts.length === 2 && parts[1] === 'README.md' || parts.length === 3 && visualSchemeFiles.has(parts[2]);
  }
  // Agent/backend guides and declared prompt/schema resource directories stay
  // with their owner; do not allow arbitrary private JSON/text beside code.
  if (/^(?:agents\/[a-z][a-z0-9-]*|processing\/backends\/[a-z][a-z0-9-]*)\//.test(relative) &&
      (/\.md$/i.test(relative) || /\/(?:prompts|schemas)\/.+\.(?:json|txt|ya?ml)$/i.test(relative))) return true;
  if (/^(?:core|app|agents|processing|features|shared)\//.test(relative)) return /\.(?:mjs|js|ps1|sh|css|svg|png|jpe?g|webp|gif|ico|woff2?|ttf)$/i.test(relative) || relative.endsWith('.schema.json') || /\/README\.md$/.test(relative);
  if (relative.startsWith('schemas/')) return /^[a-z][a-z0-9-]*\.schema\.json$/i.test(path.posix.basename(relative));
  if (relative.startsWith('web/')) return /\.(?:js|html|css|svg|png|jpe?g|webp|gif|ico|woff2?|ttf)$/i.test(relative);
  if (relative.startsWith('desktop/assets/')) return /\.svg$/i.test(relative);
  if (/^\.agents\/skills\/(?:vibedays|vibedays-history)\//.test(relative)) return /\.(?:md|mjs|ya?ml)$/i.test(relative);
  if (relative.startsWith('docs/assets/')) return /\.(?:md|svg|png|jpe?g|webp|gif)$/i.test(relative);
  if (relative.startsWith('scripts/')) return runtimeScripts.has(relative.slice('scripts/'.length));
  if (['runtime/node.exe', 'runtime/LICENSE', 'runtime/README.md', 'runtime/bundle-manifest.json'].includes(relative)) return true;
  return runtimeExtension.test(relative) || ['package.json', '.gitignore'].includes(relative);
}

function assertImportClosure(files) {
  for (const [relative, file] of files) {
    if (!/\.(?:mjs|js)$/.test(relative)) continue;
    const text = file.bytes.toString('utf8');
    const references = [...text.matchAll(/(?:\bfrom\s*|\bimport\s*|\bimport\s*\()(['"])(\.[^'"\r\n]+)\1/g)].map(match => ({ target: match[2], directory: false }));
    references.push(...[...text.matchAll(/new URL\((['"])(\.[^'"\r\n]+)\1\s*,\s*import\.meta\.url/g)].map(match => ({ target: match[2], directory: match[2].endsWith('/') })));
    for (const reference of references) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(relative), reference.target));
      const present = files.has(target) || reference.directory && [...files.keys()].some(file => file.startsWith(target));
      if (!present) throw fail('RELEASE_IMPORT_MISSING', `Runtime import/resource is outside the candidate: ${relative} -> ${target}`);
    }
  }
}

function assertExtensionEntries(files) {
  for (const prefix of ['agents/', 'features/', 'processing/backends/']) {
    const modules = new Set([...files.keys()].filter(file => file.startsWith(prefix) && file.slice(prefix.length).includes('/')).map(file => file.slice(prefix.length).split('/')[0]));
    for (const id of modules) if (!files.has(`${prefix}${id}/index.mjs`)) throw fail('RELEASE_MODULE_ENTRY_MISSING', `Installed module has no entrypoint: ${prefix}${id}`);
  }
}

export function assertDocumentClosure(files) {
  for (const [relative, file] of files) {
    if (!relative.endsWith('.md')) continue;
    const text = file.bytes.toString('utf8');
    const references = [...text.matchAll(/!?\[[^\]\r\n]*\]\(([^\s)]+)(?:\s+["'][^"']*["'])?\)/g)].map(match => match[1]);
    references.push(...[...text.matchAll(/\b(?:href|src)=["']([^"']+)["']/g)].map(match => match[1]));
    for (const reference of references) {
      if (/^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/i.test(reference)) continue;
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(relative), decodeURIComponent(reference.split(/[?#]/)[0])));
      if (!files.has(target)) throw fail('RELEASE_DOCUMENT_MISSING', `Document target is outside the candidate: ${relative} -> ${target}`);
    }
  }
}

function assertWrapperClosure(files) {
  for (const [relative, file] of files) {
    if (!/\.(?:ps1|cmd)$/i.test(relative)) continue;
    const text = file.bytes.toString('utf8');
    const matches = [...text.matchAll(/Join-Path\s+\$PSScriptRoot\s+['"]([^'"]+\.(?:mjs|ps1|cmd|sh))['"]/g), ...text.matchAll(/%~dp0([^"\r\n]+\.(?:ps1|cmd))/g)];
    for (const match of matches) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(relative), match[1].replaceAll('\\', '/')));
      if (!files.has(target)) throw fail('RELEASE_ENTRYPOINT_MISSING', `Wrapper target is outside the candidate: ${relative} -> ${target}`);
    }
  }
}

function assertNativeLauncher(files,platform){
  if(platform==='win32'&&files.has('VibeDays.exe')){
    const bytes=files.get('VibeDays.exe').bytes,offset=bytes.length>=64?bytes.readUInt32LE(0x3c):-1;
    if(bytes.subarray(0,2).toString()!=='MZ'||offset<0||offset+4>bytes.length||bytes.subarray(offset,offset+4).toString()!=='PE\0\0')throw fail('RELEASE_DESKTOP_INVALID','The Windows entrypoint must be a native PE executable.');
  }
  if(platform==='darwin'&&files.has('VibeDays.app/Contents/MacOS/VibeDays')){
    const bytes=files.get('VibeDays.app/Contents/MacOS/VibeDays').bytes;
    if(bytes.length<32||![0xfeedfacf,0xcffaedfe,0xcafebabe,0xbebafeca].includes(bytes.readUInt32LE(0)))throw fail('RELEASE_DESKTOP_INVALID','The macOS app entrypoint must be a native Mach-O executable, not a shell or scripting wrapper.');
  }
}

/** Prepare a clean runtime candidate only. No Git/network/publication action. */
export async function preparePublicRelease({ output, publicUrl = null, features: featureSelection = null, platform = process.platform } = {}, roots = { scriptsRoot, workspaceRoot }) {
  releasePlatform(platform);
  if (typeof output !== 'string' || !output.trim()) throw fail('RELEASE_OUTPUT_REQUIRED', 'Select a new or empty project-local output directory.');
  const sourceRoot = path.resolve(roots.scriptsRoot), projectRoot = path.resolve(roots.workspaceRoot), destination = path.resolve(projectRoot, output);
  if (!inside(projectRoot, sourceRoot) || sourceRoot === projectRoot || destination === projectRoot || destination === sourceRoot || inside(destination, sourceRoot) || copiedDirectories.some(directory => inside(path.join(sourceRoot, directory), destination))) throw fail('RELEASE_OUTPUT_INVALID', 'The output must be isolated from runtime source directories inside the workspace.');
  await ordinaryPath(projectRoot, sourceRoot); await ordinaryPath(projectRoot, destination);
  const existing = await fs.lstat(destination).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (existing && (!existing.isDirectory() || (await fs.readdir(destination)).length)) throw fail('RELEASE_OUTPUT_NOT_EMPTY', 'Existing nonempty output is preserved; select a new directory.');
  const selectedUrl = publicTarget(publicUrl), files = new Map();
  const featureRoot = path.join(sourceRoot, 'features'), available = new Map();
  await ordinaryPath(projectRoot, featureRoot);
  for (const entry of await fs.readdir(featureRoot, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw fail('RELEASE_PATH_LINK', 'Feature directories cannot be links.');
    if (!entry.isDirectory() || !/^[a-z][a-z0-9-]*$/.test(entry.name)) continue;
    const descriptorPath = path.join(featureRoot, entry.name, 'index.mjs');
    await ordinaryPath(projectRoot, descriptorPath);
    const exists = await fs.stat(descriptorPath).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (!exists) throw fail('RELEASE_MODULE_ENTRY_MISSING', `Installed module has no entrypoint: features/${entry.name}`);
    const descriptor = (await import(pathToFileURL(descriptorPath).href)).default;
    if (!descriptor || descriptor.contractVersion !== 1) throw fail('RELEASE_FEATURE_INVALID', `Invalid feature descriptor: ${entry.name}`);
    available.set(entry.name, descriptor);
  }
  if (featureSelection !== null && (typeof featureSelection !== 'string' || !/^(?:none|[a-z][a-z0-9-]*(?:,[a-z][a-z0-9-]*)*)$/.test(featureSelection))) throw fail('RELEASE_FEATURE_SELECTION_INVALID', 'Use --features none or a comma-separated list of installed feature directories.');
  const selectedFeatures = featureSelection === null ? [...available].filter(([, descriptor]) => descriptor.distribution?.defaultIncluded === true).map(([id]) => id) : featureSelection === 'none' ? [] : [...new Set(featureSelection.split(','))];
  for (const id of selectedFeatures) if (!available.has(id)) throw fail('RELEASE_FEATURE_UNKNOWN', `Feature is not installed: ${id}`);
  const add = async (relative, generated = false, content = null) => {
    const segments = relative.split('/');
    if (segments.some(segment => forbiddenSegments.has(segment.toLowerCase())) || forbiddenName.test(segments.at(-1))) throw fail('RELEASE_PRIVATE_FILE', `Private/runtime file is not allowed: ${relative}`);
    if (!generated && !runtimeFile(relative)) throw fail('RELEASE_SOURCE_EXTENSION', `Unexpected runtime source file requires review: ${relative}`);
    const file = path.join(sourceRoot, ...segments);
    if (!generated) await ordinaryPath(projectRoot, file);
    const bytes = content == null ? await fs.readFile(file) : Buffer.from(content);
    const mode = relative === 'VibeDays.app/Contents/MacOS/VibeDays' || runtimeBinary(relative) && !relative.endsWith('.exe') ? 0o755 : !generated && ((await fs.stat(file)).mode & 0o111) ? 0o755 : 0o644;
    auditContent(relative, bytes, { generated }); files.set(relative, { bytes, generated, mode });
  };
  for (const entry of await fs.readdir(sourceRoot, { withFileTypes: true })) {
    if (runtimeExtension.test(entry.name) || ['package.json', '.gitignore'].includes(entry.name)) {
      if (!entry.isFile() || entry.isSymbolicLink()) throw fail('RELEASE_PATH_LINK', `Runtime entrypoint is not a regular file: ${entry.name}`);
      await add(entry.name);
    }
  }
  const walk = async (directory, relative) => {
    await ordinaryPath(projectRoot, directory);
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const next = `${relative}/${entry.name}`;
      if (relative === 'scripts' && !runtimeScripts.has(entry.name)) continue;
      if (relative === 'desktop/assets' && !/\.svg$/i.test(entry.name)) continue;
      if (entry.isSymbolicLink()) throw fail('RELEASE_PATH_LINK', `Source contains a link: ${next}`);
      if (entry.isDirectory() && developmentDirectories.has(entry.name.toLowerCase())) continue;
      if (relative === 'features' && entry.isDirectory() && !selectedFeatures.includes(entry.name)) continue;
      if (forbiddenSegments.has(entry.name.toLowerCase()) || forbiddenName.test(entry.name)) throw fail('RELEASE_PRIVATE_FILE', `Private/runtime file is not allowed: ${next}`);
      if (entry.isDirectory()) await walk(path.join(directory, entry.name), next);
      else if (entry.isFile()) await add(next);
      else throw fail('RELEASE_SOURCE_INVALID', `Unsupported source entry: ${next}`);
    }
  };
  const visualSchemes = await discoverVisualSchemes(sourceRoot, { strict: true });
  for (const directory of copiedDirectories) await walk(path.join(sourceRoot, directory), directory);
  const desktop = await fs.stat(path.join(sourceRoot,'app','desktop-client.mjs')).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
  if (desktop && platform === 'win32') {
    await fs.access(path.join(sourceRoot,'VibeDays.exe')).catch(()=>{throw fail('RELEASE_DESKTOP_MISSING','Build the Windows desktop launcher before preparing this platform release.');});
    await add('VibeDays.exe');
  }
  let bundledRuntime = null;
  if (platform === 'win32') {
    const runtimeManifest = path.join(sourceRoot, 'runtime', 'bundle-manifest.json');
    await ordinaryPath(projectRoot, runtimeManifest);
    const bundled = await fs.readFile(runtimeManifest, 'utf8').then(JSON.parse).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (bundled) {
      if (!Array.isArray(bundled.files) || bundled.files.filter(file => ['runtime/node.exe','runtime/LICENSE'].includes(file.path)).length !== 2 || !['runtime/node.exe', 'runtime/LICENSE'].every(relative => bundled.files.some(file => file.path === relative))) throw fail('RELEASE_RUNTIME_INVALID', 'The complete Windows runtime manifest is required.');
      for (const file of bundled.files.filter(file => ['runtime/node.exe','runtime/LICENSE'].includes(file.path))) {
        await add(file.path);
        if (files.get(file.path).bytes.length !== file.bytes || sha256(files.get(file.path).bytes) !== file.sha256) throw fail('RELEASE_RUNTIME_INVALID', 'Bundled Node files do not match their reviewed hashes.');
      }
      await add('runtime/bundle-manifest.json');
      await add('runtime/README.md');
      const archive = bundled.archives?.['win32-x64'];
      if (!archive || !/^24\.\d+\.\d+$/.test(bundled.node_version || '')) throw fail('RELEASE_RUNTIME_INVALID', 'The pinned Windows Node archive metadata is missing.');
      bundledRuntime = { name: 'Node.js', version: bundled.node_version, platform: 'win32', arch: 'x64', archive: archive.file, archive_sha256: archive.sha256, binary: 'runtime/node.exe', license: 'runtime/LICENSE', source: `https://nodejs.org/dist/v${bundled.node_version}/${archive.file}` };
    }
  }
  if (desktop && platform === 'darwin') {
    for (const required of ['VibeDays.app/Contents/Info.plist','VibeDays.app/Contents/MacOS/VibeDays','VibeDays.app/Contents/Resources/tray-template.png']) {
      await fs.access(path.join(sourceRoot,required)).catch(()=>{throw fail('RELEASE_DESKTOP_MISSING','Build the native macOS application before preparing this platform release.');});
    }
    await walk(path.join(sourceRoot,'VibeDays.app'),'VibeDays.app');
    assertNativeLauncher(files,platform);
    // The real Darwin worker checks these public fingerprints before reading
    // private configuration. Keep that startup contract inside the package.
    for (const relative of macGuardInputs) await add(relative);
    const bundled = await fs.readFile(path.join(sourceRoot,'runtime/bundle-manifest.json'),'utf8').then(JSON.parse).catch(error => { if(error.code==='ENOENT')return null;throw error; });
    if(bundled?.platforms?.includes('darwin-arm64')) {
      const expected=[];
      for(const arch of ['arm64','x64'])expected.push('runtime/archives/node-v'+bundled.node_version+'-darwin-'+arch+'.tar.gz','runtime/LICENSE-darwin-'+arch);
      for(const relative of expected) {
        const saved=bundled.files.find(file=>file.path===relative);
        if(!saved)throw fail('RELEASE_RUNTIME_INVALID','Missing compressed macOS runtime.');
        await add(relative);
        if(files.get(relative).bytes.length!==saved.bytes || sha256(files.get(relative).bytes)!==saved.sha256)throw fail('RELEASE_RUNTIME_INVALID','Compressed macOS runtime hash mismatch.');
      }
      await add('runtime/bundle-manifest.json');await add('runtime/README.md');
      bundledRuntime={name:'Node.js',version:bundled.node_version,platform:'darwin',arch:'universal',architectures:['arm64','x64'],format:'official-archives',binary:'.local/bundled-node/darwin-ARCH/node-v'+bundled.node_version+'-darwin-ARCH/bin/node',archives:bundled.archives};
    }

  }
  for (const document of publicDocuments) {
    await ordinaryPath(projectRoot, path.join(sourceRoot, document));
    const text = await fs.readFile(path.join(sourceRoot, document), 'utf8');
    const content = document === 'docs/ONBOARDING.md' ? onboardingText(text, selectedUrl) : document.startsWith('README') ? publicReadme(text, selectedUrl, document === 'README.zh-CN.md' ? 'zh' : 'en') : text;
    await add(document, true, content);
  }
  for (const document of ['docs/DESKTOP.md', 'docs/DIARY_STORAGE.md']) if(await fs.stat(path.join(sourceRoot,document)).catch(error=>{if(error.code==='ENOENT')return null;throw error;})) await add(document,true);
  for (const document of ['CONTRIBUTORS.md', 'THIRD_PARTY_NOTICES.md', 'SECURITY.md', 'CHANGELOG.md']) if(await fs.stat(path.join(sourceRoot,document)).catch(error=>{if(error.code==='ENOENT')return null;throw error;})) await add(document,true);
  const operationsPath = '.agents/skills/vibedays/references/operations.md';
  if (files.has(operationsPath)) {
    const text = files.get(operationsPath).bytes.toString('utf8'), at = text.indexOf('## Skill installation');
    if (at >= 0) await add(operationsPath, true, text.slice(0, at) + '## Skill installation\n\nSetup registers the complete project skill through user-level discovery when permitted, or project discovery when selected. Only the link may be outside the installation; execution and private runtime state remain in the VibeDays installation. Do not replace a discovery link belonging to another installation. Other Agent Skills-compatible local frameworks can load the full project folder if they have local file/process access. A cloud attachment alone cannot access the local browser. See [ONBOARDING.md](../../../../docs/ONBOARDING.md).\n');
  }
  const skillOnboarding = '.agents/skills/vibedays/references/onboarding.md';
  if (files.has(skillOnboarding)) {
    const text = files.get(skillOnboarding).bytes.toString('utf8').replace('The script repository is currently private and requires permission or an authorized local copy before bootstrap; do not claim it has a public release.', selectedUrl ? `The planned release target is ${selectedUrl}; preparation does not verify that publication or access has occurred.` : 'The public script URL is pending publication; do not claim the placeholder is accessible.');
    await add(skillOnboarding, true, text);
  }
  assertImportClosure(files);
  assertExtensionEntries(files);
  assertDocumentClosure(files);
  assertWrapperClosure(files);
  assertNativeLauncher(files,platform);
  const totalBytes = [...files.values()].reduce((sum, file) => sum + file.bytes.length, 0);
  if (totalBytes > 256 * 1024 * 1024) throw fail('RELEASE_TOO_LARGE', 'Release candidate exceeds the bounded review size.');
  const manifest = { schema_version: 1, publication_status: 'not_published', public_url: selectedUrl, public_url_verified: false, prepared_at: new Date().toISOString(), features: selectedFeatures, visual_schemes: visualSchemes.map(scheme => scheme.id), platform, bounds: { allowed: ['root runtime entrypoints', 'reviewed platform desktop launcher', 'package.json', '.gitignore', ...copiedDirectories, ...publicDocuments, 'generated compatibility guides'], excluded: [...forbiddenSegments, 'docs/history', 'personal handover/verification narratives'], maximum_file_bytes: 16 * 1024 * 1024, maximum_runtime_binary_bytes:128*1024*1024, maximum_total_bytes: 256 * 1024 * 1024, actual_total_bytes: totalBytes, links_allowed: false, hash_scope: 'Every candidate file except release-manifest.json' }, files: [...files].sort(([a], [b]) => a.localeCompare(b)).map(([relative, file]) => ({ path: relative, sha256: sha256(file.bytes), bytes: file.bytes.length, mode:file.mode, generated: file.generated })) };
  const scriptVersion = await localScriptVersion({ scriptsRoot: sourceRoot, workspaceRoot: path.dirname(sourceRoot) });
  if (scriptVersion) manifest.script_version = scriptVersion;
  if (bundledRuntime) manifest.runtime = bundledRuntime;
  await fs.mkdir(destination, { recursive: true });
  for (const [relative, file] of files) {
    const target = path.join(destination, ...relative.split('/')); await fs.mkdir(path.dirname(target), { recursive: true }); await ordinaryPath(destination, target);
    await fs.writeFile(target, file.bytes, { flag: 'wx', mode:file.mode });
    if(process.platform !== 'win32')await fs.chmod(target,file.mode);
  }
  await ordinaryPath(destination, path.join(destination, 'release-manifest.json'));
  await fs.writeFile(path.join(destination, 'release-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
  return { output: destination, publication_status: 'not_published', public_url: selectedUrl, public_url_verified: false, files: manifest.files.length, manifest: path.join(destination, 'release-manifest.json'), total_bytes: totalBytes };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const options = {};
  try {
    const args = process.argv.slice(2);
    for (let at = 0; at < args.length; at += 2) {
      const key = args[at] === '--output' ? 'output' : args[at] === '--public-url' ? 'publicUrl' : args[at] === '--features' ? 'features' : args[at] === '--platform' ? 'platform' : null;
      if (!key || options[key] || !args[at + 1] || args[at + 1].startsWith('--')) throw fail('RELEASE_ARGUMENT_INVALID', 'Use --output <new-project-local-directory>, optional --public-url <release-target>, --features none|id,id and --platform win32|darwin|linux.');
      options[key] = key === 'platform' ? releasePlatform(args[at + 1]) : args[at + 1];
    }
    process.stdout.write(JSON.stringify(await preparePublicRelease(options), null, 2) + '\n');
  } catch (error) { process.stderr.write(`${error.code || 'RELEASE_PREPARATION_FAILED'}: ${error.message}\n`); process.exitCode = 1; }
}
