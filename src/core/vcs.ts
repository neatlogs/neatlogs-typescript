/**
 * Which commit of the application's own repository this process is running.
 *
 * Sources, first match wins:
 *
 * 1. an explicit `release` that is a full commit SHA;
 * 2. `vcs.*` attributes the application set on its resource or in
 *    `OTEL_RESOURCE_ATTRIBUTES`;
 * 3. the checkout that tracks the source file which set up the SDK;
 * 4. a hosting platform's commit variable, or a CI platform's when the code runs
 *    inside a checkout at that commit. Both need the platform's marker variable.
 *
 * Nothing is sent when none applies: the working directory says where a process
 * was started, not which code it runs. A branch or repository is only sent with
 * the commit it was read with, or when another source names the same commit.
 */
import { execFile, type ChildProcess } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, normalize, relative, resolve, sep } from 'node:path';

import type { Attributes } from '@opentelemetry/api';
import { Resource } from '@opentelemetry/resources';

export const VCS_REVISION = 'vcs.ref.head.revision';
export const VCS_BRANCH = 'vcs.ref.head.name';
export const VCS_REPOSITORY = 'vcs.repository.url.full';
export const VCS_DIRTY = 'neatlogs.vcs.dirty';
export const VCS_SOURCE = 'neatlogs.vcs.source';
const DEPRECATED_REVISION = 'vcs.repository.ref.revision';
const DECLARABLE = [VCS_REVISION, DEPRECATED_REVISION, VCS_BRANCH, VCS_REPOSITORY];

type Env = Record<string, string | undefined>;
export type VcsAttributes = Record<string, string>;

const SHA = /^[0-9a-f]{40}$/;
const SCP_REMOTE = /^(?:[^@/\s]+@)?([A-Za-z0-9.-]+):(?!\/\/)(\S+)$/;
const MAX_FILE_BYTES = 1 << 20;
const GIT_TIMEOUT_MS = 2000;

export function validSha(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.trim().toLowerCase();
  return SHA.test(cleaned) ? cleaned : undefined;
}

function text(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.trim();
  return cleaned && cleaned.length <= 1024 ? cleaned : undefined;
}

/** `https://host/path` with credentials, port and `.git` removed. */
export function normalizeRepositoryUrl(raw: unknown): string | undefined {
  const value = text(raw);
  if (!value) return undefined;
  let host: string | undefined;
  let path: string;
  if (value.includes('://')) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return undefined;
    }
    if (!['https:', 'http:', 'ssh:', 'git:', 'git+ssh:'].includes(url.protocol.toLowerCase())) {
      return undefined;
    }
    host = url.hostname;
    path = url.pathname;
  } else {
    const match = SCP_REMOTE.exec(value);
    if (!match) return undefined;
    host = match[1];
    path = match[2];
  }
  path = path.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
  const segments = path.split('/');
  if (!host || !path || segments.some((part) => part === '' || part === '.' || part === '..')) {
    return undefined;
  }
  return `https://${host.toLowerCase()}/${path}`;
}

/** Span attributes whose repository URL, if any, is safe to export. */
export function withoutRepositoryCredentials(attributes: Attributes): Attributes {
  const repository = attributes[VCS_REPOSITORY];
  const safe = normalizeRepositoryUrl(repository);
  if (repository === safe) return attributes;
  const { [VCS_REPOSITORY]: _unsafe, ...rest } = attributes;
  return safe ? { ...rest, [VCS_REPOSITORY]: safe } : rest;
}

function markerSet(env: Env, name: string): boolean {
  const value = (env[name] ?? '').trim().toLowerCase();
  return value !== '' && value !== '0' && value !== 'false';
}

function joinUrl(...parts: Array<string | undefined>): string | undefined {
  if (parts.some((part) => !part)) return undefined;
  const joined = parts.map((part) => part!.trim().replace(/^\/+|\/+$/g, '')).join('/');
  return normalizeRepositoryUrl(joined.includes('://') ? joined : `https://${joined}`);
}

function stripHeads(ref: string | undefined): string | undefined {
  const value = text(ref);
  return value?.startsWith('refs/heads/') ? value.slice('refs/heads/'.length) : value;
}

