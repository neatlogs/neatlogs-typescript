/**
 * Tests that session identity (`neatlogs.session.id`) is stamped on the trace
 * ROOT span only, via trace({ sessionId }) and span({ sessionId }), and that
 * nested child spans do not carry it.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { performance } from 'node:perf_hooks';
import {
  INVALID_SPAN_CONTEXT,
  ROOT_CONTEXT,
  context as otelContext,
  trace as otelTrace,
} from '@opentelemetry/api';
import { Resource } from '@opentelemetry/resources';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import {
  SimpleSpanProcessor,
  InMemorySpanExporter,
} from '@opentelemetry/sdk-trace-base';

import {
  PROMPT_TEMPLATE_KEY,
  setTraceOutput,
  trace,
  _setSessionConfig,
} from '../../src/core/context.js';
import { span } from '../../src/decorators/orchestration.js';
import {
  MAX_SESSION_NAME_CODE_POINTS,
  PARENT_SESSION_ID_KEY,
  SESSION_ENTRY_POINT_KEY,
  SESSION_FEATURE_NAME_KEY,
  SESSION_ID_KEY,
  SESSION_NAME_KEY,
  applySessionAttributes,
  sanitizeSessionName,
} from '../../src/core/session.js';
import { END_USER_ID_KEY, END_USER_METADATA_KEY } from '../../src/core/end-user.js';
import {
  identify,
  currentSessionId,
  currentSessionName,
  currentParentSessionId,
  currentSessionFeatureName,
  currentSessionEntryPoint,
  currentEndUserId,
  currentEndUserMetadata,
} from '../../src/core/identity.js';
import { getProviderTracer } from '../../src/core/auto-root.js';
import { wrapOpenAI } from '../../src/openai.js';
import {
  _setNeatlogsProvider,
  getNeatlogsActiveContext,
  getNeatlogsRootSpan,
  withNeatlogsRemoteParent,
  withNeatlogsSpan,
} from '../../src/core/provider.js';
import { _clearMaskRegistry } from '../../src/core/mask.js';
import { FilteringExporter } from '../../src/core/filtering-exporter.js';
import {
  CompletionMarkerSpanProcessor,
  NeatlogsSpanProcessor,
} from '../../src/core/span-processor.js';
import type { MaskFunction } from '../../src/types.js';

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
});

describe('session identity', () => {
  it('stamps neatlogs.session.id on a trace() root', async () => {
    await trace({ name: 'chat_turn', sessionId: 'chat_123' }, async () => 'ok');

    const spans = exporter.getFinishedSpans();
    const root = spans.find((s) => s.name === 'chat_turn');
    expect(root?.attributes[SESSION_ID_KEY]).toBe('chat_123');
  });

  it('does not stamp session on a nested child span', async () => {
    await trace({ name: 'outer', sessionId: 'chat_123' }, async () => {
      await trace({ name: 'inner' }, async () => 'deep');
    });

    const spans = exporter.getFinishedSpans();
    const outer = spans.find((s) => s.name === 'outer');
    const inner = spans.find((s) => s.name === 'inner');
    expect(outer?.attributes[SESSION_ID_KEY]).toBe('chat_123');
    expect(inner?.attributes[SESSION_ID_KEY]).toBeUndefined();
  });

  it('stamps trimmed session lineage and origin fields on a trace() root', async () => {
    await trace(
      {
        name: 'delegated_turn',
        sessionId: 'child_123',
        parentSessionId: '  parent_456  ',
        sessionFeatureName: '  copilot  ',
        sessionEntryPoint: '  api  ',
      },
      async () => 'ok',
    );

    const root = exporter.getFinishedSpans().find((s) => s.name === 'delegated_turn');
    expect(root?.attributes[SESSION_ID_KEY]).toBe('child_123');
    expect(root?.attributes[PARENT_SESSION_ID_KEY]).toBe('parent_456');
    expect(root?.attributes[SESSION_FEATURE_NAME_KEY]).toBe('copilot');
    expect(root?.attributes[SESSION_ENTRY_POINT_KEY]).toBe('api');
  });

  it('ignores empty values and a parent equal to the current session', async () => {
    await trace(
      {
        name: 'self_parented_turn',
        sessionId: 'same_123',
        parentSessionId: '  same_123  ',
        sessionFeatureName: '   ',
        sessionEntryPoint: '',
      },
      async () => 'ok',
    );

    const root = exporter.getFinishedSpans().find((s) => s.name === 'self_parented_turn');
    expect(root?.attributes[PARENT_SESSION_ID_KEY]).toBeUndefined();
    expect(root?.attributes[SESSION_FEATURE_NAME_KEY]).toBeUndefined();
    expect(root?.attributes[SESSION_ENTRY_POINT_KEY]).toBeUndefined();
  });

  it('ignores malformed optional values without breaking the trace', async () => {
    await expect(
      trace(
        {
          name: 'malformed_session_context',
          sessionId: 'session_123',
          parentSessionId: 42,
          sessionFeatureName: {},
          sessionEntryPoint: false,
        } as any,
        async () => 'ok',
      ),
    ).resolves.toBe('ok');

    const root = exporter.getFinishedSpans().find((s) => s.name === 'malformed_session_context');
    expect(root?.attributes[PARENT_SESSION_ID_KEY]).toBeUndefined();
    expect(root?.attributes[SESSION_FEATURE_NAME_KEY]).toBeUndefined();
    expect(root?.attributes[SESSION_ENTRY_POINT_KEY]).toBeUndefined();
  });

  it('stamps explicit session fields via the span() decorator on a WORKFLOW root', async () => {
    const handleTurn = span(
      {
        kind: 'WORKFLOW',
        name: 'handleTurn',
        sessionId: 'chat_123',
        parentSessionId: 'parent_123',
        sessionFeatureName: 'copilot',
        sessionEntryPoint: 'api',
      },
      () => 42,
    );

    handleTurn();

    const spans = exporter.getFinishedSpans();
    const root = spans.find((s) => s.name === 'handleTurn');
    expect(root?.attributes[SESSION_ID_KEY]).toBe('chat_123');
    expect(root?.attributes[PARENT_SESSION_ID_KEY]).toBe('parent_123');
    expect(root?.attributes[SESSION_FEATURE_NAME_KEY]).toBe('copilot');
    expect(root?.attributes[SESSION_ENTRY_POINT_KEY]).toBe('api');
  });

  it('ignores explicit session fields on a nested span() child', async () => {
    const child = span(
      {
        kind: 'TOOL',
        name: 'nestedTool',
        sessionId: 'child_session',
        parentSessionId: 'child_parent',
        sessionFeatureName: 'child_feature',
        sessionEntryPoint: 'child_entry',
      },
      () => 42,
    );

    await trace({ name: 'outer', sessionId: 'root_session' }, async () => child());

    const nested = exporter.getFinishedSpans().find((s) => s.name === 'nestedTool');
    expect(nested?.attributes[SESSION_ID_KEY]).toBeUndefined();
    expect(nested?.attributes[PARENT_SESSION_ID_KEY]).toBeUndefined();
    expect(nested?.attributes[SESSION_FEATURE_NAME_KEY]).toBeUndefined();
    expect(nested?.attributes[SESSION_ENTRY_POINT_KEY]).toBeUndefined();
  });
});

describe('identify() request-scoped identity', () => {
  it('stamps session + end-user from identify() onto a trace() root', async () => {
    await identify(
      { sessionId: 'chat_123', endUserId: 'user_456', endUserMetadata: { plan: 'pro' } },
      async () => {
        await trace({ name: 'chat_turn' }, async () => 'ok');
      },
    );

    const root = exporter.getFinishedSpans().find((s) => s.name === 'chat_turn');
    expect(root?.attributes[SESSION_ID_KEY]).toBe('chat_123');
    expect(root?.attributes[END_USER_ID_KEY]).toBe('user_456');
    expect(root?.attributes[END_USER_METADATA_KEY]).toBe(JSON.stringify({ plan: 'pro' }));
  });

  it('stamps request-scoped session lineage and origin fields from identify()', async () => {
    await identify(
      {
        sessionId: 'child_ctx',
        parentSessionId: ' parent_ctx ',
        sessionFeatureName: ' assistant ',
        sessionEntryPoint: ' web ',
      },
      async () => {
        expect(currentParentSessionId()).toBe(' parent_ctx ');
        expect(currentSessionFeatureName()).toBe(' assistant ');
        expect(currentSessionEntryPoint()).toBe(' web ');
        await trace({ name: 'context_turn' }, async () => 'ok');
      },
    );

    const root = exporter.getFinishedSpans().find((s) => s.name === 'context_turn');
    expect(root?.attributes[PARENT_SESSION_ID_KEY]).toBe('parent_ctx');
    expect(root?.attributes[SESSION_FEATURE_NAME_KEY]).toBe('assistant');
    expect(root?.attributes[SESSION_ENTRY_POINT_KEY]).toBe('web');
  });

  it('stamps identity from identify() onto a span() decorator root', async () => {
    await identify({ sessionId: 'sess_dec', endUserId: 'eu_dec' }, async () => {
      const handle = span({ kind: 'WORKFLOW', name: 'handleTurn' }, () => 42);
      handle();
    });

    const root = exporter.getFinishedSpans().find((s) => s.name === 'handleTurn');
    expect(root?.attributes[SESSION_ID_KEY]).toBe('sess_dec');
    expect(root?.attributes[END_USER_ID_KEY]).toBe('eu_dec');
  });

  it('per-call arg wins over identify() context (per field)', async () => {
    await identify({
      sessionId: 'ctx_sess',
      parentSessionId: 'ctx_parent',
      sessionFeatureName: 'ctx_feature',
      sessionEntryPoint: 'ctx_entry',
      endUserId: 'ctx_eu',
    }, async () => {
      await trace(
        {
          name: 'chat_turn',
          sessionId: 'call_sess',
          parentSessionId: 'call_parent',
          sessionFeatureName: 'call_feature',
          sessionEntryPoint: 'call_entry',
          endUserId: 'call_eu',
        },
        async () => 'ok',
      );
    });

    const root = exporter.getFinishedSpans().find((s) => s.name === 'chat_turn');
    expect(root?.attributes[SESSION_ID_KEY]).toBe('call_sess');
    expect(root?.attributes[PARENT_SESSION_ID_KEY]).toBe('call_parent');
    expect(root?.attributes[SESSION_FEATURE_NAME_KEY]).toBe('call_feature');
    expect(root?.attributes[SESSION_ENTRY_POINT_KEY]).toBe('call_entry');
    expect(root?.attributes[END_USER_ID_KEY]).toBe('call_eu');
  });

  it('does not stamp identify() identity on a nested child span', async () => {
    await identify({
      sessionId: 'chat_123',
      parentSessionId: 'parent_123',
      sessionFeatureName: 'chat',
      sessionEntryPoint: 'web',
      endUserId: 'user_456',
    }, async () => {
      await trace({ name: 'outer' }, async () => {
        await trace({ name: 'inner' }, async () => 'deep');
      });
    });

    const spans = exporter.getFinishedSpans();
    const outer = spans.find((s) => s.name === 'outer');
    const inner = spans.find((s) => s.name === 'inner');
    expect(outer?.attributes[SESSION_ID_KEY]).toBe('chat_123');
    expect(outer?.attributes[PARENT_SESSION_ID_KEY]).toBe('parent_123');
    expect(outer?.attributes[SESSION_FEATURE_NAME_KEY]).toBe('chat');
    expect(outer?.attributes[SESSION_ENTRY_POINT_KEY]).toBe('web');
    expect(outer?.attributes[END_USER_ID_KEY]).toBe('user_456');
    expect(inner?.attributes[SESSION_ID_KEY]).toBeUndefined();
    expect(inner?.attributes[PARENT_SESSION_ID_KEY]).toBeUndefined();
    expect(inner?.attributes[SESSION_FEATURE_NAME_KEY]).toBeUndefined();
    expect(inner?.attributes[SESSION_ENTRY_POINT_KEY]).toBeUndefined();
    expect(inner?.attributes[END_USER_ID_KEY]).toBeUndefined();
  });

  it('nested identify() merges fields without clobbering the others', async () => {
    let seen: { s?: string; e?: string } = {};
    await identify({ sessionId: 'outer_sess', endUserId: 'outer_eu' }, async () => {
      await identify({ endUserId: 'inner_eu' }, async () => {
        seen = { s: currentSessionId(), e: currentEndUserId() };
      });
    });
    expect(seen.s).toBe('outer_sess'); // preserved from outer
    expect(seen.e).toBe('inner_eu'); // overridden by inner
  });

  it('restores the previous identity after identify() returns', async () => {
    expect(currentSessionId()).toBeUndefined();
    await identify({ sessionId: 's', endUserId: 'e', endUserMetadata: { a: 1 } }, async () => {
      expect(currentSessionId()).toBe('s');
      expect(currentEndUserId()).toBe('e');
      expect(currentEndUserMetadata()).toEqual({ a: 1 });
    });
    expect(currentSessionId()).toBeUndefined();
    expect(currentEndUserId()).toBeUndefined();
    expect(currentEndUserMetadata()).toBeUndefined();
  });

  it('identify() returns the callback result (sync and async)', async () => {
    expect(identify({ sessionId: 's' }, () => 7)).toBe(7);
    await expect(identify({ sessionId: 's' }, async () => 'v')).resolves.toBe('v');
  });
});

describe('init() no longer carries session identity', () => {
  it('trace() ignores any leftover sessionId on the session config', async () => {
    // init() no longer writes sessionId into the session config, and trace()
    // no longer reads it. Even if something set it, it must not leak onto spans.
    _setSessionConfig({ sessionId: 'should_be_ignored' });
    await trace({ name: 'no_session' }, async () => 'ok');

    const root = exporter.getFinishedSpans().find((s) => s.name === 'no_session');
    expect(root?.attributes[SESSION_ID_KEY]).toBeUndefined();
  });

  it('InitOptions has no session/end-user fields (type-level)', () => {
    // @ts-expect-error sessionId removed from InitOptions
    const a: import('../../src/types.js').InitOptions = { sessionId: 'x' };
    // @ts-expect-error endUserId removed from InitOptions
    const b: import('../../src/types.js').InitOptions = { endUserId: 'x' };
    // @ts-expect-error autoSession removed from InitOptions
    const c: import('../../src/types.js').InitOptions = { autoSession: true };
    // @ts-expect-error sessionName is per-request, not on InitOptions
    const d: import('../../src/types.js').InitOptions = { sessionName: 'x' };
    void a; void b; void c; void d;
  });
});

describe('sessionName identity, reset rules, and sanitization', () => {
  function hasLoneSurrogate(value: string): boolean {
    for (let i = 0; i < value.length; i += 1) {
      const code = value.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
        if (next < 0xdc00 || next > 0xdfff) return true;
        i += 1;
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        return true;
      }
    }
    return false;
  }

  it('stamps neatlogs.session.name on trace({ sessionId, sessionName }) root without leaking raw option', async () => {
    await trace(
      { name: 'chat_turn', sessionId: 'chat_123', sessionName: '  Billing\tTriage  ' },
      async () => {
        await trace({ name: 'child_step', sessionName: 'Child Override' }, async () => 'inner');
      },
    );

    const spans = exporter.getFinishedSpans();
    const root = spans.find((s) => s.name === 'chat_turn');
    const child = spans.find((s) => s.name === 'child_step');
    expect(root?.attributes[SESSION_ID_KEY]).toBe('chat_123');
    expect(root?.attributes[SESSION_NAME_KEY]).toBe('Billing Triage');
    expect(root?.attributes['sessionName']).toBeUndefined();
    expect(child?.attributes[SESSION_NAME_KEY]).toBeUndefined();
    expect(child?.attributes['sessionName']).toBeUndefined();
  });

  it('stamps neatlogs.session.name on a root trace() even when sessionId is omitted', async () => {
    await trace({ name: 'single_turn', sessionName: 'Quick Question' }, async () => 'ok');

    const root = exporter.getFinishedSpans().find((s) => s.name === 'single_turn');
    expect(root?.attributes[SESSION_ID_KEY]).toBeUndefined();
    expect(root?.attributes[SESSION_NAME_KEY]).toBe('Quick Question');
  });

  it('stamps neatlogs.session.name on span({ sessionId, sessionName }) WORKFLOW root and skips nested child span()', async () => {
    const childTool = span(
      {
        kind: 'TOOL',
        name: 'lookupOrder',
        sessionId: 'child_sess',
        sessionName: 'Should Be Ignored',
      },
      () => 'order-1',
    );
    const workflow = span(
      {
        kind: 'WORKFLOW',
        name: 'handleSupport',
        sessionId: 'sess_support',
        sessionName: 'Order Refund Chat',
      },
      () => childTool(),
    );

    expect(workflow()).toBe('order-1');

    const spans = exporter.getFinishedSpans();
    const root = spans.find((s) => s.name === 'handleSupport');
    const child = spans.find((s) => s.name === 'lookupOrder');
    expect(root?.attributes[SESSION_ID_KEY]).toBe('sess_support');
    expect(root?.attributes[SESSION_NAME_KEY]).toBe('Order Refund Chat');
    expect(child?.attributes[SESSION_ID_KEY]).toBeUndefined();
    expect(child?.attributes[SESSION_NAME_KEY]).toBeUndefined();
  });

  it('stamps neatlogs.session.name onto auto-root only for standalone non-root trace()/span()', async () => {
    await trace(
      { name: 'standalone_trace_tool', kind: 'TOOL', sessionId: 's_tool_1', sessionName: 'Tool Session' },
      async () => 'done',
    );

    const standaloneSpanTool = span(
      { kind: 'TOOL', name: 'standalone_span_tool', sessionId: 's_tool_2', sessionName: 'Decorator Tool Session' },
      () => 'ok',
    );
    standaloneSpanTool();

    const spans = exporter.getFinishedSpans();
    const traceTool = spans.find((s) => s.name === 'standalone_trace_tool');
    const traceAutoRoot = spans.find((s) => s.spanContext().spanId === traceTool?.parentSpanId);
    expect(traceAutoRoot?.attributes['neatlogs.auto_root']).toBe(true);
    expect(traceAutoRoot?.attributes[SESSION_ID_KEY]).toBe('s_tool_1');
    expect(traceAutoRoot?.attributes[SESSION_NAME_KEY]).toBe('Tool Session');
    expect(traceTool?.attributes[SESSION_NAME_KEY]).toBeUndefined();

    const decTool = spans.find((s) => s.name === 'standalone_span_tool');
    const decAutoRoot = spans.find((s) => s.spanContext().spanId === decTool?.parentSpanId);
    expect(decAutoRoot?.attributes['neatlogs.auto_root']).toBe(true);
    expect(decAutoRoot?.attributes[SESSION_ID_KEY]).toBe('s_tool_2');
    expect(decAutoRoot?.attributes[SESSION_NAME_KEY]).toBe('Decorator Tool Session');
    expect(decTool?.attributes[SESSION_NAME_KEY]).toBeUndefined();
  });

  it('stamps identify({ sessionId, sessionName }) onto auto-root wrapOpenAI() root spans only', async () => {
    const fakeResponse = {
      id: 'chatcmpl-1',
      model: 'gpt-4o',
      choices: [{ message: { role: 'assistant', content: 'Hi!' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
    };
    const wrapped = wrapOpenAI({
      chat: {
        completions: {
          create: async () => fakeResponse,
        },
      },
    } as any);

    await identify(
      { sessionId: 'wrap_sess', sessionName: 'Wrapped OpenAI Chat' },
      async () => {
        // Bare wrapOpenAI() call: LLM span IS the trace root.
        await wrapped.chat.completions.create({
          model: 'gpt-4o',
          messages: [{ role: 'user', content: 'Hello' }],
        });

        // Standalone non-root provider span: auto-root WORKFLOW gets sessionName, child TOOL does not.
        const providerSpan = getProviderTracer('neatlogs.test').startSpan('provider.tool', {
          attributes: { 'neatlogs.span.kind': 'TOOL' },
        });
        providerSpan.end();

        // Nested wrapOpenAI() inside trace(): root trace gets sessionName, child LLM span does not.
        await trace({ name: 'outer_with_wrap' }, async () => {
          await wrapped.chat.completions.create({
            model: 'gpt-4o',
            messages: [{ role: 'user', content: 'Nested' }],
          });
        });
      },
    );

    const spans = exporter.getFinishedSpans();
    const llmSpans = spans.filter((s) => s.attributes['neatlogs.span.kind'] === 'LLM');
    const bareLlm = llmSpans.find((s) => !s.parentSpanId);
    const nestedLlm = llmSpans.find((s) => Boolean(s.parentSpanId));
    expect(bareLlm?.attributes[SESSION_ID_KEY]).toBe('wrap_sess');
    expect(bareLlm?.attributes[SESSION_NAME_KEY]).toBe('Wrapped OpenAI Chat');
    expect(nestedLlm?.attributes[SESSION_ID_KEY]).toBeUndefined();
    expect(nestedLlm?.attributes[SESSION_NAME_KEY]).toBeUndefined();

    const outerTrace = spans.find((s) => s.name === 'outer_with_wrap');
    expect(outerTrace?.attributes[SESSION_NAME_KEY]).toBe('Wrapped OpenAI Chat');

    const providerTool = spans.find((s) => s.name === 'provider.tool');
    const providerAutoRoot = spans.find((s) => s.spanContext().spanId === providerTool?.parentSpanId);
    expect(providerAutoRoot?.attributes['neatlogs.auto_root']).toBe(true);
    expect(providerAutoRoot?.attributes[SESSION_ID_KEY]).toBe('wrap_sess');
    expect(providerAutoRoot?.attributes[SESSION_NAME_KEY]).toBe('Wrapped OpenAI Chat');
    expect(providerTool?.attributes[SESSION_NAME_KEY]).toBeUndefined();
  });

  it('does not stamp root session attributes or auto-root on delayed provider calls after enclosing trace() ends', async () => {
    const fakeResponse = {
      id: 'chatcmpl-delayed',
      model: 'gpt-4o',
      choices: [{ message: { role: 'assistant', content: 'Late!' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    };
    const wrapped = wrapOpenAI({
      chat: {
        completions: {
          create: async () => fakeResponse,
        },
      },
    } as any);

    await identify(
      { sessionId: 'delayed_sess', sessionName: 'Delayed Session Title' },
      async () => {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let delayedWork!: Promise<void>;

        await trace({ name: 'enclosing_trace' }, async () => {
          // Schedule async work bound to enclosing_trace's ALS context; it runs
          // only after enclosing_trace has ended.
          delayedWork = gate.then(async () => {
            await wrapped.chat.completions.create({
              model: 'gpt-4o',
              messages: [{ role: 'user', content: 'After parent ended' }],
            });
            const toolSpan = getProviderTracer('neatlogs.test').startSpan('delayed.provider.tool', {
              attributes: { 'neatlogs.span.kind': 'TOOL' },
            });
            toolSpan.end();
          });
        });

        // enclosing_trace is now ended; trigger the delayed provider calls.
        release();
        await delayedWork;
      },
    );

    const spans = exporter.getFinishedSpans();
    const enclosing = spans.find((s) => s.name === 'enclosing_trace');
    const delayedLlm = spans.find((s) => s.attributes['neatlogs.span.kind'] === 'LLM');
    const delayedTool = spans.find((s) => s.name === 'delayed.provider.tool');

    expect(enclosing?.attributes[SESSION_ID_KEY]).toBe('delayed_sess');
    expect(enclosing?.attributes[SESSION_NAME_KEY]).toBe('Delayed Session Title');

    expect(spans.some((s) => s.attributes['neatlogs.auto_root'])).toBe(false);

    expect(delayedLlm?.parentSpanId).toBe(enclosing?.spanContext().spanId);
    expect(delayedLlm?.spanContext().traceId).toBe(enclosing?.spanContext().traceId);
    expect(delayedLlm?.attributes['neatlogs.auto_root']).toBeUndefined();
    expect(delayedLlm?.attributes[SESSION_ID_KEY]).toBeUndefined();
    expect(delayedLlm?.attributes[SESSION_NAME_KEY]).toBeUndefined();

    expect(delayedTool?.parentSpanId).toBe(enclosing?.spanContext().spanId);
    expect(delayedTool?.spanContext().traceId).toBe(enclosing?.spanContext().traceId);
    expect(delayedTool?.attributes['neatlogs.auto_root']).toBeUndefined();
    expect(delayedTool?.attributes[SESSION_ID_KEY]).toBeUndefined();
    expect(delayedTool?.attributes[SESSION_NAME_KEY]).toBeUndefined();
  });

  it('does not inherit store sessionName when per-call sessionId overrides identify() sessionId', async () => {
    await identify(
      { sessionId: 'sess_parent', sessionName: 'Parent Title' },
      async () => {
        await trace({ name: 'trace_other_sess', sessionId: 'sess_other' }, async () => 'ok');
        await trace({ name: 'trace_same_sess', sessionId: 'sess_parent' }, async () => 'ok');
        await trace(
          { name: 'trace_other_named', sessionId: 'sess_other', sessionName: 'Other Title' },
          async () => 'ok',
        );
        await trace(
          { name: 'trace_tool_other_sess', kind: 'TOOL', sessionId: 'sess_other' },
          async () => 'ok',
        );

        const spanOther = span(
          { kind: 'WORKFLOW', name: 'span_other_sess', sessionId: 'sess_other' },
          () => 'ok',
        );
        const spanSame = span(
          { kind: 'WORKFLOW', name: 'span_same_sess', sessionId: 'sess_parent' },
          () => 'ok',
        );
        const spanToolOther = span(
          { kind: 'TOOL', name: 'span_tool_other_sess', sessionId: 'sess_other' },
          () => 'ok',
        );
        spanOther();
        spanSame();
        spanToolOther();
      },
    );

    const spans = exporter.getFinishedSpans();

    const traceOther = spans.find((s) => s.name === 'trace_other_sess');
    expect(traceOther?.attributes[SESSION_ID_KEY]).toBe('sess_other');
    expect(traceOther?.attributes[SESSION_NAME_KEY]).toBeUndefined();

    const traceSame = spans.find((s) => s.name === 'trace_same_sess');
    expect(traceSame?.attributes[SESSION_ID_KEY]).toBe('sess_parent');
    expect(traceSame?.attributes[SESSION_NAME_KEY]).toBe('Parent Title');

    const traceOtherNamed = spans.find((s) => s.name === 'trace_other_named');
    expect(traceOtherNamed?.attributes[SESSION_ID_KEY]).toBe('sess_other');
    expect(traceOtherNamed?.attributes[SESSION_NAME_KEY]).toBe('Other Title');

    const traceToolOther = spans.find((s) => s.name === 'trace_tool_other_sess');
    const traceToolAutoRoot = spans.find(
      (s) => s.spanContext().spanId === traceToolOther?.parentSpanId,
    );
    expect(traceToolAutoRoot?.attributes['neatlogs.auto_root']).toBe(true);
    expect(traceToolAutoRoot?.attributes[SESSION_ID_KEY]).toBe('sess_other');
    expect(traceToolAutoRoot?.attributes[SESSION_NAME_KEY]).toBeUndefined();

    const spanOther = spans.find((s) => s.name === 'span_other_sess');
    expect(spanOther?.attributes[SESSION_ID_KEY]).toBe('sess_other');
    expect(spanOther?.attributes[SESSION_NAME_KEY]).toBeUndefined();

    const spanSame = spans.find((s) => s.name === 'span_same_sess');
    expect(spanSame?.attributes[SESSION_ID_KEY]).toBe('sess_parent');
    expect(spanSame?.attributes[SESSION_NAME_KEY]).toBe('Parent Title');

    const spanToolOther = spans.find((s) => s.name === 'span_tool_other_sess');
    const spanToolAutoRoot = spans.find(
      (s) => s.spanContext().spanId === spanToolOther?.parentSpanId,
    );
    expect(spanToolAutoRoot?.attributes['neatlogs.auto_root']).toBe(true);
    expect(spanToolAutoRoot?.attributes[SESSION_ID_KEY]).toBe('sess_other');
    expect(spanToolAutoRoot?.attributes[SESSION_NAME_KEY]).toBeUndefined();
  });

  it('explicit per-call sessionName wins over identify() context in trace() and span()', async () => {
    await identify({ sessionId: 'ctx_s', sessionName: 'Context Title' }, async () => {
      await trace({ name: 'trace_override', sessionName: 'Trace Override' }, async () => 'ok');
      const run = span(
        { kind: 'WORKFLOW', name: 'span_override', sessionName: 'Span Override' },
        () => 'ok',
      );
      run();
    });

    const spans = exporter.getFinishedSpans();
    expect(spans.find((s) => s.name === 'trace_override')?.attributes[SESSION_NAME_KEY]).toBe('Trace Override');
    expect(spans.find((s) => s.name === 'span_override')?.attributes[SESSION_NAME_KEY]).toBe('Span Override');
  });

  it('clears inherited sessionName when nested identify() switches to a new sessionId without sessionName', async () => {
    expect(currentSessionName()).toBeUndefined();

    await identify({ sessionId: 'parent_sess', sessionName: 'Parent Title' }, async () => {
      expect(currentSessionName()).toBe('Parent Title');

      await identify({ sessionId: 'child_sess' }, async () => {
        expect(currentSessionId()).toBe('child_sess');
        expect(currentSessionName()).toBeUndefined();
        await trace({ name: 'child_session_turn' }, async () => 'ok');
      });

      // Outer sessionName is restored after nested identify() finishes.
      expect(currentSessionId()).toBe('parent_sess');
      expect(currentSessionName()).toBe('Parent Title');
      await trace({ name: 'parent_session_turn' }, async () => 'ok');
    });

    expect(currentSessionName()).toBeUndefined();

    const spans = exporter.getFinishedSpans();
    const childTurn = spans.find((s) => s.name === 'child_session_turn');
    const parentTurn = spans.find((s) => s.name === 'parent_session_turn');
    expect(childTurn?.attributes[SESSION_ID_KEY]).toBe('child_sess');
    expect(childTurn?.attributes[SESSION_NAME_KEY]).toBeUndefined();
    expect(parentTurn?.attributes[SESSION_ID_KEY]).toBe('parent_sess');
    expect(parentTurn?.attributes[SESSION_NAME_KEY]).toBe('Parent Title');
  });

  it('preserves sessionName when nested identify() omits sessionId or keeps the same sessionId', async () => {
    await identify({ sessionId: 'sess_1', sessionName: 'Persistent Title', endUserId: 'u1' }, async () => {
      await identify({ endUserId: 'u2' }, async () => {
        expect(currentSessionId()).toBe('sess_1');
        expect(currentSessionName()).toBe('Persistent Title');
        expect(currentEndUserId()).toBe('u2');
        await trace({ name: 'end_user_nested' }, async () => 'ok');
      });

      await identify({ sessionId: 'sess_1', endUserId: 'u3' }, async () => {
        expect(currentSessionName()).toBe('Persistent Title');
        await trace({ name: 'same_session_nested' }, async () => 'ok');
      });

      await identify({ sessionId: 'sess_2', sessionName: 'Explicit Child Title' }, async () => {
        expect(currentSessionName()).toBe('Explicit Child Title');
        await trace({ name: 'explicit_child_nested' }, async () => 'ok');
      });
    });

    const spans = exporter.getFinishedSpans();
    expect(spans.find((s) => s.name === 'end_user_nested')?.attributes[SESSION_NAME_KEY]).toBe('Persistent Title');
    expect(spans.find((s) => s.name === 'same_session_nested')?.attributes[SESSION_NAME_KEY]).toBe('Persistent Title');
    expect(spans.find((s) => s.name === 'explicit_child_nested')?.attributes[SESSION_NAME_KEY]).toBe('Explicit Child Title');
  });

  it('normalizes trimmed and whitespace-only sessionId in nested identify() without clobbering outer identity', async () => {
    await identify({ sessionId: '  sess_1  ', sessionName: 'Persistent Title' }, async () => {
      expect(currentSessionId()).toBe('sess_1');
      expect(currentSessionName()).toBe('Persistent Title');

      await identify({ sessionId: '  sess_1  ' }, async () => {
        expect(currentSessionId()).toBe('sess_1');
        expect(currentSessionName()).toBe('Persistent Title');
        await trace({ name: 'nested_trimmed_same' }, async () => 'ok');
      });

      await identify({ sessionId: '   ' }, async () => {
        expect(currentSessionId()).toBe('sess_1');
        expect(currentSessionName()).toBe('Persistent Title');
        await trace({ name: 'nested_whitespace_session' }, async () => 'ok');
      });

      await identify({ sessionId: '' }, async () => {
        expect(currentSessionId()).toBe('sess_1');
        expect(currentSessionName()).toBe('Persistent Title');
        await trace({ name: 'nested_empty_session' }, async () => 'ok');
      });

      await identify({ sessionId: '  sess_2  ' }, async () => {
        expect(currentSessionId()).toBe('sess_2');
        expect(currentSessionName()).toBeUndefined();
        await trace({ name: 'nested_trimmed_new' }, async () => 'ok');
      });
    });

    const spans = exporter.getFinishedSpans();
    for (const name of ['nested_trimmed_same', 'nested_whitespace_session', 'nested_empty_session']) {
      const s = spans.find((item) => item.name === name);
      expect(s?.attributes[SESSION_ID_KEY]).toBe('sess_1');
      expect(s?.attributes[SESSION_NAME_KEY]).toBe('Persistent Title');
    }

    const switched = spans.find((item) => item.name === 'nested_trimmed_new');
    expect(switched?.attributes[SESSION_ID_KEY]).toBe('sess_2');
    expect(switched?.attributes[SESSION_NAME_KEY]).toBeUndefined();
  });

  it('preserves finite numeric sessionId compatibility for untyped JS callers across trace(), span(), and identify()', async () => {
    await trace(
      { name: 'numeric_trace', sessionId: 12345 as any, sessionName: 'Numeric Trace' },
      async () => 'ok',
    );
    await trace(
      { name: 'nonfinite_trace', sessionId: Number.NaN as any, sessionName: 'NonFinite Trace' },
      async () => 'ok',
    );

    const numericWorkflow = span(
      { kind: 'WORKFLOW', name: 'numeric_span', sessionId: 12345 as any },
      () => 'ok',
    );
    numericWorkflow();

    const zeroTool = span(
      { kind: 'TOOL', name: 'zero_tool_span', sessionId: 0 as any },
      () => 'ok',
    );
    zeroTool();

    await identify(
      { sessionId: 12345 as any, sessionName: 'Numeric Identify', endUserId: 67890 as any },
      async () => {
        expect(currentSessionId()).toBe('12345');
        expect(currentEndUserId()).toBe('67890');

        await identify({ sessionId: ' 12345 ' }, async () => {
          expect(currentSessionId()).toBe('12345');
          expect(currentSessionName()).toBe('Numeric Identify');
          await trace({ name: 'numeric_identify_same' }, async () => 'ok');
        });

        await identify({ sessionId: Number.POSITIVE_INFINITY as any }, async () => {
          expect(currentSessionId()).toBe('12345');
          expect(currentSessionName()).toBe('Numeric Identify');
        });

        await identify({ sessionId: 99999 as any }, async () => {
          expect(currentSessionId()).toBe('99999');
          expect(currentSessionName()).toBeUndefined();
          await trace({ name: 'numeric_identify_switched' }, async () => 'ok');
        });

        await trace({ name: 'numeric_per_call_same', sessionId: 12345 as any }, async () => 'ok');
        await trace({ name: 'numeric_per_call_other', sessionId: 54321 as any }, async () => 'ok');
      },
    );

    const spans = exporter.getFinishedSpans();
    expect(spans.find((s) => s.name === 'numeric_trace')?.attributes[SESSION_ID_KEY]).toBe('12345');
    expect(spans.find((s) => s.name === 'numeric_trace')?.attributes[SESSION_NAME_KEY]).toBe(
      'Numeric Trace',
    );
    expect(spans.find((s) => s.name === 'nonfinite_trace')?.attributes[SESSION_ID_KEY]).toBeUndefined();
    expect(spans.find((s) => s.name === 'numeric_span')?.attributes[SESSION_ID_KEY]).toBe('12345');

    const zeroChild = spans.find((s) => s.name === 'zero_tool_span');
    const zeroAutoRoot = spans.find((s) => s.spanContext().spanId === zeroChild?.parentSpanId);
    expect(zeroAutoRoot?.attributes['neatlogs.auto_root']).toBe(true);
    expect(zeroAutoRoot?.attributes[SESSION_ID_KEY]).toBe('0');

    const idSame = spans.find((s) => s.name === 'numeric_identify_same');
    expect(idSame?.attributes[SESSION_ID_KEY]).toBe('12345');
    expect(idSame?.attributes[SESSION_NAME_KEY]).toBe('Numeric Identify');
    expect(idSame?.attributes[END_USER_ID_KEY]).toBe('67890');

    const idSwitched = spans.find((s) => s.name === 'numeric_identify_switched');
    expect(idSwitched?.attributes[SESSION_ID_KEY]).toBe('99999');
    expect(idSwitched?.attributes[SESSION_NAME_KEY]).toBeUndefined();

    const perCallSame = spans.find((s) => s.name === 'numeric_per_call_same');
    expect(perCallSame?.attributes[SESSION_ID_KEY]).toBe('12345');
    expect(perCallSame?.attributes[SESSION_NAME_KEY]).toBe('Numeric Identify');

    const perCallOther = spans.find((s) => s.name === 'numeric_per_call_other');
    expect(perCallOther?.attributes[SESSION_ID_KEY]).toBe('54321');
    expect(perCallOther?.attributes[SESSION_NAME_KEY]).toBeUndefined();
  });

  it('strips ASCII controls, C1 controls, and Unicode Bidi controls and collapses whitespace', () => {
    const raw =
      '  \u0000\u0007Hello\u001f\t\n\r   \u007f\u0080\u0085\u009fWorld' +
      '\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069  \u00a0 !  ';
    expect(sanitizeSessionName(raw)).toBe('Hello World !');
  });

  it('omits empty, whitespace-only, control-only, lone-surrogate-only, and non-string values fail-open', async () => {
    const throwingObj = {
      toString() {
        throw new Error('should never be called');
      },
    };

    expect(sanitizeSessionName('')).toBeUndefined();
    expect(sanitizeSessionName('   \t\n\r  ')).toBeUndefined();
    expect(sanitizeSessionName('\x00\x07\x7f\x80\x9f\u202e\u2066\u061c')).toBeUndefined();
    expect(sanitizeSessionName('\uDC00\uD800')).toBeUndefined();
    expect(sanitizeSessionName(null)).toBeUndefined();
    expect(sanitizeSessionName(undefined)).toBeUndefined();
    expect(sanitizeSessionName(123)).toBeUndefined();
    expect(sanitizeSessionName(throwingObj)).toBeUndefined();

    await expect(
      trace({ name: 'whitespace_only', sessionId: 's_ws', sessionName: '   \t\n  ' }, async () => 'ok'),
    ).resolves.toBe('ok');
    await expect(
      trace({ name: 'malformed_name', sessionId: 's_bad', sessionName: throwingObj as any }, async () => 'ok'),
    ).resolves.toBe('ok');

    const spans = exporter.getFinishedSpans();
    expect(spans.find((s) => s.name === 'whitespace_only')?.attributes[SESSION_NAME_KEY]).toBeUndefined();
    expect(spans.find((s) => s.name === 'malformed_name')?.attributes[SESSION_NAME_KEY]).toBeUndefined();
  });

  it('bounds to 255 Unicode code points without splitting 4-byte emoji surrogate pairs', () => {
    const exactEmojis = '🚀'.repeat(MAX_SESSION_NAME_CODE_POINTS);
    const exactResult = sanitizeSessionName(exactEmojis)!;
    expect(Array.from(exactResult)).toHaveLength(255);
    expect(exactResult.length).toBe(510);
    expect(hasLoneSurrogate(exactResult)).toBe(false);

    const overEmojis = '🚀'.repeat(260);
    const overResult = sanitizeSessionName(overEmojis)!;
    expect(Array.from(overResult)).toHaveLength(255);
    expect(overResult).toBe(exactEmojis);
    expect(hasLoneSurrogate(overResult)).toBe(false);

    // Boundary where UTF-16 .slice(0, 255) would split the 255th code point (a 4-byte emoji).
    const boundary = `${'a'.repeat(254)}🚀extra`;
    const boundaryResult = sanitizeSessionName(boundary)!;
    expect(boundaryResult).toBe(`${'a'.repeat(254)}🚀`);
    expect(Array.from(boundaryResult)).toHaveLength(255);
    expect(boundaryResult.length).toBe(256);
    expect(hasLoneSurrogate(boundaryResult)).toBe(false);

    // Pre-existing lone surrogates are dropped cleanly.
    expect(sanitizeSessionName('hi\uD800there\uDC00!')).toBe('hithere!');

    // 1 MiB strings are bounded cleanly without lone surrogates.
    const oneMibAscii = sanitizeSessionName('a'.repeat(1_048_576))!;
    expect(Array.from(oneMibAscii)).toHaveLength(255);
    const oneMibEmoji = sanitizeSessionName(`a${'🚀'.repeat(524_288)}`)!;
    expect(Array.from(oneMibEmoji)).toHaveLength(255);
    expect(hasLoneSurrogate(oneMibEmoji)).toBe(false);
  });

  it('scrubs high-confidence secret tokens with [REDACTED] without false positives on normal titles', () => {
    const jwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.' +
      'eyJzdWIiOiIxMjM0NTY3ODkwIiwiZW1haWwiOiJ1c2VyQGV4YW1wbGUuY29tIiwicm9sZSI6ImFkbWluIiwib3JnIjoiYWNtZS1jb3JwIiwiZXhwIjoxOTk5OTk5OTk5LCJzY29wZSI6InJlYWQ6d3JpdGUifQ.' +
      'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8s9t0u1v2w3x4y5z6a7b8c9d0e1f2g3h4i5j6k7l8m9n0o1p2';
    expect(jwt.length).toBeGreaterThan(255);

    const cases: Array<[string, string]> = [
      ['Key sk-1234567890abcdef1234 leaked', 'Key [REDACTED] leaked'],
      ['Auth Bearer token_1234567890abcdef== here', 'Auth [REDACTED] here'],
      ['Auth bearer token_1234567890abcdef here', 'Auth [REDACTED] here'],
      [`Token ${jwt} end`, 'Token [REDACTED] end'],
      ['Debug -----BEGIN RSA PRIVATE KEY----- issue', 'Debug [REDACTED]'],
      [
        'PEM -----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0BAQEF\n-----END PRIVATE KEY----- done',
        'PEM [REDACTED] done',
      ],
      ['nli_1234567890abcdef', '[REDACTED]'],
      ['nlsa_1234567890abcdef', '[REDACTED]'],
      ['nloa_1234567890abcdef', '[REDACTED]'],
      ['nlor_1234567890abcdef', '[REDACTED]'],
      ['nldc_1234567890abcdef', '[REDACTED]'],
      ['nlpk_1234567890abcdef', '[REDACTED]'],
      ['nlac_1234567890abcdef', '[REDACTED]'],
      ['nlw_1234567890abcdef', '[REDACTED]'],
      ['AWS AKIAIOSFODNN7EXAMPLE key', 'AWS [REDACTED] key'],
      ['GH ghp_1234567890abcdef1234', 'GH [REDACTED]'],
      ['GH gho_1234567890abcdef1234', 'GH [REDACTED]'],
      ['GH ghu_1234567890abcdef1234', 'GH [REDACTED]'],
      ['GH ghs_1234567890abcdef1234', 'GH [REDACTED]'],
      ['GH ghr_1234567890abcdef1234', 'GH [REDACTED]'],
      // Control char injected into a secret prefix is stripped before scrubbing.
      ['Obfuscated sk-\u00001234567890abcdef1234 end', 'Obfuscated [REDACTED] end'],
      // Normal hyphenated titles must NOT false-positive on `sk-`.
      ['task-migration-2026-12-20', 'task-migration-2026-12-20'],
      ['risk-assessment-2026-quarter-4', 'risk-assessment-2026-quarter-4'],
    ];

    for (const [input, expected] of cases) {
      expect(sanitizeSessionName(input)).toBe(expected);
    }

    // Secret straddling the 255 code point boundary must not leak a raw prefix.
    const straddling = `${'a'.repeat(240)} sk-1234567890abcdef1234`;
    const scrubbed = sanitizeSessionName(straddling)!;
    expect(scrubbed).not.toContain('sk-1234');
    expect(scrubbed).toContain('[REDACTED]');
    expect(Array.from(scrubbed).length).toBeLessThanOrEqual(255);
  });

  it('redacts secrets preceded by 2000+ whitespace/control chars and unclosed PEM blocks without leaks', () => {
    const syntheticJwt =
      ['eyJ', 'hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'].join('') +
      '.' +
      ['eyJ', 'zdWIiOiIxMjM0NTY3ODkwIiwidGVuYW50IjoiYWNtZSJ9'].join('') +
      '.' +
      'sig_' +
      '9'.repeat(24);
    const syntheticApiKey = 'sk-' + 'proj-' + 'a'.repeat(24);
    const leadingPadding = '\n'.repeat(1000) + ' '.repeat(800) + '\u0000\u001f\u202e'.repeat(100);

    const paddedJwt = sanitizeSessionName(`${leadingPadding}${syntheticJwt}`);
    expect(paddedJwt).toBe('[REDACTED]');
    expect(paddedJwt).not.toContain('eyJ');

    const paddedApiKey = sanitizeSessionName(`${leadingPadding}${syntheticApiKey}`);
    expect(paddedApiKey).toBe('[REDACTED]');
    expect(paddedApiKey).not.toContain('sk-');

    const paddedBoth = sanitizeSessionName(`${leadingPadding}${syntheticJwt} ${syntheticApiKey}`);
    expect(paddedBoth).toBe('[REDACTED] [REDACTED]');
    expect(paddedBoth).not.toContain('eyJ');
    expect(paddedBoth).not.toContain('sk-');

    // Secret straddling the 65_536 raw-unit scan ceiling must still be completely redacted.
    const boundaryRawSecret = sanitizeSessionName(`${' '.repeat(65_530)}${syntheticApiKey}`);
    expect(boundaryRawSecret).toBe('[REDACTED]');

    // Secret straddling the 1024 cleaned-unit ceiling after a long JWT must still be redacted.
    const longJwt =
      'eyJ' + 'a'.repeat(400) + '.' + 'b'.repeat(400) + '.' + 'c'.repeat(50);
    const boundaryCleanedSecret = sanitizeSessionName(
      `${longJwt} ${'x'.repeat(165)} ${syntheticApiKey}`,
    )!;
    expect(boundaryCleanedSecret).toBe(`[REDACTED] ${'x'.repeat(165)} [REDACTED]`);
    expect(boundaryCleanedSecret).not.toContain('sk-');

    // Oversized JWT (> 1536 chars) truncated mid-payload must never leak header/payload.
    const oversizedJwt =
      'eyJ' + 'a'.repeat(40) + '.' + 'b'.repeat(2000) + '.' + 'c'.repeat(40);
    expect(sanitizeSessionName(`Auth ${oversizedJwt}`)).toBe('Auth [REDACTED]');

    // Control-char flooding inside a secret prefix at the raw ceiling must never leak the prefix.
    const floodedPrefix =
      ' '.repeat(65_520) + 'sk-' + 'proj-1234567' + '\u0000'.repeat(10_000) + '8901234567890';
    expect(sanitizeSessionName(floodedPrefix)).toBeUndefined();

    // Unclosed PEM private key (no END line) must redact header AND key body completely.
    const unclosedPem = '-----BEGIN ' + 'RSA PRIVATE KEY----- ' + 'MIIJ'.repeat(12);
    const scrubbedUnclosedPem = sanitizeSessionName(unclosedPem);
    expect(scrubbedUnclosedPem).toBe('[REDACTED]');
    expect(scrubbedUnclosedPem).not.toContain('MIIJ');
    expect(scrubbedUnclosedPem).not.toContain('BEGIN');

    const prefixedUnclosedPem = sanitizeSessionName(`Title ${unclosedPem}`);
    expect(prefixedUnclosedPem).toBe('Title [REDACTED]');
    expect(prefixedUnclosedPem).not.toContain('MIIJ');
  });

  it('handles 1 MiB pure-whitespace and 1 MiB repeated text in under 20 ms fail-open', () => {
    const oneMibWhitespace = ' '.repeat(1_048_576);
    const oneMibRepeatedText = 'hello world '.repeat(87_382);

    const wsStart = performance.now();
    const wsResult = sanitizeSessionName(oneMibWhitespace);
    const wsElapsedMs = performance.now() - wsStart;
    expect(wsResult).toBeUndefined();
    expect(wsElapsedMs).toBeLessThan(20);

    const textStart = performance.now();
    const textResult = sanitizeSessionName(oneMibRepeatedText);
    const textElapsedMs = performance.now() - textStart;
    expect(textResult).toBeDefined();
    expect(Array.from(textResult!).length).toBeLessThanOrEqual(255);
    expect(textElapsedMs).toBeLessThan(20);
  });

  it('remains fail-open if span.setAttribute throws when stamping sessionName', () => {
    const throwingSpan = {
      setAttribute() {
        throw new Error('span attribute failure');
      },
    } as any;

    expect(() =>
      applySessionAttributes(throwingSpan, 'sess_1', true, {
        sessionName: 'Resilient Session',
      }),
    ).not.toThrow();
  });

  it('exposes sessionName on public IdentifyOptions, TraceOptions, and SpanOptions types', () => {
    const idOpts: import('../../src/index.js').IdentifyOptions = {
      sessionId: 's',
      sessionName: 'Title',
    };
    const traceOpts: import('../../src/index.js').TraceOptions = {
      name: 'turn',
      sessionId: 's',
      sessionName: 'Title',
    };
    const spanOpts: import('../../src/index.js').SpanOptions = {
      kind: 'WORKFLOW',
      sessionId: 's',
      sessionName: 'Title',
    };
    expect([idOpts.sessionName, traceOpts.sessionName, spanOpts.sessionName]).toEqual([
      'Title',
      'Title',
      'Title',
    ]);
  });
});

/**
 * Span-processor fallback: identify() reaches ANY root span, including framework
 * roots (openai-agents/strands/pi-agent) that open their own root without
 * stamping identity. NeatlogsSpanProcessor.onStart fills it in as a fallback;
 * explicit trace()/span() values still override, child spans are skipped.
 */
