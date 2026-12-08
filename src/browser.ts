/**
 * Neatlogs Browser SDK — `neatlogs/browser`
 *
 * A minimal, browser-safe client for sending traces to Neatlogs from web apps.
 * It has ZERO dependencies (no OpenTelemetry, no Node APIs) — only `fetch` — so
 * it bundles cleanly into front-end apps. It POSTs plain JSON to the backend's
 * simple trace endpoint (`/v1/trace`); the backend generates trace/span ids,
 * builds the hierarchy from nesting, infers cost from model+tokens, and pushes
 * through the normal pipeline. Nothing here streams OTLP.
 *
 * Usage:
 *   import { Neatlogs } from 'neatlogs/browser';
 *   const nl = new Neatlogs({ apiKey: 'nl_...' });
 *
 *   // one-shot AI interaction
 *   await nl.trackAI({ name: 'chat', model: 'gpt-4o', input, output,
 *                      tokens: { prompt: 10, completion: 5 } });
 *
 *   // a full nested trace (same shape the backend's POST /v1/trace accepts)
 *   await nl.trace({ name: 'support-chat', children: [
 *     { name: 'retrieve', query, documents },
 *     { name: 'answer', model: 'gpt-4o', input, output },
 *   ]});
 *
 *   // streaming: open, accumulate, finish
 *   const t = nl.startTrace({ name: 'chat', model: 'gpt-4o', input });
 *   t.finish({ output: full, tokens: { prompt, completion } });
 */

import { DEFAULT_INGEST_ENDPOINT } from './constants.js';

// Canonical identity attribute keys (inlined — this file stays dependency-free).
const END_USER_ID_KEY = "neatlogs.end_user.id";
const END_USER_METADATA_KEY = "neatlogs.end_user.metadata";
const SESSION_ID_KEY = "neatlogs.session.id";

// --- the simple trace shape the backend (/v1/trace) accepts --------------------
// Mirrors the server-side SimpleSpan; kept local so this file has no imports.

export interface NeatlogsLog {
  level?: string;
  message: string;
  timestamp?: string;
}

/**
 * Span kinds the backend accepts (the canonical set). `kind` is optional — when
 * omitted the backend infers it from the fields present.
 */
export type NeatlogsKind =
  | "WORKFLOW" | "AGENT" | "CHAIN" | "TOOL" | "RETRIEVER" | "RERANKER"
  | "EMBEDDING" | "LLM" | "GUARDRAIL" | "MCP_TOOL" | "TASK"
  | "VECTOR_STORE" | "EVALUATOR";

export interface NeatlogsSpan {
  name: string;
  /** Optional — the backend infers the kind from fields when omitted. */
  kind?: NeatlogsKind | string;
  input?: unknown;
  output?: unknown;
  model?: string;
  tokens?: { prompt?: number; completion?: number; total?: number };
  query?: unknown;
  documents?: unknown;
  tool_name?: string;
  passed?: boolean;
  score?: number;
  metadata?: Record<string, unknown>;
  status?: string;
  error?: string;
  start?: string;
  end?: string;
  /** Simplest way to record latency — the backend derives end from start + this. */
  duration_ms?: number;
  /**
   * Full canonical-attribute escape hatch. Send ANY neatlogs.* attribute the SDK
   * supports — e.g. { "neatlogs.llm.temperature": 0.7, "neatlogs.agent.role":
   * "researcher", "neatlogs.tool.parameters": {...} }. Non-canonical keys are
   * dropped server-side. The fields above (model/tokens/query/...) are shortcuts
   * for the common ones; explicit `attributes` win on conflict.
   */
  attributes?: Record<string, unknown>;
  children?: NeatlogsSpan[];
  logs?: NeatlogsLog[];
  /**
   * END-USER this trace belongs to — only meaningful on the ROOT of a trace
   * (overrides the client default). One end-user per trace; the backend rolls it
   * up to the trace and its session. Ignored on child spans.
   */
  endUserId?: string;
  /** Arbitrary end-user fields for the trace root (overrides the client default). */
  endUserMetadata?: Record<string, unknown>;
  /**
   * SESSION this trace belongs to — the conversation/thread grouping many turns.
   * Only meaningful on the ROOT of a trace (overrides the client default). Every
   * trace sharing a `sessionId` is grouped into one session in the dashboard; a new
   * trace per turn, all with the same `sessionId`, forms a multi-turn conversation.
   * Ignored on child spans.
   */
  sessionId?: string;
}

