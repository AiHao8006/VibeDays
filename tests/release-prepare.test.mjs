import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { preparePublicRelease } from '../scripts/release-prepare.mjs';
import { recordNativeBundle } from '../scripts/verify-repository-bundle.mjs';
import { assertNativeDesktopBundle } from '../app/native-bundle-guard.mjs';
import { scriptsRoot, workspaceRoot } from '../core/common.mjs';

const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const execute = promisify(execFile);
async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'release-prepare-')), source = path.join(root, 'AIdiaryScripts');
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const write = async (relative, text = 'private fixture\n') => { const file = path.join(source, ...relative.split('/')); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, text); };
  await write('agent.mjs', "import { version } from './core/common.mjs'; export { version };\n");
  await write('cli.mjs', "import './agent.mjs';\n");
  await write('history.mjs', 'export const runHistoryCli = async () => {};\n');
  await write('scripts/plan-installation.mjs', 'export const planInstallation = () => ({read_only:true});\n');
  await write('scripts/start.ps1', "$taskCliPath = Join-Path $PSScriptRoot '../cli.mjs'\n");
  await write('core/common.mjs', "export const version = 1; const redact = /\\bgh[pousr]_[A-Za-z0-9]{36,}\\b/;\n");
  await write('schemas/summary.schema.json', '{"type":"object"}\n');
  await write('web/app.js', "import './timeline-model.js';\n"); await write('web/timeline-model.js', 'export const version = 1;\n');
  await write('web/index.html', '<script type="module" src="/app.js"></script>\n');
  await write('visual-schemes/classic/manifest.json', '{"name":{"en":"Classic","zh":"经典"}}');
  await write('visual-schemes/classic/style.css', ':root { --paper: white; }');
  await write('visual-schemes/classic/preview.webp', 'synthetic-webp');
  await write('.agents/skills/vibedays/SKILL.md', '# VibeDays\nRead references/onboarding.md and [language policy](../../../docs/USAGE.md#language-policy).\n');
  await write('.agents/skills/vibedays/scripts/diary.mjs', "import '../../../../agent.mjs';\n");
  await write('.agents/skills/vibedays/references/onboarding.md', '# Setup\nThe script repository is currently private and requires permission or an authorized local copy before bootstrap; do not claim it has a public release.\n');
  await write('.agents/skills/vibedays/references/operations.md', '# Operations\n## Skill installation\nPersonal installation narrative must be removed.\n');
  await write('.agents/skills/vibedays-history/SKILL.md', '# History reader\nRun [history.mjs](scripts/history.mjs).\n');
  await write('.agents/skills/vibedays-history/scripts/history.mjs', "import { runHistoryCli } from '../../../../history.mjs'; await runHistoryCli();\n");
  await write('.agents/skills/vibedays-history/agents/openai.yaml', 'interface:\n  display_name: "VibeDays History"\n');
  await write('LICENSE', 'MIT License\nCopyright (c) 2026 Synthetic Author\n');
  await write('PRIVACY.md', '# Privacy\n[中文](PRIVACY.zh-CN.md)\n');
  await write('PRIVACY.zh-CN.md', '# 隐私\n[English](PRIVACY.md)\n');
  await write('package.json', '{"type":"module","private":true}\n'); await write('.gitignore', '.local/\n');
  await write('docs/ONBOARDING.md', '# Setup\n\n### Script access is a prerequisite\n\n[AIdiaryScripts](https://github.com/AiHao8006/AIdiaryScripts) is currently private.\n\nPrivate prompt and personal URL.\n\n## Decisions and responsibilities\n\nUse a private personal diary.\n');
  await write('README.md', '# VibeDays\n\n[中文](README.zh-CN.md)\n\n## 1. Download and set up\nGet https://github.com/AiHao8006/AIdiaryScripts\n\n## 2. Connect a new device or agent\n\n## 3. Use your diary\n\n![Diagram](docs/assets/workflow.en.png)\n\n<!-- distribution:start -->private distribution details<!-- distribution:end -->\n');
  await write('README.zh-CN.md', '# VibeDays\n[English](README.md)\n## 1. 下载并首次配置\n## 2. 接入新设备或 Agent\n## 3. 日常使用\n<!-- distribution:start -->私有发行说明<!-- distribution:end -->\n');
  await write('AGENTS.md', '# Conventions\nRead [contributing](docs/CONTRIBUTING.md).\n');
  await write('docs/CONTRIBUTING.md', '# Contributing\nRead [architecture](ARCHITECTURE.md).\n');
  await write('docs/FRONTEND_TESTING.md', '# Frontend testing\nUse a development checkout for browser-free tests.\n');
  await write('docs/WORKSPACE_HANDOFF.md', '# VibeDays Development Handoff\nWorkspace structure and development rules. Read [integration provenance](architecture/INTEGRATION_PROVENANCE.md).\n');
  await write('docs/INSTALLATION_CHOICES.md', '# Installation location and choice UI\nChoose an external user-owned container before acquisition.\n');
  await write('docs/INITIAL_HISTORY.md', '# Initial history import\nChoose 7 days, 30 days or all through the Agent native UI before registration.\n');
  await write('docs/AGENT_START.md', '# Agent entrypoint\nRead [private configuration](PRIVATE_CONFIGURATION.md) and [setup](ONBOARDING.md).\n');
  await write('docs/LINUX_UPLOADER.md', '# Linux uploader\nRead [the upload-only procedure](ONBOARDING.md).\n');
  await write('docs/PRIVATE_CONFIGURATION.md', '# Private configuration\nKeep installation notes in ignored .local/.\n');
  await write('docs/EXTENDING.md', '# Extending\nKeep module implementation and documentation together.\n');
  await write('docs/USAGE.md', '# Usage\n## Language policy\nUse your selected language.\n');
  await write('docs/DEMO.md', '# Local demo\nFrozen demonstration content only.\n');
  await write('docs/ARCHITECTURE.md', '# Architecture\n');
  await write('docs/ARCHITECTURE.zh-CN.md', '# 中文架构\n![数据架构](architecture/data-architecture.zh-CN.svg)\n![代码架构](architecture/code-architecture.zh-CN.svg)\n');
  for (const name of ['data-architecture.zh-CN', 'code-architecture.zh-CN']) await write(`docs/architecture/${name}.svg`, '<svg xmlns="http://www.w3.org/2000/svg"><title>架构</title></svg>\n');
  await write('docs/architecture/FRONTEND.md', '# Frontend architecture\n');
  await write('docs/architecture/DATA_FLOW.md', '# Processing and data flow\n');
  await write('docs/architecture/INTEGRATION_PROVENANCE.md', '# Integrated project identity and detail sources\n');
  await write('docs/USER_MESSAGE_COUNTS.md', '# Message counts\n');
  await write('docs/MAC_RECORDS_V2_HANDOFF.md', '# Mac build handoff\nCurrent native source must be rebuilt and verified.\n');
  await write('docs/assets/workflow.en.png', 'synthetic-image-bytes');
  for (const directory of ['app', 'agents', 'processing', 'features', 'shared', 'scripts', 'desktop/assets']) await fs.mkdir(path.join(source, directory), { recursive: true });
  await write('AGENT_HANDOVER.md', 'Old personal live acceptance must not be copied.\n');
  for (const file of ['.local/auth.json', '.runtime/snapshot.json', '.git/config', 'tests/private.test.mjs', 'fixtures/source-packet.json', 'examples/private.md', 'diary/personal.json', 'sessions/session.jsonl', 'VERIFICATION.md']) await write(file);
  return { root, source, output: path.join(root, 'candidate'), roots: { workspaceRoot: root, scriptsRoot: source }, write };
}

