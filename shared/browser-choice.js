export const BROWSER_CHOICES = Object.freeze([
  { value: 'system', name: 'System default', platforms: ['win32', 'darwin', 'linux'] },
  { value: 'chrome', name: 'Google Chrome', platforms: ['win32', 'darwin', 'linux'] },
  { value: 'edge', name: 'Microsoft Edge', platforms: ['win32', 'darwin', 'linux'] },
  { value: 'firefox', name: 'Mozilla Firefox', platforms: ['win32', 'darwin', 'linux'] },
  { value: 'safari', name: 'Safari', platforms: ['darwin'] },
]);
export function validateBrowser(value) {
  if (!BROWSER_CHOICES.some(row => row.value === value)) throw Object.assign(new Error('browser must be system, chrome, edge, firefox or safari.'), { code: 'BROWSER_INVALID' });
  return value;
}
