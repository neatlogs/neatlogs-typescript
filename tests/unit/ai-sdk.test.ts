import { createRequire } from 'node:module';
import { afterEach, describe, it, expect } from 'vitest';
import * as aiV7 from 'ai';
import * as aiV6 from 'ai-v6';
import type { TelemetrySettings } from 'ai-v6';
import { MockLanguageModelV4 } from 'ai/test';
import type { Span, Tracer } from '@opentelemetry/api';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import {
  wrapAISDK,
  createAITelemetry,
  type AITelemetryConfig,
} from '../../src/ai-sdk.js';
import type { TraceOptions } from '../../src/types.js';
import { _setNeatlogsProvider, getActiveNeatlogsSpan } from '../../src/core/provider.js';
import { injectTraceContext } from '../../src/core/propagation.js';


// @ai-sdk/otel is an optional dependency with engines >=22, so npm ci silently
// skips it on Node 18/20 (which package.json still supports). Without it the
// v7 integration cannot load, so skip this test there instead of failing.
const hasAiSdkOtel = (() => {
  try {
    createRequire(import.meta.url).resolve('@ai-sdk/otel');
    return true;
  } catch {
    return false;
  }
})();

function createRecordingTracer() {
  const calls: string[] = [];
  const attributes: Record<string, unknown> = {};
  const span: Span = {
    spanContext: () => ({ traceId: '1'.repeat(32), spanId: '2'.repeat(16), traceFlags: 1 }),
    setAttribute(key, value) {
      attributes[key] = value;
      return this;
    },
    setAttributes(values) {
      Object.assign(attributes, values);
      return this;
    },
    addEvent() {
      return this;
    },
    addLink() {
      return this;
    },
    addLinks() {
      return this;
    },
    setStatus() {
      return this;
    },
    updateName() {
      return this;
    },
    end() {
      calls.push('end');
    },
    isRecording: () => true,
    recordException() {},
  };
  const tracer: Tracer = {
    startSpan(name, options) {
      calls.push(name);
      Object.assign(attributes, options?.attributes);
      return span;
    },
    startActiveSpan(name, arg2?: unknown, arg3?: unknown, arg4?: unknown) {
      calls.push(name);
      if (typeof arg2 === 'object' && arg2 !== null && 'attributes' in arg2) {
        Object.assign(
          attributes,
          (arg2 as { attributes?: Record<string, unknown> }).attributes,
        );
      }
      const fn = [arg2, arg3, arg4].find((arg) => typeof arg === 'function') as (
        activeSpan: Span,
      ) => unknown;
      return fn(span);
    },
  } as Tracer;
  return { tracer, calls, attributes };
}

