/** Source locations of application code: path formatting and the caller lookup. */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Attributes } from '@opentelemetry/api';

import { VCS_REVISION, autoDetectEnabled, readCheckout } from './vcs.js';

export const FILE_PATH = 'neatlogs.code.file.path';
/** The commit in which git tracks the file at that path. Absent when not known. */
export const FILE_REVISION = 'neatlogs.code.file.revision';

const PATH_KEYS = [FILE_PATH, 'code.file.path', 'code.filepath'];
const NAMESPACE_KEYS = ['neatlogs.code.namespace', 'code.namespace'];
const MAX_SOURCE_FILES = 8192;

const FRAME = /^\s*at (?:(.*?) \()?((?:file:\/\/|\/|[A-Za-z]:[\\/]).*?):(\d+):\d+\)?$/;
const MAX_FRAMES = 64;

/** NEATLOGS_CAPTURE_CODE_LOCATION=false turns source locations off on every span. */
export function codeLocationCaptureEnabled(): boolean {
  return !['0', 'false', 'no'].includes(
    (process.env.NEATLOGS_CAPTURE_CODE_LOCATION ?? '').trim().toLowerCase(),
  );
}

function inside(file: string, folder: string): string | undefined {
  const path = relative(folder, file);
  const outside = !path || path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path);
  return outside ? undefined : path.split(sep).join('/');
}

/** Neither the home nor the root folder says where an application starts. */
function isSharedFolder(folder: string): boolean {
  return folder === dirname(folder) || folder === homedir();
}

/** The outermost folder with a package.json, below the home and root folders. */
function projectFolder(file: string): string | undefined {
  let found: string | undefined;
  for (let folder = dirname(file); !isSharedFolder(folder); folder = dirname(folder)) {
    if (existsSync(join(folder, 'package.json'))) found = folder;
  }
  return found;
}

type SourceFileAttributes = { [FILE_PATH]: string; [FILE_REVISION]?: string };

function locate(file: string): SourceFileAttributes {
  const installed = file.lastIndexOf(`${sep}node_modules${sep}`);
  if (installed >= 0) return { [FILE_PATH]: file.slice(installed + 1).split(sep).join('/') };
  const checkout = autoDetectEnabled(process.env) ? readCheckout(file) : undefined;
  if (checkout) {
    return {
      [FILE_PATH]: checkout.sourcePath,
      ...(checkout.tracksSource ? { [FILE_REVISION]: checkout.attributes[VCS_REVISION] } : {}),
    };
  }
  const folder = projectFolder(file) ?? process.cwd();
  const path = isSharedFolder(folder) ? undefined : inside(file, folder);
  return { [FILE_PATH]: path ?? basename(file) };
}

const sourceFiles = new Map<string, SourceFileAttributes>();

/**
 * Where an application file is in its repository, never its absolute path.
 * Without a repository the path starts at the application's own folder, and
 * nothing confirms it.
 */
export function sourceFileAttributes(file: string): SourceFileAttributes {
  let attributes = sourceFiles.get(file);
  if (!attributes) {
    try {
      attributes = locate(file);
    } catch {
      attributes = { [FILE_PATH]: basename(file) };
    }
    if (sourceFiles.size < MAX_SOURCE_FILES) sourceFiles.set(file, attributes);
  }
  return attributes;
}

function isUnsafePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    (/^(?:[\\/~]|file:|[A-Za-z]:)/.test(value) || value.split(/[\\/]/).includes('..'))
  );
}

/** Span attributes whose source locations, whoever set them, are safe to export. */
export function withoutAbsolutePaths(attributes: Attributes): Attributes {
  const unsafe = [...PATH_KEYS, ...NAMESPACE_KEYS].filter((key) => isUnsafePath(attributes[key]));
  if (unsafe.length === 0) return attributes;
  const cleaned = { ...attributes };
  for (const key of unsafe) {
    const value = attributes[key] as string;
    delete cleaned[key];
    if (PATH_KEYS.includes(key) && isAbsolute(value)) cleaned[key] = sourceFileAttributes(value)[FILE_PATH];
  }
  return cleaned;
}

function frameFile(location: string): string {
  return location.startsWith('file:') ? fileURLToPath(location) : location;
}

function sdkDirectory(): string | undefined {
  const holder: { stack?: string } = {};
  Error.captureStackTrace(holder);
  const own = typeof holder.stack === 'string' ? FRAME.exec(holder.stack.split('\n')[1] ?? '') : null;
  if (!own) return undefined;
  const file = frameFile(own[2]);
  for (const folder of [`${sep}src${sep}`, `${sep}dist${sep}`]) {
    const index = file.lastIndexOf(folder);
    if (index >= 0) return file.slice(0, index + folder.length);
  }
  return undefined;
}

let sdkDir: string | undefined;
try {
  sdkDir = sdkDirectory();
} catch {
  sdkDir = undefined;
}

function isUserFile(file: string): boolean {
  return !file.includes(`${sep}node_modules${sep}`) && !(sdkDir && file.startsWith(sdkDir));
}

interface Frame {
  file: string;
  line: number;
  functionName?: string;
}

function applicationFrame(): Frame | undefined {
  const previousLimit = Error.stackTraceLimit;
  try {
    Error.stackTraceLimit = MAX_FRAMES;
    const holder: { stack?: string } = {};
    Error.captureStackTrace(holder, applicationFrame);
    if (typeof holder.stack !== 'string') return undefined;
    for (const line of holder.stack.split('\n').slice(1)) {
      const match = FRAME.exec(line);
      if (!match) continue;
      const file = frameFile(match[2]);
      if (!isUserFile(file)) continue;
      return { file, line: Number(match[3]), functionName: match[1]?.replace(/^(?:async|new) /, '') };
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    Error.stackTraceLimit = previousLimit;
  }
}

/** Absolute path of the nearest application file on the stack. */
export function applicationSourceFile(): string | undefined {
  return applicationFrame()?.file;
}

/** `neatlogs.code.*` attributes of the nearest application frame on the stack. */
export function userCallSite(): Attributes | undefined {
  const frame = applicationFrame();
  if (!frame) return undefined;
  const source = sourceFileAttributes(frame.file);
  return {
    ...source,
    'neatlogs.code.line.number': frame.line,
    ...(frame.functionName ? { 'neatlogs.code.function.name': frame.functionName } : {}),
    'neatlogs.code.namespace': source[FILE_PATH].replace(/\.[^./\\]+$/, ''),
  };
}
