import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

import type { Attributes, Tracer } from '@opentelemetry/api';
import { Resource } from '@opentelemetry/resources';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Client } from '../../src/core/client.js';
import {
  FILE_PATH,
  FILE_REVISION,
  sourceFileAttributes,
  withoutAbsolutePaths,
} from '../../src/core/code-location.js';
import { trace } from '../../src/core/context.js';
import { FilteringExporter } from '../../src/core/filtering-exporter.js';
import { OTLPTraceExporter } from '../../src/core/otlp-trace-exporter.js';
import { NeatlogsSpanProcessor } from '../../src/core/span-processor.js';
import { flush, getTracerProvider, init, shutdown } from '../../src/init.js';
import {
  CommitIdentity,
  VCS_BRANCH,
  VCS_DIRTY,
  VCS_REPOSITORY,
  VCS_REVISION,
  VCS_SOURCE,
  normalizeRepositoryUrl,
  validSha,
} from '../../src/core/vcs.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const OTHER_SHA = 'fedcba9876543210fedcba9876543210fedcba98';
const SECRET_URL = 'https://user:tok_secret@github.com/acme/agent.git';
const CLEAN_URL = 'https://github.com/acme/agent';

function tempDir(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), 'neatlogs-vcs-')));
}

function write(path: string, content: string | Buffer = ''): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

function gitIndex(...names: string[]): Buffer {
  const header = Buffer.alloc(12);
  header.write('DIRC');
  header.writeUInt32BE(2, 4);
  header.writeUInt32BE(names.length, 8);
  const entries = names.map((name) => {
    const size = 62 + Buffer.byteLength(name);
    const entry = Buffer.alloc(size + 8 - (size % 8));
    entry.writeUInt16BE(Math.min(Buffer.byteLength(name), 0xfff), 60);
    entry.write(name, 62);
    return entry;
  });
  return Buffer.concat([header, ...entries, Buffer.alloc(20)]);
}

/** A repository written by hand, with an empty file per tracked name. */
function fakeRepo(
  root: string,
  options: { sha?: string; head?: string; packed?: boolean; origin?: string; tracked?: string[] } = {},
): string {
  const { sha = SHA, tracked = ['agent.ts'] } = options;
  const gitDir = join(root, '.git');
  write(join(gitDir, 'HEAD'), options.head ?? 'ref: refs/heads/main\n');
  write(join(gitDir, 'index'), gitIndex(...tracked));
  if (options.packed) write(join(gitDir, 'packed-refs'), `# pack-refs with: peeled\n${sha} refs/heads/main\n`);
  else write(join(gitDir, 'refs', 'heads', 'main'), `${sha}\n`);
  if (options.origin) {
    write(
      join(gitDir, 'config'),
      `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${options.origin}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`,
    );
  }
  for (const name of tracked) write(join(root, name));
  return gitDir;
}

function detect(
  release?: string,
  options: { env?: Record<string, string>; source?: string; declared?: Record<string, unknown> } = {},
) {
  const { env = {}, source, declared } = options;
  return new CommitIdentity({ release, env, sourceFile: source }).attributes(declared);
}