function readSmall(path: string): string | undefined {
  try {
    if (statSync(path).size > MAX_FILE_BYTES) return undefined;
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

const VERCEL_HOSTS: Record<string, string> = {
  github: 'github.com',
  gitlab: 'gitlab.com',
  bitbucket: 'bitbucket.org',
};

interface Platform {
  source: string;
  markers: string[];
  commit: (env: Env) => string | undefined;
  branch?: (env: Env) => string | undefined;
  repository?: (env: Env) => string | undefined;
}

const variable = (name: string) => (env: Env) => env[name];
const repositoryFrom = (name: string) => (env: Env) => normalizeRepositoryUrl(env[name]);

// Their variables describe the job's repository, which may not be the running code.
const CI_PLATFORMS = new Set([
  'github_actions',
  'gitlab_ci',
  'circleci',
  'buildkite',
  'aws_codebuild',
  'bitbucket_pipelines',
  'azure_pipelines',
]);

const PLATFORMS: Platform[] = [
  {
    source: 'vercel',
    markers: ['VERCEL'],
    commit: variable('VERCEL_GIT_COMMIT_SHA'),
    branch: variable('VERCEL_GIT_COMMIT_REF'),
    repository: (env) =>
      joinUrl(
        VERCEL_HOSTS[(env.VERCEL_GIT_PROVIDER ?? '').trim().toLowerCase()],
        env.VERCEL_GIT_REPO_OWNER,
        env.VERCEL_GIT_REPO_SLUG,
      ),
  },
  {
    source: 'netlify',
    markers: ['NETLIFY'],
    commit: variable('COMMIT_REF'),
    branch: variable('BRANCH'),
    repository: repositoryFrom('REPOSITORY_URL'),
  },
  {
    source: 'railway',
    markers: ['RAILWAY_ENVIRONMENT_NAME', 'RAILWAY_ENVIRONMENT'],
    commit: variable('RAILWAY_GIT_COMMIT_SHA'),
    branch: variable('RAILWAY_GIT_BRANCH'),
    repository: (env) => joinUrl('github.com', env.RAILWAY_GIT_REPO_OWNER, env.RAILWAY_GIT_REPO_NAME),
  },
  { source: 'render', markers: ['RENDER'], commit: variable('RENDER_GIT_COMMIT'), branch: variable('RENDER_GIT_BRANCH') },
  {
    source: 'heroku',
    markers: ['DYNO'],
    commit: (env) => validSha(env.HEROKU_BUILD_COMMIT) ?? env.HEROKU_SLUG_COMMIT,
  },
  { source: 'aws_amplify', markers: ['AWS_APP_ID'], commit: variable('AWS_COMMIT_ID'), branch: variable('AWS_BRANCH') },
  {
    source: 'cloudflare_workers',
    markers: ['WORKERS_CI'],
    commit: variable('WORKERS_CI_COMMIT_SHA'),
    branch: variable('WORKERS_CI_BRANCH'),
  },
  {
    source: 'cloudflare_pages',
    markers: ['CF_PAGES'],
    commit: variable('CF_PAGES_COMMIT_SHA'),
    branch: variable('CF_PAGES_BRANCH'),
  },
  {
    source: 'github_actions',
    markers: ['GITHUB_ACTIONS'],
    // On pull requests this is the merge commit, which is what CI checks out.
    commit: variable('GITHUB_SHA'),
    branch: variable('GITHUB_REF_NAME'),
    repository: (env) => joinUrl(env.GITHUB_SERVER_URL, env.GITHUB_REPOSITORY),
  },
  // CI_REPOSITORY_URL embeds the job token; CI_PROJECT_URL does not.
  {
    source: 'gitlab_ci',
    markers: ['GITLAB_CI'],
    commit: variable('CI_COMMIT_SHA'),
    branch: variable('CI_COMMIT_REF_NAME'),
    repository: repositoryFrom('CI_PROJECT_URL'),
  },
  {
    source: 'circleci',
    markers: ['CIRCLECI'],
    commit: variable('CIRCLE_SHA1'),
    branch: variable('CIRCLE_BRANCH'),
    repository: repositoryFrom('CIRCLE_REPOSITORY_URL'),
  },
  {
    source: 'buildkite',
    markers: ['BUILDKITE'],
    commit: variable('BUILDKITE_COMMIT'),
    branch: variable('BUILDKITE_BRANCH'),
    repository: repositoryFrom('BUILDKITE_REPO'),
  },
  {
    source: 'aws_codebuild',
    markers: ['CODEBUILD_BUILD_ID'],
    commit: variable('CODEBUILD_RESOLVED_SOURCE_VERSION'),
    branch: (env) => stripHeads(env.CODEBUILD_WEBHOOK_HEAD_REF),
    repository: repositoryFrom('CODEBUILD_SOURCE_REPO_URL'),
  },
  {
    source: 'bitbucket_pipelines',
    markers: ['BITBUCKET_BUILD_NUMBER'],
    commit: variable('BITBUCKET_COMMIT'),
    branch: variable('BITBUCKET_BRANCH'),
    repository: repositoryFrom('BITBUCKET_GIT_HTTP_ORIGIN'),
  },
  {
    source: 'azure_pipelines',
    markers: ['TF_BUILD'],
    commit: variable('BUILD_SOURCEVERSION'),
    branch: variable('BUILD_SOURCEBRANCHNAME'),
    repository: repositoryFrom('BUILD_REPOSITORY_URI'),
  },
];

function attributes(
  sha: string,
  source: string,
  branch?: string,
  repository?: string,
): VcsAttributes {
  return {
    [VCS_REVISION]: sha,
    [VCS_SOURCE]: source,
    ...(branch ? { [VCS_BRANCH]: branch } : {}),
    ...(repository ? { [VCS_REPOSITORY]: repository } : {}),
  };
}

function fromPlatform(env: Env): VcsAttributes | undefined {
  for (const platform of PLATFORMS) {
    if (!platform.markers.some((name) => markerSet(env, name))) continue;
    const sha = validSha(platform.commit(env));
    if (!sha) continue;
    return attributes(sha, platform.source, text(platform.branch?.(env)), platform.repository?.(env));
  }
  return undefined;
}

function decodeComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** `vcs.*` values the application set itself in OTEL_RESOURCE_ATTRIBUTES. */
function declaredInEnvironment(env: Env): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const entry of (env.OTEL_RESOURCE_ATTRIBUTES ?? '').split(',')) {
    const separator = entry.indexOf('=');
    if (separator < 1) continue;
    values[decodeComponent(entry.slice(0, separator).trim())] = decodeComponent(
      entry.slice(separator + 1).trim(),
    );
  }
  return values;
}

