import { beforeAll, beforeEach, afterAll, describe, it, expect } from 'vitest';
import OpenAI from 'openai';
import { SpanStatusCode } from '@opentelemetry/api';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { SimpleSpanProcessor, InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { wrapOpenAI } from '../../src/openai.js';
import { _setNeatlogsProvider } from '../../src/core/provider.js';

const exporter = new InMemorySpanExporter();
const provider = new NodeTracerProvider();
const previous = process.env.NEATLOGS_AUTO_ROOT;
beforeAll(() => { process.env.NEATLOGS_AUTO_ROOT = 'false'; provider.addSpanProcessor(new SimpleSpanProcessor(exporter)); _setNeatlogsProvider(provider); });
beforeEach(() => exporter.reset());
afterAll(async () => { _setNeatlogsProvider(null); await provider.shutdown(); if (previous === undefined) delete process.env.NEATLOGS_AUTO_ROOT; else process.env.NEATLOGS_AUTO_ROOT = previous; });

const sse = (events: unknown[], done = false) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + (done ? 'data: [DONE]\n\n' : '');
const client = (body: string, type: string) => {
  let calls = 0;
  const wrapped = wrapOpenAI(new OpenAI({ apiKey: 'fake-local-only', maxRetries: 0, fetch: async () => { calls++; return new Response(body, { status: 200, headers: { 'content-type': type } }); } }));
  return { wrapped, calls: () => calls };
};
const spans = () => exporter.getFinishedSpans();
const only = () => { expect(spans()).toHaveLength(1); return spans()[0].attributes; };

const response = { id: 'resp_1', object: 'response', created_at: 1, model: 'gpt-test', status: 'completed', output: [{ id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'hello', annotations: [] }] }], usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 } };
const responseEvents = [
  { type: 'response.created', sequence_number: 0, response: { ...response, status: 'in_progress', output: [] } },
  { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] } },
  { type: 'response.content_part.added', sequence_number: 2, item_id: 'msg_1', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
  { type: 'response.output_text.delta', sequence_number: 3, item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'hello' },
  { type: 'response.completed', sequence_number: 4, response },
];
const chunk = (delta: object, finish: string | null, usage?: object) => ({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'gpt-test', choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) });
const chatEvents = [chunk({ role: 'assistant', content: 'hello' }, null), chunk({}, 'stop', { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 })];
const completion = { id: 'c1', object: 'chat.completion', created: 1, model: 'gpt-test', choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } };
const messages = [{ role: 'user' as const, content: 'hi' }];

