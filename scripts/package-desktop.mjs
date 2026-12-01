import fs from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { preparePublicRelease } from './release-prepare.mjs';
import { inside } from '../core/common.mjs';

const defaultRoot=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
import { NODE_VERSION, NODE_ARCHIVES } from '../shared/node-archives.mjs';
export { NODE_VERSION, NODE_ARCHIVES };
const fail=(code,message)=>Object.assign(new Error(message),{code});
const shaFile=async file=>{const hash=crypto.createHash('sha256');for await(const bytes of createReadStream(file))hash.update(bytes);return hash.digest('hex');};
async function ordinary(root,target){
  if(!inside(root,target))throw fail('DESKTOP_PACKAGE_PATH','Package paths must stay inside the selected workspace.');
  let current=path.resolve(root);
  for(const part of ['',...path.relative(current,target).split(path.sep).filter(Boolean)]){if(part)current=path.join(current,part);const stat=await fs.lstat(current).catch(error=>{if(error.code==='ENOENT')return null;throw error;});if(stat?.isSymbolicLink())throw fail('DESKTOP_PACKAGE_LINK','Package paths cannot pass through links.');if(!stat)break;}
}
function execute(command,args,cwd){return new Promise((resolve,reject)=>{const child=spawn(command,args,{cwd,shell:false,windowsHide:true,stdio:['ignore','pipe','pipe']});let output='';child.stdout.on('data',bytes=>{output+=bytes;});child.stderr.on('data',bytes=>{output+=bytes;});child.once('error',reject);child.once('close',code=>code===0?resolve(output.trim()):reject(fail('DESKTOP_PACKAGE_TOOL',output.trim()||`Packaging tool exited ${code}`)));});}
async function downloadArchive(file,entry){
  const response=await fetch(`https://nodejs.org/dist/v${NODE_VERSION}/${entry.file}`,{signal:AbortSignal.timeout(180000),redirect:'error'});
  if(!response.ok||Number(response.headers.get('content-length')||0)>128*1024*1024)throw fail('DESKTOP_RUNTIME_DOWNLOAD','The pinned official Node archive could not be downloaded.');
  let count=0;const limit=new Transform({transform(chunk,encoding,callback){count+=chunk.length;if(count>128*1024*1024)callback(fail('DESKTOP_RUNTIME_SIZE','Node archive exceeds the download bound.'));else callback(null,chunk);}});
  await pipeline(Readable.fromWeb(response.body),limit,createWriteStream(file,{flags:'wx',mode:0o600}));
}

