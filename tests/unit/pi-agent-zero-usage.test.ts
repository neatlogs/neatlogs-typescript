import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  type ReadableSpan,
} from '@opentelemetry/sdk-trace-base';

import { getTracerProvider, init, shutdown } from '../../src/init.js';
import { piAgentHooks } from '../../src/pi-agent.js';

let exporter: InMemorySpanExporter;

beforeAll(async () => {
  await init({
    apiKey: 'test-key',
    workflowName: 'pi-agent-zero-usage',
    disableExport: true,
    registerShutdownHandlers: false,
  });
  exporter = new InMemorySpanExporter();
  getTracerProvider().addSpanProcessor(new SimpleSpanProcessor(exporter));
});

afterAll(async () => {
  await shutdown();
});

beforeEach(() => exporter.reset());

function llmSpan(): ReadableSpan {
  const span = exporter.getFinishedSpans().find((s) => s.name.startsWith('pi_agent.llm.'));
  expect(span, 'missing pi_agent.llm span').toBeDefined();
  return span!;
}

/** Drive one complete agent run whose single assistant message reports `usage`. */
function runWithUsage(usage: Record<string, unknown>): ReadableSpan {
  let listener: ((event: any) => void) | undefined;
  const agent: any = {
    state: { messages: [] },
    subscribe(fn: (event: any) => void) {
      listener = fn;
      return () => undefined;
    },
  };
  piAgentHooks(agent);

  const user = { role: 'user', content: [{ type: 'text', text: 'hi' }] };
  const reply = {
    role: 'assistant',
    content: [{ type: 'text', text: 'ok' }],
    model: 'gpt-test',
    provider: 'test',
    timestamp: Date.now() - 10,
    stopReason: 'stop',
    usage,
  };

  listener?.({ type: 'agent_start' });
  listener?.({ type: 'turn_start' });
  listener?.({ type: 'message_start', message: user });
  listener?.({ type: 'message_end', message: user });
  listener?.({ type: 'message_start', message: reply });
  listener?.({ type: 'message_end', message: reply });
  listener?.({ type: 'turn_end', message: reply, toolResults: [] });
  listener?.({ type: 'agent_end', messages: [user, reply] });

  return llmSpan();
}

describe('Pi Agent zero token counts', () => {
  it('keeps an explicit zero total, cache read and cache write', () => {
    const span = runWithUsage({
      input: 0,
      output: 0,
      totalTokens: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: { total: 0 },
    });

    expect(span.attributes['neatlogs.llm.token_count.prompt']).toBe(0);
    expect(span.attributes['neatlogs.llm.token_count.completion']).toBe(0);
    expect(span.attributes['neatlogs.llm.token_count.total']).toBe(0);
    expect(span.attributes['neatlogs.llm.token_count.cache_read']).toBe(0);
    expect(span.attributes['neatlogs.llm.token_count.cache_write']).toBe(0);
  });

  it('sums prompt and completion when no total is reported', () => {
    const span = runWithUsage({ input: 7, output: 3, cost: { total: 0 } });

    expect(span.attributes['neatlogs.llm.token_count.total']).toBe(10);
  });

  it('leaves cache counts the provider never reported absent', () => {
    const span = runWithUsage({ input: 7, output: 3, totalTokens: 10, cost: { total: 0 } });

    expect(span.attributes['neatlogs.llm.token_count.cache_read']).toBeUndefined();
    expect(span.attributes['neatlogs.llm.token_count.cache_write']).toBeUndefined();
  });
});
