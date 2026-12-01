import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { scriptsRoot } from '../shared/paths.mjs';
import { updateLocalRelease } from '../app/release-update.mjs';

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'release-update-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const target = path.join(root, 'installed'), candidate = path.join(root, 'candidate');
  const write = async (base, relative, text) => { const file = path.join(base, ...relative.split('/')); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, text); };
  const release = async (base, files) => {
    for (const [relative, text] of Object.entries(files)) await write(base, relative, text);
    const entries = Object.entries(files).map(([relative, text]) => ({ path: relative, bytes: Buffer.byteLength(text), sha256: crypto.createHash('sha256').update(text).digest('hex') }));
    await write(base, 'release-manifest.json', JSON.stringify({ schema_version: 1, files: entries }));
  };
  await release(target, { 'agent.mjs': 'old', 'features/public/index.mjs': 'old feature', 'old.mjs': 'obsolete' });
  await release(candidate, { 'agent.mjs': 'new', 'features/public/index.mjs': 'new feature', 'app/new.mjs': 'new file' });
  await write(target, 'features/personal/index.mjs', 'private extension');
  await write(target, '.local/secret.txt', 'private state');
  return { root, target, candidate, write, release, roots: { workspaceRoot: root }, options: { candidate, target } };
}

test('checked manifest update preserves unmanaged extensions/state and backs up only changed managed files', async t => {
  const f = await fixture(t);
  const check = await updateLocalRelease(f.options, f.roots);
  assert.equal(check.mode, 'check'); assert.deepEqual(check.removes, ['old.mjs']);
  assert.equal(await fs.readFile(path.join(f.target, 'agent.mjs'), 'utf8'), 'old');
  assert.equal(await fs.stat(path.join(f.target, '.local/release-updates')).catch(() => null), null);
  const applied = await updateLocalRelease({ ...f.options, apply: true }, f.roots);
  assert.equal(await fs.readFile(path.join(f.target, 'agent.mjs'), 'utf8'), 'new');
  assert.equal(await fs.stat(path.join(f.target, 'old.mjs')).catch(() => null), null);
  assert.equal(await fs.readFile(path.join(f.target, 'features/personal/index.mjs'), 'utf8'), 'private extension');
  assert.equal(await fs.readFile(path.join(f.target, '.local/secret.txt'), 'utf8'), 'private state');
  assert.equal(await fs.readFile(path.join(applied.backup, 'files/old.mjs'), 'utf8'), 'obsolete');
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(f.target, 'release-manifest.json'), 'utf8')), JSON.parse(await fs.readFile(path.join(f.candidate, 'release-manifest.json'), 'utf8')));
});

test('local managed edits and unmanaged collisions abort before any change', async t => {
  for (const collision of [false, true]) {
    const f = await fixture(t);
    await f.write(f.target, collision ? 'app/new.mjs' : 'agent.mjs', 'keep local work');
    await assert.rejects(updateLocalRelease({ ...f.options, apply: true }, f.roots), { code: collision ? 'RELEASE_UPDATE_COLLISION' : 'RELEASE_UPDATE_MODIFIED' });
    assert.equal(await fs.readFile(path.join(f.target, 'old.mjs'), 'utf8'), 'obsolete');
    assert.equal(await fs.stat(path.join(f.target, '.local/release-updates')).catch(() => null), null);
  }
});

test('renamed skills replace only hash-owned old skill files and preserve unrelated installation files', async t => {
  const f = await fixture(t);
  const oldFiles = {
    'agent.mjs': 'old',
    '.agents/skills/aidiary/SKILL.md': '# AIdiary',
    '.agents/skills/aidiary/scripts/diary.mjs': 'old main facade',
    '.agents/skills/aidiary-history/SKILL.md': '# AIdiary History',
  };
  const newFiles = {
    'agent.mjs': 'new',
    '.agents/skills/vibedays/SKILL.md': '# VibeDays',
    '.agents/skills/vibedays/scripts/diary.mjs': 'new main facade',
    '.agents/skills/vibedays-history/SKILL.md': '# VibeDays History',
  };
  await f.release(f.target, oldFiles); await f.release(f.candidate, newFiles);
  await f.write(f.target, '.agents/skills/aidiary/local-note.txt', 'unmanaged note');
  const check = await updateLocalRelease(f.options, f.roots);
  assert.deepEqual(check.removes.sort(), Object.keys(oldFiles).filter(file => file !== 'agent.mjs').sort());
  assert.equal(await fs.readFile(path.join(f.target, '.agents/skills/aidiary/SKILL.md'), 'utf8'), '# AIdiary');
  const applied = await updateLocalRelease({ ...f.options, apply: true }, f.roots);
  for (const [relative, content] of Object.entries(newFiles)) assert.equal(await fs.readFile(path.join(f.target, relative), 'utf8'), content);
  for (const relative of check.removes) {
    assert.equal(await fs.stat(path.join(f.target, relative)).catch(() => null), null);
    assert.equal(await fs.readFile(path.join(applied.backup, 'files', relative), 'utf8'), oldFiles[relative]);
  }
  assert.equal(await fs.readFile(path.join(f.target, '.agents/skills/aidiary/local-note.txt'), 'utf8'), 'unmanaged note');
  assert.equal(await fs.readFile(path.join(f.target, '.local/secret.txt'), 'utf8'), 'private state');
});

