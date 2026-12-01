import { modelExecution, modelSettings } from './config.mjs';

/** Backend provenance checks complement the caller's operation/input/schema checks. */
export function validateReceipt(config, receipt, expected = {}) {
  const selected = modelSettings(config), execution = modelExecution(config);
  const valid = receipt?.success === true
    && receipt.model === selected.model && receipt.reasoning_effort === selected.reasoning
    && (selected.fast !== false || receipt.fast === false)
    && receipt.provider === execution.receiptProvider && receipt.authentication_verified === execution.authenticationVerified
    && Object.entries(expected).every(([key, value]) => receipt[key] === value);
  if (!valid) throw Object.assign(new Error('Invalid processing receipt'), { code: 'PROCESSING_RECEIPT_INVALID', category: 'validation' });
  return receipt;
}
