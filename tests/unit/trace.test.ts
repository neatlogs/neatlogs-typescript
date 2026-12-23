import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import {
  trace as otelTrace,
  context as otelContext,
  type Span,
} from '@opentelemetry/api';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import {
  SimpleSpanProcessor,
  InMemorySpanExporter,
  type ReadableSpan,
} from '@opentelemetry/sdk-trace-base';

import {
  trace,
  setTraceInput,
  setTraceOutput,
  _setSessionConfig,
  getSessionConfig,
  _setSpanAttributes,
  _finalizePromptCapture,
  PROMPT_VARIABLES_KEY,
  PROMPT_TEMPLATE_KEY,
  PROMPT_VERSION_KEY,
  USER_PROMPT_TEMPLATE_KEY,
  USER_PROMPT_VARIABLES_KEY,
} from '../../src/core/context.js';
import { PromptTemplate, UserPromptTemplate, PromptContext, UserPromptContext } from '../../src/prompt/template.js';
import { _clearMaskRegistry } from '../../src/core/mask.js';
import {
  _setNeatlogsProvider,
  withNeatlogsSpan,
} from '../../src/core/provider.js';
import { identify } from '../../src/core/identity.js';

// ---------------------------------------------------------------------------
// Test infrastructure
// ---------------------------------------------------------------------------

let provider: NodeTracerProvider;
let exporter: InMemorySpanExporter;

beforeAll(() => {
  exporter = new InMemorySpanExporter();
  provider = new NodeTracerProvider();
  provider.addSpanProcessor(new SimpleSpanProcessor(exporter));
  _setNeatlogsProvider(provider);
});

afterAll(async () => {
  _setNeatlogsProvider(null);
  await provider.shutdown();
});

beforeEach(() => {
  exporter.reset();
  _setSessionConfig({});
  _clearMaskRegistry();
});

// ---------------------------------------------------------------------------
// Session config helpers
// ---------------------------------------------------------------------------

describe('session config', () => {
  it('should return empty config by default', () => {
    const config = getSessionConfig();
    expect(config).toEqual({});
  });

  it('should store and return config', () => {
    _setSessionConfig({ sessionId: 'sess-1', userId: 'user-1' });
    const config = getSessionConfig();
    expect(config.sessionId).toBe('sess-1');
    expect(config.userId).toBe('user-1');
  });

  it('should return a copy, not a reference', () => {
    _setSessionConfig({ sessionId: 'sess-1' });
    const config1 = getSessionConfig();
    config1.sessionId = 'modified';
    const config2 = getSessionConfig();
    expect(config2.sessionId).toBe('sess-1');
  });
});

// ---------------------------------------------------------------------------
// trace() function
// ---------------------------------------------------------------------------

