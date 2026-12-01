import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { scriptsRoot } from '../../shared/paths.mjs';
import * as localFiles from '../../shared/local-files.mjs';
import * as common from '../../core/common.mjs';
import * as runtime from '../backends/codex-cli/runtime.mjs';
import * as registry from '../registry.mjs';
import * as compatibility from '../index.mjs';
import * as modelCommon from '../model-common.mjs';
import * as legacyCommon from '../grok-common.mjs';
import { invokeGrokBackend } from '../session-api-runtime.mjs';
import { invokeGrokBackend as legacyInvokeGrokBackend } from '../grok-runtime.mjs';

test('compatibility facades preserve audited functions and filesystem primitives by identity', () => {
  for (const name of ['hash', 'inside', 'assertProjectPath', 'readJson', 'atomicJson']) {
    assert.equal(common[name], localFiles[name], name);
  }
  for (const name of ['findCodexExecutable', 'prepareCodexHome']) {
    assert.equal(common[name], runtime[name], name);
    assert.equal(compatibility[name], runtime[name], name);
  }
  for (const name of ['discoverProcessingBackends', 'getProcessingBackend', 'prepareModel', 'resolveProcessingModel', 'invokeModel']) {
    assert.equal(compatibility[name], registry[name], name);
  }
  assert.deepEqual(Object.keys(legacyCommon), Object.keys(modelCommon));
  for (const name of Object.keys(modelCommon)) assert.equal(legacyCommon[name], modelCommon[name], name);
  assert.equal(legacyInvokeGrokBackend, invokeGrokBackend);
});

// A fresh process observes actual ESM loading, rather than assuming that a
// source-text dependency rule proves lazy runtime behavior.
function loadedModules(entry) {
  const probe = `
    import { registerHooks } from 'node:module';
    import { pathToFileURL } from 'node:url';
    const loaded = [];
    registerHooks({ load(url, context, nextLoad) {
      if (url.startsWith('file:')) loaded.push(url);
      return nextLoad(url, context);
    }});
    await import(pathToFileURL(process.argv[1]).href);
    process.stdout.write(JSON.stringify(loaded));
  `;
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '--eval', probe, path.join(scriptsRoot, entry)], {
    cwd: scriptsRoot, encoding: 'utf8', timeout: 15000, windowsHide: true,
  }));
}

test('uploader and model metadata load without model execution implementations', async t => {
  for (const entry of ['core/records/collector.mjs', 'core/common.mjs', 'processing/registry.mjs', 'processing/model-common.mjs']) {
    await t.test(entry, () => {
      const loaded = loadedModules(entry);
      assert.ok(loaded.length > 0);
      const execution = loaded.filter(url => /\/processing\/backends\//.test(url) && !url.endsWith('/codex-cli/runtime.mjs'));
      assert.deepEqual(execution, [], `${entry} eagerly loaded a model implementation`);
      assert.equal(loaded.some(url => /\/processing\/(?:grok|grok-runtime|session-api-runtime)\.mjs$/.test(url)), false, entry);
    });
  }
});

test('registry selects the configured backend and preserves failures without fallback', async () => {
  const failure = Object.assign(new Error('Synthetic selected-backend failure'), { code: 'SYNTHETIC_MODEL_FAILURE' });
  const calls = [];
  const config = {
    sourceKind: 'imported',
    processing: { backend: 'xai-api', model: 'grok-4.7', reasoning: 'low' },
    processingModules: new Map([
      ['xai-api', { invoke: async () => { calls.push('xai-api'); throw failure; } }],
      ['codex-cli', { invoke: async () => { calls.push('codex-cli'); assert.fail('No fallback is allowed.'); } }],
    ]),
  };
  await assert.rejects(registry.invokeModel(config, 'Synthetic prompt'), error => error === failure);
  assert.deepEqual(calls, ['xai-api']);
});
