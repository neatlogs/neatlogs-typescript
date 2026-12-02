import { ROOT_CONTEXT } from '@opentelemetry/api';
import { ExportResultCode, type ExportResult } from '@opentelemetry/core';
import { ProtobufTraceSerializer } from '@opentelemetry/otlp-transformer';
import {
  BasicTracerProvider,
  SimpleSpanProcessor,
  type ReadableSpan,
  type SpanExporter,
} from '@opentelemetry/sdk-trace-base';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ByteLimitedSpanExporter } from '../../src/core/byte-limited-exporter.js';
import { DeliveryDiagnostics } from '../../src/core/delivery-diagnostics.js';
import type { UploadAuthority } from '../../src/core/upload-authority.js';

async function finishedSpans(count: number, payloadSize: number): Promise<ReadableSpan[]> {
  const captured: ReadableSpan[] = [];
  const provider = new BasicTracerProvider();
  provider.addSpanProcessor(
    new SimpleSpanProcessor({
      export(spans, callback) {
        captured.push(...spans);
        callback({ code: ExportResultCode.SUCCESS });
      },
      async shutdown() {},
    }),
  );
  const tracer = provider.getTracer('byte-fault-test');
  for (let index = 0; index < count; index += 1) {
    const span = tracer.startSpan(`fault-span-${index}`, undefined, ROOT_CONTEXT);
    span.setAttribute('neatlogs.llm.input', 'x'.repeat(payloadSize));
    span.end();
  }
  await provider.forceFlush();
  return captured;
}

function runExport(exporter: SpanExporter, spans: ReadableSpan[]): Promise<ExportResult> {
  return new Promise((resolve) => exporter.export(spans, resolve));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ByteLimitedSpanExporter fault injection', () => {
  it('inner delegate throws synchronously on sub-batch 2; export returns FAILED via callback and counts unsent tail without throwing', async () => {
    const spans = await finishedSpans(3, 512);
    const oneSpanBytes = ByteLimitedSpanExporter.encodedUpperBound(spans[0]);
    const diagnostics = new DeliveryDiagnostics();
    const delivered: ReadableSpan[][] = [];
    let callCount = 0;

    // Seam faked: inner SpanExporter.export throws synchronously on the 2nd sub-batch.
    const throwingDelegate: SpanExporter = {
      export(batch, callback) {
        callCount += 1;
        if (callCount === 2) {
          throw new Error('simulated transport crash');
        }
        delivered.push([...batch]);
        callback({ code: ExportResultCode.SUCCESS });
      },
      async shutdown() {},
    };

    const exporter = new ByteLimitedSpanExporter(throwingDelegate, oneSpanBytes, diagnostics);
    const result = await runExport(exporter, spans);

    expect(result.code).toBe(ExportResultCode.FAILED);
    expect(result.error).toBeInstanceOf(Error);
    expect(result.error?.message).toBe('simulated transport crash');
    expect(delivered.map((batch) => batch.map((span) => span.name))).toEqual([
      ['fault-span-0'],
    ]);
    expect(diagnostics.snapshot().spanExportFailures).toBe(2);
  });

  it('overflow protobuf serialization returns undefined while upload authority is enabled; export records encode_failed, continues healthy batches, and returns FAILED', async () => {
    const [oversized] = await finishedSpans(1, 512);
    const [healthy] = await finishedSpans(1, 64);
    const budget = ByteLimitedSpanExporter.encodedUpperBound(healthy) * 2;
    const diagnostics = new DeliveryDiagnostics();
    const delivered: ReadableSpan[][] = [];
    const uploadSpy = vi.fn();

    const authority: UploadAuthority = {
      available: true,
      unavailableReason: '',
      maxPayloadBytes: 1024 * 1024,
      upload: uploadSpy,
    };
    const sink: SpanExporter = {
      export(batch, callback) {
        delivered.push([...batch]);
        callback({ code: ExportResultCode.SUCCESS });
      },
      async shutdown() {},
    };

    // Seam faked: ProtobufTraceSerializer.serializeRequest returns undefined for the oversized span.
    const realSerialize = ProtobufTraceSerializer.serializeRequest.bind(ProtobufTraceSerializer);
    vi.spyOn(ProtobufTraceSerializer, 'serializeRequest').mockImplementation((input) => {
      if (input.length === 1 && input[0] === oversized) {
        return undefined;
      }
      return realSerialize(input);
    });

    const exporter = new ByteLimitedSpanExporter(sink, budget, diagnostics, authority);
    const result = await runExport(exporter, [oversized, healthy]);

    expect(result.code).toBe(ExportResultCode.FAILED);
    expect(uploadSpy).not.toHaveBeenCalled();
    expect(delivered).toEqual([[healthy]]);
    expect(diagnostics.snapshot()).toMatchObject({
      spanOverflowUploads: 0,
      spanOverflowFailures: 1,
      spanExportFailures: 1,
      lastUploadFailureStage: 'prepare',
      lastUploadFailureReason: 'encode_failed',
    });
  });
});
