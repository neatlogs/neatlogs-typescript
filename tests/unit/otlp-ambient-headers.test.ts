import http from 'node:http';
import { SHARE_ENV, Worker } from 'node:worker_threads';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-proto';
import { LoggerProvider, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { otlpLogExporterConfig } from '../../src/core/otlp-http-options.js';
import { OTLPTraceExporter } from '../../src/core/otlp-trace-exporter.js';

// Real requests to a local server that stands in for each host.
const received: http.IncomingHttpHeaders[] = [];
const server = http.createServer((request, response) => {
  received.push(request.headers);
  request.resume().on('end', () => response.end());
});
const toLocal = { lookup: (_host: string, options: any, done: any) =>
  options?.all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4) };

beforeAll(() => new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); }));
afterAll(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
beforeEach(() => {
  received.length = 0;
  vi.stubEnv('OTEL_EXPORTER_OTLP_HEADERS', 'authorization=Bearer other-vendor,x-vendor-key=secret,x%2Dencoded=hidden,X-API-Key=wrong');
  for (const signal of ['TRACES', 'LOGS']) vi.stubEnv(`OTEL_EXPORTER_OTLP_${signal}_HEADERS`, 'x%2Dsignal%2Dkey=per-signal');
});
afterEach(() => vi.unstubAllEnvs());

async function send(signal: 'traces' | 'logs', host: string) {
  const url = `http://${host}:${(server.address() as AddressInfo).port}/v1/${signal}`;
  const headers = { 'x-api-key': 'neatlogs-key' };
  if (signal === 'traces') {
    const provider = new NodeTracerProvider();
    provider.addSpanProcessor(new SimpleSpanProcessor(new OTLPTraceExporter({ url, headers, httpAgentOptions: toLocal } as any)));
    provider.getTracer('test').startSpan('x').end();
    await provider.forceFlush();
    await provider.shutdown();
  } else {
    // The hosted config brings its own agent, so its lookup is pointed at the local server here.
    const config: any = otlpLogExporterConfig({ url, headers });
    const own = config.httpAgentOptions;
    const exporter = new OTLPLogExporter({ ...config, httpAgentOptions: own
      ? async (protocol: string) => { const agent = await own(protocol); Object.assign(agent.options, toLocal); return agent; }
      : toLocal } as any);
    const processor = new SimpleLogRecordProcessor(exporter);
    const provider = new LoggerProvider({ processors: [processor] } as any);
    (provider as any).addLogRecordProcessor?.(processor);
    provider.getLogger('test').emit({ body: 'x' });
    await provider.forceFlush();
    await provider.shutdown();
  }
  return received;
}

describe.each(['traces', 'logs'] as const)('OTEL_EXPORTER_OTLP_HEADERS on %s', (signal) => {
  it.each(['ingest.neatlogs.com', 'eu.ingest.neatlogs.com'])('never reaches %s', async (host) => {
    const [headers] = await send(signal, host);
    expect(headers['x-api-key']).toBe('neatlogs-key');
    expect(JSON.stringify(headers)).not.toMatch(/other-vendor|secret|hidden|wrong|per-signal/);
    expect(process.env.OTEL_EXPORTER_OTLP_LOGS_HEADERS).toBe('x%2Dsignal%2Dkey=per-signal');
  });

  it('still reaches the user\'s own collector', async () => {
    const [headers] = await send(signal, 'collector.internal');
    expect(headers).toMatchObject({ 'x-api-key': 'neatlogs-key', authorization: 'Bearer other-vendor', 'x-vendor-key': 'secret', 'x-encoded': 'hidden', 'x-signal-key': 'per-signal' });
  });
});

it('hosted setup never changes the environment other threads share', async () => {
  // A worker sharing process.env watches the variable while this thread sets up hosted exporters.
  const watcher = new Worker(`
    const { parentPort } = require('node:worker_threads');
    let missing = 0, run = true; parentPort.on('message', () => { run = false; });
    (function look() { for (let i = 0; i < 2000; i++) if (!process.env.OTEL_EXPORTER_OTLP_HEADERS) missing++;
      if (run) setImmediate(look); else { parentPort.postMessage(missing); parentPort.close(); } })();
    parentPort.postMessage('ready');`, { eval: true, env: SHARE_ENV });
  await new Promise((resolve) => watcher.once('message', resolve));
  for (let i = 0; i < 500; i++) new OTLPLogExporter(otlpLogExporterConfig({ url: 'https://ingest.neatlogs.com/v1/logs', headers: { 'x-api-key': 'k' } }) as any);
  const missing = new Promise((resolve) => watcher.once('message', resolve));
  watcher.postMessage('stop');
  expect(await missing).toBe(0);
});
