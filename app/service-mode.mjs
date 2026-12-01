import path from 'node:path';
import { isRecordsLayout } from '../core/data-layout.mjs';

/** A transient cached-data viewer never changes saved service preferences. */
export function localViewConfig(config) {
  return { ...config, localOnly: true, viewer: true, port: 0 };
}

export function serviceRuntimeRoot(config) {
  return isRecordsLayout(config) && !config.demoMode && !config.viewer && !config.localOnly
    ? config.localRoot || path.join(config.scriptsRoot, '.local') : config.runtimeRoot;
}

export function serviceLockFile(config) {
  return path.join(serviceRuntimeRoot(config), config.localOnly ? 'local-viewer.lock' : config.viewer ? `viewer-${config.port}.lock` : 'server.lock');
}
