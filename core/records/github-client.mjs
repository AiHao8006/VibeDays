import { createHash } from 'node:crypto';
import { recordsError } from './identity.mjs';
import { runGitHubCommand, resolveGitHubExecutable } from './github-auth.mjs';
import { repositoryFromConfig } from './destination.mjs';
import { transportDiagnostics } from '../action-diagnostics.mjs';
import { cancellableDelay, cancellationError, isCancelled } from '../cancellation.mjs';
import { AUTOMATED_GIT_IDENTITY } from '../../shared/git-identity.mjs';
import { publicationBatches, publicationReferenceBatches, treeRequestBytes, PUBLICATION_TREE_BYTES } from './publication-batches.mjs';
function validPath(value) { return typeof value === 'string' && value.length <= 1000 && value.length > 0 && !value.startsWith('/') && !value.includes('\\') && !value.split('/').some(part => !part || part === '.' || part === '..') && !/[\x00-\x1f]/.test(value); }
const temporaryFailure = error => error.code === 'GITHUB_API_FAILED' && !['response_limit', 'invalid_json', 'tls'].includes(error.failure_kind) && (error.http_status === 429 || error.http_status >= 500 && error.http_status <= 599 || error.http_status == null && ['connection', 'dns', 'timeout'].includes(error.failure_kind));
export function createGitHubClient(config, options = {}) {
  if (!options.branch && config.records?.branch != null && config.records.branch !== 'main') throw recordsError('RECORDS_BRANCH_INVALID', 'The shared diary data branch must be main.');
  const repository = repositoryFromConfig(config, options);
  const branch = options.branch || config.records?.branch || 'main';
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(branch) || branch.includes('..')) throw recordsError('RECORDS_REPOSITORY_INVALID', 'Invalid GitHub repository or branch.');
  const api = options.run || ((args, input, context) => runGitHubCommand(config, args, input, { ...options, ...context })), signal = options.signal || config.signal;
  const executable = resolveGitHubExecutable(config, options);
  const knownBlobs = new Set();
  const request = async (method, suffix, input) => {
    const requestClass = !suffix ? 'repository' : /^git\/refs?\//.test(suffix) ? 'ref' : /^git\/commits(?:\/|$)/.test(suffix) ? 'commit' : /^git\/trees(?:\/|$)/.test(suffix) ? 'tree' : /^git\/blobs(?:\/|$)/.test(suffix) ? 'blob' : /^contents\//.test(suffix) ? 'contents' : 'other';
    for (let attempt = 1; ; attempt++) {
      if (signal?.aborted) throw cancellationError();
      try { return await api(['api', '--hostname', 'github.com', '--method', method, `repos/${repository}${suffix ? '/' + suffix : ''}`, ...(input == null ? [] : ['--input', '-'])], input, { signal, cwd: config.scriptsRoot, executable, repository }); }
      catch (cause) {
        if (signal?.aborted || isCancelled(cause)) throw cancellationError();
        const codes = ['GITHUB_API_FAILED', 'GITHUB_AUTH_REQUIRED', 'GITHUB_NOT_FOUND', 'GITHUB_CLI_REQUIRED', 'GITHUB_RESPONSE_INVALID', 'RECORDS_REMOTE_CONFLICT'];
        const error = Object.assign(recordsError(codes.includes(cause?.code) ? cause.code : 'GITHUB_API_FAILED', 'The GitHub request failed. Preserve pending work and ask the agent to inspect its safe diagnostics.'), transportDiagnostics(cause), { request_method: method, request_class: requestClass, request_attempt: attempt });
        if (method !== 'GET' || !temporaryFailure(error) || attempt >= 3) throw error;
        const delay = Number.isSafeInteger(options.readRetryDelayMs) && options.readRetryDelayMs >= 0 ? Math.min(options.readRetryDelayMs, 1000) : 250;
        await cancellableDelay({ signal }, Math.min(1000, delay * attempt));
      }
    }
  };
  const allowed = relative => {
    if (!validPath(relative)) return false;
    const policy = options.allowedPaths;
    if (typeof policy === 'function') return policy(relative);
    return Array.isArray(policy) && policy.some(prefix => prefix.endsWith('/') ? relative.startsWith(prefix) : relative === prefix);
  };
  const inspectPublication = ({ base, files }) => {
    if (!base?.sha || !base.tree || !Array.isArray(files) || !files.length || new Set(files.map(file => file?.path)).size !== files.length || files.some(file => !file || !allowed(file.path) || file.content !== null && typeof file.content !== 'string')) throw recordsError('RECORDS_WRITE_SCOPE', 'The requested commit contains an unowned or invalid path.');
    const entries = [], novelBlobs = new Map(); let duplicateNovel = false;
    for (const file of files) {
      if (file.content === null) { entries.push({ path: file.path, mode: '100644', type: 'blob', sha: null }); continue; }
      const bytes = Buffer.byteLength(file.content);
      if (bytes > 16 * 1024 * 1024) throw recordsError('RECORDS_OBJECT_LIMIT', 'One repository object exceeds 16 MiB.');
      const blobSha = createHash('sha1').update(`blob ${bytes}\0`).update(file.content, 'utf8').digest('hex');
      entries.push({ path: file.path, mode: '100644', type: 'blob', sha: blobSha });
      if (!knownBlobs.has(blobSha)) {
        if (novelBlobs.has(blobSha)) duplicateNovel = true;
        else novelBlobs.set(blobSha, { path: file.path, mode: '100644', type: 'blob', content: file.content });
      }
    }
    const inline = entries.map(entry => novelBlobs.has(entry.sha) ? { ...novelBlobs.get(entry.sha), path: entry.path } : entry);
    const small = publicationBatches([...novelBlobs.values()], base.tree).length <= 1 && !duplicateNovel && publicationReferenceBatches(entries, base.tree).length === 1 && treeRequestBytes(inline, base.tree) <= PUBLICATION_TREE_BYTES;
    return { entries, novelBlobs, inline, small };
  };
  const prepareContent = async (novelBlobs, baseTree) => {
    const pending = [];
    for (const [sha, entry] of novelBlobs) {
      if (treeRequestBytes([entry], baseTree) > PUBLICATION_TREE_BYTES) {
        const prepared = await request('POST', 'git/blobs', { content: Buffer.from(entry.content, 'utf8').toString('base64'), encoding: 'base64' });
        if (prepared?.sha !== sha) throw recordsError('GITHUB_BLOB_INVALID', 'A prepared repository blob does not match its content.');
        knownBlobs.add(sha);
      } else pending.push(entry);
    }
    for (const batch of publicationBatches(pending, baseTree)) {
      // Object preparation must not collide with a file/directory which
      // exists only in the old visible tree. This tree is never published.
      await request('POST', 'git/trees', { tree: batch });
      for (const entry of batch) {
        const bytes = Buffer.byteLength(entry.content);
        knownBlobs.add(createHash('sha1').update(`blob ${bytes}\0`).update(entry.content, 'utf8').digest('hex'));
      }
    }
  };
  const client = {
    repository, branch,
    async getRepository() { return request('GET', ''); },
    async getHead() {
      const reference = await request('GET', 'git/ref/heads/' + branch);
      const commit = await request('GET', 'git/commits/' + reference.object.sha);
      return { sha: reference.object.sha, tree: commit.tree.sha };
    },
    async readFile(relative, headSha) {
      if (!validPath(relative)) throw recordsError('RECORDS_PATH_ESCAPE', 'Invalid repository path.');
      try {
        const data = await request('GET', 'contents/' + relative.split('/').map(encodeURIComponent).join('/') + '?ref=' + encodeURIComponent(headSha || branch));
        if (Array.isArray(data) || data.type !== 'file' || data.size > 2 * 1024 * 1024) throw recordsError('RECORDS_REMOTE_FILE_INVALID', 'A remote record file exceeds its permitted size or type.');
        if (data.encoding === 'none' && /^[a-f0-9]{40}$/.test(data.sha || '')) return client.readBlob(data.sha);
        if (data.encoding !== 'base64') throw recordsError('RECORDS_REMOTE_FILE_INVALID', 'The remote text encoding is unsupported.');
        const bytes = Buffer.from(data.content, 'base64');
        if (bytes.length !== data.size || data.sha && createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') !== data.sha) throw recordsError('RECORDS_REMOTE_FILE_INVALID', 'A remote file does not match its Git identity.');
        return bytes.toString('utf8');
      } catch (error) { if (error.code === 'GITHUB_NOT_FOUND') return null; throw error; }
    },
    async listDirectory(relative, headSha) {
      if (!validPath(relative)) throw recordsError('RECORDS_PATH_ESCAPE', 'Invalid repository path.');
      const data = await request('GET', 'contents/' + relative.split('/').map(encodeURIComponent).join('/') + '?ref=' + encodeURIComponent(headSha || branch));
      if (!Array.isArray(data)) throw recordsError('RECORDS_REMOTE_TREE_INVALID', 'The remote path is not a directory.');
      return data.map(item => ({ path: item.path, sha: item.sha, type: item.type === 'dir' ? 'tree' : 'blob', size: item.size }));
    },
    async readTree(treeSha, { recursive = true } = {}) {
      const data = await request('GET', 'git/trees/' + treeSha + (recursive ? '?recursive=1' : ''));
      if (data.truncated || !Array.isArray(data.tree)) throw recordsError('RECORDS_REMOTE_TREE_TRUNCATED', 'The repository tree cannot be read completely.');
      for (const entry of data.tree) if (entry.type === 'blob' && /^[a-f0-9]{40}$/.test(entry.sha || '')) knownBlobs.add(entry.sha);
      return data.tree;
    },
    async readBlob(sha) {
      if (!/^[a-f0-9]{40,64}$/.test(sha || '')) throw recordsError('GITHUB_BLOB_INVALID', 'Invalid blob identity.');
      const blob = await request('GET', 'git/blobs/' + sha);
      if (blob.encoding !== 'base64' || blob.size > 16 * 1024 * 1024) throw recordsError('GITHUB_BLOB_INVALID', 'Invalid or oversized repository blob.');
      const bytes = Buffer.from(blob.content, 'base64');
      if (bytes.length !== blob.size || sha.length === 40 && createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') !== sha) throw recordsError('GITHUB_BLOB_INVALID', 'The repository blob does not match its identity.');
      return bytes.toString('utf8');
    },
    /** Large immutable objects can be prepared while the integration heartbeat
     * remains free to renew its reservation. No branch/ref is read or moved. */
    async prepareFiles(publication) {
      if (signal?.aborted) throw cancellationError();
      const { novelBlobs, small } = inspectPublication(publication);
      if (small) return { prepared: 0 };
      await prepareContent(novelBlobs, publication.base.tree);
      return { prepared: novelBlobs.size };
    },
    async commitFiles({ base, files, message = 'Upload conversation text records', beforeRefUpdate }) {
      const { entries, novelBlobs, inline, small } = inspectPublication({ base, files });
      const current = await request('GET', 'git/ref/heads/' + branch);
      if (current.object.sha !== base.sha) throw recordsError('RECORDS_REMOTE_CONFLICT', 'The remote branch changed. Retry against its current head or resolve conflicts in the agent.');
      let tree;
      if (small) {
        tree = await request('POST', 'git/trees', { base_tree: base.tree, tree: inline });
        for (const sha of novelBlobs.keys()) knownBlobs.add(sha);
      } else {
        // Prepare immutable objects without changing a branch. Repeated content
        // is prepared once even when several snapshot paths refer to it.
        await prepareContent(novelBlobs, base.tree);
        // SHA-only overlays are also bounded. Their intermediate trees remain
        // unreferenced: only the complete final tree receives a commit/ref.
        let parentTree = base.tree;
        const ordered = [...entries].sort((one, two) => Number(one.sha !== null) - Number(two.sha !== null) || (one.sha === null ? two.path.split('/').length - one.path.split('/').length : 0));
        for (const batch of publicationReferenceBatches(ordered, parentTree)) {
          tree = await request('POST', 'git/trees', { base_tree: parentTree, tree: batch });
          parentTree = tree.sha;
        }
        const confirmed = await request('GET', 'git/ref/heads/' + branch);
        if (confirmed.object.sha !== base.sha) throw recordsError('RECORDS_REMOTE_CONFLICT', 'The remote branch changed during object preparation. Local publication remains pending.');
      }
      const commit = await request('POST', 'git/commits', { message, tree: tree.sha, parents: [base.sha], author: AUTOMATED_GIT_IDENTITY, committer: AUTOMATED_GIT_IDENTITY });
      for (let attempt = 1; ; attempt++) {
        await beforeRefUpdate?.();
        try { await request('PATCH', 'git/refs/heads/' + branch, { sha: commit.sha, force: false }); break; }
        catch (error) {
          if (!temporaryFailure(error)) throw error;
          error.request_attempt = attempt;
          // A lost response can mean the update already succeeded. Verify the
          // exact commit before retrying; never create another tree or commit.
          const confirmed = await request('GET', 'git/ref/heads/' + branch);
          if (confirmed.object.sha === commit.sha) break;
          if (confirmed.object.sha !== base.sha) throw recordsError('RECORDS_REMOTE_CONFLICT', 'The remote branch changed while confirming an update. Preserve pending work and re-read its current head.');
          if (attempt >= 3) throw error;
          const delay = Number.isSafeInteger(options.readRetryDelayMs) && options.readRetryDelayMs >= 0 ? Math.min(options.readRetryDelayMs, 1000) : 250;
          await cancellableDelay({ signal }, Math.min(1000, delay * attempt));
        }
      }
      return { sha: commit.sha, tree: tree.sha };
    },
  };
  client.listTree = client.readTree;
  return client;
}
