/**
 * Neatlogs LangChain/LangGraph callback handler.
 *
 * Usage:
 *   import { langchainHandler } from 'neatlogs/langchain';
 *   const result = await chain.invoke(input, { callbacks: [langchainHandler()] });
 *
 * Creates spans: CHAIN (chain/graph runs), LLM (model calls), TOOL (tool invocations).
 * Works with LangChain, LangGraph, and Deep Agents (same callback interface).
 */

import { trace, SpanStatusCode, type Span, type Context } from '@opentelemetry/api';
import { maybeOpenAutoRoot, endAutoRoot } from './core/auto-root.js';
import { getNeatlogsTracer, getNeatlogsBaseContext, registerCallbackRootLookup, claimCallbackRoot } from './core/provider.js';
import { captureMedia } from './core/media.js';
import { markCancelled, recordFailure } from './core/span-outcome.js';
import { DEFAULT_MAX_STREAM_CAPTURE_BYTES, utf8ByteLength } from './constants.js';

const TRACER_NAME = 'neatlogs.langchain';

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface LangchainHandlerOptions {
  workflowName?: string;
}

// LangChain keeps the running step's config in this shared storage, including its callback manager.
const LANGCHAIN_STORAGE = Symbol.for('ls:tracing_async_local_storage');
const LANGCHAIN_CONFIG = Symbol.for('lc:child_config');

/** The trace root of the LangChain step this code runs in, when one of our handlers traces it. */
function currentLangchainRoot(): Span | undefined {
  const callbacks = (globalThis as any)[LANGCHAIN_STORAGE]?.getStore?.()?.extra?.[LANGCHAIN_CONFIG]?.callbacks;
  const runId = callbacks?.getParentRunId?.();
  if (!runId || !Array.isArray(callbacks.handlers)) return undefined;
  const handler = callbacks.handlers.find((item: unknown) => item instanceof NeatlogsCallbackHandler);
  return handler?.rootOf(runId);
}

export function langchainHandler(opts?: LangchainHandlerOptions): any {
  registerCallbackRootLookup(currentLangchainRoot);
  return new NeatlogsCallbackHandler(opts);
}

// ---------------------------------------------------------------------------
// Callback Handler
// ---------------------------------------------------------------------------

class NeatlogsCallbackHandler {
  name = 'neatlogs';
  // Record a step before its code runs, so setTraceInput() inside it finds the trace.
  awaitHandlers = true;
  private _spans: Map<string, Span> = new Map();
  // Auto-root spans keyed by the run-id of the child that triggered them.
  private _autoRoots: Map<string, Span> = new Map();
  // Child run-ids per parent run-id, to close runs LangChain never ends.
  private _children: Map<string, Set<string>> = new Map();
  // Streamed tokens per LLM run-id, for a call that ends without handleLLMEnd.
  private _tokens: Map<string, { parts: string[]; bytes: number }> = new Map();
  private _workflowName: string | undefined;

  // The trace root each live run belongs to.
  private _roots: Map<string, Span> = new Map();

  rootOf(runId: string): Span | undefined {
    return this._roots.get(runId);
  }

  constructor(opts?: LangchainHandlerOptions) {
    this._workflowName = opts?.workflowName;
  }

  // --- Self-rooting ----------------------------------------------------------
  //
  // A LangChain run can begin with ANY callback. When it begins with a non-root
  // kind (a bare `llm.invoke()` fires handleChatModelStart/handleLLMStart with no
  // chain above it; a standalone tool/retriever similarly), the span we create is
  // parentless and non-root -> the backend can't anchor the trace and it never
  // renders. Open a WORKFLOW root transparently in that case so just adding the
  // handler yields a complete trace. A top-level CHAIN is already root-eligible.
  private _startCtx(parentRunId: string | undefined, runId: string, kind: string): Context {
    // Base context is ROOT_CONTEXT in isolated mode so a foreign provider's
    // active span can never leak in as our ancestor; parent linkage comes
    // solely from our own run-id → span map.
    const base = getNeatlogsBaseContext();
    const parentSpan = parentRunId ? this._spans.get(parentRunId) : undefined;
    if (parentRunId && parentSpan) {
      let children = this._children.get(parentRunId);
      if (!children) this._children.set(parentRunId, (children = new Set()));
      children.add(runId);
      return trace.setSpan(base, parentSpan);
    }
    const tracer = getNeatlogsTracer(TRACER_NAME);
    const { root, ctx } = maybeOpenAutoRoot(tracer, kind, base);
    if (root) this._autoRoots.set(runId, root);
    return ctx;
  }

