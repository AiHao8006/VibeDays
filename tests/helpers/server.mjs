import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { scriptsRoot, workspaceRoot } from '../../core/common.mjs';
import { startServer } from '../../app/server.mjs';

async function fixture({ update = false, updateOnStart = update, viewer = false } = {}) {
  const runtimeRoot = await fs.mkdtemp(path.join(scriptsRoot, '.local', 'server-test-'));
  const config = { workspaceRoot, scriptsRoot, runtimeRoot, dataRoot: path.join(runtimeRoot, 'data'), sourceId: 'codex-test', host: '127.0.0.1', port: 0, viewer };
  await fs.mkdir(config.dataRoot);
  let updates = 0;
  const day = { schema_version: 1, date: '2026-10-11', provisional: true, coverage: { status: 'complete' }, projects: [{ project_id: 'project-1', project_name: '真实接口项目', brief: '<script>不要执行</script>', work: ['记录'], results: [], blockers: [], next_steps: [], source_refs: ['test-session'] }] };
  const publishedRoot = path.join(config.dataRoot, 'sources', config.sourceId, 'days');
  await fs.mkdir(publishedRoot, { recursive: true });
  await fs.writeFile(path.join(publishedRoot, day.date + '.json'), JSON.stringify(day));
  const api = {
    getStatus: async () => ({ state: 'idle', mode: 'local' }),
    readDays: async () => ({ days: [day], projects: [{ id: 'project-1', name: '真实接口项目' }] }),
    readDay: async (_, date) => date === day.date ? day : null,
    requestUpdate: () => ({ accepted: ++updates === 1 }),
  };
  const service = await startServer(config, { openBrowser: false, update, updateOnStart, api });
  return { config, api, service, updates: () => updates, async close() { await service.close(); await fs.rm(runtimeRoot, { recursive: true, force: true }); } };
}

function request(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', text => { body += text; });
      response.on('end', () => resolve({ status: response.statusCode, body, headers: response.headers }));
    });
    req.on('error', reject);
  });
}


export { fixture, request };