describe('span-processor identity fallback (framework roots)', () => {
  let fwProvider: NodeTracerProvider;
  let fwExporter: InMemorySpanExporter;

  beforeAll(async () => {
    const { NeatlogsSpanProcessor } = await import('../../src/core/span-processor.js');
    fwExporter = new InMemorySpanExporter();
    fwProvider = new NodeTracerProvider();
    fwProvider.addSpanProcessor(new NeatlogsSpanProcessor());
    fwProvider.addSpanProcessor(new SimpleSpanProcessor(fwExporter));
  });

  afterAll(async () => {
    await fwProvider.shutdown();
  });

  beforeEach(() => {
    fwExporter.reset();
    _setSessionConfig({});
  });

  it('stamps identify() onto a bare framework root', async () => {
    const { trace: otTrace } = await import('@opentelemetry/api');
    const tracer = fwProvider.getTracer('test');
    await identify({
      sessionId: 'conv_fw',
      sessionName: 'Framework Session',
      parentSessionId: 'parent_fw',
      sessionFeatureName: 'agent_framework',
      sessionEntryPoint: 'worker',
      endUserId: 'u_fw',
    }, async () => {
      // Framework-style own root: a plain WORKFLOW root, no explicit stamp.
      tracer
        .startSpan('openai_agents.trace', {
          attributes: { 'openinference.span.kind': 'WORKFLOW' },
        })
        .end();
    });
    void otTrace;
    const root = fwExporter
      .getFinishedSpans()
      .find((s) => s.name === 'openai_agents.trace');
    expect(root?.attributes[SESSION_ID_KEY]).toBe('conv_fw');
    expect(root?.attributes[SESSION_NAME_KEY]).toBe('Framework Session');
    expect(root?.attributes[PARENT_SESSION_ID_KEY]).toBe('parent_fw');
    expect(root?.attributes[SESSION_FEATURE_NAME_KEY]).toBe('agent_framework');
    expect(root?.attributes[SESSION_ENTRY_POINT_KEY]).toBe('worker');
    expect(root?.attributes[END_USER_ID_KEY]).toBe('u_fw');
  });

  it('does not stamp identity on child spans', async () => {
    const { trace: otTrace, context: otCtx } = await import('@opentelemetry/api');
    const tracer = fwProvider.getTracer('test');
    await identify({ sessionId: 'conv_fw', sessionName: 'Framework Session' }, async () => {
      const root = tracer.startSpan('root2', {
        attributes: { 'openinference.span.kind': 'WORKFLOW' },
      });
      const ctx = otTrace.setSpan(otCtx.active(), root);
      tracer
        .startSpan('child', { attributes: { 'openinference.span.kind': 'LLM' } }, ctx)
        .end();
      root.end();
    });
    const child = fwExporter.getFinishedSpans().find((s) => s.name === 'child');
    expect(child?.attributes[SESSION_ID_KEY]).toBeUndefined();
    expect(child?.attributes[SESSION_NAME_KEY]).toBeUndefined();
  });

  it('no-ops without an active identify()', async () => {
    const tracer = fwProvider.getTracer('test');
    tracer
      .startSpan('bare', { attributes: { 'openinference.span.kind': 'WORKFLOW' } })
      .end();
    const root = fwExporter.getFinishedSpans().find((s) => s.name === 'bare');
    expect(root?.attributes[SESSION_ID_KEY]).toBeUndefined();
  });

  it('clears onStart-stamped store sessionName when trace() overrides sessionId', async () => {
    _setNeatlogsProvider(fwProvider);
    try {
      await identify({ sessionId: 'sess_parent', sessionName: 'Parent Title' }, async () => {
        await trace({ name: 'sp_other', sessionId: 'sess_other' }, async () => 'ok');
        await trace({ name: 'sp_same', sessionId: 'sess_parent' }, async () => 'ok');
      });
      await fwProvider.forceFlush();
    } finally {
      _setNeatlogsProvider(provider);
    }

    const spans = fwExporter.getFinishedSpans();
    const spOther = spans.find((s) => s.name === 'sp_other');
    const spOtherMarker = spans.find(
      (s) =>
        s.name === 'neatlogs.trace.complete' &&
        s.spanContext().traceId === spOther?.spanContext().traceId,
    );
    expect(spOther?.attributes[SESSION_ID_KEY]).toBe('sess_other');
    expect(spOther?.attributes[SESSION_NAME_KEY]).toBeUndefined();
    expect(spOtherMarker?.attributes[SESSION_ID_KEY]).toBe('sess_other');
    expect(spOtherMarker?.attributes[SESSION_NAME_KEY]).toBeUndefined();

    const spSame = spans.find((s) => s.name === 'sp_same');
    const spSameMarker = spans.find(
      (s) =>
        s.name === 'neatlogs.trace.complete' &&
        s.spanContext().traceId === spSame?.spanContext().traceId,
    );
    expect(spSame?.attributes[SESSION_ID_KEY]).toBe('sess_parent');
    expect(spSame?.attributes[SESSION_NAME_KEY]).toBe('Parent Title');
    expect(spSameMarker?.attributes[SESSION_ID_KEY]).toBe('sess_parent');
    expect(spSameMarker?.attributes[SESSION_NAME_KEY]).toBe('Parent Title');
  });

  it('clears stale onStart parent_id on self-parent or empty override and preserves sessionName for trimmed/empty sessionId', async () => {
    _setNeatlogsProvider(fwProvider);
    try {
      await identify(
        {
          sessionId: 'sess_child',
          sessionName: 'Child Title',
          parentSessionId: 'sess_parent',
          sessionFeatureName: 'outer_feature',
          sessionEntryPoint: 'outer_entry',
        },
        async () => {
          // Overriding sessionId to match outer parentSessionId must clear stale onStart parent_id.
          await trace({ name: 'self_parent_trace', sessionId: 'sess_parent' }, async () => 'ok');
          // Explicit empty / whitespace parentSessionId must clear stale onStart parent_id.
          await trace({ name: 'empty_parent_trace', parentSessionId: '' }, async () => 'ok');
          await trace({ name: 'ws_parent_trace', parentSessionId: '   ' }, async () => 'ok');
          // Whitespace-padded matching sessionId must NOT spuriously delete sessionName.
          await trace({ name: 'trimmed_same_trace', sessionId: '  sess_child  ' }, async () => 'ok');
          // Empty / whitespace sessionId falls back consistently to outer identify() session.
          await trace({ name: 'empty_session_trace', sessionId: '' }, async () => 'ok');
          await trace({ name: 'ws_session_trace', sessionId: '   ' }, async () => 'ok');

          // Auto-rooted span({ kind: 'TOOL' }) must obey the same cleanup rules on its auto-root.
          const toolSelfParent = span(
            { kind: 'TOOL', name: 'tool_self_parent', sessionId: '  sess_parent  ' },
            () => 'ok',
          );
          const toolTrimmedSame = span(
            { kind: 'TOOL', name: 'tool_trimmed_same', sessionId: ' sess_child ' },
            () => 'ok',
          );
          toolSelfParent();
          toolTrimmedSame();
        },
      );
      await fwProvider.forceFlush();
    } finally {
      _setNeatlogsProvider(provider);
    }

    const spans = fwExporter.getFinishedSpans();
    const markerFor = (rootSpan: (typeof spans)[number] | undefined) =>
      spans.find(
        (s) =>
          s.name === 'neatlogs.trace.complete' &&
          s.spanContext().traceId === rootSpan?.spanContext().traceId,
      );

    const selfParent = spans.find((s) => s.name === 'self_parent_trace');
    expect(selfParent?.attributes[SESSION_ID_KEY]).toBe('sess_parent');
    expect(selfParent?.attributes[PARENT_SESSION_ID_KEY]).toBeUndefined();
    expect(selfParent?.attributes[SESSION_NAME_KEY]).toBeUndefined();
    expect(markerFor(selfParent)?.attributes[SESSION_ID_KEY]).toBe('sess_parent');
    expect(markerFor(selfParent)?.attributes[PARENT_SESSION_ID_KEY]).toBeUndefined();
    expect(markerFor(selfParent)?.attributes[SESSION_NAME_KEY]).toBeUndefined();

    for (const name of ['empty_parent_trace', 'ws_parent_trace']) {
      const s = spans.find((item) => item.name === name);
      expect(s?.attributes[SESSION_ID_KEY]).toBe('sess_child');
      expect(s?.attributes[PARENT_SESSION_ID_KEY]).toBeUndefined();
      expect(s?.attributes[SESSION_NAME_KEY]).toBe('Child Title');
      expect(markerFor(s)?.attributes[PARENT_SESSION_ID_KEY]).toBeUndefined();
    }

    for (const name of ['trimmed_same_trace', 'empty_session_trace', 'ws_session_trace']) {
      const s = spans.find((item) => item.name === name);
      expect(s?.attributes[SESSION_ID_KEY]).toBe('sess_child');
      expect(s?.attributes[SESSION_NAME_KEY]).toBe('Child Title');
      expect(s?.attributes[PARENT_SESSION_ID_KEY]).toBe('sess_parent');
      expect(markerFor(s)?.attributes[SESSION_ID_KEY]).toBe('sess_child');
      expect(markerFor(s)?.attributes[SESSION_NAME_KEY]).toBe('Child Title');
      expect(markerFor(s)?.attributes[PARENT_SESSION_ID_KEY]).toBe('sess_parent');
    }

    const toolSelfChild = spans.find((s) => s.name === 'tool_self_parent');
    const toolSelfRoot = spans.find((s) => s.spanContext().spanId === toolSelfChild?.parentSpanId);
    expect(toolSelfRoot?.attributes['neatlogs.auto_root']).toBe(true);
    expect(toolSelfRoot?.attributes[SESSION_ID_KEY]).toBe('sess_parent');
    expect(toolSelfRoot?.attributes[PARENT_SESSION_ID_KEY]).toBeUndefined();
    expect(toolSelfRoot?.attributes[SESSION_NAME_KEY]).toBeUndefined();

    const toolTrimmedChild = spans.find((s) => s.name === 'tool_trimmed_same');
    const toolTrimmedRoot = spans.find(
      (s) => s.spanContext().spanId === toolTrimmedChild?.parentSpanId,
    );
    expect(toolTrimmedRoot?.attributes['neatlogs.auto_root']).toBe(true);
    expect(toolTrimmedRoot?.attributes[SESSION_ID_KEY]).toBe('sess_child');
    expect(toolTrimmedRoot?.attributes[SESSION_NAME_KEY]).toBe('Child Title');
    expect(toolTrimmedRoot?.attributes[PARENT_SESSION_ID_KEY]).toBe('sess_parent');
  });
});

