import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';

import type { Tracer } from '@opentelemetry/api';
import { Resource } from '@opentelemetry/resources';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { trace } from '../../src/core/context.js';
import { NeatlogsSpanProcessor } from '../../src/core/span-processor.js';
import { getTracerProvider, init, shutdown } from '../../src/init.js';
import {
  VCS_BRANCH,
  VCS_DIRTY,
  VCS_REPOSITORY,
  VCS_REVISION,
  VCS_SOURCE,
  detectVcs,
  normalizeRepositoryUrl,
  validSha,
  vcsKnownDirty,
} from '../../src/core/vcs.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const OTHER_SHA = 'fedcba9876543210fedcba9876543210fedcba98';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'neatlogs-vcs-'));
}

function fakeRepo(
  root: string,
  options: { head?: string; refs?: Record<string, string>; packed?: Record<string, string>; origin?: string } = {},
): string {
  const gitDir = join(root, '.git');
  mkdirSync(join(gitDir, 'refs', 'heads'), { recursive: true });
  writeFileSync(join(gitDir, 'HEAD'), options.head ?? 'ref: refs/heads/main\n');
  for (const [ref, sha] of Object.entries(options.refs ?? {})) {
    writeFileSync(join(gitDir, ref), `${sha}\n`);
  }
  if (options.packed) {
    writeFileSync(
      join(gitDir, 'packed-refs'),
      '# pack-refs with: peeled fully-peeled sorted\n' +
        Object.entries(options.packed)
          .map(([ref, sha]) => `${sha} ${ref}\n`)
          .join(''),
    );
  }
  if (options.origin) {
    writeFileSync(
      join(gitDir, 'config'),
      `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${options.origin}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`,
    );
  }
  return gitDir;
}

