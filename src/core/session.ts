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
  normalizeSessionId,
} from './identity.js';

const logger = getLogger();

export const SESSION_ID_KEY = 'neatlogs.session.id';
export const SESSION_NAME_KEY = 'neatlogs.session.name';
export const PARENT_SESSION_ID_KEY = 'neatlogs.session.parent_id';
export const SESSION_FEATURE_NAME_KEY = 'neatlogs.session.feature.name';
export const SESSION_ENTRY_POINT_KEY = 'neatlogs.session.entry_point';
export const MAX_SESSION_NAME_CODE_POINTS = 255;

const MAX_RAW_SESSION_NAME_UNITS = 65_536;
const MAX_CLEANED_SESSION_NAME_UNITS = 1024;
const MAX_TOKEN_TAIL_CLEANED_UNITS = 512;
const MAX_TOKEN_TAIL_RAW_UNITS = 4096;
const REDACTED_SECRET_PLACEHOLDER = '[REDACTED]';

const SESSION_NAME_SECRET_PATTERNS: readonly RegExp[] = [
  /(?<![A-Za-z0-9])Bearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{16,}/g,
  /(?<![A-Za-z0-9])(?:nli|nlsa|nloa|nlor|nldc|nlpk|nlac|nlw)_[A-Za-z0-9_-]{12,}/g,
  /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}/g,
  /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{20,}/g,
  /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{20,}/g,
  /(?<![A-Za-z0-9])xox[a-z](?:\.xox[a-z])?-[A-Za-z0-9-]{10,}/g,
];

function isPemLabelCode(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) || // A-Z
    (code >= 0x30 && code <= 0x39) || // 0-9
    code === 0x20 // space
  );
}

/**
 * Monotonic O(N) PEM header/body scrubber (no regex backtracking).
 * Redacts `-----BEGIN <LABEL>-----` through matching `-----END <LABEL>-----`
 * or end of string when unclosed.
 */
function redactPemBlocks(value: string): string {
  const BEGIN_PREFIX = '-----BEGIN ';
  const END_PREFIX = '-----END ';
  const DASHES = '-----';

  let cursor = 0;
  let out = '';
  const len = value.length;

  while (cursor < len) {
    const start = value.indexOf(BEGIN_PREFIX, cursor);
    if (start === -1) {
      out += value.slice(cursor);
      break;
    }

    const labelStart = start + BEGIN_PREFIX.length;
    let p = labelStart;
    while (p < len && isPemLabelCode(value.charCodeAt(p))) {
      p += 1;
    }

    if (p === labelStart || !value.startsWith(DASHES, p)) {
      // No BEGIN_PREFIX can start inside [labelStart, p) because label chars exclude '-'.
      out += value.slice(cursor, p);
      cursor = p;
      continue;
    }

    out += value.slice(cursor, start) + REDACTED_SECRET_PLACEHOLDER;
    let searchPos = p + DASHES.length;
    let endAfter = -1;

    while (searchPos < len) {
      const endStart = value.indexOf(END_PREFIX, searchPos);
      if (endStart === -1) break;
      const endLabelStart = endStart + END_PREFIX.length;
      let ep = endLabelStart;
      while (ep < len && isPemLabelCode(value.charCodeAt(ep))) {
        ep += 1;
      }
      if (ep > endLabelStart && value.startsWith(DASHES, ep)) {
        endAfter = ep + DASHES.length;
        break;
      }
      // No END_PREFIX can start inside [endLabelStart, ep).
      searchPos = ep;
    }

    if (endAfter === -1) {
      cursor = len;
      break;
    }
    cursor = endAfter;
  }

  return out;
}

// Guard against very long JWTs (> cleaned + tail cap) whose signature segment
// falls past the truncation boundary.
const TRUNCATED_JWT_RE =
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}[A-Za-z0-9_.-]*$/;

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

// Non-whitespace ASCII controls (\x00-\x08, \x0e-\x1f, \x7f), C1 controls
// (\x80-\x9f), zero-width format chars (\u00AD, \u200B-\u200D, \u2060, \uFEFF),
// and Unicode Bidi formatting controls.
function isControlCode(code: number): boolean {
  return (
    code <= 0x0008 ||
    (code >= 0x000e && code <= 0x001f) ||
    (code >= 0x007f && code <= 0x009f) ||
    code === 0x00ad ||
    code === 0x061c ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    code === 0x2060 ||
    (code >= 0x2066 && code <= 0x2069) ||
    code === 0xfeff
  );
}

