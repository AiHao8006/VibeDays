import path from 'node:path';
import { readJson, inside } from '../../core/common.mjs';
import { assertCollectorPath } from '../../core/collector-path.mjs';
import { DEFAULT_ENDPOINT, resolveCollectionBoundary } from './collection-window.mjs';

const canonical = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);

// Native project IDs are provider-assigned global identities, unlike chat
// titles and source-local topic IDs. Keep the provider namespace explicit.
export function integrationProjectIdentity(project) {
  return /^g-p-[a-f0-9]{32}$/.test(project.id || '') ? `chatgpt:${project.id}` : null;
}

/** Continue an explicitly enrolled legacy account, never an unrelated profile.
 * Only new registrations use this hook; allocated identities remain immutable.
 */
export async function prepareRecordRegistration(config, registration, { now }) {
  if (!registration.sourceId || registration.baseline_at) return registration;
  if (!/^[a-z][a-z0-9-]{0,79}$/.test(registration.sourceId)) throw Object.assign(new Error('Invalid ChatGPT source binding.'), { code: 'CHATGPT_IDENTITY_CONFLICT' });
  const root = path.join(config.scriptsRoot, '.local');
  const readPrivate = async file => {
    if (!inside(root, path.resolve(file))) throw Object.assign(new Error('ChatGPT continuity must remain private.'), { code: 'CHATGPT_PRIVATE_PATH_REQUIRED' });
    return readJson(await assertCollectorPath(config, file));
  };
  const main = await readPrivate(path.join(root, 'config.json'));
  const profile = main?.sourceId === registration.sourceId ? main : await readPrivate(path.join(root, 'profiles', registration.sourceId + '.json'));
  if (!profile || profile.sourceKind !== 'chatgpt' || !profile.writerId || !profile.recordRoot || canonical(profile.recordRoot) !== canonical(registration.recordRoot)) return registration;
  const runtime = profile.runtimeMode === 'profile' ? path.join(root, 'profiles', profile.runtimeProfile || profile.sourceId) : root;
  const local = await readPrivate(path.join(runtime, 'chatgpt-records.json'));
  const endpoint = registration.endpoint || DEFAULT_ENDPOINT;
  if (local && (local.source_id !== profile.sourceId || local.writer_id !== profile.writerId || local.endpoint !== endpoint)) {
    throw Object.assign(new Error('The legacy ChatGPT checkpoint does not match the enrolled account.'), { code: 'CHATGPT_IDENTITY_CONFLICT' });
  }
  const boundary = await resolveCollectionBoundary(config, { endpoint, sourceId: profile.sourceId, local, now: new Date(now).toISOString() });
  return boundary.after ? { ...registration, baseline_at: boundary.after } : registration;
}