describe('commit detection', () => {
  it.each([
    ['git@github.com:acme/agent.git', 'https://github.com/acme/agent'],
    ['https://x-access-token:ghs_secret@github.com/acme/agent.git', 'https://github.com/acme/agent'],
    ['https://gitlab-ci-token:secret@gitlab.com/g/sub/agent.git', 'https://gitlab.com/g/sub/agent'],
    ['ssh://git@github.com:22/acme/agent.git', 'https://github.com/acme/agent'],
    ['file:///srv/repos/agent.git', undefined],
    ['/srv/repos/agent', undefined],
    ['', undefined],
  ])('normalizes %s without credentials', (raw, expected) => {
    expect(normalizeRepositoryUrl(raw)).toBe(expected);
  });

  it.each([
    [SHA, SHA],
    [SHA.toUpperCase(), SHA],
    [SHA.slice(0, 7), undefined],
    ['v1.2.3', undefined],
  ])('accepts only full commit SHAs (%s)', (value, expected) => {
    expect(validSha(value)).toBe(expected);
  });

  it('trusts a platform commit only when its marker is set', () => {
    const cwd = tempDir();
    expect(detectVcs(undefined, { env: { VERCEL_GIT_COMMIT_SHA: SHA, GIT_COMMIT: OTHER_SHA }, cwd })).toEqual({});
    expect(
      detectVcs(undefined, {
        cwd,
        env: {
          VERCEL: '1',
          VERCEL_GIT_COMMIT_SHA: SHA,
          VERCEL_GIT_COMMIT_REF: 'main',
          VERCEL_GIT_PROVIDER: 'github',
          VERCEL_GIT_REPO_OWNER: 'acme',
          VERCEL_GIT_REPO_SLUG: 'agent',
        },
      }),
    ).toEqual({
      [VCS_REVISION]: SHA,
      [VCS_SOURCE]: 'vercel',
      [VCS_BRANCH]: 'main',
      [VCS_REPOSITORY]: 'https://github.com/acme/agent',
    });
  });

  it('never takes the GitLab repository from the token-bearing URL', () => {
    const found = detectVcs(undefined, {
      cwd: tempDir(),
      env: {
        GITLAB_CI: 'true',
        CI_COMMIT_SHA: SHA,
        CI_REPOSITORY_URL: 'https://gitlab-ci-token:secret@gitlab.com/g/agent.git',
        CI_PROJECT_URL: 'https://gitlab.com/g/agent',
      },
    });
    expect(found[VCS_REPOSITORY]).toBe('https://gitlab.com/g/agent');
    expect(JSON.stringify(found)).not.toContain('secret');
  });

  it('names the merge commit that ran on GitHub pull requests', () => {
    const cwd = tempDir();
    const event = join(cwd, 'event.json');
    writeFileSync(event, JSON.stringify({ pull_request: { head: { sha: OTHER_SHA } } }));
    expect(
      detectVcs(undefined, {
        cwd,
        env: {
          GITHUB_ACTIONS: 'true',
          GITHUB_EVENT_NAME: 'pull_request',
          GITHUB_EVENT_PATH: event,
          GITHUB_SHA: SHA,
          GITHUB_HEAD_REF: 'fix/retry',
          GITHUB_REF_NAME: '42/merge',
          GITHUB_SERVER_URL: 'https://github.com',
          GITHUB_REPOSITORY: 'acme/agent',
        },
      }),
    ).toEqual({
      [VCS_REVISION]: SHA,
      [VCS_SOURCE]: 'github_actions',
      [VCS_BRANCH]: '42/merge',
      [VCS_REPOSITORY]: 'https://github.com/acme/agent',
    });
  });

  it('prefers the checkout to a CI variable for another commit and repository', () => {
    const cwd = tempDir();
    fakeRepo(cwd, { refs: { 'refs/heads/main': SHA }, origin: 'git@github.com:fork/agent.git' });
    expect(
      detectVcs(undefined, {
        cwd,
        env: {
          GITHUB_ACTIONS: 'true',
          GITHUB_SHA: OTHER_SHA,
          GITHUB_SERVER_URL: 'https://github.com',
          GITHUB_REPOSITORY: 'acme/workflows',
        },
      }),
    ).toEqual({
      [VCS_REVISION]: SHA,
      [VCS_SOURCE]: 'git',
      [VCS_BRANCH]: 'main',
      [VCS_REPOSITORY]: 'https://github.com/fork/agent',
    });
  });

  it('applies release, then OTEL_RESOURCE_ATTRIBUTES, then the checkout, then the platform', () => {
    const cwd = tempDir();
    const env: Record<string, string> = { CIRCLECI: 'true', CIRCLE_SHA1: 'b'.repeat(40) };
    expect(detectVcs(undefined, { env, cwd })[VCS_SOURCE]).toBe('circleci');

    fakeRepo(cwd, { refs: { 'refs/heads/main': 'a'.repeat(40) } });
    expect(detectVcs(undefined, { env, cwd })[VCS_REVISION]).toBe('a'.repeat(40));

    env.OTEL_RESOURCE_ATTRIBUTES = `vcs.ref.head.revision=${'c'.repeat(40)},vcs.repository.url.full=https://github.com/acme/agent`;
    const declared = {
      [VCS_REVISION]: 'c'.repeat(40),
      [VCS_SOURCE]: 'otel',
      [VCS_REPOSITORY]: 'https://github.com/acme/agent',
    };
    expect(detectVcs(undefined, { env, cwd })).toEqual(declared);
    expect(detectVcs('v2.4.0', { env, cwd })).toEqual(declared);
    // The declared repository belongs to another commit than the release.
    expect(detectVcs(SHA, { env, cwd })).toEqual({ [VCS_REVISION]: SHA, [VCS_SOURCE]: 'release' });
  });

  it('completes a commit with a declared repository, without its credentials', () => {
    const env = { OTEL_RESOURCE_ATTRIBUTES: 'vcs.repository.url.full=https://user:tok_secret@github.com/acme/agent.git' };
    const cwd = tempDir();
    expect(detectVcs(SHA, { env, cwd })).toEqual({
      [VCS_REVISION]: SHA,
      [VCS_SOURCE]: 'release',
      [VCS_REPOSITORY]: 'https://github.com/acme/agent',
    });
    expect(detectVcs(undefined, { env, cwd })).toEqual({ [VCS_REPOSITORY]: 'https://github.com/acme/agent' });
  });

  it('reads the checkout of the entry script, not of the working directory', () => {
    const app = tempDir();
    fakeRepo(app, { refs: { 'refs/heads/main': SHA } });
    const entry = join(app, 'server.js');
    writeFileSync(entry, '');
    const library = join(app, 'node_modules', 'next', 'bin.js');
    mkdirSync(join(app, 'node_modules', 'next'), { recursive: true });
    writeFileSync(library, '');
    const elsewhere = tempDir();
    fakeRepo(elsewhere, { refs: { 'refs/heads/main': OTHER_SHA } });
    const previousEntry = process.argv[1];
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(elsewhere);
    try {
      process.argv[1] = entry;
      expect(detectVcs(undefined, { env: {} })[VCS_REVISION]).toBe(SHA);
      // A launcher such as `next start` says nothing about the application.
      process.argv[1] = library;
      expect(detectVcs(undefined, { env: {} })[VCS_REVISION]).toBe(OTHER_SHA);
    } finally {
      process.argv[1] = previousEntry;
      cwd.mockRestore();
    }
  });

  it('can turn off auto-detection while an explicit commit still applies', () => {
    const cwd = tempDir();
    fakeRepo(cwd, { refs: { 'refs/heads/main': 'a'.repeat(40) } });
    const env = { NEATLOGS_VCS_DETECT: 'false' };
    expect(detectVcs(undefined, { env, cwd })).toEqual({});
    expect(detectVcs(SHA, { env, cwd })[VCS_SOURCE]).toBe('release');
  });

  it('reads packed refs and the origin from a parent directory without git', () => {
    const root = tempDir();
    fakeRepo(root, {
      packed: { 'refs/heads/main': SHA },
      origin: 'https://x-access-token:ghs_secret@github.com/acme/agent.git',
    });
    const nested = join(root, 'src', 'agent');
    mkdirSync(nested, { recursive: true });
    expect(detectVcs(undefined, { env: {}, cwd: nested })).toEqual({
      [VCS_REVISION]: SHA,
      [VCS_SOURCE]: 'git',
      [VCS_BRANCH]: 'main',
      [VCS_REPOSITORY]: 'https://github.com/acme/agent',
    });
  });

  it('reads a linked worktree and a detached HEAD', () => {
    const root = tempDir();
    const main = join(root, 'main');
    mkdirSync(main);
    const gitDir = fakeRepo(main, { head: `${SHA}\n`, origin: 'git@github.com:acme/agent.git' });
    expect(detectVcs(undefined, { env: {}, cwd: main })[VCS_REVISION]).toBe(SHA);

    const worktreeGit = join(gitDir, 'worktrees', 'wt');
    mkdirSync(worktreeGit, { recursive: true });
    writeFileSync(join(worktreeGit, 'HEAD'), 'ref: refs/heads/feature\n');
    writeFileSync(join(worktreeGit, 'commondir'), '../..\n');
    writeFileSync(join(gitDir, 'refs', 'heads', 'feature'), `${OTHER_SHA}\n`);
    const checkout = join(root, 'wt');
    mkdirSync(checkout);
    writeFileSync(join(checkout, '.git'), `gitdir: ${worktreeGit}\n`);
    expect(detectVcs(undefined, { env: {}, cwd: checkout })).toEqual({
      [VCS_REVISION]: OTHER_SHA,
      [VCS_SOURCE]: 'git',
      [VCS_BRANCH]: 'feature',
      [VCS_REPOSITORY]: 'https://github.com/acme/agent',
    });
  });

  it('borrows the repository only from a local checkout at the same commit', () => {
    const cwd = tempDir();
    fakeRepo(cwd, { refs: { 'refs/heads/main': SHA }, origin: 'git@github.com:acme/agent.git' });
    expect(detectVcs(SHA, { env: {}, cwd })[VCS_REPOSITORY]).toBe('https://github.com/acme/agent');
    expect(detectVcs(OTHER_SHA, { env: {}, cwd })).toEqual({ [VCS_REVISION]: OTHER_SHA, [VCS_SOURCE]: 'release' });
  });

  it('flags uncommitted changes on every span and never claims a clean checkout', async () => {
    let gitAvailable = true;
    try {
      execFileSync('git', ['--version'], { stdio: 'ignore' });
    } catch {
      gitAvailable = false;
    }
    if (!gitAvailable) return;
    const cwd = tempDir();
    const git = (...args: string[]) =>
      execFileSync('git', args, {
        cwd,
        stdio: 'ignore',
        env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' },
      });
    git('init', '-q', '-b', 'main');
    writeFileSync(join(cwd, 'agent.ts'), 'export const a = 1;\n');
    git('add', 'agent.ts');
    git('commit', '-q', '-m', 'init');
    writeFileSync(join(cwd, 'agent.ts'), 'export const a = 2;\n');

    const found = detectVcs(undefined, { env: {}, cwd });
    const sha = found[VCS_REVISION];
    await vi.waitFor(() => expect(vcsKnownDirty(sha)).toBe(true), { timeout: 5000 });

    const sink = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({ resource: new Resource(found) });
    provider.addSpanProcessor(new NeatlogsSpanProcessor({ ownAllSpans: true }));
    provider.addSpanProcessor(new SimpleSpanProcessor(sink));
    const tracer = provider.getTracer('neatlogs.trace');
    const root = tracer.startSpan('root');
    root.end();
    expect(sink.getFinishedSpans()[0].attributes[VCS_DIRTY]).toBe(true);

    // Untracked files and later edits are not checked, so nothing is reported.
    git('checkout', '-q', 'agent.ts');
    writeFileSync(join(cwd, 'untracked.ts'), 'export const b = 1;\n');
    detectVcs(undefined, { env: {}, cwd });
    await new Promise((done) => setTimeout(done, 500));
    expect(vcsKnownDirty(sha)).toBe(false);
  });
});