// ECMAScript /\s/ whitespace code units (excluding \uFEFF, stripped as a format char above).
function isWhitespaceCode(code: number): boolean {
  return (
    code === 0x0020 ||
    (code >= 0x0009 && code <= 0x000d) ||
    code === 0x00a0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000
  );
}

/**
 * Single linear pass that strips lone surrogates, ASCII/C1/Bidi controls, and
 * collapses whitespace runs into single spaces on the fly while bounding both
 * raw scanned code units and post-collapse output. If either cap is reached
 * mid-token, finishes reading the current non-whitespace token (up to the tail
 * ceiling) or drops truncated trailing partial tokens past 255 code points so
 * secrets are never sliced in half before secret regexes run.
 */
function extractBoundedCleanSessionName(value: string): {
  cleaned: string;
  tokenTruncated: boolean;
} {
  let out = '';
  let pendingSpace = false;
  let inToken = false;
  let tokenStart = 0;
  let i = 0;
  const rawLimit = Math.min(value.length, MAX_RAW_SESSION_NAME_UNITS);

  while (i < rawLimit && out.length < MAX_CLEANED_SESSION_NAME_UNITS) {
    const code = value.charCodeAt(i);

    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        if (pendingSpace) {
          if (out.length + 1 >= MAX_CLEANED_SESSION_NAME_UNITS) break;
          out += ' ';
          pendingSpace = false;
          tokenStart = out.length;
          inToken = true;
        } else if (!inToken) {
          tokenStart = out.length;
          inToken = true;
        }
        out += value[i] + value[i + 1];
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }

    if ((code >= 0xdc00 && code <= 0xdfff) || isControlCode(code)) {
      i += 1;
      continue;
    }

    if (isWhitespaceCode(code)) {
      if (out.length > 0) {
        pendingSpace = true;
        inToken = false;
      }
      i += 1;
      continue;
    }

    if (pendingSpace) {
      if (out.length + 1 >= MAX_CLEANED_SESSION_NAME_UNITS) break;
      out += ' ';
      pendingSpace = false;
      tokenStart = out.length;
      inToken = true;
    } else if (!inToken) {
      tokenStart = out.length;
      inToken = true;
    }
    out += value[i];
    i += 1;
  }

  let tokenTruncated = false;

  if (i < value.length && inToken) {
    const tailCleanedLimit = out.length + MAX_TOKEN_TAIL_CLEANED_UNITS;
    const tailRawLimit = Math.min(value.length, i + MAX_TOKEN_TAIL_RAW_UNITS);
    let tokenCompleted = false;
    let hitTailCleanedLimit = false;

    while (i < tailRawLimit) {
      const code = value.charCodeAt(i);

      if (code >= 0xd800 && code <= 0xdbff) {
        const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
        if (next >= 0xdc00 && next <= 0xdfff) {
          if (out.length >= tailCleanedLimit) {
            hitTailCleanedLimit = true;
            break;
          }
          out += value[i] + value[i + 1];
          i += 2;
        } else {
          i += 1;
        }
        continue;
      }

      if ((code >= 0xdc00 && code <= 0xdfff) || isControlCode(code)) {
        i += 1;
        continue;
      }

      if (isWhitespaceCode(code)) {
        tokenCompleted = true;
        break;
      }

      if (out.length >= tailCleanedLimit) {
        hitTailCleanedLimit = true;
        break;
      }

      out += value[i];
      i += 1;
    }

    if (!tokenCompleted && !hitTailCleanedLimit && i >= value.length) {
      tokenCompleted = true;
    }

    if (!tokenCompleted) {
      if (!hitTailCleanedLimit) {
        // Hit raw tail ceiling due to excessive control chars / lone surrogates
        // inside a single token: drop the incomplete trailing token.
        out = out.slice(0, tokenStart).trimEnd();
      } else if (tokenStart >= MAX_SESSION_NAME_CODE_POINTS * 2) {
        // Truncated trailing partial token begins past 255 code points: drop it
        // so it cannot leak even if earlier secrets shrink to [REDACTED].
        out = out.slice(0, tokenStart).trimEnd();
      } else {
        tokenTruncated = true;
      }
    }
  }

  return { cleaned: out, tokenTruncated };
}

/**
 * Sanitize a session display name fail-open before stamping onto a root span.
 * Never throws into host application code; returns undefined if empty/invalid.
 */
