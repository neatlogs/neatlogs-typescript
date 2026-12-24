/**
 * A SpanExporter wrapper that filters out spans marked as dropped by the mask system.
 *
 * When NeatlogsSpanProcessor's onEnd() determines a mask returned null (meaning
 * "drop this span"), it sets `neatlogs.dropped = true` on the OTel span's attributes.
 * This exporter wrapper checks for that attribute and excludes those spans before
 * delegating to the real exporter.
 */
import { SpanStatusCode, type Attributes, type HrTime } from '@opentelemetry/api';
import { ExportResultCode, type ExportResult } from '@opentelemetry/core';
import { Resource } from '@opentelemetry/resources';
import type { SpanExporter, ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { getScheduledMask } from './mask.js';
import type { DeliveryDiagnostics } from './delivery-diagnostics.js';
import {
  captureMediaInSnapshot,
  discardPendingMedia,
  resolvePendingMediaUploads,
} from './media.js';
import { DisabledUploadAuthority, type UploadAuthority } from './upload-authority.js';
import { isHttpSpan } from './http-span.js';
import { FILE_REVISION, confirmSourceFiles, withoutAbsolutePaths } from './code-location.js';
import { CommitIdentity, VCS_REVISION, withoutRepositoryCredentials } from './vcs.js';
import { captureExportSettled } from '../dataset/capture-scope.js';

const MEDIA_RESOLUTION_CONCURRENCY = 4;

async function mapWithConcurrency<T, R>(
  values: readonly T[],
  concurrency: number,
  worker: (value: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    while (cursor < values.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(values[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

function toHrTime(nanos: unknown, fallback: HrTime): HrTime {
  if (typeof nanos !== 'number' || !Number.isFinite(nanos)) return fallback;
  const seconds = Math.floor(nanos / 1_000_000_000);
  return [seconds, Math.max(0, Math.floor(nanos - seconds * 1_000_000_000))];
}

function toAttributes(value: unknown): Attributes {
  if (!value || typeof value !== 'object') return {};
  const result: Attributes = {};
  for (const [key, item] of Object.entries(value)) {
    if (
      typeof item === 'string' ||
      typeof item === 'number' ||
      typeof item === 'boolean' ||
      (Array.isArray(item) &&
        item.every(
          (entry) =>
            entry === null ||
            typeof entry === 'string' ||
            typeof entry === 'number' ||
            typeof entry === 'boolean',
        ))
    ) {
      result[key] = item as any;
    } else if (item !== undefined) {
      result[key] = JSON.stringify(item);
    }
  }
  return result;
}

function statusCode(value: unknown, fallback: SpanStatusCode): SpanStatusCode {
  if (typeof value === 'number') return value as SpanStatusCode;
  if (typeof value === 'string') {
    const resolved = SpanStatusCode[value as keyof typeof SpanStatusCode];
    if (typeof resolved === 'number') return resolved;
  }
  return fallback;
}

function maskedReadableSpan(span: ReadableSpan, data: Record<string, any>): ReadableSpan {
  const resourceData = data.resource?.attributes ?? data.resource;
  const eventData = Array.isArray(data.events) ? data.events : [];
  const linkData = Array.isArray(data.links) ? data.links : [];
  const status = data.status ?? {};

  return {
    name: typeof data.name === 'string' ? data.name : span.name,
    kind: span.kind,
    spanContext: () => span.spanContext(),
    parentSpanId:
      data.parent_span_id === null
        ? undefined
        : typeof data.parent_span_id === 'string'
          ? data.parent_span_id
          : span.parentSpanId,
    startTime: span.startTime,
    endTime: span.endTime,
    duration: span.duration,
    ended: span.ended,
    status: {
      code: statusCode(status.code, span.status.code),
      message:
        typeof status.message === 'string'
          ? status.message
          : typeof status.description === 'string'
            ? status.description
            : span.status.message,
    },
    attributes: toAttributes(data.attributes),
    events: eventData.map((event: any, index: number) => ({
      name: typeof event?.name === 'string' ? event.name : (span.events[index]?.name ?? 'event'),
      time: toHrTime(event?.timestamp, span.events[index]?.time ?? span.endTime),
      attributes: toAttributes(event?.attributes),
      droppedAttributesCount: span.events[index]?.droppedAttributesCount ?? 0,
    })),
    links: linkData.map((link: any, index: number) => {
      const original = span.links[index];
      return {
        context: {
          traceId:
            typeof link?.trace_id === 'string'
              ? link.trace_id
              : (original?.context.traceId ?? span.spanContext().traceId),
          spanId:
            typeof link?.span_id === 'string'
              ? link.span_id
              : (original?.context.spanId ?? span.spanContext().spanId),
          traceFlags:
            typeof link?.trace_flags === 'number'
              ? link.trace_flags
              : (original?.context.traceFlags ?? 0),
          traceState: original?.context.traceState,
          isRemote: original?.context.isRemote,
        },
        attributes: toAttributes(link?.attributes),
        droppedAttributesCount: original?.droppedAttributesCount ?? 0,
      };
    }),
    resource: new Resource(toAttributes(resourceData)),
    instrumentationLibrary: span.instrumentationLibrary,
    droppedAttributesCount: span.droppedAttributesCount,
    droppedEventsCount: span.droppedEventsCount,
    droppedLinksCount: span.droppedLinksCount,
  };
}

function safeResource(resource: Resource): Resource {
  // A file's revision only means something next to a span's path.
  const { [FILE_REVISION]: revision, ...rest } = resource.attributes;
  const attributes = withoutAbsolutePaths(rest);
  return revision === undefined && attributes === rest ? resource : new Resource(attributes);
}

/** Spans without credentials or absolute paths, whichever provider's resource they carry. */
async function exportableSpans(
  spans: readonly ReadableSpan[],
  commitIdentity: CommitIdentity,
): Promise<ReadableSpan[]> {
  const resources = spans.map((span) => safeResource(commitIdentity.applyTo(span.resource)));
  const attributes = await confirmSourceFiles(
    spans.map((span, index) => ({
      attributes: withoutAbsolutePaths(withoutRepositoryCredentials(span.attributes)),
      commit: resources[index].attributes[VCS_REVISION],
    })),
  );
  return spans.map((span, index) =>
    resources[index] === span.resource && attributes[index] === span.attributes
      ? span
      : (Object.create(span, {
          resource: { value: resources[index], enumerable: true },
          attributes: { value: attributes[index], enumerable: true },
        }) as ReadableSpan),
  );
}

export class FilteringExporter implements SpanExporter {
  private readonly preparing = new Set<Promise<void>>();

  constructor(
    private readonly _delegate: SpanExporter,
    private readonly diagnostics?: DeliveryDiagnostics,
    private readonly uploadAuthority: UploadAuthority = new DisabledUploadAuthority(),
    private readonly _onPrepared?: (spans: readonly ReadableSpan[]) => void,
    private readonly commitIdentity = new CommitIdentity({ env: {} }),
  ) {}

  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    const complete = (prepared: readonly ReadableSpan[], result: ExportResult): void => {
      captureExportSettled(spans, prepared, result.code === ExportResultCode.SUCCESS);
      resultCallback(result);
    };
    const work = mapWithConcurrency(spans, MEDIA_RESOLUTION_CONCURRENCY, async (span) => {
      if (isHttpSpan(span)) {
        discardPendingMedia(span as object);
        return { span: null, mediaReady: true };
      }
      if (span.instrumentationLibrary.name === 'next.js') {
        discardPendingMedia(span as object);
        this.diagnostics?.recordFrameworkSpanDrop();
        return { span: null, mediaReady: true };
      }
      const scheduled = getScheduledMask(span as object);
      if (!scheduled) {
        discardPendingMedia(span as object);
        return { span, mediaReady: true };
      }
      const masked = await scheduled;
      if (masked === null) {
        discardPendingMedia(span as object);
        this.diagnostics?.recordMaskedDrop('span');
        return { span: null, mediaReady: true };
      }
      const attributes = {
        ...(masked.attributes && typeof masked.attributes === 'object' ? masked.attributes : {}),
      };
      const maskedData = { ...masked, attributes };
      const maskedSpan = maskedReadableSpan(span, maskedData);
      if (isHttpSpan(maskedSpan)) {
        discardPendingMedia(span as object);
        return { span: null, mediaReady: true };
      }
      captureMediaInSnapshot(
        span as object,
        maskedData,
        this.uploadAuthority.available,
        this.uploadAuthority.unavailableReason,
      );
      const mediaReady = await resolvePendingMediaUploads(
        span as object,
        maskedData,
        this.uploadAuthority,
        this.diagnostics,
      );
      return {
        span: maskedReadableSpan(span, maskedData),
        mediaReady,
      };
    }).then(async (prepared) => {
      const kept = prepared.filter((item): item is { span: ReadableSpan; mediaReady: boolean } => item.span !== null);
      const spans = await exportableSpans(kept.map(({ span }) => span), this.commitIdentity);
      return kept.map(({ mediaReady }, index) => ({ span: spans[index], mediaReady }));
    }).then(
      (prepared) => {
        const filtered = prepared.map(({ span }) => span);
        const mediaFailures = prepared.filter(({ mediaReady }) => !mediaReady).length;
        try {
          this._onPrepared?.(Object.freeze([...filtered]));
        } catch {
          // Diagnostics must never affect application telemetry delivery.
        }
        if (filtered.length === 0) {
          complete(filtered, { code: ExportResultCode.SUCCESS });
          return;
        }
        try {
          this._delegate.export(filtered, (result) => {
            if (result.code === ExportResultCode.SUCCESS && mediaFailures > 0) {
              this.diagnostics?.recordExportFailure('span', mediaFailures);
              complete(filtered, {
                code: ExportResultCode.FAILED,
                error: new Error('one or more typed media uploads failed'),
              });
              return;
            }
            complete(filtered, result);
          });
        } catch {
          this.diagnostics?.recordExportFailure('span', filtered.length);
          complete(filtered, {
            code: ExportResultCode.FAILED,
            error: new Error('span exporter failed synchronously'),
          });
        }
      },
      () => {
        this.diagnostics?.recordExportFailure('span', spans.length);
        complete([], {
          code: ExportResultCode.FAILED,
          error: new Error('span preparation failed'),
        });
      },
    );
    this.preparing.add(work);
    void work.finally(() => this.preparing.delete(work));
  }

  async shutdown(): Promise<void> {
    await Promise.all(this.preparing);
    return this._delegate.shutdown();
  }

  async forceFlush?(): Promise<void> {
    await Promise.all(this.preparing);
    return this._delegate.forceFlush?.();
  }
}
