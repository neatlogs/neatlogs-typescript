import { AsyncLocalStorage } from 'node:async_hooks';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { INVALID_SPAN_CONTEXT, trace as otelTrace, TraceFlags } from '@opentelemetry/api';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { setTraceInput, setTraceOutput } from '../../src/core/context.js';
import { Client } from '../../src/core/client.js';
import { _setNeatlogsProvider, withNeatlogsRemoteParent, withNeatlogsSpan } from '../../src/core/provider.js';
import { span } from '../../src/decorators/index.js';
import { langchainHandler } from '../../src/langchain.js';
import { openaiAgentsProcessor } from '../../src/openai-agents.js';

const exporter = new InMemorySpanExporter();
const provider = new NodeTracerProvider();
provider.addSpanProcessor(new SimpleSpanProcessor(exporter));
beforeAll(() => _setNeatlogsProvider(provider));
afterAll(async () => {
  _setNeatlogsProvider(null);
  await provider.shutdown();
});
beforeEach(() => exporter.reset());

/** Which spans carry the declared input and output, and whether each is a trace root. */
function carriers() {
  return exporter.getFinishedSpans()
    .filter((s) => 'neatlogs.input.value' in s.attributes || 'neatlogs.trace.output' in s.attributes)
    .map((s) => ({
      root: !s.parentSpanId,
      input: String(s.attributes['neatlogs.input.value']),
      output: String(s.attributes['neatlogs.trace.output']),
    }));
}

