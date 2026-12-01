import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createGitHubClient } from '../core/records/github-client.mjs';
import { makeGit } from '../core/sync.mjs';
import { recordsFixture } from './helpers/records-remote.mjs';
import { scriptsRoot } from '../core/common.mjs';

const identity = { name: 'VibeDays Sync', email: 'sync@vibedays.local' };

test('API data writes use an unlinked identity for every user and write scope', async t => {
  for (const owner of ['first-user', 'second-user']) {
    for (const relative of ['records/source/head.json', 'published/integrated/active.json', 'user-behavior/preferences.json', 'published/integration-lease.json', 'published/protocol.json', 'features/example/data.json']) {
      await t.test(`${owner}: ${relative}`, async () => {
        const base = { sha: 'a'.repeat(40), tree: 'old-tree' }, methods = [];
        let stored, reference;
        const client = createGitHubClient({ scriptsRoot, records: { repository: `${owner}/diary` } }, { allowedPaths: [relative], run: async (args, input) => {
          const method = args[args.indexOf('--method') + 1], route = args[args.indexOf('--method') + 2];
          methods.push(method);
          assert.ok(route.startsWith(`repos/${owner}/diary/`));
          if (method === 'GET') return { object: { sha: base.sha } };
          if (route.endsWith('/git/trees')) return { sha: 'new-tree' };
          if (route.endsWith('/git/commits')) {
            const authenticatedUser = { name: owner, email: `${owner}@example.com` };
            stored = { ...input, author: input.author || authenticatedUser, committer: input.committer || input.author || authenticatedUser };
            return { sha: 'b'.repeat(40) };
          }
          assert.equal(method, 'PATCH'); reference = input; return {};
        } });
        const result = await client.commitFiles({ base, files: [{ path: relative, content: '{}' }], message: 'Synthetic automatic data update' });
        assert.deepEqual(stored.author, identity); assert.deepEqual(stored.committer, identity);
        assert.deepEqual(stored.parents, [base.sha]); assert.equal(stored.tree, 'new-tree');
        assert.deepEqual(reference, { sha: result.sha, force: false });
        assert.deepEqual(methods, ['GET', 'POST', 'POST', 'PATCH']);
      });
    }
  }
});

test('local commits and maintenance snapshots override personal Git identities only in child processes', async t => {
  const config = await recordsFixture(t, 'automated-git-identity');
  await fs.mkdir(config.dataRoot, { recursive: true });
  const inherited = { GIT_AUTHOR_NAME: 'Personal Author', GIT_AUTHOR_EMAIL: 'author@example.com', GIT_COMMITTER_NAME: 'Personal Committer', GIT_COMMITTER_EMAIL: 'committer@example.com' };
  const previous = Object.fromEntries(Object.keys(inherited).map(key => [key, process.env[key]]));
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  Object.assign(process.env, inherited);
  const git = await makeGit(config);
  await git(['init', '--initial-branch=main']);
  await git(['config', 'user.name', 'Personal Repository User']);
  await git(['config', 'user.email', 'repository-user@example.com']);
  await git(['commit', '--allow-empty', '-m', 'Synthetic initialization or sync']);
  const tree = (await git(['rev-parse', 'HEAD^{tree}'])).stdout.toString('utf8').trim();
  const snapshot = (await git(['commit-tree', tree], { input: 'Synthetic maintenance snapshot\n' })).stdout.toString('utf8').trim();
  for (const revision of ['HEAD', snapshot]) {
    const commit = (await git(['cat-file', '-p', revision])).stdout.toString('utf8');
    assert.match(commit, /^author VibeDays Sync <sync@vibedays\.local> /m);
    assert.match(commit, /^committer VibeDays Sync <sync@vibedays\.local> /m);
    assert.ok(!commit.includes('@example.com'));
  }
  assert.equal((await git(['config', '--get', 'user.email'])).stdout.toString('utf8').trim(), 'repository-user@example.com');
  for (const [key, value] of Object.entries(inherited)) assert.equal(process.env[key], value);
});
