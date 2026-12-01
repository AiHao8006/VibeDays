import { fileURLToPath } from 'node:url';
import { throwIfCancelled } from '../core/cancellation.mjs';
import { discoverModules } from '../shared/discovery.mjs';
import { modelExecution } from './config.mjs';
import { usesLatestLuna } from './luna-policy.mjs';

const root = new URL('./backends/', import.meta.url);
const failure = code => Object.assign(new Error(code), { code });

/** Discover backend entrypoints without adding a central provider list. */
export async function discoverProcessingBackends(directory = root) {
  const discovered = await discoverModules(directory instanceof URL ? fileURLToPath(directory) : directory, 'processing');
  for (const module of discovered) {
    if (typeof module.prepare !== 'function' || typeof module.invoke !== 'function' || typeof module.validateReceipt !== 'function') {
      throw failure('PROCESSING_MODULE_INVALID');
    }
  }
  return new Map(discovered.map(module => [module.id, module]));
}
let defaults;
export async function getProcessingBackend(config) {
  const modules = config.processingModules || await (defaults ??= discoverProcessingBackends());
  const backend = modelExecution(config).backend;
  const selected = modules instanceof Map ? modules.get(backend) : modules.find(value => value.id === backend);
  if (!selected) throw failure('PROCESSING_BACKEND_UNAVAILABLE');
  return selected;
}
export async function prepareModel(config) {
  throwIfCancelled(config);
  assertProcessingConfigured(config);
  return (await getProcessingBackend(config)).prepare(config);
}
/** Resolve catalog-driven selections before planning IDs, checking caches or publishing. */
export async function resolveProcessingModel(config, options) {
  if (config.desktopProcessing?.canManualRefresh === false || !usesLatestLuna(config)) return;
  const backend = await getProcessingBackend(config);
  return backend.resolveModel?.(config, options);
}
export async function invokeModel(config, prompt, options) {
  throwIfCancelled(config);
  assertProcessingConfigured(config);
  return (await getProcessingBackend(config)).invoke(config, prompt, options);
}

function assertProcessingConfigured(config) {
  if (config.desktopProcessing && config.desktopProcessing.canManualRefresh !== true) {
    throw Object.assign(new Error('Invoke the VibeDays Skill to configure a processing AI before preparing or running model work.'), { code: 'PROCESSING_NOT_CONFIGURED', category: 'configuration' });
  }
}