test('clean runtime preparation excludes private trees, replaces personal guides and records review hashes', async t => {
  const f = await fixture(t), result = await preparePublicRelease({ output: f.output, publicUrl: 'https://github.com/example/AIdiary.git' }, f.roots);
  assert.equal(result.publication_status, 'not_published'); assert.equal(result.public_url, 'https://github.com/example/AIdiary'); assert.equal(result.public_url_verified, false);
  const manifest = JSON.parse(await fs.readFile(result.manifest, 'utf8'));
  assert.equal(manifest.files.length, result.files); assert.equal(manifest.bounds.links_allowed, false);
  for (const file of manifest.files) {
    assert.equal(file.sha256, sha256(await fs.readFile(path.join(f.output, file.path))));
    assert.equal(/(?:^|\/)(?:\.local|\.runtime|\.git|tests|fixtures|examples|diary|sessions)(?:\/|$)/.test(file.path), false);
  }
  assert.equal(manifest.files.some(file => /^\.agents\/skills\/aidiary(?:-history)?\//.test(file.path)), false);
  const docs = await Promise.all(['README.md', 'docs/ONBOARDING.md', 'AGENTS.md', '.agents/skills/vibedays/references/operations.md', '.agents/skills/vibedays/references/onboarding.md'].map(file => fs.readFile(path.join(f.output, file), 'utf8')));
  assert.equal(docs.join('').includes('AiHao8006'), false); assert.equal(docs.join('').includes('codex-deadbeef'), false);
  assert.equal(docs.join('').includes('Personal installation narrative'), false); assert.equal(docs.join('').includes('Old personal live acceptance'), false);
  assert.match(docs[0], /https:\/\/github\.com\/example\/AIdiary/); assert.match(docs[1], /publication/);
  assert.match(docs[1], /> Help me set up VibeDays\./);
  assert.doesNotMatch(docs[1], /\p{Script=Han}/u);
  assert.equal(await fs.stat(path.join(f.output, 'tests')).catch(() => null), null);
  assert.equal(await fs.readFile(path.join(f.output, 'LICENSE'), 'utf8'), await fs.readFile(path.join(f.source, 'LICENSE'), 'utf8'));
  for (const name of ['PRIVACY.md', 'PRIVACY.zh-CN.md']) assert.equal(await fs.readFile(path.join(f.output, name), 'utf8'), await fs.readFile(path.join(f.source, name), 'utf8'));
  assert.match(await fs.readFile(path.join(f.source, 'README.md'), 'utf8'), /private distribution details/);
});

test('generated first-acquisition guidance chooses an external location through the available choice UI', async t => {
  const f = await fixture(t);
  await preparePublicRelease({ output: f.output, publicUrl: 'https://github.com/example/VibeDays' }, f.roots);
  const guide = await fs.readFile(path.join(f.output, 'docs/ONBOARDING.md'), 'utf8');
  assert.match(guide, /Before first acquisition.*INSTALLATION_CHOICES\.md/);
  assert.match(guide, /must never install VibeDays into that project or use its current directory as the default/);
  assert.match(guide, /Windows user application data\/VibeDays.*macOS ~\/Applications\/VibeDays.*Linux ~\/VibeDays/);
  assert.match(guide, /Reuse a verified existing installation for later endpoints/);
  assert.match(guide, /helper and a bundled runtime are not prerequisites.*before cloning/);
  assert.match(guide, /A preselection, missing answer or timeout is never consent/);
  assert.match(guide, /built-in custom\/Other control rather than duplicating it/);
  assert.match(guide, /no supported choice tool is available in the current mode.*compact numbered choices/);
  assert.match(guide, /Wait for the submitted selection before mkdir, cloning, tool downloads or configuration/);
  assert.match(guide, /Submitting a location choice authorizes installing there; do not ask for a second confirmation/);
  await fs.access(path.join(f.output, 'scripts/plan-installation.mjs'));
  await fs.access(path.join(f.output, 'docs/INSTALLATION_CHOICES.md'));
});

test('public targets replace default and legacy script links before hashes are recorded', async t => {
  for (const sourceUrl of ['https://github.com/AiHao8006/VibeDays', 'https://github.com/AiHao8006/AIdiaryScripts.git', 'https://github.com/AiHao8006-AIdiary/AIdiaryScripts']) {
    const f = await fixture(t);
    const readme = await fs.readFile(path.join(f.source, 'README.md'), 'utf8');
    await f.write('README.md', readme.replace('https://github.com/AiHao8006/AIdiaryScripts', sourceUrl));
    const result = await preparePublicRelease({ output: f.output, publicUrl: 'https://github.com/example/VibeDays' }, f.roots);
    const manifest = JSON.parse(await fs.readFile(result.manifest, 'utf8'));
    const content = await fs.readFile(path.join(result.output, 'README.md'));
    assert.match(content.toString(), /https:\/\/github\.com\/example\/VibeDays/);
    assert.doesNotMatch(content.toString(), /AiHao8006/);
    assert.equal(manifest.files.find(file => file.path === 'README.md').sha256, sha256(content));
    assert.equal(await fs.stat(path.join(result.output, 'AGENT_HANDOVER.md')).catch(() => null), null);
  }
});

test('generated onboarding routes platform and endpoint roles without per-source processors', async t => {
  const f = await fixture(t);
  await preparePublicRelease({ output: f.output, publicUrl: 'https://github.com/example/VibeDays' }, f.roots);
  const guide = await fs.readFile(path.join(f.output, 'docs/ONBOARDING.md'), 'utf8');
  assert.match(guide, /Read docs\/AGENT_START\.md, docs\/ONBOARDING\.md/);
  assert.match(guide, /Follow my requested local endpoint roles/);
  assert.match(guide, /preserve established decisions without asking again/);
  const roles = guide.slice(guide.indexOf('**Platform and roles:**'), guide.indexOf('**Main entry (Windows/macOS):**'));
  assert.match(roles, /Linux\/WSL setup supports only upload-only operation/);
  assert.match(roles, /On Windows\/macOS, ask the missing installation role: upload only \(default\), or organize the diary/);
  assert.match(roles, /Separately ask organizers whether to upload the selected local endpoint/);
  assert.match(roles, /Different platforms\/accounts on one host may mix these roles/);
  assert.match(roles, /one installation-level main profile, not per-endpoint processors or invented `role` fields/);
  const central = guide.slice(guide.indexOf('**Main entry (Windows/macOS):**'), guide.indexOf('**Upload-only endpoint:**'));
  assert.match(central, /`setup create`.*`setup join`/);
  assert.match(central, /Initialize the remote v2 protocol before verifying uploads/);
  assert.match(central, /selected central processor/);
  assert.match(central, /Codex or API.*--backend none/);
  assert.match(central, /processing --api-init.*private credential file.*processing --api-test/);
  assert.match(central, /--upload-local yes\|no; only yes requires --history 7d\|30d\|all/);
  assert.match(central, /private GitHub repository creation\/sign-in when missing/);
  const uploader = guide.slice(guide.indexOf('**Upload-only endpoint:**'), guide.indexOf('**Linux/WSL background upload:**'));
  assert.match(uploader, /`collector status`.*`collector configure`.*`enabled: true`.*`collector once`/);
  assert.match(uploader, /Every Windows\/macOS installation, including pure upload, uses the native tray owner/);
  assert.match(uploader, /No icon means no upload or integration/);
  assert.doesNotMatch(uploader, /Only a pure uploader installation uses/);
  assert.match(uploader, /`collector watch`.*does not install a persistent service/);
  assert.match(uploader, /Do not run main `setup create\/join\/resume`, clone the full data repository, configure a model or require a first diary integration/);
  assert.match(uploader, /An agent is needed for setup or recovery, not routine upload/);
  const linux = guide.slice(guide.indexOf('**Linux/WSL background upload:**'), guide.indexOf('**Cross-agent setup:**'));
  assert.match(linux, /`nohup`-style detachment.*user to execute.*Agent must never execute the persistent launch/);
  assert.match(linux, /awaiting user start/);
  assert.match(linux, /Verify PID, start time and full command.*provide the restart command/);
  assert.match(linux, /does not establish reboot autostart/);
  assert.match(linux, /\[the ordinary-user Linux runbook\]\(LINUX_UPLOADER\.md\)/);
  const crossAgent = guide.slice(guide.indexOf('**Cross-agent setup:**'), guide.indexOf('Fresh endpoints use'));
  assert.match(crossAgent, /Codex or Claude Code can guide Claude Code upload-only/);
  assert.match(crossAgent, /`collector configure`.*explicitly selected, verified native root/);
  assert.match(crossAgent, /opening that Agent's own conversation is optional/);
  assert.match(crossAgent, /Reuse one scripts installation, device identity and uploader lease/);
  assert.match(crossAgent, /do not create another data clone or per-source model/);
  assert.match(guide, /Fresh endpoints use the user’s submitted initial-history choice: last 7 days.*last 30 days.*all available local records/);
  assert.match(guide, /no submitted answer means no silent registration-time fallback/);
  assert.match(guide, /collector import-history --source <endpoint-id> --history 7d\|30d\|all/);
  assert.match(guide, /preserving its original baseline, identity, accepted chain, known messages and pending queue/);
  assert.match(guide, /INITIAL_HISTORY\.md/);
  assert.match(guide, /no new eligible input is a valid configured state/);
  assert.doesNotMatch(guide, /executable model and history-scope choices|complete and verify the first real organization/);
});

test('browser tray artwork ships in a core-only runtime candidate', async t => {
  const f = await fixture(t);
  for (const variant of ['light', 'dark']) await f.write(`desktop/assets/tray-${variant}.svg`, `<svg xmlns="http://www.w3.org/2000/svg"><title>${variant}</title></svg>`);
  const result = await preparePublicRelease({ output: f.output, features: 'none' }, f.roots);
  const manifest = JSON.parse(await fs.readFile(result.manifest, 'utf8'));
  for (const variant of ['light', 'dark']) {
    const relative = `desktop/assets/tray-${variant}.svg`;
    assert.ok(manifest.files.some(file => file.path === relative));
    assert.deepEqual(await fs.readFile(path.join(f.output, relative)), await fs.readFile(path.join(f.source, relative)));
  }
});

test('visual scheme modules ship their static resources independently of feature selection', async t => {
  const f = await fixture(t);
  for (const id of ['classic', 'sample-visual']) {
    await f.write(`visual-schemes/${id}/manifest.json`, JSON.stringify({ name: { en: id, zh: '示例' } }));
    await f.write(`visual-schemes/${id}/style.css`, ':root { --paper: white; }');
    await f.write(`visual-schemes/${id}/preview.webp`, 'synthetic-webp');
    await f.write(`visual-schemes/${id}/tests/style.test.mjs`, 'synthetic tests');
    await f.write(`visual-schemes/${id}/history/acceptance.md`, 'synthetic review history');
  }
  const result = await preparePublicRelease({ output: f.output, features: 'none' }, f.roots);
  const manifest = JSON.parse(await fs.readFile(result.manifest, 'utf8'));
  assert.deepEqual(manifest.visual_schemes, ['classic', 'sample-visual']);
  assert.deepEqual(manifest.files.filter(file => file.path.startsWith('visual-schemes/')).map(file => file.path), ['classic', 'sample-visual'].flatMap(id => ['manifest.json', 'preview.webp', 'style.css'].map(file => `visual-schemes/${id}/${file}`)));
  await f.write('visual-schemes/incomplete/manifest.json', '{"name":{"en":"Incomplete","zh":"缺失资源"}}');
  await assert.rejects(preparePublicRelease({ output: path.join(f.root, 'incomplete-candidate') }, f.roots), { code: 'VISUAL_SCHEME_MODULE_INVALID' });
  await fs.rename(path.join(f.source, 'visual-schemes'), path.join(f.root, 'missing-scheme-root'));
  await assert.rejects(preparePublicRelease({ output: path.join(f.root, 'missing-classic-candidate') }, f.roots), { code: 'VISUAL_SCHEME_MODULE_INVALID' });
});

test('agent-owned onboarding documents and prompt resources survive the runtime document closure', async t => {
  const f = await fixture(t);
  await f.write('agents/probe/index.mjs', 'export default { id: "probe", contractVersion: 1 };\n');
  await f.write('agents/probe/README.md', '# Probe adapter\nRead [collection](guides/COLLECTION.md).\n');
  await f.write('agents/probe/guides/COLLECTION.md', '# Collection\nUse [the private prompt](../prompts/collection.txt) and [shape](../schemas/export.json).\n');
  await f.write('agents/probe/prompts/collection.txt', 'Synthetic collector instructions.\n');
  await f.write('agents/probe/schemas/export.json', '{"type":"object"}\n');
  await f.write('agents/probe/tests/probe.test.mjs', 'Synthetic test excluded from runtime.\n');
  await f.write('agents/probe/history/VERIFICATION.md', 'Synthetic historical evidence excluded from runtime.\n');
  await f.write('.local/INSTALLATION.md', 'Private installation handoff must never ship.\n');
  const result = await preparePublicRelease({ output: f.output }, f.roots);
  const manifest = JSON.parse(await fs.readFile(result.manifest, 'utf8'));
  const names = new Set(manifest.files.map(file => file.path));
  for (const file of ['agents/probe/guides/COLLECTION.md', 'agents/probe/prompts/collection.txt', 'agents/probe/schemas/export.json', 'docs/AGENT_START.md', 'docs/PRIVATE_CONFIGURATION.md', 'docs/EXTENDING.md']) {
    assert.ok(names.has(file), file);
    assert.equal(await fs.readFile(path.join(result.output, file), 'utf8'), await fs.readFile(path.join(f.source, file), 'utf8'));
  }
  for (const file of ['agents/probe/tests/probe.test.mjs', 'agents/probe/history/VERIFICATION.md', '.local/INSTALLATION.md']) assert.equal(names.has(file), false, file);
  await f.write('agents/probe/notes.json', '{"private":"Synthetic local working notes must not become runtime resources"}\n');
  await assert.rejects(preparePublicRelease({ output: path.join(f.root, 'unreviewed-candidate') }, f.roots), { code: 'RELEASE_SOURCE_EXTENSION' });
});

test('a current private organization link outside a distribution guide blocks preparation', async t => {
  const f = await fixture(t);
  await f.write('core/private-link.mjs', 'export const privateRepository = "https://github.com/AiHao8006-AIdiary/AIdiaryScripts";\n');
  await assert.rejects(preparePublicRelease({ output: f.output }, f.roots), { code: 'RELEASE_PRIVATE_IDENTITY' });
  assert.equal(await fs.stat(f.output).catch(() => null), null);
});

test('runtime guides reuse bilingual README paths, assets and the clean shared usage policy', async t => {
  const f = await fixture(t);
  await f.write('docs/history/VERIFICATION.md', 'Personal installation history must not be copied.\n');
  await preparePublicRelease({ output: f.output }, f.roots);
  const skill = await fs.readFile(path.join(f.output, '.agents/skills/vibedays/SKILL.md'), 'utf8');
  assert.match(skill, /docs\/USAGE\.md#language-policy/);
  assert.match(await fs.readFile(path.join(f.output, 'docs/USAGE.md'), 'utf8'), /## Language policy/);
  assert.equal(await fs.stat(path.join(f.output, 'docs/history')).catch(() => null), null);
  for (const file of ['README.md', 'README.zh-CN.md']) {
    const content = await fs.readFile(path.join(f.output, file), 'utf8');
    for (const number of [1, 2, 3]) assert.match(content, new RegExp('## ' + number + '\\. '));
    assert.doesNotMatch(content, /private distribution details|私有发行说明/);
  }
  assert.equal(await fs.readFile(path.join(f.output, 'docs/assets/workflow.en.png'), 'utf8'), 'synthetic-image-bytes');
});

test('an unknown public URL remains an explicit unpublished placeholder', async t => {
  const f = await fixture(t), result = await preparePublicRelease({ output: f.output }, f.roots);
  assert.equal(result.public_url, null); assert.equal(result.public_url_verified, false);
  for (const file of ['README.md', 'docs/ONBOARDING.md']) assert.match(await fs.readFile(path.join(f.output, file), 'utf8'), /PUBLIC_VIBEDAYS_SCRIPTS_URL_PENDING_PUBLICATION/);
  assert.match(await fs.readFile(path.join(f.output, '.agents/skills/vibedays/references/onboarding.md'), 'utf8'), /pending publication/);
  const onboarding = await fs.readFile(path.join(f.output, 'docs/ONBOARDING.md'), 'utf8');
  assert.match(onboarding, /First use the already supplied complete local installation or verified archive/);
  assert.match(onboarding, /a missing public URL does not block that installation/);
  assert.match(onboarding, /Only when scripts still need acquisition, verify the release URL or report the missing accessible distribution/);
  assert.doesNotMatch(onboarding, /First confirm that the URL is accessible/);
});

test('unsupported release platforms fail in the API and CLI before creating an output', async t => {
  const f = await fixture(t);
  for (const platform of ['freebsd', 'Linux', '', null]) await assert.rejects(preparePublicRelease({ output: f.output, platform }, f.roots), { code: 'RELEASE_PLATFORM_INVALID' });
  await assert.rejects(execute(process.execPath, ['scripts/release-prepare.mjs', '--output', f.output, '--platform', 'freebsd'], { cwd: scriptsRoot, windowsHide: true, timeout: 30000 }), error => error.code === 1 && /RELEASE_PLATFORM_INVALID/.test(error.stderr));
  await assert.rejects(execute(process.execPath, ['scripts/release-prepare.mjs', '--output', f.output, '--platform', 'linux', '--platform', 'win32'], { cwd: scriptsRoot, windowsHide: true, timeout: 30000 }), error => error.code === 1 && /RELEASE_ARGUMENT_INVALID/.test(error.stderr));
  assert.equal(await fs.stat(f.output).catch(() => null), null);
});

test('existing nonempty output is preserved and invalid/outside targets cannot be prepared', async t => {
  const f = await fixture(t); await fs.mkdir(f.output); await fs.writeFile(path.join(f.output, 'keep.txt'), 'preserve');
  await assert.rejects(preparePublicRelease({ output: f.output }, f.roots), { code: 'RELEASE_OUTPUT_NOT_EMPTY' });
  assert.equal(await fs.readFile(path.join(f.output, 'keep.txt'), 'utf8'), 'preserve');
  for (const output of [f.root, f.source, path.join(f.source, 'core', 'candidate')]) await assert.rejects(preparePublicRelease({ output }, f.roots), { code: 'RELEASE_OUTPUT_INVALID' });
  await assert.rejects(preparePublicRelease({ output: path.join(f.root, '..', 'outside-candidate') }, f.roots), { code: 'RELEASE_PATH_OUTSIDE_WORKSPACE' });
  for (const publicUrl of ['http://github.com/example/AIdiary', 'https://token@github.com/example/AIdiary', 'https://github.com/example/AIdiary?token=fixture', 'https://github.com/example/AIdiary#private', 'https://example.com/diary']) {
    await assert.rejects(preparePublicRelease({ output: path.join(f.root, 'invalid-url'), publicUrl }, f.roots), { code: 'RELEASE_PUBLIC_URL_INVALID' });
  }
});

test('links in copied source and output parents are rejected before candidate files are written', async t => {
  const f = await fixture(t), other = path.join(f.root, 'other'); await fs.mkdir(other);
  await fs.symlink(other, path.join(f.source, 'core', 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(preparePublicRelease({ output: f.output }, f.roots), { code: 'RELEASE_PATH_LINK' });
  assert.equal(await fs.stat(f.output).catch(() => null), null);
  await fs.symlink(other, path.join(f.root, 'linked-output'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(preparePublicRelease({ output: path.join(f.root, 'linked-output', 'candidate') }, f.roots), { code: 'RELEASE_PATH_LINK' });
});

test('auth/raw dump names and token-like literals fail closed without treating source regexes as tokens', async t => {
  const f = await fixture(t);
  await f.write('core/auth.json', '{"tokens":"fixture"}');
  await assert.rejects(preparePublicRelease({ output: f.output }, f.roots), { code: 'RELEASE_PRIVATE_FILE' });
  await fs.rm(path.join(f.source, 'core', 'auth.json'));
  await f.write('core/raw-transcript.mjs', 'export const text = "synthetic dump";');
  await assert.rejects(preparePublicRelease({ output: f.output }, f.roots), { code: 'RELEASE_PRIVATE_FILE' });
  await fs.rm(path.join(f.source, 'core', 'raw-transcript.mjs'));
  await f.write('core/leaked.mjs', `export const syntheticTestToken = "ghp_${'A'.repeat(36)}";`);
  await assert.rejects(preparePublicRelease({ output: f.output }, f.roots), { code: 'RELEASE_SECRET_DETECTED' });
  assert.equal(await fs.stat(f.output).catch(() => null), null);
  await fs.rm(path.join(f.source, 'core', 'leaked.mjs'));
  await preparePublicRelease({ output: f.output }, f.roots);
  assert.match(await fs.readFile(path.join(f.output, 'core', 'common.mjs'), 'utf8'), /redact/);
});

test('a missing runtime import blocks preparation before output creation', async t => {
  const f = await fixture(t); await f.write('core/incomplete.mjs', "import './missing.mjs';\n");
  await assert.rejects(preparePublicRelease({ output: f.output }, f.roots), { code: 'RELEASE_IMPORT_MISSING' });
  assert.equal(await fs.stat(f.output).catch(() => null), null);
});

test('new agent, provider and feature directories include runtime files but omit their tests and fixtures', async t => {
  const f = await fixture(t);
  for (const module of ['agents/new-agent', 'features/notes', 'processing/backends/new-provider']) {
    await f.write(`${module}/index.mjs`, "export default { id: 'installed', contractVersion: 1, distribution: { defaultIncluded: true } };\n");
    await f.write(`${module}/tests/private.test.mjs`, `throw new Error('ghp_${'A'.repeat(36)}');\n`);
    await f.write(`${module}/fixtures/raw-history.json`, '{"private":"fixture"}');
  }
  await f.write('features/notes/web/index.js', 'export const mount = () => {};\n');
  await f.write('processing/index.mjs', "const root = new URL('./backends/', import.meta.url); export { root };\n");
  await f.write('features/notes/web/style.css', '.notes { display: block; }\n');
  await f.write('agents/new-agent/schemas/records.schema.json', '{"type":"object"}\n');
  const result = await preparePublicRelease({ output: f.output }, f.roots);
  const manifest = JSON.parse(await fs.readFile(result.manifest, 'utf8')), names = new Set(manifest.files.map(file => file.path));
  for (const file of ['agents/new-agent/index.mjs', 'agents/new-agent/schemas/records.schema.json', 'processing/backends/new-provider/index.mjs', 'features/notes/index.mjs', 'features/notes/web/index.js', 'features/notes/web/style.css']) assert.ok(names.has(file), file);
  assert.equal([...names].some(file => /\/(?:tests|fixtures)\//.test(file)), false);
});

test('feature selection excludes private modules by default and preserves feature-owned runtime documents', async t => {
  const f = await fixture(t);
  await f.write('features/public/index.mjs', "export default { id: 'public', contractVersion: 1, distribution: { defaultIncluded: true }, documentation: new URL('./README.md', import.meta.url) };\n");
  await f.write('features/public/README.md', '# Public feature\n[Prompt](prompts/review.md)\n');
  await f.write('features/public/prompts/review.md', 'Evidence-only review prompt.\n');
  await f.write('features/public/schemas/private.schema.json', '{"type":"object"}\n');
  await f.write('features/public/history/acceptance.md', `Never distribute private history ghp_${'A'.repeat(36)}\n`);
  await f.write('features/private/index.mjs', "export default { id: 'private', contractVersion: 1 };\n");
  await f.write('features/private/README.md', '# Personal extension\n');
  const names = async options => {
    const result = await preparePublicRelease(options, f.roots);
    return JSON.parse(await fs.readFile(result.manifest, 'utf8')).files.map(file => file.path);
  };
  const normal = await names({ output: f.output });
  assert.ok(normal.includes('features/public/prompts/review.md')); assert.ok(normal.includes('features/public/schemas/private.schema.json'));
  assert.equal(normal.some(file => file.startsWith('features/private/') || file.includes('/history/')), false);
  const core = await names({ output: path.join(f.root, 'core-only'), features: 'none' });
  assert.equal(core.some(file => file.startsWith('features/')), false);
  const selected = await names({ output: path.join(f.root, 'private-only'), features: 'private' });
  assert.ok(selected.includes('features/private/index.mjs')); assert.equal(selected.some(file => file.startsWith('features/public/')), false);
  await assert.rejects(preparePublicRelease({ output: path.join(f.root, 'missing'), features: 'missing' }, f.roots), { code: 'RELEASE_FEATURE_UNKNOWN' });
  await assert.rejects(preparePublicRelease({ output: path.join(f.root, 'invalid'), features: 'none,public' }, f.roots), { code: 'RELEASE_FEATURE_UNKNOWN' });
});

test('real core-only runtime retains document and import closure', async t => {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'release-core-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const result = await preparePublicRelease({ output: path.join(root, 'candidate'), features: 'none' }, { scriptsRoot, workspaceRoot });
  const manifest = JSON.parse(await fs.readFile(result.manifest, 'utf8'));
  assert.equal(manifest.files.some(file => file.path.startsWith('features/')), false);
  assert.ok(manifest.files.some(file => file.path === '.agents/skills/vibedays/SKILL.md'));
  for (const file of ['history.mjs', '.agents/skills/vibedays-history/SKILL.md', '.agents/skills/vibedays-history/scripts/history.mjs', '.agents/skills/vibedays-history/agents/openai.yaml']) assert.ok(manifest.files.some(item => item.path === file), file);
  const options = { cwd: result.output, windowsHide: true, timeout: 30000, maxBuffer: 1024 * 1024 };
  const historyHelp = (await execute(process.execPath, ['history.mjs', '--help'], options)).stdout;
  assert.equal((await execute(process.execPath, ['.agents/skills/vibedays-history/scripts/history.mjs', '--help'], options)).stdout, historyHelp);
  assert.ok(historyHelp.trim());
  for (const entry of ['history.mjs', '.agents/skills/vibedays-history/scripts/history.mjs']) await assert.rejects(execute(process.execPath, [entry, '--unknown'], options), error => error.code === 1 && Boolean(error.stderr.trim()));
  await assert.rejects(fs.access(path.join(result.output, '.local')), { code: 'ENOENT' });
  const extensions = JSON.parse((await execute(process.execPath, ['agent.mjs', 'extensions'], options)).stdout);
  assert.deepEqual(extensions.extensions, []);
  const menu = JSON.parse((await execute(process.execPath, ['agent.mjs', 'menu'], options)).stdout);
  assert.deepEqual(menu.capabilities.slice(0, 7).map(row => row.number), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(menu.capabilities.slice(7).map(row => row.action), ['chatgpt-sync', 'skill-behavior', 'update-scripts', 'visual-scheme', 'service']);
  const visualSchemes = JSON.parse((await execute(process.execPath, ['agent.mjs', 'visual-scheme'], options)).stdout);
  assert.deepEqual(visualSchemes.schemes.map(scheme => scheme.id), manifest.visual_schemes);
  assert.equal(visualSchemes.selected, 'classic');
  assert.equal(visualSchemes.writable, false);
  const first = JSON.parse((await execute(process.execPath, ['agent.mjs', 'start', '--kind', 'codex', '--no-open'], options)).stdout);
  assert.equal(first.state, 'onboarding_required');
});

test('a real Linux CLI candidate keeps its runbook and supports read-only uploader inspection without desktop runtimes', async t => {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'release-linux-'));
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(parent));
    await fs.rm(root, { recursive: true, force: true });
  });
  const candidate = path.join(root, 'candidate'), fakeHome = path.join(root, 'empty-home'); await fs.mkdir(fakeHome);
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(?:path|gh_token|github_token|openai_api_key|xai_api_key)$/i.test(key) || /^GIT_/.test(key)) delete env[key];
  Object.assign(env, { HOME: fakeHome, USERPROFILE: fakeHome, CODEX_HOME: path.join(fakeHome, '.codex'), GH_CONFIG_DIR: path.join(fakeHome, 'gh'), XDG_CONFIG_HOME: path.join(fakeHome, 'config'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(fakeHome, 'gitconfig'), PATH: '', TMPDIR: root, TMP: root, TEMP: root });
  const options = { cwd: scriptsRoot, env, windowsHide: true, timeout: 30000, maxBuffer: 1024 * 1024 };
  const result = JSON.parse((await execute(process.execPath, ['scripts/release-prepare.mjs', '--output', candidate, '--features', 'none', '--platform', 'linux'], options)).stdout);
  const manifest = JSON.parse(await fs.readFile(result.manifest, 'utf8'));
  assert.equal(manifest.platform, 'linux'); assert.equal(manifest.runtime, undefined);
  assert.equal(manifest.files.some(file => /^(?:VibeDays\.exe$|VibeDays\.app\/|runtime\/|desktop\/(?!assets\/))/.test(file.path)), false);
  for (const variant of ['light', 'dark']) assert.ok(manifest.files.some(file => file.path === `desktop/assets/tray-${variant}.svg`));
  assert.equal(manifest.files.some(file => file.path.startsWith('features/')), false);
  for (const relative of ['docs/LINUX_UPLOADER.md', 'docs/INSTALLATION_CHOICES.md', 'scripts/linux.sh', 'scripts/plan-installation.mjs', '.agents/skills/vibedays/SKILL.md', 'agents/codex/README.md']) {
    const file = manifest.files.find(file => file.path === relative); assert.ok(file, relative);
    assert.equal(file.sha256, sha256(await fs.readFile(path.join(candidate, relative))));
  }
  assert.equal(await fs.readFile(path.join(candidate, 'docs/LINUX_UPLOADER.md'), 'utf8'), await fs.readFile(path.join(scriptsRoot, 'docs/LINUX_UPLOADER.md'), 'utf8'));
  const childOptions = { ...options, cwd: candidate };
  const collector = JSON.parse((await execute(process.execPath, ['agent.mjs', 'collector', 'status'], childOptions)).stdout);
  assert.equal(collector.state, 'disabled'); assert.equal(collector.model_called, false); assert.deepEqual(collector.endpoints, []);
  const inspection = JSON.parse((await execute(process.execPath, ['agent.mjs', 'setup', 'inspect', '--kind', 'codex'], childOptions)).stdout);
  assert.equal(inspection.state, 'not_configured'); assert.equal(inspection.source_id, null);
  assert.equal(inspection.collector_only.requires_model, false); assert.equal(inspection.collector_only.requires_clone, false);
  for (const directory of [path.join(candidate, '.local'), path.join(root, 'AIdiaryData'), path.join(root, 'VibeDaysData')]) assert.equal(await fs.stat(directory).catch(() => null), null, directory);
  assert.deepEqual(await fs.readdir(fakeHome), []);
});

test('missing installed module entries, user-document targets and wrapper targets block a candidate', async t => {
  for (const [file, content, code] of [
    ['agents/missing/collector.mjs', 'export const collect = () => {};', 'RELEASE_MODULE_ENTRY_MISSING'],
    ['docs/USAGE.md', '# Usage\n[Missing](missing.md)\n', 'RELEASE_DOCUMENT_MISSING'],
    ['scripts/start.ps1', "$target = Join-Path $PSScriptRoot '../agents/missing/start.ps1'\n", 'RELEASE_ENTRYPOINT_MISSING'],
    ['README.md', '# Unreviewed README layout\n', 'RELEASE_README_LAYOUT'],
  ]) {
    const f = await fixture(t); await f.write(file, content);
    await assert.rejects(preparePublicRelease({ output: f.output }, f.roots), { code });
    assert.equal(await fs.stat(f.output).catch(() => null), null);
  }
});

test('a missing README image is rejected rather than shipped as a broken guide', async t => {
  const f = await fixture(t); await fs.rm(path.join(f.source, 'docs/assets/workflow.en.png'));
  await assert.rejects(preparePublicRelease({ output: f.output }, f.roots), { code: 'RELEASE_DOCUMENT_MISSING' });
  assert.equal(await fs.stat(f.output).catch(() => null), null);
});

test('root retains stable entrypoints and discovery notices while detailed guides stay under docs', async () => {
  const notices = ['AGENTS.md', 'CHANGELOG.md', 'CONTRIBUTORS.md', 'PRIVACY.md', 'PRIVACY.zh-CN.md', 'README.md', 'README.zh-CN.md', 'SECURITY.md', 'THIRD_PARTY_NOTICES.md'];
  const rootMarkdown = (await fs.readdir(scriptsRoot)).filter(name => name.endsWith('.md')).sort();
  assert.deepEqual(rootMarkdown, [...notices].sort());
  for (const name of ['agent.mjs', 'cli.mjs', 'history.mjs', 'LICENSE', 'package.json']) await fs.access(path.join(scriptsRoot, name));
  for (const name of ['ONBOARDING.md', 'CONTRIBUTING.md', 'ARCHITECTURE.md', 'EXTENDING.md', 'WORKSPACE_HANDOFF.md']) await fs.access(path.join(scriptsRoot, 'docs', name));
});

test('the real runtime candidate retains every relative module import and all entrypoints', async t => {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'release-runtime-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const result = await preparePublicRelease({ output: path.join(root, 'candidate') }, { scriptsRoot, workspaceRoot });
  const manifest = JSON.parse(await fs.readFile(result.manifest, 'utf8')), names = new Set(manifest.files.map(file => file.path));
  const englishReadme = await fs.readFile(path.join(result.output, 'README.md'), 'utf8');
  const chineseReadme = await fs.readFile(path.join(result.output, 'README.zh-CN.md'), 'utf8');
  assert.match(englishReadme, /Codex or Claude Code can both help you add Claude Code/);
  assert.match(englishReadme, /whether to upload locally/);
  assert.match(chineseReadme, /Codex 或 Claude Code.*Claude Code/);
  assert.match(chineseReadme, /是否上传本端/);
  assert.equal(names.has('features/companion/web/character.png'), false, 'the legacy URL does not require a duplicate sprite file');
  assert.ok(names.has('features/companion/characters/gpt/character.png'), 'the canonical GPT sprite ships with the feature');
  for (const entry of ['docs/ARCHITECTURE.zh-CN.md', 'docs/architecture/data-architecture.zh-CN.svg', 'docs/architecture/code-architecture.zh-CN.svg', 'processing/registry.mjs', 'processing/model-common.mjs', 'processing/session-api-runtime.mjs', 'shared/local-files.mjs', 'shared/repository-identity.mjs', 'core/collector-path.mjs', 'agents/cursor/checkpoint.mjs']) assert.ok(names.has(entry), entry);
  for (const entry of ['agent.mjs', 'cli.mjs', 'history.mjs', 'scripts/skill-setup.mjs', 'scripts/release-prepare.mjs', 'scripts/start.ps1', 'scripts/cursor.ps1', 'scripts/linux.sh', 'scripts/open-diary.cmd', 'scripts/open-cursor-diary.cmd', 'scripts/open-demo.cmd', 'scripts/打开日记.cmd', 'scripts/打开Cursor日记.cmd', 'scripts/打开演示.cmd', '.agents/skills/vibedays/scripts/diary.mjs', '.agents/skills/vibedays-history/SKILL.md', '.agents/skills/vibedays-history/scripts/history.mjs', '.agents/skills/vibedays-history/agents/openai.yaml']) assert.ok(names.has(entry), entry);
  for (const entry of ['LICENSE', 'PRIVACY.md', 'PRIVACY.zh-CN.md', 'README.zh-CN.md', 'docs/CONTRIBUTING.md', 'docs/USAGE.md', 'docs/ARCHITECTURE.md', 'docs/architecture/INTEGRATION_PROVENANCE.md', 'shared/paths.mjs', 'core/extensions.mjs', 'agents/codex/index.mjs', 'agents/cursor/index.mjs', 'agents/imported/index.mjs', 'processing/index.mjs', 'processing/backends/codex-cli/index.mjs', 'docs/assets/all-projects.zh-CN.png', 'scripts/release-update.mjs', 'app/release-update.mjs']) assert.ok(names.has(entry), entry);
  for (const file of manifest.files.filter(item => /\.(?:mjs|js)$/.test(item.path))) {
    const content = await fs.readFile(path.join(result.output, file.path), 'utf8');
    for (const match of content.matchAll(/(?:\bfrom\s*|\bimport\s*|\bimport\s*\()(['"])(\.[^'"\r\n]+)\1/g)) {
      const relative = path.posix.normalize(path.posix.join(path.posix.dirname(file.path), match[2]));
      assert.ok(names.has(relative), `${file.path} needs ${relative}`);
    }
  }
  for (const entry of [...names].filter(file => /^features\/[^/]+\/index\.mjs$/.test(file))) {
    const descriptor = (await import(pathToFileURL(path.join(result.output, entry)).href)).default;
    const catalogue = typeof descriptor.assets === 'function' ? await descriptor.assets({ scriptsRoot: result.output }) : descriptor.assets || [];
    const assets = new Set(catalogue.map(asset => asset.path));
    for (const asset of catalogue) {
      const relative = path.relative(result.output, fileURLToPath(asset.file)).replaceAll('\\', '/');
      assert.ok(names.has(relative), `${entry} needs ${relative}`);
    }
    if (descriptor.browser) {
      assert.ok(assets.has(descriptor.browser.module), `${entry} exposes its browser entry`);
      for (const style of descriptor.browser.styles || []) assert.ok(assets.has(style), `${entry} exposes ${style}`);
    }
  }
});

test('desktop candidates include only their native platform entrypoint with hashes and executable modes',async t=>{
  for(const platform of ['win32','darwin']){
    const f=await fixture(t);await f.write('app/desktop-client.mjs','export const desktop=true;\n');const exe=Buffer.alloc(68);exe.write('MZ');exe.writeUInt32LE(64,0x3c);exe.write('PE\0\0',64);await f.write('VibeDays.exe',exe);
    const mac=Buffer.alloc(32);mac.writeUInt32LE(0xfeedfacf);await f.write('VibeDays.app/Contents/Info.plist','<plist><dict><key>LSUIElement</key><true/></dict></plist>');await f.write('VibeDays.app/Contents/MacOS/VibeDays',mac);
    const trayTemplate=await fs.readFile(new URL('../desktop/assets/tray-template.png',import.meta.url));await f.write('VibeDays.app/Contents/Resources/tray-template.png',trayTemplate);
    await f.write('VibeDays.app/Contents/_CodeSignature/CodeResources','Synthetic public signature metadata.');
    const guardInputs=['desktop/prebuilt-manifest.json','desktop/macos/VibeDays.m','desktop/macos/BundledNode.m','desktop/macos/BundledNode.h','desktop/macos/Info.plist','desktop/assets/tray-template.png'];
    for(const relative of guardInputs.slice(1))await f.write(relative,relative.endsWith('.png')?trayTemplate:'Synthetic public compiler input.\r\n');
    await f.write(guardInputs[0],JSON.stringify({schema_version:1,platforms:{win32:{preserve:'Windows native manifest stays independent'}}}));
    await recordNativeBundle({root:f.source,platform:'darwin'});
    const result=await preparePublicRelease({output:f.output,platform},f.roots),manifest=JSON.parse(await fs.readFile(result.manifest,'utf8'));
    const names=new Set(manifest.files.map(file=>file.path));assert.equal(names.has('VibeDays.exe'),platform==='win32');assert.equal(names.has('VibeDays.app/Contents/MacOS/VibeDays'),platform==='darwin');
    const iconPath='VibeDays.app/Contents/Resources/tray-template.png';assert.equal(names.has(iconPath),platform==='darwin');if(platform==='darwin')assert.equal(manifest.files.find(file=>file.path===iconPath).sha256,sha256(trayTemplate));
    const relative=platform==='win32'?'VibeDays.exe':'VibeDays.app/Contents/MacOS/VibeDays',entry=manifest.files.find(file=>file.path===relative);assert.equal(entry.sha256,sha256(await fs.readFile(path.join(f.output,relative))));if(platform==='darwin')assert.equal(entry.mode,0o755);
    assert.ok(names.has('docs/MAC_RECORDS_V2_HANDOFF.md'));
    for(const input of guardInputs)assert.equal(names.has(input),platform==='darwin',input);
    if(platform==='darwin'){
      assert.equal((await assertNativeDesktopBundle({scriptsRoot:f.output,platform})).checked,true,'the packaged public files satisfy the real startup guard');
      assert.equal(await fs.readFile(path.join(f.output,guardInputs[0]),'utf8'),await fs.readFile(path.join(f.source,guardInputs[0]),'utf8'),'packaging preserves both platform fingerprint entries');
    }
  }
});

test('desktop candidates reject missing launchers and unreviewed app resources before output',async t=>{
  const missing=await fixture(t);await missing.write('app/desktop-client.mjs','export const desktop=true;');await assert.rejects(preparePublicRelease({output:missing.output,platform:'win32'},missing.roots),{code:'RELEASE_DESKTOP_MISSING'});
  const f=await fixture(t);await f.write('app/desktop-client.mjs','export const desktop=true;');await f.write('VibeDays.app/Contents/Info.plist','plist');await f.write('VibeDays.app/Contents/MacOS/VibeDays','native');await f.write('VibeDays.app/Contents/Resources/tray-template.png',await fs.readFile(new URL('../desktop/assets/tray-template.png',import.meta.url)));await f.write('VibeDays.app/Contents/Resources/private.mjs','private module');
  await assert.rejects(preparePublicRelease({output:f.output,platform:'darwin'},f.roots),{code:'RELEASE_SOURCE_EXTENSION'});await assert.rejects(fs.access(f.output),{code:'ENOENT'});
  const noIcon=await fixture(t);await noIcon.write('app/desktop-client.mjs','export const desktop=true;');await noIcon.write('VibeDays.app/Contents/Info.plist','plist');await noIcon.write('VibeDays.app/Contents/MacOS/VibeDays','native');await assert.rejects(preparePublicRelease({output:noIcon.output,platform:'darwin'},noIcon.roots),{code:'RELEASE_DESKTOP_MISSING'});await assert.rejects(fs.access(noIcon.output),{code:'ENOENT'});
});

test('desktop candidates reject a shell wrapper disguised as a native macOS application',async t=>{
  const f=await fixture(t);await f.write('app/desktop-client.mjs','export const desktop=true;');await f.write('VibeDays.app/Contents/Info.plist','plist');await f.write('VibeDays.app/Contents/MacOS/VibeDays','#!/bin/sh\nexec /usr/bin/osascript app.js\n');await f.write('VibeDays.app/Contents/Resources/tray-template.png',await fs.readFile(new URL('../desktop/assets/tray-template.png',import.meta.url)));await assert.rejects(preparePublicRelease({output:f.output,platform:'darwin'},f.roots),{code:'RELEASE_DESKTOP_INVALID'});
});
