/**
 * Neatlogs opencode plugin.
 *
 * opencode loads plugins from its config (`opencode.json` → `"plugin": [...]`)
 * or from local `.opencode/plugin/*.ts` files. A plugin is an async factory that
 * receives an app context and returns lifecycle hooks. This plugin instruments
 * opencode automatically — no per-call wiring — turning each opencode TURN into
 * its own neatlogs trace (mirrors @neatlogs/claude-code):
 *
 *   WORKFLOW  <Session Title> · Turn <N>  (one TRACE per user turn; parents that turn's spans)
 *     ↳ LLM   assistant turn       (per completed assistant message)
 *     ↳ TOOL  tool execution       (tool.execute.before → tool.execute.after)
 *
 * A turn opens on `chat.message` and closes on `session.idle` (which fires after
 * the turn's full tool-loop settles) — NOT on each `message.completed`, so a
 * multi-round tool-using turn stays one trace. Every span carries
 * `neatlogs.conversation.id` = the opencode session ID and a per-turn trace id;
 * all of a session's turn-traces are grouped in the UI via `neatlogs.session.id`.
 *
 * Export model (mirrors @raindrop-ai/opencode-plugin and neatlogs-claude-code):
 * opencode loads the plugin in-process but `opencode run` is short-lived. Rather
 * than the OpenTelemetry BatchSpanProcessor (whose async, scheduled-delay export
 * + `beforeExit` shutdown races the teardown and drops spans), this plugin builds
 * spans directly and ships them via AWAITED `fetch(POST /v1/traces)` — and it
 * flushes after every completed assistant turn (incremental persistence) plus a
 * final flush on `session.idle`. A `neatlogs.trace.complete` marker is sent so
 * the backend enqueues the trace for finalization (simplification → UI).
 *
 * Setup — either:
 *   • npm package, in opencode.json: `{ "plugin": ["neatlogs/opencode"] }`, OR
 *   • local file `.opencode/plugin/neatlogs.ts`:
 *       export { NeatlogsOpencodePlugin as default } from 'neatlogs/opencode';
 *
 * Env:
 *   NEATLOGS_API_KEY            required to export
 *   NEATLOGS_ENDPOINT           backend base URL (default https://ingest.neatlogs.com)
 *   NEATLOGS_SESSION_NAME       optional explicit session display name override
 */

import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  statSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  TraceShipper,
  type OtlpSpan,
  type OtlpKeyValue,
  SpanStatusCode,
  generateTraceId,
  generateSpanId,
  nowNanoString,
  msToNanoString,
  attrStr,
  attrInt,
  attrDouble,
} from './opencode-trace-shipper.js';
import { DEFAULT_INGEST_ENDPOINT } from './constants.js';
import {
  MAX_SESSION_NAME_CODE_POINTS,
  SESSION_NAME_KEY,
  sanitizeSessionName,
} from './core/session.js';

/** A span being built incrementally — ended (and shipped) later. */
interface OpenSpan {
  spanId: Uint8Array;
  parentSpanId?: Uint8Array;
  name: string;
  startNano: string;
  attributes: OtlpKeyValue[];
}

interface PromptComparable {
  raw: string;
  sanitized: string;
}

interface SessionState {
  /** Per-TURN trace id — minted when the turn's root opens, so each turn is its
   * own trace. Undefined between turns. */
  traceId?: Uint8Array;
  /** The current turn's WORKFLOW root span (created on chat.message, ended on idle). */
  rootSpan?: OpenSpan;
  /** Monotonic 1-based turn counter for this session (incremented in startRoot). */
  turnNumber: number;
  /** Validated explicit non-prompt session title (from session.created / session.updated / _input.sessionTitle). */
  explicitTitle?: string;
  /** Raw source of explicitTitle so out-of-order prompt arrivals can re-check it. */
  explicitTitleRaw?: string;
  /** Bounded normalized prompt prefixes recorded on this session for anti-prompt-leak checks. */
  promptComparables: PromptComparable[];
  /** Open TOOL spans keyed by callID → start time. */
  toolStarts: Map<string, { spanId: Uint8Array; startNano: string; tool: string; args: any }>;
  /** Accumulated assistant text per messageID (from text parts). */
  outputParts: Map<string, string>;
  /** Tool calls per assistant messageID (so a tool-only turn still has output). */
  toolCalls: Map<string, Array<{ name: string; input: any; callID: string }>>;
  /** assistant messageIDs already emitted (completion can fire repeatedly). */
  processed: Set<string>;
  /** Current user prompt (this turn's input). */
  currentInput: string;
  /** Captured system prompt. */
  systemPrompt?: string;
  /** Latest assistant text — the AGENT root's output on close. */
  lastAssistantText: string;
  /** Error of the turn's last assistant message (or session), if it failed. */
  turnError?: any;
}