describe('wrapAISDK', () => {
  it('wraps known AI SDK functions and passes other exports through unchanged', () => {
    const passthrough = { some: 'helper' };
    const aiModule = {
      generateText: async (_opts: any) => ({
        text: 'hi',
        finishReason: 'stop',
      }),
      streamText: (_opts: any) => ({ stream: true }),
      generateObject: async (_opts: any) => ({ object: {} }),
      streamObject: (_opts: any) => ({ stream: true }),
      notAFunction: passthrough,
    };

    const wrapped = wrapAISDK(aiModule);

    // Wrapped functions are replaced with new function references.
    expect(typeof wrapped.generateText).toBe('function');
    expect(wrapped.generateText).not.toBe(aiModule.generateText);
    expect(wrapped.streamText).not.toBe(aiModule.streamText);

    // Non-function / unknown exports pass through unchanged.
    expect(wrapped.notAFunction).toBe(passthrough);
  });

  it('forces experimental_telemetry on the underlying call and records output', async () => {
    let receivedOpts: any;
    const aiModule = {
      generateText: async (opts: any) => {
        receivedOpts = opts;
        return { text: 'hello world', finishReason: 'stop' };
      },
    };

    const wrapped = wrapAISDK(aiModule);
    const result = await (wrapped.generateText as any)({ prompt: 'hi' });

    // Original call result is returned untouched.
    expect(result).toEqual({ text: 'hello world', finishReason: 'stop' });

    // Telemetry is forced on regardless of caller config.
    expect(receivedOpts.experimental_telemetry.isEnabled).toBe(true);
    expect(receivedOpts.experimental_telemetry.recordInputs).toBe(true);
    expect(receivedOpts.experimental_telemetry.recordOutputs).toBe(true);
    expect(receivedOpts.experimental_telemetry.metadata.neatlogsWrapped).toBe(
      true,
    );
  });

  it('uses the stable telemetry option for AI SDK v7 without changing the wrapper API', async () => {
    let receivedOpts: any;
    const aiModule = {
      registerTelemetry() {},
      generateText: async (opts: any) => {
        receivedOpts = opts;
        return { text: 'hello from v7', finishReason: 'stop' };
      },
    };

    const wrapped = wrapAISDK(aiModule);
    const result = await (wrapped.generateText as any)({ prompt: 'hi' });

    expect(result.text).toBe('hello from v7');
    expect(receivedOpts.experimental_telemetry).toBeUndefined();
    expect(receivedOpts.telemetry).toMatchObject({
      isEnabled: true,
      recordInputs: true,
      recordOutputs: true,
      metadata: { neatlogsWrapped: true },
    });
    expect(receivedOpts.telemetry.integrations).toHaveLength(1);
  });

  it.each([
    ['single object', (integration: object) => integration],
    ['array', (integration: object) => [integration]],
  ])('preserves caller telemetry integrations supplied as a %s', async (_label, wrap) => {
    const callerIntegration = { onStart() {} };
    let receivedTelemetry: any;
    const aiModule = {
      registerTelemetry() {},
      generateText: async (opts: any) => {
        receivedTelemetry = opts.telemetry;
        return { text: 'hello from v7', finishReason: 'stop' };
      },
    };

    const wrapped = wrapAISDK(aiModule);
    await (wrapped.generateText as any)({
      prompt: 'hi',
      telemetry: { integrations: wrap(callerIntegration) },
    });

    expect(receivedTelemetry.integrations).toHaveLength(2);
    expect(receivedTelemetry.integrations).toContain(callerIntegration);
  });

  it('reuses telemetry created by createAITelemetry without nesting its tracer', async () => {
    let receivedTelemetry: AITelemetryConfig | undefined;
    const aiModule = {
      registerTelemetry() {},
      generateText: async (opts: { telemetry: AITelemetryConfig }) => {
        receivedTelemetry = opts.telemetry;
        return { text: 'hello from v7', finishReason: 'stop' };
      },
    };
    const suppliedTelemetry = createAITelemetry({
      functionId: 'preconfigured-v7',
    });

    const wrapped = wrapAISDK(aiModule);
    await (wrapped.generateText as any)({
      prompt: 'hi',
      telemetry: suppliedTelemetry,
    });

    expect(receivedTelemetry?.tracer).toBe(suppliedTelemetry.tracer);
    expect(receivedTelemetry?.integrations).toHaveLength(1);
  });

  it.skipIf(!hasAiSdkOtel)('records a real AI SDK v7 generateText call through @ai-sdk/otel', async () => {
    const caller = createRecordingTracer();
    const model = new MockLanguageModelV4({
      provider: 'test-provider',
      modelId: 'test-model-v7',
      doGenerate: {
        content: [{ type: 'text', text: 'hello from v7' }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: { total: 4, noCache: 4, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 3, text: 3, reasoning: 0 },
        },
        warnings: [],
        response: { id: 'response-v7', modelId: 'test-model-v7' },
      },
    });
    const wrapped = wrapAISDK(aiV7);

    const result = await wrapped.generateText({
      model,
      prompt: 'Say hello',
      telemetry: createAITelemetry({
        tracer: caller.tracer,
        functionId: 'v7-smoke-test',
        metadata: { sessionId: 'session-v7' },
      }),
    });

    expect(result.text).toBe('hello from v7');
    expect(caller.calls.some((call) => call.includes('test-model-v7'))).toBe(true);
    expect(caller.attributes).toMatchObject({
      'gen_ai.response.finish_reasons': ['stop'],
    });
    expect(caller.attributes.sessionId).toBe('session-v7');
  });

  it('uses a supplied AI SDK v7 OpenTelemetry class instead of loading the optional peer', async () => {
    const received: Array<{ method: string; event: unknown }> = [];
    let options: { tracer: Tracer; enrichSpan: (span?: { spanType?: string }) => Record<string, unknown> } | undefined;
    class SuppliedOpenTelemetry {
      constructor(value: typeof options) {
        options = value;
      }
      onStart(event: unknown) {
        received.push({ method: 'onStart', event });
      }
      executeLanguageModelCall(call: { execute: () => PromiseLike<string> }) {
        received.push({ method: 'executeLanguageModelCall', event: undefined });
        return call.execute();
      }
    }
    const cfg = createAITelemetry({ functionId: 'bundled-runtime', openTelemetry: SuppliedOpenTelemetry });
    const integration = cfg.integrations[0] as unknown as {
      onStart(event: unknown): Promise<void>;
      executeLanguageModelCall(call: { execute: () => PromiseLike<string> }): Promise<string>;
    };

    await integration.onStart({ functionId: 'bundled-runtime' });
    expect(await integration.executeLanguageModelCall({ execute: async () => 'model output' })).toBe('model output');
    expect(typeof options?.tracer.startSpan).toBe('function');
    expect(options?.enrichSpan()).toMatchObject({ neatlogsWrapped: true });
    expect(received.map((entry) => entry.method)).toEqual(['onStart', 'executeLanguageModelCall']);
  });

  it('classifies AI SDK v7 spans by type so the operation span is not another model call', async () => {
    let options: { tracer: Tracer; enrichSpan: (span: { spanType?: string; callId?: string }) => Record<string, unknown> } | undefined;
    class CapturingOpenTelemetry {
      constructor(value: typeof options) {
        options = value;
      }
    }
    const cfg = createAITelemetry({ openTelemetry: CapturingOpenTelemetry });
    await (cfg.integrations[0] as unknown as { onStart(event: unknown): Promise<void> }).onStart({});

    expect(options?.enrichSpan({ spanType: 'operation' })['openinference.span.kind']).toBe('CHAIN');
    expect(options?.enrichSpan({ spanType: 'step' })['openinference.span.kind']).toBe('CHAIN');
    expect(options?.enrichSpan({ spanType: 'languageModel', callId: 'call-1' })['openinference.span.kind']).toBe('LLM');
    expect(options?.enrichSpan({ spanType: 'tool' })['openinference.span.kind']).toBe('TOOL');
    expect(options?.enrichSpan({ spanType: 'operation' }).neatlogsWrapped).toBe(true);
  });

  it('runs the provider request inside the AI SDK v7 model call span', async () => {
    let options: { tracer: Tracer; enrichSpan: (span: { spanType?: string; callId?: string }) => Record<string, unknown> } | undefined;
    class CapturingOpenTelemetry {
      constructor(value: typeof options) {
        options = value;
      }
    }
    const cfg = createAITelemetry({ openTelemetry: CapturingOpenTelemetry });
    const integration = cfg.integrations[0] as unknown as {
      onStart(event: unknown): Promise<void>;
      executeLanguageModelCall(call: { callId: string; execute: () => PromiseLike<unknown> }): Promise<unknown>;
    };
    await integration.onStart({});
    const attributes = options!.enrichSpan({ spanType: 'languageModel', callId: 'call-1' });
    const modelSpan = options!.tracer.startSpan('chat test-model', { attributes: attributes as Record<string, string> });

    const attempt = () => integration.executeLanguageModelCall({ callId: 'call-1', execute: async () => getActiveNeatlogsSpan() });
    expect(await attempt()).toBe(modelSpan);
    expect(await attempt()).toBe(modelSpan);
    await (integration as unknown as { onLanguageModelCallEnd(event: unknown): Promise<void> })
      .onLanguageModelCallEnd({ callId: 'call-1' });
    expect(await attempt()).not.toBe(modelSpan);
  });

  it('runs AI SDK v7 tool code inside its tool span', async () => {
    let options: { tracer: Tracer; enrichSpan: (span: { spanType?: string; callId?: string }) => Record<string, unknown> } | undefined;
    class CapturingOpenTelemetry {
      constructor(value: typeof options) {
        options = value;
      }
    }
    const cfg = createAITelemetry({ openTelemetry: CapturingOpenTelemetry });
    const integration = cfg.integrations[0] as unknown as {
      onStart(event: unknown): Promise<void>;
      executeTool(call: { callId: string; toolCallId: string; execute: () => PromiseLike<unknown> }): Promise<unknown>;
    };
    await integration.onStart({});
    const toolSpan = options!.tracer.startSpan('execute_tool lookup', {
      attributes: { ...(options!.enrichSpan({ spanType: 'tool', callId: 'call-1' }) as Record<string, string>), 'gen_ai.tool.call.id': 'tool-1' },
    });

    expect(await integration.executeTool({ callId: 'call-1', toolCallId: 'tool-1', execute: async () => getActiveNeatlogsSpan() }))
      .toBe(toolSpan);
  });

  it('retires tool bindings when the tool, a provider-executed tool, or the operation ends', async () => {
    let options: { tracer: Tracer; enrichSpan: (span: { spanType?: string; callId?: string }) => Record<string, unknown> } | undefined;
    class CapturingOpenTelemetry {
      constructor(value: typeof options) {
        options = value;
      }
    }
    const cfg = createAITelemetry({ openTelemetry: CapturingOpenTelemetry });
    const integration = cfg.integrations[0] as unknown as {
      onStart(event: unknown): Promise<void>;
      onLanguageModelCallEnd(event: unknown): Promise<void>;
      onToolExecutionEnd(event: unknown): Promise<void>;
      onEnd(event: unknown): Promise<void>;
      executeTool(call: { callId: string; toolCallId: string; execute: () => PromiseLike<unknown> }): Promise<unknown>;
      modelCalls: Map<string, Span>;
      toolCalls: Map<string, Map<string, Span>>;
    };
    await integration.onStart({});
    const startTool = (callId: string, toolCallId: string) => options!.tracer.startSpan(`execute_tool ${toolCallId}`, {
      attributes: { ...(options!.enrichSpan({ spanType: 'tool', callId }) as Record<string, string>), 'gen_ai.tool.call.id': toolCallId },
    });
    const activeIn = (callId: string, toolCallId: string) =>
      integration.executeTool({ callId, toolCallId, execute: async () => getActiveNeatlogsSpan() });

    const local = startTool('call-1', 'local-1');
    const serverSide = startTool('call-1', 'server-1');
    options!.tracer.startSpan('chat test-model', {
      attributes: options!.enrichSpan({ spanType: 'languageModel', callId: 'call-2' }) as Record<string, string>,
    });
    startTool('call-2', 'local-2');
    expect(await activeIn('call-1', 'local-1')).toBe(local);
    expect(await activeIn('call-1', 'server-1')).toBe(serverSide);

    await integration.onToolExecutionEnd({ callId: 'call-1', toolCall: { toolCallId: 'local-1' } });
    await integration.onLanguageModelCallEnd({
      callId: 'call-1',
      content: [{ type: 'tool-call', toolCallId: 'server-1', providerExecuted: true }],
    });
    expect(await activeIn('call-1', 'local-1')).not.toBe(local);
    expect(await activeIn('call-1', 'server-1')).not.toBe(serverSide);
    expect(integration.toolCalls.has('call-1')).toBe(false);

    await integration.onEnd({ callId: 'call-2' });
    expect(integration.modelCalls.size).toBe(0);
    expect(integration.toolCalls.size).toBe(0);
  });

  it('preserves and merges caller-supplied telemetry metadata', () => {
    const cfg: TelemetrySettings = createAITelemetry({
      functionId: 'creator-search',
      metadata: { userId: 'u1' },
    });
    expect(cfg.isEnabled).toBe(true);
    expect(cfg.recordInputs).toBe(true);
    expect(cfg.recordOutputs).toBe(true);
    expect(cfg.functionId).toBe('creator-search');
    expect(cfg.metadata.userId).toBe('u1');
    expect(cfg.metadata.neatlogsWrapped).toBe(true);
  });

  it('mirrors native spans when createAITelemetry receives an existing tracer', async () => {
    const caller = createRecordingTracer();
    const cfg = createAITelemetry({
      tracer: caller.tracer,
      functionId: 'zest-search-agent-progress',
      metadata: { owner: 'laminar' },
    });

    await cfg.tracer.startActiveSpan('ai.streamText.doStream', (span) => {
      span.setAttribute('ai.model.id', 'progress-model');
      span.end();
    });

    expect(caller.calls).toEqual(['ai.streamText.doStream', 'end']);
    expect(caller.attributes['ai.model.id']).toBe('progress-model');
    expect(cfg.functionId).toBe('zest-search-agent-progress');
    expect(cfg.metadata).toEqual({ owner: 'laminar' });
  });

  it('mirrors native AI SDK spans to a caller-owned tracer without changing its settings', async () => {
    const caller = createRecordingTracer();
    let receivedTelemetry: any;
    const aiModule = {
      generateText: async (opts: any) => {
        receivedTelemetry = opts.experimental_telemetry;
        return opts.experimental_telemetry.tracer.startActiveSpan(
          'ai.generateText.doGenerate',
          { attributes: { 'ai.model.id': 'test-model' } },
          async (span: Span) => {
            span.setAttribute('ai.usage.promptTokens', 12);
            span.end();
            return { text: 'mirrored', finishReason: 'stop' };
          },
        );
      },
    };

    const wrapped = wrapAISDK(aiModule);
    const result = await (wrapped.generateText as any)({
      prompt: 'hi',
      experimental_telemetry: {
        isEnabled: true,
        recordInputs: false,
        tracer: caller.tracer,
        functionId: 'laminar-search-agent',
        metadata: { owner: 'laminar' },
      },
    });

    expect(result).toEqual({ text: 'mirrored', finishReason: 'stop' });
    expect(caller.calls).toEqual(['ai.generateText.doGenerate', 'end']);
    expect(caller.attributes['ai.usage.promptTokens']).toBe(12);
    expect(receivedTelemetry.tracer).not.toBe(caller.tracer);
    expect(receivedTelemetry.recordInputs).toBe(false);
    expect(receivedTelemetry.functionId).toBe('laminar-search-agent');
    expect(receivedTelemetry.metadata).toEqual({ owner: 'laminar' });
  });

  it('wraps ToolLoopAgent and its alias with constructor telemetry', async () => {
    class FakeToolLoopAgent {
      constructor(public readonly settings: any) {}
    }
    const aiModule = {
      ToolLoopAgent: FakeToolLoopAgent,
      Experimental_Agent: FakeToolLoopAgent,
    };

    const wrapped = wrapAISDK(aiModule);
    expect(wrapped.ToolLoopAgent).not.toBe(FakeToolLoopAgent);
    expect(wrapped.ToolLoopAgent).toBe(wrapped.Experimental_Agent);

    const agent = new wrapped.ToolLoopAgent({
      id: 'search-agent',
      experimental_telemetry: {
        functionId: 'creator-search',
        metadata: { userId: 'u1' },
      },
      prepareCall: () => ({
        experimental_telemetry: {
          functionId: 'prepared-search',
          metadata: { phase: 'prepared' },
        },
      }),
    });

    expect(agent).toBeInstanceOf(FakeToolLoopAgent);
    expect(agent.settings.experimental_telemetry).toMatchObject({
      isEnabled: true,
      recordInputs: true,
      recordOutputs: true,
      functionId: 'creator-search',
      metadata: { userId: 'u1', neatlogsWrapped: true },
    });

    const prepared = await agent.settings.prepareCall();
    expect(prepared.experimental_telemetry).toMatchObject({
      isEnabled: true,
      recordInputs: true,
      recordOutputs: true,
      functionId: 'prepared-search',
      metadata: { phase: 'prepared', neatlogsWrapped: true },
    });
  });

  it('retains constructor telemetry when prepareCall does not return telemetry', async () => {
    const caller = createRecordingTracer();
    class FakeToolLoopAgent {
      constructor(public readonly settings: any) {}
    }
    const wrapped = wrapAISDK({ ToolLoopAgent: FakeToolLoopAgent });
    const agent = new wrapped.ToolLoopAgent({
      experimental_telemetry: {
        isEnabled: true,
        tracer: caller.tracer,
        functionId: 'zest-search-agent',
        metadata: { owner: 'laminar' },
      },
      prepareCall: () => ({ temperature: 0 }),
    });

    const prepared = await agent.settings.prepareCall();
    await prepared.experimental_telemetry.tracer.startActiveSpan(
      'ai.generateText.doGenerate',
      (span: Span) => {
        span.end();
      },
    );

    expect(caller.calls).toEqual(['ai.generateText.doGenerate', 'end']);
    expect(prepared.experimental_telemetry.functionId).toBe('zest-search-agent');
    expect(prepared.experimental_telemetry.metadata).toEqual({ owner: 'laminar' });
  });

  it('types custom rerankers as trace-only span kinds', () => {
    const options: TraceOptions = {
      name: 'weighted_rrf',
      kind: 'RERANKER',
    };
    expect(options.kind).toBe('RERANKER');
  });

  it('wraps the installed AI SDK v6 ToolLoopAgent without breaking its class contract', () => {
    const wrapped = wrapAISDK(aiV6);
    const agent = new wrapped.ToolLoopAgent({
      model: {} as any,
      experimental_telemetry: {
        functionId: 'real-agent',
        metadata: { test: true },
      },
    });

    expect(agent).toBeInstanceOf(aiV6.ToolLoopAgent);
    expect(agent.version).toBe('agent-v1');
    expect((agent as any).settings.experimental_telemetry).toMatchObject({
      isEnabled: true,
      recordInputs: true,
      recordOutputs: true,
      functionId: 'real-agent',
      metadata: { test: true, neatlogsWrapped: true },
    });
  });

  it('wraps the installed AI SDK v7 ToolLoopAgent with stable telemetry', () => {
    const wrapped = wrapAISDK(aiV7);
    const agent = new wrapped.ToolLoopAgent({
      model: {} as any,
      telemetry: {
        functionId: 'real-agent-v7',
      },
    });

    expect(agent).toBeInstanceOf(aiV7.ToolLoopAgent);
    expect((agent as any).settings.telemetry).toMatchObject({
      isEnabled: true,
      recordInputs: true,
      recordOutputs: true,
      functionId: 'real-agent-v7',
    });
    expect((agent as any).settings.telemetry.integrations).toHaveLength(1);
  });

  it('does not stack wrappers when wrapAISDK is called again', () => {
    class FakeToolLoopAgent {
      constructor(public readonly settings: any) {}
    }
    const aiModule = {
      generateText: async (_opts: any) => ({
        text: 'hi',
        finishReason: 'stop',
      }),
      ToolLoopAgent: FakeToolLoopAgent,
    };

    const once = wrapAISDK(aiModule);
    const twice = wrapAISDK(once);

    expect(twice.generateText).toBe(once.generateText);
    expect(twice.ToolLoopAgent).toBe(once.ToolLoopAgent);
  });
});

