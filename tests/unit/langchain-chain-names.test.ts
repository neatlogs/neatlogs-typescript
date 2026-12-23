import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { SimpleSpanProcessor, InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { RunnableLambda } from '@langchain/core/runnables';
import { langchainHandler } from '../../src/langchain.js';
import { _setNeatlogsProvider } from '../../src/core/provider.js';

let provider: NodeTracerProvider;
let exporter: InMemorySpanExporter;
let prevAutoRoot: string | undefined;

beforeAll(() => {
  prevAutoRoot = process.env.NEATLOGS_AUTO_ROOT;
  process.env.NEATLOGS_AUTO_ROOT = 'false';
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

beforeEach(() => exporter.reset());

const State = Annotation.Root({ text: Annotation<string>() });

function graph() {
  return new StateGraph(State)
    .addNode('classify', (s: typeof State.State) => ({ text: s.text.toUpperCase() }))
    .addEdge(START, 'classify')
    .addEdge('classify', END);
}

function names() {
  const spans = exporter.getFinishedSpans();
  return { root: spans.filter((s) => !s.parentSpanId).map((s) => s.name), all: spans.map((s) => s.name) };
}

describe('langchainHandler chain names', () => {
  it.each([
    ['the LangGraph default', () => graph().compile(), {}, 'LangGraph'],
    ['the compiled graph name', () => graph().compile({ name: 'dm_graph' }), {}, 'dm_graph'],
    ['the run name', () => graph().compile(), { runName: 'dm-processing graph' }, 'dm-processing graph'],
  ])('names the graph span with %s and each node span with its node', async (_label, build, config, expected) => {
    await build().invoke({ text: 'hi' }, { callbacks: [langchainHandler()], ...config });
    const { root, all } = names();
    expect(root).toEqual([expected]);
    expect(all).toContain('classify');
    expect(all).not.toContain('langchain.chain.CompiledStateGraph');
  });

  it('keeps the class label for a chain with no name of its own', async () => {
    await RunnableLambda.from((x: number) => x + 1)
      .pipe(RunnableLambda.from((x: number) => x * 2))
      .invoke(1, { callbacks: [langchainHandler()] });
    expect(names().root).toEqual(['langchain.chain.RunnableSequence']);
  });
});