  private _open(parentRunId: string | undefined, runId: string, span: Span): void {
    this._spans.set(runId, span);
    const parentRoot = parentRunId ? this._roots.get(parentRunId) : undefined;
    const root = parentRoot ?? this._autoRoots.get(runId) ?? span;
    if (!parentRoot) claimCallbackRoot(root);
    this._roots.set(runId, root);
  }

  private _endAutoRoot(runId: string): void {
    const root = this._autoRoots.get(runId);
    if (root) {
      endAutoRoot(root);
      this._autoRoots.delete(runId);
    }
  }

  private _endRun(runId: string, span: Span): void {
    this._cancelOpenChildren(runId);
    span.end();
    this._spans.delete(runId);
    this._roots.delete(runId);
    this._tokens.delete(runId);
    this._endAutoRoot(runId);
  }

  /**
   * LangChain fires no end or error callback for a run whose stream the caller
   * stopped reading (break) or aborted, so its span would stay open forever.
   * Once the parent run is over such a child can no longer finish: close it
   * as cancelled, with whatever it had streamed.
   */
  private _cancelOpenChildren(runId: string): void {
    const children = this._children.get(runId);
    if (!children) return;
    this._children.delete(runId);
    for (const childId of children) {
      const child = this._spans.get(childId);
      if (!child) continue;
      this._applyStreamedTokens(childId, child);
      markCancelled(child);
      this._endRun(childId, child);
    }
  }

  private _applyStreamedTokens(runId: string, span: Span): void {
    const text = this._tokens.get(runId)?.parts.join('');
    if (!text) return;
    span.setAttribute('neatlogs.llm.output_messages.0.role', 'assistant');
    span.setAttribute('neatlogs.llm.output_messages.0.content', text);
  }

  // --- Chain/Graph callbacks ---

  async handleChainStart(
    serialized: Record<string, any>,
    inputs: Record<string, any>,
    runId: string,
    parentRunId?: string,
    tags?: string[],
    metadata?: Record<string, any>,
    _runType?: string,
    runName?: string,
  ): Promise<void> {
    const tracer = getNeatlogsTracer(TRACER_NAME);
    const className = serialized?.name ?? serialized?.id?.at(-1);
    // runName is the run's own name: runName in the config, a graph's compile({ name }) ("LangGraph"
    // by default), or the LangGraph node name. The serialized class alone is CompiledStateGraph or
    // RunnableSequence for every graph and node.
    const chosen = runName && runName !== className ? runName : undefined;
    const name = chosen ?? className ?? 'chain';

    const parentCtx = this._startCtx(parentRunId, runId, 'chain');

    const attrs: Record<string, any> = {
      'neatlogs.span.kind': 'CHAIN',
      'neatlogs.chain.name': name,
    };
    if (this._workflowName) attrs['neatlogs.workflow.name'] = this._workflowName;
    if (inputs) attrs['input.value'] = safeStringify(inputs);
    if (tags?.length) attrs['neatlogs.tags'] = tags.join(',');

    const span = tracer.startSpan(chosen ?? `langchain.chain.${name}`, { attributes: attrs }, parentCtx);
    this._open(parentRunId, runId, span);
  }

  async handleChainEnd(
    outputs: Record<string, any>,
    runId: string,
  ): Promise<void> {
    const span = this._spans.get(runId);
    if (!span) return;

    if (outputs) span.setAttribute('output.value', safeStringify(outputs));
    span.setStatus({ code: SpanStatusCode.OK });
    this._endRun(runId, span);
  }

  async handleChainError(
    error: Error,
    runId: string,
  ): Promise<void> {
    const span = this._spans.get(runId);
    if (!span) return;

    recordFailure(span, error);
    this._endRun(runId, span);
  }

  // --- LLM callbacks ---

