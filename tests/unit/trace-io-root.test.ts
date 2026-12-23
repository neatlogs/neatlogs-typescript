import { AsyncLocalStorage } from 'node:async_hooks';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { setTraceInput, setTraceOutput } from '../../src/core/context.js';
import { _setNeatlogsProvider } from '../../src/core/provider.js';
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
});
