/** scripts/release/open-release-pr.sh against a real git remote and a fake gh. */
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = resolve(__dirname, '../../scripts/release/open-release-pr.sh');
const BRANCH = 'release-app/v1.0.1';
const FAKE_GH = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$GH_LOG"
case "$1 $2" in
  "pr list") [[ " $* " == *" --head "* ]] && cat "$GH_HEAD" || cat "$GH_OPEN" ;;
  "pr create") echo "https://github.com/neatlogs/neatlogs-typescript/pull/9"; exit "\${GH_CREATE_EXIT:-0}" ;;
esac
`;

const hasTools = ['bash', 'git', 'jq'].every((tool) => spawnSync(tool, ['--version']).status === 0);

function pullRequest(number: number, { state = 'OPEN', branch = BRANCH, fork = false } = {}) {
  return {
    number,
    state,
    url: `https://github.com/neatlogs/neatlogs-typescript/pull/${number}`,
    headRefName: branch,
    isCrossRepository: fork,
  };
}

describe.skipIf(!hasTools)('open-release-pr.sh', () => {
  let root: string;
  let work: string;

  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: work, encoding: 'utf8', stdio: 'pipe' }).trim();

  const remoteBranches = () =>
    Object.fromEntries(
      git('ls-remote', '--heads', 'origin')
        .split('\n')
        .map((line) => line.split('\trefs/heads/'))
        .map(([sha, name]) => [name, sha]),
    );

  const called = (command: string) =>
    readFileSync(join(root, 'gh.log'), 'utf8')
      .split('\n')
      .filter((line) => line.startsWith(command));

  function run({ head = [], open = [], env = {} }: { head?: object[]; open?: object[]; env?: object } = {}) {
    writeFileSync(join(root, 'head.json'), JSON.stringify(head));
    writeFileSync(join(root, 'open.json'), JSON.stringify(open));
    writeFileSync(join(root, 'gh.log'), '');
    return spawnSync('bash', [SCRIPT, BRANCH, 'chore(release): 1.0.1', 'body', 'version.txt'], {
      cwd: work,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${join(root, 'bin')}:${process.env.PATH}`,
        GH_LOG: join(root, 'gh.log'),
        GH_HEAD: join(root, 'head.json'),
        GH_OPEN: join(root, 'open.json'),
        ...env,
      },
    });
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'open-release-pr-'));
    work = join(root, 'work');
    mkdirSync(work);
    execFileSync('git', ['init', '-q', '--bare', join(root, 'remote.git')]);
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'test');
    git('config', 'user.email', 'test@example.com');
    git('remote', 'add', 'origin', join(root, 'remote.git'));
    writeFileSync(join(work, 'version.txt'), '1.0.0\n');
    writeFileSync(join(work, 'code.txt'), 'code\n');
    git('add', '.');
    git('commit', '-qm', 'start');
    git('push', '-q', 'origin', 'main');
    writeFileSync(join(work, 'version.txt'), '1.0.1\n');
    mkdirSync(join(root, 'bin'));
    writeFileSync(join(root, 'bin/gh'), FAKE_GH);
    chmodSync(join(root, 'bin/gh'), 0o755);
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('opens a pull request and leaves main alone', () => {
    const main = remoteBranches().main;
    expect(run().status).toBe(0);
    const branches = remoteBranches();
    expect(branches.main).toBe(main);
    expect(git('diff', '--name-only', main, branches[BRANCH])).toBe('version.txt');
    expect(called('pr create')).toHaveLength(1);
  });

  it('leaves an open pull request alone', () => {
    expect(run({ head: [pullRequest(5)] }).status).toBe(0);
    expect(called('pr create')).toHaveLength(0);
    expect(remoteBranches()).not.toHaveProperty([BRANCH]);
  });

  it('removes its branch when the pull request cannot be opened', () => {
    expect(run({ env: { GH_CREATE_EXIT: '1' } }).status).toBe(1);
    expect(remoteBranches()).not.toHaveProperty([BRANCH]);
  });

  it('respects a pull request someone closed', () => {
    const result = run({ head: [pullRequest(5, { state: 'CLOSED' })] });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Reopen it to release');
    expect(called('pr create')).toHaveLength(0);
  });

  it('ignores a fork that uses the release branch name', () => {
    expect(run({ head: [pullRequest(5, { fork: true })] }).status).toBe(0);
    expect(called('pr create')).toHaveLength(1);
  });

  it('refuses a branch it did not create', () => {
    git('push', '-q', 'origin', `main:refs/heads/${BRANCH}`);
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('exists without a pull request');
    expect(called('pr create')).toHaveLength(0);
  });

  it('refuses changes outside the release files', () => {
    writeFileSync(join(work, 'code.txt'), 'changed\n');
    expect(run().status).not.toBe(0);
    expect(remoteBranches()).not.toHaveProperty([BRANCH]);
  });

  it('closes only older release pull requests', () => {
    const open = [
      pullRequest(9),
      pullRequest(4, { branch: 'release-app/v1.0.0' }),
      pullRequest(3, { branch: 'release-app/v0.9.0', fork: true }),
      pullRequest(2, { branch: 'feature/x' }),
    ];
    expect(run({ open }).status).toBe(0);
    expect(called('pr close').map((line) => line.split(' ')[2])).toEqual(['4']);
  });
});