  async handleLLMStart(
    serialized: Record<string, any>,
    prompts: string[],
    runId: string,
    parentRunId?: string,
    extraParams?: Record<string, any>,
  ): Promise<void> {
    const tracer = getNeatlogsTracer(TRACER_NAME);
    const model = serialized?.kwargs?.model_name ?? serialized?.kwargs?.model ?? serialized?.name ?? '';

    const parentCtx = this._startCtx(parentRunId, runId, 'llm');

    const attrs: Record<string, any> = {
      'neatlogs.span.kind': 'LLM',
      'neatlogs.llm.provider': detectProvider(model),
      'neatlogs.llm.model_name': model,
    };

    for (let i = 0; i < prompts.length; i++) {
      attrs[`neatlogs.llm.input_messages.${i}.role`] = 'user';
      attrs[`neatlogs.llm.input_messages.${i}.content`] = prompts[i];
    }

    if (extraParams?.invocation_params) {
      const p = extraParams.invocation_params;
      if (p.temperature != null) attrs['neatlogs.llm.temperature'] = p.temperature;
      if (p.max_tokens != null) attrs['neatlogs.llm.max_tokens'] = p.max_tokens;
      if (p.model_name) attrs['neatlogs.llm.model_name'] = p.model_name;
    }

    const span = tracer.startSpan('langchain.llm', { attributes: attrs }, parentCtx);
    this._open(parentRunId, runId, span);
  }

  async handleChatModelStart(
    serialized: Record<string, any>,
    messages: any[][],
    runId: string,
    parentRunId?: string,
    extraParams?: Record<string, any>,
  ): Promise<void> {
    const tracer = getNeatlogsTracer(TRACER_NAME);
    const model = serialized?.kwargs?.model_name ?? serialized?.kwargs?.model ?? serialized?.name ?? '';

    const parentCtx = this._startCtx(parentRunId, runId, 'llm');

    const attrs: Record<string, any> = {
      'neatlogs.span.kind': 'LLM',
      'neatlogs.llm.provider': detectProvider(model),
      'neatlogs.llm.model_name': model,
    };

    const flatMessages = messages.flat();
    for (let i = 0; i < flatMessages.length; i++) {
      const msg = flatMessages[i];
      const role = msg?.role ?? msg?._getType?.() ?? msg?.constructor?.name ?? 'unknown';
      const content = typeof msg?.content === 'string' ? msg.content : safeStringify(msg?.content);
      attrs[`neatlogs.llm.input_messages.${i}.role`] = mapRole(role);
      attrs[`neatlogs.llm.input_messages.${i}.content`] = content;
    }

    if (extraParams?.invocation_params) {
      const p = extraParams.invocation_params;
      if (p.temperature != null) attrs['neatlogs.llm.temperature'] = p.temperature;
      if (p.max_tokens != null) attrs['neatlogs.llm.max_tokens'] = p.max_tokens;
      if (p.model_name) attrs['neatlogs.llm.model_name'] = p.model_name;
    }

    const span = tracer.startSpan('langchain.chat_model', { attributes: attrs }, parentCtx);
    this._open(parentRunId, runId, span);
  }