/** Trusted official archive hashes are pinned in source, never supplied by the caller. */
export async function packageDesktop({platform=process.platform,arch=process.arch,output,nodeArchive=null,publicUrl=null,features=null}={},roots={scriptsRoot:defaultRoot,workspaceRoot:path.dirname(defaultRoot)}){
  if(platform==='darwin') {
    if(process.platform!=='darwin' || !['arm64','x64','universal'].includes(arch))throw fail('DESKTOP_PACKAGE_PLATFORM','Package macOS on macOS.');
    if(typeof output!=='string'||!output)throw fail('DESKTOP_PACKAGE_OUTPUT','Provide a new empty project-local output directory.');
    const source=path.resolve(roots.scriptsRoot),workspace=path.resolve(roots.workspaceRoot),destination=path.resolve(output);
    await ordinary(workspace,source);await ordinary(workspace,destination);
    if(destination===source||destination===workspace||inside(destination,source)||inside(source,destination)&&!inside(path.join(source,'.local'),destination))throw fail('DESKTOP_PACKAGE_OUTPUT','Keep package output isolated.');
    const existing=await fs.lstat(destination).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
    if(existing&&(!existing.isDirectory()||(await fs.readdir(destination)).length))throw fail('DESKTOP_PACKAGE_OUTPUT','Preserve nonempty outputs.');
    if(nodeArchive)await ordinary(workspace,path.resolve(nodeArchive));
    if(nodeArchive && await shaFile(path.resolve(nodeArchive))!==NODE_ARCHIVES['darwin-'+(arch==='universal'?process.arch:arch)].sha256)throw fail('DESKTOP_RUNTIME_HASH','The Node archive does not match the pinned official SHA-256.');
    await (await import('./verify-repository-bundle.mjs')).verifyRepositoryBundle({root:roots.scriptsRoot,platform});
    const result=await preparePublicRelease({output:destination,publicUrl,features,platform},roots);
    const manifest=JSON.parse(await fs.readFile(result.manifest,'utf8'));
    if(manifest.runtime?.format!=='official-archives')throw fail('DESKTOP_RUNTIME_INVALID','Prepare both pinned repository runtime archives first.');
    await execute('/usr/bin/codesign',['--verify','--strict',path.join(path.resolve(output),'VibeDays.app')],roots.scriptsRoot);
    return {...result,runtime:manifest.runtime};
  }
  const entry=NODE_ARCHIVES[`${platform}-${arch}`];if(!entry)throw fail('DESKTOP_PACKAGE_PLATFORM','Supported targets: win32-x64, darwin-arm64, darwin-x64.');
  if(platform!==process.platform)throw fail('DESKTOP_PACKAGE_PLATFORM','Build and package on the target operating system.');
  if(typeof output!=='string'||!output)throw fail('DESKTOP_PACKAGE_OUTPUT','Provide a new empty project-local output directory.');
  const source=path.resolve(roots.scriptsRoot),workspace=path.resolve(roots.workspaceRoot),destination=path.resolve(output);
  await ordinary(workspace,source);await ordinary(workspace,destination);
  if(source===workspace||destination===source||destination===workspace||inside(destination,source)||inside(source,destination)&&!inside(path.join(source,'.local'),destination))throw fail('DESKTOP_PACKAGE_OUTPUT','Keep package output isolated from application sources.');
  const existing=await fs.lstat(destination).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
  if(existing&&(!existing.isDirectory()||(await fs.readdir(destination)).length))throw fail('DESKTOP_PACKAGE_OUTPUT','Preserve the existing output; choose a new or empty directory.');
  const cache=path.join(source,'.local','node-runtime');await ordinary(workspace,cache);await fs.mkdir(cache,{recursive:true});
  let archive=nodeArchive?path.resolve(nodeArchive):path.join(cache,entry.file);await ordinary(workspace,archive);
  if(nodeArchive){if(await shaFile(archive)!==entry.sha256)throw fail('DESKTOP_RUNTIME_HASH','The Node archive does not match the pinned official SHA-256.');}
  else {
    const valid=await fs.stat(archive).then(()=>shaFile(archive)).then(hash=>hash===entry.sha256).catch(error=>{if(error.code==='ENOENT')return false;throw error;});
    if(!valid){const temporary=path.join(cache,entry.file+'.'+crypto.randomUUID()+'.download');
      try{await downloadArchive(temporary,entry);if(await shaFile(temporary)!==entry.sha256)throw fail('DESKTOP_RUNTIME_HASH','The downloaded Node archive failed its pinned SHA-256 check.');await fs.rename(temporary,archive);}
      finally{await fs.rm(temporary,{force:true});}
    }
  }
  const extraction=await fs.mkdtemp(path.join(cache,'extract-'));await ordinary(workspace,extraction);
  try {
    const tar=process.platform==='win32'?path.join(process.env.WINDIR||'C:\\Windows','System32','tar.exe'):'/usr/bin/tar';
    await execute(tar,['-xf',archive,'-C',extraction,entry.member,entry.license],source);
    const binary=path.join(extraction,...entry.member.split('/')),license=path.join(extraction,...entry.license.split('/'));
    for(const file of [binary,license]){await ordinary(extraction,file);const stat=await fs.lstat(file);if(!stat.isFile()||stat.size>(file===binary?128:16)*1024*1024)throw fail('DESKTOP_RUNTIME_INVALID','Node runtime extraction is invalid.');}
    if(platform==='darwin'){
      const native=await fs.readFile(path.join(source,'VibeDays.app','Contents','MacOS','VibeDays'));
      const expectedCpu=arch==='arm64'?0x0100000c:0x01000007;
      if(native.length<32||native.readUInt32LE(0)!==0xfeedfacf||native.readUInt32LE(4)!==expectedCpu)throw fail('DESKTOP_PACKAGE_ARCH','Build the native macOS app for the same architecture as the bundled Node runtime.');
    }
    const result=await preparePublicRelease({output:destination,publicUrl,features,platform},roots);
    const relativeBinary=platform==='darwin'?'VibeDays.app/Contents/Resources/runtime/node':'runtime/node.exe';
    const relativeLicense=platform==='darwin'?'VibeDays.app/Contents/Resources/runtime/LICENSE':'runtime/LICENSE';
    for(const [input,relative]of [[binary,relativeBinary],[license,relativeLicense]]){const target=path.join(destination,...relative.split('/'));await ordinary(destination,target);await fs.mkdir(path.dirname(target),{recursive:true});await fs.copyFile(input,target);if(platform==='darwin')await fs.chmod(target,relative===relativeBinary?0o755:0o644);}
    if(platform==='darwin'){
      await execute('/usr/bin/codesign',['--force','--sign','-',path.join(destination,...relativeBinary.split('/'))],destination);
      await execute('/usr/bin/codesign',['--force','--sign','-',path.join(destination,'VibeDays.app')],destination);
      await execute('/usr/bin/codesign',['--verify','--strict',path.join(destination,'VibeDays.app')],destination);
    }
    const manifest=JSON.parse(await fs.readFile(result.manifest,'utf8')),entries=new Map(manifest.files.map(file=>[file.path,file]));
    const refresh=new Set([relativeBinary,relativeLicense,...(platform==='darwin'?['VibeDays.app/Contents/MacOS/VibeDays','VibeDays.app/Contents/_CodeSignature/CodeResources']:[])]);
    for(const relative of refresh){const target=path.join(destination,...relative.split('/'));const bytes=await fs.stat(target);entries.set(relative,{path:relative,sha256:await shaFile(target),bytes:bytes.size,mode:relative===relativeBinary||relative==='VibeDays.app/Contents/MacOS/VibeDays'?0o755:0o644,generated:true});}
    manifest.files=[...entries.values()].sort((a,b)=>a.path.localeCompare(b.path));
    const total=manifest.files.reduce((sum,file)=>sum+file.bytes,0);if(total>256*1024*1024)throw fail('DESKTOP_PACKAGE_SIZE','Platform package exceeds 256 MiB.');
    manifest.bounds.maximum_total_bytes=256*1024*1024;manifest.bounds.maximum_runtime_binary_bytes=128*1024*1024;manifest.bounds.actual_total_bytes=total;
    manifest.runtime={name:'Node.js',version:NODE_VERSION,platform,arch,archive:entry.file,archive_sha256:entry.sha256,binary:relativeBinary,license:relativeLicense,source:`https://nodejs.org/dist/v${NODE_VERSION}/${entry.file}`};
    await fs.writeFile(result.manifest,JSON.stringify(manifest,null,2)+'\n');
    return {...result,files:manifest.files.length,total_bytes:total,runtime:manifest.runtime};
  } finally {await ordinary(workspace,extraction);await fs.rm(extraction,{recursive:true,force:true});}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  const args=process.argv.slice(2),options={};
  try{for(let i=0;i<args.length;i+=2){const key={'--platform':'platform','--arch':'arch','--output':'output','--node-archive':'nodeArchive','--public-url':'publicUrl','--features':'features'}[args[i]];if(!key||options[key]||!args[i+1]||args[i+1].startsWith('--'))throw fail('DESKTOP_PACKAGE_ARGUMENT','Use --platform, --arch, --output and optional --node-archive/--public-url/--features.');options[key]=args[i+1];}process.stdout.write(JSON.stringify(await packageDesktop(options),null,2)+'\n');}
  catch(error){process.stderr.write(`${error.code||'DESKTOP_PACKAGE_FAILED'}: ${error.message}\n`);process.exitCode=1;}
}
