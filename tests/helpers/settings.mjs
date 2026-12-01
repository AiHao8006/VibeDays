import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const scriptsRoot = path.resolve(import.meta.dirname, '../..');
async function fixture(t, { cursor = false } = {}) {
  const root = path.join(scriptsRoot, '.local', 'tests', 'settings-' + crypto.randomUUID());
  const localRoot = path.join(root, 'AIdiaryScripts', '.local'), sourceId = cursor ? 'cursor-settings' : 'codex-settings';
  const config = { workspaceRoot: root, scriptsRoot: path.dirname(localRoot), localRoot, runtimeRoot: path.join(localRoot, 'profiles', sourceId), dataRoot: path.join(root, 'AIdiaryData'), configFile: path.join(localRoot, 'profiles', sourceId + '.json'), sourceId, sourceKind: cursor ? 'cursor' : 'codex' };
  const saved = { sourceId, sourceKind: config.sourceKind, writerId: 'keep-writer', runtimeMode: 'profile', runtimeProfile: sourceId, port: 4318, syncIntervalMs: 300000, ...(cursor ? { cursorAutoExport: false, processingBackend: 'codex-luna' } : {}), model: 'gpt-6-luna', reasoning: 'high', timezone: 'Asia/Shanghai', dayBoundaryHour: 4, xaiApiKey: 'private-test-key', codexHome: 'private-test-home', projectLinks: { member: 'stable' }, custom: { preserve: true } };
  await fs.mkdir(config.runtimeRoot, { recursive: true }); await fs.mkdir(config.dataRoot, { recursive: true });
  await fs.writeFile(config.configFile, JSON.stringify(saved, null, 2));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, config, saved };
}
const privateConfig = async f => JSON.parse(await fs.readFile(f.config.configFile, 'utf8'));


export { scriptsRoot, fixture, privateConfig };
