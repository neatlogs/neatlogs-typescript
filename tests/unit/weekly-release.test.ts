/** scripts/weekly-release.mjs and tag-release.sh against real git repositories. */
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPTS = resolve(__dirname, '../../scripts');
const hasTools = ['bash', 'git', 'awk'].every((tool) => spawnSync('which', [tool]).status === 0);

describe.skipIf(!hasTools)('daily release', () => {
  let root: string;
  let work: string;

  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: work, encoding: 'utf8', stdio: 'pipe' }).trim();

  function commit(message: string) {
    git('add', '.');
    git('commit', '-qm', message);
    git('push', '-q', 'origin', 'main');
    return git('rev-parse', 'HEAD');
  }

  function changeCode(text: string) {
    writeFileSync(join(work, 'src/index.ts'), `// ${text}\n`);
    return commit(text);
  }

  function releaseCommit(version: string) {
    writeFileSync(join(work, 'package.json'), JSON.stringify({ name: 'neatlogs', version }));
    return commit(`release ${version}`);
  }

  function tag(name: string, target = 'HEAD', ...options: string[]) {
    git('tag', '-a', ...options, name, '-m', name, target);
    git('push', '-q', ...options, 'origin', `refs/tags/${name}`);
  }

  const remoteTag = (name: string) =>
    git('ls-remote', '--tags', 'origin', `refs/tags/${name}^{}`).split('\t')[0];

  /** Plan while npm's newest version is `published`. */
  function plan(published: string) {
    const registry = join(root, 'registry.mjs');
    const metadata = {
      'dist-tags': { latest: published },
      time: { [published]: '2026-01-01T00:00:00Z' },
      versions: { [published]: {} },
    };
    writeFileSync(registry, `globalThis.fetch = async () => Response.json(${JSON.stringify(metadata)});`);
    const output = execFileSync(
      process.execPath,
      ['--import', pathToFileURL(registry).href, 'scripts/weekly-release.mjs'],
      { cwd: work, encoding: 'utf8' },
    );
    return JSON.parse(output);
  }

  const tagRelease = (name: string, target: string) =>
    spawnSync('bash', ['scripts/release/tag-release.sh', name, target, 'Release'], {
      cwd: work,
      encoding: 'utf8',
    });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'weekly-release-'));
    work = join(root, 'work');
    mkdirSync(join(work, 'scripts/release'), { recursive: true });
    mkdirSync(join(work, 'src'));
    for (const script of ['weekly-release.mjs', 'release/tag-release.sh']) {
      copyFileSync(join(SCRIPTS, script), join(work, 'scripts', script));
    }
    execFileSync('git', ['init', '-q', '--bare', join(root, 'remote.git')]);
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'test');
    git('config', 'user.email', 'test@example.com');
    git('remote', 'add', 'origin', join(root, 'remote.git'));
    releaseCommit('1.0.0');
    tag('v1.0.0');
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('asks for a version bump when there is unreleased code', () => {
    changeCode('new');
    expect(plan('1.0.0')).toMatchObject({ action: 'publish', version: '1.0.1', bump: true });
  });

  it('builds a merged version from the merged commit', () => {
    const source = releaseCommit('1.0.1');
    expect(plan('1.0.0')).toMatchObject({ version: '1.0.1', bump: false, retry: false, source });
  });

  it('retries from the tagged commit after main moves', () => {
    const source = releaseCommit('1.0.1');
    tag('v1.0.1');
    changeCode('later work');
    expect(plan('1.0.0')).toMatchObject({ version: '1.0.1', bump: false, retry: true, source });
  });

  it('tags the given commit even when main has moved, and a rerun is safe', () => {
    const source = releaseCommit('1.0.1');
    changeCode('later work');
    expect(tagRelease('v1.0.1', source).status).toBe(0);
    expect(remoteTag('v1.0.1')).toBe(source);
    expect(tagRelease('v1.0.1', source).status).toBe(0);
  });

  it('refuses a tag that moved after planning', () => {
    releaseCommit('1.0.1');
    tag('v1.0.1');
    const { source } = plan('1.0.0');
    const moved = changeCode('not what was built');
    tag('v1.0.1', moved, '--force');
    const result = tagRelease('v1.0.1', source);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('was built and tested');
    expect(remoteTag('v1.0.1')).toBe(moved);
  });

  it('refuses a tag that moved only on the remote', () => {
    const source = releaseCommit('1.0.1');
    tag('v1.0.1');
    const moved = changeCode('not what was built');
    git('push', '-q', '--force', 'origin', `${moved}:refs/tags/v1.0.1`);
    expect(tagRelease('v1.0.1', source).status).toBe(1);
  });

  it.each(['v1.0.0', 'HEAD', ''])('tags only a full commit SHA, not "%s"', (target) => {
    expect(tagRelease('v1.0.1', target).status).toBe(1);
    expect(remoteTag('v1.0.1')).toBe('');
  });

  it('refuses a commit that is not on main', () => {
    git('checkout', '-qb', 'side');
    writeFileSync(join(work, 'src/index.ts'), '// unreviewed\n');
    git('add', '.');
    git('commit', '-qm', 'unreviewed');
    const side = git('rev-parse', 'HEAD');
    git('checkout', '-q', 'main');
    expect(tagRelease('v1.0.1', side).status).toBe(1);
    expect(remoteTag('v1.0.1')).toBe('');
  });
});