describe('trace input and output reach the root', () => {
  it('from inside a streaming function', async () => {
    const answer = span({ name: 'answer', kind: 'TOOL' }, async function* () {
      setTraceInput('question');
      yield 'part';
      setTraceOutput('answer');
    });
    for await (const _ of answer()) { /* read it all */ }
    expect(carriers()).toEqual([
      { root: true, input: expect.stringContaining('question'), output: expect.stringContaining('answer') },
    ]);
  });

  it('from inside a synchronous generator', () => {
    const answer = span({ name: 'answer', kind: 'TOOL' }, function* () {
      setTraceInput('question');
      yield 'part';
      setTraceOutput('answer');
    });
    for (const _ of answer() as Iterable<string>) { /* read it all */ }
    expect(carriers().map((item) => item.root)).toEqual([true]);
  });

  it('from a LangGraph node traced only by the callback handler, for each concurrent run', async () => {
    const State = Annotation.Root({ text: Annotation<string>() });
    const graph = new StateGraph(State)
      .addNode('reply', async (state: typeof State.State) => {
        setTraceInput(state.text);
        await new Promise((resolve) => setTimeout(resolve, 5));
        setTraceOutput(`re: ${state.text}`);
        return state;
      })
      .addEdge(START, 'reply')
      .addEdge('reply', END)
      .compile();
    const handler = langchainHandler();
    await Promise.all(['one', 'two'].map((text) => graph.invoke({ text }, { callbacks: [handler] })));
    setTraceInput('after the graph');

    const found = carriers();
    expect(found.map((item) => item.root)).toEqual([true, true]);
    for (const text of ['one', 'two']) {
      expect(found.find((item) => item.input.includes(text))?.output).toContain(`re: ${text}`);
    }
  });

  // What @openai/agents does around a run: one shared storage holds the running trace.
  const AGENTS_STORAGE = Symbol.for('openai.agents.core.asyncLocalStorage');
  async function agentRun(processor: any, traceId: string, tool: () => void | Promise<void>) {
    const storage = ((globalThis as any)[AGENTS_STORAGE] ??= new AsyncLocalStorage());
    const current = { traceId, name: 'Agent workflow' };
    await storage.run({ trace: current, active: true }, async () => {
      processor.onTraceStart(current);
      processor.onSpanStart({ spanId: `${traceId}-tool`, traceId, spanData: { type: 'function', name: 'lookup' } });
      await tool();
      processor.onSpanEnd({ spanId: `${traceId}-tool`, traceId, spanData: { type: 'function', name: 'lookup' } });
      processor.onTraceEnd(current);
      setTraceInput('after the trace ended');
    });
  }

  it('from an OpenAI Agents tool, for each concurrent run', async () => {
    const processor = openaiAgentsProcessor();
    await Promise.all(['one', 'two'].map((text) => agentRun(processor, `trace_${text}`, async () => {
      setTraceInput(text);
      await new Promise((resolve) => setTimeout(resolve, 5));
      setTraceOutput(`re: ${text}`);
    })));
    setTraceInput('after the runs');

    const found = carriers();
    expect(found.map((item) => item.root)).toEqual([true, true]);
    for (const text of ['one', 'two']) {
      expect(found.find((item) => item.input.includes(text))?.output).toContain(`re: ${text}`);
    }
  });

  it('when the entry points are separate bundles, as in the published package', async () => {
    vi.resetModules();
    const { setTraceInput: fromOtherBundle } = await import('../../src/core/context.js');
    expect(fromOtherBundle).not.toBe(setTraceInput);
    await agentRun(openaiAgentsProcessor(), 'trace_bundles', () => fromOtherBundle('question'));
    expect(carriers()).toEqual([{ root: true, input: expect.stringContaining('question'), output: 'undefined' }]);
  });

  const declared = (spans: InMemorySpanExporter) =>
    spans.getFinishedSpans().map((s) => s.attributes['neatlogs.input.value']).filter((value) => value !== undefined);
  const privateClient = (name: string) => {
    const spans = new InMemorySpanExporter();
    return { spans, client: new Client({ apiKey: 'test-key', workflowName: name, spanExporter: spans }) };
  };
  const State = Annotation.Root({ text: Annotation<string>() });
  const graphCalling = (inNode: () => void) => new StateGraph(State)
    .addNode('reply', async (state: typeof State.State) => { inNode(); return state; })
    .addEdge(START, 'reply').addEdge('reply', END).compile();

  it.each(['LangGraph', 'OpenAI Agents'])('never from another Client activated inside a %s run', async (framework) => {
    const a = privateClient('client-a');
    const b = privateClient('client-b');
    const inside = () => {
      setTraceInput('for client a');
      b.client.activate(() => setTraceInput('for client b, which has no trace here'));
    };
    try {
      await a.client.activate(async () => {
        if (framework === 'LangGraph') await graphCalling(inside).invoke({ text: 'x' }, { callbacks: [langchainHandler()] });
        else await agentRun(openaiAgentsProcessor(), 'trace_clients', inside);
      });
      await Promise.all([a.client.flush(), b.client.flush()]);
      expect(declared(a.spans)).toEqual([expect.stringContaining('for client a')]);
      expect(declared(b.spans)).toEqual([]);
    } finally {
      await Promise.all([a.client.shutdown(), b.client.shutdown()]);
    }
  });

  it.each(['LangGraph', 'OpenAI Agents'])('on this service\'s own %s root when the caller is another service', async (framework) => {
    const caller = otelTrace.wrapSpanContext({
      traceId: '0af7651916cd43dd8448eb211c80319c', spanId: 'b7ad6b7169203331', traceFlags: TraceFlags.SAMPLED, isRemote: true,
    });
    const inside = () => setTraceInput('question');
    await withNeatlogsRemoteParent(caller, async () => {
      if (framework === 'LangGraph') await graphCalling(inside).invoke({ text: 'x' }, { callbacks: [langchainHandler()] });
      else await agentRun(openaiAgentsProcessor(), 'trace_remote', inside);
    });
    const stamped = exporter.getFinishedSpans().filter((s) => 'neatlogs.input.value' in s.attributes);
    expect(stamped.map((s) => s.parentSpanId)).toEqual(['b7ad6b7169203331']);
  });

  it.each(['LangGraph', 'OpenAI Agents'])('never on an enclosing %s run from a local trace that is sampled out', async (framework) => {
    const sampledOut = otelTrace.wrapSpanContext({ traceId: '1'.repeat(32), spanId: '2'.repeat(16), traceFlags: TraceFlags.NONE });
    const inside = () => {
      setTraceInput('of the run');
      withNeatlogsSpan(sampledOut, () => setTraceInput('of the sampled-out trace'));
    };
    if (framework === 'LangGraph') await graphCalling(inside).invoke({ text: 'x' }, { callbacks: [langchainHandler()] });
    else await agentRun(openaiAgentsProcessor(), 'trace_sampled', inside);
    expect(declared(exporter)).toEqual([expect.stringContaining('of the run')]);
  });

  it.each(['LangGraph', 'OpenAI Agents'])('still finds a %s root inside an INVALID_SPAN_CONTEXT wrapper while no-oping outside it', async (framework) => {
    const invalid = otelTrace.wrapSpanContext(INVALID_SPAN_CONTEXT);
    const inside = () => {
      setTraceInput('invalid-wrapper-input');
      setTraceOutput('invalid-wrapper-output');
    };
    await withNeatlogsSpan(invalid, async () => {
      setTraceInput('ignored-outside-run');
      setTraceOutput('ignored-outside-run');
      if (framework === 'LangGraph') await graphCalling(inside).invoke({ text: 'x' }, { callbacks: [langchainHandler()] });
      else await agentRun(openaiAgentsProcessor(), 'trace_invalid_outer', inside);
    });
    expect(carriers()).toEqual([
      {
        root: true,
        input: expect.stringContaining('invalid-wrapper-input'),
        output: expect.stringContaining('invalid-wrapper-output'),
      },
    ]);
  });

  it('keeps trace input/output, session identity, and per-call mask together on a streaming auto-root', async () => {
    const spans = new InMemorySpanExporter();
    const client = new Client({ apiKey: 'test-key', workflowName: 'stream-harmony', spanExporter: spans });
    let maskCallsOnRoot = 0;
    const perCallMask = (data: Record<string, any>) => {
      if (!data.parent_span_id && data.name !== 'neatlogs.trace.complete') {
        maskCallsOnRoot += 1;
      }
      const attrs = { ...(data.attributes ?? {}) };
      if (typeof attrs['neatlogs.input.value'] === 'string') {
        attrs['neatlogs.input.value'] = attrs['neatlogs.input.value'].replace('secret-q', '[MASKED]');
      }
      if (typeof attrs['neatlogs.session.name'] === 'string') {
        attrs['neatlogs.session.name'] = attrs['neatlogs.session.name'].replace('Private', '[MASKED]');
      }
      return { ...data, attributes: attrs };
    };

    try {
      await client.activate(async () => {
        const answer = span(
          {
            name: 'answer',
            kind: 'TOOL',
            sessionId: '  sess-stream-1  ',
            sessionName: 'Private Support Thread',
            mask: perCallMask,
          },
          async function* () {
            setTraceInput('secret-q');
            yield 'chunk-1';
            setTraceOutput('final-answer');
          },
        );
        for await (const _ of answer()) { /* drain stream */ }
      });
      await client.flush();

      const finished = spans.getFinishedSpans();
      const root = finished.find((s) => !s.parentSpanId && s.name !== 'neatlogs.trace.complete');
      const child = finished.find((s) => s.name === 'answer');
      const marker = finished.find((s) => s.name === 'neatlogs.trace.complete');

      expect(root).toBeDefined();
      expect(child).toBeDefined();
      expect(marker).toBeDefined();
      expect(maskCallsOnRoot).toBe(1);
      expect(root?.attributes['neatlogs.input.value']).toBe(JSON.stringify('[MASKED]'));
      expect(root?.attributes['neatlogs.trace.output']).toBe(JSON.stringify('final-answer'));
      expect(root?.attributes['neatlogs.session.id']).toBe('sess-stream-1');
      expect(root?.attributes['neatlogs.session.name']).toBe('[MASKED] Support Thread');
      expect(child?.attributes['neatlogs.input.value']).toBeUndefined();
      expect(child?.attributes['neatlogs.trace.output']).toBeUndefined();
      expect(child?.attributes['neatlogs.session.id']).toBeUndefined();
      expect(child?.attributes['neatlogs.session.name']).toBeUndefined();
      expect(marker?.attributes['neatlogs.session.id']).toBe('sess-stream-1');
      expect(marker?.attributes['neatlogs.session.name']).toBe('[MASKED] Support Thread');
    } finally {
      await client.shutdown();
    }
  });
});