  async handleLLMEnd(
    output: any,
    runId: string,
  ): Promise<void> {
    const span = this._spans.get(runId);
    if (!span) return;

    const generations = output?.generations ?? [];
    for (let i = 0; i < generations.length; i++) {
      const gen = generations[i];
      if (!Array.isArray(gen)) continue;
      for (let j = 0; j < gen.length; j++) {
        const msg = gen[j]?.message ?? gen[j];
        const content = msg?.content ?? msg?.text ?? '';
        span.setAttribute(`neatlogs.llm.output_messages.${i}.role`, 'assistant');
        span.setAttribute(
          `neatlogs.llm.output_messages.${i}.content`,
          typeof content === 'string'
            ? content
            : safeStringify(captureMedia(span, `neatlogs.llm.output_messages.${i}`, content, 'output')),
        );

        const toolCalls = msg?.tool_calls ?? msg?.additional_kwargs?.tool_calls;
        if (toolCalls && Array.isArray(toolCalls)) {
          for (let k = 0; k < toolCalls.length; k++) {
            const tc = toolCalls[k];
            span.setAttribute(`neatlogs.llm.tool_calls.${k}.id`, tc.id ?? '');
            span.setAttribute(`neatlogs.llm.tool_calls.${k}.name`, tc.name ?? tc.function?.name ?? '');
            span.setAttribute(`neatlogs.llm.tool_calls.${k}.arguments`, tc.args ? safeStringify(tc.args) : (tc.function?.arguments ?? ''));
          }
        }
      }
    }

    const usage = output?.llmOutput?.tokenUsage ?? output?.llmOutput?.usage;
    const firstGen = output?.generations?.[0]?.[0];
    const meta = (firstGen?.message ?? firstGen)?.usage_metadata;
    // Anthropic reports input_tokens/output_tokens; OpenAI-style wrappers report
    // camelCase or *_tokens. The canonical message.usage_metadata is the last fallback.
    const prompt = usage?.promptTokens ?? usage?.prompt_tokens ?? usage?.input_tokens ?? meta?.input_tokens;
    const completion = usage?.completionTokens ?? usage?.completion_tokens ?? usage?.output_tokens ?? meta?.output_tokens;
    const total = usage?.totalTokens ?? usage?.total_tokens ?? meta?.total_tokens
      ?? (prompt != null && completion != null ? prompt + completion : undefined);
    if (prompt != null) span.setAttribute('neatlogs.llm.token_count.prompt', prompt);
    if (completion != null) span.setAttribute('neatlogs.llm.token_count.completion', completion);
    if (total != null) span.setAttribute('neatlogs.llm.token_count.total', total);
    const cacheRead = usage?.cache_read_input_tokens ?? usage?.prompt_tokens_details?.cached_tokens
      ?? usage?.input_tokens_details?.cached_tokens ?? meta?.input_token_details?.cache_read;
    const cacheWrite = usage?.cache_creation_input_tokens ?? meta?.input_token_details?.cache_creation;
    const reasoning = usage?.completion_tokens_details?.reasoning_tokens
      ?? usage?.output_tokens_details?.reasoning_tokens ?? meta?.output_token_details?.reasoning;
    if (cacheRead != null) span.setAttribute('neatlogs.llm.token_count.cache_read', cacheRead);
    if (cacheWrite != null) span.setAttribute('neatlogs.llm.token_count.cache_write', cacheWrite);
    if (reasoning != null) span.setAttribute('neatlogs.llm.token_count.reasoning', reasoning);

    span.setStatus({ code: SpanStatusCode.OK });
    this._endRun(runId, span);
  }

  async handleLLMNewToken(
    token: string,
    _idx: any,
    runId: string,
  ): Promise<void> {
    if (!token || !this._spans.has(runId)) return;
    let kept = this._tokens.get(runId);
    if (!kept) this._tokens.set(runId, (kept = { parts: [], bytes: 0 }));
    const remaining = DEFAULT_MAX_STREAM_CAPTURE_BYTES - kept.bytes;
    const bytes = utf8ByteLength(token, remaining);
    if (bytes > remaining) return;
    kept.parts.push(token);
    kept.bytes += bytes;
  }

  async handleLLMError(
    error: Error,
    runId: string,
  ): Promise<void> {
    const span = this._spans.get(runId);
    if (!span) return;

    this._applyStreamedTokens(runId, span);
    recordFailure(span, error);
    this._endRun(runId, span);
  }

  // --- Tool callbacks ---

  async handleToolStart(
    serialized: Record<string, any>,
    input: string,
    runId: string,
    parentRunId?: string,
    _tags?: string[],
    _metadata?: Record<string, unknown>,
    runName?: string,
    toolCallId?: string,
  ): Promise<void> {
    const tracer = getNeatlogsTracer(TRACER_NAME);
    // LangChain 1.x: serialized.name is absent and serialized.id is the class
    // name (e.g. "DynamicStructuredTool"); the real tool name arrives as `runName`.
    // Prefer serialized.name (older LC), then runName, then the class id, then 'tool'.
    const name =
      serialized?.name ||
      runName ||
      (Array.isArray(serialized?.id) ? serialized.id[serialized.id.length - 1] : undefined) ||
      'tool';

    const parentCtx = this._startCtx(parentRunId, runId, 'tool');

    const attrs: Record<string, any> = {
      'neatlogs.span.kind': 'TOOL',
      'neatlogs.tool.name': name,
      'input.value': String(input),
    };
    if (toolCallId) attrs['neatlogs.tool_call.id'] = toolCallId;

    const span = tracer.startSpan(`langchain.tool.${name}`, { attributes: attrs }, parentCtx);
    this._open(parentRunId, runId, span);
  }

