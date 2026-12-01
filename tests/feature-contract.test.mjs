import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { scriptsRoot } from '../shared/paths.mjs';
import { discoverModules } from '../shared/discovery.mjs';
import { copyRuntimeInstall } from './helpers/install.mjs';
import { getFeatureCommands } from '../app/modules.mjs';

async function fixture(t) {
  const parent = path.join(scriptsRoot, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'feature-contract-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test('adding one feature directory contributes settings, menu, commands, HTTP, browser assets and synchronized data', async t => {
  const root = await fixture(t), scripts = path.join(root, 'AIdiaryScripts');
  await copyRuntimeInstall(scripts);
  const directory = path.join(scripts, 'features', 'probe'); await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, 'index.mjs'), `let calls=0; export default {
    id:'probe',contractVersion:1,enabledSetting:'probeEnabled',
    settings:{probeEnabled:{scope:'shared',type:'boolean',default:false},probeAutoRead:{scope:'source',type:'boolean',default:false}},
    menu:({settings})=>[{number:91,name:'Probe',action:settings.probeEnabled?'probe-disable':'probe-enable',description:'Synthetic extension'}],
    commands:{'probe-enable':{settingPatch:{probeEnabled:true}},'probe-disable':{settingPatch:{probeEnabled:false}},'probe-compute':{write:true,run:async()=>({calls:++calls})}},
    http:[{method:'GET',path:'/api/probe',handler:async()=>({evidence:'synthetic',calls:++calls})}],
    assets:[{path:'/extensions/probe/index.js',file:new URL('./browser.js',import.meta.url),type:'text/javascript'}],
    browser:{id:'probe',module:'/extensions/probe/index.js',styles:[]},
    userDataSync:{match:value=>value==='probe/items.json',load:()=>import('./data.mjs')}
  };`);
  await fs.writeFile(path.join(directory, 'browser.js'), 'export function mount(){return {configure(){}};}\n');
  await fs.writeFile(path.join(directory, 'data.mjs'), `import fs from 'node:fs/promises';import path from 'node:path';
    export async function list(_config,root){return await fs.stat(path.join(root,'probe/items.json')).then(()=>['probe/items.json'],()=>[]);}
    export function validate(_file,value){if(value?.schema_version!==1)throw new Error('invalid synthetic data');return value;}
    export function merge(_file,a,b){return b||a;}`);
  const local = path.join(scripts, '.local'); await fs.mkdir(local, { recursive: true });
  await fs.mkdir(path.join(root, 'AIdiaryData'));
  await fs.writeFile(path.join(local, 'config.json'), JSON.stringify({ sourceId:'imported-probe',sourceKind:'imported',recordAdapter:'imported-records',writerId:'synthetic-writer',port:4318,syncIntervalMs:0,codexHome:path.join(local,'history'),codexExe:'not-invoked' }));
  const load = relative => import(pathToFileURL(path.join(scripts, relative)).href);
  const { runAgentCommand } = await load('agent.mjs');
  assert.deepEqual(await runAgentCommand(['probe-compute']), {state:'disabled',enabled:false,feature:'probe'});
  const menu = (await runAgentCommand(['menu'])).capabilities;
  assert.equal(menu.find(row => row.action === 'probe-enable').number, 91);
  assert.deepEqual(menu.slice(-4).map(row => row.action), ['skill-behavior', 'update-scripts', 'visual-scheme', 'service'], 'management and service controls follow all installed module actions');
  assert.equal((await runAgentCommand(['probe-enable'])).settings.probeEnabled, true);
  assert.equal((await runAgentCommand(['91'])).settings.probeEnabled, false);
  assert.equal((await runAgentCommand(['settings','--set',JSON.stringify({probeAutoRead:true})])).settings.probeAutoRead,true);
  assert.equal((await runAgentCommand(['settings'])).settings.probeAutoRead,true);
  const { loadConfig } = await load('core/common.mjs'), config = await loadConfig();
  config.port = 0;
  const { startServer } = await load('app/server.mjs');
  const server = await startServer(config, { openBrowser:false, api:{getStatus:async()=>({state:'idle'})} });
  try {
    const extensions = await fetch(server.url+'/api/extensions').then(response=>response.json());
    assert.ok(extensions.extensions.some(extension=>extension.id==='probe'));
    assert.deepEqual(await fetch(server.url+'/api/probe').then(response=>response.json()), {enabled:false,viewOnly:false});
    await runAgentCommand(['probe-enable']);
    assert.deepEqual(await runAgentCommand(['probe-compute']), {calls:1});
    assert.deepEqual(await fetch(server.url+'/api/probe').then(response=>response.json()), {evidence:'synthetic',calls:2});
    assert.match(await fetch(server.url+'/extensions/probe/index.js').then(response=>response.text()), /export function mount/);
    await fs.mkdir(path.join(config.dataRoot,'probe'),{recursive:true});
    await fs.writeFile(path.join(config.dataRoot,'probe','items.json'),JSON.stringify({schema_version:1,items:['synthetic']}));
    const {captureUserData,isUserDataPath}=await load('core/user-data-sync.mjs');
    assert.equal(isUserDataPath(config,'probe/items.json'),true);
    assert.ok((await captureUserData(config)).files.some(file=>file.path==='probe/items.json'));
    const remote=path.join(root,'remote.git'),seed=path.join(root,'seed');await fs.mkdir(seed);
    const git=(args,cwd=root)=>{const result=spawnSync('git',['-c','safe.directory='+cwd.replaceAll('\\','/'),'-c','user.name=Feature tests','-c','user.email=tests@localhost','-c','commit.gpgSign=false',...args],{cwd,encoding:'utf8',windowsHide:true,env:{...process.env,TEMP:root,TMP:root,TMPDIR:root}});assert.equal(result.status,0,result.stderr);};
    git(['init','--bare','--initial-branch=main',remote]);git(['init','--initial-branch=main'],seed);
    await fs.writeFile(path.join(seed,'README.md'),'Synthetic feature sync fixture\n');
    git(['add','README.md'],seed);git(['commit','-m','Seed fixture'],seed);git(['remote','add','origin',remote],seed);git(['push','origin','main'],seed);
    const {runSync,readRemoteSnapshot}=await load('core/sync.mjs');
    config.dataRemote=remote;
    const uploaded=await runSync(config);assert.equal(uploaded.state,'synced',JSON.stringify(uploaded));assert.equal(uploaded.pending,false);
    const snapshot=await readRemoteSnapshot(config);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(snapshot.root,'probe/items.json'),'utf8')),{schema_version:1,items:['synthetic']});
  } finally { await server.close(); }
});

