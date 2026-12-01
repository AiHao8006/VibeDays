/** Return an identity, never credentials, fragments, query strings or local paths. */
export function normalizeRepositoryIdentity(value) {
  if (typeof value !== 'string' || !value.trim() || /[\r\n\0]/.test(value)) return null;
  let hostname, repository;
  const input = value.trim(), scp = input.match(/^(?:[^/@:\s]+@)?([^/:\s]+):([^\s]+)$/);
  try {
    if (/(?:^|\/)\.{1,2}(?:\/|$)/.test(decodeURIComponent(input.split(/[?#]/)[0]))) return null;
    if (scp && !/^[a-z]:/i.test(input) && !input.includes('://')) { hostname = scp[1]; repository = scp[2]; }
    else {
      const url = new URL(input);
      if (!['https:', 'http:', 'ssh:', 'git:'].includes(url.protocol)) return null;
      hostname = url.hostname + (url.port && !['443', '80', '22'].includes(url.port) ? ':' + url.port : '');
      repository = url.pathname;
    }
    hostname = hostname.toLowerCase();
    repository = decodeURIComponent(repository).replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
    if (!hostname.includes('.') || !repository || repository.split('/').some(part => !part || part === '.' || part === '..') || /[\s@?#:\\]/.test(repository)) return null;
    if (hostname === 'github.com') { if (repository.split('/').length !== 2) return null; repository = repository.toLowerCase(); }
    return `${hostname}/${repository}`;
  } catch { return null; }
}
