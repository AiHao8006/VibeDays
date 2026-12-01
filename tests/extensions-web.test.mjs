import test from 'node:test';
import assert from 'node:assert/strict';
import {createExtensionHost} from '../web/extensions.js';

test('initialConfiguration resolves after every initial module has configured without blocking their configure hooks',async()=>{
 const pending=Promise.withResolvers(),order=[];let ready;
 const host={document:{head:{append(){}},createElement:()=>({})},api:async()=>({extensions:[{id:'first',module:'/first'},{id:'second',module:'/second'}]})};
 const extensions=createExtensionHost(host,{importModule:async module=>({mount(featureHost){ready??=featureHost.initialConfiguration;assert.equal(featureHost.initialConfiguration,ready);return {async configure(){order.push(module);if(module==='/second')await pending.promise;}};}})});
 await extensions.load();let finished=false;ready.then(()=>{finished=true;});
 const configuration=extensions.configure({},'2026-11-25');await new Promise(resolve=>setImmediate(resolve));
 assert.deepEqual(order,['/first','/second']);assert.equal(finished,false);
 pending.resolve();await configuration;await ready;assert.equal(finished,true);
});
function fixture(descriptors=[{id:'fixture',module:'/extensions/fixture/index.js',styles:['/extensions/fixture/style.css']}]){
 const events=[],links=[],scroll={clientHeight:800,scrollTop:0,scrollLeft:12};
 const api={configure:async(settings,date)=>{events.push(['configure',settings,date]);return settings.enabled;},poll:async date=>events.push(['poll',date]),height:()=>132,position:context=>events.push(['position',context]),normalizeAnchor:anchor=>anchor.legacy?{...anchor,extension:'fixture'}:null,projectContext:(_node,id,name)=>events.push(['project',id,name]),hasProjectActions:()=>true,containsTarget:node=>node==='feature-target',languageChanged:()=>events.push(['language']),refresh:()=>events.push(['refresh']),dismiss:()=>events.push(['dismiss']),statusLabels:()=>({stages:{fixture:'Fixture stage'},modelStages:{fixture:'Fixture model'},units:{records:'fixture records'},modelAttemptStages:['fixture']})};
 const host={document:{head:{append:link=>links.push(link)},createElement:tag=>({tag})},scroll,api:async path=>{assert.equal(path,'/api/extensions');return{extensions:descriptors};},today:()=>'2026-10-15',projectView:()=>false};
 const extensions=createExtensionHost(host,{importModule:async path=>{events.push(['import',path]);return{mount:()=>api};}});return{extensions,events,links,scroll};
}
test('browser discovers an arbitrary feature and routes settings, lifecycle, project actions and status labels',async()=>{const f=fixture();await f.extensions.load();assert.equal(f.links[0].href,'/extensions/fixture/style.css');assert.equal(await f.extensions.configure({enabled:true},'2026-10-15'),true);await f.extensions.poll('2026-10-15');f.extensions.projectContext({},'project','Project');f.extensions.languageChanged();f.extensions.refresh();f.extensions.dismiss();assert.equal(f.extensions.hasProjectActions(),true);assert.equal(f.extensions.containsTarget('feature-target'),true);assert.equal(f.extensions.height({view:'main'}),132);assert.equal(f.extensions.layoutKey({}),'fixture:132');assert.equal(f.extensions.statusLabels().stages.fixture,'Fixture stage');assert.equal(f.extensions.statusLabels().modelStages.fixture,'Fixture model');assert.deepEqual(f.extensions.statusLabels().modelAttemptStages,['fixture']);assert.ok(f.events.some(event=>event[0]==='project'&&event[1]==='project'));});
test('extension layout and legacy normalization preserve reading position across main/project layouts',async()=>{const f=fixture();await f.extensions.load();f.extensions.position({top:1000,width:1280,context:{view:'main'}});assert.equal(f.extensions.readingAnchor(500),null);const anchor=f.extensions.readingAnchor(1066);assert.equal(anchor.extension,'fixture');assert.equal(anchor.fraction,.5);assert.equal(f.extensions.restoreAnchor(anchor),true);assert.equal(f.scroll.scrollTop,666);assert.equal(f.scroll.scrollLeft,12);const normalized=f.extensions.normalizeAnchor({...anchor,extension:undefined,legacy:true});assert.equal(normalized.extension,'fixture');assert.equal(f.extensions.restoreAnchor({...anchor,extension:'missing'}),false);});
test('browser rejects duplicate or malformed installed extension identities',async()=>{await assert.rejects(fixture([{id:'fixture',module:'/one'},{id:'fixture',module:'/two'}]).extensions.load(),/BROWSER_EXTENSION_INVALID/);await assert.rejects(fixture([{id:'../escape',module:'/one'}]).extensions.load(),/BROWSER_EXTENSION_INVALID/);});