  async handleToolEnd(
    output: string,
    runId: string,
  ): Promise<void> {
    const span = this._spans.get(runId);
    if (!span) return;

    span.setAttribute('output.value', toolOutputToString(output, span));
    span.setStatus({ code: SpanStatusCode.OK });
    this._endRun(runId, span);
  }

  async handleToolError(
    error: Error,
    runId: string,
  ): Promise<void> {
    const span = this._spans.get(runId);
    if (!span) return;

    recordFailure(span, error);
    this._endRun(runId, span);
  }

  // --- Retriever callbacks ---

  async handleRetrieverStart(
    serialized: Record<string, any>,
    query: string,
    runId: string,
    parentRunId?: string,
  ): Promise<void> {
    const tracer = getNeatlogsTracer(TRACER_NAME);
    const name = serialized?.name ?? 'retriever';

    const parentCtx = this._startCtx(parentRunId, runId, 'retriever');

    const attrs: Record<string, any> = {
      'neatlogs.span.kind': 'RETRIEVER',
      'neatlogs.retriever.name': name,
      'input.value': query,
    };

    const span = tracer.startSpan(`langchain.retriever.${name}`, { attributes: attrs }, parentCtx);
    this._open(parentRunId, runId, span);
  }

  async handleRetrieverEnd(
    documents: any[],
    runId: string,
  ): Promise<void> {
    const span = this._spans.get(runId);
    if (!span) return;

    if (documents?.length) {
      span.setAttribute('neatlogs.retriever.document_count', documents.length);
      for (let i = 0; i < Math.min(documents.length, 10); i++) {
        const doc = documents[i];
        if (doc?.pageContent) {
          span.setAttribute(`neatlogs.retriever.documents.${i}.content`, doc.pageContent);
        }
      }
    }

    span.setStatus({ code: SpanStatusCode.OK });
    this._endRun(runId, span);
  }

  async handleRetrieverError(
    error: Error,
    runId: string,
  ): Promise<void> {
    const span = this._spans.get(runId);
    if (!span) return;

    recordFailure(span, error);
    this._endRun(runId, span);
  }
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

function detectProvider(model: string): string {
  const m = model.toLowerCase();
  if (m.includes('gpt') || m.includes('o1') || m.includes('o3') || m.includes('o4')) return 'openai';
  if (m.includes('claude')) return 'anthropic';
  if (m.includes('gemini')) return 'google';
  if (m.includes('command')) return 'cohere';
  if (m.includes('llama') || m.includes('mixtral')) return 'meta';
  return 'unknown';
}

function mapRole(role: string): string {
  const r = role.toLowerCase();
  if (r === 'human' || r === 'humanmessage') return 'user';
  if (r === 'ai' || r === 'aimessage') return 'assistant';
  if (r === 'system' || r === 'systemmessage') return 'system';
  if (r === 'function' || r === 'functionmessage') return 'function';
  if (r === 'tool' || r === 'toolmessage') return 'tool';
  return role;
}

/**
 * LangChain passes handleToolEnd a ToolMessage when the tool was called with a
 * ToolCall (the agent/LangGraph path) and the raw return value otherwise, so
 * String() would record "[object ToolMessage]" or "[object Object]".
 */
function toolOutputToString(output: unknown, span: Span): string {
  if (output == null) return '';
  if (typeof output === 'string') return output;
  const content = (output as { content?: unknown }).content;
  if (typeof content === 'string') return content;
  if (typeof output === 'object') {
    const structured = content !== undefined ? content : output;
    return safeStringify(captureMedia(span, 'neatlogs.tool.output', structured, 'output'));
  }
  return String(output);
}

function safeStringify(value: unknown): string {
  try {
    return typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    return '';
  }
}
