import { ROOT_CONTEXT } from '@opentelemetry/api';
import { ExportResultCode, type ExportResult } from '@opentelemetry/core';
import { BasicTracerProvider, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace-base';
import { describe, expect, it, vi } from 'vitest';
import {
  ByteLimitedSpanExporter,
  DEFAULT_MAX_EXPORT_BYTES,
} from '../../src/core/byte-limited-exporter.js';
import { DeliveryDiagnostics } from '../../src/core/delivery-diagnostics.js';
import type {
  UploadAuthority,
  UploadPayload,
} from '../../src/core/upload-authority.js';

class RecordingExporter implements SpanExporter {
  readonly batches: ReadableSpan[][] = [];

  export(spans: ReadableSpan[], callback: (result: ExportResult) => void): void {
    this.batches.push([...spans]);
    callback({ code: ExportResultCode.SUCCESS });
  }

  async shutdown(): Promise<void> {}
}

async function finishedSpans(
  count = 3,
  payloadSize = 2048,
  fillChar = 'x',
): Promise<ReadableSpan[]> {
  const sink = new RecordingExporter();
  const provider = new BasicTracerProvider();
  provider.addSpanProcessor(new SimpleSpanProcessor(sink));
  const tracer = provider.getTracer('byte-test');
  for (let index = 0; index < count; index += 1) {
    const span = tracer.startSpan(`span-${index}`, undefined, ROOT_CONTEXT);
    span.setAttribute('neatlogs.llm.input', fillChar.repeat(payloadSize));
    span.end();
  }
  await provider.forceFlush();
  return sink.batches.flat();
}

function runExport(exporter: SpanExporter, spans: ReadableSpan[]): Promise<ExportResult> {
  return new Promise((resolve) => exporter.export(spans, resolve));
}

describe('ByteLimitedSpanExporter', () => {
  it('defaults maxExportBytes to 4 MiB and validates constructor bounds', () => {
    expect(DEFAULT_MAX_EXPORT_BYTES).toBe(4 * 1024 * 1024);
    const sink = new RecordingExporter();
    expect(() => new ByteLimitedSpanExporter(sink)).not.toThrow();

    for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new ByteLimitedSpanExporter(sink, invalid)).toThrow(RangeError);
    }
    for (const invalidDeadline of [0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        () => new ByteLimitedSpanExporter(sink, 1024, undefined, undefined, invalidDeadline),
      ).toThrow(RangeError);
    }
  });

  it('returns SUCCESS without calling inner export for an empty span list', async () => {
    const sink = new RecordingExporter();
    const exporter = new ByteLimitedSpanExporter(sink, 1024);

    expect((await runExport(exporter, [])).code).toBe(ExportResultCode.SUCCESS);
    expect(sink.batches).toEqual([]);
  });

  it('passes a small multi-span batch through in a single inner export call', async () => {
    const spans = await finishedSpans(3, 64);
    const totalBytes = spans.reduce(
      (sum, span) => sum + ByteLimitedSpanExporter.encodedUpperBound(span),
      0,
    );
    const sink = new RecordingExporter();
    const exporter = new ByteLimitedSpanExporter(sink, totalBytes);

    expect((await runExport(exporter, spans)).code).toBe(ExportResultCode.SUCCESS);
    expect(sink.batches).toHaveLength(1);
    expect(sink.batches[0].map((span) => span.name)).toEqual([
      'span-0',
      'span-1',
      'span-2',
    ]);
  });

  it('splits using encoded protobuf upper bounds in order with zero dropped spans', async () => {
    const spans = await finishedSpans(4, 2048);
    const oneSpanBytes = ByteLimitedSpanExporter.encodedUpperBound(spans[0]);
    const budget = oneSpanBytes * 2;
    const sink = new RecordingExporter();
    const exporter = new ByteLimitedSpanExporter(sink, budget);

    expect((await runExport(exporter, spans)).code).toBe(ExportResultCode.SUCCESS);
    expect(sink.batches.map((batch) => batch.map((span) => span.name))).toEqual([
      ['span-0', 'span-1'],
      ['span-2', 'span-3'],
    ]);
    for (const batch of sink.batches) {
      const batchBound = batch.reduce(
        (sum, span) => sum + ByteLimitedSpanExporter.encodedUpperBound(span),
        0,
      );
      expect(batchBound).toBeLessThanOrEqual(budget);
    }
  });

  it('measures multibyte UTF-8 strings by encoded byte length rather than character count', async () => {
    // 3-byte UTF-8 CJK characters: 400 UTF-16 code units = 1200 UTF-8 bytes per span.
    const asciiSpans = await finishedSpans(2, 400, 'a');
    const multibyteSpans = await finishedSpans(2, 400, '中');
    const asciiSpanBytes = ByteLimitedSpanExporter.encodedUpperBound(asciiSpans[0]);
    const multibyteSpanBytes = ByteLimitedSpanExporter.encodedUpperBound(multibyteSpans[0]);

    expect(multibyteSpanBytes).toBeGreaterThan(asciiSpanBytes + 700);

    // Budget fits both ASCII spans in one batch, but forces the 2 multibyte spans to split.
    const budget = multibyteSpanBytes;
    expect(asciiSpanBytes * 2).toBeLessThanOrEqual(budget);
    expect(multibyteSpanBytes * 2).toBeGreaterThan(budget);

    const asciiSink = new RecordingExporter();
    expect(
      (await runExport(new ByteLimitedSpanExporter(asciiSink, budget), asciiSpans)).code,
    ).toBe(ExportResultCode.SUCCESS);
    expect(asciiSink.batches).toHaveLength(1);

    const multibyteSink = new RecordingExporter();
    expect(
      (await runExport(new ByteLimitedSpanExporter(multibyteSink, budget), multibyteSpans)).code,
    ).toBe(ExportResultCode.SUCCESS);
    expect(multibyteSink.batches.map((batch) => batch.map((span) => span.name))).toEqual([
      ['span-0'],
      ['span-1'],
    ]);
  });

  it('rejects a single oversized span while still exporting sibling normal spans in order', async () => {
    const [before] = await finishedSpans(1, 64);
    const [oversized] = await finishedSpans(1, 16_384);
    const [after] = await finishedSpans(1, 64);
    const budget = ByteLimitedSpanExporter.encodedUpperBound(before) * 2;
    const sink = new RecordingExporter();
    const diagnostics = new DeliveryDiagnostics();
    const exporter = new ByteLimitedSpanExporter(sink, budget, diagnostics);

    const result = await runExport(exporter, [before, oversized, after]);

    expect(result.code).toBe(ExportResultCode.FAILED);
    expect(sink.batches.map((batch) => batch.length)).toEqual([1, 1]);
    expect(sink.batches.flat()).toEqual([before, after]);
    expect(diagnostics.snapshot()).toMatchObject({
      spanOverflowUnavailable: 1,
      spanOverflowFailures: 1,
      spanExportFailures: 1,
    });
  });

  it('forwards forceFlush and shutdown cleanly to the inner exporter', async () => {
    const forceFlush = vi.fn().mockResolvedValue(undefined);
    const shutdown = vi.fn().mockResolvedValue(undefined);
    const delegate: SpanExporter = {
      export(_spans, callback) {
        callback({ code: ExportResultCode.SUCCESS });
      },
      forceFlush,
      shutdown,
    };
    const exporter = new ByteLimitedSpanExporter(delegate, 4096);

    await exporter.forceFlush();
    await exporter.shutdown();

    expect(forceFlush).toHaveBeenCalledTimes(1);
    expect(shutdown).toHaveBeenCalledTimes(1);

    // Inner exporter without optional forceFlush resolves cleanly.
    const minimalShutdown = vi.fn().mockResolvedValue(undefined);
    const minimalExporter = new ByteLimitedSpanExporter(
      {
        export(_spans, callback) {
          callback({ code: ExportResultCode.SUCCESS });
        },
        shutdown: minimalShutdown,
      },
      4096,
    );
    await expect(minimalExporter.forceFlush()).resolves.toBeUndefined();
    await minimalExporter.shutdown();
    expect(minimalShutdown).toHaveBeenCalledTimes(1);
  });

  it('rejects one oversized span when upload authority is disabled', async () => {
    const spans = await finishedSpans(1, 16_384);
    const sink = new RecordingExporter();
    const diagnostics = new DeliveryDiagnostics();
    const exporter = new ByteLimitedSpanExporter(sink, 128, diagnostics);

    expect((await runExport(exporter, spans)).code).toBe(ExportResultCode.FAILED);
    expect(sink.batches).toEqual([]);
    expect(diagnostics.snapshot()).toMatchObject({
      spanOverflowUnavailable: 1,
      spanOverflowFailures: 1,
      spanExportFailures: 1,
    });
  });

  it('uploads one complete oversized OTLP request without delegating it', async () => {
    const spans = await finishedSpans(1, 16_384);
    const sink = new RecordingExporter();
    const uploads: UploadPayload[] = [];
    const authority: UploadAuthority = {
      available: true,
      unavailableReason: '',
      maxPayloadBytes: 1024 * 1024,
      async upload(payload) {
        uploads.push(payload);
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
    };
    const diagnostics = new DeliveryDiagnostics();
    const exporter = new ByteLimitedSpanExporter(sink, 128, diagnostics, authority);

    expect((await runExport(exporter, spans)).code).toBe(ExportResultCode.SUCCESS);
    expect(sink.batches).toEqual([]);
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).toMatchObject({
      purpose: 'otlp_overflow',
      mimeType: 'application/x-protobuf',
      contentEncoding: 'identity',
      payloadSchema: 'otlp.traces.v1',
    });
    expect(uploads[0].byteLength).toBe(uploads[0].content.byteLength);
    expect(diagnostics.snapshot().spanOverflowUploads).toBe(1);
  });

  it('rejects overflow above the authority limit before preparing an upload', async () => {
    const spans = await finishedSpans(1, 16_384);
    let uploadCount = 0;
    const authority: UploadAuthority = {
      available: true,
      unavailableReason: '',
      maxPayloadBytes: 100,
      async upload() {
        uploadCount += 1;
        throw new Error('must not prepare');
      },
    };
    const diagnostics = new DeliveryDiagnostics();
    const exporter = new ByteLimitedSpanExporter(
      new RecordingExporter(),
      128,
      diagnostics,
      authority,
    );

    expect((await runExport(exporter, spans)).code).toBe(ExportResultCode.FAILED);
    expect(uploadCount).toBe(0);
    expect(diagnostics.snapshot()).toMatchObject({
      spanOverflowFailures: 1,
      lastUploadFailureStage: 'validate',
      lastUploadFailureReason: 'payload_too_large',
    });
  });

  it('does not accept a non-ready injected authority receipt as export success', async () => {
    const spans = await finishedSpans(1, 16_384);
    const sink = new RecordingExporter();
    const diagnostics = new DeliveryDiagnostics();
    const authority: UploadAuthority = {
      available: true,
      unavailableReason: '',
      maxPayloadBytes: 1024 * 1024,
      async upload(payload) {
        return {
          uploadId: '018f47a6-7f32-7d67-8a1b-42d3f974c012',
          state: 'validating',
          reference: {
            id: '018f47a6-7f32-7d67-8a1b-42d3f974c013',
            purpose: payload.purpose,
            sha256: payload.sha256,
            byteLength: payload.byteLength,
            mimeType: payload.mimeType,
            contentEncoding: payload.contentEncoding,
            state: 'validating',
          },
        } as any;
      },
    };
    const exporter = new ByteLimitedSpanExporter(sink, 128, diagnostics, authority);

    expect((await runExport(exporter, spans)).code).toBe(ExportResultCode.FAILED);
    expect(sink.batches).toEqual([]);
    expect(diagnostics.snapshot()).toMatchObject({
      spanOverflowUploads: 0,
      spanOverflowFailures: 1,
      lastUploadFailureStage: 'complete',
      lastUploadFailureReason: 'invalid_receipt',
    });
  });

  it('does not accept an injected ready receipt with a different reference id', async () => {
    const spans = await finishedSpans(1, 16_384);
    const sink = new RecordingExporter();
    const authority: UploadAuthority = {
      available: true,
      unavailableReason: '',
      maxPayloadBytes: 1024 * 1024,
      async upload(payload) {
        return {
          uploadId: '018f47a6-7f32-7d67-8a1b-42d3f974c012',
          state: 'ready',
          reference: {
            id: '018f47a6-7f32-7d67-8a1b-42d3f974c013',
            purpose: payload.purpose,
            sha256: payload.sha256,
            byteLength: payload.byteLength,
            mimeType: payload.mimeType,
            contentEncoding: payload.contentEncoding,
            state: 'ready',
          },
        };
      },
    };
    const exporter = new ByteLimitedSpanExporter(sink, 128, undefined, authority);

    expect((await runExport(exporter, spans)).code).toBe(ExportResultCode.FAILED);
    expect(sink.batches).toEqual([]);
  });

  it('shares one deadline across oversized spans and starts no later upload after expiry', async () => {
    vi.useFakeTimers();
    try {
      const spans = await finishedSpans(2, 16_384);
      const startedAt = Date.now();
      const deadlines: number[] = [];
      const authority: UploadAuthority = {
        available: true,
        unavailableReason: '',
        maxPayloadBytes: 1024 * 1024,
        upload(_payload, options) {
          deadlines.push(options?.deadlineUnixMs ?? 0);
          return new Promise(() => undefined);
        },
      };
      const diagnostics = new DeliveryDiagnostics();
      const exporter = new ByteLimitedSpanExporter(
        new RecordingExporter(),
        128,
        diagnostics,
        authority,
        25,
      );

      const result = runExport(exporter, spans);
      await vi.advanceTimersByTimeAsync(25);

      await expect(result).resolves.toMatchObject({ code: ExportResultCode.FAILED });
      expect(deadlines).toEqual([startedAt + 25]);
      expect(diagnostics.snapshot()).toMatchObject({
        spanOverflowFailures: 2,
        spanExportFailures: 2,
        lastUploadFailureReason: 'overflow_export_deadline_exceeded',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { failedBatch: 0, expectedFailures: 3, expectedAttempts: 1 },
    { failedBatch: 1, expectedFailures: 2, expectedAttempts: 2 },
    { failedBatch: 2, expectedFailures: 1, expectedAttempts: 3 },
  ])(
    'counts the failed and unattempted tail when sub-batch $failedBatch fails',
    async ({ failedBatch, expectedFailures, expectedAttempts }) => {
      const spans = await finishedSpans(3);
      const diagnostics = new DeliveryDiagnostics();
      let attempts = 0;
      const sink: SpanExporter = {
        export(_batch, callback) {
          const code =
            attempts++ === failedBatch
              ? ExportResultCode.FAILED
              : ExportResultCode.SUCCESS;
          callback({ code });
        },
        async shutdown() {},
      };
      const maxBytes = Math.max(
        ...spans.map((span) => ByteLimitedSpanExporter.encodedUpperBound(span)),
      );
      const exporter = new ByteLimitedSpanExporter(sink, maxBytes, diagnostics);

      expect((await runExport(exporter, spans)).code).toBe(ExportResultCode.FAILED);
      expect(attempts).toBe(expectedAttempts);
      expect(diagnostics.snapshot().spanExportFailures).toBe(expectedFailures);
    },
  );
});