/** The root of a trace = a span node (its `name` becomes the workflow name). */
export type NeatlogsTrace = NeatlogsSpan;

export interface NeatlogsOptions {
  /**
   * Your Neatlogs WRITE key (`nlw_…`) — an ingest-only credential safe to embed in
   * browser code. (A full project key also works but should not be exposed client-side,
   * since it can read data.)
   */
  apiKey: string;
  /**
   * Project NAME to ingest into. REQUIRED when using a write key (the key identifies
   * you, not a project). Sent as the root `project` field on every trace. Ignored for
   * a full project key (already project-scoped).
   */
  project?: string;
  /** Backend base URL. Defaults to the same host the SDKs use. */
  endpoint?: string;
  /** Set false to validate calls without sending (default true). */
  enabled?: boolean;
  /**
   * Extra send attempts, waiting for Retry-After when the backend sends one (default 3).
   * A distributed trace from `startTrace(..., { distributed: true })` carries its own IDs,
   * which ingest dedupes, so it retries a network failure or a 408, 429 or 5xx reply.
   * Any other upload retries only a reply proving ingest did not accept it: a 408, or a
   * 429 or 503 with Retry-After. Otherwise a lost response could store the trace twice.
   */
  retries?: number;
  /** Called on transport errors instead of throwing (default: console.warn). */
  onError?: (err: unknown) => void;
  /**
   * Default END-USER identity for every trace this client sends — the user of
   * your app, not the operator. One end-user per trace; the backend rolls it up
   * to the trace and its session. A per-call `endUserId` (on trace()/trackAI())
   * overrides this. Set it once after login, e.g. `new Neatlogs({ apiKey, endUserId })`.
   */
  endUserId?: string;
  /** Default arbitrary end-user fields stored as JSON (e.g. { plan: 'pro' }). */
  endUserMetadata?: Record<string, unknown>;
  /**
   * Default SESSION for every trace this client sends — the conversation/thread
   * these traces belong to. A per-call `sessionId` (on trace()/trackAI()) overrides
   * this. Set it once per conversation, e.g. `new Neatlogs({ apiKey, sessionId: convId })`.
   */
  sessionId?: string;
}

export interface TrackResult {
  ok: boolean;
  trace_id?: string;
  span_id?: string;
  spans?: number;
  error?: string;
}

/** Shorthand for a single AI interaction → a one-span trace. */
export interface TrackAIInput {
  name: string;
  input?: unknown;
  output?: unknown;
  model?: string;
  tokens?: { prompt?: number; completion?: number; total?: number };
  metadata?: Record<string, unknown>;
  duration_ms?: number;
  /** Any canonical neatlogs.* attributes (see NeatlogsSpan.attributes). */
  attributes?: Record<string, unknown>;
  /** Override the inferred kind (defaults to LLM for trackAI). */
  kind?: NeatlogsKind | string;
  /** END-USER for this trace (overrides the client default). One per trace. */
  endUserId?: string;
  /** Arbitrary end-user fields for this trace (overrides the client default). */
  endUserMetadata?: Record<string, unknown>;
  /** SESSION this trace belongs to (overrides the client default). */
  sessionId?: string;
}

/** A started trace can also carry the child steps and final status recorded before finish(). */
export type BrowserTraceInput = TrackAIInput & Pick<NeatlogsSpan, "children" | "status" | "error" | "logs">;

export interface BrowserTrace {
  finish(final?: Partial<BrowserTraceInput>): Promise<TrackResult>;
}

export interface DistributedBrowserTrace extends BrowserTrace {
  readonly traceId: string;
  readonly spanId: string;
  /** Send this W3C header on the application request before calling finish(). */
  readonly traceparent: string;
}

type BrowserTracePayload = NeatlogsTrace & { trace_id?: string; span_id?: string };

export class Neatlogs {
  private readonly apiKey: string;
  private readonly project?: string;
  private readonly baseUrl: string;
  private readonly enabled: boolean;
  private readonly retries: number;
  private readonly onError: (err: unknown) => void;
  private readonly endUserId?: string;
  private readonly endUserMetadata?: Record<string, unknown>;
  private readonly sessionId?: string;