function findGitDir(start: string): { root: string; gitDir: string } | undefined {
  let current = resolve(start);
  for (;;) {
    const candidate = join(current, '.git');
    try {
      const stats = statSync(candidate);
      if (stats.isDirectory()) return { root: current, gitDir: candidate };
      if (stats.isFile()) {
        const content = readSmall(candidate) ?? '';
        if (!content.startsWith('gitdir:')) return undefined;
        return { root: current, gitDir: normalize(resolve(current, content.slice('gitdir:'.length).trim())) };
      }
    } catch {
      // No .git here; keep walking up.
    }
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function commonDir(gitDir: string): string {
  const pointer = readSmall(join(gitDir, 'commondir'))?.trim();
  return pointer ? normalize(resolve(gitDir, pointer)) : gitDir;
}

function resolveRef(gitDir: string, common: string, ref: string): string | undefined {
  if (ref.split('/').includes('..')) return undefined;
  for (const base of [gitDir, common]) {
    const value = readSmall(join(base, ref));
    if (value !== undefined) return validSha(value);
  }
  for (const line of (readSmall(join(common, 'packed-refs')) ?? '').split('\n')) {
    const space = line.indexOf(' ');
    if (space > 0 && line.slice(space + 1).trim() === ref) return validSha(line.slice(0, space));
  }
  return undefined;
}

function originUrl(common: string): string | undefined {
  let inOrigin = false;
  for (const raw of (readSmall(join(common, 'config')) ?? '').split('\n')) {
    const line = raw.trim();
    if (line.startsWith('[')) {
      inOrigin = line.replace(/\s+/g, ' ') === '[remote "origin"]';
      continue;
    }
    if (!inOrigin) continue;
    const separator = line.indexOf('=');
    if (separator > 0 && line.slice(0, separator).trim().toLowerCase() === 'url') {
      return normalizeRepositoryUrl(line.slice(separator + 1).trim());
    }
  }
  return undefined;
}

/** Whether the checkout's index lists `path` (index formats 2 and 3). */
function isTracked(gitDir: string, path: string): boolean {
  try {
    const index = readFileSync(join(gitDir, 'index'));
    if (index.toString('latin1', 0, 4) !== 'DIRC' || ![2, 3].includes(index.readUInt32BE(4))) {
      return false;
    }
    const name = Buffer.from(`${path}\0`);
    const length = Math.min(name.length - 1, 0xfff);
    for (let start = index.indexOf(name, 12); start >= 0; start = index.indexOf(name, start + 1)) {
      // The 16-bit flags before a name end with its length; format 3 may add 16 more.
      if ([2, 4].some((back) => (index.readUInt16BE(start - back) & 0xfff) === length)) return true;
    }
  } catch {
    // No readable index: the file cannot be tied to this checkout.
  }
  return false;
}

interface Checkout {
  root: string;
  attributes: VcsAttributes;
  sourcePath: string;
  tracksSource: boolean;
}

/** The repository holding `sourceFile`, read from `.git` files without a git binary. */
export function readCheckout(sourceFile: string | undefined): Checkout | undefined {
  if (!sourceFile) return undefined;
  try {
    const path = realpathSync(sourceFile);
    const found = findGitDir(dirname(path));
    if (!found) return undefined;
    const common = commonDir(found.gitDir);
    const head = (readSmall(join(found.gitDir, 'HEAD')) ?? '').trim();
    let sha: string | undefined;
    let branch: string | undefined;
    if (head.startsWith('ref:')) {
      const ref = head.slice('ref:'.length).trim();
      sha = resolveRef(found.gitDir, common, ref);
      branch = stripHeads(ref);
    } else {
      sha = validSha(head);
    }
    if (!sha) return undefined;
    const sourcePath = relative(found.root, path).split(sep).join('/');
    return {
      root: found.root,
      attributes: attributes(sha, 'git', branch, originUrl(common)),
      sourcePath,
      tracksSource: isTracked(found.gitDir, sourcePath),
    };
  } catch {
    return undefined;
  }
}

export function autoDetectEnabled(env: Env): boolean {
  return !['0', 'false', 'no'].includes((env.NEATLOGS_VCS_DETECT ?? '').trim().toLowerCase());
}

export interface CommitIdentityOptions {
  release?: string;
  /** Absolute path of the application file that set up the SDK. */
  sourceFile?: string;
  env?: Env;
}

/** The running commit, read once at setup and applied to exported resources. */
export class CommitIdentity {
  private readonly release: string | undefined;
  private readonly environment: Record<string, unknown>;
  private readonly checkout: Checkout | undefined;
  private readonly platform: VcsAttributes | undefined;
  private readonly resources = new WeakMap<Resource, Resource>();
  private changed = false;

  constructor({ release, sourceFile, env = process.env }: CommitIdentityOptions = {}) {
    this.release = validSha(release);
    this.environment = declaredInEnvironment(env);
    if (!autoDetectEnabled(env)) return;
    this.checkout = readCheckout(sourceFile);
    this.platform = fromPlatform(env);
    if (this.checkout) this.checkChanges(this.checkout);
  }

  private automatic(): VcsAttributes | undefined {
    const { checkout, platform } = this;
    if (checkout?.tracksSource) return checkout.attributes;
    if (!platform) return undefined;
    return !CI_PLATFORMS.has(platform[VCS_SOURCE]) ||
      checkout?.attributes[VCS_REVISION] === platform[VCS_REVISION]
      ? platform
      : undefined;
  }

  /** `vcs.*` values for a resource on which the application set `declared`. */
  attributes(declared: Readonly<Record<string, unknown>> = {}): VcsAttributes {
    const set = DECLARABLE.some((key) => key in declared) ? declared : this.environment;
    // A source other than "otel" marks values an earlier setup of this SDK wrote.
    const own = [undefined, 'otel'].includes(set[VCS_SOURCE] as string | undefined) ? set : {};
    const details: VcsAttributes = {};
    const branch = text(own[VCS_BRANCH]);
    const repository = normalizeRepositoryUrl(own[VCS_REPOSITORY]);
    if (branch) details[VCS_BRANCH] = branch;
    if (repository) details[VCS_REPOSITORY] = repository;
    const declaredSha = validSha(own[VCS_REVISION]) ?? validSha(own[DEPRECATED_REVISION]);

    const found = this.release
      ? attributes(this.release, 'release')
      : declaredSha
        ? attributes(declaredSha, 'otel')
        : this.automatic();
    if (!found) return details;
    const result = { ...found };
    for (const source of [
      { ...details, ...(declaredSha ? { [VCS_REVISION]: declaredSha } : {}) },
      this.checkout?.attributes,
      this.platform,
    ]) {
      if (source?.[VCS_REVISION] !== result[VCS_REVISION]) continue;
      for (const key of [VCS_BRANCH, VCS_REPOSITORY]) {
        if (!result[key] && source[key]) result[key] = source[key];
      }
    }
    return result;
  }

  /** `resource` naming one commit with its own repository, without credentials. */
  applyTo(resource: Resource): Resource {
    const cached = this.resources.get(resource);
    if (cached) return cached;
    const current = resource.attributes;
    const found = this.attributes(current);
    const replaced = found[VCS_REVISION] ? [...DECLARABLE, VCS_SOURCE] : [VCS_REPOSITORY];
    const next: Attributes = { ...found };
    for (const [key, value] of Object.entries(current)) {
      if (!replaced.includes(key)) next[key] = value;
    }
    const keys = Object.keys(next);
    const applied =
      keys.length === Object.keys(current).length && keys.every((key) => next[key] === current[key])
        ? resource
        : new Resource(next);
    if (!resource.asyncAttributesPending) this.resources.set(resource, applied);
    return applied;
  }

  /**
   * True once uncommitted changes to the commit of `resource` were seen at
   * startup. False means "not known", never "clean": the check skips untracked
   * files and does not see later edits.
   */
  hasChanges(resource: Resource): boolean {
    return (
      this.changed &&
      this.applyTo(resource).attributes[VCS_REVISION] === this.checkout?.attributes[VCS_REVISION]
    );
  }

  private checkChanges({ root, attributes: { [VCS_REVISION]: sha } }: Checkout): void {
    const status = ['status', '--porcelain=v2', '--branch', '--untracked-files=no'];
    const child = runGit(root, status, (output) => {
      const lines = output.split('\n');
      this.changed =
        lines.includes(`# branch.oid ${sha}`) &&
        lines.some((line) => line !== '' && !line.startsWith('#'));
    });
    // Never keep the process alive for this check.
    child?.unref();
  }
}

/** Passes on the output of a git command; empty when git is missing, slow or refuses. */
function runGit(root: string, args: string[], done: (output: string) => void): ChildProcess | undefined {
  const options = { env: gitEnv(), timeout: GIT_TIMEOUT_MS, maxBuffer: MAX_FILE_BYTES, windowsHide: true };
  try {
    return execFile('git', ['-C', root, ...args], options, (error, stdout) => done(error ? '' : stdout));
  } catch {
    done('');
    return undefined;
  }
}

/** Which of `paths` the commit itself holds; the index may list others. */
export async function filesInCommit(root: string, sha: string, paths: string[]): Promise<Set<string>> {
  const tree = ['ls-tree', '--full-tree', '--name-only', '-z', sha, '--', ...paths];
  const output = await new Promise<string>((resolve) => void runGit(root, tree, resolve));
  const listed = new Set(output.split('\0'));
  return new Set(paths.filter((path) => listed.has(path)));
}

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('GIT_')) env[key] = value;
  }
  env.GIT_OPTIONAL_LOCKS = '0';
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_NO_LAZY_FETCH = '1';
  return env;
}