export const NeatlogsOpencodePlugin = async (_ctx: any): Promise<Record<string, any>> => {
  const apiKey = (process.env.NEATLOGS_API_KEY ?? '').trim();
  const endpoint = (process.env.NEATLOGS_ENDPOINT ?? DEFAULT_INGEST_ENDPOINT).trim();
  const workflowName = 'OpenCode';
  const debug = String(process.env.NEATLOGS_DEBUG || '').toLowerCase() === 'true';
  const envSessionName = sanitizeSessionName(process.env.NEATLOGS_SESSION_NAME);
  const contextDir = resolveContextDirectory(_ctx);

  const shipper = new TraceShipper({ apiKey, endpoint, workflowName, debug });
  const sessions = new Map<string, SessionState>();

  function stateFor(sessionID: string): SessionState {
    let s = sessions.get(sessionID);
    if (!s) {
      s = {
        turnNumber: 0,
        promptComparables: [],
        toolStarts: new Map(),
        outputParts: new Map(),
        toolCalls: new Map(),
        processed: new Set(),
        currentInput: '',
        lastAssistantText: '',
      };
      sessions.set(sessionID, s);
    }
    return s;
  }

  /** Resolve a privacy-safe, non-prompt session title for `sessionID`. */
  function resolveSessionTitle(st: SessionState, sessionID: string): string {
    if (envSessionName) return envSessionName;
    if (st.explicitTitle && (!st.explicitTitleRaw || !isPromptDerivedTitle(st.explicitTitleRaw, st))) {
      return st.explicitTitle;
    }
    return buildStructuralSessionTitle(contextDir, sessionID);
  }

  /** Keep an open turn-root WORKFLOW span's name and `neatlogs.session.name` aligned. */
  function syncOpenRootSpan(st: SessionState, sessionID: string): void {
    if (!st.rootSpan) return;
    const sessionTitle = resolveSessionTitle(st, sessionID);
    st.rootSpan.name = formatTurnTitle(sessionTitle, st.turnNumber);
    const existing = st.rootSpan.attributes.find((a) => a.key === SESSION_NAME_KEY);
    if (existing) {
      existing.value = { stringValue: sessionTitle };
    } else {
      st.rootSpan.attributes.push({ key: SESSION_NAME_KEY, value: { stringValue: sessionTitle } });
    }
  }

  /** Start the per-turn WORKFLOW root span, minting a fresh trace id for this
   * turn (idempotent within a turn). `neatlogs.session.id` groups the session's
   * turn-traces in the UI. */
  function startRoot(st: SessionState, sessionID: string): void {
    if (st.rootSpan) return;
    st.turnNumber += 1;
    const sessionTitle = resolveSessionTitle(st, sessionID);
    st.traceId = generateTraceId();
    st.rootSpan = {
      spanId: generateSpanId(),
      name: formatTurnTitle(sessionTitle, st.turnNumber),
      startNano: nowNanoString(),
      attributes: [
        { key: 'neatlogs.span.kind', value: { stringValue: 'WORKFLOW' } },
        { key: 'neatlogs.workflow_name', value: { stringValue: workflowName } },
        { key: 'neatlogs.agent.framework', value: { stringValue: 'opencode' } },
        { key: 'neatlogs.conversation.id', value: { stringValue: sessionID } },
        { key: 'neatlogs.session.id', value: { stringValue: sessionID } },
        { key: SESSION_NAME_KEY, value: { stringValue: sessionTitle } },
      ],
    };
  }

  /** End + enqueue the WORKFLOW turn root, send the completion marker, and flush.
   * Clears the turn's trace id + accumulators so the next turn is a fresh trace. */
  async function closeAndFlush(st: SessionState, sessionID: string): Promise<void> {
    if (st.rootSpan && st.traceId) {
      syncOpenRootSpan(st, sessionID);
      const attrs = st.rootSpan.attributes.slice();
      setIO(attrs, 'WORKFLOW', st.currentInput || undefined, st.lastAssistantText || undefined);
      shipper.enqueue({
        traceId: st.traceId,
        spanId: st.rootSpan.spanId,
        name: st.rootSpan.name,
        kind: 1,
        startTimeUnixNano: st.rootSpan.startNano,
        endTimeUnixNano: nowNanoString(),
        attributes: attrs,
        status: statusFor(attrs, st.turnError),
      });
      // Completion marker — the backend only finalizes (simplifies → UI) a trace
      // once it sees a `neatlogs.trace.complete` span. Parented to the root.
      const m = nowNanoString();
      shipper.enqueue({
        traceId: st.traceId,
        spanId: generateSpanId(),
        parentSpanId: st.rootSpan.spanId,
        name: 'neatlogs.trace.complete',
        kind: 1,
        startTimeUnixNano: m,
        endTimeUnixNano: m,
        attributes: [
          { key: 'neatlogs.trace.complete', value: { boolValue: true } },
          { key: 'neatlogs.internal', value: { boolValue: true } },
          { key: 'neatlogs.span.kind', value: { stringValue: 'Neatlogs.INTERNAL' } },
        ],
      });
    }
    // Reset per-turn state so the next chat.message opens a brand-new trace.
    st.rootSpan = undefined;
    st.traceId = undefined;
    st.currentInput = '';
    st.lastAssistantText = '';
    st.turnError = undefined;
    st.processed.clear();
    st.outputParts.clear();
    st.toolCalls.clear();
    await shipper.flush();
    void sessionID;
  }

  return {
    /**
     * Awaited by opencode on scope teardown (registered via an internal
     * `addFinalizer`), unlike the fire-and-forget `event` hook. On a short-lived
     * `opencode run`, `session.idle`'s `await shipper.flush()` is a dangling
     * promise the process kills before the POST resolves — so we close any turn
     * still open and `settle()` all in-flight flushes here, before exit.
     */
    dispose: async () => {
      try {
        for (const [sessionID, st] of sessions) {
          if (st.rootSpan) await closeAndFlush(st, sessionID);
        }
        await shipper.settle();
      } catch {
        /* never break opencode over tracing */
      }
    },

    /** Fired when the user submits a prompt — open the turn's WORKFLOW root. */
    'chat.message': async (_input: any, output: any) => {
      try {
        const sessionID = String(_input?.sessionID ?? output?.sessionID ?? '');
        if (!sessionID) return;
        const st = stateFor(sessionID);
        const parts = output?.parts ?? [];
        const text = Array.isArray(parts)
          ? parts
              .filter((p: any) => p?.type === 'text' && typeof p.text === 'string')
              .map((p: any) => p.text)
              .join('\n')
          : '';
        if (text) {
          st.currentInput = text;
          recordPrompt(st, text);
        }
        if (typeof _input?.sessionTitle === 'string') {
          captureExplicitTitle(st, _input.sessionTitle);
        }
        startRoot(st, sessionID);
        syncOpenRootSpan(st, sessionID);
      } catch {
        /* ignore */
      }
    },

    /** Capture the system prompt. */
    'experimental.chat.system.transform': async (_input: any, output: any) => {
      try {
        const sessionID = String(_input?.sessionID ?? '');
        const parts = output?.system ?? output?.parts ?? output;
        const joined = Array.isArray(parts) ? parts.map((p: any) => (typeof p === 'string' ? p : p?.text ?? '')).join('\n') : String(parts ?? '');
        if (sessionID && joined) stateFor(sessionID).systemPrompt = joined;
      } catch {
        /* ignore */
      }
    },

    /** Global event bus — message parts, assistant completions, session lifecycle. */
    event: async ({ event }: { event: any }) => {
      try {
        await handleEvent(
          shipper,
          sessions,
          stateFor,
          startRoot,
          syncOpenRootSpan,
          closeAndFlush,
          event,
        );
      } catch {
        // never break opencode over tracing
      }
    },

    /** Tool start — record start time + args (span built atomically in `after`). */
    'tool.execute.before': async (input: any, output: any) => {
      try {
        const sessionID = String(input?.sessionID ?? '');
        if (!sessionID) return;
        const st = stateFor(sessionID);
        startRoot(st, sessionID);
        const callID = String(input?.callID ?? input?.tool ?? '');
        st.toolStarts.set(callID, {
          spanId: generateSpanId(),
          startNano: nowNanoString(),
          tool: String(input?.tool ?? 'tool'),
          args: output?.args,
        });
      } catch {
        /* ignore */
      }
    },

    /** Tool end — enqueue the completed TOOL span (parented to the turn root). */
    'tool.execute.after': async (input: any, result: any) => {
      try {
        const sessionID = String(input?.sessionID ?? '');
        if (!sessionID) return;
        const st = stateFor(sessionID);
        const callID = String(input?.callID ?? input?.tool ?? '');
        const start = st.toolStarts.get(callID);
        if (!start) return;
        st.toolStarts.delete(callID);
        if (!st.traceId) return;

        emitToolSpan(shipper, st, sessionID, start, result);
      } catch {
        /* ignore */
      }
    },
  };
};