describe('INVALID_SPAN_CONTEXT handling in trace() and withNeatlogsSpan()', () => {
  it('ignores INVALID_SPAN_CONTEXT in active context while preserving custom context values, auto-root, and setTraceOutput()', async () => {
    const fwExporter = new InMemorySpanExporter();
    const fwProvider = new NodeTracerProvider();
    fwProvider.addSpanProcessor(new NeatlogsSpanProcessor());
    fwProvider.addSpanProcessor(new SimpleSpanProcessor(fwExporter));
    _setNeatlogsProvider(fwProvider);

    const invalidSpan = otelTrace.wrapSpanContext(INVALID_SPAN_CONTEXT);
    const customBase = ROOT_CONTEXT.setValue(PROMPT_TEMPLATE_KEY, 'Custom {{prompt}}');
    let promptSeenInSessionTrace: unknown;
    let promptSeenInToolTrace: unknown;

    let spans: ReturnType<InMemorySpanExporter['getFinishedSpans']> = [];

    try {
      await identify({ sessionId: 'outer_sess', sessionName: 'Outer Title' }, async () => {
        await otelContext.with(
          otelTrace.setSpan(otelContext.active(), invalidSpan),
          async () => {
            await withNeatlogsSpan(
              invalidSpan,
              async () => {
                expect(getNeatlogsRootSpan()).toBeUndefined();
                // Direct setTraceOutput outside a valid span must no-op safely.
                setTraceOutput('ignored-on-invalid-span');

                await trace(
                  {
                    name: 'invalid_ctx_root_override',
                    sessionId: 'override_sess',
                    sessionName: 'Override Title',
                  },
                  async () => {
                    promptSeenInSessionTrace =
                      getNeatlogsActiveContext().getValue(PROMPT_TEMPLATE_KEY);
                    setTraceOutput({ answer: 'from-override' });
                  },
                );

                await trace(
                  {
                    name: 'invalid_ctx_clear_title',
                    sessionId: 'switched_sess',
                  },
                  async () => {
                    setTraceOutput('switched-output');
                  },
                );

                await trace(
                  {
                    name: 'invalid_ctx_tool',
                    kind: 'TOOL',
                    sessionName: 'Tool Session Title',
                  },
                  async () => {
                    promptSeenInToolTrace =
                      getNeatlogsActiveContext().getValue(PROMPT_TEMPLATE_KEY);
                    setTraceOutput({ toolResult: 7 });
                  },
                );
              },
              customBase,
            );

            await withNeatlogsRemoteParent(invalidSpan, async () => {
              await trace(
                {
                  name: 'invalid_remote_root',
                  sessionId: 'remote_override',
                  sessionName: 'Remote Override Title',
                },
                async () => {
                  setTraceOutput('remote-out');
                },
              );
            });
          },
        );
      });
      await fwProvider.forceFlush();
      spans = [...fwExporter.getFinishedSpans()];
    } finally {
      _setNeatlogsProvider(provider);
      await fwProvider.shutdown();
    }

    expect(promptSeenInSessionTrace).toBe('Custom {{prompt}}');
    expect(promptSeenInToolTrace).toBe('Custom {{prompt}}');

    const overrideRoot = spans.find((s) => s.name === 'invalid_ctx_root_override');
    expect(overrideRoot).toBeDefined();
    expect(overrideRoot!.parentSpanId).toBeUndefined();
    expect(overrideRoot!.attributes[SESSION_ID_KEY]).toBe('override_sess');
    expect(overrideRoot!.attributes[SESSION_NAME_KEY]).toBe('Override Title');
    expect(overrideRoot!.attributes['neatlogs.trace.output']).toBe(
      JSON.stringify({ answer: 'from-override' }),
    );

    const switchedRoot = spans.find((s) => s.name === 'invalid_ctx_clear_title');
    expect(switchedRoot).toBeDefined();
    expect(switchedRoot!.parentSpanId).toBeUndefined();
    expect(switchedRoot!.attributes[SESSION_ID_KEY]).toBe('switched_sess');
    expect(switchedRoot!.attributes[SESSION_NAME_KEY]).toBeUndefined();
    expect(switchedRoot!.attributes['neatlogs.trace.output']).toBe(
      JSON.stringify('switched-output'),
    );

    const toolSpan = spans.find((s) => s.name === 'invalid_ctx_tool');
    expect(toolSpan).toBeDefined();
    const toolAutoRoot = spans.find(
      (s) => s.spanContext().spanId === toolSpan!.parentSpanId,
    );
    expect(toolAutoRoot).toBeDefined();
    expect(toolAutoRoot!.parentSpanId).toBeUndefined();
    expect(toolAutoRoot!.attributes['neatlogs.auto_root']).toBe(true);
    expect(toolAutoRoot!.attributes[SESSION_ID_KEY]).toBe('outer_sess');
    expect(toolAutoRoot!.attributes[SESSION_NAME_KEY]).toBe('Tool Session Title');
    expect(toolAutoRoot!.attributes['neatlogs.trace.output']).toBe(
      JSON.stringify({ toolResult: 7 }),
    );
    expect(toolSpan!.attributes[SESSION_ID_KEY]).toBeUndefined();
    expect(toolSpan!.attributes[SESSION_NAME_KEY]).toBeUndefined();

    const remoteRoot = spans.find((s) => s.name === 'invalid_remote_root');
    expect(remoteRoot).toBeDefined();
    expect(remoteRoot!.parentSpanId).toBeUndefined();
    expect(remoteRoot!.attributes[SESSION_ID_KEY]).toBe('remote_override');
    expect(remoteRoot!.attributes[SESSION_NAME_KEY]).toBe('Remote Override Title');
    expect(remoteRoot!.attributes['neatlogs.trace.output']).toBe(JSON.stringify('remote-out'));
  });

  it('creates clean roots with sessionName, auto-root, and setTraceOutput() when nested inside a pre-init trace() after init runs', async () => {
    const postInitExporter = new InMemorySpanExporter();
    const postInitProvider = new NodeTracerProvider();
    postInitProvider.addSpanProcessor(new NeatlogsSpanProcessor());
    postInitProvider.addSpanProcessor(new SimpleSpanProcessor(postInitExporter));

    let promptSeenAfterInit: unknown;
    let rootBeforeInit: unknown;
    let spans: ReturnType<InMemorySpanExporter['getFinishedSpans']> = [];

    _setNeatlogsProvider(null);
    try {
      await trace(
        { name: 'pre_init_outer', promptTemplate: 'PreInit {{topic}}' },
        async () => {
          rootBeforeInit = getNeatlogsRootSpan();

          // Simulate init() configuring the private Neatlogs provider mid-request.
          _setNeatlogsProvider(postInitProvider);

          await trace(
            {
              name: 'post_init_session_root',
              sessionId: 'post_init_sess',
              sessionName: 'Post Init Session',
            },
            async () => {
              promptSeenAfterInit = getNeatlogsActiveContext().getValue(PROMPT_TEMPLATE_KEY);
              setTraceOutput({ phase: 'after-init' });
            },
          );

          await trace(
            {
              name: 'post_init_tool',
              kind: 'TOOL',
              sessionName: 'Post Init Tool Session',
            },
            async () => {
              setTraceOutput('tool-after-init');
            },
          );
        },
      );
      await postInitProvider.forceFlush();
      spans = [...postInitExporter.getFinishedSpans()];
    } finally {
      _setNeatlogsProvider(provider);
      await postInitProvider.shutdown();
    }

    expect(rootBeforeInit).toBeUndefined();
    expect(promptSeenAfterInit).toBe('PreInit {{topic}}');

    expect(spans.some((s) => s.name === 'pre_init_outer')).toBe(false);

    const postRoot = spans.find((s) => s.name === 'post_init_session_root');
    expect(postRoot).toBeDefined();
    expect(postRoot!.parentSpanId).toBeUndefined();
    expect(postRoot!.attributes[SESSION_ID_KEY]).toBe('post_init_sess');
    expect(postRoot!.attributes[SESSION_NAME_KEY]).toBe('Post Init Session');
    expect(postRoot!.attributes['neatlogs.trace.output']).toBe(
      JSON.stringify({ phase: 'after-init' }),
    );

    const postTool = spans.find((s) => s.name === 'post_init_tool');
    expect(postTool).toBeDefined();
    const postToolAutoRoot = spans.find(
      (s) => s.spanContext().spanId === postTool!.parentSpanId,
    );
    expect(postToolAutoRoot).toBeDefined();
    expect(postToolAutoRoot!.parentSpanId).toBeUndefined();
    expect(postToolAutoRoot!.attributes['neatlogs.auto_root']).toBe(true);
    expect(postToolAutoRoot!.attributes[SESSION_NAME_KEY]).toBe('Post Init Tool Session');
    expect(postToolAutoRoot!.attributes['neatlogs.trace.output']).toBe(
      JSON.stringify('tool-after-init'),
    );
    expect(postTool!.attributes[SESSION_NAME_KEY]).toBeUndefined();
  });
});

