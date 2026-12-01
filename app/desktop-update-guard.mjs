import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { inside, processAlive, readJson, validSourceId } from '../core/common.mjs';

const fail=(code,message)=>Object.assign(new Error(message),{code});
const execute = promisify(execFile);

/** A PID can be reused while an old native lease remains on disk. Queries are
 * read-only; failed/unsupported identity checks remain conservatively unknown.
 */
async function processStartedAt(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    const result = process.platform === 'win32'
      ? await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `[System.Diagnostics.Process]::GetProcessById(${pid}).StartTime.ToUniversalTime().ToString('o')`], { windowsHide: true, timeout: 3000, maxBuffer: 4096 })
      : process.platform === 'darwin' ? await execute('ps', ['-p', String(pid), '-o', 'lstart='], { timeout: 3000, maxBuffer: 4096, env: { ...process.env, LC_ALL: 'C' } }) : null;
    return result ? Date.parse(result.stdout.trim()) : null;
  } catch { return null; }
}

/** Inspect only known private runtime locations; never follow links or create files. */
export async function assertDesktopStopped(config, {alive=processAlive, startedAt=processStartedAt}={}) {
  const scripts=path.resolve(config.scriptsRoot),local=path.resolve(config.localRoot||path.join(scripts,'.local'));
  const roots=new Set([local,...(config.runtimeRoot?[path.resolve(config.runtimeRoot)]:[])]);
  const assertPath=async target=>{
    if(!inside(scripts,target))throw fail('DESKTOP_UPDATE_PATH','Desktop runtime must stay inside this scripts installation.');
    let current=scripts;
    for(const part of ['',...path.relative(scripts,target).split(path.sep).filter(Boolean)]){
      if(part)current=path.join(current,part);const info=await fs.lstat(current).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
      if(info?.isSymbolicLink())throw fail('DESKTOP_UPDATE_LINK','Desktop update inspection cannot follow runtime links.');if(!info)break;
    }
  };
  await assertPath(local); const profiles=path.join(local,'profiles');await assertPath(profiles);
  for(const entry of await fs.readdir(profiles,{withFileTypes:true}).catch(error=>{if(error.code==='ENOENT')return [];throw error;})){
    if(entry.isSymbolicLink())throw fail('DESKTOP_UPDATE_LINK','Desktop profile runtimes cannot be links.');
    const id=entry.isDirectory()?entry.name:entry.isFile()&&entry.name.endsWith('.json')?entry.name.slice(0,-5):null;
    if(validSourceId(id))roots.add(path.join(profiles,id));
  }
  for(const root of roots){
    await assertPath(root);
    for(const entry of await fs.readdir(root,{withFileTypes:true}).catch(error=>{if(error.code==='ENOENT')return [];throw error;})){
      if(entry.name!=='desktop.lock'&&!/^native-tray-\d+\.json$/.test(entry.name))continue;
      const target=path.join(root,entry.name);await assertPath(target);
      let owner;try{owner=await readJson(target);}catch{owner=null;}
      const nativePid=/^native-tray-(\d+)\.json$/.exec(entry.name)?.[1];
      if(!entry.isFile()||!owner||nativePid&&Number(nativePid)!==owner.pid)throw fail('DESKTOP_UPDATE_RUNNING','Close the VibeDays tray application and wait for active work to finish before updating. Invoke the VibeDays Skill if it cannot exit.');
      const live = alive(owner.pid);
      if(live===false)continue;
      const recorded = nativePid && owner.application==='vibedays-native-tray' ? Date.parse(owner.startedAt) : NaN;
      const actual = live===true && Number.isFinite(recorded) ? await startedAt(owner.pid) : null;
      if(Number.isFinite(actual)&&actual>recorded+1000)continue;
      throw fail('DESKTOP_UPDATE_RUNNING','Close the VibeDays tray application and wait for active work to finish before updating. Invoke the VibeDays Skill if it cannot exit.');
    }
  }
}