// Convenience aliases so users can import under any common name.
export const neatlogsOpencodePlugin = NeatlogsOpencodePlugin;
export default NeatlogsOpencodePlugin;

// ---------------------------------------------------------------------------
// Event handling
// ---------------------------------------------------------------------------

function handleEvent(
  shipper: TraceShipper,
  sessions: Map<string, SessionState>,
  stateFor: (sessionID: string) => SessionState,
  startRoot: (st: SessionState, sessionID: string) => void,
  syncOpenRootSpan: (st: SessionState, sessionID: string) => void,
  closeAndFlush: (st: SessionState, sessionID: string) => Promise<void>,
  event: any,
): Promise<unknown> | undefined {
  const type = event?.type;
  const props = event?.properties ?? {};

  // Capture explicit non-prompt session titles from session lifecycle events.
  if (type === 'session.created' || type === 'session.updated') {
    const sessionID = props.info?.id ?? props.sessionID ?? props.session_id;
    const rawTitle = props.info?.title ?? props.title;
    if (!sessionID || typeof rawTitle !== 'string' || !rawTitle.trim()) return undefined;
    const sid = String(sessionID);
    const st = stateFor(sid);
    if (captureExplicitTitle(st, rawTitle)) {
      syncOpenRootSpan(st, sid);
    }
    return undefined;
  }

  // Accumulate text + tool-call parts on an assistant message.
  if (type === 'message.part.updated' || type === 'message.part.completed') {
    const part = props.part ?? props;
    const messageID = part?.messageID ?? part?.message_id;
    const sessionID = part?.sessionID ?? props.sessionID;
    if (!messageID || !sessionID) return undefined;
    const st = stateFor(String(sessionID));
    if (part?.type === 'text' && typeof part?.text === 'string') {
      st.outputParts.set(String(messageID), part.text);
    } else if (part?.type === 'tool' && part?.tool) {
      const list = st.toolCalls.get(String(messageID)) ?? [];
      const callID = String(part.callID ?? part.tool);
      const input = part?.state?.input ?? {};
      const existing = list.find((t) => t.callID === callID);
      if (existing) existing.input = input;
      else list.push({ name: String(part.tool), input, callID });
      st.toolCalls.set(String(messageID), list);
      // `tool.execute.after` only fires for a tool that returned; a failed
      // tool is reported here, so its span is closed from this event.
      const start = st.toolStarts.get(callID);
      if (part?.state?.status === 'error' && start && st.traceId) {
        st.toolStarts.delete(callID);
        emitToolSpan(shipper, st, String(sessionID), start, undefined, {
          name: 'ToolError',
          data: { message: String(part.state.error ?? 'tool failed') },
        });
      }
    }
    return undefined;
  }

  // Assistant message completed → emit the LLM span, then flush this turn.
  if (type === 'message.updated' || type === 'message.completed') {
    const info = props.info ?? props.message ?? props;
    const sessionID = info?.sessionID ?? info?.session_id;
    if (!sessionID) return undefined;
    if (info?.role !== 'assistant') return undefined;
    const completed = info?.time?.completed ?? info?.completed;
    const id = String(info?.id ?? '');
    // A failed message carries `error`; it is as final as a completed one.
    if ((!completed && !info?.error) || !id) return undefined;
    const st = stateFor(String(sessionID));
    if (st.processed.has(id)) return undefined;
    st.processed.add(id);
    startRoot(st, String(sessionID));
    // The turn ends as its last message did: a later success clears the error.
    st.turnError = info?.error;
    emitLlmSpan(shipper, st, info, String(sessionID));
    // Incremental persistence: ship this turn's spans now (don't wait for idle).
    return shipper.flush().catch(() => undefined);
  }

  if (type === 'session.error') {
    const st = props.sessionID ? sessions.get(String(props.sessionID)) : undefined;
    if (st && props.error && !st.turnError) st.turnError = props.error;
    return undefined;
  }

  // Session finished → end root, send completion marker, final flush.
  if (type === 'session.idle' || type === 'session.deleted') {
    const sessionID = props.sessionID ?? props.info?.id;
    if (!sessionID) return undefined;
    const st = sessions.get(String(sessionID));
    if (!st) return undefined;
    st.toolStarts.clear();
    const p = closeAndFlush(st, String(sessionID));
    if (type === 'session.deleted') sessions.delete(String(sessionID));
    return p;
  }

  return undefined;
}

