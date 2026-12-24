import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import {
  trace as otelTrace,
  ROOT_CONTEXT,
  INVALID_SPAN_CONTEXT,
  TraceFlags,
} from '@opentelemetry/api';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import {
  SimpleSpanProcessor,
  InMemorySpanExporter,
  type ReadableSpan,
} from '@opentelemetry/sdk-trace-base';

import {
  getProviderTracer,
  maybeOpenAutoRoot,
  endAutoRoot,
} from '../../src/core/auto-root.js';
import {
  _setNeatlogsProvider,
  getNeatlogsActiveContext,
  withNeatlogsSpan,
} from '../../src/core/provider.js';
import { identify } from '../../src/core/identity.js';
import { isRootSpan } from '../../src/core/end-user.js';
import { extractTraceContext } from '../../src/core/propagation.js';
import { SESSION_ID_KEY, SESSION_NAME_KEY } from '../../src/core/session.js';
import { captureMedia, resolvePendingMediaUploads } from '../../src/core/media.js';
import { span as instrument } from '../../src/decorators/orchestration.js';

let provider: NodeTracerProvider;
let exporter: InMemorySpanExporter;
let prevAutoRoot: string | undefined;

beforeAll(() => {
  prevAutoRoot = process.env.NEATLOGS_AUTO_ROOT;
  exporter = new InMemorySpanExporter();
  provider = new NodeTracerProvider();
  provider.addSpanProcessor(new SimpleSpanProcessor(exporter));
  _setNeatlogsProvider(provider);
});

afterAll(async () => {
  _setNeatlogsProvider(null);
  await provider.shutdown();
  if (prevAutoRoot === undefined) delete process.env.NEATLOGS_AUTO_ROOT;
  else process.env.NEATLOGS_AUTO_ROOT = prevAutoRoot;
});

beforeEach(() => {
  exporter.reset();
  delete process.env.NEATLOGS_AUTO_ROOT;
});

function getSpans(): ReadableSpan[] {
  return exporter.getFinishedSpans();
}

function endLlmSpan(): void {
  const tracer = getProviderTracer('neatlogs');
  const span = tracer.startSpan('openai.chat.completions.create', {
    attributes: { 'neatlogs.span.kind': 'LLM' },
  });
  span.end();
}

