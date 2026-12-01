import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createGitHubClient } from '../core/records/github-client.mjs';
import { publicationBatches, treeRequestBytes, PUBLICATION_TREE_BYTES } from '../core/records/publication-batches.mjs';

const sha = content => createHash('sha1').update(`blob ${Buffer.byteLength(content)}\0`).update(content).digest('hex');
const config = { scriptsRoot: process.cwd(), records: { repository: 'synthetic/private' } };
const base = { sha: 'a'.repeat(40), tree: 'initial-tree' };
function repository({ onRequest } = {}) {
  const calls = [], blobs = new Map(), trees = new Map([[base.tree, new Map()]]), commits = new Map();
  let head = base.sha;
  const run = async (args, input) => {
    const method = args[args.indexOf('--method') + 1], route = args[args.indexOf('--method') + 2];
    const call = { method, route, input }; calls.push(call); await onRequest?.(call, { calls, setHead: value => { head = value; } });
    if (method === 'GET' && route.includes('/git/trees/')) return { tree: [...trees.get(base.tree)].map(([path, sha]) => ({ path, type: 'blob', sha })), truncated: false };
    if (method === 'GET') return { object: { sha: head } };
    if (route.endsWith('/git/blobs')) {
      const content = Buffer.from(input.content, 'base64').toString('utf8'), id = sha(content); blobs.set(id, content); return { sha: id };
    }
    if (route.endsWith('/git/trees')) {
      assert.ok(treeRequestBytes(input.tree, input.base_tree) <= PUBLICATION_TREE_BYTES);
      const next = new Map(trees.get(input.base_tree));
      for (const entry of input.tree) {
        if (Object.hasOwn(entry, 'content')) { const id = sha(entry.content); blobs.set(id, entry.content); next.set(entry.path, id); }
        else if (entry.sha === null) next.delete(entry.path);
        else { assert.ok(blobs.has(entry.sha), 'a referenced blob must already exist'); next.set(entry.path, entry.sha); }
      }
      const id = 'tree-' + calls.length; trees.set(id, next); return { sha: id };
    }
    if (route.endsWith('/git/commits')) { const id = 'b'.repeat(40); commits.set(id, input.tree); return { sha: id }; }
    assert.equal(method, 'PATCH'); assert.equal(input.force, false); head = input.sha; return {};
  };
  return { client: createGitHubClient(config, { allowedPaths: ['published/', 'features/'], run }), calls, blobs, trees, commits, head: () => head };
}
const largeFiles = () => Array.from({ length: 9 }, (_, index) => ({ path: `published/days/2026-11-${String(index + 1).padStart(2, '0')}.json`, content: String(index).repeat(1024 * 1024) }));

test('publication preparation groups at most seven dates or fifty changed conversation files', () => {
  const dates = Array.from({ length: 16 }, (_, index) => ({ path: `published/days/2026-11-${String(index + 1).padStart(2, '0')}.json`, content: '{}' }));
  assert.deepEqual(publicationBatches(dates, base.tree).map(batch => batch.length), [7, 7, 2]);
  const conversations = Array.from({ length: 121 }, (_, index) => ({ path: `features/companion/conversations/conversation-${index}.json`, content: '{}' }));
  assert.deepEqual(publicationBatches(conversations, base.tree).map(batch => batch.length), [50, 50, 21]);
});

test('a publication exceeding eight MiB prepares bounded objects and switches its complete branch once', async () => {
  const remote = repository(), files = largeFiles();
  const result = await remote.client.commitFiles({ base, files });
  assert.equal(remote.head(), result.sha);
  assert.equal(remote.calls.filter(call => call.method === 'PATCH').length, 1);
  assert.equal(remote.calls.filter(call => call.route.endsWith('/git/commits')).length, 1);
  const accepted = remote.trees.get(remote.commits.get(result.sha));
  assert.equal(accepted.size, files.length);
  for (const file of files) assert.equal(remote.blobs.get(accepted.get(file.path)), file.content);
  const allTrees = remote.calls.filter(call => call.route.endsWith('/git/trees'));
  assert.ok(allTrees.length > 1);
  assert.ok(allTrees.every(call => call.input.tree.length <= 50));
  const preparations = allTrees.filter(call => call.input.tree.some(entry => Object.hasOwn(entry, 'content')));
  assert.ok(preparations.length > 0);
  assert.ok(preparations.every(call => !Object.hasOwn(call.input, 'base_tree')), 'unreferenced object preparation cannot inherit an old file/directory collision');
});

test('large content can be prepared outside the final reservation write, without reading or changing its branch', async () => {
  const remote = repository(), files = largeFiles();
  assert.equal((await remote.client.prepareFiles({ base, files })).prepared, files.length);
  assert.equal(remote.head(), base.sha); assert.equal(remote.commits.size, 0);
  assert.ok(remote.calls.every(call => call.method === 'POST' && call.route.endsWith('/git/trees') && !Object.hasOwn(call.input, 'base_tree')));
  const preparedCalls = remote.calls.length;
  await remote.client.commitFiles({ base, files });
  const finalTrees = remote.calls.slice(preparedCalls).filter(call => call.route.endsWith('/git/trees'));
  assert.equal(finalTrees.length, 1);
  assert.ok(finalTrees[0].input.tree.every(entry => Object.hasOwn(entry, 'sha') && !Object.hasOwn(entry, 'content')));
  assert.equal(remote.calls.filter(call => call.method === 'PATCH').length, 1);
});

