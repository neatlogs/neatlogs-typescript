/** Source locations of application code: path formatting and the caller lookup. */
import { homedir } from 'node:os';
import { isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const FRAME = /^\s*at (?:(.*?) \()?((?:file:\/\/|\/|[A-Za-z]:[\\/]).*?):(\d+):\d+\)?$/;
const MAX_FRAMES = 64;

/** NEATLOGS_CAPTURE_CODE_LOCATION=false turns source locations off on every span. */
export function codeLocationCaptureEnabled(): boolean {
  return !['0', 'false', 'no'].includes(
    (process.env.NEATLOGS_CAPTURE_CODE_LOCATION ?? '').trim().toLowerCase(),
  );
}

/** Omit the home-directory prefix from user source paths. */
export function codeFilePath(filename: string): string {
  const fromHome = relative(homedir(), filename);
  const file =
    fromHome && fromHome !== '..' && !fromHome.startsWith('..' + sep) && !isAbsolute(fromHome)
      ? fromHome
      : filename;
  return file.split(sep).join('/');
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
export function userCallSite(): Record<string, string | number> | undefined {
  const frame = applicationFrame();
  if (!frame) return undefined;
  const path = codeFilePath(frame.file);
  return {
    'neatlogs.code.file.path': path,
    'neatlogs.code.line.number': frame.line,
    ...(frame.functionName ? { 'neatlogs.code.function.name': frame.functionName } : {}),
    'neatlogs.code.namespace': path.replace(/\.[^./\\]+$/, ''),
  };
}
