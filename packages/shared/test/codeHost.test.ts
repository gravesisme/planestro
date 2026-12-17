import { describe, it, expect } from 'vitest';
import { codeHostUrl, GITHUB_HOST, remoteForDisplay, remoteHost, githubRepoOf, CODE_HOST_REQUIREMENT, CODE_HOSTS, UNSUPPORTED_CODE_HOSTS } from '../src/codeHost.ts';

describe('the code host, named once', () => {
  it('reads the host of a remote, never its credentials', () => {
    expect(remoteHost('git@github.com:acme/repo.git')).toBe('github.com');
    expect(remoteHost('https://github.com/acme/repo')).toBe('github.com');
    expect(remoteHost('https://ada:s3cret@GitLab.com/acme/repo.git')).toBe('gitlab.com');
    expect(remoteHost('ssh://git@bitbucket.org:22/acme/repo.git')).toBe('bitbucket.org');
    expect(remoteHost('git@github-work:acme/repo.git')).toBe('github-work');
    for (const local of ['/srv/git/repo.git', '../repo', 'file:///srv/git/repo.git', 'C:\\repos\\repo', '']) expect(remoteHost(local), local).toBeUndefined();
  });

  it('prints a remote without a token in it', () => {
    expect(remoteForDisplay('https://ada:s3cret@gitlab.com/acme/repo.git')).toBe('https://gitlab.com/acme/repo.git');
    expect(remoteForDisplay('https://ghp_token@github.com/acme/repo.git')).toBe('https://github.com/acme/repo.git');
    expect(remoteForDisplay('git@github.com:acme/repo.git')).toBe('git@github.com:acme/repo.git');
    expect(remoteForDisplay('ssh://git@github.com/acme/repo')).toBe('ssh://git@github.com/acme/repo');
  });

  it('finds owner/name only on github.com', () => {
    expect(githubRepoOf('git@github.com:acme/repo.git')).toBe('acme/repo');
    expect(githubRepoOf('https://github.com/acme/repo.git')).toBe('acme/repo');
    expect(githubRepoOf('https://github.com/acme/my.repo/')).toBe('acme/my.repo');
    expect(githubRepoOf('ssh://git@github.com/acme/repo')).toBe('acme/repo');
    expect(githubRepoOf('https://gitlab.com/acme/repo.git')).toBeUndefined();
    expect(githubRepoOf('https://github.com.evil.example/acme/repo.git')).toBeUndefined();
    expect(githubRepoOf('https://github.example.com/acme/repo.git')).toBeUndefined(); // GitHub Enterprise Server
  });

  it('the one-line requirement names every supported host, its CI, and every host that is not', () => {
    for (const h of CODE_HOSTS) { expect(CODE_HOST_REQUIREMENT).toContain(h.host); expect(CODE_HOST_REQUIREMENT).toContain(h.ci); }
    for (const n of UNSUPPORTED_CODE_HOSTS) expect(CODE_HOST_REQUIREMENT).toContain(n);
  });

  it('builds every address on the host', () => {
    expect(codeHostUrl.repo('acme/repo')).toBe('https://github.com/acme/repo');
    expect(codeHostUrl.pr('acme/repo', 12)).toBe('https://github.com/acme/repo/pull/12');
    expect(codeHostUrl.prChecks('acme/repo', 12)).toBe('https://github.com/acme/repo/pull/12/checks');
    expect(codeHostUrl.issue('acme/repo', 7)).toBe('https://github.com/acme/repo/issues/7');
    expect(codeHostUrl.ciRun('acme/repo', 99)).toBe('https://github.com/acme/repo/actions/runs/99');
    expect(GITHUB_HOST).toBe('github.com');
  });
});
