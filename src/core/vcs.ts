/**
 * Which commit of the application's own repository this process is running.
 *
 * Sources, first match wins: an explicit `release` that is a full commit SHA
 * (`init({ release })` / `NEATLOGS_RELEASE`), `OTEL_RESOURCE_ATTRIBUTES`, the
 * checkout the code runs from, then a hosting or CI platform's commit variable
 * (trusted only when that platform's own marker variable is set). Branch and
 * repository are only combined with a commit they belong to.
 */
import { execFile } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, normalize, resolve, sep } from 'node:path';

export const VCS_REVISION = 'vcs.ref.head.revision';
export const VCS_BRANCH = 'vcs.ref.head.name';
export const VCS_REPOSITORY = 'vcs.repository.url.full';
export const VCS_DIRTY = 'neatlogs.vcs.dirty';
export const VCS_SOURCE = 'neatlogs.vcs.source';

type Env = Record<string, string | undefined>;
export type VcsAttributes = Record<string, string>;

const SHA = /^[0-9a-f]{40}$/;
const SCP_REMOTE = /^(?:[^@/\s]+@)?([A-Za-z0-9.-]+):(?!\/\/)(\S+)$/;
const MAX_FILE_BYTES = 1 << 20;
const DIRTY_TIMEOUT_MS = 2000;

const dirtyChecks = new Map<string, { changed: boolean }>();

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

interface Declared {
  revision?: string;
  details: VcsAttributes;
}

/** `vcs.*` values the application set itself in OTEL_RESOURCE_ATTRIBUTES. */
function declaredAttributes(env: Env): Declared {
  const values: Record<string, string> = {};
  for (const entry of (env.OTEL_RESOURCE_ATTRIBUTES ?? '').split(',')) {
    const separator = entry.indexOf('=');
    if (separator < 1) continue;
    values[decodeComponent(entry.slice(0, separator).trim())] = decodeComponent(
      entry.slice(separator + 1).trim(),
    );
  }
  const details: VcsAttributes = {};
  const branch = text(values[VCS_BRANCH]);
  const repository = normalizeRepositoryUrl(values[VCS_REPOSITORY]);
  if (branch) details[VCS_BRANCH] = branch;
  if (repository) details[VCS_REPOSITORY] = repository;
  return {
    revision: text(values[VCS_REVISION]) ?? text(values['vcs.repository.ref.revision']),
    details,
  };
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

/** Read HEAD, branch and origin from `.git` files; no git binary needed. */
export function readLocalGit(start = process.cwd()): (VcsAttributes & { _root: string }) | undefined {
  try {
    const found = findGitDir(start);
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
    return { ...attributes(sha, 'git', branch, originUrl(common)), _root: found.root };
  } catch {
    return undefined;
  }
}

function autoDetectEnabled(env: Env): boolean {
  return !['0', 'false', 'no'].includes((env.NEATLOGS_VCS_DETECT ?? '').trim().toLowerCase());
}

/** The entry script's folder when it is the application's, else the working directory. */
function checkoutStart(): string {
  try {
    const entry = process.argv[1] ? realpathSync(process.argv[1]) : '';
    if (entry && !entry.includes(`${sep}node_modules${sep}`)) return dirname(entry);
  } catch {
    // `node -e`, a REPL or a removed file: fall back to the working directory.
  }
  return process.cwd();
}

/** `vcs.*` resource attributes for the running commit; empty when none is found. */
export function detectVcs(
  release?: string,
  options: { env?: Env; cwd?: string } = {},
): VcsAttributes {
  const env = options.env ?? process.env;
  const declared = declaredAttributes(env);
  try {
    const explicit = validSha(release);
    const declaredSha = validSha(declared.revision);
    const auto = autoDetectEnabled(env);
    const local = auto ? readLocalGit(options.cwd ?? checkoutStart()) : undefined;
    const platform = auto ? fromPlatform(env) : undefined;
    const found: VcsAttributes | undefined = explicit
      ? attributes(explicit, 'release')
      : declaredSha
        ? attributes(declaredSha, 'otel')
        : local ?? platform;
    if (!found) return declared.details;

    const sha = found[VCS_REVISION];
    const result: VcsAttributes = {};
    for (const [key, value] of Object.entries(found)) {
      if (!key.startsWith('_')) result[key] = value;
    }
    const donors: VcsAttributes[] = sha.startsWith((declared.revision ?? '').toLowerCase())
      ? [declared.details]
      : [];
    if (local?.[VCS_REVISION] === sha) donors.push(local);
    if (platform?.[VCS_REVISION] === sha) donors.push(platform);
    for (const donor of donors) {
      for (const key of [VCS_BRANCH, VCS_REPOSITORY]) {
        if (!(key in result) && donor[key]) result[key] = donor[key];
      }
    }
    if (local?.[VCS_REVISION] === sha) startDirtyCheck(local._root, sha);
    return result;
  } catch {
    return declared.details;
  }
}

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('GIT_')) env[key] = value;
  }
  env.GIT_OPTIONAL_LOCKS = '0';
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

function startDirtyCheck(root: string, sha: string): void {
  const check = { changed: false };
  dirtyChecks.set(sha, check);
  try {
    const child = execFile(
      'git',
      ['-C', root, 'status', '--porcelain=v2', '--branch', '--untracked-files=no'],
      { env: gitEnv(), timeout: DIRTY_TIMEOUT_MS, maxBuffer: MAX_FILE_BYTES, windowsHide: true },
      (error, stdout) => {
        if (error) return;
        const lines = String(stdout).split('\n');
        check.changed =
          lines.includes(`# branch.oid ${sha}`) &&
          lines.some((line) => line !== '' && !line.startsWith('#'));
      },
    );
    // Never keep the process alive for this check.
    child.on('error', () => {});
    child.unref();
  } catch {
    // git is not installed; leave the flag unknown.
  }
}

/**
 * True once uncommitted changes were seen at startup. False means "not known",
 * never "clean": the check skips untracked files and does not see later edits.
 */
export function vcsKnownDirty(sha: unknown): boolean {
  return typeof sha === 'string' && dirtyChecks.get(sha)?.changed === true;
}
