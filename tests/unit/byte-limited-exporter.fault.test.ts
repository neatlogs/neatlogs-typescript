/**
 * fault-injection-tests exemption (*.fault.test.ts):
 * Deterministic fault-injection tests for ByteLimitedSpanExporter failure seams
 * that a real OTLP stack cannot produce on demand (synchronous inner exporter
 * throws and OTLP protobuf serializer failures). Only one seam is faked per test;
 * all other exporter, tracer, and diagnostics paths stay real.
 */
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

  it('protobuf serialization throws on a poison span inside [a, poison, b]; export records encode_failed, delivers healthy spans a and b without overflow upload, and returns FAILED', async () => {
    const [a, poison, b] = await finishedSpans(3, 64);
    const budget = ByteLimitedSpanExporter.encodedUpperBound(a) * 4;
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

    // Seam faked: ProtobufTraceSerializer.serializeRequest throws on the middle poison span only.
    const realSerialize = ProtobufTraceSerializer.serializeRequest.bind(ProtobufTraceSerializer);
    vi.spyOn(ProtobufTraceSerializer, 'serializeRequest').mockImplementation((input) => {
      if (input.length === 1 && input[0] === poison) {
        throw new Error('simulated protobuf encode crash');
      }
      return realSerialize(input);
    });

    const exporter = new ByteLimitedSpanExporter(sink, budget, diagnostics, authority);
    const result = await runExport(exporter, [a, poison, b]);

    expect(result.code).toBe(ExportResultCode.FAILED);
    expect(result.error).toBeInstanceOf(Error);
    expect(uploadSpy).not.toHaveBeenCalled();
    expect(delivered).toEqual([[a], [b]]);
    expect(delivered.flat().map((span) => span.name)).toEqual(['fault-span-0', 'fault-span-2']);
    expect(diagnostics.snapshot()).toMatchObject({
      spanOverflowUploads: 0,
      spanOverflowUnavailable: 0,
      spanOverflowFailures: 1,
      spanExportFailures: 1,
      lastUploadFailureStage: 'prepare',
      lastUploadFailureReason: 'encode_failed',
    });
  });

  it.each(['returns undefined', 'throws'] as const)(
    'protobuf serialization %s under default disabled upload authority; export records encode_failed instead of telemetry_uploads_disabled, delivers healthy siblings, and returns FAILED',
    async (failureMode) => {
      const [before, badSpan, after] = await finishedSpans(3, 64);
      const budget = ByteLimitedSpanExporter.encodedUpperBound(before) * 4;
      const diagnostics = new DeliveryDiagnostics();
      const delivered: ReadableSpan[][] = [];

      const sink: SpanExporter = {
        export(batch, callback) {
          delivered.push([...batch]);
          callback({ code: ExportResultCode.SUCCESS });
        },
        async shutdown() {},
      };

      // Seam faked: ProtobufTraceSerializer.serializeRequest fails for badSpan under default DisabledUploadAuthority.
      const realSerialize = ProtobufTraceSerializer.serializeRequest.bind(ProtobufTraceSerializer);
      vi.spyOn(ProtobufTraceSerializer, 'serializeRequest').mockImplementation((input) => {
        if (input.length === 1 && input[0] === badSpan) {
          if (failureMode === 'throws') {
            throw new Error('simulated protobuf encode crash');
          }
          return undefined;
        }
        return realSerialize(input);
      });

      const exporter = new ByteLimitedSpanExporter(sink, budget, diagnostics);
      const result = await runExport(exporter, [before, badSpan, after]);

      expect(result.code).toBe(ExportResultCode.FAILED);
      expect(delivered).toEqual([[before], [after]]);
      expect(diagnostics.snapshot()).toMatchObject({
        uploadAuthorityAvailable: false,
        uploadAuthorityReason: 'telemetry_uploads_disabled',
        spanOverflowUploads: 0,
        spanOverflowUnavailable: 0,
        spanOverflowFailures: 1,
        spanExportFailures: 1,
        lastUploadFailureStage: 'prepare',
        lastUploadFailureReason: 'encode_failed',
      });
      expect(diagnostics.snapshot().lastUploadFailureReason).not.toBe(
        'telemetry_uploads_disabled',
      );
    },
  );
});