describe('trace()', () => {
  it('should create a span with the correct name', async () => {
    await trace({ name: 'test-span' }, async (span) => {
      expect(span).toBeDefined();
    });

    const spans = exporter.getFinishedSpans();
    const testSpan = spans.find((s) => s.name === 'test-span');
    expect(testSpan).toBeDefined();
  });

  it('captures the source location of the inline trace caller', async () => {
    async function runWorkflow() {
      const line = Number(new Error().stack?.match(/trace\.test\.ts:(\d+):/)?.[1]);
      await trace({ name: 'with-location' }, async () => {});
      return line + 1;
    }
    const line = await runWorkflow();
    const { attributes } = exporter.getFinishedSpans().find((s) => s.name === 'with-location')!;
    expect(attributes['neatlogs.code.file.path']).toMatch(/tests\/unit\/trace\.test\.ts$/);
    expect(attributes['neatlogs.code.line.number']).toBe(line);
    expect(attributes['neatlogs.code.function.name']).toBe('runWorkflow');
    expect(attributes['neatlogs.code.namespace']).toMatch(/tests\/unit\/trace\.test$/);
  });

  it('preserves explicit source and custom attributes', async () => {
    const explicit = {
      'neatlogs.code.file.path': 'mapped/workflow.ts',
      'neatlogs.code.line.number': 42,
      'test.custom': 'kept',
    };
    await trace({ name: 'explicit-location', attributes: explicit }, async () => {});
    const { attributes } = exporter.getFinishedSpans().find((s) => s.name === 'explicit-location')!;
    expect(attributes).toMatchObject(explicit);
    expect(attributes['neatlogs.code.namespace']).toBe('mapped/workflow');
  });

  it('preserves an explicit namespace with a file override', async () => {
    const explicit = {
      'neatlogs.code.file.path': 'mapped/workflow.ts',
      'neatlogs.code.namespace': 'published.workflow',
    };
    await trace({ name: 'explicit-namespace', attributes: explicit }, async () => {});
    const { attributes } = exporter.getFinishedSpans().find((s) => s.name === 'explicit-namespace')!;
    expect(attributes).toMatchObject(explicit);
  });

  it('preserves caller attributes under the OpenTelemetry span limit', async () => {
    const limitedExporter = new InMemorySpanExporter();
    const limitedProvider = new NodeTracerProvider({ spanLimits: { attributeCountLimit: 2 } });
    limitedProvider.addSpanProcessor(new SimpleSpanProcessor(limitedExporter));
    _setNeatlogsProvider(limitedProvider);
    try {
      await trace({ name: 'limited', kind: 'WORKFLOW', attributes: { 'test.custom': 'kept' } }, () => {});
      const { attributes } = limitedExporter.getFinishedSpans().find((s) => s.name === 'limited')!;
      expect(attributes).toEqual({ 'openinference.span.kind': 'WORKFLOW', 'test.custom': 'kept' });
    } finally {
      _setNeatlogsProvider(provider);
      await limitedProvider.shutdown();
    }
  });

  it('should mark only LLM trace wrappers internal by default', async () => {
    await trace({ name: 'chain-test', kind: 'CHAIN' }, async () => {});
    await trace({ name: 'embedding-test', kind: 'EMBEDDING' }, async () => {});
    await trace({ name: 'llm-test', kind: 'LLM' }, async () => {});

    const spans = exporter.getFinishedSpans();
    expect(
      spans.find((s) => s.name === 'chain-test')!.attributes['neatlogs.internal'],
    ).toBeUndefined();
    expect(
      spans.find((s) => s.name === 'embedding-test')!.attributes['neatlogs.internal'],
    ).toBeUndefined();
    expect(
      spans.find((s) => s.name === 'llm-test')!.attributes['neatlogs.internal'],
    ).toBe(true);
  });

  it('should set openinference.span.kind to CHAIN by default', async () => {
    await trace({ name: 'kind-default' }, async () => {});

    const spans = exporter.getFinishedSpans();
    const span = spans.find((s) => s.name === 'kind-default');
    expect(span).toBeDefined();
    expect(span!.attributes['openinference.span.kind']).toBe('CHAIN');
  });

  it('should set custom span kind', async () => {
    await trace({ name: 'kind-custom', kind: 'AGENT' }, async () => {});

    const spans = exporter.getFinishedSpans();
    const span = spans.find((s) => s.name === 'kind-custom');
    expect(span).toBeDefined();
    expect(span!.attributes['openinference.span.kind']).toBe('AGENT');
  });

  it('captures evaluator input and output for canonical normalization', async () => {
    await trace(
      { name: 'creator-fit-evaluator', kind: 'EVALUATOR', input: { creatorId: 'creator-1' } },
      async () => ({ decision: 'keep' }),
    );

    const span = exporter.getFinishedSpans().find((item) => item.name === 'creator-fit-evaluator');
    expect(span).toBeDefined();
    expect(span!.attributes['openinference.span.kind']).toBe('EVALUATOR');
    expect(span!.attributes['input.value']).toBe('{"creatorId":"creator-1"}');
    expect(span!.attributes['output.value']).toBe('{"decision":"keep"}');
  });

  it('anchors a standalone TOOL and keeps trace output on the workflow root', async () => {
    await trace(
      { name: 'standalone-tool', kind: 'TOOL', sessionId: 'session-1' },
      async () => {
        setTraceOutput({ answer: 42 });
      },
    );

    const spans = exporter.getFinishedSpans();
    const root = spans.find((span) => span.attributes['neatlogs.auto_root'] === true);
    const tool = spans.find((span) => span.name === 'standalone-tool');
    expect(root).toBeDefined();
    expect(tool?.parentSpanId).toBe(root?.spanContext().spanId);
    expect(root?.attributes['neatlogs.trace.output']).toBe('{"answer":42}');
    expect(root?.attributes['neatlogs.session.id']).toBe('session-1');
    expect(tool?.attributes['neatlogs.session.id']).toBeUndefined();
  });

  it('declares the trace input on the workflow root from a nested span', async () => {
    await trace({ name: 'turn', kind: 'WORKFLOW' }, async () => {
      await trace({ name: 'step', kind: 'CHAIN' }, async () => {
        setTraceInput({ message: 'how long is delivery?' });
      });
    });

    const spans = exporter.getFinishedSpans();
    const root = spans.find((span) => span.name === 'turn');
    const step = spans.find((span) => span.name === 'step');
    expect(root?.attributes['neatlogs.input.value']).toBe('{"message":"how long is delivery?"}');
    expect(step?.attributes['neatlogs.input.value']).toBeUndefined();
  });

  it('ignores setTraceInput outside a trace', () => {
    expect(() => setTraceInput('nothing to attach to')).not.toThrow();
  });

  it('keeps a standalone LLM as the parentless root', async () => {
    await trace({ name: 'standalone-llm', kind: 'LLM' }, async () => 'ok');

    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0].name).toBe('standalone-llm');
    expect(spans[0].parentSpanId).toBeUndefined();
    expect(spans[0].attributes['neatlogs.auto_root']).toBeUndefined();
  });

  it('should create a child span within an existing trace', async () => {
    const tracer = provider.getTracer('test');
    const parentSpan = tracer.startSpan('parent');
    await withNeatlogsSpan(parentSpan, async () => {
      await trace({ name: 'child-span' }, async () => {});
      parentSpan.end();
    });

    const spans = exporter.getFinishedSpans();
    const parent = spans.find((s) => s.name === 'parent');
    const child = spans.find((s) => s.name === 'child-span');
    expect(parent).toBeDefined();
    expect(child).toBeDefined();
    // Child should reference parent's trace ID
    expect(child!.spanContext().traceId).toBe(parent!.spanContext().traceId);
    // Child's parentSpanId should be parent's spanId
    expect(child!.parentSpanId).toBe(parent!.spanContext().spanId);
  });

  it('should parent delayed work to a recording root after its intermediate span ends', async () => {
    let releaseDelayedWork!: () => void;
    let delayedWork!: Promise<void>;
    const delayedWorkGate = new Promise<void>((resolve) => {
      releaseDelayedWork = resolve;
    });

    await trace(
      { name: 'long-lived-root', kind: 'WORKFLOW', sessionId: 'session-delayed' },
      async () => {
        await trace({ name: 'short-lived-agent', kind: 'AGENT' }, async () => {
          // This async chain captures the agent's private context. It resumes only
          // after that intermediate span has ended, while the outer root remains open.
          delayedWork = (async () => {
            await delayedWorkGate;
            await trace({ name: 'delayed-embedding', kind: 'EMBEDDING' }, async () => {});
          })();
        });

        releaseDelayedWork();
        await delayedWork;
      },
    );

    const spans = exporter.getFinishedSpans();
    const root = spans.find((s) => s.name === 'long-lived-root');
    const agent = spans.find((s) => s.name === 'short-lived-agent');
    const embedding = spans.find((s) => s.name === 'delayed-embedding');
    expect(root).toBeDefined();
    expect(agent).toBeDefined();
    expect(embedding).toBeDefined();
    expect(agent!.parentSpanId).toBe(root!.spanContext().spanId);
    expect(embedding!.spanContext().traceId).toBe(root!.spanContext().traceId);
    expect(embedding!.parentSpanId).toBe(root!.spanContext().spanId);
    expect(embedding!.attributes['neatlogs.internal']).toBeUndefined();
  });

  it('should preserve an ended inherited parent when no live root reference is available', async () => {
    const tracer = provider.getTracer('test');
    const inheritedParent = tracer.startSpan('inherited-ended-agent');

    await withNeatlogsSpan(inheritedParent, async () => {
      inheritedParent.end();
      await identify({ sessionId: 'session-detached-embedding' }, async () => {
        await trace(
          { name: 'detached-delayed-embedding', kind: 'EMBEDDING' },
          async () => {},
        );
      });
    });

    const spans = exporter.getFinishedSpans();
    const parent = spans.find((s) => s.name === 'inherited-ended-agent');
    const embedding = spans.find((s) => s.name === 'detached-delayed-embedding');
    expect(parent).toBeDefined();
    expect(embedding).toBeDefined();
    expect(embedding!.spanContext().traceId).toBe(parent!.spanContext().traceId);
    expect(embedding!.parentSpanId).toBe(parent!.spanContext().spanId);
    expect(embedding!.attributes['neatlogs.internal']).toBeUndefined();
  });

  it('should create a root span when session_id is set and no parent exists', async () => {
    _setSessionConfig({ sessionId: 'session-123' });

    await trace({ name: 'root-trace' }, async () => {});

    const spans = exporter.getFinishedSpans();
    const rootSpan = spans.find((s) => s.name === 'root-trace');
    expect(rootSpan).toBeDefined();
    // Root span should have no parent
    expect(rootSpan!.parentSpanId).toBeUndefined();
  });

  it('should create root trace even when inside parent span if sessionId is set', async () => {
    // When session_id is set and there IS an active parent, it creates a child span (not root)
    _setSessionConfig({ sessionId: 'session-456' });
    const tracer = provider.getTracer('test');
    const outerSpan = tracer.startSpan('outer');
    await withNeatlogsSpan(outerSpan, async () => {
      await trace({ name: 'session-child' }, async () => {});
      outerSpan.end();
    });

    const spans = exporter.getFinishedSpans();
    const child = spans.find((s) => s.name === 'session-child');
    expect(child).toBeDefined();
    // Should be a child (not root) because there is already a parent
    expect(child!.parentSpanId).toBeDefined();
  });

  it('should return the value from the callback', async () => {
    const result = await trace({ name: 'return-test' }, async () => {
      return 42;
    });
    expect(result).toBe(42);
  });

  it('should handle sync callbacks', async () => {
    const result = await trace({ name: 'sync-test' }, (span) => {
      return 'sync-result';
    });
    expect(result).toBe('sync-result');
  });

  it('should handle async callbacks', async () => {
    const result = await trace({ name: 'async-test' }, async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return 'async-result';
    });
    expect(result).toBe('async-result');
  });

  it('should propagate errors from the callback', async () => {
    const error = new Error('test error');
    await expect(
      trace({ name: 'error-test' }, async () => {
        throw error;
      }),
    ).rejects.toThrow('test error');

    // Span should still be created and ended
    const spans = exporter.getFinishedSpans();
    const span = spans.find((s) => s.name === 'error-test');
    expect(span).toBeDefined();
  });

  it('should set extra attributes from options.attributes', async () => {
    await trace(
      {
        name: 'extra-attrs',
        attributes: {
          'custom.attr1': 'value1',
          'custom.attr2': 42,
        },
      },
      async () => {},
    );

    const spans = exporter.getFinishedSpans();
    const span = spans.find((s) => s.name === 'extra-attrs');
    expect(span).toBeDefined();
    expect(span!.attributes['custom.attr1']).toBe('value1');
    expect(span!.attributes['custom.attr2']).toBe(42);
  });

  it('should register mask and set neatlogs.mask_id', async () => {
    const maskFn = (data: Record<string, any>) => data;
    await trace({ name: 'mask-test', mask: maskFn }, async () => {});

    const spans = exporter.getFinishedSpans();
    const span = spans.find((s) => s.name === 'mask-test');
    expect(span).toBeDefined();
    expect(span!.attributes['neatlogs.mask_id']).toBeDefined();
    expect(typeof span!.attributes['neatlogs.mask_id']).toBe('string');
  });

  it('should accept prompt template string in options', async () => {
    await trace(
      {
        name: 'prompt-template-test',
        promptTemplate: 'Hello {{name}}',
        promptVariables: { name: 'world' },
      },
      async () => {},
    );

    const spans = exporter.getFinishedSpans();
    const span = spans.find((s) => s.name === 'prompt-template-test');
    expect(span).toBeDefined();
  });

  it('should capture prompt variables from PromptTemplate object', async () => {
    const template = new PromptTemplate('Hello {{name}}');

    await trace(
      { name: 'prompt-obj-test', promptTemplate: template },
      async () => {
        // Simulate what the user would do: compile the template
        template.compile({ name: 'world' });
      },
    );

    const spans = exporter.getFinishedSpans();
    const span = spans.find((s) => s.name === 'prompt-obj-test');
    expect(span).toBeDefined();
    const vars = span!.attributes['llm.prompt_template_variables'];
    expect(vars).toBeDefined();
    const parsed = JSON.parse(vars as string);
    expect(parsed.name).toBe('world');
  });

  it('should capture user prompt variables from UserPromptTemplate object', async () => {
    const template = new UserPromptTemplate('Question: {{question}}');

    await trace(
      { name: 'user-prompt-test', userPromptTemplate: template },
      async () => {
        template.compile({ question: 'What is TypeScript?' });
      },
    );

    const spans = exporter.getFinishedSpans();
    const span = spans.find((s) => s.name === 'user-prompt-test');
    expect(span).toBeDefined();
    const vars = span!.attributes['llm.user_prompt_template_variables'];
    expect(vars).toBeDefined();
    const parsed = JSON.parse(vars as string);
    expect(parsed.question).toBe('What is TypeScript?');
  });

  it('should clear PromptContext inside the trace finally block', async () => {
    const template = new PromptTemplate('Hello {{name}}');
    let clearedInside = false;

    // We verify that PromptContext.clear() is called by checking that
    // within the trace, after the callback, the context is cleared.
    // Due to AsyncLocalStorage semantics, we verify via a spy.
    const clearSpy = vi.spyOn(PromptContext, 'clear');

    await trace(
      { name: 'clear-context-test', promptTemplate: template },
      async () => {
        template.compile({ name: 'world' });
      },
    );

    expect(clearSpy).toHaveBeenCalled();
    clearSpy.mockRestore();
  });

  it('should clear UserPromptContext inside the trace finally block', async () => {
    const template = new UserPromptTemplate('Question: {{q}}');
    const clearSpy = vi.spyOn(UserPromptContext, 'clear');

    await trace(
      { name: 'clear-user-ctx-test', userPromptTemplate: template },
      async () => {
        template.compile({ q: 'test' });
      },
    );

    expect(clearSpy).toHaveBeenCalled();
    clearSpy.mockRestore();
  });

  it('should clear contexts even when callback throws', async () => {
    const template = new PromptTemplate('Hello {{name}}');
    const userTemplate = new UserPromptTemplate('Q: {{q}}');
    const promptClearSpy = vi.spyOn(PromptContext, 'clear');
    const userClearSpy = vi.spyOn(UserPromptContext, 'clear');

    try {
      await trace(
        {
          name: 'error-clear-test',
          promptTemplate: template,
          userPromptTemplate: userTemplate,
        },
        async () => {
          template.compile({ name: 'world' });
          userTemplate.compile({ q: 'test' });
          throw new Error('deliberate');
        },
      );
    } catch {
      // expected
    }

    expect(promptClearSpy).toHaveBeenCalled();
    expect(userClearSpy).toHaveBeenCalled();
    promptClearSpy.mockRestore();
    userClearSpy.mockRestore();
  });

  it('should not clear PromptContext when using string template', async () => {
    const clearSpy = vi.spyOn(PromptContext, 'clear');

    await trace(
      { name: 'string-template', promptTemplate: 'Hello {{name}}' },
      async () => {},
    );

    expect(clearSpy).not.toHaveBeenCalled();
    clearSpy.mockRestore();
  });

  it('should set version in context when provided', async () => {
    await trace(
      { name: 'version-test', version: 'v1.2.3' },
      async () => {},
    );

    const spans = exporter.getFinishedSpans();
    const span = spans.find((s) => s.name === 'version-test');
    expect(span).toBeDefined();
  });

  it('should pass the span to the callback', async () => {
    let capturedSpan: Span | null = null;
    await trace({ name: 'span-callback-test' }, async (span) => {
      capturedSpan = span;
    });
    expect(capturedSpan).not.toBeNull();
  });

  it('should end the span after callback completes', async () => {
    await trace({ name: 'span-ended' }, async () => {});

    const spans = exporter.getFinishedSpans();
    const span = spans.find((s) => s.name === 'span-ended');
    expect(span).toBeDefined();
    // If it's in finishedSpans, it's been ended
    expect(span!.endTime).toBeDefined();
  });

  it('should end the span even when callback throws', async () => {
    try {
      await trace({ name: 'error-end-test' }, async () => {
        throw new Error('fail');
      });
    } catch {
      // expected
    }

    const spans = exporter.getFinishedSpans();
    const span = spans.find((s) => s.name === 'error-end-test');
    expect(span).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// _setSpanAttributes helper
// ---------------------------------------------------------------------------

describe('_setSpanAttributes', () => {
  it('should leave non-LLM spans visible and set openinference.span.kind', async () => {
    const tracer = provider.getTracer('test');
    await tracer.startActiveSpan('helper-test', async (span) => {
      _setSpanAttributes(span, 'AGENT', {});
      span.end();
    });

    const spans = exporter.getFinishedSpans();
    const span = spans.find((s) => s.name === 'helper-test');
    expect(span!.attributes['neatlogs.internal']).toBeUndefined();
    expect(span!.attributes['openinference.span.kind']).toBe('AGENT');
  });

  it('should set neatlogs.internal for LLM spans', async () => {
    const tracer = provider.getTracer('test');
    await tracer.startActiveSpan('helper-llm', async (span) => {
      _setSpanAttributes(span, 'LLM', {});
      span.end();
    });

    const span = exporter.getFinishedSpans().find((s) => s.name === 'helper-llm');
    expect(span!.attributes['neatlogs.internal']).toBe(true);
  });

  it('should default kind to CHAIN', async () => {
    const tracer = provider.getTracer('test');
    await tracer.startActiveSpan('default-kind', async (span) => {
      _setSpanAttributes(span, undefined, {});
      span.end();
    });

    const spans = exporter.getFinishedSpans();
    const span = spans.find((s) => s.name === 'default-kind');
    expect(span!.attributes['openinference.span.kind']).toBe('CHAIN');
  });

  it('should set extra attributes', async () => {
    const tracer = provider.getTracer('test');
    await tracer.startActiveSpan('extra-test', async (span) => {
      _setSpanAttributes(span, undefined, {
        'my.attr': 'hello',
        'my.number': 99,
      });
      span.end();
    });

    const spans = exporter.getFinishedSpans();
    const span = spans.find((s) => s.name === 'extra-test');
    expect(span!.attributes['my.attr']).toBe('hello');
    expect(span!.attributes['my.number']).toBe(99);
  });
});

// ---------------------------------------------------------------------------
// _finalizePromptCapture helper
// ---------------------------------------------------------------------------

describe('_finalizePromptCapture', () => {
  it('should capture PromptContext variables', async () => {
    const tracer = provider.getTracer('test');
    await tracer.startActiveSpan('finalize-prompt', async (span) => {
      PromptContext.set('Hello {{name}}', { name: 'world' });
      _finalizePromptCapture(span, true, false);
      PromptContext.clear();
      span.end();
    });

    const spans = exporter.getFinishedSpans();
    const span = spans.find((s) => s.name === 'finalize-prompt');
    const vars = span!.attributes['llm.prompt_template_variables'];
    expect(vars).toBeDefined();
    expect(JSON.parse(vars as string)).toEqual({ name: 'world' });
  });

  it('should capture UserPromptContext variables', async () => {
    const tracer = provider.getTracer('test');
    await tracer.startActiveSpan('finalize-user', async (span) => {
      UserPromptContext.set('Q: {{q}}', { q: 'test' });
      _finalizePromptCapture(span, false, true);
      UserPromptContext.clear();
      span.end();
    });

    const spans = exporter.getFinishedSpans();
    const span = spans.find((s) => s.name === 'finalize-user');
    const vars = span!.attributes['llm.user_prompt_template_variables'];
    expect(vars).toBeDefined();
    expect(JSON.parse(vars as string)).toEqual({ q: 'test' });
  });

  it('should not set attributes when isPromptTemplateObj is false', async () => {
    const tracer = provider.getTracer('test');
    await tracer.startActiveSpan('no-finalize', async (span) => {
      PromptContext.set('Hello {{name}}', { name: 'world' });
      _finalizePromptCapture(span, false, false);
      PromptContext.clear();
      span.end();
    });

    const spans = exporter.getFinishedSpans();
    const span = spans.find((s) => s.name === 'no-finalize');
    expect(span!.attributes['llm.prompt_template_variables']).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Context keys
// ---------------------------------------------------------------------------

describe('context keys', () => {
  it('should export all context keys', () => {
    expect(PROMPT_VARIABLES_KEY).toBeDefined();
    expect(PROMPT_TEMPLATE_KEY).toBeDefined();
    expect(PROMPT_VERSION_KEY).toBeDefined();
    expect(USER_PROMPT_TEMPLATE_KEY).toBeDefined();
    expect(USER_PROMPT_VARIABLES_KEY).toBeDefined();
  });
});
