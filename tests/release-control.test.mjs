import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { affectedNativeTargets } from '../scripts/ci-changes.mjs';
import { releaseIdentity, finalizePackage, RELEASE_ARCHIVE_LIMITS } from '../scripts/ci-package.mjs';
import { cleanupArtifacts, verifyAssetSet, validateCandidate, publishStable, readCandidateNotes, RELEASE_TEMPORARY_RESERVE_BYTES } from '../scripts/release-github.mjs';
import { scriptsRoot } from '../shared/paths.mjs';

const candidate = 'a'.repeat(40), previous = 'b'.repeat(40);
const identity = releaseIdentity(candidate, '0.1.0', 'example/VibeDays');
const digest = bytes => 'sha256:' + crypto.createHash('sha256').update(bytes).digest('hex');
function assets() {
  const files = new Map();
  for (const name of ['windows-x64.zip', 'macos-universal.tar.gz', 'linux-uploader.tar.gz']) files.set(`vibedays-v0.1.0-${name}`, Buffer.from('synthetic archive ' + name));
  for (const [platform, arch] of [['win32', 'x64'], ['darwin', 'arm64'], ['darwin', 'x64'], ['linux', 'x64']]) {
    const label = platform === 'win32' ? 'windows-x64' : platform === 'darwin' ? 'macos-universal' : 'linux-uploader';
    const extension = platform === 'win32' ? 'zip' : 'tar.gz';
    files.set(`verification-${platform}-${arch}.json`, Buffer.from(JSON.stringify({ candidate, version: '0.1.0', platform, arch, archive_sha256: digest(files.get(`vibedays-v0.1.0-${label}.${extension}`)).slice(7), exact_downloaded_archive: platform === 'darwin' && arch === 'x64', archive_verification: { extracted: true, manifest_hashes: true, verified_files: 1 }, smoke: { passed: true, model_calls: false, uploads: false } })));
  }
  return files;
}
const readPackage = () => ({ version: '0.1.0' });
function fakeGitHub({ rejectUpload = false, divergent = false, raced = false } = {}) {
  const calls = [], storedAssets = []; let tag = null, stableReads = 0;
  const release = { id: 7, draft: true, prerelease: false, target_commitish: candidate, tag_name: identity.tag, upload_url: 'https://uploads.github.com/releases/7/assets{?name,label}', html_url: 'https://github.com/example/VibeDays/releases/tag/v0.1.0' };
  const api = async (method, endpoint, body, options = {}) => {
    calls.push({ method, endpoint, body });
    if (method === 'GET' && endpoint === 'git/ref/heads/main') return { object: { sha: candidate } };
    if (method === 'GET' && endpoint === 'git/ref/heads/stable') return { object: { sha: raced && ++stableReads > 1 ? 'c'.repeat(40) : previous } };
    if (endpoint.startsWith('compare/')) return { status: divergent ? 'diverged' : 'ahead' };
    if (method === 'GET' && endpoint.startsWith('git/ref/tags/')) return tag;
    if (method === 'GET' && endpoint.startsWith('releases/tags/')) return null;
    if (method === 'GET' && endpoint.startsWith('releases?')) return [];
    if (method === 'POST' && endpoint === 'releases') return release;
    if (method === 'GET' && endpoint.startsWith('releases/7/assets')) return storedAssets;
    if (method === 'POST' && endpoint.startsWith('https://uploads.github.com/')) {
      if (rejectUpload) throw new Error('synthetic upload failure');
      const asset = { name: new URL(endpoint).searchParams.get('name'), state: 'uploaded', size: body.length, digest: digest(body) }; storedAssets.push(asset); return asset;
    }
    if (method === 'POST' && endpoint === 'git/refs' && body.ref.startsWith('refs/tags/')) { tag = { object: { sha: body.sha, type: 'commit' } }; return tag; }
    if (method === 'PATCH' && endpoint === 'releases/7') return { ...release, draft: false };
    if (method === 'PATCH' && endpoint === 'git/refs/heads/stable') return { object: { sha: body.sha } };
    throw new Error('Unexpected mock API ' + method + ' ' + endpoint);
  };
  return { api, calls };
}