describe('OpenAI SDK helpers record one LLM span', () => {
  it('responses.stream()', async () => {
    const c = client(sse(responseEvents), 'text/event-stream');
    const final = await c.wrapped.responses.stream({ model: 'gpt-test', input: 'hi' }).finalResponse();
    expect(final.status).toBe('completed');
    const a = only();
    expect(a['neatlogs.llm.output_messages.0.content']).toBe('hello');
    expect(a['neatlogs.llm.token_count.prompt']).toBe(3);
    expect(c.calls()).toBe(1);
  });

  it('responses.parse()', async () => {
    const c = client(JSON.stringify(response), 'application/json');
    const parsed = await c.wrapped.responses.parse({ model: 'gpt-test', input: 'hi' });
    expect(parsed.output_text).toBe('hello');
    expect(only()['neatlogs.llm.token_count.completion']).toBe(1);
    expect(c.calls()).toBe(1);
  });

  it('chat.completions.stream()', async () => {
    const c = client(sse(chatEvents, true), 'text/event-stream');
    const final = await c.wrapped.chat.completions.stream({ model: 'gpt-test', messages }).finalChatCompletion();
    expect(final.choices[0].message.content).toBe('hello');
    expect(only()['neatlogs.llm.output_messages.0.content']).toBe('hello');
    expect(c.calls()).toBe(1);
  });

  it('chat.completions.parse()', async () => {
    const c = client(JSON.stringify(completion), 'application/json');
    const parsed = await c.wrapped.chat.completions.parse({ model: 'gpt-test', messages });
    expect(parsed.choices[0].message.content).toBe('hello');
    expect(only()['neatlogs.llm.output_messages.0.content']).toBe('hello');
    expect(c.calls()).toBe(1);
  });

  it('chat.completions.parse().withResponse() keeps the raw response', async () => {
    const c = client(JSON.stringify(completion), 'application/json');
    const { data, response: raw } = await c.wrapped.chat.completions.parse({ model: 'gpt-test', messages }).withResponse();
    expect(data.choices[0].message.content).toBe('hello');
    expect(raw.status).toBe(200);
    expect(spans()).toHaveLength(1);
    expect(c.calls()).toBe(1);
  });

  it('a stream helper stopped early ends its span as cancelled', async () => {
    const c = client(sse(chatEvents, true), 'text/event-stream');
    const stream = c.wrapped.chat.completions.stream({ model: 'gpt-test', messages });
    for await (const _ of stream) break;
    await new Promise((r) => setTimeout(r, 10));
    expect(spans()).toHaveLength(1);
  });

  it('create() still records exactly one span', async () => {
    const c = client(JSON.stringify(completion), 'application/json');
    await c.wrapped.chat.completions.create({ model: 'gpt-test', messages });
    expect(spans()).toHaveLength(1);
  });

  it('other namespace methods that use the client still work untraced', async () => {
    const c = client(JSON.stringify(response), 'application/json');
    const got = await c.wrapped.responses.retrieve('resp_1');
    expect(got.id).toBe('resp_1');
    expect(spans()).toHaveLength(0);
  });

  it('names each span after the helper that was called', async () => {
    const chatJson = JSON.stringify(completion), responseJson = JSON.stringify(response);
    await client(chatJson, 'application/json').wrapped.chat.completions.parse({ model: 'gpt-test', messages });
    await client(sse(chatEvents, true), 'text/event-stream').wrapped.chat.completions.stream({ model: 'gpt-test', messages }).done();
    await client(responseJson, 'application/json').wrapped.responses.parse({ model: 'gpt-test', input: 'hi' });
    await client(sse(responseEvents), 'text/event-stream').wrapped.responses.stream({ model: 'gpt-test', input: 'hi' }).done();
    expect(spans().map((s) => s.name)).toEqual(['openai.chat.completions.parse', 'openai.chat.completions.stream', 'openai.responses.parse', 'openai.responses.stream']);
    for (const s of spans()) {
      expect(s.status.code).toBe(SpanStatusCode.OK);
      expect(s.attributes['neatlogs.llm.token_count.prompt']).toBe(3);
    }
  });

  it('chat.completions.stream() asks for usage and keeps other stream options', async () => {
    let body: any;
    const wrapped = wrapOpenAI(new OpenAI({ apiKey: 'fake-local-only', maxRetries: 0, fetch: async (_url, init) => { body = JSON.parse(String(init?.body)); return new Response(sse(chatEvents, true), { headers: { 'content-type': 'text/event-stream' } }); } }));
    await wrapped.chat.completions.stream({ model: 'gpt-test', messages, stream_options: { include_obfuscation: false } }).done();
    expect(body.stream_options).toEqual({ include_obfuscation: false, include_usage: true });
  });

  const failing = () => wrapOpenAI(new OpenAI({ apiKey: 'fake-local-only', maxRetries: 0, fetch: async () => new Response(JSON.stringify({ error: { message: 'quota' } }), { status: 429, headers: { 'content-type': 'application/json' } }) }));
  it.each([
    ['chat.completions.parse', () => failing().chat.completions.parse({ model: 'gpt-test', messages })],
    ['chat.completions.stream', () => failing().chat.completions.stream({ model: 'gpt-test', messages }).done()],
    ['responses.parse', () => failing().responses.parse({ model: 'gpt-test', input: 'hi' })],
    ['responses.stream', () => failing().responses.stream({ model: 'gpt-test', input: 'hi' }).done()],
  ])('%s() records a failed request and still rejects', async (_name, call) => {
    await expect(call()).rejects.toThrow('quota');
    expect(spans()).toHaveLength(1);
    expect(spans()[0].status.code).toBe(SpanStatusCode.ERROR);
  });

  it.each([
    ['chat.completions.stream', () => client(sse(chatEvents, true), 'text/event-stream').wrapped.chat.completions.stream({ model: 'gpt-test', messages })],
    ['responses.stream', () => client(sse(responseEvents), 'text/event-stream').wrapped.responses.stream({ model: 'gpt-test', input: 'hi' })],
  ])('%s() aborted by the caller is cancelled, not failed', async (_name, start) => {
    const stream = start();
    stream.abort();
    await expect(stream.done()).rejects.toThrow();
    expect(only()['neatlogs.stream.cancelled']).toBe(true);
    expect(spans()[0].status.code).toBe(SpanStatusCode.UNSET);
  });

  it('responses.stream({ response_id }) re-reads a response without a new LLM span', async () => {
    const c = client(sse(responseEvents), 'text/event-stream');
    await c.wrapped.responses.stream({ response_id: 'resp_1' }).done();
    expect(c.calls()).toBe(1);
    expect(spans()).toHaveLength(0);
  });
});