describe.skipIf(!hasAiSdkOtel)('AI SDK v7 provider requests with @ai-sdk/otel', () => {
  const usage = {
    inputTokens: { total: 4, noCache: 4, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 3, text: 3, reasoning: 0 },
  };
  const answer = {
    content: [{ type: 'text' as const, text: 'hello from v7' }],
    finishReason: { unified: 'stop' as const, raw: 'stop' },
    usage,
    warnings: [],
  };
  const neatlogs = new InMemorySpanExporter();

  function useNeatlogsProvider() {
    const provider = new NodeTracerProvider();
    provider.addSpanProcessor(new SimpleSpanProcessor(neatlogs));
    _setNeatlogsProvider(provider);
  }

  /** The parent span ID a provider request would send in its traceparent. */
  function outboundParent(): string | undefined {
    const carrier: Record<string, string> = {};
    injectTraceContext(carrier);
    return carrier.traceparent?.split('-')[2];
  }

  function modelSpanId(exporter: InMemorySpanExporter): string {
    const [model] = exporter.getFinishedSpans().filter((span) => span.name.includes('test-model-v7'));
    return model.spanContext().spanId;
  }

  afterEach(() => {
    neatlogs.reset();
    _setNeatlogsProvider(null);
  });

  it('continues the model call span on a retried provider request', async () => {
    useNeatlogsProvider();
    const parents: Array<string | undefined> = [];
    const model = new MockLanguageModelV4({
      provider: 'test-provider',
      modelId: 'test-model-v7',
      doGenerate: async () => {
        parents.push(outboundParent());
        if (parents.length === 1) {
          throw new aiV7.APICallError({
            message: 'provider busy',
            url: 'https://llm.example/v1/chat',
            requestBodyValues: {},
            statusCode: 503,
            responseHeaders: { 'retry-after-ms': '1' },
            isRetryable: true,
          });
        }
        return answer;
      },
    });

    const result = await aiV7.generateText({ model, prompt: 'Say hello', maxRetries: 1, telemetry: createAITelemetry() });

    expect(result.text).toBe('hello from v7');
    expect(parents).toEqual([modelSpanId(neatlogs), modelSpanId(neatlogs)]);
  });

  it('parents provider requests to the Neatlogs model span when a caller tracer is supplied', async () => {
    useNeatlogsProvider();
    const callerExporter = new InMemorySpanExporter();
    const callerProvider = new NodeTracerProvider();
    callerProvider.addSpanProcessor(new SimpleSpanProcessor(callerExporter));
    let parent: string | undefined;
    const model = new MockLanguageModelV4({
      provider: 'test-provider',
      modelId: 'test-model-v7',
      doGenerate: async () => {
        parent = outboundParent();
        return answer;
      },
    });

    await aiV7.generateText({
      model,
      prompt: 'Say hello',
      telemetry: createAITelemetry({ tracer: callerProvider.getTracer('caller') }),
    });

    expect(parent).toBe(modelSpanId(neatlogs));
    expect(parent).not.toBe(modelSpanId(callerExporter));
  });
});
