import { Agent as HttpAgent, type Agent, type ClientRequest } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import type { OTLPExporterNodeConfigBase } from '@opentelemetry/otlp-exporter-base';
import { convertLegacyHttpOptions } from '@opentelemetry/otlp-exporter-base/node-http';
import { __version__ } from '../version.js';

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

type AgentFactory = (protocol: string) => Promise<Agent>;

/**
 * Config for the upstream log exporter with the same rule. It merges the inherited headers itself, so
 * for NeatLogs addresses they are dropped where the request is made: the agent sees every header before
 * anything is sent. Nothing shared is changed, so exporters set up in parallel cannot affect each other.
 */
export function otlpLogExporterConfig<T extends { url: string; headers?: Record<string, string> }>(
  config: T,
): T & { httpAgentOptions?: AgentFactory } {
  if (!isNeatlogsHost(config.url)) return config;
  return { ...config, httpAgentOptions: async (protocol) => ownHeadersAgent(protocol, config.url, config.headers ?? {}) };
}

function ownHeadersAgent(protocol: string, url: string, own: Record<string, string>): Agent {
  const agent = protocol === 'http:' ? new HttpAgent({ keepAlive: true }) : new HttpsAgent({ keepAlive: true });
  // Node calls this once per request, with the headers set and the socket not yet assigned.
  const internals = agent as unknown as { addRequest(request: ClientRequest, ...rest: unknown[]): void };
  const addRequest = internals.addRequest.bind(agent);
  internals.addRequest = (request, ...rest) => {
    for (const name of request.getHeaderNames()) request.removeHeader(name);
    const headers = { Host: new URL(url).host, 'User-Agent': `Neatlogs/${__version__}`, 'Content-Type': 'application/x-protobuf', ...own };
    for (const [name, value] of Object.entries(headers)) request.setHeader(name, value);
    addRequest(request, ...rest);
  };
  return agent;
}