describe('call sites of auto-captured spans', () => {
  // Instrumentation code lives in node_modules and starts the span itself.
  const instrumentedCall = vm.runInThisContext(
    "(function instrumentedCall(tracer) { const span = tracer.startSpan('ChatCompletion'); span.end(); })",
    { filename: join(tmpdir(), 'app', 'node_modules', 'fakelib', 'index.js') },
  ) as (tracer: Tracer) => void;

  function spans() {
    const sink = new InMemorySpanExporter();
    const provider = new BasicTracerProvider();
    provider.addSpanProcessor(new NeatlogsSpanProcessor({ ownAllSpans: true }));
    provider.addSpanProcessor(new SimpleSpanProcessor(sink));
    return { sink, tracer: provider.getTracer('@opentelemetry/instrumentation-openai') };
  }

  function callerLine(): number {
    const holder: { stack?: string } = {};
    Error.captureStackTrace(holder, callerLine);
    return Number(/:(\d+):\d+\)?$/m.exec(holder.stack!.split('\n')[1])![1]);
  }

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('records the application line that made the call', () => {
    const { sink, tracer } = spans();
    const line = callerLine() + 1;
    instrumentedCall(tracer);
    const [span] = sink.getFinishedSpans();
    expect(String(span.attributes['neatlogs.code.file.path'])).toMatch(/vcs-provenance\.test\.ts$/);
    expect(span.attributes['neatlogs.code.line.number']).toBe(line);
  });

  it('can be turned off', () => {
    vi.stubEnv('NEATLOGS_CAPTURE_CODE_LOCATION', 'false');
    const { sink, tracer } = spans();
    instrumentedCall(tracer);
    expect(sink.getFinishedSpans()[0].attributes).not.toHaveProperty('neatlogs.code.file.path');
  });

  it('keeps an explicit location', () => {
    const { sink, tracer } = spans();
    tracer.startSpan('custom', { attributes: { 'neatlogs.code.file.path': 'handlers/dm.ts' } }).end();
    const [span] = sink.getFinishedSpans();
    expect(span.attributes['neatlogs.code.file.path']).toBe('handlers/dm.ts');
    expect(span.attributes).not.toHaveProperty('neatlogs.code.line.number');
  });
});