describe('full masking + completion-marker pipeline (NeatlogsSpanProcessor + CompletionMarkerSpanProcessor + FilteringExporter)', () => {
  async function withMaskedPipeline(
    opts: { mask?: MaskFunction; useCompletionProcessor?: boolean; resource?: Resource },
    run: (ctx: {
      flushAll: () => Promise<void>;
      getSpans: () => ReturnType<InMemorySpanExporter['getFinishedSpans']>;
      pipelineProvider: NodeTracerProvider;
    }) => Promise<void>,
  ): Promise<void> {
    const sink = new InMemorySpanExporter();
    const pipelineProvider = new NodeTracerProvider(
      opts.resource ? { resource: opts.resource } : undefined,
    );
    const useCompletionProcessor = opts.useCompletionProcessor ?? true;
    const lifecycle = new NeatlogsSpanProcessor({
      mask: opts.mask,
      emitCompletionMarkers: !useCompletionProcessor,
      ownAllSpans: true,
    });
    const completion = useCompletionProcessor
      ? new CompletionMarkerSpanProcessor(
          lifecycle,
          pipelineProvider.getTracer('neatlogs.internal'),
        )
      : null;

    pipelineProvider.addSpanProcessor(lifecycle);
    pipelineProvider.addSpanProcessor(new SimpleSpanProcessor(new FilteringExporter(sink)));
    if (completion) {
      pipelineProvider.addSpanProcessor(completion);
    }

    const flushAll = async () => {
      await lifecycle.forceFlush();
      await completion?.forceFlush();
      await lifecycle.forceFlush();
      await pipelineProvider.forceFlush();
    };

    _setNeatlogsProvider(pipelineProvider);
    try {
      await run({
        flushAll,
        getSpans: () => sink.getFinishedSpans(),
        pipelineProvider,
      });
    } finally {
      _setNeatlogsProvider(provider);
      await pipelineProvider.shutdown();
      _clearMaskRegistry();
    }
  }

  it('preserves per-call mask rewrite, deletion, and non-string redaction of sessionName on trace() root and completion marker', async () => {
    await withMaskedPipeline({}, async ({ flushAll, getSpans }) => {
      // 1. Per-call mask rewrites sessionName.
      await trace(
        {
          name: 'rewrite_trace',
          sessionId: 'sess_rewrite',
          sessionName: 'Alice Private Billing',
          mask: async (spanData) => ({
            ...spanData,
            attributes: {
              ...spanData.attributes,
              [SESSION_NAME_KEY]: '[MASKED_TITLE]',
            },
          }),
        },
        async () => 'ok',
      );

      // 2. Per-call mask deletes sessionName and parent_id.
      await trace(
        {
          name: 'delete_trace',
          sessionId: 'sess_delete',
          sessionName: 'Bob Private Health',
          parentSessionId: 'parent_secret',
          mask: (spanData) => {
            const attrs = { ...spanData.attributes };
            delete attrs[SESSION_NAME_KEY];
            delete attrs[PARENT_SESSION_ID_KEY];
            return { ...spanData, attributes: attrs };
          },
        },
        async () => 'ok',
      );

      // 3. Per-call mask redacts sessionName to non-string values (null / number).
      await trace(
        {
          name: 'nonstring_trace',
          sessionId: 'sess_nonstring',
          sessionName: 'Carol Private Tax',
          sessionFeatureName: 'secret_feature',
          mask: (spanData) => ({
            ...spanData,
            attributes: {
              ...spanData.attributes,
              [SESSION_NAME_KEY]: null,
              [SESSION_FEATURE_NAME_KEY]: 404,
            },
          }),
        },
        async () => 'ok',
      );

      await flushAll();

      const spans = getSpans();
      const serialized = JSON.stringify(spans.map((s) => s.attributes));
      expect(serialized).not.toContain('Alice Private Billing');
      expect(serialized).not.toContain('Bob Private Health');
      expect(serialized).not.toContain('parent_secret');
      expect(serialized).not.toContain('Carol Private Tax');

      const markerFor = (name: string) => {
        const root = spans.find((s) => s.name === name);
        expect(root).toBeDefined();
        const marker = spans.find(
          (s) =>
            s.name === 'neatlogs.trace.complete' &&
            s.spanContext().traceId === root?.spanContext().traceId,
        );
        expect(marker).toBeDefined();
        return { root: root!, marker: marker! };
      };

      const rewrite = markerFor('rewrite_trace');
      expect(rewrite.root.attributes[SESSION_NAME_KEY]).toBe('[MASKED_TITLE]');
      expect(rewrite.marker.attributes[SESSION_NAME_KEY]).toBe('[MASKED_TITLE]');
      expect(rewrite.marker.attributes[SESSION_ID_KEY]).toBe('sess_rewrite');

      const deleted = markerFor('delete_trace');
      expect(deleted.root.attributes[SESSION_NAME_KEY]).toBeUndefined();
      expect(deleted.marker.attributes[SESSION_NAME_KEY]).toBeUndefined();
      expect(deleted.root.attributes[PARENT_SESSION_ID_KEY]).toBeUndefined();
      expect(deleted.marker.attributes[PARENT_SESSION_ID_KEY]).toBeUndefined();

      const nonString = markerFor('nonstring_trace');
      expect(nonString.marker.attributes[SESSION_NAME_KEY]).toBeUndefined();
      expect(nonString.marker.attributes[SESSION_FEATURE_NAME_KEY]).toBeUndefined();
    });
  });

  it('preserves global mask redaction on completion markers even when mask matches root-only attributes', async () => {
    const conditionalGlobalMask: MaskFunction = (spanData) => {
      if (spanData.attributes?.['sensitive.flag'] === true) {
        const attrs = { ...spanData.attributes };
        attrs[SESSION_NAME_KEY] = '[GLOBAL_MASKED]';
        delete attrs[PARENT_SESSION_ID_KEY];
        return { ...spanData, attributes: attrs };
      }
      return spanData;
    };

    for (const useCompletionProcessor of [true, false]) {
      await withMaskedPipeline(
        { mask: conditionalGlobalMask, useCompletionProcessor },
        async ({ flushAll, getSpans }) => {
          await trace(
            {
              name: 'conditional_global_root',
              sessionId: 'sess_global',
              sessionName: 'Sensitive Root Title',
              parentSessionId: 'secret_parent',
              attributes: { 'sensitive.flag': true },
            },
            async () => 'ok',
          );

          await flushAll();

          const spans = getSpans();
          const root = spans.find((s) => s.name === 'conditional_global_root');
          const marker = spans.find(
            (s) =>
              s.name === 'neatlogs.trace.complete' &&
              s.spanContext().traceId === root?.spanContext().traceId,
          );
          expect(root?.attributes[SESSION_NAME_KEY]).toBe('[GLOBAL_MASKED]');
          expect(marker?.attributes[SESSION_NAME_KEY]).toBe('[GLOBAL_MASKED]');
          expect(root?.attributes[PARENT_SESSION_ID_KEY]).toBeUndefined();
          expect(marker?.attributes[PARENT_SESSION_ID_KEY]).toBeUndefined();
        },
      );
    }
  });

  it('applies per-call mask to auto-root and completion marker for standalone non-root trace() and span()', async () => {
    await withMaskedPipeline({}, async ({ flushAll, getSpans }) => {
      // 1. Standalone non-root trace({ kind: 'TOOL', sessionName, mask }) rewrites sessionName on auto-root and masks tool input.
      await trace(
        {
          name: 'masked_trace_tool',
          kind: 'TOOL',
          input: { secret: 'tool-input-secret' },
          sessionId: 's_auto_trace',
          sessionName: 'Secret Trace Tool Session',
          mask: async (spanData) => {
            const attrs = { ...spanData.attributes };
            if (typeof attrs[SESSION_NAME_KEY] === 'string') {
              attrs[SESSION_NAME_KEY] = '[MASKED_TRACE_AUTO_ROOT]';
            }
            if (typeof attrs['neatlogs.tool.input'] === 'string') {
              attrs['neatlogs.tool.input'] = '[MASKED_TOOL_INPUT]';
            }
            if (typeof attrs['input.value'] === 'string') {
              attrs['input.value'] = '[MASKED_TOOL_INPUT]';
            }
            return { ...spanData, attributes: attrs };
          },
        },
        async () => 'done',
      );

      // 2. Standalone non-root span({ kind: 'TOOL', sessionName, mask }) deletes sessionName.
      const maskedSpanTool = span(
        {
          kind: 'TOOL',
          name: 'masked_span_tool',
          sessionId: 's_auto_span',
          sessionName: 'Secret Decorator Tool Session',
          mask: async (spanData) => {
            const attrs = { ...spanData.attributes };
            delete attrs[SESSION_NAME_KEY];
            return { ...spanData, attributes: attrs };
          },
        },
        async () => {
          await Promise.resolve();
          return 'ok';
        },
      );
      await maskedSpanTool();

      // 3. Standalone non-root span({ kind: 'TOOL', sessionName, mask }) returning null drops everything.
      const droppedSpanTool = span(
        {
          kind: 'TOOL',
          name: 'dropped_span_tool',
          sessionId: 's_auto_drop',
          sessionName: 'Must Drop Entirely',
          mask: () => null,
        },
        () => 'ok',
      );
      droppedSpanTool();

      await flushAll();

      const spans = getSpans();
      const serialized = JSON.stringify(spans.map((s) => s.attributes));
      expect(serialized).not.toContain('Secret Trace Tool Session');
      expect(serialized).not.toContain('tool-input-secret');
      expect(serialized).not.toContain('Secret Decorator Tool Session');
      expect(serialized).not.toContain('Must Drop Entirely');

      const traceTool = spans.find((s) => s.name === 'masked_trace_tool');
      const traceAutoRoot = spans.find((s) => s.spanContext().spanId === traceTool?.parentSpanId);
      const traceMarker = spans.find(
        (s) =>
          s.name === 'neatlogs.trace.complete' &&
          s.spanContext().traceId === traceAutoRoot?.spanContext().traceId,
      );
      expect(traceAutoRoot?.attributes['neatlogs.auto_root']).toBe(true);
      expect(traceAutoRoot?.attributes[SESSION_NAME_KEY]).toBe('[MASKED_TRACE_AUTO_ROOT]');
      expect(traceMarker?.attributes[SESSION_NAME_KEY]).toBe('[MASKED_TRACE_AUTO_ROOT]');
      expect(traceTool?.attributes[SESSION_NAME_KEY]).toBeUndefined();

      const decTool = spans.find((s) => s.name === 'masked_span_tool');
      const decAutoRoot = spans.find((s) => s.spanContext().spanId === decTool?.parentSpanId);
      const decMarker = spans.find(
        (s) =>
          s.name === 'neatlogs.trace.complete' &&
          s.spanContext().traceId === decAutoRoot?.spanContext().traceId,
      );
      expect(decAutoRoot?.attributes['neatlogs.auto_root']).toBe(true);
      expect(decAutoRoot?.attributes[SESSION_NAME_KEY]).toBeUndefined();
      expect(decMarker?.attributes[SESSION_NAME_KEY]).toBeUndefined();

      expect(spans.some((s) => s.name === 'dropped_span_tool')).toBe(false);
      expect(spans.some((s) => s.attributes[SESSION_ID_KEY] === 's_auto_drop')).toBe(false);
    });
  });

  it('single-masks non-idempotent global masks and exports identical identity and resource attributes on root and completion marker', async () => {
    for (const useCompletionProcessor of [true, false]) {
      let globalMaskCalls = 0;
      const nonIdempotentGlobalMask: MaskFunction = (spanData) => {
        globalMaskCalls += 1;
        const attrs = { ...spanData.attributes };
        for (const key of [SESSION_ID_KEY, SESSION_NAME_KEY, END_USER_ID_KEY]) {
          if (typeof attrs[key] === 'string') {
            attrs[key] = `h(${attrs[key]})`;
          }
        }
        const resourceAttrs = { ...(spanData.resource?.attributes ?? {}) };
        resourceAttrs['tenant.secret'] = '[REDACTED_RESOURCE]';
        delete resourceAttrs['neatlogs.tags'];
        return {
          ...spanData,
          attributes: attrs,
          resource: { attributes: resourceAttrs },
        };
      };

      await withMaskedPipeline(
        {
          mask: nonIdempotentGlobalMask,
          useCompletionProcessor,
          resource: new Resource({
            'service.name': 'acme-svc',
            'tenant.secret': 'raw-tenant-secret',
            'neatlogs.tags': 'secret-tag',
          }),
        },
        async ({ flushAll, getSpans }) => {
          await trace(
            {
              name: 'non_idempotent_global_root',
              sessionId: 'sess_raw',
              sessionName: 'Raw Title',
              endUserId: 'user_raw',
            },
            async () => 'ok',
          );

          await flushAll();

          const spans = getSpans();
          const root = spans.find((s) => s.name === 'non_idempotent_global_root');
          const marker = spans.find(
            (s) =>
              s.name === 'neatlogs.trace.complete' &&
              s.spanContext().traceId === root?.spanContext().traceId,
          );

          expect(globalMaskCalls).toBe(1);
          expect(root).toBeDefined();
          expect(marker).toBeDefined();

          expect(root!.attributes[SESSION_ID_KEY]).toBe('h(sess_raw)');
          expect(marker!.attributes[SESSION_ID_KEY]).toBe('h(sess_raw)');
          expect(root!.attributes[SESSION_NAME_KEY]).toBe('h(Raw Title)');
          expect(marker!.attributes[SESSION_NAME_KEY]).toBe('h(Raw Title)');
          expect(root!.attributes[END_USER_ID_KEY]).toBe('h(user_raw)');
          expect(marker!.attributes[END_USER_ID_KEY]).toBe('h(user_raw)');
          expect(marker!.attributes['neatlogs.tags']).toBeUndefined();

          expect(root!.resource.attributes).toMatchObject({
            'service.name': 'acme-svc',
            'tenant.secret': '[REDACTED_RESOURCE]',
          });
          expect(root!.resource.attributes['neatlogs.tags']).toBeUndefined();
          expect(marker!.resource.attributes).toEqual(root!.resource.attributes);

          const serializedResources = JSON.stringify(spans.map((s) => s.resource.attributes));
          expect(serializedResources).not.toContain('raw-tenant-secret');
          expect(serializedResources).not.toContain('secret-tag');
          expect(JSON.stringify(marker!.attributes)).not.toContain('raw-tenant-secret');
          expect(JSON.stringify(marker!.attributes)).not.toContain('secret-tag');
        },
      );
    }
  });

  it('honors per-call mask overriding default-deny or non-idempotent global masks and preserves post-mask resource attributes on completion marker', async () => {
    for (const useCompletionProcessor of [true, false]) {
      // 1. Default-deny global mask (() => null) overridden by per-call mask that redacts resource.
      let defaultDenyGlobalCalls = 0;
      let perCallAllowCalls = 0;
      await withMaskedPipeline(
        {
          mask: () => {
            defaultDenyGlobalCalls += 1;
            return null;
          },
          useCompletionProcessor,
          resource: new Resource({
            'service.name': 'acme-svc',
            'tenant.secret': 'top-secret-tenant',
            'neatlogs.tags': 'raw-tag',
          }),
        },
        async ({ flushAll, getSpans }) => {
          await trace(
            {
              name: 'per_call_allow_root',
              sessionId: 'sess_allow',
              sessionName: 'Private Title',
              mask: (spanData) => {
                perCallAllowCalls += 1;
                return {
                  ...spanData,
                  attributes: {
                    ...spanData.attributes,
                    [SESSION_ID_KEY]: `p(${spanData.attributes[SESSION_ID_KEY]})`,
                    [SESSION_NAME_KEY]: '[PER_CALL_MASKED]',
                  },
                  resource: {
                    attributes: {
                      ...spanData.resource?.attributes,
                      'tenant.secret': '[PER_CALL_REDACTED_RESOURCE]',
                      'neatlogs.tags': 'safe-tag',
                    },
                  },
                };
              },
            },
            async () => 'ok',
          );

          await flushAll();

          const spans = getSpans();
          const root = spans.find((s) => s.name === 'per_call_allow_root');
          const marker = spans.find(
            (s) =>
              s.name === 'neatlogs.trace.complete' &&
              s.spanContext().traceId === root?.spanContext().traceId,
          );

          expect(defaultDenyGlobalCalls).toBe(0);
          expect(perCallAllowCalls).toBe(1);
          expect(root).toBeDefined();
          expect(marker).toBeDefined();
          expect(root!.attributes[SESSION_ID_KEY]).toBe('p(sess_allow)');
          expect(marker!.attributes[SESSION_ID_KEY]).toBe('p(sess_allow)');
          expect(root!.attributes[SESSION_NAME_KEY]).toBe('[PER_CALL_MASKED]');
          expect(marker!.attributes[SESSION_NAME_KEY]).toBe('[PER_CALL_MASKED]');
          expect(marker!.attributes['neatlogs.tags']).toBe('safe-tag');
          expect(root!.resource.attributes).toMatchObject({
            'service.name': 'acme-svc',
            'tenant.secret': '[PER_CALL_REDACTED_RESOURCE]',
            'neatlogs.tags': 'safe-tag',
          });
          expect(marker!.resource.attributes).toEqual(root!.resource.attributes);
          const serializedResources = JSON.stringify(spans.map((s) => s.resource.attributes));
          const serializedAttrs = JSON.stringify(spans.map((s) => s.attributes));
          expect(serializedResources).not.toContain('top-secret-tenant');
          expect(serializedAttrs).not.toContain('Private Title');
          expect(JSON.stringify(marker!.attributes)).not.toContain('top-secret-tenant');
        },
      );

      // 2. Non-idempotent global mask overridden by per-call mask that strips resource entirely,
      //    plus fallback check that an externally-created completion marker still crosses globalMask.
      let fallbackGlobalCalls = 0;
      let perCallStripCalls = 0;
      await withMaskedPipeline(
        {
          mask: (spanData) => {
            fallbackGlobalCalls += 1;
            const attrs = { ...spanData.attributes };
            if (typeof attrs[SESSION_ID_KEY] === 'string') {
              attrs[SESSION_ID_KEY] = `g(${attrs[SESSION_ID_KEY]})`;
            }
            return { ...spanData, attributes: attrs };
          },
          useCompletionProcessor,
          resource: new Resource({
            'service.name': 'acme-svc',
            'tenant.secret': 'must-not-leak',
          }),
        },
        async ({ flushAll, getSpans, pipelineProvider }) => {
          await trace(
            {
              name: 'per_call_strip_resource_root',
              sessionId: 'sess_strip',
              sessionName: 'Strip Title',
              mask: (spanData) => {
                perCallStripCalls += 1;
                const copy = { ...spanData };
                copy.attributes = {
                  ...spanData.attributes,
                  [SESSION_ID_KEY]: `p(${spanData.attributes[SESSION_ID_KEY]})`,
                  [SESSION_NAME_KEY]: `p(${spanData.attributes[SESSION_NAME_KEY]})`,
                };
                delete copy.resource;
                return copy;
              },
            },
            async () => 'ok',
          );

          await flushAll();

          expect(fallbackGlobalCalls).toBe(0);
          expect(perCallStripCalls).toBe(1);

          // Externally created completion marker (not from emitCompletionMarker) still uses globalMask.
          const manualMarker = pipelineProvider
            .getTracer('neatlogs.internal')
            .startSpan('neatlogs.trace.complete');
          manualMarker.setAttribute(SESSION_ID_KEY, 'manual_sess');
          manualMarker.end();

          await flushAll();

          const spans = getSpans();
          const root = spans.find((s) => s.name === 'per_call_strip_resource_root');
          const marker = spans.find(
            (s) =>
              s.name === 'neatlogs.trace.complete' &&
              s.spanContext().traceId === root?.spanContext().traceId,
          );
          const exportedManualMarker = spans.find(
            (s) =>
              s.name === 'neatlogs.trace.complete' &&
              s.spanContext().traceId === manualMarker.spanContext().traceId,
          );

          expect(root).toBeDefined();
          expect(marker).toBeDefined();
          expect(root!.attributes[SESSION_ID_KEY]).toBe('p(sess_strip)');
          expect(marker!.attributes[SESSION_ID_KEY]).toBe('p(sess_strip)');
          expect(root!.attributes[SESSION_NAME_KEY]).toBe('p(Strip Title)');
          expect(marker!.attributes[SESSION_NAME_KEY]).toBe('p(Strip Title)');
          expect(root!.resource.attributes).toEqual({});
          expect(marker!.resource.attributes).toEqual({});

          expect(fallbackGlobalCalls).toBe(1);
          expect(exportedManualMarker?.attributes[SESSION_ID_KEY]).toBe('g(manual_sess)');
        },
      );
    }
  });
});