export function sanitizeSessionName(value: unknown): string | undefined {
  try {
    if (typeof value !== 'string' || value.length === 0) return undefined;

    const { cleaned, tokenTruncated } = extractBoundedCleanSessionName(value);
    if (!cleaned) return undefined;

    let scrubbed = redactPemBlocks(cleaned);
    for (const pattern of SESSION_NAME_SECRET_PATTERNS) {
      scrubbed = scrubbed.replace(pattern, REDACTED_SECRET_PLACEHOLDER);
    }
    if (tokenTruncated) {
      scrubbed = scrubbed.replace(TRUNCATED_JWT_RE, REDACTED_SECRET_PLACEHOLDER);
    }

    scrubbed = scrubbed.replace(/\s+/g, ' ').trim();
    if (!scrubbed) return undefined;

    const bounded = Array.from(scrubbed)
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

function readAttributeFailOpen(span: Span, key: string): unknown {
  try {
    const attrs = (span as any).attributes ?? (span as any)._attributes;
    return attrs && typeof attrs === 'object' ? attrs[key] : undefined;
  } catch {
    return undefined;
  }
}

function deleteAttributeFailOpen(span: Span, key: string): void {
  try {
    const attrs = (span as any).attributes ?? (span as any)._attributes;
    if (attrs && typeof attrs === 'object' && key in attrs) {
      delete attrs[key];
    }
  } catch (error) {
    logger.debug(`[session] Failed to clear ${key}: ${error}`);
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

  const perCallSessionId = normalizeSessionId(sessionId);
  const storeSessionId = normalizeSessionId(currentSessionId());
  const resolvedSessionId = perCallSessionId ?? storeSessionId;
  if (resolvedSessionId) {
    setAttributeFailOpen(span, SESSION_ID_KEY, resolvedSessionId);
  }

  // Only inherit store sessionName when sessionId was omitted or matches the
  // active identify() sessionId. A per-call sessionId override without an
  // explicit sessionName must never inherit the enclosing session's title.
  const sessionIdOverridden =
    perCallSessionId !== undefined && perCallSessionId !== storeSessionId;
  const effectiveSessionName =
    options.sessionName !== undefined
      ? options.sessionName
      : sessionIdOverridden
        ? undefined
        : currentSessionName();
  const sessionName = sanitizeSessionName(effectiveSessionName);
  if (sessionName) {
    setAttributeFailOpen(span, SESSION_NAME_KEY, sessionName);
  } else if (sessionIdOverridden || options.sessionName !== undefined) {
    // Clear any store sessionName previously stamped during SpanProcessor.onStart
    // or maybeOpenAutoRoot before per-call overrides were applied.
    deleteAttributeFailOpen(span, SESSION_NAME_KEY);
  }

  const storeParentSessionId = currentParentSessionId();
  const resolvedParentId = cleanOptionalString(
    options.parentSessionId ?? storeParentSessionId,
  );
  if (resolvedParentId && resolvedParentId !== resolvedSessionId) {
    setAttributeFailOpen(span, PARENT_SESSION_ID_KEY, resolvedParentId);
  } else if (
    options.parentSessionId !== undefined ||
    storeParentSessionId !== undefined ||
    (resolvedSessionId !== undefined &&
      cleanOptionalString(readAttributeFailOpen(span, PARENT_SESSION_ID_KEY)) ===
        resolvedSessionId)
  ) {
    deleteAttributeFailOpen(span, PARENT_SESSION_ID_KEY);
  }

  const sessionFeatureName = cleanOptionalString(
    options.sessionFeatureName ?? currentSessionFeatureName(),
  );
  if (sessionFeatureName) {
    setAttributeFailOpen(span, SESSION_FEATURE_NAME_KEY, sessionFeatureName);
  } else if (options.sessionFeatureName !== undefined) {
    deleteAttributeFailOpen(span, SESSION_FEATURE_NAME_KEY);
  }

  const sessionEntryPoint = cleanOptionalString(
    options.sessionEntryPoint ?? currentSessionEntryPoint(),
  );
  if (sessionEntryPoint) {
    setAttributeFailOpen(span, SESSION_ENTRY_POINT_KEY, sessionEntryPoint);
  } else if (options.sessionEntryPoint !== undefined) {
    deleteAttributeFailOpen(span, SESSION_ENTRY_POINT_KEY);
  }
}