describe('init({ release })', () => {
  afterEach(async () => {
    await shutdown();
    vi.unstubAllEnvs();
  });

  it('records a commit SHA as the release and the running commit', async () => {
    await init({ apiKey: 'test', disableExport: true, release: SHA, registerShutdownHandlers: false });
    const { attributes } = (getTracerProvider() as unknown as { resource: Resource }).resource;
    expect(attributes['neatlogs.provenance.release']).toBe(SHA);
    expect(attributes[VCS_REVISION]).toBe(SHA);
    expect(attributes[VCS_SOURCE]).toBe('release');
  });

  it('treats another release as a conflicting configuration', async () => {
    const options = { apiKey: 'test', disableExport: true, registerShutdownHandlers: false };
    await init({ ...options, release: SHA });
    await init({ ...options, release: SHA });
    await expect(init({ ...options, release: OTHER_SHA })).rejects.toMatchObject({ code: 'CONFLICTING_INIT' });
  });

  it.each([
    ['false', false],
    ['true', true],
  ])('NEATLOGS_CAPTURE_CODE_LOCATION=%s applies to trace()', async (value, captured) => {
    vi.stubEnv('NEATLOGS_CAPTURE_CODE_LOCATION', value);
    await init({ apiKey: 'test', disableExport: true, registerShutdownHandlers: false });
    const sink = new InMemorySpanExporter();
    getTracerProvider().addSpanProcessor(new SimpleSpanProcessor(sink));
    await trace({ name: 'inline', kind: 'WORKFLOW' }, async () => {});
    const span = sink.getFinishedSpans().find(({ name }) => name === 'inline')!;
    expect(Object.keys(span.attributes).some((key) => key.includes('code.'))).toBe(captured);
  });
});
