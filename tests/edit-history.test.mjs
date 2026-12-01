import test from 'node:test';
import assert from 'node:assert/strict';
import { createEditHistory } from '../web/edit-history.js';

function fixture(options = {}) {
  const events = new Map(), messages = [], requests = [];
  const document = { activeElement: null, addEventListener: (name, fn) => events.set(name, fn), removeEventListener: name => events.delete(name) };
  const host = { document, writable: () => true, translate: key => key, announce: value => messages.push(value), request: async (url, request) => { requests.push([url, JSON.parse(request.body)]); return { undone: true }; }, ...options };
  const history = createEditHistory(host);
  const press = async (key, values = {}) => { let prevented = false; await events.get('keydown')({ key, ctrlKey: true, target: document.activeElement, preventDefault() { prevented = true; }, ...values }); return prevented; };
  return { history, messages, requests, press, document };
}

test('Ctrl+S commits pending work before reporting local persistence, including Mac shortcut', async () => {
  const sequence = [];
  const f = fixture({ flush: async () => sequence.push('flush'), save: async () => sequence.push('save') });
  assert.equal(await f.press('s', { ctrlKey: false, metaKey: true }), true);
  assert.deepEqual(sequence, ['flush', 'save']); assert.equal(f.messages.at(-1), 'localSaved');
});

test('Ctrl+Z drains pending deletes then undoes in reverse order and retains failed actions', async () => {
  let queued = true, failing = false;
  const f = fixture({ flush: async () => { if (queued) { f.history.record({ undo_token: 'delete' }); queued = false; } }, request: async (url, request) => { if (failing) throw { status: 409 }; return JSON.parse(request.body); } });
  f.history.record({ undo_token: 'edit' });
  await f.press('z'); assert.equal(f.history.size, 1); assert.equal(f.messages.at(-1), 'actionUndone');
  failing = true; await f.press('z'); assert.equal(f.history.size, 1); assert.equal(f.messages.at(-1), 'undoConflict');
  failing = false; await f.press('z'); assert.equal(f.history.size, 0);
});

test('text inputs, IME, redo, and browser shortcuts keep their native undo', async () => {
  const f = fixture(); f.history.record({ undo_token: 'delete' });
  for (const target of [{ tagName: 'TEXTAREA' }, { tagName: 'INPUT', type: 'text' }, { isContentEditable: true }]) assert.equal(await f.press('z', { target }), false);
  for (const extra of [{ shiftKey: true }, { isComposing: true }, { altKey: true }, { defaultPrevented: true }]) assert.equal(await f.press('z', extra), false);
  assert.equal(f.history.size, 1); assert.equal(f.requests.length, 0);
});

test('IME-ready grid selection uses page undo while active cell editing keeps native undo', async () => {
  for(const shortcut of [{ctrlKey:true},{ctrlKey:false,metaKey:true}]){
    const f=fixture();let editing='false';
    const target={tagName:'TEXTAREA',readOnly:false,getAttribute:name=>name==='data-text-editing'?editing:null};
    f.history.record({undo_token:'first'});f.history.record({undo_token:'second'});
    editing='true';assert.equal(await f.press('z',{target,...shortcut}),false);assert.equal(f.history.size,2);
    editing='false';assert.equal(await f.press('z',{target,...shortcut}),true);assert.equal(f.history.size,1);
    target.disabled=true;assert.equal(await f.press('z',{target,...shortcut}),true);assert.equal(f.history.size,0);
  }
});

test('failed flush and invalid open form never produce a saved acknowledgement', async () => {
  for (const options of [{ flush: async () => { throw Error('disk'); } }, { save: async () => false }]) {
    const f = fixture(options); await f.press('s'); assert.ok(!f.messages.includes('localSaved'));
  }
});

test('deleted unsaved rows can be recovered without flushing other incomplete drafts', async () => {
  let restored = false;
  const f = fixture({ flush: async () => { throw Error('incomplete'); } });
  f.history.record({ local: true, undo: async () => { restored = true; return { local: true }; } });
  await f.press('z'); assert.equal(restored, true); assert.equal(f.history.size, 0);
});

test('an open color draft consumes undo before flushing or changing saved history', async () => {
  let open = true, drafts = 1, flushed = 0;
  const f = fixture({ undoDraft: () => open ? drafts-- > 0 : null, flush: async () => { flushed++; } });
  f.history.record({ undo_token: 'saved-color-batch' });
  await f.press('z');
  assert.equal(f.history.size, 1); assert.equal(flushed, 0); assert.equal(f.requests.length, 0);
  await f.press('z');
  assert.equal(f.history.size, 1); assert.equal(flushed, 0); assert.equal(f.requests.length, 0);
  open = false; await f.press('z');
  assert.equal(f.history.size, 0); assert.equal(flushed, 1); assert.equal(f.requests.length, 1);
});

test('held shortcut does not issue duplicate inverse operations', async () => {
  let done, calls = 0;
  const f = fixture({ request: async () => { calls++; await new Promise(resolve => { done = resolve; }); } });
  f.history.record({ undo_token: 'delete' });
  const first = f.press('z'); await new Promise(resolve => setImmediate(resolve));
  const second = f.press('z', { repeat: true }); done(); await Promise.all([first, second]);
  assert.equal(calls, 1); assert.equal(f.history.size, 0);
});

test('a write completing during undo keeps its newer receipt', async () => {
  let done;
  const f = fixture({ request: async () => new Promise(resolve => { done = resolve; }) });
  f.history.record({ undo_token: 'earlier' });
  const pending = f.press('z'); await new Promise(resolve => setImmediate(resolve));
  f.history.record({ undo_token: 'newer' }); done(); await pending;
  assert.equal(f.history.size, 1);
  f.history.record({ local: true, undo: async () => {} }); await f.press('z');
  assert.equal(f.history.size, 1);
});

test('distinct rapid undo and save presses execute in sequence', async () => {
  let done; const sequence=[];
  const f=fixture({request:async (url,request)=>{const token=JSON.parse(request.body).token;sequence.push(token);if(token==='second')await new Promise(resolve=>{done=resolve;});},save:async()=>sequence.push('save')});
  f.history.record({undo_token:'first'});f.history.record({undo_token:'second'});
  const one=f.press('z');await new Promise(resolve=>setImmediate(resolve));
  const two=f.press('z'),save=f.press('s');done();await Promise.all([one,two,save]);
  assert.deepEqual(sequence,['second','first','save']);assert.equal(f.history.size,0);assert.equal(f.messages.at(-1),'localSaved');
});
