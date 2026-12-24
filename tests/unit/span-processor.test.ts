import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import {
  CompletionMarkerSpanProcessor,
  NeatlogsSpanProcessor,
  spanToDict,
} from '../../src/core/span-processor.js';
import {
  BatchSpanProcessor,
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
  type ReadableSpan,
} from '@opentelemetry/sdk-trace-base';
import {
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  TraceFlags,
  trace as otelTrace,
} from '@opentelemetry/api';
import type { HrTime, SpanContext } from '@opentelemetry/api';
import { _setNeatlogsProvider } from '../../src/core/provider.js';
import { FilteringExporter } from '../../src/core/filtering-exporter.js';

// ────────────────────────────────────────────────────────
// Mock UnifiedAttributeProcessor
// ────────────────────────────────────────────────────────

const mockNormalize = vi.fn().mockReturnValue({
  'neatlogs.span.kind': 'llm',
  'neatlogs.llm.model_name': 'gpt-4o',
  'neatlogs.llm.token_count.total': 100,
});

vi.mock('../../src/core/attribute-processor.js', () => {
  return {
    UnifiedAttributeProcessor: vi.fn().mockImplementation(() => ({
      normalize: mockNormalize,
    })),
  };
});

vi.mock('../../src/core/crewai-task-registry.js', () => ({
  popEntry: vi.fn().mockReturnValue(undefined),
}));

vi.mock('../../src/core/mask.js', () => {
  const results = new WeakMap<object, Promise<any>>();
  const applyMask = vi.fn().mockImplementation(async (data: any, mask: any) => {
    if (mask) return mask(data);
    return data;
  });
  return {
    applyMask,
    scheduleMask: vi.fn().mockImplementation((span: object, data: any, mask: any) => {
      const result = applyMask(data, mask);
      results.set(span, result);
      return result;
    }),
    getScheduledMask: vi.fn().mockImplementation((span: object) => results.get(span)),
  };
});

vi.mock('../../src/prompt/template.js', () => ({
  PromptContext: {
    getTemplate: vi.fn().mockReturnValue(undefined),
    getVariables: vi.fn().mockReturnValue(undefined),
  },
  UserPromptContext: {
    getTemplate: vi.fn().mockReturnValue(undefined),
    getVariables: vi.fn().mockReturnValue(undefined),
  },
}));

// ────────────────────────────────────────────────────────
// Helpers: mock ReadableSpan
// ────────────────────────────────────────────────────────

function makeHrTime(seconds: number, nanos: number): HrTime {
  return [seconds, nanos];
}

function makeMockSpan(
  overrides: Partial<{
    name: string;
    kind: SpanKind;
    traceId: string;
    spanId: string;
    parentSpanId: string | undefined;
    startTime: HrTime;
    endTime: HrTime;
    attributes: Record<string, any>;
    resource: { attributes: Record<string, any> };
    status: { code: SpanStatusCode; message?: string };
    events: any[];
    instrumentationLibrary: { name: string; version?: string } | undefined;
  }> = {},
): ReadableSpan {
  const traceId = overrides.traceId ?? '0af7651916cd43dd8448eb211c80319c';
  const spanId = overrides.spanId ?? 'b7ad6b7169203331';
  const parentSpanId = overrides.parentSpanId;

  const spanContext: SpanContext = {
    traceId,
    spanId,
    traceFlags: TraceFlags.SAMPLED,
    isRemote: false,
  };

  return {
    name: overrides.name ?? 'test-span',
    kind: overrides.kind ?? SpanKind.INTERNAL,
    spanContext: () => spanContext,
    parentSpanId: parentSpanId,
    startTime: overrides.startTime ?? makeHrTime(1000, 0),
    endTime: overrides.endTime ?? makeHrTime(1001, 0),
    status: overrides.status ?? { code: SpanStatusCode.OK, message: 'OK' },
    attributes: overrides.attributes ?? {},
    resource: overrides.resource ?? { attributes: {} },
    events: overrides.events ?? [],
    links: [],
    duration: makeHrTime(1, 0),
    ended: true,
    instrumentationLibrary: overrides.instrumentationLibrary ?? {
      name: 'test',
    },
    droppedAttributesCount: 0,
    droppedEventsCount: 0,
    droppedLinksCount: 0,
  } as unknown as ReadableSpan;
}

// ────────────────────────────────────────────────────────
// Tests
// ────────────────────────────────────────────────────────