describe('auto-root', () => {
  it('keeps a bare LLM as the backend-supported root', () => {
    endLlmSpan();

    const spans = getSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0].attributes['neatlogs.span.kind']).toBe('LLM');
    expect(spans[0].parentSpanId).toBeUndefined();
    expect(spans[0].attributes['neatlogs.auto_root']).toBeUndefined();
  });

  it('anchors a standalone manual TOOL span under a workflow root', () => {
    const wrapped = instrument(
      { kind: 'TOOL', sessionId: 'session-1' },
      () => 'done',
    );

    expect(wrapped()).toBe('done');
    const spans = getSpans();
    const root = spans.find((item) => item.attributes['neatlogs.auto_root'] === true);
    const tool = spans.find(
      (item) => item.attributes['openinference.span.kind'] === 'TOOL',
    );
    expect(root).toBeDefined();
    expect(tool?.parentSpanId).toBe(root?.spanContext().spanId);
    expect(root?.attributes['neatlogs.session.id']).toBe('session-1');
    expect(tool?.attributes['neatlogs.session.id']).toBeUndefined();
  });

  it('anchors a standalone traceTool startActiveSpan call', () => {
    const tracer = getProviderTracer('neatlogs');
    tracer.startActiveSpan(
      'standalone.tool',
      { attributes: { 'neatlogs.span.kind': 'TOOL' } },
      (tool) => tool.end(),
    );

    const spans = getSpans();
    const root = spans.find((item) => item.attributes['neatlogs.auto_root'] === true);
    const tool = spans.find((item) => item.attributes['neatlogs.span.kind'] === 'TOOL');
    expect(root).toBeDefined();
    expect(tool?.parentSpanId).toBe(root?.spanContext().spanId);
  });

  it('does not wrap when NEATLOGS_AUTO_ROOT is disabled', () => {
    process.env.NEATLOGS_AUTO_ROOT = 'false';
    endLlmSpan();

    const spans = getSpans();
    expect(spans.length).toBe(1);
    expect(spans[0].attributes['neatlogs.span.kind']).toBe('LLM');
    expect(spans[0].parentSpanId).toBeUndefined();
  });

  it('does not double-wrap a root-eligible kind (WORKFLOW)', () => {
    const tracer = getProviderTracer('neatlogs');
    const span = tracer.startSpan('my.workflow', {
      attributes: { 'neatlogs.span.kind': 'workflow' },
    });
    span.end();

    const spans = getSpans();
    expect(spans.length).toBe(1);
    expect(spans[0].attributes['neatlogs.span.kind']).toBe('workflow');
    expect(spans[0].attributes['neatlogs.auto_root']).toBeUndefined();
  });

  it('does not add a root when a recording parent is already active', () => {
    const parentTracer = provider.getTracer('test');
    const parent = parentTracer.startSpan('manual.root');
    withNeatlogsSpan(parent, () => {
      endLlmSpan();
    });
    parent.end();

    const spans = getSpans();
    // manual.root + LLM only — no auto-root injected.
    expect(spans.length).toBe(2);
    expect(spans.some((s) => s.attributes['neatlogs.auto_root'])).toBe(false);
    const llm = spans.find((s) => s.attributes['neatlogs.span.kind'] === 'LLM');
    expect(llm!.parentSpanId).toBe(parent.spanContext().spanId);
  });

  it('resolves media staged through the transparent auto-root span', async () => {
    const span = getProviderTracer('neatlogs').startSpan('openai.images.generate', {
      attributes: { 'neatlogs.span.kind': 'LLM' },
    });
    const safe = captureMedia(
      span,
      'neatlogs.llm.output_messages.0',
      {
        type: 'image_url',
        image_url: {
          url: `data:image/png;base64,${Buffer.alloc(120_000, 31).toString('base64')}`,
        },
      },
      'output',
    );
    span.setAttribute('neatlogs.llm.output_messages.0.content', JSON.stringify(safe));
    span.end();

    const child = getSpans().find((item) => item.attributes['neatlogs.span.kind'] === 'LLM')!;
    const attributes = { ...child.attributes };
    let uploads = 0;
    const resolved = await resolvePendingMediaUploads(child as object, attributes, {
      available: true,
      unavailableReason: '',
      maxPayloadBytes: 1024 * 1024,
      async upload(payload) {
        uploads += 1;
        return {
          uploadId: '018f47a6-7f32-7d67-8a1b-42d3f974c012',
          state: 'ready',
          reference: {
            id: '018f47a6-7f32-7d67-8a1b-42d3f974c012',
            purpose: payload.purpose,
            sha256: payload.sha256,
            byteLength: payload.byteLength,
            mimeType: payload.mimeType,
            contentEncoding: payload.contentEncoding,
            state: 'ready',
          },
        };
      },
    });

    expect(resolved).toBe(true);
    expect(uploads).toBe(1);
    expect(attributes['neatlogs.llm.output_messages.0.media.0.state']).toBe('available');
  });

  it('treats an already-ended local parent span as parented (no auto-root, no root identity)', () => {
    const parentTracer = provider.getTracer('test');
    const endedParent = parentTracer.startSpan('ended.parent');
    endedParent.end();
    expect(endedParent.isRecording()).toBe(false);

    identify({ sessionId: 'sess_ended', sessionName: 'Ended Parent Session' }, () => {
      withNeatlogsSpan(endedParent, () => {
        const tracer = getProviderTracer('neatlogs');
        const llm = tracer.startSpan('delayed.llm', {
          attributes: { 'neatlogs.span.kind': 'LLM' },
        });
        llm.end();

        const tool = tracer.startSpan('delayed.tool', {
          attributes: { 'neatlogs.span.kind': 'TOOL' },
        });
        tool.end();
      });
    });

    const spans = getSpans();
    expect(spans.some((s) => s.attributes['neatlogs.auto_root'])).toBe(false);

    const llm = spans.find((s) => s.name === 'delayed.llm');
    const tool = spans.find((s) => s.name === 'delayed.tool');
    expect(llm?.parentSpanId).toBe(endedParent.spanContext().spanId);
    expect(llm?.spanContext().traceId).toBe(endedParent.spanContext().traceId);
    expect(llm?.attributes[SESSION_ID_KEY]).toBeUndefined();
    expect(llm?.attributes[SESSION_NAME_KEY]).toBeUndefined();

    expect(tool?.parentSpanId).toBe(endedParent.spanContext().spanId);
    expect(tool?.spanContext().traceId).toBe(endedParent.spanContext().traceId);
    expect(tool?.attributes[SESSION_ID_KEY]).toBeUndefined();
    expect(tool?.attributes[SESSION_NAME_KEY]).toBeUndefined();
  });

  it('treats a local non-recording wrapSpanContext as parented', () => {
    const traceId = '0123456789abcdef0123456789abcdef';
    const spanId = '1122334455667788';
    const nonRecordingLocal = otelTrace.wrapSpanContext({
      traceId,
      spanId,
      traceFlags: TraceFlags.SAMPLED,
      isRemote: false,
    });
    const ctx = otelTrace.setSpan(ROOT_CONTEXT, nonRecordingLocal);

    identify({ sessionId: 'sess_wrap', sessionName: 'Wrap Context Session' }, () => {
      const tracer = getProviderTracer('neatlogs');
      const tool = tracer.startSpan(
        'wrapped.child.tool',
        { attributes: { 'neatlogs.span.kind': 'TOOL' } },
        ctx,
      );
      tool.end();
    });

    const spans = getSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0].name).toBe('wrapped.child.tool');
    expect(spans[0].parentSpanId).toBe(spanId);
    expect(spans[0].spanContext().traceId).toBe(traceId);
    expect(spans[0].attributes['neatlogs.auto_root']).toBeUndefined();
    expect(spans[0].attributes[SESSION_ID_KEY]).toBeUndefined();
    expect(spans[0].attributes[SESSION_NAME_KEY]).toBeUndefined();
  });

  it('treats a remote W3C parent from extractTraceContext as parented (no auto-root, no root identity)', () => {
    const traceId = 'abcdef0123456789abcdef0123456789';
    const parentSpanId = '8877665544332211';

    identify({ sessionId: 'sess_remote', sessionName: 'Remote Parent Session' }, () => {
      extractTraceContext({ traceparent: `00-${traceId}-${parentSpanId}-01` }, () => {
        const tracer = getProviderTracer('neatlogs');
        const llm = tracer.startSpan('remote.child.llm', {
          attributes: { 'neatlogs.span.kind': 'LLM' },
        });
        llm.end();

        const tool = tracer.startSpan('remote.child.tool', {
          attributes: { 'neatlogs.span.kind': 'TOOL' },
        });
        tool.end();
      });
    });

    const spans = getSpans();
    expect(spans).toHaveLength(2);
    expect(spans.some((s) => s.attributes['neatlogs.auto_root'])).toBe(false);

    for (const name of ['remote.child.llm', 'remote.child.tool']) {
      const s = spans.find((item) => item.name === name);
      expect(s?.spanContext().traceId).toBe(traceId);
      expect(s?.parentSpanId).toBe(parentSpanId);
      expect(s?.attributes[SESSION_ID_KEY]).toBeUndefined();
      expect(s?.attributes[SESSION_NAME_KEY]).toBeUndefined();
    }
  });

  it('honors explicit context argument (ROOT_CONTEXT vs parented Context vs INVALID_SPAN_CONTEXT)', () => {
    const parentTracer = provider.getTracer('test');
    const activeParent = parentTracer.startSpan('active.parent');
    const explicitParent = parentTracer.startSpan('explicit.parent');
    const explicitParentCtx = otelTrace.setSpan(ROOT_CONTEXT, explicitParent);
    const invalidParentCtx = otelTrace.setSpan(
      ROOT_CONTEXT,
      otelTrace.wrapSpanContext(INVALID_SPAN_CONTEXT),
    );

    identify({ sessionId: 'sess_ctx', sessionName: 'Explicit Context Session' }, () => {
      const tracer = getProviderTracer('neatlogs');

      // Explicit ROOT_CONTEXT overrides active parent -> parentless root + identity stamped.
      withNeatlogsSpan(activeParent, () => {
        const rootLlm = tracer.startSpan(
          'explicit.root.llm',
          { attributes: { 'neatlogs.span.kind': 'LLM' } },
          ROOT_CONTEXT,
        );
        rootLlm.end();

        const rootTool = tracer.startSpan(
          'explicit.root.tool',
          { attributes: { 'neatlogs.span.kind': 'TOOL' } },
          ROOT_CONTEXT,
        );
        rootTool.end();
      });

      // Explicit parented Context outside any active span -> child span, no auto-root, no identity.
      const childLlm = tracer.startSpan(
        'explicit.child.llm',
        { attributes: { 'neatlogs.span.kind': 'LLM' } },
        explicitParentCtx,
      );
      childLlm.end();

      const childTool = tracer.startSpan(
        'explicit.child.tool',
        { attributes: { 'neatlogs.span.kind': 'TOOL' } },
        explicitParentCtx,
      );
      childTool.end();

      // INVALID_SPAN_CONTEXT is treated as parentless (matches OTel Tracer.startSpan).
      const invalidCtxLlm = tracer.startSpan(
        'invalid.ctx.llm',
        { attributes: { 'neatlogs.span.kind': 'LLM' } },
        invalidParentCtx,
      );
      invalidCtxLlm.end();
    });

    activeParent.end();
    explicitParent.end();

    const spans = getSpans();
    const rootLlm = spans.find((s) => s.name === 'explicit.root.llm');
    expect(rootLlm?.parentSpanId).toBeUndefined();
    expect(rootLlm?.attributes[SESSION_ID_KEY]).toBe('sess_ctx');
    expect(rootLlm?.attributes[SESSION_NAME_KEY]).toBe('Explicit Context Session');

    const rootTool = spans.find((s) => s.name === 'explicit.root.tool');
    const rootToolAutoRoot = spans.find(
      (s) => s.spanContext().spanId === rootTool?.parentSpanId,
    );
    expect(rootToolAutoRoot?.attributes['neatlogs.auto_root']).toBe(true);
    expect(rootToolAutoRoot?.attributes[SESSION_ID_KEY]).toBe('sess_ctx');
    expect(rootToolAutoRoot?.attributes[SESSION_NAME_KEY]).toBe('Explicit Context Session');
    expect(rootTool?.attributes[SESSION_ID_KEY]).toBeUndefined();

    const childLlm = spans.find((s) => s.name === 'explicit.child.llm');
    expect(childLlm?.parentSpanId).toBe(explicitParent.spanContext().spanId);
    expect(childLlm?.attributes[SESSION_ID_KEY]).toBeUndefined();
    expect(childLlm?.attributes[SESSION_NAME_KEY]).toBeUndefined();

    const childTool = spans.find((s) => s.name === 'explicit.child.tool');
    expect(childTool?.parentSpanId).toBe(explicitParent.spanContext().spanId);
    expect(childTool?.attributes['neatlogs.auto_root']).toBeUndefined();
    expect(childTool?.attributes[SESSION_ID_KEY]).toBeUndefined();
    expect(childTool?.attributes[SESSION_NAME_KEY]).toBeUndefined();

    const invalidCtxLlm = spans.find((s) => s.name === 'invalid.ctx.llm');
    expect(invalidCtxLlm?.parentSpanId).toBeUndefined();
    expect(invalidCtxLlm?.attributes[SESSION_ID_KEY]).toBe('sess_ctx');
    expect(invalidCtxLlm?.attributes[SESSION_NAME_KEY]).toBe('Explicit Context Session');
  });

  it('maybeOpenAutoRoot inspects baseCtx and active context via SpanContext validity (no auto-root on remote/wrapped/ended/explicit parents)', () => {
    const rawTracer = provider.getTracer('neatlogs.test');
    const remoteTraceId = 'fedcba9876543210fedcba9876543210';
    const remoteSpanId = '1234567890abcdef';

    const localWrappedCtx = otelTrace.setSpan(
      ROOT_CONTEXT,
      otelTrace.wrapSpanContext({
        traceId: '11112222333344445555666677778888',
        spanId: '9999aaaabbbbcccc',
        traceFlags: TraceFlags.SAMPLED,
        isRemote: false,
      }),
    );
    const explicitParent = rawTracer.startSpan('explicit.langchain.parent');
    const explicitParentCtx = otelTrace.setSpan(ROOT_CONTEXT, explicitParent);
    const endedParent = rawTracer.startSpan('ended.local.parent');
    endedParent.end();
    const endedParentCtx = otelTrace.setSpan(ROOT_CONTEXT, endedParent);
    const invalidCtx = otelTrace.setSpan(
      ROOT_CONTEXT,
      otelTrace.wrapSpanContext(INVALID_SPAN_CONTEXT),
    );

    identify({ sessionId: 'sess_maybe', sessionName: 'Maybe AutoRoot Title' }, () => {
      // 1. Remote W3C parent from extractTraceContext (both explicit baseCtx and active-context fallback).
      extractTraceContext({ traceparent: `00-${remoteTraceId}-${remoteSpanId}-01` }, () => {
        const resExplicit = maybeOpenAutoRoot(rawTracer, 'TOOL', getNeatlogsActiveContext());
        expect(resExplicit.root).toBeUndefined();
        const childA = rawTracer.startSpan('remote.tool.a', {}, resExplicit.ctx);
        childA.end();

        const resFallback = maybeOpenAutoRoot(rawTracer, 'TOOL');
        expect(resFallback.root).toBeUndefined();
        const childB = rawTracer.startSpan('remote.tool.b', {}, resFallback.ctx);
        childB.end();
      });

      // 2. Explicit wrapSpanContext passed in baseCtx with no active ALS span.
      const resWrapped = maybeOpenAutoRoot(rawTracer, 'TOOL', localWrappedCtx);
      expect(resWrapped.root).toBeUndefined();

      // 3. Explicit recording parent Context passed in baseCtx with no active ALS span.
      const resExplicitParent = maybeOpenAutoRoot(rawTracer, 'TOOL', explicitParentCtx);
      expect(resExplicitParent.root).toBeUndefined();

      // 4. Already-ended local parent Context passed in baseCtx.
      const resEnded = maybeOpenAutoRoot(rawTracer, 'TOOL', endedParentCtx);
      expect(resEnded.root).toBeUndefined();

      // 5. Positive control: INVALID_SPAN_CONTEXT / ROOT_CONTEXT opens an auto-root.
      const resInvalid = maybeOpenAutoRoot(rawTracer, 'TOOL', invalidCtx);
      expect(resInvalid.root).toBeDefined();
      endAutoRoot(resInvalid.root);
    });

    explicitParent.end();

    const spans = getSpans();
    const autoRoots = spans.filter((s) => s.attributes['neatlogs.auto_root'] === true);
    expect(autoRoots).toHaveLength(1);
    expect(autoRoots[0].parentSpanId).toBeUndefined();
    expect(autoRoots[0].attributes[SESSION_NAME_KEY]).toBe('Maybe AutoRoot Title');

    for (const name of ['remote.tool.a', 'remote.tool.b']) {
      const child = spans.find((s) => s.name === name);
      expect(child?.spanContext().traceId).toBe(remoteTraceId);
      expect(child?.parentSpanId).toBe(remoteSpanId);
      expect(child?.attributes['neatlogs.auto_root']).toBeUndefined();
      expect(child?.attributes[SESSION_NAME_KEY]).toBeUndefined();
    }
  });

  it('span() preserves remote W3C parent from extractTraceContext and ended local parents without stamping sessionName or auto-root', () => {
    const remoteTraceId = '0123456789abcdef0123456789abcdef';
    const remoteSpanId = 'fedcba9876543210';

    const remoteWorkflow = instrument(
      {
        kind: 'WORKFLOW',
        name: 'remote.decorated.workflow',
        sessionId: 'call_sess',
        sessionName: 'Should Not Stamp Workflow',
      },
      () => 'wf-ok',
    );
    const remoteTool = instrument(
      {
        kind: 'TOOL',
        name: 'remote.decorated.tool',
        sessionId: 'call_sess',
        sessionName: 'Should Not Stamp Tool',
      },
      () => 'tool-ok',
    );

    const parentTracer = provider.getTracer('test');
    const endedParent = parentTracer.startSpan('ended.decorator.parent');
    endedParent.end();

    expect(isRootSpan()).toBe(true);
    expect(isRootSpan(ROOT_CONTEXT)).toBe(true);
    expect(
      isRootSpan(otelTrace.setSpan(ROOT_CONTEXT, otelTrace.wrapSpanContext(INVALID_SPAN_CONTEXT))),
    ).toBe(true);

    identify({ sessionId: 'sess_remote_dec', sessionName: 'Remote Decorator Title' }, () => {
      extractTraceContext({ traceparent: `00-${remoteTraceId}-${remoteSpanId}-01` }, () => {
        expect(isRootSpan()).toBe(false);
        expect(remoteWorkflow()).toBe('wf-ok');
        expect(remoteTool()).toBe('tool-ok');
      });

      withNeatlogsSpan(endedParent, () => {
        expect(isRootSpan()).toBe(false);
        const endedWorkflow = instrument(
          {
            kind: 'WORKFLOW',
            name: 'ended.decorated.workflow',
            sessionId: 'ended_call_sess',
            sessionName: 'Should Not Stamp Ended Workflow',
          },
          () => 'ended-wf',
        );
        const endedTool = instrument(
          {
            kind: 'TOOL',
            name: 'ended.decorated.tool',
            sessionId: 'ended_call_sess',
            sessionName: 'Should Not Stamp Ended Tool',
          },
          () => 'ended-tool',
        );
        expect(endedWorkflow()).toBe('ended-wf');
        expect(endedTool()).toBe('ended-tool');
      });
    });

    const spans = getSpans();
    expect(spans.some((s) => s.attributes['neatlogs.auto_root'])).toBe(false);

    for (const name of ['remote.decorated.workflow', 'remote.decorated.tool']) {
      const s = spans.find((item) => item.name === name);
      expect(s).toBeDefined();
      expect(s?.spanContext().traceId).toBe(remoteTraceId);
      expect(s?.parentSpanId).toBe(remoteSpanId);
      expect(s?.attributes[SESSION_ID_KEY]).toBeUndefined();
      expect(s?.attributes[SESSION_NAME_KEY]).toBeUndefined();
    }

    for (const name of ['ended.decorated.workflow', 'ended.decorated.tool']) {
      const s = spans.find((item) => item.name === name);
      expect(s).toBeDefined();
      expect(s?.spanContext().traceId).toBe(endedParent.spanContext().traceId);
      expect(s?.parentSpanId).toBe(endedParent.spanContext().spanId);
      expect(s?.attributes[SESSION_ID_KEY]).toBeUndefined();
      expect(s?.attributes[SESSION_NAME_KEY]).toBeUndefined();
    }
  });
});