test('a locally edited old skill blocks a renamed candidate before removing or creating any skill', async t => {
  const f = await fixture(t);
  await f.release(f.target, { '.agents/skills/aidiary/SKILL.md': '# AIdiary' });
  await f.release(f.candidate, { '.agents/skills/vibedays/SKILL.md': '# VibeDays' });
  await f.write(f.target, '.agents/skills/aidiary/SKILL.md', 'keep local edits');
  await assert.rejects(updateLocalRelease({ ...f.options, apply: true }, f.roots), { code: 'RELEASE_UPDATE_MODIFIED' });
  assert.equal(await fs.readFile(path.join(f.target, '.agents/skills/aidiary/SKILL.md'), 'utf8'), 'keep local edits');
  assert.equal(await fs.stat(path.join(f.target, '.agents/skills/vibedays')).catch(() => null), null);
  assert.equal(await fs.stat(path.join(f.target, '.local/release-updates')).catch(() => null), null);
});

test('tampered candidates and absent ownership manifests are rejected', async t => {
  const f = await fixture(t); await f.write(f.candidate, 'agent.mjs', 'tampered');
  await assert.rejects(updateLocalRelease({ ...f.options, apply: true }, f.roots), { code: 'RELEASE_UPDATE_CANDIDATE_CHANGED' });
  await fs.unlink(path.join(f.target, 'release-manifest.json'));
  await assert.rejects(updateLocalRelease(f.options, f.roots), { code: 'RELEASE_UPDATE_MANIFEST' });
  assert.equal(await fs.readFile(path.join(f.target, 'agent.mjs'), 'utf8'), 'old');
});

test('malformed managed paths cannot escape the installation or claim private state', async t => {
  for (const relative of ['../outside.mjs', '/absolute.mjs', 'C:/outside.mjs', '.local/secret.txt', 'features/../../escape.mjs', 'core\\escape.mjs', 'core/CON.mjs', 'core/alias.']) {
    const f = await fixture(t);
    await f.write(f.candidate, 'release-manifest.json', JSON.stringify({ schema_version: 1, files: [{ path: relative, sha256: '0'.repeat(64), bytes: 0 }] }));
    await assert.rejects(updateLocalRelease({ ...f.options, apply: true }, f.roots), { code: 'RELEASE_UPDATE_MANIFEST' });
    assert.equal(await fs.readFile(path.join(f.target, 'agent.mjs'), 'utf8'), 'old');
  }
});

test('portable manifest paths reject case aliases instead of claiming one file twice', async t => {
  const f = await fixture(t), entry = { sha256: '0'.repeat(64), bytes: 0 };
  await f.write(f.candidate, 'release-manifest.json', JSON.stringify({ schema_version: 1, files: [{ path: 'agent.mjs', ...entry }, { path: 'Agent.mjs', ...entry }] }));
  await assert.rejects(updateLocalRelease({ ...f.options, apply: true }, f.roots), { code: 'RELEASE_UPDATE_MANIFEST' });
  assert.equal(await fs.readFile(path.join(f.target, 'agent.mjs'), 'utf8'), 'old');
});

test('outside, nested and linked directories are rejected', async t => {
  const f = await fixture(t);
  for (const candidate of [path.join(f.root, '..', 'outside'), f.target, path.join(f.target, 'nested')]) await assert.rejects(updateLocalRelease({ ...f.options, candidate }, f.roots), { code: 'RELEASE_UPDATE_PATH' });
  await fs.symlink(f.target, path.join(f.root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(updateLocalRelease({ ...f.options, target: path.join(f.root, 'linked') }, f.roots), { code: 'RELEASE_UPDATE_LINK' });
});

test('manifest apply refuses a live native tray while check leaves its files untouched',async t=>{
  const f=await fixture(t),lease=path.join(f.target,'.local','native-tray-'+process.pid+'.json');await f.write(f.target,'.local/native-tray-'+process.pid+'.json',JSON.stringify({pid:process.pid}));
  assert.equal((await updateLocalRelease(f.options,f.roots)).mode,'check');await assert.rejects(updateLocalRelease({...f.options,apply:true},f.roots),{code:'DESKTOP_UPDATE_RUNNING'});assert.equal(await fs.readFile(path.join(f.target,'agent.mjs'),'utf8'),'old');await fs.access(lease);
});

test('manifest apply restores executable permission even when native bytes are unchanged',{skip:process.platform==='win32'},async t=>{
  const f=await fixture(t),relative='VibeDays.app/Contents/MacOS/VibeDays';await f.release(f.target,{[relative]:'same native bytes'});await f.release(f.candidate,{[relative]:'same native bytes'});await fs.chmod(path.join(f.target,relative),0o644);await fs.chmod(path.join(f.candidate,relative),0o755);
  const result=await updateLocalRelease({...f.options,apply:true},f.roots);assert.ok(result.writes.includes(relative));assert.ok((await fs.stat(path.join(f.target,relative))).mode&0o111);assert.equal((await fs.stat(path.join(result.backup,'files',relative))).mode&0o111,0);
});