describe('NeatlogsSpanProcessor', () => {
  let processor: NeatlogsSpanProcessor;

  beforeEach(() => {
    vi.clearAllMocks();
    mockNormalize.mockReturnValue({
      'neatlogs.span.kind': 'llm',
      'neatlogs.llm.model_name': 'gpt-4o',
      'neatlogs.llm.token_count.total': 100,
    });
    processor = new NeatlogsSpanProcessor({ debug: false });
  });

  afterEach(async () => {
    await processor.shutdown();
    delete process.env.NEATLOGS_LOG_RAW_SPANS;
    delete process.env.NEATLOGS_LOG_SPANS;
    delete process.env.NEATLOGS_LOG_RAW_SPANS_FILE;
    delete process.env.NEATLOGS_LOG_SPANS_FILE;
  });

  /** Create a minimal mock object conforming to the WriteStream interface used by closeLogStream. */
  function makeMockLogStream(
    opts: {
      destroyed?: boolean;
      write?: (data: string) => void;
    } = {},
  ) {
    const listeners = new Map<string, Set<(...args: any[]) => void>>();
    return {
      destroyed: opts.destroyed ?? false,
      writableEnded: false,
      write: opts.write ?? (() => {}),
      end: vi.fn(() => {
        listeners.get('close')?.forEach((fn) => fn());
      }),
      once(event: string, fn: (...args: any[]) => void) {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event)!.add(fn);
        return this;
      },
      off(event: string, fn: (...args: any[]) => void) {
        listeners.get(event)?.delete(fn);
        return this;
      },
      destroy: vi.fn(),
    };
  }

  // ── onEnd normalizes attributes ───────────────────────

  describe('onEnd', () => {
    it('should call normalize and write back attributes', () => {
      const span = makeMockSpan({
        name: 'openai.chat',
        attributes: { 'openinference.span.kind': 'LLM' },
      });

      processor.onEnd(span);

      expect(mockNormalize).toHaveBeenCalledTimes(1);
      // The normalize call receives a SpanDict
      const arg = mockNormalize.mock.calls[0][0];
      expect(arg.name).toBe('openai.chat');

      // Write-back: check that neatlogs.* attributes are set on the span
      const attrs = (span as any).attributes;
      expect(attrs['neatlogs.span.kind']).toBe('llm');
      expect(attrs['neatlogs.llm.model_name']).toBe('gpt-4o');
    });

    it('should increment spansProcessed and spansExported', async () => {
      const span = makeMockSpan();
      processor.onEnd(span);
      await processor.forceFlush();

      expect(processor._perfStats.spansProcessed).toBe(1);
      expect(processor._perfStats.spansExported).toBe(1);
    });
  });

  // ── Skip neatlogs.trace.complete spans ────────────────

  describe('neatlogs.trace.complete spans', () => {
    it('should skip internal completion markers', () => {
      const span = makeMockSpan({ name: 'neatlogs.trace.complete' });
      processor.onEnd(span);

      expect(mockNormalize).not.toHaveBeenCalled();
      expect(processor._perfStats.spansProcessed).toBe(0);
    });
  });

  // ── Graceful active-span finalization ─────────────────

  describe('endActiveSpans', () => {
    it('ends spans child-first once, preserving OK and marking unfinished spans ERROR', async () => {
      const exporter = new InMemorySpanExporter();
      const provider = new BasicTracerProvider();
      provider.addSpanProcessor(processor);
      provider.addSpanProcessor(new SimpleSpanProcessor(exporter));
      _setNeatlogsProvider(provider);

      const tracer = provider.getTracer('neatlogs.test');
      const root = tracer.startSpan('workflow');
      root.setStatus({ code: SpanStatusCode.OK });
      const child = provider
        .getTracer('openinference.test')
        .startSpan('agent', undefined, otelTrace.setSpan(ROOT_CONTEXT, root));
      const foreign = provider.getTracer('foreign.test').startSpan('foreign');

      try {
        expect(processor.endActiveSpans('SIGTERM')).toBe(2);
        expect(processor.endActiveSpans('SIGTERM')).toBe(0);
        expect(foreign.isRecording()).toBe(true);
        await processor.forceFlush();

        const spans = exporter.getFinishedSpans();
        const names = spans.map((span) => span.name);
        expect(names.indexOf('agent')).toBeLessThan(names.indexOf('workflow'));
        expect(names).toContain('neatlogs.trace.complete');

        const finishedRoot = spans.find((span) => span.name === 'workflow')!;
        const finishedChild = spans.find((span) => span.name === 'agent')!;
        expect(finishedRoot.status.code).toBe(SpanStatusCode.OK);
        expect(finishedChild.status.code).toBe(SpanStatusCode.ERROR);
        expect(finishedRoot.attributes['neatlogs.trace.interrupted']).toBe(true);
        expect(finishedRoot.attributes['neatlogs.trace.termination.reason']).toBe('SIGTERM');
        expect(finishedChild.attributes['neatlogs.trace.interrupted']).toBe(true);
        expect(finishedChild.attributes['neatlogs.trace.termination.reason']).toBe('SIGTERM');
        expect(finishedRoot.events).toHaveLength(1);
        expect(finishedChild.events).toHaveLength(1);
        expect(finishedRoot.events[0].name).toBe('neatlogs.trace.interrupted');
        expect(finishedChild.events[0].name).toBe('neatlogs.trace.interrupted');
      } finally {
        foreign.end();
        await provider.shutdown();
        _setNeatlogsProvider(null);
      }
    });

    it('closes cached-tracer spans started after shutdown begins', async () => {
      const exporter = new InMemorySpanExporter();
      const provider = new BasicTracerProvider();
      const lifecycle = new NeatlogsSpanProcessor({
        emitCompletionMarkers: false,
      });
      provider.addSpanProcessor(lifecycle);
      provider.addSpanProcessor(new SimpleSpanProcessor(exporter));
      const tracer = provider.getTracer('neatlogs.test');

      try {
        expect(lifecycle.endActiveSpans('SIGTERM\nforged=value')).toBe(0);
        const late = tracer.startSpan('late');
        expect(late.isRecording()).toBe(false);
        const finished = exporter.getFinishedSpans().find((span) => span.name === 'late')!;
        expect(finished.status.code).toBe(SpanStatusCode.ERROR);
        expect(finished.attributes['neatlogs.trace.termination.reason']).toBe(
          'SIGTERM forged=value',
        );
      } finally {
        await provider.shutdown();
      }
    });

    it('queues the root before its completion marker', async () => {
      const exporter = new InMemorySpanExporter();
      const provider = new BasicTracerProvider();
      const lifecycle = new NeatlogsSpanProcessor({
        emitCompletionMarkers: false,
      });
      provider.addSpanProcessor(lifecycle);
      provider.addSpanProcessor(
        new BatchSpanProcessor(exporter, {
          maxExportBatchSize: 1,
          scheduledDelayMillis: 60_000,
        }),
      );
      const completion = new CompletionMarkerSpanProcessor(
        lifecycle,
        provider.getTracer('neatlogs.internal'),
      );
      provider.addSpanProcessor(completion);

      try {
        provider.getTracer('neatlogs.test').startSpan('workflow').end();
        await lifecycle.forceFlush();
        await completion.forceFlush();
        await provider.forceFlush();
        const names = exporter.getFinishedSpans().map((span) => span.name);
        expect(names.indexOf('workflow')).toBeLessThan(names.indexOf('neatlogs.trace.complete'));
      } finally {
        await provider.shutdown();
      }
    });

    it('emits roots ending after the deferred-marker boundary', async () => {
      const exporter = new InMemorySpanExporter();
      const provider = new BasicTracerProvider();
      const lifecycle = new NeatlogsSpanProcessor({
        emitCompletionMarkers: false,
      });
      provider.addSpanProcessor(lifecycle);
      provider.addSpanProcessor(new SimpleSpanProcessor(exporter));
      const completion = new CompletionMarkerSpanProcessor(
        lifecycle,
        provider.getTracer('neatlogs.internal'),
      );
      provider.addSpanProcessor(completion);

      try {
        completion.beginShutdown();
        provider.getTracer('neatlogs.test').startSpan('before-boundary').end();
        completion.emitDeferred();
        provider.getTracer('neatlogs.test').startSpan('after-boundary').end();
        await lifecycle.forceFlush();
        await completion.forceFlush();
        expect(
          exporter.getFinishedSpans().filter((span) => span.name === 'neatlogs.trace.complete'),
        ).toHaveLength(2);
      } finally {
        await provider.shutdown();
      }
    });

    it('does not emit a completion marker for a masked-out root', async () => {
      const exporter = new InMemorySpanExporter();
      const provider = new BasicTracerProvider();
      const lifecycle = new NeatlogsSpanProcessor({
        emitCompletionMarkers: false,
        mask: () => null,
      });
      provider.addSpanProcessor(lifecycle);
      provider.addSpanProcessor(
        new BatchSpanProcessor(new FilteringExporter(exporter), {
          scheduledDelayMillis: 60_000,
        }),
      );
      provider.addSpanProcessor(
        new CompletionMarkerSpanProcessor(lifecycle, provider.getTracer('neatlogs.internal')),
      );

      try {
        provider.getTracer('neatlogs.test').startSpan('dropped-root').end();
        await provider.forceFlush();
        expect(exporter.getFinishedSpans()).toEqual([]);
      } finally {
        await provider.shutdown();
      }
    });
  });

  // ── PromptTemplate spans ──────────────────────────────

  describe('PromptTemplate spans', () => {
    it('should set neatlogs.internal = true for PromptTemplate', () => {
      mockNormalize.mockReturnValue({
        'neatlogs.span.kind': 'chain',
      });

      const span = makeMockSpan({ name: 'PromptTemplate' });
      processor.onEnd(span);

      const attrs = (span as any).attributes;
      expect(attrs['neatlogs.internal']).toBe(true);
      expect(attrs['neatlogs.span.kind']).toBe('Neatlogs.INTERNAL');
    });
  });

  // ── RETRIEVER dedup ───────────────────────────────────

  describe('RETRIEVER dedup', () => {
    it('should suppress OI retriever when internal retriever child exists', () => {
      // Step 1: Internal retriever child ends first
      mockNormalize.mockReturnValue({
        'neatlogs.span.kind': 'retriever',
        'neatlogs.internal': true,
      });

      const parentId = 'aabbccdd00112233';
      const childSpan = makeMockSpan({
        name: 'neatlogs.retriever',
        spanId: 'child123456789012',
        parentSpanId: parentId,
      });

      processor.onEnd(childSpan);

      // parentId should be in the suppress set now
      expect(processor._suppressedRetrievers.has(parentId)).toBe(true);

      // Step 2: OI parent retriever ends next (its spanId matches parentId)
      mockNormalize.mockReturnValue({
        'neatlogs.span.kind': 'retriever',
      });

      const parentSpan = makeMockSpan({
        name: 'ChromaDB.query',
        spanId: parentId,
      });

      processor.onEnd(parentSpan);

      // parentId should be removed from suppress set
      expect(processor._suppressedRetrievers.has(parentId)).toBe(false);

      // Parent span should be marked as internal
      const attrs = (parentSpan as any).attributes;
      expect(attrs['neatlogs.internal']).toBe(true);
    });
  });

  // ── EMBEDDING/VECTOR_STORE filtering ──────────────────

  describe('EMBEDDING span filtering', () => {
    it('should remove content/message keys from embedding spans', () => {
      mockNormalize.mockReturnValue({
        'neatlogs.span.kind': 'embedding',
        'neatlogs.embedding.model': 'text-embedding-ada-002',
        'llm.input_messages.0.content': 'should be removed',
        'gen_ai.prompt.0': 'should be removed',
        'gen_ai.completion.0': 'should be removed',
        'llm.output_messages.0.content': 'should be removed',
        'some.other.content': 'should be removed',
      });

      const span = makeMockSpan({ name: 'embedding' });
      processor.onEnd(span);

      const attrs = (span as any).attributes;
      expect(attrs['neatlogs.embedding.model']).toBe('text-embedding-ada-002');
      // content keys should be removed
      expect(attrs['llm.input_messages.0.content']).toBeUndefined();
      expect(attrs['gen_ai.prompt.0']).toBeUndefined();
      expect(attrs['gen_ai.completion.0']).toBeUndefined();
    });

    it('should additionally remove embedding input/output when skip_output is true', () => {
      mockNormalize.mockReturnValue({
        'neatlogs.span.kind': 'embedding',
        'neatlogs._skip_output_value': true,
        'neatlogs.embedding.input': 'big vector data',
        'neatlogs.embedding.output': 'big vector data',
      });

      const span = makeMockSpan({ name: 'embedding' });
      processor.onEnd(span);

      const attrs = (span as any).attributes;
      expect(attrs['neatlogs.embedding.input']).toBeUndefined();
      expect(attrs['neatlogs.embedding.output']).toBeUndefined();
    });
  });

  // ── Prompt template filter for non-LLM spans ─────────

  describe('prompt template filtering for non-LLM spans', () => {
    it('should remove prompt template keys for non-LLM spans', () => {
      mockNormalize.mockReturnValue({
        'neatlogs.span.kind': 'tool',
        'neatlogs.llm.prompt_template': 'should be removed',
        'neatlogs.llm.prompt_template_variables': '{}',
        'neatlogs.llm.prompt_template.version': 'v1',
      });

      const span = makeMockSpan({ name: 'some-tool' });
      processor.onEnd(span);

      const attrs = (span as any).attributes;
      expect(attrs['neatlogs.llm.prompt_template']).toBeUndefined();
      expect(attrs['neatlogs.llm.prompt_template_variables']).toBeUndefined();
      expect(attrs['neatlogs.llm.prompt_template.version']).toBeUndefined();
    });

    it('should keep prompt template keys for LLM spans', () => {
      mockNormalize.mockReturnValue({
        'neatlogs.span.kind': 'llm',
        'neatlogs.llm.prompt_template': 'Hello {{name}}',
        'neatlogs.llm.prompt_template_variables': '{"name": "world"}',
        'neatlogs.llm.prompt_template.version': 'v1',
      });

      const span = makeMockSpan({ name: 'openai.chat' });
      processor.onEnd(span);

      const attrs = (span as any).attributes;
      expect(attrs['neatlogs.llm.prompt_template']).toBe('Hello {{name}}');
    });
  });

  // ── Completion marker ─────────────────────────────────

  describe('completion marker', () => {
    it('should emit completion marker for root spans (no parent)', async () => {
      const mockStartSpan = vi.fn().mockReturnValue({
        setAttribute: vi.fn(),
        end: vi.fn(),
      });

      // Marker resolves through the private Neatlogs provider.
      const mockTracer = { startSpan: mockStartSpan };
      const getTracerSpy = vi.fn().mockReturnValue(mockTracer);
      _setNeatlogsProvider({ getTracer: getTracerSpy } as any);

      const span = makeMockSpan({
        name: 'root-span',
        parentSpanId: undefined,
      });

      processor.onEnd(span);
      await processor.forceFlush();

      expect(getTracerSpy).toHaveBeenCalledWith('neatlogs.internal');
      expect(mockStartSpan).toHaveBeenCalledWith(
        'neatlogs.trace.complete',
        undefined,
        expect.anything(),
      );

      const markerSpan = mockStartSpan.mock.results[0].value;
      expect(markerSpan.setAttribute).toHaveBeenCalledWith('neatlogs.trace.complete', true);
      expect(markerSpan.setAttribute).toHaveBeenCalledWith('neatlogs.internal', true);
      expect(markerSpan.setAttribute).toHaveBeenCalledWith(
        'neatlogs.span.kind',
        'Neatlogs.INTERNAL',
      );
      expect(markerSpan.end).toHaveBeenCalled();

      _setNeatlogsProvider(null);
    });

    it('should not emit completion marker for child spans', () => {
      const span = makeMockSpan({
        name: 'child-span',
        parentSpanId: 'parent123456789a',
      });

      processor.onEnd(span);

      // Child spans do not create completion markers.
    });

    it('should copy neatlogs.tags from resource to completion marker', async () => {
      const mockSetAttribute = vi.fn();
      const mockStartSpan = vi.fn().mockReturnValue({
        setAttribute: mockSetAttribute,
        end: vi.fn(),
      });

      _setNeatlogsProvider({
        getTracer: () => ({ startSpan: mockStartSpan }),
      } as any);

      const span = makeMockSpan({
        name: 'root-span',
        parentSpanId: undefined,
        resource: {
          attributes: { 'neatlogs.tags': ['prod', 'v2'] },
        },
      });

      processor.onEnd(span);
      await processor.forceFlush();

      expect(mockSetAttribute).toHaveBeenCalledWith('neatlogs.tags', ['prod', 'v2']);

      _setNeatlogsProvider(null);
    });

    it('should copy root session and end-user identity to the completion marker', async () => {
      const mockSetAttribute = vi.fn();
      const mockStartSpan = vi.fn().mockReturnValue({
        setAttribute: mockSetAttribute,
        end: vi.fn(),
      });

      _setNeatlogsProvider({
        getTracer: () => ({ startSpan: mockStartSpan }),
      } as any);

      const identityAttrs = {
        'neatlogs.session.id': 'conversation-123',
        'neatlogs.session.name': 'Billing Triage',
        'neatlogs.session.parent_id': 'conversation-parent',
        'neatlogs.session.feature.name': 'copilot',
        'neatlogs.session.entry_point': 'api',
        'neatlogs.end_user.id': 'user-456',
        'neatlogs.end_user.metadata': '{"plan":"pro"}',
      };
      mockNormalize.mockReturnValueOnce({
        'neatlogs.span.kind': 'llm',
        'neatlogs.llm.model_name': 'gpt-4o',
        'neatlogs.llm.token_count.total': 100,
        ...identityAttrs,
      });

      const span = makeMockSpan({
        name: 'root-span',
        parentSpanId: undefined,
        attributes: { ...identityAttrs },
      });

      processor.onEnd(span);
      await processor.forceFlush();

      expect(mockSetAttribute).toHaveBeenCalledWith('neatlogs.session.id', 'conversation-123');
      expect(mockSetAttribute).toHaveBeenCalledWith('neatlogs.session.name', 'Billing Triage');
      expect(mockSetAttribute).toHaveBeenCalledWith(
        'neatlogs.session.parent_id',
        'conversation-parent',
      );
      expect(mockSetAttribute).toHaveBeenCalledWith('neatlogs.session.feature.name', 'copilot');
      expect(mockSetAttribute).toHaveBeenCalledWith('neatlogs.session.entry_point', 'api');
      expect(mockSetAttribute).toHaveBeenCalledWith('neatlogs.end_user.id', 'user-456');
      expect(mockSetAttribute).toHaveBeenCalledWith('neatlogs.end_user.metadata', '{"plan":"pro"}');

      _setNeatlogsProvider(null);
    });

    it('should copy post-mask identity attributes and omit deleted or non-string redacted fields on completion marker', async () => {
      const mockSetAttribute = vi.fn();
      const mockStartSpan = vi.fn().mockReturnValue({
        setAttribute: mockSetAttribute,
        end: vi.fn(),
      });

      _setNeatlogsProvider({
        getTracer: () => ({ startSpan: mockStartSpan }),
      } as any);

      const identityAttrs = {
        'neatlogs.session.id': 'conversation-123',
        'neatlogs.session.name': 'Raw Secret Title',
        'neatlogs.session.parent_id': 'raw-parent',
        'neatlogs.session.feature.name': 'raw-feature',
        'neatlogs.session.entry_point': 'raw-entry',
      };
      mockNormalize.mockReturnValueOnce({
        'neatlogs.span.kind': 'workflow',
        ...identityAttrs,
      });

      const maskedProcessor = new NeatlogsSpanProcessor({
        mask: (data) => {
          const attrs = { ...data.attributes };
          attrs['neatlogs.session.name'] = '[MASKED]';
          delete attrs['neatlogs.session.parent_id'];
          attrs['neatlogs.session.feature.name'] = null;
          attrs['neatlogs.session.entry_point'] = 12345;
          return { ...data, attributes: attrs };
        },
      });

      const span = makeMockSpan({
        name: 'root-span',
        parentSpanId: undefined,
        attributes: { ...identityAttrs },
      });

      try {
        maskedProcessor.onEnd(span);
        await maskedProcessor.forceFlush();

        expect(mockSetAttribute).toHaveBeenCalledWith('neatlogs.session.id', 'conversation-123');
        expect(mockSetAttribute).toHaveBeenCalledWith('neatlogs.session.name', '[MASKED]');
        expect(mockSetAttribute).not.toHaveBeenCalledWith(
          'neatlogs.session.name',
          'Raw Secret Title',
        );
        expect(mockSetAttribute).not.toHaveBeenCalledWith(
          'neatlogs.session.parent_id',
          expect.anything(),
        );
        expect(mockSetAttribute).not.toHaveBeenCalledWith(
          'neatlogs.session.feature.name',
          expect.anything(),
        );
        expect(mockSetAttribute).not.toHaveBeenCalledWith(
          'neatlogs.session.entry_point',
          expect.anything(),
        );
      } finally {
        await maskedProcessor.shutdown();
        _setNeatlogsProvider(null);
      }
    });
  });

  // ── Mask applied when logging ─────────────────────────

  describe('mask application', () => {
    it('should call applyMask with the mask function', async () => {
      const { scheduleMask: mockScheduleMask } = await import('../../src/core/mask.js');

      const maskFn = vi.fn((data: Record<string, any>) => {
        const result = { ...data };
        result.attributes = { ...result.attributes, masked: true };
        return result;
      });

      const maskedProcessor = new NeatlogsSpanProcessor({
        mask: maskFn,
      });

      // Enable processed log writing by simulating the stream
      const writeData: string[] = [];
      (maskedProcessor as any)._processedLogStream = makeMockLogStream({
        write: (data: string) => writeData.push(data),
      });
      (maskedProcessor as any)._logProcessedSpansEnabled = true;

      const span = makeMockSpan();
      maskedProcessor.onEnd(span);
      await maskedProcessor.forceFlush();

      expect(mockScheduleMask).toHaveBeenCalled();
      const callArgs = (mockScheduleMask as any).mock.calls[0];
      expect(callArgs[2]).toBe(maskFn);
    });
  });

  // ── File logging ──────────────────────────────────────

  describe('file logging', () => {
    it('should write raw spans when raw log stream is open', () => {
      const writeData: string[] = [];
      (processor as any)._rawLogStream = makeMockLogStream({
        write: (data: string) => writeData.push(data),
      });
      (processor as any)._logRawSpansEnabled = true;

      const span = makeMockSpan({ name: 'test-raw-log' });
      processor.onEnd(span);

      expect(writeData.length).toBe(1);
      const parsed = JSON.parse(writeData[0].trim());
      expect(parsed.name).toBe('test-raw-log');
    });

    it('should write processed spans when processed log stream is open', async () => {
      const writeData: string[] = [];
      (processor as any)._processedLogStream = makeMockLogStream({
        write: (data: string) => writeData.push(data),
      });
      (processor as any)._logProcessedSpansEnabled = true;

      const span = makeMockSpan({ name: 'test-processed-log' });
      processor.onEnd(span);
      await processor.forceFlush();

      expect(writeData.length).toBe(1);
      const parsed = JSON.parse(writeData[0].trim());
      expect(parsed.name).toBe('test-processed-log');
      expect(parsed.attributes).toBeDefined();
    });

    it('should not write when streams are destroyed', () => {
      const writeData: string[] = [];
      (processor as any)._rawLogStream = makeMockLogStream({
        destroyed: true,
        write: (data: string) => writeData.push(data),
      });

      const span = makeMockSpan();
      processor.onEnd(span);

      expect(writeData.length).toBe(0);
    });

    /**
     * Helper that shuts down the suite-level processor, creates a temp
     * directory, enables raw+processed file logging, writes a span,
     * shuts down the logging processor (flushing data), runs assertions,
     * then cleans up regardless of outcome.
     */
    async function withLogDirTest(
      opts: {
        /** When true, use relative paths and chdir into the temp root. */
        relative: boolean;
        /** Span name written before shutdown so it appears in log files. */
        spanName: string;
      },
      assertFn: (paths: { rawLogPath: string; processedLogPath: string }) => void,
    ) {
      await processor.shutdown();

      // Use a path guaranteed not to exist — avoids create-then-delete dance.
      const tempRoot = join(tmpdir(), `neatlogs-span-logs-${randomUUID()}`);
      const previousCwd = process.cwd();

      const rawLogPath = join(tempRoot, 'nested', 'raw', 'spans.jsonl');
      const processedLogPath = join(tempRoot, 'nested', 'processed', 'spans.jsonl');

      process.env.NEATLOGS_LOG_RAW_SPANS = 'true';
      process.env.NEATLOGS_LOG_SPANS = 'true';

      if (opts.relative) {
        // For relative paths we need a real directory to chdir into.
        const { mkdirSync } = await import('node:fs');
        mkdirSync(tempRoot, { recursive: true });
        process.chdir(tempRoot);
        process.env.NEATLOGS_LOG_RAW_SPANS_FILE = 'nested/raw/spans.jsonl';
        process.env.NEATLOGS_LOG_SPANS_FILE = 'nested/processed/spans.jsonl';
      } else {
        process.env.NEATLOGS_LOG_RAW_SPANS_FILE = rawLogPath;
        process.env.NEATLOGS_LOG_SPANS_FILE = processedLogPath;
      }

      const loggingProcessor = new NeatlogsSpanProcessor();
      try {
        loggingProcessor.onEnd(makeMockSpan({ name: opts.spanName }));
        await loggingProcessor.shutdown();
        assertFn({ rawLogPath, processedLogPath });
      } finally {
        if (opts.relative) process.chdir(previousCwd);
        rmSync(tempRoot, { recursive: true, force: true });
      }
    }

    it('should create parent directories for configured log files', async () => {
      await withLogDirTest(
        { relative: false, spanName: 'nested-log-dir-span' },
        ({ rawLogPath, processedLogPath }) => {
          expect(existsSync(rawLogPath)).toBe(true);
          expect(existsSync(processedLogPath)).toBe(true);
          expect(readFileSync(rawLogPath, 'utf8')).toContain('nested-log-dir-span');
          expect(readFileSync(processedLogPath, 'utf8')).toContain('nested-log-dir-span');
        },
      );
    });

    it('should create parent directories for relative configured log files', async () => {
      await withLogDirTest(
        { relative: true, spanName: 'relative-log-dir-span' },
        ({ rawLogPath, processedLogPath }) => {
          expect(existsSync(rawLogPath)).toBe(true);
          expect(existsSync(processedLogPath)).toBe(true);
          expect(readFileSync(rawLogPath, 'utf8')).toContain('relative-log-dir-span');
          expect(readFileSync(processedLogPath, 'utf8')).toContain('relative-log-dir-span');
        },
      );
    });
  });

  // ── Self-parenting detection ──────────────────────────

  describe('self-parenting detection', () => {
    it('should set parent_span_id to null when span is self-parented', async () => {
      const spanId = 'abcdef0123456789';
      const writeData: string[] = [];
      (processor as any)._processedLogStream = makeMockLogStream({
        write: (data: string) => writeData.push(data),
      });
      (processor as any)._logProcessedSpansEnabled = true;

      const span = makeMockSpan({
        spanId,
        parentSpanId: spanId, // self-parenting
      });

      processor.onEnd(span);
      await processor.forceFlush();

      expect(writeData.length).toBe(1);
      const parsed = JSON.parse(writeData[0].trim());
      expect(parsed.parent_span_id).toBeNull();
    });
  });

  // ── spanToDict helper ─────────────────────────────────

  describe('spanToDict', () => {
    it('should convert ReadableSpan to a plain dict', () => {
      const span = makeMockSpan({
        name: 'my-span',
        traceId: 'aaaa0000bbbb1111cccc2222dddd3333',
        spanId: 'eeee4444ffff5555',
        parentSpanId: '1111222233334444',
        startTime: makeHrTime(1000, 500_000_000),
        endTime: makeHrTime(1001, 0),
        attributes: { 'test.key': 'value' },
      });

      const dict = spanToDict(span);

      expect(dict.trace_id).toBe('aaaa0000bbbb1111cccc2222dddd3333');
      expect(dict.span_id).toBe('eeee4444ffff5555');
      expect(dict.parent_span_id).toBe('1111222233334444');
      expect(dict.name).toBe('my-span');
      expect(dict.start_time).toBe(1000_500_000_000);
      expect(dict.end_time).toBe(1001_000_000_000);
      expect(dict.attributes['test.key']).toBe('value');
    });

    it('should handle missing parent span id', () => {
      const span = makeMockSpan({ parentSpanId: undefined });
      const dict = spanToDict(span);
      expect(dict.parent_span_id).toBeNull();
    });
  });

  // ── forceFlush / shutdown ─────────────────────────────

  describe('forceFlush', () => {
    it('should resolve immediately', async () => {
      await expect(processor.forceFlush()).resolves.toBeUndefined();
    });
  });

  describe('shutdown', () => {
    it('should close file streams', async () => {
      const rawMock = makeMockLogStream();
      const processedMock = makeMockLogStream();

      (processor as any)._rawLogStream = rawMock;
      (processor as any)._processedLogStream = processedMock;

      await processor.shutdown();

      expect(rawMock.end).toHaveBeenCalled();
      expect(processedMock.end).toHaveBeenCalled();
    });
  });

  // ── Framework span name normalization ─────────────────

  describe('_normalizeFrameworkSpanNames', () => {
    it('should rename CrewAI task spans', () => {
      const spans = [
        {
          name: 'Research market trends.task',
          kind: 'task',
          attributes: {
            'neatlogs.crewai.crew_id': 'crew-1',
          },
        },
      ];

      const result = (processor as any)._normalizeFrameworkSpanNames(spans);
      expect(result[0].name).toBe('crewai.task');
      expect(result[0].attributes['neatlogs.task.description']).toBe('Research market trends');
    });

    it('should not rename non-task spans', () => {
      const spans = [
        {
          name: 'some-span',
          kind: 'llm',
          attributes: {},
        },
      ];

      const result = (processor as any)._normalizeFrameworkSpanNames(spans);
      expect(result[0].name).toBe('some-span');
    });
  });

  // ── CrewAI task template injection ────────────────────

  describe('_injectCrewaiTaskTemplates', () => {
    it('should inject template from registry', async () => {
      const { popEntry: mockPopEntry } = await import('../../src/core/crewai-task-registry.js');
      (mockPopEntry as any).mockReturnValueOnce(['Research {{topic}}', '{"topic": "AI"}']);

      const spans = [
        {
          name: 'crewai.task',
          kind: 'task',
          attributes: {
            'neatlogs.task.id': 'task-123',
          },
        },
      ];

      const result = (processor as any)._injectCrewaiTaskTemplates(spans);

      expect(result[0].attributes['neatlogs.task.user_prompt_template']).toBe('Research {{topic}}');
      expect(result[0].attributes['neatlogs.task.user_prompt_template_variables']).toBe(
        '{"topic": "AI"}',
      );
      expect(result[0].attributes['neatlogs.span.kind']).toBe('crewai_task');
    });
  });
});
