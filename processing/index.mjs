// Stable compatibility facade; new generic consumers use registry.mjs.
export { discoverProcessingBackends, getProcessingBackend, prepareModel, resolveProcessingModel, invokeModel } from './registry.mjs';

// Compatibility exports retain the exact audited function objects.
export { findCodexExecutable, prepareCodexHome } from './backends/codex-cli/runtime.mjs';
export { invokeCodex, DISABLED_SUMMARY_FEATURES, classifyCodexFailure, buildCodexEnvironment, buildCodexArgs, parseCodexCapabilities, inspectCodexCapabilities } from './backends/codex-cli/index.mjs';
export { invokeGrok, prepareGrok } from './grok.mjs';
