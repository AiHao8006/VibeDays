import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const supported=['win32','darwin'].includes(process.platform);
const target=process.platform==='win32'?path.join(root,'VibeDays.exe'):path.join(root,'VibeDays.app','Contents','MacOS','VibeDays');

async function execute(executable,args,timeout=20000) {
  return new Promise((resolve,reject)=>{
    const child=spawn(executable,args,{cwd:root,shell:false,windowsHide:true,stdio:['ignore','pipe','pipe']}); let output='';
    child.stdout.on('data',bytes=>{output+=bytes;}); child.stderr.on('data',bytes=>{output+=bytes;});
    const timer=setTimeout(()=>{child.kill();reject(new Error('Isolated native tray fixture timed out. '+output));},timeout);
    child.once('error',error=>{clearTimeout(timer);reject(error);}); child.once('close',(code,signal)=>{clearTimeout(timer);resolve({code,signal,output,pid:child.pid});});
  });
}
async function fixture(t) {
  const parent=path.join(root,'.local','tests'); await fs.mkdir(parent,{recursive:true});
  const directory=await fs.mkdtemp(path.join(parent,'native-tray-')),install=path.join(directory,'installation with spaces'),runtime=path.join(install,'.local');
  await fs.mkdir(path.join(install,'app'),{recursive:true}); await fs.mkdir(runtime,{recursive:true});
  if(process.platform==='win32')await fs.copyFile(target,path.join(install,'VibeDays.exe'));
  else await fs.cp(path.join(root,'VibeDays.app'),path.join(install,'VibeDays.app'),{recursive:true});
  t.after(async()=>{ const relative=path.relative(parent,directory); assert.ok(relative&&!relative.startsWith('..')&&!path.isAbsolute(relative)); await fs.rm(directory,{recursive:true,force:true,maxRetries:10,retryDelay:100}); });
  return {directory,install,runtime,controller:path.join(install,'app','desktop-controller.mjs'),executable:process.platform==='win32'?path.join(install,'VibeDays.exe'):path.join(install,'VibeDays.app','Contents','MacOS','VibeDays')};
}
async function request(f,extra={}) {
  // Exercise the shipped runtime. A WindowsApps-hosted test runner can spend
  // longer than the native version-probe deadline merely activating its own
  // package, which is unrelated to the bundled application's lifecycle.
  const node=process.platform==='win32'?path.join(root,'runtime','node.exe'):process.execPath;
  const file=path.join(f.runtime,'request.json'); await fs.writeFile(file,JSON.stringify({version:1,node,controller:f.controller,runtimeRoot:f.runtime,...extra})); return file;
}
async function fixtureTrace(f) {
  const names = await fs.readdir(f.runtime).catch(() => []);
  const worker = await fs.readFile(path.join(f.runtime, 'worker-trace.jsonl'), 'utf8').catch(() => '');
  const report = await fs.readFile(path.join(f.runtime, 'native-self-test.json'), 'utf8').then(JSON.parse).catch(() => null);
  return { native_lease_written: names.some(name => /^native-tray-\d+\.json$/.test(name)), worker: worker.trim().split('\n').filter(Boolean).map(JSON.parse), native_report: report && { phase: report.phase, workerExitCode: report.workerExitCode, shutdownAttempts: report.shutdownAttempts } };
}

