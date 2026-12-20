/**
 * Session identity.
 *
 * A *session* is one conversation / thread / journey — it groups the multiple
 * traces of a multi-turn interaction (one turn = one trace). Identity is
 * declared once at a trace boundary — `init()` (process-global default),
 * `trace()` (per-turn), or `span()` (per root) — via the `sessionId` option on
 * those existing constructs. The SDK stamps only the trace's ROOT span; the
 * backend rolls the value up to group the traces of a session together.
 *
 * For single-turn workflows a session maps 1:1 to a trace: when no session is
 * declared the backend backfills `session_id = trace_id`.
 *
 * Canonical span attributes:
 *   `neatlogs.session.id` — the session identifier (string)
 *   `neatlogs.session.name` — sanitized human-readable session title (string, <= 255 code points)
 */

import { type Span } from '@opentelemetry/api';
import { getLogger } from './logger.js';
import {
  currentParentSessionId,
  currentSessionEntryPoint,
  currentSessionFeatureName,
  currentSessionId,
  currentSessionName,
} from './identity.js';

const logger = getLogger();

export const SESSION_ID_KEY = 'neatlogs.session.id';
export const SESSION_NAME_KEY = 'neatlogs.session.name';
export const PARENT_SESSION_ID_KEY = 'neatlogs.session.parent_id';
export const SESSION_FEATURE_NAME_KEY = 'neatlogs.session.feature.name';
export const SESSION_ENTRY_POINT_KEY = 'neatlogs.session.entry_point';
export const MAX_SESSION_NAME_CODE_POINTS = 255;

const MAX_RAW_SESSION_NAME_UNITS = 2048;
const MAX_CLEANED_ARRAY_FROM_UNITS = 1024;
const REDACTED_SECRET_PLACEHOLDER = '[REDACTED]';

// Non-whitespace ASCII controls (\x00-\x08, \x0e-\x1f, \x7f), C1 controls
// (\x80-\x9f), and Unicode Bidi formatting controls. Whitespace controls
// (\t, \n, \v, \f, \r) are collapsed via `/\s+/g` so word boundaries remain.
const SESSION_NAME_CONTROL_RE =
  /[\u0000-\u0008\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

const SESSION_NAME_SECRET_PATTERNS: readonly RegExp[] = [
  /(?<![A-Za-z0-9])Bearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:.*?-----END [A-Z0-9 ]*PRIVATE KEY-----)?/g,
  /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{16,}/g,
  /(?<![A-Za-z0-9])(?:nli|nlsa|nloa|nlor|nldc|nlpk|nlac|nlw)_[A-Za-z0-9_-]{12,}/g,
  /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}/g,
  /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{20,}/g,
];

export interface SessionAttributeOptions {
  sessionName?: string;
  parentSessionId?: string;
  sessionFeatureName?: string;
  sessionEntryPoint?: string;
}

function cleanOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.trim();
  return cleaned || undefined;
}

function stripLoneSurrogates(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += input[i] + input[i + 1];
        i += 1;
      }
    } else if (code < 0xdc00 || code > 0xdfff) {
      out += input[i];
    }
  }
  return out;
}

/**
 * Sanitize a session display name fail-open before stamping onto a root span.
 * Never throws into host application code; returns undefined if empty/invalid.
 */
export function sanitizeSessionName(value: unknown): string | undefined {
  try {
    if (typeof value !== 'string' || value.length === 0) return undefined;

    const raw =
      value.length > MAX_RAW_SESSION_NAME_UNITS
        ? value.slice(0, MAX_RAW_SESSION_NAME_UNITS)
        : value;

    const cleaned = stripLoneSurrogates(raw)
      .replace(SESSION_NAME_CONTROL_RE, '')
      .replace(/\s+/g, ' ')
      .trim();

    if (!cleaned) return undefined;

    let scrubbed = cleaned;
    for (const pattern of SESSION_NAME_SECRET_PATTERNS) {
      scrubbed = scrubbed.replace(pattern, REDACTED_SECRET_PLACEHOLDER);
    }

    const preBound =
      scrubbed.length > MAX_CLEANED_ARRAY_FROM_UNITS
        ? stripLoneSurrogates(scrubbed.slice(0, MAX_CLEANED_ARRAY_FROM_UNITS))
        : scrubbed;

    const bounded = Array.from(preBound)
      .slice(0, MAX_SESSION_NAME_CODE_POINTS)
      .join('')
      .trim();

    return bounded || undefined;
  } catch (error) {
    logger.debug(`[session] Failed to sanitize sessionName: ${error}`);
    return undefined;
  }
}

function setAttributeFailOpen(span: Span, key: string, value: string): void {
  try {
    span.setAttribute(key, value);
  } catch (error) {
    logger.debug(`[session] Failed to set ${key}: ${error}`);
  }
}

/**
 * Stamp the session id onto a ROOT span (best-effort). When `isRoot` is false
 * the span is a child and the value is ignored — the backend reads session from
 * the root span and groups traces by it.
 */
export function applySessionAttributes(
  span: Span,
  sessionId?: string,
  isRoot = true,
  options: SessionAttributeOptions = {},
): void {
  // Resolution at the root: explicit per-call arg wins, else the identify()
  // context (request-scoped). Non-root spans never carry session identity.
  if (!isRoot) {
    if (
      sessionId ||
      options.sessionName ||
      options.parentSessionId ||
      options.sessionFeatureName ||
      options.sessionEntryPoint
    ) {
      logger.debug(
        '[session] Ignoring session attributes on a non-root span — declare them on the ' +
          'trace root (top-level trace()/span()) or identify().',
      );
    }
    return;
  }

  const resolvedSessionId = sessionId ?? currentSessionId();
  if (resolvedSessionId) {
    try {
      span.setAttribute(SESSION_ID_KEY, String(resolvedSessionId));
    } catch (error) {
      logger.debug(`[session] Failed to set ${SESSION_ID_KEY}: ${error}`);
    }
  }

  const sessionName = sanitizeSessionName(
    options.sessionName ?? currentSessionName(),
  );
  if (sessionName) {
    setAttributeFailOpen(span, SESSION_NAME_KEY, sessionName);
  }

  const parentSessionId = cleanOptionalString(
    options.parentSessionId ?? currentParentSessionId(),
  );
  const comparableSessionId = cleanOptionalString(resolvedSessionId);
  if (parentSessionId && parentSessionId !== comparableSessionId) {
    setAttributeFailOpen(span, PARENT_SESSION_ID_KEY, parentSessionId);
  }

  const sessionFeatureName = cleanOptionalString(
    options.sessionFeatureName ?? currentSessionFeatureName(),
  );
  if (sessionFeatureName) {
    setAttributeFailOpen(span, SESSION_FEATURE_NAME_KEY, sessionFeatureName);
  }

  const sessionEntryPoint = cleanOptionalString(
    options.sessionEntryPoint ?? currentSessionEntryPoint(),
  );
  if (sessionEntryPoint) {
    setAttributeFailOpen(span, SESSION_ENTRY_POINT_KEY, sessionEntryPoint);
  }
}
