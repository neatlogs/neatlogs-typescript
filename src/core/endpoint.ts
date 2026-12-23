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
 * Parse a resolved ingest endpoint down to the base URL that `/v1/traces`, `/v1/logs`
 * and uploads are added to. The endpoint is a bare base URL or a traces URL ending in
 * /v1/traces. A collector behind a prefix keeps it for every signal:
 * https://collector/otel/v1/traces also sends logs to https://collector/otel/v1/logs.
 * Any other path is ambiguous and is rejected instead of being silently dropped.
 */
export function resolveIngestBaseUrl(endpoint: string): string {
  let parsed: URL | undefined;
  try {
    parsed = new URL(endpoint.trim());
  } catch {
    // Reported below with the addresses that work.
  }
  const path = parsed?.pathname.replace(/\/+$/, "") ?? "";
  const prefix = path.endsWith("/v1/traces") ? path.slice(0, -"/v1/traces".length) : path === "" ? "" : undefined;
  if (!parsed || !/^https?:$/.test(parsed.protocol) || prefix === undefined) {
    throw new NeatlogsConfigurationError(
      "INVALID_ENDPOINT",
      "endpoint",
      `The Neatlogs endpoint is not valid. Set NEATLOGS_ENDPOINT or the endpoint option to ${DEFAULT_INGEST_ENDPOINT} (US) or ${EU_INGEST_ENDPOINT} (EU). For your own collector, use its base URL or a URL ending in /v1/traces.`,
    );
  }
  return parsed.origin + prefix;
}