test('native sources implement a tray-only menu with no ordinary window',async()=>{
  const windows=await fs.readFile(path.join(root,'desktop','windows','VibeDays.cs'),'utf8');
  assert.match(windows,/class TrayApplication : ApplicationContext/); assert.match(windows,/new NotifyIcon\(\)/);
  assert.doesNotMatch(windows,/new Form\s*\(|MessageBox\./); assert.match(windows,/MouseButtons.Left/);
  const mac=await fs.readFile(path.join(root,'desktop','macos','VibeDays.m'),'utf8');
  assert.match(mac,/NSStatusBar/); assert.doesNotMatch(mac,/NSWindow.*alloc|NSAlert/); assert.match(mac,/applicationShouldTerminate/);
  const plist=await fs.readFile(path.join(root,'desktop','macos','Info.plist'),'utf8'); assert.match(plist,/<key>LSUIElement<\/key><true\/>/);
});

test('Windows native startup uses English until the shared worker confirms a renderable language', async () => {
  const windows = await fs.readFile(path.join(root, 'desktop', 'windows', 'VibeDays.cs'), 'utf8');
  assert.match(windows, /private bool chinese = false;/);
  assert.doesNotMatch(windows, /CurrentUICulture/);
  assert.match(windows, /if \(type == "locale"\).*chinese = .*Convert\.ToString\(item\) == "zh"/);
});

test('the current platform launcher is a native GUI executable', {skip:!supported},async()=>{
  await fs.access(target).catch(()=>{throw new Error('Build the native launcher once with node scripts/build-desktop.mjs before running native/release tests.');}); const bytes=await fs.readFile(target);
  if(process.platform==='win32') { assert.equal(bytes.subarray(0,2).toString(),'MZ'); const pe=bytes.readUInt32LE(0x3c); assert.equal(bytes.readUInt16LE(pe+24+68),2); }
  else { assert.ok([0xfeedfacf,0xcffaedfe,0xcafebabe,0xbebafeca].includes(bytes.readUInt32LE(0))); assert.ok((await fs.stat(target)).mode&0o111); }
  assert.equal(bytes.includes(Buffer.from(root,'utf8')),false); assert.equal(bytes.includes(Buffer.from(root,'utf16le')),false);
});

test('Windows native dispatch opens selected Chrome outside its job and rejects unknown executables', {skip:process.platform!=='win32',timeout:30000}, async t => {
  const began = Date.now();
  const f=await fixture(t), marker=path.join(f.runtime,'browser-request.json'), probe=path.join(f.install,'chrome.exe'), source=path.join(f.install,'BrowserProbe.cs');
  await fs.writeFile(source, `using System.IO; class BrowserProbe { static void Main(string[] args) { File.WriteAllText(${JSON.stringify(marker)}, args[0]); } }`);
  const compiler=path.join(process.env.WINDIR||'C:\\Windows','Microsoft.NET','Framework64','v4.0.30319','csc.exe');
  const compiled=await execute(compiler,['/nologo','/target:winexe','/out:'+probe,source]); assert.equal(compiled.code,0,compiled.output);
  const url='http://127.0.0.1:4318/#aidiary-action=synthetic-token';
  await fs.writeFile(f.controller, `import fs from 'node:fs';import readline from 'node:readline';const note=event=>fs.appendFileSync(${JSON.stringify(path.join(f.runtime, 'worker-trace.jsonl'))},JSON.stringify({at:Date.now(),...event})+'\\n');note({stage:'worker-started'});process.on('exit',code=>note({stage:'worker-exited',code}));const send=v=>process.stdout.write(JSON.stringify(v)+'\\n');const id='11111111-1111-4111-8111-111111111111';let step=0;send({type:'runtime',runtimeRoot:${JSON.stringify(f.runtime)}});send({type:'launch',id,action:'browser',browser:'chrome',target:${JSON.stringify(url)},executable:${JSON.stringify(probe)}});const input=readline.createInterface({input:process.stdin});input.on('line',line=>{const v=JSON.parse(line);note({stage:'native-command',command:v.command,ok:v.ok});if(v.command==='shutdown'){send({type:'exit',code:0});input.close();process.exit(0);}if(v.command!=='native-result')process.exit(20);if(step++===0){if(!v.ok)process.exit(21);send({type:'launch',id,action:'browser',browser:'chrome',target:${JSON.stringify(url)},executable:process.execPath});}else{if(v.ok)process.exit(22);send({type:'status',state:'running',message:'Selected browser dispatch verified'});}});`);
  const result=await execute(f.executable,['--self-test','--request',await request(f)]); assert.equal(result.code,0,JSON.stringify({ output: result.output, trace: await fixtureTrace(f) }));
  const deadline=Date.now()+5000; while(Date.now()<deadline) { try { if(await fs.readFile(marker,'utf8')===url) return; } catch {} await new Promise(resolve=>setTimeout(resolve,50)); }
  assert.fail('The detached browser did not receive the complete diary URL: ' + JSON.stringify({ elapsed_ms: Date.now() - began, trace: await fixtureTrace(f) }));
});

test('real native tray has no visible windows, retains its PID lease, and waits for safe worker exit',{skip:!supported,timeout:30000},async t=>{
  const f=await fixture(t),marker=path.join(f.runtime,'observed.json');
  await fs.writeFile(f.controller,`import fs from 'node:fs/promises';import path from 'node:path';import readline from 'node:readline';
const r=JSON.parse(await fs.readFile(process.argv[3],'utf8')),send=v=>process.stdout.write(JSON.stringify(v)+'\\n');
const pid=Number(process.env.VIBEDAYS_NATIVE_PID),lease=path.join(r.runtimeRoot,'native-tray-'+pid+'.json');
if(!Number.isInteger(pid)||pid<1)process.exit(17);const saved=JSON.parse(await fs.readFile(lease,'utf8'));if(saved.pid!==pid)process.exit(18);
send({type:'locale',locale:'zh'});send({type:'status',state:'running',message:'Synthetic service ready'});
const input=readline.createInterface({input:process.stdin});input.on('line',async line=>{const command=JSON.parse(line);if(command.command!=='shutdown')process.exit(19);const began=Date.now();send({type:'status',state:'draining',message:'Synthetic work is draining'});await new Promise(resolve=>setTimeout(resolve,350));await fs.writeFile(${JSON.stringify(marker)},JSON.stringify({pid,began,finished:Date.now()}));send({type:'exit',code:0});input.close();process.exit(0);});input.on('close',()=>{setTimeout(()=>process.exit(0),500).unref();});`);
  const result=await execute(f.executable,['--self-test','--request',await request(f)]); assert.equal(result.code,0,result.output);
  const observed=JSON.parse(await fs.readFile(marker,'utf8')); assert.ok(observed.finished-observed.began>=300);
  const report=JSON.parse(await fs.readFile(path.join(f.runtime,'native-self-test.json'),'utf8')); assert.equal(report.visibleWindows,0,JSON.stringify(report)); assert.deepEqual(report.actions,['open','open-config','shutdown']); assert.equal(report.shutdownAttempts,1);
  await assert.rejects(fs.access(path.join(f.runtime,'native-tray-'+observed.pid+'.json')),{code:'ENOENT'});
});

test('a transient repeated-open tray exits without sending shutdown to the owner',{skip:!supported,timeout:30000},async t=>{
  const f=await fixture(t),marker=path.join(f.runtime,'unexpected-command');
  await fs.writeFile(f.controller,`import fs from 'node:fs';const note=stage=>fs.appendFileSync(${JSON.stringify(path.join(f.runtime, 'worker-trace.jsonl'))},JSON.stringify({at:Date.now(),stage})+'\\n');note('worker-started');process.on('exit',()=>note('worker-exited'));process.stdin.on('data',()=>fs.writeFileSync(${JSON.stringify(marker)},'unexpected'));process.stdout.write(JSON.stringify({type:'reused',url:'http://127.0.0.1:43219/'})+'\\n');setTimeout(()=>process.exit(0),120);`);
  const began = Date.now();
  let result;
  try { result = await execute(f.executable,['--request',await request(f)]); }
  catch (error) { t.diagnostic('Repeated-open timeout phase: ' + JSON.stringify({ elapsed_ms: Date.now() - began, trace: await fixtureTrace(f) })); throw error; }
  t.diagnostic('Repeated-open timing: ' + JSON.stringify({ elapsed_ms: Date.now() - began, trace: await fixtureTrace(f) }));
  assert.equal(result.code,0,result.output); await assert.rejects(fs.access(marker),{code:'ENOENT'});
});

// The overall fixture includes cold native startup before its unchanged
// two-second quit watchdog begins.
test('worker errors during quit cannot reset the deadline or require another click',{skip:!supported,timeout:30000},async t=>{
  const f=await fixture(t);
  await fs.writeFile(f.controller,`import readline from 'node:readline';const send=v=>process.stdout.write(JSON.stringify(v)+'\\n');let attempts=0;send({type:'status',state:'running',message:'Synthetic ready'});const input=readline.createInterface({input:process.stdin});input.on('line',line=>{if(JSON.parse(line).command!=='shutdown')process.exit(19);if(++attempts===1){send({type:'status',state:'error',message:'Synthetic retry'});}else{send({type:'exit',code:0});process.exit(0);}});`);
  const result=await execute(f.executable,['--self-test','--request',await request(f)]);assert.equal(result.code,0,result.output);
  const report=JSON.parse(await fs.readFile(path.join(f.runtime,'native-self-test.json'),'utf8')); assert.equal(report.shutdownAttempts,1);
  if(process.platform==='darwin'){assert.equal(report.finished,false);assert.equal(report.workerExited,false);assert.equal(report.workerExitCode,null);}
});

test('native launcher rejects a request that redirects its controller',{skip:!supported,timeout:30000},async t=>{
  const f=await fixture(t),marker=path.join(f.runtime,'unexpected'); await fs.writeFile(f.controller,`import fs from 'node:fs';fs.writeFileSync(${JSON.stringify(marker)},'unexpected');`);
  const result=await execute(f.executable,['--self-test','--request',await request(f,{controller:path.join(f.directory,'foreign.mjs')})]);assert.equal(result.code,1,result.output);await assert.rejects(fs.access(marker),{code:'ENOENT'});
});

test('native menu actions forward open, open-config and safe shutdown to the shared worker',{skip:!supported,timeout:30000},async t=>{
  const f=await fixture(t),marker=path.join(f.runtime,'menu-actions.json');
  await fs.writeFile(f.controller,`import fs from 'node:fs/promises';import readline from 'node:readline';const commands=[];const send=v=>process.stdout.write(JSON.stringify(v)+'\\n');send({type:'status',state:'running',message:'Synthetic ready'});const input=readline.createInterface({input:process.stdin});input.on('line',async line=>{const command=JSON.parse(line).command;commands.push(command);if(command==='shutdown'){await fs.writeFile(${JSON.stringify(marker)},JSON.stringify(commands));send({type:'exit',code:0});process.exit(0);}});`);
  const result=await execute(f.executable,['--self-test','--self-test-menu','--request',await request(f)]);assert.equal(result.code,0,result.output);assert.deepEqual(JSON.parse(await fs.readFile(marker,'utf8')),['open','open-config','pause','resume','shutdown']);
  if (process.platform === 'win32') {
    const report = JSON.parse(await fs.readFile(path.join(f.runtime, 'native-self-test.json'), 'utf8'));
    assert.deepEqual(report.menuItems, ['Open diary', 'Open configuration file', 'Pause background work', 'Restart service', 'Quit service']);
  }
});

// This covers two cold .NET launcher starts, rather than only the shutdown
// deadline. Parallel release tests and Defender can delay those starts.
for (const blocked of [false, true]) test(`Windows restart menu replaces the native owner and worker after ${blocked ? 'watchdog cancellation' : 'graceful shutdown'}`, { skip: process.platform !== 'win32', timeout: 45000 }, async t => {
  const began = Date.now(), timings = {};
  const f = await fixture(t), bootsFile = path.join(f.runtime, 'boots.jsonl'), stopsFile = path.join(f.runtime, 'stops.jsonl');
  timings.fixture_ms = Date.now() - began;
  t.after(() => t.diagnostic('Synthetic restart timing: ' + JSON.stringify({ ...timings, total_ms: Date.now() - began })));
  await fs.writeFile(f.controller, `import fs from 'node:fs';import readline from 'node:readline';import {spawn} from 'node:child_process';
const bootsFile=${JSON.stringify(bootsFile)},stopsFile=${JSON.stringify(stopsFile)};
const previous=fs.existsSync(bootsFile)?fs.readFileSync(bootsFile,'utf8').trim().split('\\n').map(JSON.parse):[];
if(previous.length>1)process.exit(30);
const replacement=process.env.VIBEDAYS_DESKTOP_RESTART==='1';
if(replacement!==!!previous.length)process.exit(31);
const helper=!replacement?spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{windowsHide:true,stdio:'ignore'}):null;
fs.appendFileSync(bootsFile,JSON.stringify({worker:process.pid,nativePid:Number(process.env.VIBEDAYS_NATIVE_PID),helper:helper?.pid,source:process.env.VIBEDAYS_DESKTOP_SOURCE,at:Date.now()})+'\\n');
const send=v=>process.stdout.write(JSON.stringify(v)+'\\n');
send({type:'runtime',runtimeRoot:${JSON.stringify(f.runtime)},sourceId:'cursor-restart-fixture'});
send({type:'locale',locale:${JSON.stringify(blocked ? 'en' : 'zh')}});send({type:'status',state:'running',message:'Synthetic ready'});
readline.createInterface({input:process.stdin}).on('line',async line=>{
  if(JSON.parse(line).command!=='shutdown')process.exit(33);
  if(!replacement && ${blocked}){send({type:'status',state:'error',message:'Synthetic blocked shutdown'});while(true){}}
  if(!replacement)await new Promise(resolve=>setTimeout(resolve,350));
  fs.appendFileSync(stopsFile,JSON.stringify({nativePid:Number(process.env.VIBEDAYS_NATIVE_PID),at:Date.now()})+'\\n');process.exit(0);
});`);
  const launched = Date.now();
  const result = await execute(f.executable, ['--self-test', '--self-test-restart', '--request', await request(f)], 30000);
  timings.initial_owner_ms = Date.now() - launched;
  assert.equal(result.code, 0, result.output);
  let boots, report, stops;
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    try {
      boots = (await fs.readFile(bootsFile, 'utf8')).trim().split('\n').map(JSON.parse);
      stops = (await fs.readFile(stopsFile, 'utf8')).trim().split('\n').map(JSON.parse);
      report = JSON.parse(await fs.readFile(path.join(f.runtime, 'native-self-test.json'), 'utf8'));
      if (boots.length === 2 && report.nativePid === boots[1].nativePid && stops.some(row => row.nativePid === boots[1].nativePid)) {
        try { process.kill(boots[1].nativePid, 0); } catch (error) { if (error.code === 'ESRCH') break; throw error; }
      }
    } catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(boots?.length, 2, 'Exactly one replacement must start.');
  timings.replacement_ms = Date.now() - launched - timings.initial_owner_ms;
  assert.equal(report.nativePid, boots[1].nativePid); assert.equal(report.restartLaunch, true);
  assert.equal(boots[1].source, 'cursor-restart-fixture');
  assert.notEqual(boots[0].nativePid, boots[1].nativePid); assert.notEqual(boots[0].worker, boots[1].worker);
  assert.deepEqual(report.menuItems, blocked ? ['Open diary', 'Open configuration file', 'Pause background work', 'Restart service', 'Quit service'] : ['打开日记', '打开配置文件', '暂停后台任务', '重启服务', '退出服务']);
  assert.equal(report.visibleWindows, 0); assert.equal(report.shutdownAttempts, 1);
  if (!blocked) assert.ok(boots[1].at >= stops.find(row => row.nativePid === boots[0].nativePid).at, 'The replacement must wait for old work to stop.');
  for (const pid of [boots[0].nativePid, boots[0].worker, boots[0].helper, boots[1].nativePid, boots[1].worker]) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  await assert.rejects(fs.access(path.join(f.runtime, 'native-tray-' + boots[1].nativePid + '.json')), { code: 'ENOENT' });
});

test('native watchdog kills a blocked worker and its grandchild within the total quit budget', { skip: !supported, timeout: 45000 }, async t => {
  const f = await fixture(t), marker = path.join(f.runtime, 'tree.json');
  await fs.writeFile(f.controller, `import fs from 'node:fs';import {spawn} from 'node:child_process';import readline from 'node:readline';
const helper=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{windowsHide:true,stdio:'ignore'});
fs.writeFileSync(${JSON.stringify(marker)},JSON.stringify({worker:process.pid,helper:helper.pid}));
process.stdout.write(JSON.stringify({type:'status',state:'running',message:'ready'})+'\\n');
readline.createInterface({input:process.stdin}).on('line',()=>{while(true){}});`);
  const result = await execute(f.executable, ['--self-test', '--request', await request(f)], 30000);
  assert.equal(result.code, 0, result.output);
  const tree = JSON.parse(await fs.readFile(marker)), report = JSON.parse(await fs.readFile(path.join(f.runtime, 'native-self-test.json')));
  const elapsed = Date.now() - Date.parse(report.quitStartedAt);
  t.diagnostic('Forced native quit elapsed: ' + elapsed + ' ms; worker and grandchild must both be gone.');
  assert.ok(elapsed >= 1800 && elapsed < 2350, 'quit elapsed ' + elapsed);
  for (const pid of [tree.worker, tree.helper]) {
    if(process.platform==='win32'){assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});continue;}
    // macOS can expose a terminated zombie PID until launchd reaps it. Signal 0
    // alone tests PID allocation, not whether a descendant can still run.
    let state='';
    do {
      const observed=spawnSync('/bin/ps',['-o','stat=','-p',String(pid)],{encoding:'utf8'});
      state=observed.stdout.trim();
      if(observed.status===1 && !state || /^Z/.test(state))break;
      await new Promise(resolve=>setTimeout(resolve,10));
    } while(Date.now()-Date.parse(report.quitStartedAt)<2350);
    t.diagnostic('macOS owned PID '+pid+' after quit: '+(state||'reaped'));
    assert.ok(!state || /^Z/.test(state),'Live owned process survived quit: '+pid+' '+state);
  }
  // The old tray lease is intentionally retained after forced termination. It
  // must not prevent the same installation from opening and exiting again.
  await fs.writeFile(f.controller, `import readline from 'node:readline';process.stdout.write(JSON.stringify({type:'status',state:'running'})+'\\n');readline.createInterface({input:process.stdin}).on('line',()=>process.exit(0));`);
  assert.equal((await execute(f.executable, ['--self-test', '--request', await request(f)])).code, 0);
});

test('native external dispatch rejects non-loopback URLs and acknowledges failure without opening a window', {skip:process.platform!=='win32',timeout:30000}, async t => {
  const f = await fixture(t), marker = path.join(f.runtime, 'dispatch.json');
  await fs.writeFile(f.controller, `import fs from 'node:fs';import readline from 'node:readline';const id='11111111-2222-4333-8444-555555555555';const send=v=>process.stdout.write(JSON.stringify(v)+'\\n');readline.createInterface({input:process.stdin}).on('line',line=>{const v=JSON.parse(line);if(v.command==='native-result'){fs.writeFileSync(${JSON.stringify(marker)},JSON.stringify(v));send({type:'status',state:'running'});}else if(v.command==='shutdown')process.exit(0);});send({type:'launch',id,action:'browser',target:'https://outside.example/'});`);
  assert.equal((await execute(f.executable,['--self-test','--request',await request(f)])).code,0);
  const result=JSON.parse(await fs.readFile(marker)); assert.equal(result.ok,false); assert.equal(result.command,'native-result');
});