test('discovery rejects duplicate identities and incompatible contract versions', async t => {
  const root = await fixture(t);
  for(const [name,id,version] of [['one','same',1],['two','same',1]]) { await fs.mkdir(path.join(root,name)); await fs.writeFile(path.join(root,name,'index.mjs'),`export default {id:'${id}',contractVersion:${version}};`); }
  await assert.rejects(discoverModules(root,'feature'),{code:'MODULE_ID_CONFLICT'});
  const other=path.join(root,'unsupported');await fs.mkdir(path.join(other,'new'),{recursive:true});
  await fs.writeFile(path.join(other,'new','index.mjs'),"export default {id:'new',contractVersion:2};");
  await assert.rejects(discoverModules(other,'feature'),{code:'MODULE_CONTRACT_VERSION'});
});

test('extension commands cannot replace core commands, aliases or another extension', () => {
  for (const featureModules of [
    [{commands:{read:{settingPatch:{}}}}],
    [{commands:{probe:{aliases:['settings'],settingPatch:{}}}}],
    [{commands:{probe:{}}},{commands:{probe:{}}}],
  ]) assert.throws(()=>getFeatureCommands({featureModules}),{code:'MODULE_COMMAND_CONFLICT'});
});

test('an overly broad feature matcher cannot claim preferences or another source publication', async t => {
  const root=await fixture(t),scripts=path.join(root,'AIdiaryScripts');await copyRuntimeInstall(scripts);
  const directory=path.join(scripts,'features','broad');await fs.mkdir(directory,{recursive:true});
  await fs.writeFile(path.join(directory,'index.mjs'),`export default {id:'broad',contractVersion:1,userDataSync:{match:value=>value.endsWith('.json'),load:()=>import('./data.mjs')}};`);
  await fs.writeFile(path.join(directory,'data.mjs'),`export const list=async()=>[];export const validate=(_file,value)=>value;export const merge=(_file,a,b)=>b||a;`);
  const {isUserDataPath,validateUserDataDocument}=await import(pathToFileURL(path.join(scripts,'core/user-data-sync.mjs')).href);
  assert.throws(()=>isUserDataPath({sourceId:'one'},'sources/other/source.json'),{code:'SYNC_USER_DATA_CONFLICT'});
  assert.throws(()=>validateUserDataDocument('preferences.json',{schema_version:1}),{code:'SYNC_USER_DATA_CONFLICT'});
  assert.throws(()=>isUserDataPath({sourceId:'one'},'features/unclaimed/items.json'),{code:'SYNC_USER_DATA_CONFLICT'});
});