test('bubble decoration is generic, cleans up before reuse and isolates a failed extension', async () => {
  const events = [], node = {};
  const host = { document: { head: { append() {} } }, api: async () => ({ extensions: [{ id: 'one', module: '/one' }, { id: 'two', module: '/two' }] }), diagnostic: (...args) => events.push(args) };
  const extensions = createExtensionHost(host, { importModule: async url => ({ mount: () => ({ decorateBubble(context) { assert.equal(context.card, node); if (url === '/two') throw new Error('isolated'); events.push('decorated'); return () => events.push('cleaned'); } }) }) });
  await extensions.load(); extensions.decorateBubble({ card: node });
  assert.equal(events[0], 'decorated'); assert.equal(events[1][0], 'extension-decoration-failed');
  extensions.clearDecorations(); extensions.clearDecorations();
  assert.equal(events.filter(item => item === 'cleaned').length, 1);
});

test('a missing or false switch never imports browser execution code or polls its data', async () => {
  const calls = [], descriptor = { id: 'probe', module: '/probe', styles: [], enabledSetting: 'probeEnabled' };
  const extensions = createExtensionHost({ document: {}, api: async () => ({ extensions: [descriptor] }) }, {
    importModule: async () => { calls.push('import'); return { mount: () => ({ configure: settings => calls.push(settings.probeEnabled ? 'on' : 'off'), poll: () => calls.push('poll') }) }; },
  });
  await extensions.load(); await extensions.configure({}, '2026-10-15'); await extensions.poll(); assert.deepEqual(calls, []);
  await extensions.configure({ probeEnabled: true }); await extensions.poll(); assert.deepEqual(calls, ['import', 'on', 'poll']);
  await extensions.configure({ probeEnabled: false }); await extensions.poll(); assert.deepEqual(calls, ['import', 'on', 'poll', 'off']);
});

test('failed imports and async lifecycle calls are isolated from other optional modules', async () => {
  const calls = [], links = [];
  const descriptors = ['broken', 'rejecting', 'working'].map(id => ({ id, module: '/' + id, enabledSetting: id + 'Enabled', styles: ['/' + id + '.css'] }));
  const host = { document: { head: { append: link => links.push(link) }, createElement: () => ({ remove() { calls.push(['remove-style', this.href]); } }) }, api: async () => ({ extensions: descriptors }), diagnostic: (...args) => calls.push(args) };
  const extensions = createExtensionHost(host, { importModule: async url => {
    if (url === '/broken') throw new Error('import unavailable');
    return { mount: () => ({ configure() { calls.push(['configure', url]); if (url === '/rejecting') throw new Error('read failed'); }, async poll() { calls.push(['poll', url]); if (url === '/working') throw new Error('temporary'); } }) };
  } });
  await extensions.load(); assert.equal(links.length, 0);
  await extensions.configure({ brokenEnabled: true, rejectingEnabled: true, workingEnabled: true });
  assert.ok(calls.some(row => row[0] === 'configure' && row[1] === '/working'));
  assert.ok(calls.some(row => row[0] === 'remove-style' && row[1] === '/broken.css'));
  await extensions.poll();
  assert.equal(calls.filter(row => row[0] === 'poll' && row[1] === '/rejecting').length, 0);
  assert.equal(calls.filter(row => row[0] === 'poll' && row[1] === '/working').length, 1);
  assert.equal(calls.filter(row => row[0] === 'extension-lifecycle-failed').length, 3);
});