  constructor(opts: NeatlogsOptions) {
    if (!opts || !opts.apiKey) {
      throw new Error("Neatlogs: apiKey is required");
    }
    this.apiKey = opts.apiKey;
    this.project = opts.project;
    // Use the origin of the configured endpoint (same convention as the Node SDK),
    // so passing a full /v1/traces URL or a bare host both work. A malformed
    // endpoint throws instead of silently falling back to prod ingest, which
    // would misroute telemetry with no signal to the host app.
    const endpoint = opts.endpoint || DEFAULT_INGEST_ENDPOINT;
    const origin = safeOrigin(endpoint);
    if (origin === null) {
      throw new Error(`Neatlogs: invalid endpoint ${JSON.stringify(endpoint)}`);
    }
    this.baseUrl = origin;
    this.enabled = opts.enabled !== false;
    this.retries = Math.max(0, Math.floor(opts.retries ?? 3));
    this.endUserId = opts.endUserId;
    this.endUserMetadata = opts.endUserMetadata;
    this.sessionId = opts.sessionId;
    this.onError =
      opts.onError ||
      ((err) => {
        // eslint-disable-next-line no-console
        if (typeof console !== "undefined") console.warn("[neatlogs] send failed:", err);
      });
  }

  /** Send a full (optionally nested) trace. Returns the backend's result. */
  async trace(trace: NeatlogsTrace): Promise<TrackResult> {
    return this.post(trace);
  }

  /** Send a single AI interaction as a one-span trace (kind defaults to LLM). */
  async trackAI(ai: TrackAIInput): Promise<TrackResult> {
    const { name, kind, ...rest } = ai;
    return this.post({ name, kind: kind ?? "LLM", ...rest });
  }

  /**
   * Begin a trace you'll complete later (e.g. streaming). Buffers the partial
   * input; call `.finish()` with the final output/tokens to send it. With
   * `distributed: true`, use the returned traceparent on the backend request.
   * Nothing is sent to Neatlogs until `finish()`.
   */
  startTrace(initial: BrowserTraceInput, options: { distributed: true }): DistributedBrowserTrace;
  startTrace(initial: BrowserTraceInput, options?: { distributed?: boolean }): BrowserTrace;
  startTrace(initial: BrowserTraceInput, options?: { distributed?: boolean }): BrowserTrace | DistributedBrowserTrace {
    const startedAt = nowIso();
    let context: Omit<DistributedBrowserTrace, "finish"> | undefined;
    if (options?.distributed) {
      const traceId = randomId(16);
      const spanId = randomId(8);
      context = { traceId, spanId, traceparent: `00-${traceId}-${spanId}-01` };
    }
    return {
      ...context,
      finish: (final?: Partial<BrowserTraceInput>) => {
        const merged: BrowserTraceInput = { ...initial, ...(final ?? {}) };
        const { name, kind, ...rest } = merged;
        return this.post({
          name,
          kind: kind ?? "LLM",
          start: startedAt,
          end: nowIso(),
          ...rest,
          ...(context && { trace_id: context.traceId, span_id: context.spanId }),
        });
      },
    };
  }

  /**
   * Fold identity (end-user + session) onto the trace ROOT as canonical
   * attributes, and strip the convenience `endUserId`/`endUserMetadata`/`sessionId`
   * fields so they aren't sent as raw root fields. Per-call values win over the
   * client defaults; explicit `attributes` win over both. Only the root carries
   * identity — one end-user per trace, one session per trace.
   */
  private applyIdentity(body: NeatlogsTrace): NeatlogsTrace {
    const { endUserId, endUserMetadata, sessionId, ...rest } = body as NeatlogsTrace & {
      endUserId?: string;
      endUserMetadata?: Record<string, unknown>;
      sessionId?: string;
    };
    const id = endUserId ?? this.endUserId;
    const meta = endUserMetadata ?? this.endUserMetadata;
    const session = sessionId ?? this.sessionId;
    if (id === undefined && meta === undefined && session === undefined) {
      return rest;
    }

    const attributes: Record<string, unknown> = { ...(rest.attributes ?? {}) };
    if (id !== undefined && attributes[END_USER_ID_KEY] === undefined) {
      attributes[END_USER_ID_KEY] = String(id);
    }
    if (meta !== undefined && attributes[END_USER_METADATA_KEY] === undefined) {
      attributes[END_USER_METADATA_KEY] =
        typeof meta === "string" ? meta : JSON.stringify(meta);
    }
    if (session !== undefined && attributes[SESSION_ID_KEY] === undefined) {
      attributes[SESSION_ID_KEY] = String(session);
    }
    return { ...rest, attributes };
  }

