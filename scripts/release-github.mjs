import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { releaseIdentity, RELEASE_ARCHIVE_LIMITS } from './ci-package.mjs';
import { releaseArchiveExtension } from './release-archive.mjs';

const fail = message => Object.assign(new Error(message), { code: 'RELEASE_CONTROL_FAILED' });
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const artifactPrefixes = ['release-package-', 'native-bundle-'];
export const RELEASE_TEMPORARY_RESERVE_BYTES = 300 * 1024 * 1024;
export function readCandidateNotes(identity, { root = process.cwd(), execute = execFileSync } = {}) {
  if (!/^[a-f0-9]{40}$/.test(identity.candidate || '')) throw fail('Release notes require an immutable candidate.');
  return execute('git', ['show', `${identity.candidate}:CHANGELOG.md`], { cwd: root, encoding: 'utf8' });
}
export function cleanupArtifacts(artifacts, { now = Date.now(), currentRun = null } = {}) {
  return artifacts.filter(item => artifactPrefixes.some(prefix => item.name?.startsWith(prefix)) && String(item.workflow_run?.id) !== String(currentRun) && (item.expired || Date.parse(item.created_at) < now - 7 * 86400000));
}
export function verifyAssetSet(files, identity) {
  const targets = [['win32', 'windows-x64'], ['darwin', 'macos-universal'], ['linux', 'linux-uploader']];
  const archives = targets.map(([platform, label]) => `vibedays-${identity.tag}-${label}.${releaseArchiveExtension(platform)}`);
  const reports = ['win32-x64', 'darwin-arm64', 'darwin-x64', 'linux-x64'].map(label => `verification-${label}.json`);
  const expected = [...archives, ...reports].sort();
  if (JSON.stringify([...files.keys()].sort()) !== JSON.stringify(expected)) throw fail('Missing, duplicate or unexpected release assets.');
  for (const name of reports) {
    if (files.get(name).length > 64 * 1024) throw fail('Verification report exceeds its bounded size.');
    const report = JSON.parse(files.get(name));
    if (report.candidate !== identity.candidate || report.version !== identity.version || !report.smoke?.passed || report.smoke.model_calls !== false || report.smoke.uploads !== false || name !== `verification-${report.platform}-${report.arch}.json`) throw fail('Verification does not belong to this candidate: ' + name);
    const label = report.platform === 'win32' ? 'windows-x64' : report.platform === 'darwin' ? 'macos-universal' : 'linux-uploader';
    if (report.archive_sha256 !== sha(files.get(`vibedays-${identity.tag}-${label}.${releaseArchiveExtension(report.platform)}`))) throw fail('Verification does not match the final archive bytes: ' + name);
    if (['win32', 'linux'].includes(report.platform) && (report.archive_verification?.extracted !== true || report.archive_verification?.manifest_hashes !== true || !(report.archive_verification?.verified_files > 0))) throw fail('Windows/Linux must verify their extracted final archive: ' + name);
    if (report.platform === 'darwin' && report.arch === 'x64' && report.exact_downloaded_archive !== true) throw fail('Intel macOS must verify the exact universal release archive.');
  }
  for (const [index, name] of archives.entries()) if (files.get(name).length > RELEASE_ARCHIVE_LIMITS[['win32', 'darwin', 'linux'][index]]) throw fail('Release asset exceeds its platform storage bound.');
  if ([...files.values()].reduce((total, bytes) => total + bytes.length, 0) > RELEASE_TEMPORARY_RESERVE_BYTES) throw fail('Release exceeds its combined storage bound.');
  return archives;
}

