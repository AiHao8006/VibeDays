import test from 'node:test';
import assert from 'node:assert/strict';
import { probeDemoService, runDemoCommand } from '../app/demo/launch.mjs';
import { createDemoConfig } from '../app/demo/service.mjs';
import { DEMO_ID } from '../app/demo/seed.mjs';

test('demo launch tolerates an owner lock being written and still requires its verified service identity', async () => {
  const config = createDemoConfig();
  let probes = 0;
  assert.equal(await probeDemoService(config, { readLock: async () => { throw new SyntaxError('Unexpected end of JSON input'); }, probe: async () => { probes++; } }), null);
  assert.equal(probes, 0);
  const owner = { port: 12345, instanceId: 'owner' };
  const readLock = async () => owner;
  assert.equal(await probeDemoService(config, { readLock, probe: async () => ({ mode: 'normal', dataset_id: DEMO_ID }) }), null);
  assert.equal(await probeDemoService(config, { readLock, probe: async () => ({ mode: 'demo', dataset_id: 'old-dataset' }) }), null);
  const valid = await probeDemoService(config, { readLock, probe: async (requested, port, id) => {
    assert.equal(port, owner.port); assert.equal(id, owner.instanceId); assert.equal(requested.expectedServiceScope, config.serviceScope);
    return { mode: 'demo', dataset_id: DEMO_ID };
  } });
  assert.equal(valid.port, owner.port);
  await assert.rejects(probeDemoService(config, { readLock: async () => { throw Object.assign(new Error('permission'), { code: 'EACCES' }); } }), { code: 'EACCES' });
});

test('demo rejects unknown or duplicate CLI flags before any service is launched', async () => {
  await assert.rejects(runDemoCommand(['--source', 'codex']));
  await assert.rejects(runDemoCommand(['--no-open', '--no-open']));
});