  /** POST the trace JSON to the backend's /v1/trace endpoint. */
  private async post(body: BrowserTracePayload): Promise<TrackResult> {
    const httpKindPath = findHttpKind(body);
    if (httpKindPath) {
      const error = `HTTP spans are not supported (${httpKindPath}). Trace the semantic AI operation instead.`;
      this.onError(new Error(error));
      return { ok: false, error };
    }
    if (!this.enabled) return { ok: true };
    const { trace_id: expectedTraceId, span_id: expectedSpanId } = body;
    // Fold identity (end-user + session) onto the root before anything else.
    body = this.applyIdentity(body);
    // Inject the configured project name into the root (required for write keys;
    // ignored server-side for full project keys). A `project` already on the body wins.
    const payload =
      this.project && (body as any).project === undefined
        ? { ...body, project: this.project }
        : body;
    try {
      // Serialize once: every retry must carry exactly what the first attempt sent under these IDs,
      // even if the app changes the trace's children or logs while a retry waits.
      const serialized = JSON.stringify(payload);
      const send = () => fetch(`${this.baseUrl}/v1/trace`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: serialized,
        // keepalive lets the request survive a page unload (e.g. on navigation).
        keepalive: true,
      });
      // A lost upload loses the trace's root. Ingest dedupes an upload with its own IDs,
      // so only that one is retried when the outcome is unknown.
      const replayable = Boolean(expectedTraceId);
      let res: Response;
      for (let attempt = 0; ; attempt += 1) {
        try {
          res = await send();
        } catch (err) {
          if (!replayable || attempt >= this.retries) throw err;
          await sleep(retryDelayMs(attempt, null));
          continue;
        }
        if (attempt >= this.retries || !shouldRetry(res, replayable)) break;
        await sleep(retryDelayMs(attempt, res.headers.get("Retry-After")));
      }
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        const result = { ok: false, error: `HTTP ${res.status}${text ? `: ${text}` : ""}` };
        this.onError(new Error(result.error));
        return result;
      }
      const data = (await res.json().catch(() => ({}))) as Partial<TrackResult>;
      if (expectedTraceId && (data.trace_id !== expectedTraceId || data.span_id !== expectedSpanId)) {
        throw new Error("Ingest did not preserve the browser trace context. Verify that the endpoint supports distributed browser traces.");
      }
      return { ok: true, trace_id: data.trace_id, spans: data.spans, ...(data.span_id && { span_id: data.span_id }) };
    } catch (err) {
      // Never throw into the host app over telemetry.
      this.onError(err);
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}

// --- helpers (kept local, no imports) -----------------------------------------

const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

/** Without its own IDs an upload is retried only when the reply proves it was not accepted. */
function shouldRetry(res: Response, replayable: boolean): boolean {
  if (replayable) return RETRYABLE_STATUS.has(res.status);
  if (res.status === 408) return true;
  return (res.status === 429 || res.status === 503)
    && res.headers.get("Retry-After") !== null
    && res.headers.get("X-Neatlogs-Error-Code") !== "WRITE_OUTCOME_UNCERTAIN";
}
const MAX_RETRY_DELAY_MS = 10_000;

function retryDelayMs(attempt: number, retryAfter: string | null): number {
  const seconds = retryAfter === null ? NaN : Number(retryAfter);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, MAX_RETRY_DELAY_MS);
  return Math.min(500 * 2 ** attempt, MAX_RETRY_DELAY_MS);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomId(size: number): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(size));
  if (bytes.every((byte) => byte === 0)) bytes[size - 1] = 1;
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function safeOrigin(endpoint: string): string | null {
  try {
    return new URL(endpoint).origin;
  } catch {
    return null;
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

function findHttpKind(span: NeatlogsSpan, path = 'root'): string | null {
  const kindCandidates = [
    span.kind,
    span.attributes?.['neatlogs.span.kind'],
    span.attributes?.['openinference.span.kind'],
  ];
  if (kindCandidates.some((value) => String(value ?? '').trim().toUpperCase() === 'HTTP')) {
    return path;
  }
  for (let index = 0; index < (span.children?.length ?? 0); index += 1) {
    const childPath = findHttpKind(span.children![index], `${path}.children[${index}]`);
    if (childPath) return childPath;
  }
  return null;
}

export default Neatlogs;