const GITHUB = {
  GITHUB_ACTIONS: 'true',
  GITHUB_REF_NAME: '42/merge',
  GITHUB_HEAD_REF: 'fix/retry',
  GITHUB_SERVER_URL: 'https://github.com',
  GITHUB_REPOSITORY: 'acme/agent',
};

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
    const env = { VERCEL_GIT_COMMIT_SHA: SHA, GIT_COMMIT: OTHER_SHA };
    expect(detect(undefined, { env })).toEqual({});
    expect(
      detect(undefined, {
        env: {
          ...env,
          VERCEL: '1',
          VERCEL_GIT_COMMIT_REF: 'main',
          VERCEL_GIT_PROVIDER: 'github',
          VERCEL_GIT_REPO_OWNER: 'acme',
          VERCEL_GIT_REPO_SLUG: 'agent',
        },
      }),
    ).toEqual({ [VCS_REVISION]: SHA, [VCS_SOURCE]: 'vercel', [VCS_BRANCH]: 'main', [VCS_REPOSITORY]: CLEAN_URL });
  });

  it('never takes the working directory as evidence', () => {
    const launchedFrom = tempDir();
    fakeRepo(launchedFrom);
    const source = write(join(tempDir(), 'agent.ts'));
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(launchedFrom);
    try {
      expect(detect()).toEqual({});
      expect(detect(undefined, { source })).toEqual({});
    } finally {
      cwd.mockRestore();
    }
  });

  it('needs the checkout to track the file', () => {
    const root = tempDir();
    fakeRepo(root, { tracked: ['agent.ts', 'src/handlers.ts'] });
    expect(detect(undefined, { source: join(root, 'src/handlers.ts') })[VCS_REVISION]).toBe(SHA);
    for (const untracked of ['handlers.ts', 'dist/agent.js', 'node_modules/lib/index.js']) {
      expect(detect(undefined, { source: write(join(root, untracked)) })).toEqual({});
    }
  });

  it('names the merge commit that CI checked out', () => {
    const root = tempDir();
    fakeRepo(root, { head: `${SHA}\n` });
    const env = { ...GITHUB, GITHUB_SHA: SHA };
    const expected = {
      [VCS_REVISION]: SHA,
      [VCS_SOURCE]: 'git',
      [VCS_BRANCH]: '42/merge',
      [VCS_REPOSITORY]: CLEAN_URL,
    };
    expect(detect(undefined, { env, source: join(root, 'agent.ts') })).toEqual(expected);
    // Built files are not tracked; the job's own checkout at that commit vouches for them.
    const built = write(join(root, 'dist', 'agent.js'));
    expect(detect(undefined, { env, source: built })).toEqual({ ...expected, [VCS_SOURCE]: 'github_actions' });
  });

  it('does not describe code from elsewhere with CI variables', () => {
    const root = tempDir();
    const env = { ...GITHUB, GITHUB_SHA: OTHER_SHA };
    expect(detect(undefined, { env, source: write(join(root, 'installed.js')) })).toEqual({});
    fakeRepo(root, { origin: 'git@github.com:fork/agent.git' });
    expect(detect(undefined, { env, source: join(root, 'agent.ts') })).toEqual({
      [VCS_REVISION]: SHA,
      [VCS_SOURCE]: 'git',
      [VCS_BRANCH]: 'main',
      [VCS_REPOSITORY]: 'https://github.com/fork/agent',
    });
  });

  it('never takes the GitLab repository from the token-bearing URL', () => {
    const root = tempDir();
    fakeRepo(root);
    const found = detect(undefined, {
      source: write(join(root, 'dist', 'agent.js')),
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

  it('applies release, then declared values, then the checkout, then the platform', () => {
    const root = tempDir();
    const source = join(root, 'agent.ts');
    const env: Record<string, string> = { RENDER: 'true', RENDER_GIT_COMMIT: 'b'.repeat(40) };
    expect(detect(undefined, { env, source })[VCS_SOURCE]).toBe('render');

    fakeRepo(root, { sha: 'a'.repeat(40) });
    expect(detect(undefined, { env, source })[VCS_REVISION]).toBe('a'.repeat(40));

    env.OTEL_RESOURCE_ATTRIBUTES = `${VCS_REVISION}=${'c'.repeat(40)},${VCS_REPOSITORY}=${CLEAN_URL}`;
    const fromEnv = { [VCS_REVISION]: 'c'.repeat(40), [VCS_SOURCE]: 'otel', [VCS_REPOSITORY]: CLEAN_URL };
    expect(detect(undefined, { env, source })).toEqual(fromEnv);
    expect(detect('v2.4.0', { env, source })).toEqual(fromEnv);

    const declared = { [VCS_REVISION]: 'd'.repeat(40) };
    expect(detect(undefined, { env, source, declared })).toEqual({ ...declared, [VCS_SOURCE]: 'otel' });
    expect(detect(SHA, { env, source, declared })).toEqual({ [VCS_REVISION]: SHA, [VCS_SOURCE]: 'release' });
  });

  it('does not pair a repository with a commit it was not given for', () => {
    expect(detect(SHA, { declared: { [VCS_REPOSITORY]: SECRET_URL, [VCS_BRANCH]: 'main' } })).toEqual({
      [VCS_REVISION]: SHA,
      [VCS_SOURCE]: 'release',
    });
    // Declared for the same commit, or with no commit at all.
    expect(detect(SHA, { declared: { [VCS_REVISION]: SHA, [VCS_REPOSITORY]: SECRET_URL } })[VCS_REPOSITORY]).toBe(
      CLEAN_URL,
    );
    expect(detect(undefined, { declared: { [VCS_REPOSITORY]: SECRET_URL } })).toEqual({ [VCS_REPOSITORY]: CLEAN_URL });
  });

  it('borrows the repository only from a checkout at the same commit', () => {
    const root = tempDir();
    fakeRepo(root, { origin: 'git@github.com:acme/agent.git' });
    const source = join(root, 'agent.ts');
    expect(detect(SHA, { source })[VCS_REPOSITORY]).toBe(CLEAN_URL);
    expect(detect(OTHER_SHA, { source })).toEqual({ [VCS_REVISION]: OTHER_SHA, [VCS_SOURCE]: 'release' });
  });

  it('can turn off auto-detection while an explicit commit still applies', () => {
    const root = tempDir();
    fakeRepo(root);
    const options = { env: { NEATLOGS_VCS_DETECT: 'false' }, source: join(root, 'agent.ts') };
    expect(detect(undefined, options)).toEqual({});
    expect(detect(SHA, options)).toEqual({ [VCS_REVISION]: SHA, [VCS_SOURCE]: 'release' });
  });

  it('reads packed refs and the origin without a git binary', () => {
    const root = tempDir();
    fakeRepo(root, { packed: true, origin: SECRET_URL, tracked: ['src/agent/main.ts'] });
    expect(detect(undefined, { source: join(root, 'src/agent/main.ts') })).toEqual({
      [VCS_REVISION]: SHA,
      [VCS_SOURCE]: 'git',
      [VCS_BRANCH]: 'main',
      [VCS_REPOSITORY]: CLEAN_URL,
    });
  });

  it('reads a linked worktree and a detached HEAD', () => {
    const root = tempDir();
    const gitDir = fakeRepo(join(root, 'main'), { head: `${SHA}\n`, origin: 'git@github.com:acme/agent.git' });
    expect(detect(undefined, { source: join(root, 'main', 'agent.ts') })[VCS_REVISION]).toBe(SHA);

    const worktreeGit = join(gitDir, 'worktrees', 'wt');
    write(join(worktreeGit, 'HEAD'), 'ref: refs/heads/feature\n');
    write(join(worktreeGit, 'commondir'), '../..\n');
    write(join(worktreeGit, 'index'), gitIndex('agent.ts'));
    write(join(gitDir, 'refs', 'heads', 'feature'), `${OTHER_SHA}\n`);
    write(join(root, 'wt', '.git'), `gitdir: ${worktreeGit}\n`);
    expect(detect(undefined, { source: write(join(root, 'wt', 'agent.ts')) })).toEqual({
      [VCS_REVISION]: OTHER_SHA,
      [VCS_SOURCE]: 'git',
      [VCS_BRANCH]: 'feature',
      [VCS_REPOSITORY]: CLEAN_URL,
    });
  });

  it('agrees with a real git index, and flags uncommitted changes but never a clean checkout', async () => {
    try {
      execFileSync('git', ['--version'], { stdio: 'ignore' });
    } catch {
      return;
    }
    const root = tempDir();
    const author = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com' };
    const committer = { GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: root, stdio: 'ignore', env: { ...process.env, ...author, ...committer } });
    const sourceFile = write(join(root, 'agent.ts'), 'export const a = 1;\n');
    git('init', '-q', '-b', 'main');
    git('add', 'agent.ts');
    git('commit', '-q', '-m', 'init');
    write(sourceFile, 'export const a = 2;\n');

    const commitIdentity = new CommitIdentity({ env: {}, sourceFile });
    const resource = new Resource(commitIdentity.attributes());
    expect(resource.attributes[VCS_SOURCE]).toBe('git');
    await vi.waitFor(() => expect(commitIdentity.hasChanges(resource)).toBe(true), { timeout: 5000 });

    const sink = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({ resource });
    provider.addSpanProcessor(new NeatlogsSpanProcessor({ ownAllSpans: true, commitIdentity }));
    provider.addSpanProcessor(new SimpleSpanProcessor(sink));
    provider.getTracer('neatlogs.trace').startSpan('root').end();
    expect(sink.getFinishedSpans()[0].attributes[VCS_DIRTY]).toBe(true);

    // Untracked files and later edits are not checked, so nothing is reported.
    git('checkout', '-q', 'agent.ts');
    write(join(root, 'untracked.ts'), 'export const b = 1;\n');
    const clean = new CommitIdentity({ env: {}, sourceFile });
    await new Promise((done) => setTimeout(done, 500));
    expect(clean.hasChanges(resource)).toBe(false);
  });
});

/** Runs `code` as the application file `path`. */
function runApp<T>(path: string, code: string, globals: Record<string, unknown>): T {
  const names = Object.keys(globals).join(', ');
  const run = vm.runInThisContext(`(function (${names}) { return ${code}; })`, { filename: path });
  return run(...Object.values(globals)) as T;
}

describe('commit on setup and export', () => {
  beforeEach(() => {
    for (const name of ['NEATLOGS_RELEASE', 'OTEL_RESOURCE_ATTRIBUTES', 'GITHUB_ACTIONS']) vi.stubEnv(name, '');
  });

  afterEach(async () => {
    await shutdown();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('reads the repository of the file that calls init() or Client()', async () => {
    const root = tempDir();
    fakeRepo(join(root, 'app'));
    fakeRepo(join(root, 'elsewhere'), { sha: OTHER_SHA });
    vi.spyOn(process, 'cwd').mockReturnValue(join(root, 'elsewhere'));
    const app = join(root, 'app', 'agent.ts');
    const options = "{ apiKey: 'test', workflowName: 'w', disableExport: true }";
    const start = () => runApp<Promise<void>>(app, `init(${options})`, { init });
    const revision = (provider: unknown) => (provider as { resource: Resource }).resource.attributes[VCS_REVISION];

    await start();
    expect(revision(getTracerProvider())).toBe(SHA);
    // Started while the previous setup is still closing.
    const closing = shutdown();
    await Promise.all([closing, start()]);
    expect(revision(getTracerProvider())).toBe(SHA);

    const client = runApp<Client>(app, `new Client(${options})`, { Client });
    expect(revision(client.tracerProvider)).toBe(SHA);
    await client.shutdown();
  });

  async function exported(resource: Resource, attributes = {}, commitIdentity?: CommitIdentity) {
    const sink = new InMemorySpanExporter();
    const exporter = new FilteringExporter(sink, undefined, undefined, undefined, commitIdentity);
    const provider = new BasicTracerProvider({ resource });
    provider.addSpanProcessor(new SimpleSpanProcessor(exporter));
    provider.getTracer('app').startSpan('s', { attributes }).end();
    await vi.waitFor(() => expect(sink.getFinishedSpans()).toHaveLength(1));
    return sink.getFinishedSpans()[0];
  }

  it('cleans whatever resource a span carries', async () => {
    const declared = new Resource({ [VCS_REPOSITORY]: SECRET_URL, [VCS_BRANCH]: 'main', team: 'support' });
    const span = await exported(declared, { [VCS_REPOSITORY]: SECRET_URL, step: 1 });
    expect(span.resource.attributes).toMatchObject({ [VCS_REPOSITORY]: CLEAN_URL, [VCS_BRANCH]: 'main', team: 'support' });
    expect(span.attributes).toEqual({ [VCS_REPOSITORY]: CLEAN_URL, step: 1 });
    expect(span).toMatchObject({ name: 's', ended: true });

    const released = await exported(declared, {}, new CommitIdentity({ release: SHA, env: {} }));
    expect(released.resource.attributes).toMatchObject({ [VCS_REVISION]: SHA, [VCS_SOURCE]: 'release', team: 'support' });
    expect(released.resource.attributes).not.toHaveProperty(VCS_REPOSITORY);
    expect(released.resource.attributes).not.toHaveProperty(VCS_BRANCH);
  });

  it('sends the commit and no credentials from a caller-owned provider', async () => {
    const sent: Array<{ name: string; resource: Resource }> = [];
    vi.stubEnv('NEATLOGS_DISABLE_EXPORT', '');
    vi.spyOn(OTLPTraceExporter.prototype, 'export').mockImplementation((spans, done) => {
      sent.push(...spans);
      done({ code: 0 });
    });
    const tracerProvider = new BasicTracerProvider({ resource: new Resource({ [VCS_REPOSITORY]: SECRET_URL }) });
    await init({ apiKey: 'test', release: SHA, tracerProvider, registerShutdownHandlers: false });
    await trace({ name: 'root', kind: 'WORKFLOW' }, async () => {});
    await flush();
    expect(sent.map(({ name }) => name)).toContain('root');
    for (const { resource } of sent) {
      expect(resource.attributes[VCS_REVISION]).toBe(SHA);
      expect(JSON.stringify(resource.attributes)).not.toContain('tok_secret');
    }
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

describe('file paths', () => {
  afterEach(async () => {
    await shutdown();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('names the commit that tracks a file in a repository', () => {
    const root = tempDir();
    fakeRepo(root, { tracked: ['src/social/dm.ts'] });
    expect(sourceFileAttributes(join(root, 'src/social/dm.ts'))).toEqual({
      [FILE_PATH]: 'src/social/dm.ts',
      [FILE_REVISION]: SHA,
    });
    const built = write(join(root, 'dist/social/dm.js'));
    expect(sourceFileAttributes(built)).toEqual({ [FILE_PATH]: 'dist/social/dm.js' });
    vi.stubEnv('NEATLOGS_VCS_DETECT', 'false');
    expect(sourceFileAttributes(write(join(root, 'src/other.ts')))).toEqual({ [FILE_PATH]: 'other.ts' });
  });

  it('starts at the application folder when there is no repository', () => {
    const app = join(tempDir(), 'srv', 'app');
    write(join(app, 'package.json'), '{}');
    write(join(app, 'dist', 'package.json'), '{}');
    expect(sourceFileAttributes(join(app, 'dist/social/dm.js'))).toEqual({ [FILE_PATH]: 'dist/social/dm.js' });
    expect(sourceFileAttributes(join(app, 'node_modules/@acme/agent/index.js'))).toEqual({
      [FILE_PATH]: 'node_modules/@acme/agent/index.js',
    });

    // No package.json: the working directory when it holds the file, else the file name alone.
    const plain = tempDir();
    vi.spyOn(process, 'cwd').mockReturnValue(plain);
    expect(sourceFileAttributes(join(plain, 'src/dm.js'))).toEqual({ [FILE_PATH]: 'src/dm.js' });
    expect(sourceFileAttributes(join(tempDir(), 'src/dm.js'))).toEqual({ [FILE_PATH]: 'dm.js' });
  });

  it('does not start at the home folder', () => {
    const home = tempDir();
    vi.stubEnv('HOME', home);
    write(join(home, 'package.json'), '{}');
    expect(sourceFileAttributes(join(home, 'clients/acme/agent.js'))).toEqual({ [FILE_PATH]: 'agent.js' });
  });

  it.each([
    ['/srv/secret/agent.js', 'agent.js'],
    ['../agent.js', undefined],
    ['C:\\srv\\agent.js', undefined],
    ['file:///srv/agent.js', undefined],
    ['~/agent.js', undefined],
    ['src/agent.js', 'src/agent.js'],
  ])('never exports %s as it is when absolute', (value, expected) => {
    const path = expected ? { [FILE_PATH]: expected, 'code.filepath': expected } : {};
    expect(withoutAbsolutePaths({ [FILE_PATH]: value, 'code.filepath': value, step: 1 })).toEqual({ ...path, step: 1 });
  });

  it('cleans paths in the exporter and does not confirm one the caller set', async () => {
    await init({ apiKey: 'test', disableExport: true, registerShutdownHandlers: false });
    const sink = new InMemorySpanExporter();
    getTracerProvider().addSpanProcessor(new SimpleSpanProcessor(new FilteringExporter(sink)));
    await trace({ name: 'here', kind: 'WORKFLOW' }, async () => {});
    await trace({ name: 'mapped', kind: 'WORKFLOW', [FILE_PATH]: '/srv/secret/dm.ts' }, async () => {});
    const find = (name: string) => sink.getFinishedSpans().find((span) => span.name === name)?.attributes;
    await vi.waitFor(() => expect(find('mapped')).toBeDefined());

    expect(find('here')).toMatchObject({
      [FILE_PATH]: 'tests/unit/vcs-provenance.test.ts',
      [FILE_REVISION]: expect.stringMatching(/^[0-9a-f]{40}$/),
    });
    expect(find('mapped')![FILE_PATH]).toBe('dm.ts');
    expect(find('mapped')).not.toHaveProperty([FILE_REVISION]);
    expect(JSON.stringify(find('mapped'))).not.toContain('/srv/secret');
  });

  async function exportedAttributes(resource: Attributes, attributes: Attributes) {
    const sink = new InMemorySpanExporter();
    const exporter = new FilteringExporter(sink);
    const provider = new BasicTracerProvider({ resource: new Resource(resource) });
    provider.addSpanProcessor(new SimpleSpanProcessor(exporter));
    provider.getTracer('app').startSpan('s', { attributes }).end();
    await provider.forceFlush();
    const [span] = sink.getFinishedSpans();
    return { span: span.attributes, resource: span.resource.attributes };
  }

  it('confirms only a file that the exported commit holds', async () => {
    const root = tempDir();
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root })
        .toString()
        .trim();
    git('init', '-q', '-b', 'main');
    write(join(root, 'agent.ts'));
    git('add', 'agent.ts');
    git('commit', '-q', '-m', root);
    write(join(root, 'staged.ts'));
    git('add', 'staged.ts');
    const commit = git('rev-parse', 'HEAD');
    const location = async (file: string, revision: string) =>
      (await exportedAttributes({ [VCS_REVISION]: revision }, sourceFileAttributes(join(root, file)))).span;

    expect(await location('agent.ts', commit)).toEqual({ [FILE_PATH]: 'agent.ts', [FILE_REVISION]: commit });
    // In the index, but not in the commit the trace reports.
    expect(sourceFileAttributes(join(root, 'staged.ts'))).toHaveProperty([FILE_REVISION], commit);
    expect(await location('staged.ts', commit)).toEqual({ [FILE_PATH]: 'staged.ts' });
    // In a commit, but not the one the trace reports.
    expect(await location('agent.ts', OTHER_SHA)).toEqual({ [FILE_PATH]: 'agent.ts' });
  });

  it('does not confirm a file when git cannot answer', async () => {
    const root = tempDir();
    fakeRepo(root, { sha: 'e'.repeat(40) });
    const attributes = sourceFileAttributes(join(root, 'agent.ts'));
    expect(attributes).toHaveProperty([FILE_REVISION]);
    const { span } = await exportedAttributes({ [VCS_REVISION]: 'e'.repeat(40) }, attributes);
    expect(span).toEqual({ [FILE_PATH]: 'agent.ts' });
  });

  it('applies the path rules to resource attributes too', async () => {
    const { resource } = await exportedAttributes({ [FILE_PATH]: '/srv/secret/dm.ts', [FILE_REVISION]: SHA, n: 1 }, {});
    expect(resource).toMatchObject({ [FILE_PATH]: 'dm.ts', n: 1 });
    expect(resource).not.toHaveProperty([FILE_REVISION]);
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
