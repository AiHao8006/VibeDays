import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { atomicJson, readJson, normalizeSourcePath, hash, inside } from '../common.mjs';

export const endpointIdValid = value => typeof value === 'string' && /^d[a-f0-9]{32}-[a-z][a-z0-9-]{0,31}-[1-9][0-9]{0,8}$/.test(value);
export const platformValid = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(value);
export const recordsError = (code, message) => Object.assign(new Error(message), { code });
const execute = promisify(execFile);
let cachedFingerprint;
export async function machineFingerprint({ platform = process.platform, readFile = fs.readFile, run = execute } = {}) {
  let native;
  try {
    if (platform === 'win32') native = /MachineGuid\s+REG_SZ\s+([^\r\n]+)/i.exec((await run('reg.exe', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], { windowsHide: true, encoding: 'utf8', timeout: 5000, maxBuffer: 16384 })).stdout)?.[1];
    else if (platform === 'linux') native = await readFile('/etc/machine-id', 'utf8');
    else if (platform === 'darwin') native = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec((await run('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { windowsHide: true, encoding: 'utf8', timeout: 5000, maxBuffer: 65536 })).stdout)?.[1];
    if (typeof native !== 'string' || !/^[a-f0-9-]{16,128}$/i.test(native.trim())) throw new Error('unavailable');
    return hash({ platform, machine: native.trim().toLowerCase() });
  } catch { throw recordsError('RECORDS_MACHINE_ID_UNAVAILABLE', 'The local machine identity could not be verified. Ask an agent to configure this device without exposing its machine identifier.'); }
}
const fingerprintValue = async fingerprint => {
  const value = typeof fingerprint === 'function' ? await fingerprint() : fingerprint || await (cachedFingerprint ||= machineFingerprint());
  if (!/^[a-f0-9]{64}$/.test(value || '')) throw recordsError('RECORDS_MACHINE_ID_UNAVAILABLE', 'Invalid local machine identity evidence.');
  return value;
};
export function privateRecordsRoot(config) {
  const root = path.join(config.scriptsRoot, '.local', 'records');
  if (!inside(config.workspaceRoot, root)) throw recordsError('RECORDS_PATH_ESCAPE', 'Record runtime must stay in the installation.');
  return root;
}
export async function assertPrivateRecordPath(config, target) {
  const root = privateRecordsRoot(config), absolute = path.resolve(target);
  if (!inside(root, absolute)) throw recordsError('RECORDS_PATH_ESCAPE', 'Record state must stay inside its private runtime.');
  let current = path.resolve(config.workspaceRoot);
  for (const part of path.relative(current, absolute).split(path.sep)) {
    current = path.join(current, part);
    const stat = await fs.lstat(current).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (stat?.isSymbolicLink()) throw recordsError('RECORDS_SYMLINK', 'Record runtime paths cannot follow links.');
    if (!stat) break;
  }
  return absolute;
}
export function endpointKey({ platform, recordRoot, endpoint = '' }) {
  if (!platformValid(platform) || typeof recordRoot !== 'string' || !path.isAbsolute(recordRoot)) throw recordsError('RECORDS_ENDPOINT_INVALID', 'An endpoint requires a platform and an absolute record root.');
  return hash({ platform, root: normalizeSourcePath(path.resolve(recordRoot)), endpoint });
}
export async function ensureDeviceIdentity(config, { now = new Date(), label = os.hostname(), fingerprint, allowLegacyBinding = false } = {}) {
  const file = await assertPrivateRecordPath(config, path.join(privateRecordsRoot(config), 'device.json'));
  const machine_fingerprint = await fingerprintValue(fingerprint);
  const existing = await readJson(file);
  if (existing) {
    if (existing.schema_version !== 1 || !/^[a-f0-9]{32}$/.test(existing.id || '') || typeof existing.label !== 'string') throw recordsError('RECORDS_DEVICE_INVALID', 'The saved device identity is invalid.');
    if (existing.machine_fingerprint && existing.machine_fingerprint !== machine_fingerprint) throw recordsError('RECORDS_DEVICE_MISMATCH', 'This configuration was copied from another device. Ask an agent to register this machine under a new device identity.');
    if (!existing.machine_fingerprint) {
      if (!allowLegacyBinding) throw recordsError('RECORDS_DEVICE_UNBOUND', 'Bind this saved device identity through agent configuration before collecting.');
      existing.machine_fingerprint = machine_fingerprint; await atomicJson(file, existing);
    }
    return existing;
  }
  const device = { schema_version: 1, id: randomUUID().replaceAll('-', ''), label: String(label).slice(0, 100), machine_fingerprint, last_slots: {}, created_at: new Date(now).toISOString() };
  await atomicJson(file, device);
  return device;
}
export async function verifyDeviceIdentity(config, endpoints, { fingerprint } = {}) {
  const file = await assertPrivateRecordPath(config, path.join(privateRecordsRoot(config), 'device.json'));
  const device = await readJson(file);
  if (!device?.machine_fingerprint) throw recordsError('RECORDS_DEVICE_UNBOUND', 'Register this installation before running the uploader.');
  if (device.machine_fingerprint !== await fingerprintValue(fingerprint)) throw recordsError('RECORDS_DEVICE_MISMATCH', 'This configuration belongs to another machine. Ask an agent to register this device with a new identity.');
  if (endpoints.some(endpoint => endpoint.device_id !== device.id)) throw recordsError('RECORDS_DEVICE_MISMATCH', 'The configured endpoints do not belong to this installation device.');
  return device;
}
export function allocateEndpoint(device, endpoints, input, { now = new Date() } = {}) {
  const binding_key = endpointKey(input), existing = endpoints.find(endpoint => endpoint.binding_key === binding_key);
  if (existing) {
    const mutable = ['recordsFile', 'recordsRoot', 'cursorDatabasePath', 'cursorWorkspaceStorageRoot'];
    const patch = Object.fromEntries(mutable.filter(key => Object.hasOwn(input, key) && input[key] !== existing[key]).map(key => [key, input[key]]));
    return Object.keys(patch).length ? { ...existing, ...patch } : existing;
  }
  const slot = Math.max(device.last_slots?.[input.platform] || 0, ...endpoints.filter(endpoint => endpoint.platform === input.platform).map(endpoint => endpoint.slot)) + 1;
  const endpoint_id = `d${device.id}-${input.platform}-${slot}`;
  return { ...input, endpoint_id, device_id: device.id, device_label: device.label, slot, label: `${device.label}_${input.platform}_${slot}`, writer_id: randomUUID(), binding_key, baseline_at: new Date(input.baseline_at || now).toISOString(), created_at: new Date(now).toISOString(), enabled: input.enabled !== false };
}