function client({ token = process.env.GITHUB_TOKEN, repository = process.env.GITHUB_REPOSITORY, request = fetch } = {}) {
  if (!token || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository || '')) throw fail('A scoped workflow token and repository are required.');
  return async (method, endpoint, body = undefined, { optional = false, binary = false } = {}) => {
    const url = endpoint.startsWith('https://uploads.github.com/') ? endpoint : `https://api.github.com/repos/${repository}/${endpoint}`;
    const response = await request(url, { method, redirect: 'error', headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': binary ? 'application/octet-stream' : 'application/json' }, body: body === undefined ? undefined : binary ? body : JSON.stringify(body), signal: AbortSignal.timeout(180000) });
    if (optional && response.status === 404) return null;
    if (!response.ok) throw fail(`GitHub ${method} ${endpoint.replace(/\?.*/, '')} returned ${response.status}: ${(await response.text()).slice(0, 1200)}`);
    if (response.status === 204) return null;
    return response.json();
  };
}

async function list(api, endpoint, key) {
  const result = [];
  for (let page = 1; page <= 30; page++) {
    const value = await api('GET', `${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    const items = key ? value[key] : value; result.push(...items);
    if (items.length < 100) return result;
  }
  throw fail('Repository listing exceeds the bounded maintenance scope.');
}

async function ancestry(api, base, head) {
  if (base === head) return;
  const comparison = await api('GET', `compare/${base}...${head}`);
  if (comparison.status !== 'ahead') throw fail('Candidate must descend from stable and remain reachable from main.');
}

export async function validateCandidate(api, identity, { root = process.cwd(), allowExisting = false, readPackage = () => JSON.parse(execFileSync('git', ['show', `${identity.candidate}:package.json`], { cwd: root, encoding: 'utf8' })) } = {}) {
  const main = await api('GET', 'git/ref/heads/main');
  await ancestry(api, identity.candidate, main.object.sha);
  const current = await readPackage();
  if (current.version !== identity.version) throw fail('Release version must exactly match candidate package.json.');
  const stable = await api('GET', 'git/ref/heads/stable', undefined, { optional: true });
  if (stable) await ancestry(api, stable.object.sha, identity.candidate);
  const tag = await api('GET', `git/ref/tags/${identity.tag}`, undefined, { optional: true });
  if (tag && (!allowExisting || tag.object.type !== 'commit' || tag.object.sha !== identity.candidate)) throw fail('Version tag already exists; tags are immutable.');
  return { stable: stable?.object.sha || null, main: main.object.sha };
}

export async function publishStable(api, identity, files, notes, options = {}) {
  verifyAssetSet(files, identity);
  const before = await validateCandidate(api, identity, { ...options, allowExisting: true });
  const provenance = { ...identity, workflow_run: process.env.GITHUB_RUN_ID || null, workflow_url: `https://github.com/${identity.repository}/actions/runs/${process.env.GITHUB_RUN_ID}`, checks: ['Windows x64', 'macOS Apple Silicon', 'macOS Intel', 'Linux uploader'], paid_models: false, personal_data: false };
  files.set('release-provenance.json', Buffer.from(JSON.stringify(provenance, null, 2) + '\n'));
  files.set('SHA256SUMS', Buffer.from([...files].sort(([a], [b]) => a.localeCompare(b)).map(([name, bytes]) => `${sha(bytes)}  ${name}`).join('\n') + '\n'));
  let release = await api('GET', `releases/tags/${identity.tag}`, undefined, { optional: true });
  if (!release) {
    // Drafts are not returned by all tag lookup implementations; list drafts as well.
    const matches = (await list(api, 'releases')).filter(item => item.tag_name === identity.tag);
    if (matches.length > 1) throw fail('Ambiguous release drafts.');
    release = matches[0] || await api('POST', 'releases', { tag_name: identity.tag, target_commitish: identity.candidate, name: identity.tag, body: notes, draft: true, prerelease: false });
  }
  if (release.target_commitish !== identity.candidate || release.prerelease) throw fail('Existing release belongs to a different candidate.');
  const assets = await list(api, `releases/${release.id}/assets`);
  for (const asset of assets) if (!files.has(asset.name)) throw fail('Existing release has an unexpected asset.');
  for (const [name, bytes] of files) {
    const existing = assets.find(asset => asset.name === name);
    if (existing) {
      if (existing.state !== 'uploaded' || existing.size !== bytes.length || existing.digest !== 'sha256:' + sha(bytes)) throw fail('Existing release asset differs; publish a new version rather than overwrite.');
      continue;
    }
    if (!release.draft) throw fail('Published release assets are immutable.');
    const upload = release.upload_url.replace(/\{.*$/, '') + '?name=' + encodeURIComponent(name);
    const uploaded = await api('POST', upload, bytes, { binary: true });
    if (uploaded.state !== 'uploaded' || uploaded.size !== bytes.length || uploaded.digest !== 'sha256:' + sha(bytes)) throw fail('Uploaded release asset failed its server hash.');
  }
  // The tag is created only after all validated assets exist. Never move an old tag.
  const tag = await api('GET', `git/ref/tags/${identity.tag}`, undefined, { optional: true });
  if (!tag) await api('POST', 'git/refs', { ref: 'refs/tags/' + identity.tag, sha: identity.candidate });
  else if (tag.object.type !== 'commit' || tag.object.sha !== identity.candidate) throw fail('Version tag changed during release.');
  if (release.draft) release = await api('PATCH', `releases/${release.id}`, { draft: false, make_latest: 'true' });
  // Re-read the branch immediately before the non-forced update, refusing races.
  const stable = await api('GET', 'git/ref/heads/stable', undefined, { optional: true });
  if ((stable?.object.sha || null) !== before.stable && stable?.object.sha !== identity.candidate) throw fail('Stable changed during publication; release is preserved for explicit recovery.');
  if (!stable) await api('POST', 'git/refs', { ref: 'refs/heads/stable', sha: identity.candidate });
  else if (stable.object.sha !== identity.candidate) await api('PATCH', 'git/refs/heads/stable', { sha: identity.candidate, force: false });
  return { release: release.html_url, candidate: identity.candidate, stable: identity.candidate, assets: files.size };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const mode = process.argv[2], api = client();
  if (mode === 'cleanup') {
    const artifacts = await list(api, 'actions/artifacts', 'artifacts');
    const selected = cleanupArtifacts(artifacts, { currentRun: process.env.GITHUB_RUN_ID });
    for (const artifact of selected) await api('DELETE', 'actions/artifacts/' + artifact.id);
    process.stdout.write(JSON.stringify({ deleted_obsolete_artifacts: selected.length }) + '\n');
  } else {
    const identity = releaseIdentity(process.env.RELEASE_CANDIDATE, process.env.RELEASE_VERSION, process.env.GITHUB_REPOSITORY);
    if (mode === 'validate') {
      if (process.env.GITHUB_REF !== 'refs/heads/main') throw fail('Run release control from the main workflow only.');
      await validateCandidate(api, identity);
      const artifacts = await list(api, 'actions/artifacts', 'artifacts');
      const used = artifacts.filter(item => !item.expired).reduce((sum, item) => sum + item.size_in_bytes, 0);
      const budget = Number(process.env.ARTIFACT_BUDGET_BYTES || 350 * 1024 * 1024);
      if (!Number.isSafeInteger(budget) || budget < RELEASE_TEMPORARY_RESERVE_BYTES || used + RELEASE_TEMPORARY_RESERVE_BYTES > budget) throw fail('Not enough bounded temporary artifact storage; clean obsolete artifacts without raising paid budgets.');
      if (process.env.GITHUB_OUTPUT) await fs.appendFile(process.env.GITHUB_OUTPUT, `candidate=${identity.candidate}\nversion=${identity.version}\n`);
      process.stdout.write(JSON.stringify({ ...identity, current_artifact_bytes: used, artifact_budget_bytes: budget }) + '\n');
    } else if (mode === 'publish') {
      const directory = path.resolve('.local/release-assets'), files = new Map();
      for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
        if (!entry.isFile() || entry.isSymbolicLink()) throw fail('Release assets must be ordinary files.');
        files.set(entry.name, await fs.readFile(path.join(directory, entry.name)));
      }
      const notes = readCandidateNotes(identity);
      const result = await publishStable(api, identity, files, `Candidate: ${identity.candidate}\n\n${notes}`);
      // Release files are permanent. The successful run's temporary copies are obsolete.
      const artifacts = await list(api, `actions/runs/${process.env.GITHUB_RUN_ID}/artifacts`, 'artifacts');
      for (const artifact of artifacts.filter(item => item.name.startsWith('release-package-'))) await api('DELETE', 'actions/artifacts/' + artifact.id);
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      if (process.env.GITHUB_STEP_SUMMARY) await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, `Released [${identity.tag}](${result.release}) from \`${identity.candidate}\`; stable now points to this verified commit.\n`);
    } else throw fail('Use validate, publish or cleanup.');
  }
}