test('small increments skip separate preparation while invalid scope and objects fail before requests', async () => {
  const remote = repository();
  assert.equal((await remote.client.prepareFiles({ base, files: [{ path: 'published/small.json', content: '{}' }] })).prepared, 0);
  assert.equal(remote.calls.length, 0);
  for (const files of [[{ path: '../escape', content: '{}' }], [{ path: 'published/too-large.json', content: 'x'.repeat(17 * 1024 * 1024) }]]) {
    await assert.rejects(remote.client.prepareFiles({ base, files }), error => ['RECORDS_WRITE_SCOPE', 'RECORDS_OBJECT_LIMIT'].includes(error.code));
  }
  assert.equal(remote.calls.length, 0);
});

test('one changed day among 156 historical day references sends only that day body in one tree request', async () => {
  const remote = repository(), files = [];
  for (let index = 0; index < 156; index++) {
    const date = new Date(Date.UTC(2026, 5, index + 1)).toISOString().slice(0, 10), content = 'Synthetic published day ' + date;
    if (index < 155) {
      const id = sha(content); remote.blobs.set(id, content); remote.trees.get(base.tree).set('published/old/days/' + date + '.json', id);
    }
    files.push({ path: 'published/new/days/' + date + '.json', content });
  }
  await remote.client.readTree(base.tree);
  await remote.client.commitFiles({ base, files });
  const trees = remote.calls.filter(call => call.method === 'POST' && call.route.endsWith('/git/trees'));
  assert.equal(trees.length, 1, 'old SHA references do not consume content batch dates');
  assert.equal(trees[0].input.tree.filter(entry => Object.hasOwn(entry, 'content')).length, 1);
  assert.equal(trees[0].input.tree.filter(entry => Object.hasOwn(entry, 'sha')).length, 155);
  assert.equal(remote.calls.filter(call => call.method === 'PATCH').length, 1);
});

test('identical new day bodies are prepared once across distinct snapshot paths', async () => {
  const remote = repository(), content = 'same synthetic body';
  await remote.client.commitFiles({ base, files: [{ path: 'published/old/2026-11-01.json', content }, { path: 'published/new/2026-11-01.json', content }] });
  const inline = remote.calls.filter(call => call.route.endsWith('/git/trees')).flatMap(call => call.input.tree).filter(entry => Object.hasOwn(entry, 'content'));
  assert.equal(inline.length, 1); assert.equal(remote.blobs.size, 1); assert.equal(remote.calls.filter(call => call.method === 'PATCH').length, 1);
});

test('one large diary document uses its own content-addressed blob and a small SHA-only tree', async () => {
  const remote = repository(), content = '\u0001'.repeat(9 * 1024 * 1024);
  await remote.client.commitFiles({ base, files: [{ path: 'published/days/2026-11-01.json', content }] });
  const created = remote.calls.filter(call => call.route.endsWith('/git/blobs'));
  assert.equal(created.length, 1); assert.equal(created[0].input.encoding, 'base64');
  assert.equal(remote.blobs.get(sha(content)), content);
});

test('preparation failure never creates a branch commit or exposes a partial snapshot', async () => {
  let preparations = 0;
  const remote = repository({ onRequest: call => { if (call.route.endsWith('/git/trees') && ++preparations === 2) throw Object.assign(new Error('Synthetic failure.'), { code: 'GITHUB_API_FAILED', failure_kind: 'connection' }); } });
  await assert.rejects(remote.client.commitFiles({ base, files: largeFiles() }), { code: 'GITHUB_API_FAILED' });
  assert.equal(remote.head(), base.sha); assert.equal(remote.commits.size, 0); assert.ok(!remote.calls.some(call => call.method === 'PATCH'));
});

test('a competing branch update during preparation retains the competing head', async () => {
  const competing = 'c'.repeat(40);
  const remote = repository({ onRequest: (call, state) => { if (call.route.endsWith('/git/trees')) state.setHead(competing); } });
  await assert.rejects(remote.client.commitFiles({ base, files: largeFiles() }), { code: 'RECORDS_REMOTE_CONFLICT' });
  assert.equal(remote.head(), competing); assert.equal(remote.commits.size, 0);
});

test('a lost publication reservation cannot switch a completely prepared snapshot', async () => {
  const remote = repository();
  await assert.rejects(remote.client.commitFiles({ base, files: largeFiles(), beforeRefUpdate: async () => { throw Object.assign(new Error('Synthetic lost lease'), { code: 'INTEGRATION_LEASE_LOST' }); } }), { code: 'INTEGRATION_LEASE_LOST' });
  assert.equal(remote.head(), base.sha); assert.ok(!remote.calls.some(call => call.method === 'PATCH'));
});

test('cancellation during preparation prevents further requests and leaves the branch unchanged', async () => {
  const controller = new AbortController(), calls = [];
  const client = createGitHubClient(config, { signal: controller.signal, allowedPaths: ['published/'], run: async (args, input) => {
    const method = args[args.indexOf('--method') + 1]; calls.push(method);
    if (method === 'GET') return { object: { sha: base.sha } };
    controller.abort(); return { sha: 'prepared-tree' };
  } });
  await assert.rejects(client.commitFiles({ base, files: largeFiles() }), { code: 'TASK_INTERRUPTED' });
  assert.deepEqual(calls, ['GET', 'POST']);
});
