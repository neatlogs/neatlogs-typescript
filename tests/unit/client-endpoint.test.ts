import { afterEach, describe, expect, it, vi } from "vitest";

const urls: string[] = [];
vi.mock("../../src/core/otlp-trace-exporter.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/core/otlp-trace-exporter.js")>();
  class RecordingExporter extends original.OTLPTraceExporter {
    constructor(config: ConstructorParameters<typeof original.OTLPTraceExporter>[0]) {
      urls.push(String(config?.url));
      super(config);
    }
  }
  return { ...original, OTLPTraceExporter: RecordingExporter };
});

const { Client } = await import("../../src/core/client.js");
const { DEFAULT_INGEST_ENDPOINT } = await import("../../src/constants.js");

describe("Client endpoint", () => {
  const previous = process.env.NEATLOGS_ENDPOINT;
  afterEach(() => {
    urls.length = 0;
    if (previous === undefined) delete process.env.NEATLOGS_ENDPOINT;
    else process.env.NEATLOGS_ENDPOINT = previous;
  });

  it.each([
    [undefined, undefined, `${new URL(DEFAULT_INGEST_ENDPOINT).origin}/v1/traces`],
    [undefined, "https://dev.example.test", "https://dev.example.test/v1/traces"],
    ["https://explicit.example.test", "https://dev.example.test", "https://explicit.example.test/v1/traces"],
    ["https://collector.example.test/otel/v1/traces", undefined, "https://collector.example.test/otel/v1/traces"],
  ])("explicit %s with NEATLOGS_ENDPOINT %s exports to %s", async (explicit, env, expected) => {
    if (env === undefined) delete process.env.NEATLOGS_ENDPOINT;
    else process.env.NEATLOGS_ENDPOINT = env;
    const client = new Client({ apiKey: "test-key", workflowName: "endpoint-test", ...(explicit ? { endpoint: explicit } : {}) });
    try {
      expect(urls).toEqual([expected]);
    } finally {
      await client.shutdown();
    }
  });

  it.each(["not a url", "https://collector.example.test/otel"])("rejects %s with a clear configuration error", (endpoint) => {
    expect(() => new Client({ apiKey: "test-key", workflowName: "endpoint-test", endpoint })).toThrow(/NEATLOGS_ENDPOINT/);
  });
});
