import type { OTLPExporterNodeConfigBase } from '@opentelemetry/otlp-exporter-base';
import { convertLegacyHttpOptions } from '@opentelemetry/otlp-exporter-base/node-http';

function isNeatlogsHost(url: string | undefined): boolean {
  try {
    const { hostname } = new URL(url ?? '');
    return hostname === 'neatlogs.com' || hostname.endsWith('.neatlogs.com');
  } catch {
    return false;
  }
}

/**
 * HTTP options for one signal. OpenTelemetry adds OTEL_EXPORTER_OTLP_HEADERS to every exporter,
 * so another vendor's credentials set for the app would reach NeatLogs. They are left out for
 * NeatLogs addresses and kept for the user's own collector, which may need them.
 */
export function otlpHttpOptions(
  config: OTLPExporterNodeConfigBase,
  signal: 'TRACES' | 'LOGS',
  path: string,
  required: Record<string, string>,
): ReturnType<typeof convertLegacyHttpOptions> {
  const options = convertLegacyHttpOptions(config, signal, path, required);
  if (!isNeatlogsHost(config.url)) return options;
  return { ...options, headers: () => ({ ...(config.headers as Record<string, string>), ...required }) };
}

/** The same rule for the upstream log exporter, which can only override inherited headers, so they are emptied. */
export function logHeaders(url: string, headers: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!isNeatlogsHost(url)) return headers;
  const inherited = [process.env.OTEL_EXPORTER_OTLP_HEADERS, process.env.OTEL_EXPORTER_OTLP_LOGS_HEADERS]
    .flatMap((list) => (list ?? '').split(','))
    .map((pair) => pair.split("=")[0].trim())
    .filter(Boolean);
  if (!inherited.length) return headers;
  const own = new Set(Object.keys(headers ?? {}).map((name) => name.toLowerCase()));
  return { ...Object.fromEntries(inherited.filter((name) => !own.has(name.toLowerCase())).map((name) => [name, ''])), ...headers };
}