test('disable immediately removes decorations, layout and project actions without trusting feature callbacks', async () => {
  const calls = [], descriptor = { id: 'probe', module: '/probe', enabledSetting: 'probeEnabled' };
  const extensions = createExtensionHost({ document: {}, api: async () => ({ extensions: [descriptor] }), diagnostic: (...args) => calls.push(args), today: () => '2026-10-15', projectView: () => false, scroll: { clientHeight: 800, scrollLeft: 0 } }, {
    importModule: async () => ({ mount: () => ({
      configure: () => true, height: () => 120, position: () => calls.push('position'),
      decorateBubble: () => () => { calls.push('cleanup'); throw new Error('cleanup isolated'); },
      hasProjectActions: () => true, containsTarget: () => true,
      projectContext: () => calls.push('context'), refresh: () => calls.push('refresh'), languageChanged: () => calls.push('language'),
    }) }),
  });
  await extensions.load(); await extensions.configure({ probeEnabled: true }); extensions.position({ top: 100, width: 1000, context: {} }); extensions.decorateBubble({});
  assert.equal(extensions.readingAnchor(150).extension, 'probe');
  await extensions.configure({ probeEnabled: false });
  assert.equal(calls.filter(row => row === 'cleanup').length, 1); assert.equal(extensions.readingAnchor(150), null);
  assert.equal(extensions.height({}), 0); assert.equal(extensions.layoutKey({}), '');
  assert.equal(extensions.hasProjectActions(), false); assert.equal(extensions.containsTarget({}), false);
  const before = calls.length;
  extensions.projectContext({}, 'p', 'Project'); extensions.refresh(); extensions.languageChanged(); extensions.position({ top: 0, width: 1000, context: {} });
  assert.equal(calls.length, before);
  extensions.clearDecorations(); assert.equal(calls.filter(row => row === 'cleanup').length, 1);
});

test('throwing synchronous callbacks and disposal cannot block a healthy module or run cleanup twice', async () => {
  const calls = [], descriptors = ['bad', 'good'].map(id => ({ id, module: '/' + id, styles: ['/' + id + '.css'] }));
  const extensions = createExtensionHost({ document: { head: { append() {} }, createElement: () => ({ remove() { calls.push('style'); } }) }, api: async () => ({ extensions: descriptors }), diagnostic: () => { throw new Error('diagnostics unavailable'); } }, {
    importModule: async url => ({ mount: () => ({
      height() { if (url === '/bad') throw new Error('bad geometry'); return 100; },
      statusLabels() { if (url === '/bad') throw new Error('bad labels'); return { stages: { good: 'Good stage' } }; },
      hasProjectActions() { if (url === '/bad') throw new Error('bad menu'); return true; },
      dispose: async () => { calls.push('dispose'); if (url === '/bad') throw new Error('bad cleanup'); },
      decorateBubble: () => () => calls.push('decoration'),
    }) }),
  });
  await extensions.load(); assert.equal(extensions.height({}), 100); assert.equal(extensions.statusLabels().stages.good, 'Good stage'); assert.equal(extensions.hasProjectActions(), true);
  extensions.decorateBubble({}); await extensions.dispose(); await extensions.dispose();
  assert.equal(calls.filter(row => row === 'decoration').length, 2); assert.equal(calls.filter(row => row === 'dispose').length, 2); assert.equal(calls.filter(row => row === 'style').length, 2);
  assert.equal(extensions.height({}), 0);
});

test('background actions are a separate lazy capability and validate contributions', async () => {
  const descriptor = { id: 'probe', module: '/probe', enabledSetting: 'probeEnabled' }, contexts = [];
  const action = { id: 'visibility', label: 'Show companion', run() {} };
  const extensions = createExtensionHost({ document: {}, api: async () => ({ extensions: [descriptor] }) }, {
    importModule: async () => ({ mount: () => ({
      backgroundContextActions(context) { contexts.push(context); return [action, null, { id: 'invalid' }]; },
      contextActions() { throw new Error('Project actions must remain separate'); },
    }) }),
  });
  await extensions.load(); assert.deepEqual(extensions.backgroundContextActions({ surface: 'journal' }), []);
  await extensions.configure({ probeEnabled: true });
  assert.deepEqual(extensions.backgroundContextActions({ surface: 'journal' }), [action]);
  assert.equal(contexts[0].surface, 'journal');
  await extensions.configure({ probeEnabled: false }); assert.deepEqual(extensions.backgroundContextActions({ surface: 'journal' }), []);
});