function emitLlmSpan(shipper: TraceShipper, st: SessionState, info: any, sessionID: string): void {
  if (!st.traceId) return;
  const model = info?.modelID ?? info?.model ?? '';
  const provider = info?.providerID ?? info?.provider ?? '';

  const attrs: OtlpKeyValue[] = [
    { key: 'neatlogs.span.kind', value: { stringValue: 'LLM' } },
    { key: 'neatlogs.conversation.id', value: { stringValue: sessionID } },
  ];
  push(attrs, attrStr('neatlogs.llm.model_name', model ? String(model) : undefined));
  push(attrs, attrStr('neatlogs.llm.provider', provider ? String(provider) : undefined));

  let inIdx = 0;
  if (st.systemPrompt) {
    push(attrs, attrStr(`neatlogs.llm.input_messages.${inIdx}.role`, 'system'));
    push(attrs, attrStr(`neatlogs.llm.input_messages.${inIdx}.content`, st.systemPrompt));
    inIdx++;
  }
  if (st.currentInput) {
    push(attrs, attrStr(`neatlogs.llm.input_messages.${inIdx}.role`, 'user'));
    push(attrs, attrStr(`neatlogs.llm.input_messages.${inIdx}.content`, st.currentInput));
    setIO(attrs, 'LLM', st.currentInput, undefined);
  }

  const outText = st.outputParts.get(String(info?.id)) || messageText(info) || '';
  const toolCalls = st.toolCalls.get(String(info?.id)) ?? [];

  if (outText) {
    push(attrs, attrStr('neatlogs.llm.output_messages.0.role', 'assistant'));
    push(attrs, attrStr('neatlogs.llm.output_messages.0.content', outText));
    setIO(attrs, 'LLM', undefined, outText);
    st.lastAssistantText = outText;
  }
  // Tool-deciding turns often carry no text — render the tool call(s) as output.
  if (toolCalls.length) {
    toolCalls.forEach((tc, j) => {
      push(attrs, attrStr(`neatlogs.llm.tool_calls.${j}.name`, tc.name));
      push(attrs, attrStr(`neatlogs.llm.tool_calls.${j}.arguments`, safeStringify(tc.input ?? {})));
    });
    if (!outText) {
      const rendered = toolCalls.map((tc) => `→ ${tc.name}(${safeStringify(tc.input ?? {})})`).join('\n');
      push(attrs, attrStr('neatlogs.llm.output_messages.0.role', 'assistant'));
      push(attrs, attrStr('neatlogs.llm.output_messages.0.content', rendered));
      setIO(attrs, 'LLM', undefined, rendered);
    }
  }

  // Tokens: opencode message tokens { input, output, reasoning, cache:{read,write} }
  const tokens = info?.tokens;
  if (tokens) {
    push(attrs, attrInt('neatlogs.llm.token_count.prompt', tokens.input));
    push(attrs, attrInt('neatlogs.llm.token_count.completion', tokens.output));
    if (tokens.input != null && tokens.output != null) {
      push(attrs, attrInt('neatlogs.llm.token_count.total', tokens.input + tokens.output));
    }
    push(attrs, attrInt('neatlogs.llm.token_count.reasoning', tokens.reasoning));
    push(attrs, attrInt('neatlogs.llm.token_count.cache_read', tokens.cache?.read));
    push(attrs, attrInt('neatlogs.llm.token_count.cache_write', tokens.cache?.write));
  }
  push(attrs, attrDouble('neatlogs.llm.cost_usd', info?.cost));
  push(attrs, attrStr('neatlogs.llm.finish_reason', info?.finish ? String(info.finish) : undefined));

  // Use opencode's real start time when available (else now).
  const createdMs = info?.time?.created;
  const startNano = typeof createdMs === 'number' ? msToNanoString(Math.floor(createdMs)) : nowNanoString();

  shipper.enqueue({
    traceId: st.traceId,
    spanId: generateSpanId(),
    parentSpanId: st.rootSpan?.spanId,
    name: `opencode.llm.${model || 'model'}`,
    kind: 1,
    startTimeUnixNano: startNano,
    endTimeUnixNano: nowNanoString(),
    attributes: attrs,
    status: statusFor(attrs, info?.error),
  });

  // Reset accumulated parts for the next turn.
  if (info?.id) {
    st.outputParts.delete(String(info.id));
    st.toolCalls.delete(String(info.id));
  }
}