test('PR classification selects every affected architecture without native jobs for feature-only changes', () => {
  assert.deepEqual(affectedNativeTargets(['features/todo/web/grid.js']), []);
  assert.deepEqual(affectedNativeTargets(['desktop/windows/VibeDays.cs']).map(item => item.platform), ['win32']);
  assert.deepEqual(affectedNativeTargets(['desktop/macos/BundledNode.m']).map(item => item.arch), ['arm64', 'x64']);
  assert.equal(affectedNativeTargets(['scripts/release-prepare.mjs']).length, 3);
  for (const file of ['app/server.mjs', 'app/agent.mjs', 'shared/paths.mjs', 'core/extensions.mjs']) assert.equal(affectedNativeTargets([file]).length, 3);
});
test('release inputs reject mutable refs, version suffixes and shell-like repository names', () => {
  for (const args of [['main', '0.1.0', 'example/VibeDays'], [candidate, '0.1.0-rc1', 'example/VibeDays'], [candidate, '0.1.0', 'example/VibeDays; command']]) assert.throws(() => releaseIdentity(...args));
});
test('release notes come from the fixed candidate even when trusted workflow main has advanced', () => {
  const calls = [];
  assert.equal(readCandidateNotes(identity, { root: '/synthetic-checkout', execute: (...args) => { calls.push(args); return 'Candidate changelog'; } }), 'Candidate changelog');
  assert.deepEqual(calls[0], ['git', ['show', candidate + ':CHANGELOG.md'], { cwd: '/synthetic-checkout', encoding: 'utf8' }]);
  assert.throws(() => readCandidateNotes({ candidate: 'main' }), /immutable/);
});
test('the preflight reserve covers every platform upload ceiling and bounded reports', () => {
  assert.ok(Object.values(RELEASE_ARCHIVE_LIMITS).reduce((sum, bytes) => sum + bytes, 0) + 4 * 64 * 1024 < RELEASE_TEMPORARY_RESERVE_BYTES);
});
test('temporary artifact cleanup preserves unknown artifacts, active run copies and all records outside artifacts', () => {
  const now = Date.parse('2026-12-01T00:00:00Z');
  const items = [
    { id: 1, name: 'release-package-win32', created_at: '2026-11-01T00:00:00Z', workflow_run: { id: 1 } },
    { id: 2, name: 'unrelated', expired: true, workflow_run: { id: 1 } },
    { id: 3, name: 'native-bundle-darwin', expired: true, workflow_run: { id: 9 } },
    { id: 4, name: 'release-package-linux', created_at: '2026-11-30T00:00:00Z', workflow_run: { id: 2 } },
  ];
  assert.deepEqual(cleanupArtifacts(items, { now, currentRun: 9 }).map(item => item.id), [1]);
});
test('release requires all platform reports from the exact candidate and refuses stale reports', () => {
  assert.equal(verifyAssetSet(assets(), identity).length, 3);
  const missing = assets(); missing.delete('verification-darwin-x64.json'); assert.throws(() => verifyAssetSet(missing, identity), /Missing/);
  const stale = assets(); stale.set('verification-linux-x64.json', Buffer.from(JSON.stringify({ candidate: previous, version: '0.1.0', platform: 'linux', arch: 'x64', smoke: { passed: true, model_calls: false, uploads: false } }))); assert.throws(() => verifyAssetSet(stale, identity), /does not belong/);
  const corrupt = assets(); corrupt.set('vibedays-v0.1.0-macos-universal.tar.gz', Buffer.from('different archive')); assert.throws(() => verifyAssetSet(corrupt, identity), /final archive bytes/);
  const oldWindowsFormat = assets(); oldWindowsFormat.set('vibedays-v0.1.0-windows-x64.tar.gz', oldWindowsFormat.get('vibedays-v0.1.0-windows-x64.zip')); oldWindowsFormat.delete('vibedays-v0.1.0-windows-x64.zip'); assert.throws(() => verifyAssetSet(oldWindowsFormat, identity), /Missing/);
  const directoryOnly = assets(); const report = JSON.parse(directoryOnly.get('verification-win32-x64.json')); delete report.archive_verification; directoryOnly.set('verification-win32-x64.json', Buffer.from(JSON.stringify(report))); assert.throws(() => verifyAssetSet(directoryOnly, identity), /extracted final archive/);
});
test('divergent stable history and version mismatch fail before release writes', async () => {
  const divergent = fakeGitHub({ divergent: true }); await assert.rejects(validateCandidate(divergent.api, identity, { readPackage }), /descend/);
  assert.equal(divergent.calls.some(call => call.method !== 'GET'), false);
  const mismatch = fakeGitHub(); await assert.rejects(validateCandidate(mismatch.api, identity, { readPackage: () => ({ version: '0.2.0' }) }), /exactly match/);
});
test('failed release upload cannot create a tag or move stable', async () => {
  const fake = fakeGitHub({ rejectUpload: true }); await assert.rejects(publishStable(fake.api, identity, assets(), 'Synthetic notes', { readPackage }), /upload failure/);
  assert.equal(fake.calls.some(call => call.endpoint === 'git/refs' || call.endpoint === 'git/refs/heads/stable'), false);
});
test('successful release publishes every asset before non-forced stable advancement and never moves a tag', async () => {
  const fake = fakeGitHub(); const result = await publishStable(fake.api, identity, assets(), 'Synthetic notes', { readPackage });
  assert.equal(result.stable, candidate);
  const tagAt = fake.calls.findIndex(call => call.endpoint === 'git/refs');
  const uploadAt = fake.calls.findLastIndex(call => call.endpoint.startsWith('https://uploads.github.com/'));
  const publishAt = fake.calls.findIndex(call => call.method === 'PATCH' && call.endpoint === 'releases/7');
  const moveAt = fake.calls.findIndex(call => call.endpoint === 'git/refs/heads/stable');
  assert.ok(uploadAt < tagAt && tagAt < publishAt && publishAt < moveAt);
  assert.deepEqual(fake.calls[moveAt].body, { sha: candidate, force: false });
});
test('a concurrent stable change is preserved after publishing the verified release', async () => {
  const fake = fakeGitHub({ raced: true }); await assert.rejects(publishStable(fake.api, identity, assets(), 'Synthetic notes', { readPackage }), /Stable changed/);
  assert.equal(fake.calls.some(call => call.endpoint === 'git/refs/heads/stable'), false);
});
test('final release packaging restores user instructions, hashes modified docs and rejects corrupt files', async t => {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'final-release-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'source'), target = path.join(root, 'package'); await fs.mkdir(path.join(source, 'docs'), { recursive: true }); await fs.mkdir(path.join(target, 'docs'), { recursive: true });
  const entries = [];
  for (const name of ['README.md', 'README.zh-CN.md', 'docs/ONBOARDING.md']) {
    const bytes = Buffer.from('Unpublished synthetic candidate\n');
    await fs.writeFile(path.join(target, name), bytes); await fs.writeFile(path.join(source, name), '# Public instructions\n<!-- distribution:start -->\nStable channel instructions\n<!-- distribution:end -->\n');
    entries.push({ path: name, bytes: bytes.length, sha256: digest(bytes).slice(7), mode: 0o644 });
  }
  await fs.writeFile(path.join(target, 'release-manifest.json'), JSON.stringify({ files: entries, bounds: {} }));
  const manifest = await finalizePackage(target, identity, source);
  assert.equal(manifest.release.candidate, candidate); assert.equal(manifest.publication_status, 'release_candidate');
  assert.match(await fs.readFile(path.join(target, 'README.md'), 'utf8'), /releases\/tag\/v0.1.0/);
  await fs.appendFile(path.join(target, 'docs/ONBOARDING.md'), 'corruption');
  await assert.rejects(finalizePackage(target, identity, source), /changed before/);
});
