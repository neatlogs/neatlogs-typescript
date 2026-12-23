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

const AMBIENT_LOG_HEADERS = ['OTEL_EXPORTER_OTLP_HEADERS', 'OTEL_EXPORTER_OTLP_LOGS_HEADERS'];

/**
 * The same rule for the upstream log exporter. It reads the variables itself, in its constructor, and
 * decodes the names, so they are hidden for that one synchronous call instead of being overridden by name.
 */
export function withoutAmbientLogHeaders<T>(url: string, construct: () => T): T {
  if (!isNeatlogsHost(url)) return construct();
  const saved = AMBIENT_LOG_HEADERS.map((name) => [name, process.env[name]] as const);
  for (const [name] of saved) delete process.env[name];
  try {
    return construct();
  } finally {
    for (const [name, value] of saved) if (value !== undefined) process.env[name] = value;
  }
}