test('source-owned extensions cannot capture or merge another source even when their list returns it', async t => {
  const root = await fixture(t), scripts = path.join(root, 'AIdiaryScripts'); await copyRuntimeInstall(scripts);
  const directory = path.join(scripts, 'features', 'scoped'); await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, 'index.mjs'), `export default { id:'scoped',contractVersion:1,userDataSync:{match:value=>/^features\\/scoped\\/sources\\/[a-z-]+\\.json$/.test(value),ownsSource:(value,source)=>value==='features/scoped/sources/'+source+'.json',load:()=>import('./data.mjs')} };`);
  await fs.writeFile(path.join(directory, 'data.mjs'), `import fs from 'node:fs/promises';import path from 'node:path';
    export async function list(_config,root){return (await fs.readdir(path.join(root,'features/scoped/sources')).catch(error=>{if(error.code==='ENOENT')return [];throw error;})).map(name=>'features/scoped/sources/'+name);}
    export function validate(file,value){if(value?.schema_version!==1||file!=='features/scoped/sources/'+value.source_id+'.json')throw new Error('invalid source');return value;}
    export const merge=(_file,a,b)=>b||a;`);
  const dataRoot = path.join(root, 'data'), runtimeRoot = path.join(root, 'runtime'), remote = path.join(root, 'incoming');
  await fs.mkdir(path.join(dataRoot, 'features/scoped/sources'), { recursive: true }); await fs.mkdir(remote);
  for (const source of ['one', 'two']) await fs.writeFile(path.join(dataRoot, 'features/scoped/sources', source + '.json'), JSON.stringify({ schema_version: 1, source_id: source, items: [source] }));
  const config = { workspaceRoot: root, scriptsRoot: scripts, dataRoot, runtimeRoot, sourceId: 'one' };
  const { captureUserData, mergeUserDataCapture, isUserDataPath } = await import(pathToFileURL(path.join(scripts, 'core/user-data-sync.mjs')).href);
  const captured = await captureUserData(config); assert.deepEqual(captured.files.map(file => file.path), ['features/scoped/sources/one.json']);
  assert.equal(isUserDataPath(config, 'features/scoped/sources/two.json'), false);
  const foreign = { path: 'features/scoped/sources/two.json', bytes: await fs.readFile(path.join(dataRoot, 'features/scoped/sources/two.json')) };
  await assert.rejects(mergeUserDataCapture(config, { files: [foreign] }, remote), { code: 'SYNC_USER_DATA_SCOPE' });
});
