import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs/promises';import path from 'node:path';
import { scriptsRoot,workspaceRoot } from '../shared/paths.mjs';import {packageDesktop,NODE_VERSION,NODE_ARCHIVES}from '../scripts/package-desktop.mjs';
// Desktop packages are built on their own operating system; other hosts cannot reach these checks.
const packagingHost=['win32','darwin'].includes(process.platform)?false:'desktop packages are built only on Windows or macOS';
test('platform packaging rejects tampered Node archives before writing a candidate',{skip:packagingHost},async t=>{
  const directory=await fs.mkdtemp(path.join(scriptsRoot,'.local','desktop-package-'));t.after(()=>fs.rm(directory,{recursive:true,force:true}));const archive=path.join(directory,'tampered.zip'),output=path.join(directory,'output');await fs.writeFile(archive,'not the pinned official archive');
  await assert.rejects(packageDesktop({platform:process.platform,arch:process.arch,output,nodeArchive:archive}),{code:'DESKTOP_RUNTIME_HASH'});await assert.rejects(fs.access(output),{code:'ENOENT'});assert.match(NODE_VERSION,/^24\./);assert.ok(Object.keys(NODE_ARCHIVES).includes('darwin-arm64'));
});
test('platform packaging preserves nonempty output and rejects source/outside paths before downloads',{skip:packagingHost},async t=>{
  const directory=await fs.mkdtemp(path.join(scriptsRoot,'.local','desktop-package-'));t.after(()=>fs.rm(directory,{recursive:true,force:true}));await fs.writeFile(path.join(directory,'keep.txt'),'preserve');await assert.rejects(packageDesktop({output:directory}),{code:'DESKTOP_PACKAGE_OUTPUT'});assert.equal(await fs.readFile(path.join(directory,'keep.txt'),'utf8'),'preserve');
  await assert.rejects(packageDesktop({output:scriptsRoot}),{code:'DESKTOP_PACKAGE_OUTPUT'});await assert.rejects(packageDesktop({output:path.dirname(workspaceRoot)}),{code:'DESKTOP_PACKAGE_PATH'});
});