/** Enqueue a finished TOOL span (parented to the turn root). */
function emitToolSpan(
  shipper: TraceShipper,
  st: SessionState,
  sessionID: string,
  start: { spanId: Uint8Array; startNano: string; tool: string; args: any },
  result: any,
  error?: any,
): void {
  if (!st.traceId) return;
  const attrs: OtlpKeyValue[] = [
    { key: 'neatlogs.span.kind', value: { stringValue: 'TOOL' } },
    { key: 'neatlogs.tool.name', value: { stringValue: start.tool } },
    { key: 'neatlogs.conversation.id', value: { stringValue: sessionID } },
  ];
  if (start.args !== undefined) {
    // The shipper bypasses the SDK attribute-processor, so emit the
    // already-namespaced keys the backend consumer reads directly
    // (neatlogs.tool.input / .output and the generic neatlogs.input.value),
    // not the raw input.value/output.value the processor would map.
    setIO(attrs, 'TOOL', safeStringify(start.args), undefined);
    push(attrs, attrStr('neatlogs.tool.input', safeStringify(start.args)));
  }
  if (result?.title) push(attrs, attrStr('neatlogs.tool.title', String(result.title)));
  const out = result?.output ?? result?.result;
  if (out !== undefined) {
    const o = typeof out === 'string' ? out : safeStringify(out);
    setIO(attrs, 'TOOL', undefined, o);
    push(attrs, attrStr('neatlogs.tool.output', o));
  }
  if (result?.metadata !== undefined) {
    push(attrs, attrStr('neatlogs.tool.metadata', safeStringify(result.metadata)));
  }

  shipper.enqueue({
    traceId: st.traceId,
    spanId: start.spanId,
    parentSpanId: st.rootSpan?.spanId,
    name: `opencode.tool.${start.tool}`,
    kind: 1,
    startTimeUnixNano: start.startNano,
    endTimeUnixNano: nowNanoString(),
    attributes: attrs,
    status: statusFor(attrs, error),
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Span status for an opencode error (`{ name, data: { message } }`), which is
 * reported on the message or session instead of being thrown. A user abort is
 * a deliberate stop, not a failure. The shipper has no span events, so the
 * error type and message go on as attributes.
 */
function statusFor(attrs: OtlpKeyValue[], error: any): { code: number; message?: string } {
  if (!error) return { code: SpanStatusCode.OK };
  const name = String(error.name ?? 'Error');
  if (name === 'MessageAbortedError') {
    attrs.push({ key: 'neatlogs.stream.cancelled', value: { boolValue: true } });
    return { code: SpanStatusCode.UNSET };
  }
  const message = String(error.data?.message ?? error.message ?? name);
  push(attrs, attrStr('neatlogs.error.type', name));
  push(attrs, attrStr('neatlogs.error.message', message));
  return { code: SpanStatusCode.ERROR, message };
}

function push(arr: OtlpKeyValue[], kv: OtlpKeyValue | undefined): void {
  if (kv) arr.push(kv);
}

/**
 * Set generic input/output on a span using the ALREADY-NAMESPACED keys the
 * backend consumer reads. The OTel-SDK wrappers rely on the attribute-processor
 * to map raw `input.value` → `neatlogs.{kind}.input`; this plugin ships spans
 * directly (no processor), so it must emit the namespaced keys itself:
 *   neatlogs.input.value / neatlogs.output.value  (generic)
 *   neatlogs.{kind}.input / neatlogs.{kind}.output (kind-specific)
 * We also keep the raw input.value/output.value for any consumer that maps it.
 */
function setIO(arr: OtlpKeyValue[], kind: string, input?: string, output?: string): void {
  const k = kind.toLowerCase();
  if (input !== undefined) {
    push(arr, attrStr('input.value', input));
    push(arr, attrStr('neatlogs.input.value', input));
    push(arr, attrStr(`neatlogs.${k}.input`, input));
  }
  if (output !== undefined) {
    push(arr, attrStr('output.value', output));
    push(arr, attrStr('neatlogs.output.value', output));
    push(arr, attrStr(`neatlogs.${k}.output`, output));
  }
}

/** Flatten an opencode message's parts/content to readable text. */
function messageText(info: any): string {
  if (!info) return '';
  if (typeof info.text === 'string') return info.text;
  const parts = info.parts ?? info.content;
  if (typeof parts === 'string') return parts;
  if (!Array.isArray(parts)) return '';
  const out: string[] = [];
  for (const p of parts) {
    if (typeof p === 'string') out.push(p);
    else if (p && typeof p === 'object' && typeof p.text === 'string') out.push(p.text);
  }
  return out.join('');
}

function safeStringify(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return String(value);
  }
}

// ---------------------------------------------------------------------------
// Privacy-safe session naming & git metadata helpers (zero subprocess spawns)
// ---------------------------------------------------------------------------

const MAX_GIT_FILE_BYTES = 4096;
const MAX_GIT_PARENT_DEPTH = 16;
const MAX_PROMPT_COMPARE_RAW_UNITS = 65_536;
const MAX_PROMPT_COMPARE_CLEAN_UNITS = 1024;
const MAX_TRACKED_PROMPTS = 16;
const MAX_SHORT_ID_SCAN_UNITS = 256;

function resolveContextDirectory(ctx: any): string | undefined {
  const candidates = [ctx?.directory, ctx?.worktree, ctx?.project?.worktree];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return undefined;
}

/** Linear-time trailing `/` and `\` trimmer (avoids quadratic regex backtracking). */
function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (
    end > 0 &&
    (value.charCodeAt(end - 1) === 47 /* / */ || value.charCodeAt(end - 1) === 92 /* \ */)
  ) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

function extractRepoName(dir: string): string | undefined {
  const stripped = stripTrailingSlashes(dir.trim());
  if (!stripped) return undefined;
  let sep = stripped.length - 1;
  while (sep >= 0 && stripped.charCodeAt(sep) !== 47 && stripped.charCodeAt(sep) !== 92) {
    sep -= 1;
  }
  const base = sep >= 0 ? stripped.slice(sep + 1) : stripped;
  if (!base || base === '.' || base === '..' || /^[A-Za-z]:$/.test(base)) {
    return undefined;
  }
  return sanitizeSessionName(base);
}

function shortSessionId(sessionID: string): string {
  let out = '';
  const limit = Math.min(sessionID.length, MAX_SHORT_ID_SCAN_UNITS);
  for (let i = 0; i < limit && out.length < 8; i += 1) {
    const c = sessionID.charCodeAt(i);
    const allowed =
      (c >= 48 && c <= 57) || // 0-9
      (c >= 65 && c <= 90) || // A-Z
      (c >= 97 && c <= 122) || // a-z
      c === 95 || // _
      c === 45; // -
    if (allowed) out += sessionID[i];
  }
  return out;
}

function readBoundedRegularFile(
  filePath: string,
  maxBytes = MAX_GIT_FILE_BYTES,
): string | undefined {
  let fd: number | undefined;
  try {
    const lst = lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile()) return undefined;
    const flags =
      fsConstants.O_RDONLY |
      (fsConstants.O_NOFOLLOW ?? 0) |
      (fsConstants.O_NONBLOCK ?? 0);
    fd = openSync(filePath, flags);
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.size <= 0 || fst.size > maxBytes) return undefined;
    const buf = Buffer.allocUnsafe(fst.size);
    const bytesRead = readSync(fd, buf, 0, fst.size, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function parseBranchFromHead(headContent: string): string | undefined {
  const nl = headContent.indexOf('\n');
  let firstLine = nl >= 0 ? headContent.slice(0, nl) : headContent;
  if (firstLine.endsWith('\r')) firstLine = firstLine.slice(0, -1);
  firstLine = firstLine.trim();
  const REF_PREFIX = 'ref: refs/heads/';
  if (!firstLine.startsWith(REF_PREFIX)) return undefined;
  const rawBranch = firstLine.slice(REF_PREFIX.length).trim();
  if (!rawBranch) return undefined;
  return sanitizeSessionName(rawBranch);
}

/**
 * Pure `node:fs` git branch reader with symlink rejection (`lstatSync` +
 * `O_NOFOLLOW`), regular-file validation (`fstatSync`), and a 4096-byte read
 * bound. Supports both `.git/HEAD` directories and `.git` `gitdir:` worktree
 * files without spawning any `git` subprocess.
 */
function readGitBranchFromCwd(cwd: string): string | undefined {
  if (typeof cwd !== 'string') return undefined;
  const trimmed = stripTrailingSlashes(cwd.trim());
  if (!trimmed || trimmed.includes('\0')) return undefined;

  try {
    if (!statSync(trimmed).isDirectory()) return undefined;
  } catch {
    return undefined;
  }

  let dir = trimmed;
  for (let depth = 0; depth <= MAX_GIT_PARENT_DEPTH; depth += 1) {
    const gitPath = join(dir, '.git');
    let gitStat;
    try {
      gitStat = lstatSync(gitPath);
    } catch (err: any) {
      if (err?.code !== 'ENOENT') return undefined;
      const parent = dirname(dir);
      if (parent === dir) return undefined;
      try {
        if (lstatSync(parent).isSymbolicLink()) return undefined;
      } catch {
        return undefined;
      }
      dir = parent;
      continue;
    }

    // Stop as soon as a `.git` entry exists; never walk past a rejected `.git`.
    if (gitStat.isSymbolicLink()) return undefined;

    let gitDir: string | undefined;
    if (gitStat.isDirectory()) {
      gitDir = gitPath;
    } else if (gitStat.isFile()) {
      const content = readBoundedRegularFile(gitPath, MAX_GIT_FILE_BYTES);
      if (!content) return undefined;
      const nl = content.indexOf('\n');
      let firstLine = nl >= 0 ? content.slice(0, nl) : content;
      if (firstLine.endsWith('\r')) firstLine = firstLine.slice(0, -1);
      firstLine = firstLine.trim();
      if (!firstLine.startsWith('gitdir:')) return undefined;
      const rawTarget = firstLine.slice('gitdir:'.length).trim();
      if (!rawTarget || rawTarget.includes('\0')) return undefined;
      const resolved = stripTrailingSlashes(resolve(dir, rawTarget));
      if (!resolved) return undefined;
      try {
        const targetStat = lstatSync(resolved);
        if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) return undefined;
      } catch {
        return undefined;
      }
      gitDir = resolved;
    } else {
      return undefined;
    }

    const headContent = readBoundedRegularFile(join(gitDir, 'HEAD'), MAX_GIT_FILE_BYTES);
    if (!headContent) return undefined;
    return parseBranchFromHead(headContent);
  }

  return undefined;
}

function buildStructuralSessionTitle(
  contextDir: string | undefined,
  sessionID: string,
): string {
  const shortId = shortSessionId(sessionID);
  const repoName = contextDir ? extractRepoName(contextDir) : undefined;
  const branch = repoName && contextDir ? readGitBranchFromCwd(contextDir) : undefined;
  const base = repoName ? (branch ? `${repoName} (${branch})` : repoName) : 'Session';
  const sanitizedBase = sanitizeSessionName(base) ?? 'Session';
  if (!shortId) return sanitizedBase;

  const suffix = ` · ${shortId}`;
  const suffixLen = Array.from(suffix).length;
  const maxBaseLen = Math.max(1, MAX_SESSION_NAME_CODE_POINTS - suffixLen);
  const baseChars = Array.from(sanitizedBase);
  const boundedBase =
    baseChars.length <= maxBaseLen
      ? sanitizedBase
      : baseChars.slice(0, maxBaseLen).join('').trimEnd();
  const combined = boundedBase ? `${boundedBase}${suffix}` : `Session${suffix}`;
  return sanitizeSessionName(combined) ?? `Session${suffix}`;
}

function formatTurnTitle(sessionTitle: string, turnNumber: number): string {
  const safeTurn = Number.isFinite(turnNumber) && turnNumber >= 1 ? Math.trunc(turnNumber) : 1;
  const suffix = ` · Turn ${safeTurn}`;
  const suffixLen = Array.from(suffix).length;
  const cleanTitle = sanitizeSessionName(sessionTitle) ?? 'Session';
  const maxTitleLen = Math.max(0, MAX_SESSION_NAME_CODE_POINTS - suffixLen);
  const titleChars = Array.from(cleanTitle);
  if (titleChars.length <= maxTitleLen) {
    return `${cleanTitle}${suffix}`;
  }
  const truncated = titleChars.slice(0, maxTitleLen).join('').trimEnd();
  return truncated ? `${truncated}${suffix}` : suffix.trimStart();
}

function isPromptIgnoredCode(code: number): boolean {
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

function isPromptWhitespaceCode(code: number): boolean {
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

function normalizeForPromptCompare(value: string): string {
  const limit = Math.min(value.length, MAX_PROMPT_COMPARE_RAW_UNITS);
  let out = '';
  let pendingSpace = false;
  for (let i = 0; i < limit && out.length < MAX_PROMPT_COMPARE_CLEAN_UNITS; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        if (pendingSpace) {
          if (out.length + 1 >= MAX_PROMPT_COMPARE_CLEAN_UNITS) break;
          out += ' ';
          pendingSpace = false;
        }
        out += value[i] + value[i + 1];
        i += 1;
      }
      continue;
    }
    if ((code >= 0xdc00 && code <= 0xdfff) || isPromptIgnoredCode(code)) {
      continue;
    }
    if (isPromptWhitespaceCode(code)) {
      if (out.length > 0) pendingSpace = true;
      continue;
    }
    if (pendingSpace) {
      if (out.length + 1 >= MAX_PROMPT_COMPARE_CLEAN_UNITS) break;
      out += ' ';
      pendingSpace = false;
    }
    out += value[i];
  }
  return out.toLowerCase();
}

function stripTrailingEllipsis(value: string): string {
  let end = value.length;
  while (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code === 0x002e /* . */ || code === 0x2026 /* … */ || code === 0x0020 /* space */) {
      end -= 1;
    } else {
      break;
    }
  }
  return end === value.length ? value : value.slice(0, end);
}

function matchesPromptText(normTitle: string, coreTitle: string, normPrompt: string): boolean {
  if (!normPrompt) return false;
  if (normPrompt.includes(normTitle)) return true;
  if (coreTitle && normPrompt.includes(coreTitle)) return true;
  if (
    normPrompt.length >= 12 &&
    (normTitle.includes(normPrompt) || (coreTitle.length > 0 && coreTitle.includes(normPrompt)))
  ) {
    return true;
  }
  return false;
}

function isPromptDerivedTitle(rawTitle: string, st: SessionState): boolean {
  const normTitle = normalizeForPromptCompare(rawTitle);
  if (!normTitle) return false;
  const coreTitle = stripTrailingEllipsis(normTitle);
  const sanitizedTitle = sanitizeSessionName(rawTitle);
  const normSanitizedTitle = sanitizedTitle ? normalizeForPromptCompare(sanitizedTitle) : '';
  const coreSanitizedTitle = normSanitizedTitle ? stripTrailingEllipsis(normSanitizedTitle) : '';

  for (const prompt of st.promptComparables) {
    if (
      matchesPromptText(normTitle, coreTitle, prompt.raw) ||
      (prompt.sanitized &&
        normSanitizedTitle &&
        matchesPromptText(normSanitizedTitle, coreSanitizedTitle, prompt.sanitized))
    ) {
      return true;
    }
  }
  return false;
}

function recordPrompt(st: SessionState, rawPrompt: string): void {
  const rawNorm = normalizeForPromptCompare(rawPrompt);
  if (!rawNorm) return;
  const sanitized = sanitizeSessionName(rawPrompt);
  const sanitizedNorm = sanitized ? normalizeForPromptCompare(sanitized) : '';

  const exists = st.promptComparables.some(
    (entry) => entry.raw === rawNorm && entry.sanitized === sanitizedNorm,
  );
  if (!exists) {
    if (st.promptComparables.length >= MAX_TRACKED_PROMPTS) {
      // Keep index 0 (first prompt) and evict oldest subsequent turn prompt.
      st.promptComparables.splice(1, 1);
    }
    st.promptComparables.push({ raw: rawNorm, sanitized: sanitizedNorm });
  }

  if (st.explicitTitleRaw && isPromptDerivedTitle(st.explicitTitleRaw, st)) {
    st.explicitTitleRaw = undefined;
    st.explicitTitle = undefined;
  }
}

function captureExplicitTitle(st: SessionState, rawTitle: string): boolean {
  if (!rawTitle.trim()) return false;
  if (isPromptDerivedTitle(rawTitle, st)) return false;
  const sanitized = sanitizeSessionName(rawTitle);
  if (!sanitized) return false;
  st.explicitTitleRaw = rawTitle;
  st.explicitTitle = sanitized;
  return true;
}
