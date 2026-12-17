/**
 * What planestro works with, named once: version control, the code host and its CI. `init` and `check --preflight` say it
 * from here, and a test holds the README and Getting started to the same names, so the words cannot drift from the code.
 * Adding a host or a CI service changes this list, those two pages and planestro.com together.
 */
export const VERSION_CONTROL = ['git'] as const;
/** The hosts a project's code may live on. `cli` is the tool the live port drives; `ci` is what its runs are read from. */
export const CODE_HOSTS = [{ id: 'github', name: 'GitHub', host: 'github.com', ci: 'GitHub Actions', cli: 'gh' }] as const;
/** Named so nobody has to find out by trying. */
export const UNSUPPORTED_CODE_HOSTS = ['GitLab', 'Bitbucket', 'GitHub Enterprise Server'] as const;

const list = (names: readonly string[], and = 'and'): string => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} ${and} ${names.at(-1)}`);
/** "GitLab, Bitbucket and GitHub Enterprise Server are not supported". */
export const UNSUPPORTED_SENTENCE = `${list(UNSUPPORTED_CODE_HOSTS)} are not supported`;
/** One line for a terminal: what the lifecycle needs past the branch. */
export const CODE_HOST_REQUIREMENT = `planestro opens pull requests and reads CI on ${list(CODE_HOSTS.map((h) => h.host), 'or')} only (${list(CODE_HOSTS.map((h) => h.ci), 'or')}); ${UNSUPPORTED_SENTENCE}`;

/**
 * The host a git remote URL names, lower-cased, and never the credentials it may carry: `git@host:owner/repo.git`,
 * `ssh://git@host:22/…`, `https://user:token@host/…`. A local path has none.
 */
export function remoteHost(url: string): string | undefined {
  const u = url.trim();
  const scheme = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?(\[[^\]]+\]|[^/:]+)/i.exec(u);
  if (scheme) return /^file:/i.test(u) ? undefined : scheme[1].toLowerCase();
  const scp = /^(?:[^@/\s]+@)?([^/:\s]+):(?!\/\/)./.exec(u);
  // `C:\repo` is a path, not a host named C
  return scp && scp[1].length > 1 ? scp[1].toLowerCase() : undefined;
}

/** A remote URL fit to print: an http(s) one without its `user:token@` (or bare `token@`). An ssh user (`git@`) is no secret. */
export function remoteForDisplay(url: string): string {
  return url.trim().replace(/^(https?:\/\/)[^@/]*@/i, '$1');
}

/** `owner/name` when the remote is a repository on github.com. */
export function githubRepoOf(url: string): string | undefined {
  if (remoteHost(url) !== 'github.com') return undefined;
  return /[:/]([^/:]+\/[^/]+?)(?:\.git)?\/?$/.exec(url.trim())?.[1];
}
