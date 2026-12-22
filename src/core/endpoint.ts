import { DEFAULT_INGEST_ENDPOINT } from "../constants.js";
import { NeatlogsConfigurationError } from "../errors.js";

const EU_INGEST_ENDPOINT = "https://eu.ingest.neatlogs.com";

/** Explicit `endpoint` wins, then NEATLOGS_ENDPOINT, then the prod default. */
export function resolveInitEndpoint(endpoint: string | undefined): string {
  const explicit = (endpoint ?? "").trim();
  if (explicit) return explicit;
  const fromEnv = (process.env.NEATLOGS_ENDPOINT ?? "").trim();
  return fromEnv || DEFAULT_INGEST_ENDPOINT;
}

/**
 * Parse a resolved ingest endpoint down to its base origin. The endpoint must
 * be a bare base URL or an OTLP traces URL ending in /v1/traces. Any other
 * path would be silently dropped by origin parsing and misroute telemetry, so
 * it is rejected instead (same contract as the python SDK).
 */
export function resolveIngestBaseUrl(endpoint: string): string {
  let parsed: URL | undefined;
  try {
    parsed = new URL(endpoint.trim());
  } catch {
    // Reported below with the addresses that work.
  }
  const path = parsed?.pathname.replace(/\/+$/, "");
  if (!parsed || !/^https?:$/.test(parsed.protocol) || (path !== "" && path !== "/v1/traces")) {
    throw new NeatlogsConfigurationError(
      "INVALID_ENDPOINT",
      "endpoint",
      `The Neatlogs endpoint is not valid. Set NEATLOGS_ENDPOINT or the endpoint option to ${DEFAULT_INGEST_ENDPOINT} (US) or ${EU_INGEST_ENDPOINT} (EU). For your own collector, use its base URL or a URL ending in /v1/traces.`,
    );
  }
  return parsed.origin;
}
